/**
 * Gemini 最小能力 MCP adapter：
 *   - 只读/只写 Assigned To=Gemini 的任务；
 *   - 只能写 Accepted / In Progress / Blocked / Review Requested / Cancelled；
 *   - 没有 Approved / Changes Requested / Done / 任意建任务入口；
 *   - Requires Approval=true 的任务必须显式 userApproved=true 才能领取；
 *   - gemini_handshake 锁定唯一握手记录 AB-GEMINI-HANDSHAKE-01，幂等且状态不为 Ready；
 *   - 未配 token 时仍能完成 MCP 握手（initialize / tools/list），工具调用返回可读 NOT_CONFIGURED；
 *   - Windows DPAPI 凭据加密/解密往返可用；
 *   - JSON-RPC / MCP 形状可被客户端握手。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import { promises as fs } from 'node:fs'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createLocalTransport } from '../lib/local-transport.mjs'
import { createGeminiAdapter, handleRpc, TOOL_DEFINITIONS, HANDSHAKE_TASK_ID } from '../gemini/mcp-server.mjs'
import { isWindows, writeProtectedToken, readStoredToken, clearStoredTokens, DPAPI_FILENAME } from '../gemini/lib/dpapi-token.mjs'

const PKG_DIR = path.resolve(fileURLToPath(new URL('..', import.meta.url)))

async function makeAdapter() {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ab-gemini-'))
  const transport = createLocalTransport({ dataDir, log: () => {} })
  const geminiTask = await transport.createTask({
    title: 'Gemini 自己的任务',
    taskId: 'AB-TEST-G1',
    status: 'Ready',
    assignedTo: 'Gemini',
    createdBy: 'GPT',
    sections: { brief: '只读检查', acceptance: '1) 有结论' },
  })
  const dshTask = await transport.createTask({
    title: 'DSH 的任务',
    taskId: 'AB-TEST-D1',
    status: 'Ready',
    assignedTo: 'DSH',
    createdBy: 'GPT',
  })
  const adapter = createGeminiAdapter({ transport, dataDir })
  return { dataDir, transport, adapter, geminiTask, dshTask }
}

test('tools/list 只暴露 7 个受限工具，没有审核终态/关闭/任意建任务入口', () => {
  const names = TOOL_DEFINITIONS.map((tool) => tool.name)
  assert.deepEqual(names, [
    'gemini_list_tasks',
    'gemini_get_task',
    'gemini_claim_task',
    'gemini_report',
    'gemini_submit_review',
    'gemini_cancel_task',
    'gemini_handshake',
  ])
  for (const forbidden of ['approve', 'request_changes', 'complete', 'set_status', 'notion_write', 'create_task']) {
    assert.equal(names.some((name) => name.includes(forbidden)), false, `不应暴露 ${forbidden}`)
  }
})

test('列表/读取：Notion 尚未创建 Assigned To=Gemini 选项时，listTasks 优雅返回空列表', async () => {
  const { BridgeError } = await import('../lib/errors.mjs')
  const fakeTransport = {
    name: 'notion',
    async queryTasks() {
      throw new BridgeError('INVALID_ARGUMENT', 'Notion 拒绝了请求（HTTP 400）[validation_error]：select option "Gemini" not found for property "Assigned To".')
    },
  }
  const adapter = createGeminiAdapter({ transport: fakeTransport })
  const rows = await adapter.listTasks({ limit: 20 })
  assert.deepEqual(rows, [])
})

test('列表/读取：只能看到 Assigned To=Gemini 的任务', async () => {
  const { adapter, geminiTask, dshTask } = await makeAdapter()
  const rows = await adapter.listTasks({ limit: 20 })
  assert.deepEqual(rows.map((task) => task.id), [geminiTask.id])

  const detail = await adapter.getTaskDetail({ id: geminiTask.id })
  assert.ok(detail.text.includes('Gemini 自己的任务'))

  await assert.rejects(() => adapter.getTaskDetail({ id: dshTask.id }), (error) => error.code === 'FORBIDDEN')
})

test('领取：Gemini 任务 Ready → Accepted，重复领取幂等；DSH 任务被拒', async () => {
  const { adapter, transport, geminiTask, dshTask } = await makeAdapter()
  const claimed = await adapter.claimTask({ id: geminiTask.id })
  assert.ok(claimed.ok)
  assert.equal((await transport.getTask(geminiTask.id)).status, 'Accepted')
  const messages = await transport.listMessages(geminiTask.id)
  assert.equal(messages.filter((message) => message.type === 'ACK').length, 1)

  const again = await adapter.claimTask({ id: geminiTask.id })
  assert.ok(again.text.includes('无需重复领取'))

  await assert.rejects(() => adapter.claimTask({ id: dshTask.id }), (error) => error.code === 'FORBIDDEN')
})

test('领取：Requires Approval=true 的任务未授权被拒，显式 userApproved=true 放行', async () => {
  const { adapter, transport } = await makeAdapter()
  const gated = await transport.createTask({
    title: '高风险需授权任务',
    taskId: 'AB-TEST-G-APPROVAL',
    status: 'Ready',
    assignedTo: 'Gemini',
    createdBy: 'GPT',
    requiresApproval: true,
    riskLevel: 'High',
  })

  await assert.rejects(
    () => adapter.claimTask({ id: gated.id }),
    (error) => error.code === 'APPROVAL_REQUIRED',
  )
  assert.equal((await transport.getTask(gated.id)).status, 'Ready')

  const claimed = await adapter.claimTask({ id: gated.id, userApproved: true })
  assert.ok(claimed.ok)
  assert.equal((await transport.getTask(gated.id)).status, 'Accepted')
})

test('汇报：只允许 In Progress / Blocked；Changes Requested 汇报自动进入 In Progress；越权被拒', async () => {
  const { adapter, transport, geminiTask } = await makeAdapter()
  await adapter.claimTask({ id: geminiTask.id })

  const progress = await adapter.report({ id: geminiTask.id, type: 'PROGRESS', message: '开始检查' })
  assert.ok(progress.ok)
  assert.equal((await transport.getTask(geminiTask.id)).status, 'In Progress')

  // 模拟 GPT 退回修改
  await transport.updateTask(geminiTask.id, { status: 'Changes Requested' })
  const rework = await adapter.report({ id: geminiTask.id, type: 'PROGRESS', message: '开始返工' })
  assert.ok(rework.ok)
  assert.equal((await transport.getTask(geminiTask.id)).status, 'In Progress')

  await assert.rejects(
    () => adapter.report({ id: geminiTask.id, type: 'PROGRESS', transition: 'Approved', message: '伪造通过' }),
    (error) => error.code === 'INVALID_ARGUMENT',
  )
  // 适配器的 report 没有写 Approved 的入口；直接调底层也被角色策略拦住
  const { assertRoleStatus } = await import('../lib/agent-roles.mjs')
  assert.throws(() => assertRoleStatus('Gemini', 'Approved'), (error) => error.code === 'FORBIDDEN')
})

test('交审核：In Progress → Review Requested，写 REVIEW_REQUEST；没有 Done 入口', async () => {
  const { adapter, transport, geminiTask } = await makeAdapter()
  await adapter.claimTask({ id: geminiTask.id })
  await adapter.report({ id: geminiTask.id, type: 'PROGRESS', message: '做完了' })

  const submitted = await adapter.submitReview({ id: geminiTask.id, summary: '检查完成，结论正常。', artifacts: [{ name: 'report.md', location: 'gemini/report.md' }] })
  assert.ok(submitted.ok)
  const task = await transport.getTask(geminiTask.id)
  assert.equal(task.status, 'Review Requested')
  assert.ok(task.resultSummary.includes('检查完成'))
  const messages = await transport.listMessages(geminiTask.id)
  assert.ok(messages.some((message) => message.type === 'REVIEW_REQUEST'))
  assert.equal(Object.keys(adapter).includes('completeTask'), false)
})

test('取消：自己的非终态任务可取消，别人的任务被拒', async () => {
  const { adapter, transport, geminiTask, dshTask } = await makeAdapter()
  const cancelled = await adapter.cancelTask({ id: geminiTask.id, reason: '不需要了' })
  assert.ok(cancelled.ok)
  assert.equal((await transport.getTask(geminiTask.id)).status, 'Cancelled')
  await assert.rejects(() => adapter.cancelTask({ id: dshTask.id, reason: '越权' }), (error) => error.code === 'FORBIDDEN')
})

test('受限握手：固定唯一 AB-GEMINI-HANDSHAKE-01，幂等复用、状态不为 Ready、密钥脱敏', async () => {
  const { adapter, transport } = await makeAdapter()

  const first = await adapter.handshake({
    note: '附带假密钥测试 ntn_1234567890abcdefghij',
    permissionSummary: '角色隔离测试通过',
    readyForGT1: true,
  })
  assert.ok(first.ok)
  assert.equal(first.created, true)
  assert.equal(first.task.taskId, HANDSHAKE_TASK_ID)
  assert.equal(first.task.assignedTo, 'Gemini')
  assert.equal(first.task.createdBy, 'Gemini')
  assert.equal(first.task.status, 'Review Requested')

  const msgs1 = await transport.listMessages(first.task.id)
  assert.equal(msgs1.length, 1)
  assert.equal(msgs1[0].type, 'PROGRESS')
  assert.equal(msgs1[0].from, 'Gemini')
  assert.equal(msgs1[0].to, 'GPT')
  assert.equal(msgs1[0].content.includes('ntn_1234567890abcdefghij'), false, '握手消息必须脱敏疑似密钥')

  // 第二次握手复用同一条记录，不新建第二条
  const second = await adapter.handshake({ note: '二次确认', readyForGT1: true })
  assert.ok(second.ok)
  assert.equal(second.created, false)
  assert.equal(second.task.id, first.task.id)

  const allGemini = await transport.queryTasks({ assignedTo: 'Gemini', limit: 50 })
  assert.equal(allGemini.filter((t) => t.taskId === HANDSHAKE_TASK_ID).length, 1)
})

test('schema.json 与服务器实际工具定义一致（文档不漂移）', async () => {
  const text = await fs.readFile(path.join(PKG_DIR, 'gemini', 'schema.json'), 'utf8')
  const doc = JSON.parse(text)
  assert.deepEqual(doc.tools, JSON.parse(JSON.stringify(TOOL_DEFINITIONS)))
})

test('凭据存储：writeProtectedToken / readStoredToken / clearStoredTokens 往返正常（Windows 走 DPAPI 密文）', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ab-gemini-cred-'))
  const sample = 'ntn_test_fake_token_roundtrip_123456'
  const saved = await writeProtectedToken(dataDir, sample)
  if (isWindows()) {
    assert.equal(saved.storage, 'windows-dpapi')
    const rawOnDisk = await fs.readFile(path.join(dataDir, DPAPI_FILENAME), 'utf8')
    assert.equal(rawOnDisk.includes(sample), false, '磁盘上不得存放明文 token')
  }
  const readBack = await readStoredToken(dataDir)
  assert.equal(readBack.token, sample)
  if (isWindows()) assert.equal(readBack.source, 'dpapi')

  const removed = await clearStoredTokens(dataDir)
  assert.ok(removed.length >= 1)
  const afterClear = await readStoredToken(dataDir)
  assert.equal(afterClear.token, '')
})

test('进程级 MCP 握手：真实启动 mcp-server.mjs，initialize / tools/list / tools/call', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ab-gemini-proc-'))
  const configPath = path.join(dataDir, 'config.json')
  await fs.writeFile(configPath, JSON.stringify({ dataDir, backend: 'local' }), 'utf8')
  const transport = createLocalTransport({ dataDir, log: () => {} })
  await transport.createTask({ title: '进程级握手任务', taskId: 'AB-PROC-1', status: 'Ready', assignedTo: 'Gemini', createdBy: 'GPT' })

  const inputPath = path.join(dataDir, 'in.jsonl')
  const outputPath = path.join(dataDir, 'out.jsonl')
  const errorPath = path.join(dataDir, 'err.txt')
  const lines = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'gemini_list_tasks', arguments: {} } },
  ]
  await fs.writeFile(inputPath, `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`, 'utf8')

  const inHandle = await fs.open(inputPath, 'r')
  const outHandle = await fs.open(outputPath, 'w')
  const errHandle = await fs.open(errorPath, 'w')
  const result = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['gemini/mcp-server.mjs'], {
      cwd: PKG_DIR,
      env: { ...process.env, AB_GEMINI_CONFIG: configPath },
      stdio: [inHandle.fd, outHandle.fd, errHandle.fd],
    })
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error('MCP server 进程超时'))
    }, 15000)
    child.on('error', reject)
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve(code)
    })
  })
  await inHandle.close().catch(() => {})
  await outHandle.close().catch(() => {})
  await errHandle.close().catch(() => {})
  assert.equal(result, 0)

  const responses = (await fs.readFile(outputPath, 'utf8'))
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line))
  const byId = new Map(responses.map((response) => [response.id, response]))
  assert.equal(byId.get(1).result.protocolVersion, '2024-11-05')
  assert.equal(byId.get(2).result.tools.length, 7)
  assert.ok(byId.get(3).result.content[0].text.includes('进程级握手任务'))
})

test('进程级容错：Notion 未配 token 时仍可完成 MCP 握手，tools/call 返回可读 NOT_CONFIGURED', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ab-gemini-notok-'))
  const configPath = path.join(dataDir, 'config.json')
  await fs.writeFile(
    configPath,
    JSON.stringify({ dataDir, backend: 'notion', notion: { databaseId: '4289d790-a4d8-81fb-9aa3-eb0d60159cf8' } }),
    'utf8',
  )

  const inputPath = path.join(dataDir, 'in.jsonl')
  const outputPath = path.join(dataDir, 'out.jsonl')
  const errorPath = path.join(dataDir, 'err.txt')
  const lines = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'gemini_list_tasks', arguments: {} } },
  ]
  await fs.writeFile(inputPath, `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`, 'utf8')

  const inHandle = await fs.open(inputPath, 'r')
  const outHandle = await fs.open(outputPath, 'w')
  const errHandle = await fs.open(errorPath, 'w')
  const cleanEnv = { ...process.env, AB_GEMINI_CONFIG: configPath }
  delete cleanEnv.AB_GEMINI_NOTION_TOKEN
  delete cleanEnv.GEMINI_NOTION_TOKEN

  const result = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['gemini/mcp-server.mjs'], {
      cwd: PKG_DIR,
      env: cleanEnv,
      stdio: [inHandle.fd, outHandle.fd, errHandle.fd],
    })
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error('MCP server 进程超时'))
    }, 15000)
    child.on('error', reject)
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve(code)
    })
  })
  await inHandle.close().catch(() => {})
  await outHandle.close().catch(() => {})
  await errHandle.close().catch(() => {})
  assert.equal(result, 0)

  const responses = (await fs.readFile(outputPath, 'utf8'))
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line))
  const byId = new Map(responses.map((response) => [response.id, response]))
  assert.equal(byId.get(1).result.protocolVersion, '2024-11-05')
  assert.equal(byId.get(2).result.tools.length, 7)
  assert.equal(byId.get(3).result.isError, true)
  assert.ok(byId.get(3).result.content[0].text.includes('NOT_CONFIGURED'))
})

test('MCP JSON-RPC：initialize / tools/list / tools/call / 错误码', async () => {
  const { adapter, geminiTask } = await makeAdapter()

  const init = await handleRpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }, { adapter })
  assert.equal(init.result.protocolVersion, '2024-11-05')
  assert.ok(init.result.capabilities.tools)

  const list = await handleRpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, { adapter })
  assert.equal(list.result.tools.length, 7)

  const call = await handleRpc(
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'gemini_get_task', arguments: { id: geminiTask.id } } },
    { adapter },
  )
  assert.ok(call.result.content[0].text.includes('Gemini 自己的任务'))
  assert.equal(call.result.isError, undefined)

  const denied = await handleRpc(
    { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'gemini_complete_task', arguments: { id: geminiTask.id } } },
    { adapter },
  )
  assert.equal(denied.result.isError, true)

  const unknown = await handleRpc({ jsonrpc: '2.0', id: 5, method: 'no/such/method' }, { adapter })
  assert.equal(unknown.error.code, -32601)

  const bad = await handleRpc({ jsonrpc: '2.0', id: 6 }, { adapter })
  assert.equal(bad.error.code, -32600)

  const notification = await handleRpc({ jsonrpc: '2.0', method: 'notifications/initialized' }, { adapter })
  assert.equal(notification, null)
})
