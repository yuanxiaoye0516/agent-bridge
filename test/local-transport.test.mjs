import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import { promises as fs } from 'node:fs'
import { createLocalTransport } from '../lib/local-transport.mjs'
import { BridgeError } from '../lib/errors.mjs'

async function makeTransport() {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ab-local-'))
  return { transport: createLocalTransport({ dataDir }), dataDir }
}

test('health 报告本地后端可用', async () => {
  const { transport } = await makeTransport()
  const health = await transport.health()
  assert.equal(health.ok, true)
  assert.equal(health.backend, 'local')
})

test('createTask → getTask 往返，8 个 section 都在', async () => {
  const { transport } = await makeTransport()
  const created = await transport.createTask({
    title: '测试任务',
    status: 'Ready',
    sections: { brief: '目标', acceptance: '标准' },
  })
  assert.ok(created.id)
  assert.match(created.taskId, /^LB-\d{8}-\d{4}$/)
  const fetched = await transport.getTask(created.id)
  assert.equal(fetched.title, '测试任务')
  assert.equal(fetched.status, 'Ready')
  for (const key of ['brief', 'context', 'constraints', 'acceptance', 'executionLog', 'deliverables', 'review', 'finalResult']) {
    assert.equal(typeof fetched.sections[key], 'string', `section ${key} 必须是字符串`)
  }
  assert.equal(fetched.sections.brief, '目标')
  assert.equal(fetched.sections.context, '')
})

test('updateTask 只改给出的字段', async () => {
  const { transport } = await makeTransport()
  const created = await transport.createTask({ title: 't', status: 'Ready', project: 'P', sections: { brief: 'b' } })
  const updated = await transport.updateTask(created.id, { status: 'Accepted' })
  assert.equal(updated.status, 'Accepted')
  assert.equal(updated.title, 't')
  assert.equal(updated.project, 'P')
  assert.equal(updated.sections.brief, 'b')
})

test('revision 在更新与追加消息后都会变化', async () => {
  const { transport } = await makeTransport()
  const created = await transport.createTask({ title: 't' })
  const before = created.revision
  const updated = await transport.updateTask(created.id, { status: 'Accepted' })
  const afterUpdate = updated.revision
  assert.notEqual(afterUpdate, before)
  await transport.appendMessage(created.id, { type: 'ACK', from: 'DSH', to: 'GPT', content: '收到' })
  const afterMessage = (await transport.getTask(created.id)).revision
  assert.notEqual(afterMessage, afterUpdate)
})

test('appendMessage → listMessages 往返，按时间正序', async () => {
  const { transport } = await makeTransport()
  const created = await transport.createTask({ title: 't' })
  await transport.appendMessage(created.id, { type: 'ACK', from: 'DSH', to: 'GPT', content: '第一条', at: '2026-11-30T01:00:00.000Z' })
  await transport.appendMessage(created.id, { type: 'PROGRESS', from: 'DSH', to: 'GPT', content: '第二条', at: '2026-11-30T02:00:00.000Z' })
  const messages = await transport.listMessages(created.id)
  assert.equal(messages.length, 2)
  assert.equal(messages[0].content, '第一条')
  assert.equal(messages[1].type, 'PROGRESS')
  assert.ok(messages[0].id)
})

test('queryTasks：按状态/指派过滤，按 updatedAt 倒序', async () => {
  const { transport } = await makeTransport()
  const a = await transport.createTask({ title: 'a', status: 'Ready' })
  await new Promise((resolve) => setTimeout(resolve, 5))
  const b = await transport.createTask({ title: 'b', status: 'In Progress' })
  const ready = await transport.queryTasks({ statuses: ['Ready'] })
  assert.deepEqual(ready.map((task) => task.id), [a.id])
  const all = await transport.queryTasks({})
  assert.equal(all[0].id, b.id, '更新的在前')
  const wrongAssignee = await transport.queryTasks({ assignedTo: 'User' })
  assert.equal(wrongAssignee.length, 0)
})

test('不存在的任务抛 NOT_FOUND', async () => {
  const { transport } = await makeTransport()
  await assert.rejects(() => transport.getTask('不存在'), (error) => error instanceof BridgeError && error.code === 'NOT_FOUND')
})

test('未知状态写法归一化，非法状态拒绝', async () => {
  const { transport } = await makeTransport()
  const created = await transport.createTask({ title: 't', status: 'in-progress' })
  assert.equal(created.status, 'In Progress')
  await assert.rejects(
    () => transport.createTask({ title: 'x', status: '瞎写' }),
    (error) => error.code === 'CONTRACT_INVALID' || error.code === 'INVALID_ARGUMENT'
  )
})

test('requiresApproval 与 dueDate 如实保存', async () => {
  const { transport } = await makeTransport()
  const created = await transport.createTask({ title: 't', requiresApproval: true, dueDate: '2026-12-01T00:00:00.000Z' })
  assert.equal(created.requiresApproval, true)
  assert.equal(created.dueDate, '2026-12-01T00:00:00.000Z')
})

test('数据落盘后新实例读得到（持久化）', async () => {
  const { transport, dataDir } = await makeTransport()
  const created = await transport.createTask({ title: '持久化' })
  const second = createLocalTransport({ dataDir })
  const fetched = await second.getTask(created.id)
  assert.equal(fetched.title, '持久化')
})

test('reset 清空本地库', async () => {
  const { transport } = await makeTransport()
  await transport.createTask({ title: 't' })
  await transport.reset()
  assert.equal((await transport.queryTasks({})).length, 0)
})

test('损坏的 local-backend.json 会被备份并重建', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ab-local-'))
  await fs.writeFile(path.join(dataDir, 'local-backend.json'), 'not json at all', 'utf8')
  const transport = createLocalTransport({ dataDir })
  assert.equal((await transport.queryTasks({})).length, 0)
  const files = await fs.readdir(dataDir)
  assert.ok(files.some((name) => name.includes('corrupt')))
})

test('跨进程可见：另一个实例写入后，本实例能读到（不吃内存缓存）', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ab-local-'))
  const reader = createLocalTransport({ dataDir })
  assert.equal((await reader.queryTasks({})).length, 0, '先让 reader 建立一个空视图')
  // 模拟 CLI（另一个进程）写文件
  const writer = createLocalTransport({ dataDir })
  const created = await writer.createTask({ title: 'CLI 造的任务', status: 'Ready' })
  const seen = await reader.queryTasks({})
  assert.equal(seen.length, 1, 'reader 必须看到另一个实例刚写的任务')
  assert.equal(seen[0].id, created.id)
})
