/**
 * 缺陷 1 回归：限流 / 失败 / 崩溃 / 重启 / 重复轮询 / 派发返回不确定 / 并发。
 *
 * 修复前的问题：领取时先扣每小时配额，派发失败或配额用尽后任务停在 Accepted、
 * 没有 sessionId，而 syncPass 只处理 Ready / Changes Requested → 任务永久悬挂。
 *
 * 修复后的语义（本文件逐条钉住）：
 *   - 限流跳过不烧尝试次数，跨小时/名额恢复后自动补派；
 *   - 明确失败（确定没建会话）有上限地重试；
 *   - 结果不确定（可能已建会话）永不自动重派，等人工核对；
 *   - 进程在派发中途崩溃 → 重启后标 uncertain，不重派；
 *   - 并发同步只跑一轮；
 *   - 已在执行（In Progress / 有 sessionId）的任务绝不重派。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { makeRig, restart, gptCreateTask, recordingDispatcher } from './helpers.mjs'

function dispatchConfig(overrides = {}) {
  return {
    dispatch: { enabled: true, workspace: 'D:\\work\\agent-conversation', maxPerHour: 3, maxRecoveryAttempts: 3, ...overrides },
  }
}

/** 可编程 dispatcher：按队列返回结果，记录调用次数。 */
function scriptedDispatcher(results) {
  const calls = []
  let index = 0
  return {
    calls,
    enabled: true,
    available: () => true,
    workspace: '',
    allowedRoots: [],
    async dispatchTask(input) {
      calls.push({ kind: 'dispatch', input })
      const next = results[Math.min(index, results.length - 1)]
      index += 1
      if (typeof next === 'function') return next(input)
      return next
    },
    async resumeWithFeedback(input) {
      calls.push({ kind: 'resume', input })
      return { ok: true, sessionId: input.sessionId }
    },
  }
}

test('限流：领取被限流后保持 Accepted，跨小时恢复自动补派', async () => {
  const dispatcher = recordingDispatcher()
  const rig = await makeRig({ userConfig: dispatchConfig({ maxPerHour: 1 }), dispatcher })
  const { local, actions, store } = rig

  // 先把本小时唯一的名额用掉
  assert.equal((await store.takeDispatchSlot(1)).allowed, true)

  const created = await gptCreateTask(local)
  const accepted = await actions.accept({ id: created.id })
  assert.ok(accepted.text.includes('限流'), accepted.text)
  assert.equal((await local.getTask(created.id)).status, 'Accepted', '限流时任务应停在 Accepted')
  assert.equal(store.getTask(created.id).sessionId, '', '不应有 sessionId')
  assert.equal(dispatcher.calls.length, 0, '限流时不应调用 dispatcher')

  // 模拟时间跨到下一个小时：把配额键改成上一小时
  store.state.counters.dispatch = { hourKey: '2000010100', count: 1 }

  const sync = await actions.syncPass({ reason: 'next-hour' })
  assert.equal(sync.dispatched, 1, `跨小时后应补派：${JSON.stringify(sync.details)}`)
  assert.equal(dispatcher.calls.length, 1)
  assert.equal((await local.getTask(created.id)).status, 'In Progress')
  assert.ok(store.getTask(created.id).sessionId, '应记录会话 id')
})

test('明确失败：保持 Accepted，下一轮有上限地重试成功', async () => {
  const dispatcher = scriptedDispatcher([
    { ok: false, code: 'INTERNAL', error: '建会话失败（确定没建出来）' },
    { ok: true, sessionId: 'session-recovered', warnings: [] },
  ])
  const rig = await makeRig({ userConfig: dispatchConfig(), dispatcher })
  const { local, actions, store } = rig
  const created = await gptCreateTask(local)

  const accepted = await actions.accept({ id: created.id })
  assert.equal((await local.getTask(created.id)).status, 'Accepted')
  assert.equal(store.getTask(created.id).dispatchAttempts, 1)
  assert.equal(store.getTask(created.id).dispatchUncertain, false)
  assert.ok(accepted.text.includes('下一轮同步'), accepted.text)

  const sync = await actions.syncPass({ reason: 'retry' })
  assert.equal(sync.dispatched, 1, JSON.stringify(sync.details))
  assert.equal(dispatcher.calls.length, 2)
  const record = store.getTask(created.id)
  assert.equal(record.sessionId, 'session-recovered')
  assert.equal(record.dispatchUncertain, false)
})

test('派发返回不确定：记录会话，永不自动重派', async () => {
  const dispatcher = scriptedDispatcher([
    { ok: false, code: 'PROMPT_FAILED', error: '首条消息没发出去', sessionId: 'session-uncertain', uncertain: true },
  ])
  const rig = await makeRig({ userConfig: dispatchConfig(), dispatcher })
  const { local, actions, store } = rig
  const created = await gptCreateTask(local)

  const accepted = await actions.accept({ id: created.id })
  assert.ok(accepted.text.includes('不确定'), accepted.text)
  assert.equal(store.getTask(created.id).sessionId, 'session-uncertain')
  assert.equal(store.getTask(created.id).dispatchUncertain, true)
  assert.equal((await local.getTask(created.id)).status, 'Accepted')

  const sync = await actions.syncPass({ reason: 'must-not-redispatch' })
  assert.equal(sync.dispatched, 0, '结果不确定时不得自动重派')
  assert.equal(dispatcher.calls.length, 1, 'dispatcher 只能被调用一次')
  assert.ok(sync.details.some((line) => line.includes('不确定')), JSON.stringify(sync.details))
})

