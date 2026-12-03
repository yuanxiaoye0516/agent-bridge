/**
 * 离线端到端：用本地后端把 SPEC §9 的 T1–T10 跑一遍。
 *
 * 这不是「假装完成验收」：真实 Notion 的 T1–T8 需要跨 Agent 的真实往返，
 * 这里验证的是**插件自身的状态机 / 幂等 / 恢复 / 权限逻辑**在真实调用路径上是对的。
 * 真实 Notion 那一遍见 docs/TEST-REPORT.md 的「待真实凭据」一节。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { makeRig, restart, gptCreateTask, gptRequestChanges, gptApprove } from './helpers.mjs'
import { BridgeError } from '../lib/errors.mjs'

test('T1–T8：GPT 派单 → DSH 领取执行 → 交审核 → GPT 驳回 → 返工 → 通过 → 关闭', async () => {
  const rig = await makeRig()
  const { local, actions, store } = rig

  // ---- T1：GPT 创建任务（写入 Ready，指派 DSH）
  const created = await gptCreateTask(local)
  assert.equal(created.status, 'Ready')
  assert.equal(created.assignedTo, 'DSH')
  assert.ok(created.sections.acceptance)

  // ---- T2：DSH 发现并自动领取（不需要人工复制）
  const inboxBefore = await actions.inbox()
  assert.ok(inboxBefore.ok)
  assert.ok(inboxBefore.text.includes('待领取'))
  const firstSync = await actions.syncPass({ reason: 'test' })
  assert.equal(firstSync.claimed, 1, '应自动领取 1 个任务')
  const afterClaim = await local.getTask(created.id)
  assert.equal(afterClaim.status, 'Accepted', '远程状态应变为 Accepted')
  assert.ok(store.getTask(created.id).claimedAt, '本地应记下领取时间')

  // ---- T3：执行并汇报进度（Accepted → In Progress）
  const report = await actions.report({
    id: created.id,
    type: 'PROGRESS',
    message: '已读完 state-machine.mjs，正在补测试。',
  })
  const afterReport = await local.getTask(created.id)
  assert.equal(afterReport.status, 'In Progress')
  assert.ok(report.text.includes('PROGRESS'))

  // ---- T4：提交成果等审核
  const submitted = await actions.submitReview({
    id: created.id,
    summary: '补了 10 条单元测试，非法迁移全部拒绝；node --test 全绿。',
    artifacts: [
      { name: 'test/state-machine.test.mjs', location: 'test/state-machine.test.mjs', purpose: '状态机单测', verified: 'node --test 全绿' },
    ],
  })
  assert.ok(submitted.ok)
  const afterSubmit = await local.getTask(created.id)
  assert.equal(afterSubmit.status, 'Review Requested')
  assert.ok(afterSubmit.resultSummary.includes('全绿'))
  assert.ok(afterSubmit.artifactLinks.includes('state-machine.test.mjs'))
  const reviewMessages = await local.listMessages(created.id)
  assert.ok(reviewMessages.some((message) => message.type === 'REVIEW_REQUEST'))

  // ---- T5：GPT 审核不通过
  await gptRequestChanges(local, created.id, '第 2 条验收标准缺测试：Done 状态不能回退，请补一条。')
  assert.equal((await local.getTask(created.id)).status, 'Changes Requested')

  // ---- T6：DSH 自动发现返工要求并拉取意见
  const syncAfterFeedback = await actions.syncPass({ reason: 'test' })
  assert.ok(syncAfterFeedback.feedback + syncAfterFeedback.details.length > 0)
  const feedback = await actions.applyFeedback({ id: created.id })
  assert.ok(feedback.ok)
  assert.ok(feedback.text.includes('第 2 条验收标准缺测试'))
  assert.equal((await local.getTask(created.id)).status, 'In Progress', '返工后应回到 In Progress')

  // ---- T7：修改后再次提交审核
  const resubmitted = await actions.submitReview({
    id: created.id,
    summary: '补了「终态无出边」的单测，并重跑全部测试。',
  })
  assert.ok(resubmitted.ok)
  assert.equal((await local.getTask(created.id)).status, 'Review Requested')

  // ---- T8：GPT 复核通过 → DSH 关闭任务
  await gptApprove(local, created.id)
  const completed = await actions.complete({ id: created.id, summary: '完成，已通过复核。' })
  assert.ok(completed.ok)
  const finalTask = await local.getTask(created.id)
  assert.equal(finalTask.status, 'Done')
  const messages = await local.listMessages(created.id)
  assert.ok(messages.some((message) => message.type === 'FINAL_REPORT'))
  assert.ok(messages.some((message) => message.type === 'REVIEW_FEEDBACK'))
  // 历史消息没有被覆盖（追加式）
  assert.ok(messages.filter((message) => message.type === 'REVIEW_REQUEST').length === 2)
})

test('T9：中断恢复——重启后不重复领取、不丢任务', async () => {
  const rig = await makeRig()
  const created = await gptCreateTask(rig.local)
  await rig.actions.syncPass({ reason: 'before-restart' })
  await rig.store.save()
  const claimedAt = rig.store.getTask(created.id).claimedAt
  assert.ok(claimedAt)

  // 模拟重启：同一 dataDir，全新实例
  const restarted = await restart(rig)
  const syncAgain = await restarted.actions.syncPass({ reason: 'after-restart' })
  assert.equal(syncAgain.claimed, 0, '重启后不应重复领取')
  assert.equal(restarted.store.getTask(created.id).claimedAt, claimedAt, '领取时间应被保留')
  assert.equal(restarted.store.getTask(created.id).attempts, 1, '不应重复计尝试次数')

  // ACK 只应有一条（幂等）
  const messages = await restarted.local.listMessages(created.id)
  assert.equal(messages.filter((message) => message.type === 'ACK').length, 1)

  // 远程被别人推进（例如 GPT 直接取消）后，重启同步应对齐而不是覆盖
  await restarted.local.updateTask(created.id, { status: 'Cancelled' })
  await restarted.actions.syncPass({ reason: 'reconcile' })
  assert.equal(restarted.store.getTask(created.id).status, 'Cancelled')
})

test('T9b：重启后仍能继续推进中断的任务', async () => {
  const rig = await makeRig()
  const created = await gptCreateTask(rig.local)
  await rig.actions.syncPass({ reason: 'claim' })
  await rig.actions.report({ id: created.id, type: 'PROGRESS', message: '做到一半' })
  await rig.store.save()

  const restarted = await restart(rig)
  const status = await restarted.actions.status()
  assert.ok(status.text.includes('In Progress'), '状态快照里应能看到中断的任务')
  const submitted = await restarted.actions.submitReview({ id: created.id, summary: '重启后继续做完' })
  assert.ok(submitted.ok)
  assert.equal((await restarted.local.getTask(created.id)).status, 'Review Requested')
})

test('T10：权限检查——需授权的任务不会自动执行，DSH 不能自己验收', async () => {
  const rig = await makeRig()
  const created = await gptCreateTask(rig.local, { title: '高风险改动', requiresApproval: true, riskLevel: 'High' })

  // 自动同步：不领需要授权的任务
  const sync = await rig.actions.syncPass({ reason: 'test' })
  assert.equal(sync.claimed, 0)
  assert.equal(sync.awaitingApproval, 1)
  assert.equal((await rig.local.getTask(created.id)).status, 'Ready')

  // 不带 userApproved 的领取被拒绝
  const denied = await rig.actions.accept({ id: created.id })
  assert.equal(denied.ok, false)
  assert.equal(denied.code, 'APPROVAL_REQUIRED')

  // 明确授权后可以领
  const accepted = await rig.actions.accept({ id: created.id, userApproved: true })
  assert.equal(accepted.ok, true)
  assert.equal((await rig.local.getTask(created.id)).status, 'Accepted')

  // DSH 不能自己把任务标成 Done
  await assert.rejects(
    () => rig.actions.complete({ id: created.id }),
    (error) => error instanceof BridgeError && error.code === 'CONFLICT'
  )

  // DSH 不能直接把状态改成 Review Requested（必须走 submitReview 的完整路径）
  await assert.rejects(
    () => rig.actions.report({ id: created.id, message: '想跳过', transition: 'Review Requested' }),
    (error) => error.code === 'INVALID_ARGUMENT'
  )

  // DSH 不能代替 GPT 审核通过
  await assert.rejects(
    () => rig.actions.report({ id: created.id, message: 'x', transition: 'Approved' }),
    (error) => error.code === 'INVALID_ARGUMENT'
  )
})

test('T10b：密钥不会被写进任务消息', async () => {
  const rig = await makeRig()
  const created = await gptCreateTask(rig.local)
  await rig.actions.syncPass({ reason: 'claim' })
  await rig.actions.report({
    id: created.id,
    type: 'PROGRESS',
    message: '调试时用了 token sk-abcdefghijklmnopqrstuvwxyz，请忽略',
  })
  const messages = await rig.local.listMessages(created.id)
  const progress = messages.find((message) => message.type === 'PROGRESS')
  assert.ok(progress, '应该有 PROGRESS 消息')
  assert.ok(!progress.content.includes('sk-abcdefghijklmnop'), '明文密钥不应出现在消息里')
  assert.ok(progress.content.includes('[REDACTED'))
})

test('非法状态迁移在真实调用路径上被拒绝', async () => {
  const rig = await makeRig()
  const created = await gptCreateTask(rig.local)
  // 还没领取就汇报
  await assert.rejects(
    () => rig.actions.report({ id: created.id, type: 'PROGRESS', message: 'x' }),
    (error) => error instanceof BridgeError && error.code === 'CONFLICT'
  )
  // 直接领取 Done 任务
  await rig.local.updateTask(created.id, { status: 'Done' })
  await assert.rejects(
    () => rig.actions.accept({ id: created.id }),
    (error) => error.code === 'CONFLICT'
  )
})

test('重复派发（同一个任务被写两次 Ready）不会执行两次', async () => {
  const rig = await makeRig()
  const created = await gptCreateTask(rig.local)
  await rig.actions.syncPass({ reason: 'first' })
  // GPT 侧由于重试又把状态写回 Ready
  await rig.local.updateTask(created.id, { status: 'Ready' })
  const second = await rig.actions.syncPass({ reason: 'second' })
  assert.equal(second.claimed, 0, '已领取过的任务不应再次领取')
})
