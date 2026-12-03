import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import { promises as fs } from 'node:fs'
import { createStore } from '../lib/store.mjs'

async function tempDir() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'ab-store-'))
}

test('空目录初始化后快照可读', async () => {
  const dataDir = await tempDir()
  const store = createStore({ dataDir })
  await store.load()
  const snapshot = store.snapshot()
  assert.equal(snapshot.taskCount, 0)
  assert.equal(snapshot.lastSyncAt, '')
  assert.deepEqual(snapshot.byStatus, {})
})

test('upsert + save + 重新 load 后数据还在', async () => {
  const dataDir = await tempDir()
  const first = createStore({ dataDir })
  await first.load()
  first.upsertTask({ id: 'p1', taskId: 'AB-1', title: '任务一', status: 'Ready', revision: 'r1' })
  await first.save()

  const second = createStore({ dataDir })
  await second.load()
  const record = second.getTask('p1')
  assert.equal(record.title, '任务一')
  assert.equal(record.status, 'Ready')
  assert.equal(record.remoteRevision, 'r1')
})

test('messageCount（远程条数）与 lastSeenMessageCount（已处理）必须分开', async () => {
  const dataDir = await tempDir()
  const store = createStore({ dataDir })
  await store.load()
  store.upsertTask({ id: 'p1', status: 'Review Requested', revision: 'r1', messageCount: 3 })
  let record = store.getTask('p1')
  assert.equal(record.messageCount, 3)
  assert.equal(record.lastSeenMessageCount, 0, '同步顺手看到的条数不能算已处理')
  store.patchTask('p1', { lastSeenMessageCount: 3 })
  record = store.getTask('p1')
  assert.equal(record.lastSeenMessageCount, 3)
})

test('revision 变化时记一条 history', async () => {
  const dataDir = await tempDir()
  const store = createStore({ dataDir })
  await store.load()
  store.upsertTask({ id: 'p1', status: 'Ready', revision: 'r1' })
  store.upsertTask({ id: 'p1', status: 'Accepted', revision: 'r2' })
  store.upsertTask({ id: 'p1', status: 'Accepted', revision: 'r2' })
  const record = store.getTask('p1')
  assert.equal(record.history.length, 1, '同一 revision 不重复记')
  assert.equal(record.history[0].remoteStatus, 'Accepted')
})

test('canClaim 幂等：领取过就不能再领', async () => {
  const dataDir = await tempDir()
  const store = createStore({ dataDir })
  await store.load()
  const remote = { id: 'p1', status: 'Ready', revision: 'r1' }
  assert.equal(store.canClaim(remote).claimed, true)
  store.markClaimed(remote)
  assert.equal(store.canClaim(remote).claimed, false)
  // 重复 markClaimed 不改变首次领取时间
  const firstAt = store.getTask('p1').claimedAt
  store.markClaimed(remote)
  assert.equal(store.getTask('p1').claimedAt, firstAt)
  assert.equal(store.getTask('p1').attempts, 1)
})

test('有 sessionId 的任务视为已派发，不再领取', async () => {
  const dataDir = await tempDir()
  const store = createStore({ dataDir })
  await store.load()
  store.upsertTask({ id: 'p1', status: 'In Progress', revision: 'r1' })
  store.patchTask('p1', { sessionId: 's-1' })
  const claim = store.canClaim({ id: 'p1' })
  assert.equal(claim.claimed, false)
  assert.ok(claim.reason.includes('s-1'))
})

test('任务编号按天递增且格式正确', async () => {
  const dataDir = await tempDir()
  const store = createStore({ dataDir })
  await store.load()
  const first = store.nextTaskId()
  const second = store.nextTaskId()
  assert.match(first, /^AB-\d{8}-0001$/)
  assert.match(second, /^AB-\d{8}-0002$/)
})

test('自动派发限流按小时计', async () => {
  const dataDir = await tempDir()
  const store = createStore({ dataDir })
  await store.load()
  assert.equal(store.takeDispatchSlot(2).allowed, true)
  assert.equal(store.takeDispatchSlot(2).allowed, true)
  const third = store.takeDispatchSlot(2)
  assert.equal(third.allowed, false)
  assert.equal(third.used, 2)
})

test('state.json 损坏时备份原文件并重建，不静默清空', async () => {
  const dataDir = await tempDir()
  await fs.writeFile(path.join(dataDir, 'state.json'), '{ 这不是 JSON', 'utf8')
  const store = createStore({ dataDir })
  await store.load()
  assert.equal(store.snapshot().taskCount, 0)
  const files = await fs.readdir(dataDir)
  assert.ok(files.some((name) => name.startsWith('state.json.corrupt-')), `实际文件：${files.join(', ')}`)
})

test('journal 追加写且 recent() 能读到', async () => {
  const dataDir = await tempDir()
  const store = createStore({ dataDir })
  await store.load()
  await store.journal({ kind: 'claim', taskId: 'p1' })
  await store.journal({ kind: 'sync', detail: 'ok' })
  const recent = store.recent()
  assert.equal(recent.length, 2)
  assert.equal(recent[0].kind, 'claim')
  const raw = await fs.readFile(path.join(dataDir, 'journal.jsonl'), 'utf8')
  assert.equal(raw.trim().split(/\r?\n/).length, 2)
})

test('markError / clearError 记录并清除错误', async () => {
  const dataDir = await tempDir()
  const store = createStore({ dataDir })
  await store.load()
  store.upsertTask({ id: 'p1', status: 'In Progress', revision: 'r1' })
  store.markError('p1', new Error('网络抖动'))
  assert.ok(store.getTask('p1').lastError.includes('网络抖动'))
  assert.equal(store.getTask('p1').consecutiveErrors, 1)
  store.clearError('p1')
  assert.equal(store.getTask('p1').lastError, '')
})
