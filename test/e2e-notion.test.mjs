/**
 * Notion 路径的端到端：actions / 状态机 / 安全层 全部走 `notion-transport`，
 * 底层是内存版 Notion HTTP 模拟器（test/fake-notion.mjs），**不联网**。
 *
 * 与 `e2e-local.test.mjs` 的区别：
 *   - 那个证明「业务逻辑对」；这个证明「业务逻辑 ↔ Notion 数据形状之间没有错位」
 *     （属性映射、8 分节、评论消息、revision、query filter、分页）。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import { promises as fs } from 'node:fs'
import { createStore } from '../lib/store.mjs'
import { createTransportStack } from '../lib/transport.mjs'
import { createActions } from '../lib/actions.mjs'
import { createFakeNotion } from './fake-notion.mjs'
import { stubDispatcher } from './helpers.mjs'

const TOKEN = 'ntn_fake_token_for_tests_only_0000'

async function notionRig({ dispatcher } = {}) {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ab-e2e-notion-'))
  const fake = createFakeNotion()
  const config = {
    backend: 'notion',
    notion: { fetchImpl: fake.fetch },
    poll: { enabled: false, autoClaim: true },
    dispatch: { enabled: false },
    // 模拟 GPT 的 Notion 账号是 fake 里的 gpt-user（评论作者 id 可切换）。
    reviewTrust: { allowedAuthorIds: ['gpt-user'] },
  }
  const log = () => {}
  const store = createStore({ dataDir, log, backend: 'notion' })
  await store.load()
  const transportStack = createTransportStack({
    config,
    dataDir,
    log,
    resolveNotionToken: async () => ({ token: TOKEN, source: 'test' }),
    resolveDatabaseId: async () => ({ id: fake.databaseId, source: 'test' }),
  })
  const transport = await transportStack.transport()
  const actions = createActions({ transportStack, store, config, log, dispatcher: dispatcher || stubDispatcher() })
  return { dataDir, fake, config, store, transport, actions }
}

/** GPT 侧：直接改 Notion 页面（模拟 GPT 用 Notion Connector 操作）。 */
async function gptCreateReadyTask(transport) {
  return transport.createTask({
    title: 'Notion 路径：检查状态机',
    status: 'Ready',
    project: 'Agent Bridge',
    assignedTo: 'DSH',
    createdBy: 'GPT',
    priority: 'Normal',
    riskLevel: 'Low',
    sections: {
      brief: '读 lib/state-machine.mjs，确认非法迁移全部拒绝。',
      context: '仓库：agent_bridge',
      constraints: '只读，不要改文件。',
      acceptance: '1) 给出结论；2) 指出风险或说明没有。',
    },
  })
}

test('Notion 路径：health / 收件箱 / 领取（T1–T2）', async () => {
  const rig = await notionRig()

  // T1：任务已经在「Notion」里
  const created = await gptCreateReadyTask(rig.transport)
  assert.ok(created.id)
  assert.equal(created.status, 'Ready')
  assert.ok(created.url.startsWith('https://www.notion.so/'))
  // 8 个分节都在
  for (const key of ['brief', 'context', 'constraints', 'acceptance', 'executionLog', 'deliverables', 'review', 'finalResult']) {
    assert.equal(typeof created.sections[key], 'string', `分节 ${key} 缺失`)
  }
  assert.equal(created.sections.brief, '读 lib/state-machine.mjs，确认非法迁移全部拒绝。')

  // health 走 /users/me + /databases/:id
  const status = await rig.actions.status()
  assert.ok(status.text.includes('notion'), `状态里应显示 notion 后端：${status.text.slice(0, 200)}`)
  assert.ok(status.health.ok, `health 应该 ok：${JSON.stringify(status.health)}`)

  // 收件箱
  const inbox = await rig.actions.inbox()
  assert.equal(inbox.ok, true)
  assert.equal(inbox.ready.length, 1)
  assert.ok(inbox.text.includes('待领取'))

  // T2：自动领取
  const sync = await rig.actions.syncPass({ reason: 'test' })
  assert.equal(sync.claimed, 1)
  assert.equal(sync.errors, 0, `同步不应报错：${JSON.stringify(sync.details)}`)
  const afterClaim = await rig.transport.getTask(created.id)
  assert.equal(afterClaim.status, 'Accepted', 'Notion 上的状态必须真的变成 Accepted')
  assert.ok(rig.store.getTask(created.id).claimedAt)

  // ACK 通过评论写回
  const messages = await rig.transport.listMessages(created.id)
  assert.equal(messages.filter((message) => message.type === 'ACK').length, 1)
  assert.equal(messages.filter((message) => message.type === 'ERROR').length, 0, '不应出现解析失败噪音')
})