test('崩溃恢复：派发中途进程退出 → 重启后标不确定，不重派', async () => {
  const dispatcher = recordingDispatcher()
  // 先用一个「没有会话服务」的 dispatcher，让领取后停在 Accepted（不自动派发）
  const rig = await makeRig({ userConfig: dispatchConfig() })
  const { local, actions, store } = rig
  const created = await gptCreateTask(local)

  await actions.accept({ id: created.id })
  assert.equal((await local.getTask(created.id)).status, 'Accepted')

  // 模拟「写前标记已落盘，但进程在 dispatcher 返回前死掉」
  store.beginDispatch(created.id)
  await store.save() // beginDispatch 内部是 fire-and-forget；测试里显式等落盘

  const revived = await makeRig({ dataDir: rig.dataDir, userConfig: rig.config, dispatcher })
  const record = revived.store.getTask(created.id)
  assert.equal(record.dispatchInFlight, false, '重启后写前标记必须清掉')
  assert.equal(record.dispatchUncertain, true, '重启后必须判为结果不确定')
  assert.ok(record.history.some((entry) => entry.kind === 'dispatch-crash'))

  const sync = await revived.actions.syncPass({ reason: 'after-crash' })
  assert.equal(sync.dispatched, 0)
  assert.equal(dispatcher.calls.length, 0, '崩溃恢复后不得自动重派')
  assert.ok(sync.details.some((line) => line.includes('不确定')), JSON.stringify(sync.details))
})

test('重试上限：一直失败就停下，不无限烧配额', async () => {
  const dispatcher = scriptedDispatcher([{ ok: false, code: 'INTERNAL', error: 'boom' }])
  const rig = await makeRig({ userConfig: dispatchConfig({ maxRecoveryAttempts: 2 }), dispatcher })
  const { local, actions, store } = rig
  const created = await gptCreateTask(local)

  await actions.accept({ id: created.id }) // 第 1 次
  await actions.syncPass({ reason: 'retry-1' }) // 第 2 次
  const callsAfterTwo = dispatcher.calls.length
  assert.equal(callsAfterTwo, 2)

  const third = await actions.syncPass({ reason: 'retry-2' })
  assert.equal(dispatcher.calls.length, callsAfterTwo, '达到上限后不得再调用 dispatcher')
  assert.ok(third.details.some((line) => line.includes('停止')), JSON.stringify(third.details))
  assert.equal((await local.getTask(created.id)).status, 'Accepted')
})

test('遗留 Accepted 无 sessionId：安全恢复一次', async () => {
  const dispatcher = recordingDispatcher()
  const rig = await makeRig({ userConfig: dispatchConfig(), dispatcher })
  const { local, actions, store } = rig
  const created = await gptCreateTask(local)

  // 模拟旧版本留下的状态：远程 Accepted，本地只有领取记录，没有任何派发字段
  await local.updateTask(created.id, { status: 'Accepted' })
  store.upsertTask(await local.getTask(created.id), { source: 'legacy' })
  store.markClaimed(await local.getTask(created.id))

  const sync = await actions.syncPass({ reason: 'legacy-recovery' })
  assert.equal(sync.dispatched, 1, JSON.stringify(sync.details))
  assert.equal(dispatcher.calls.length, 1)
  assert.equal((await local.getTask(created.id)).status, 'In Progress')
})

test('并发同步：只跑一轮，dispatcher 只调用一次', async () => {
  const dispatcher = recordingDispatcher()
  const rig = await makeRig({ userConfig: dispatchConfig(), dispatcher })
  const { local, actions } = rig
  const created = await gptCreateTask(local)

  const [first, second] = await Promise.all([
    actions.syncPass({ reason: 'concurrent-a' }),
    actions.syncPass({ reason: 'concurrent-b' }),
  ])
  const codes = [first.code, second.code].filter(Boolean)
  assert.ok(codes.includes('BUSY'), `并发同步应有一轮返回 BUSY：${JSON.stringify([first, second])}`)
  assert.equal(dispatcher.calls.length, 1, '同一任务只能派发一次')
})

test('应急回滚开关：recoverAccepted=false 时不自动补派', async () => {
  const dispatcher = recordingDispatcher()
  const rig = await makeRig({ userConfig: dispatchConfig({ recoverAccepted: false }), dispatcher })
  const { local, actions } = rig
  const created = await gptCreateTask(local)
  await local.updateTask(created.id, { status: 'Accepted' })
  rig.store.upsertTask(await local.getTask(created.id), { source: 'legacy' })
  rig.store.markClaimed(await local.getTask(created.id))

  const sync = await actions.syncPass({ reason: 'rollback' })
  assert.equal(sync.dispatched, 0)
  assert.equal(dispatcher.calls.length, 0)
  assert.equal((await local.getTask(created.id)).status, 'Accepted')
})

test('已在执行的任务不会被重派', async () => {
  const dispatcher = recordingDispatcher()
  const rig = await makeRig({ userConfig: dispatchConfig(), dispatcher })
  const { local, actions } = rig
  const created = await gptCreateTask(local)

  const accepted = await actions.accept({ id: created.id })
  assert.equal((await local.getTask(created.id)).status, 'In Progress')
  assert.equal(dispatcher.calls.length, 1)

  await actions.syncPass({ reason: 'steady' })
  await actions.syncPass({ reason: 'steady-2' })
  assert.equal(dispatcher.calls.length, 1, 'In Progress 任务不得重派')
  assert.ok(accepted.text.includes('已自动派发'))
})