test('Notion 路径：汇报 → 交审核 → GPT 驳回 → 返工 → 通过 → 关闭（T3–T8）', async () => {
  const rig = await notionRig()
  const created = await gptCreateReadyTask(rig.transport)
  await rig.actions.syncPass({ reason: 'claim' })

  // T3：汇报进度（Accepted → In Progress）
  await rig.actions.report({ id: created.id, type: 'PROGRESS', message: '读完状态机，结论：非法迁移全部拒绝。' })
  const afterReport = await rig.transport.getTask(created.id)
  assert.equal(afterReport.status, 'In Progress')
  assert.ok(afterReport.sections.executionLog === '' || afterReport.sections.executionLog.length >= 0)
  assert.ok(rig.store.getTask(created.id).status === 'In Progress')

  // T4：交审核（属性 + 分节 + REVIEW_REQUEST）
  const submitted = await rig.actions.submitReview({
    id: created.id,
    summary: '只读审查完成：非法迁移都抛 CONFLICT；无绕过路径。',
    artifacts: [
      { name: 'lib/state-machine.mjs', location: 'lib/state-machine.mjs', purpose: '被审查文件', verified: '人工通读 + 单测' },
    ],
  })
  assert.ok(submitted.ok, submitted.text)
  const afterSubmit = await rig.transport.getTask(created.id)
  assert.equal(afterSubmit.status, 'Review Requested')
  assert.ok(afterSubmit.resultSummary.includes('只读审查完成'), `Result Summary 没写进 Notion：${afterSubmit.resultSummary}`)
  assert.ok(afterSubmit.artifactLinks.includes('state-machine.mjs'), 'Artifact Links 没写进 Notion')
  assert.ok(afterSubmit.sections.deliverables.includes('state-machine.mjs'), 'Deliverables 分节没写进正文')

  // T5：GPT 驳回（用 gpt-user 的 Notion 账号写 REVIEW_FEEDBACK 评论 + 改状态）
  rig.fake.setCommentAuthor('gpt-user')
  await rig.transport.appendMessage(created.id, {
    type: 'REVIEW_FEEDBACK',
    from: 'GPT',
    to: 'DSH',
    content: '第 2 条验收标准没证据：把单测文件清单补进 Deliverables。',
  })
  rig.fake.setCommentAuthor('bot-user-id')
  await rig.transport.updateTask(created.id, { status: 'Changes Requested' })
  assert.equal((await rig.transport.getTask(created.id)).status, 'Changes Requested')

  // T6：DSH 发现意见并回到 In Progress
  const sync = await rig.actions.syncPass({ reason: 'feedback' })
  assert.equal(sync.errors, 0, JSON.stringify(sync.details))
  const feedback = await rig.actions.applyFeedback({ id: created.id })
  assert.ok(feedback.ok)
  assert.ok(feedback.text.includes('第 2 条验收标准没证据'), `没拉到意见：${feedback.text.slice(0, 300)}`)
  assert.equal((await rig.transport.getTask(created.id)).status, 'In Progress', '返工后应回到 In Progress')

  // T7：再次提交
  const resubmitted = await rig.actions.submitReview({
    id: created.id,
    summary: '已补 Deliverables：test/state-machine.test.mjs（10 例）。',
    deliverables: 'test/state-machine.test.mjs — 10 个用例，覆盖非法迁移。',
  })
  assert.ok(resubmitted.ok, resubmitted.text)
  const afterRe = await rig.transport.getTask(created.id)
  assert.equal(afterRe.status, 'Review Requested')
  assert.ok(afterRe.sections.deliverables.includes('10 个用例'))

  // T8：GPT 通过 → DSH 关闭
  rig.fake.setCommentAuthor('gpt-user')
  await rig.transport.appendMessage(created.id, { type: 'DECISION', from: 'GPT', to: 'DSH', content: '验收通过。' })
  rig.fake.setCommentAuthor('bot-user-id')
  await rig.transport.updateTask(created.id, { status: 'Approved' })
  const completed = await rig.actions.complete({ id: created.id, summary: '完成，已通过复核。' })
  assert.ok(completed.ok, completed.text)
  const finalTask = await rig.transport.getTask(created.id)
  assert.equal(finalTask.status, 'Done')
  assert.ok(finalTask.sections.finalResult.includes('完成'), 'Final Result 分节没写进正文')

  const messages = await rig.transport.listMessages(created.id)
  const types = messages.map((message) => message.type)
  assert.ok(types.includes('FINAL_REPORT'), `消息类型：${types.join(',')}`)
  assert.equal(types.filter((type) => type === 'REVIEW_REQUEST').length, 2, '两轮 REVIEW_REQUEST 都要保留（追加式）')
  assert.equal(types.filter((type) => type === 'ERROR').length, 0, '不应出现解析失败噪音')
})

test('Notion 路径：幂等——重复同步不会重复领取、不会重复写 ACK', async () => {
  const rig = await notionRig()
  const created = await gptCreateReadyTask(rig.transport)
  await rig.actions.syncPass({ reason: 'first' })
  const second = await rig.actions.syncPass({ reason: 'second' })
  assert.equal(second.claimed, 0)
  const messages = await rig.transport.listMessages(created.id)
  assert.equal(messages.filter((message) => message.type === 'ACK').length, 1)

  // GPT 侧又把状态写回 Ready（重试场景）也不该被再领
  await rig.transport.updateTask(created.id, { status: 'Ready' })
  const third = await rig.actions.syncPass({ reason: 'third' })
  assert.equal(third.claimed, 0, '已领取过的任务不应再次领取')
})

test('Notion 路径：revison 与 messageCount 语义正确（新意见能被识别）', async () => {
  const rig = await notionRig()
  const created = await gptCreateReadyTask(rig.transport)
  await rig.actions.syncPass({ reason: 'claim' })
  await rig.actions.report({ id: created.id, type: 'PROGRESS', message: '开始审查' })
  await rig.actions.submitReview({ id: created.id, summary: '第一轮' })

  const before = await rig.transport.getTask(created.id)
  // 评论文消息不更新 last_edited_time，但我们用「评论数」补偿，revision 必须变化
  rig.fake.setCommentAuthor('gpt-user')
  await rig.transport.appendMessage(created.id, { type: 'REVIEW_FEEDBACK', from: 'GPT', to: 'DSH', content: '改一下' })
  rig.fake.setCommentAuthor('bot-user-id')
  const after = await rig.transport.getTask(created.id)
  assert.notEqual(after.revision, before.revision, '写了新评论后 revision 必须变化')
  assert.ok(after.messageCount > before.messageCount, 'messageCount 必须增长')

  // store 里「已处理到第几条」不应被同步顺手推进：
  // 同步只对齐状态/remoteRevision，lastSeenMessageCount 只能由真正处理意见的动作推进。
  await rig.actions.syncPass({ reason: 'sync' })
  let record = rig.store.getTask(created.id)
  assert.equal(record.lastSeenMessageCount, 0, '同步不能把「已处理」推进到最新，否则新意见会被跳过')

  // 真正处理意见后，指针才前进
  await rig.actions.applyFeedback({ id: created.id })
  record = rig.store.getTask(created.id)
  assert.ok(record.lastSeenMessageCount > 0, 'applyFeedback 之后应记下已处理条数')
})

test('Notion 路径：需授权任务不会被自动领取（T10）', async () => {
  const rig = await notionRig()
  const created = await rig.transport.createTask({
    title: '高风险改动',
    status: 'Ready',
    assignedTo: 'DSH',
    createdBy: 'GPT',
    requiresApproval: true,
    riskLevel: 'High',
    sections: { brief: '改系统设置' },
  })
  const sync = await rig.actions.syncPass({ reason: 'test' })
  assert.equal(sync.claimed, 0)
  assert.equal(sync.awaitingApproval, 1)
  assert.equal((await rig.transport.getTask(created.id)).status, 'Ready')
  const denied = await rig.actions.accept({ id: created.id })
  assert.equal(denied.ok, false)
  assert.equal(denied.code, 'APPROVAL_REQUIRED')
})

test('Notion 路径：用 Task ID（非 uuid）当参数不会打出无效请求', async () => {
  // 回归：真实日志里踩过——agent 把「AB-SMOKE-20261201-01」当任务参数传，
  // 旧实现会直接 GET /pages/AB-SMOKE-... → Notion 400 uuid 校验，白丢一轮。
  const rig = await notionRig()
  const created = await gptCreateReadyTask(rig.transport)
  rig.fake.resetLog()
  const accepted = await rig.actions.accept({ id: created.taskId })
  assert.equal(accepted.ok, true, accepted.text)
  assert.equal((await rig.transport.getTask(created.id)).status, 'Accepted')
  const badRequests = rig.fake.requests.filter((request) => request.path.includes(created.taskId))
  assert.deepEqual(badRequests, [], `不应把 Task ID 当页面 id 发请求：${JSON.stringify(badRequests)}`)
})

test('Notion 路径：非法枚举/未知字段被拒，不会写坏页面', async () => {
  const rig = await notionRig()
  const created = await rig.transport.createTask({ title: 't', status: 'Ready', assignedTo: 'DSH', createdBy: 'GPT' })
  await assert.rejects(
    () => rig.transport.updateTask(created.id, { status: '瞎写' }),
    (error) => error.code === 'INVALID_ARGUMENT' || error.code === 'CONTRACT_INVALID'
  )
  await assert.rejects(
    () => rig.transport.updateTask(created.id, { sections: { 不存在: 'x' } }),
    (error) => error.code === 'INVALID_ARGUMENT'
  )
  // 页面状态没被写坏
  assert.equal((await rig.transport.getTask(created.id)).status, 'Ready')
})
