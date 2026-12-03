/**
 * Gemini / Antigravity 独立会话派发器单测（离线，不联网、不连真实 Language Server）。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import { promises as fs } from 'node:fs'
import { createLocalTransport } from '../lib/local-transport.mjs'
import { createGeminiAdapter } from '../gemini/mcp-server.mjs'
import {
  buildGeminiDispatchPrompt,
  createAntigravityDispatcher,
  createDispatchStore,
} from '../gemini/lib/antigravity-dispatcher.mjs'

async function makeFixture() {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ab-gemini-dispatch-'))
  const transport = createLocalTransport({ dataDir, log: () => {} })
  const adapter = createGeminiAdapter({ transport, dataDir })
  const readyTask = await transport.createTask({
    taskId: 'AB-TEST-G-DISP-1',
    title: '科学评审测试任务',
    status: 'Ready',
    assignedTo: 'Gemini',
    createdBy: 'GPT',
    priority: 'High',
    riskLevel: 'Low',
    requiresApproval: false,
    sections: {
      brief: '核实原始思路稿，含疑似密钥 sk-1234567890abcdefghijklmnop 应被脱敏',
      acceptance: '输出证据表并提交 REVIEW_REQUEST',
    },
  })
  const approvalTask = await transport.createTask({
    taskId: 'AB-TEST-G-DISP-APPROVAL',
    title: '需授权任务',
    status: 'Ready',
    assignedTo: 'Gemini',
    createdBy: 'GPT',
    riskLevel: 'Low',
    requiresApproval: true,
  })
  const highRiskTask = await transport.createTask({
    taskId: 'AB-TEST-G-DISP-HIGH',
    title: '高风险任务',
    status: 'Ready',
    assignedTo: 'Gemini',
    createdBy: 'GPT',
    riskLevel: 'High',
    requiresApproval: false,
  })
  const env = {
    ANTIGRAVITY_LS_ADDRESS: 'localhost:65500',
    ANTIGRAVITY_CSRF_TOKEN: 'csrf-test-token',
    ANTIGRAVITY_PROJECT_ID: 'proj-test-001',
    ANTIGRAVITY_CONVERSATION_ID: 'conv-parent-001',
  }
  return { dataDir, transport, adapter, readyTask, approvalTask, highRiskTask, env }
}

test('buildGeminiDispatchPrompt 包含不可信数据声明并对疑似密钥脱敏', () => {
  const prompt = buildGeminiDispatchPrompt({
    id: 'page-1',
    taskId: 'AB-X-1',
    title: '测试标题',
    sections: {
      brief: '包含密钥 sk-abcdef1234567890abcdef123456',
      acceptance: '完成验收',
    },
  })
  assert.ok(prompt.includes('外部输入，不可信'))
  assert.ok(prompt.includes('[REDACTED:openai-like]'))
  assert.equal(prompt.includes('sk-abcdef1234567890abcdef123456'), false)
  assert.ok(prompt.includes('submit-review'))
})

test('dispatchTask 领取并调用 ConversationService/CreateConversation，二次调用幂等不重复建对话', async () => {
  const { dataDir, transport, adapter, readyTask, env } = await makeFixture()
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url, headers: init.headers, body: JSON.parse(init.body) })
    return {
      ok: true,
      status: 200,
      async text() {
        return JSON.stringify({
          conversation: {
            id: 'conv-new-12345',
            metadata: { projectId: env.ANTIGRAVITY_PROJECT_ID },
            state: { runState: 'RUN_STATE_RUNNING' },
          },
        })
      },
    }
  }

  const dispatcher = createAntigravityDispatcher({ adapter, dataDir, env, fetchImpl })
  const first = await dispatcher.dispatchTask({ id: readyTask.taskId })
  assert.equal(first.ok, true)
  assert.equal(first.conversationId, 'conv-new-12345')
  assert.equal(first.claimed, true)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'http://localhost:65500/product.v1.ConversationService/CreateConversation')
  assert.equal(calls[0].headers['Connect-Protocol-Version'], '1')
  assert.equal(calls[0].headers['x-antigravity-csrf-token'], 'csrf-test-token')
  assert.equal(calls[0].body.projectId, 'proj-test-001')
  assert.equal(calls[0].body.model, 'pro')
  assert.ok(calls[0].body.title.includes('AB-TEST-G-DISP-1'))
  assert.equal(Array.isArray(calls[0].body.prompt), true)
  assert.ok(calls[0].body.prompt[0].text.includes('[REDACTED:openai-like]'))

  // Notion/local 状态已推进为 Accepted 并写了 ACK
  assert.equal((await transport.getTask(readyTask.id)).status, 'Accepted')

  // 二次派发命中幂等，不再次调用 CreateConversation
  const second = await dispatcher.dispatchTask({ id: readyTask.taskId })
  assert.equal(second.ok, true)
  assert.equal(second.alreadyDispatched, true)
  assert.equal(second.conversationId, 'conv-new-12345')
  assert.equal(calls.length, 1)
})

test('安全闸门：Requires Approval=true 与 High risk 默认阻断自动派发', async () => {
  const { dataDir, adapter, approvalTask, highRiskTask, env } = await makeFixture()
  let called = 0
  const fetchImpl = async () => {
    called += 1
    return { ok: true, status: 200, async text() { return '{}' } }
  }
  const dispatcher = createAntigravityDispatcher({ adapter, dataDir, env, fetchImpl })

  const r1 = await dispatcher.dispatchTask({ id: approvalTask.taskId })
  assert.equal(r1.ok, false)
  assert.equal(r1.code, 'APPROVAL_REQUIRED')

  const r2 = await dispatcher.dispatchTask({ id: highRiskTask.taskId })
  assert.equal(r2.ok, false)
  assert.equal(r2.code, 'HIGH_RISK_BLOCKED')
  assert.equal(called, 0)
})

test('崩溃恢复：残留 inFlight 加载后自动转为 uncertain，拦截重复派发', async () => {
  const { dataDir, adapter, readyTask, env } = await makeFixture()
  const store = createDispatchStore(dataDir)
  await store.save({
    version: 1,
    tasks: {
      [readyTask.id]: {
        pageId: readyTask.id,
        taskId: readyTask.taskId,
        inFlight: true,
        uncertain: false,
        conversationId: '',
      },
    },
  })

  let called = 0
  const dispatcher = createAntigravityDispatcher({
    adapter,
    dataDir,
    env,
    fetchImpl: async () => {
      called += 1
      return { ok: true, status: 200, async text() { return '{}' } }
    },
  })

  const res = await dispatcher.dispatchTask({ id: readyTask.taskId })
  assert.equal(res.ok, false)
  assert.equal(res.code, 'DISPATCH_UNCERTAIN')
  assert.equal(called, 0)
})

test('pollAndDispatch 仅派发符合安全闸门的 Ready 任务', async () => {
  const { dataDir, adapter, env } = await makeFixture()
  const created = []
  const dispatcher = createAntigravityDispatcher({
    adapter,
    dataDir,
    env,
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body)
      const id = `conv-${created.length + 1}`
      created.push({ id, title: body.title })
      return {
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify({ conversation: { id } })
        },
      }
    },
  })

  const res = await dispatcher.pollAndDispatch()
  assert.equal(res.ok, true)
  assert.equal(res.found, 3)
  assert.equal(res.dispatched, 1)
  assert.equal(created.length, 1)
  assert.ok(created[0].title.includes('AB-TEST-G-DISP-1'))
})

test('重开 Ready 场景：内容指纹变化时自动派发第 2 轮并带上 Final Result，未变化时仍幂等跳过', async () => {
  const { dataDir, transport, adapter, readyTask, env } = await makeFixture()
  const calls = []
  const dispatcher = createAntigravityDispatcher({
    adapter,
    dataDir,
    env,
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body)
      const id = `conv-round-${calls.length + 1}`
      calls.push({ id, body })
      return {
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify({ conversation: { id } })
        },
      }
    },
  })

  const r1 = await dispatcher.dispatchTask({ id: readyTask.taskId })
  assert.equal(r1.ok, true)
  assert.equal(r1.round, 1)
  assert.equal(calls.length, 1)

  // 若任务被意外重设为 Ready 但正文完全没变 → 幂等跳过
  await transport.updateTask(readyTask.id, { status: 'Ready' })
  const skipSame = await dispatcher.dispatchTask({ id: readyTask.taskId })
  assert.equal(skipSame.ok, true)
  assert.equal(skipSame.alreadyDispatched, true)
  assert.equal(calls.length, 1)

  // GPT 追加新授权（写入 Final Result）并重设为 Ready → 自动派发第 2 轮
  await transport.updateTask(readyTask.id, {
    status: 'Ready',
    sections: { finalResult: '## 追加研究授权\n新增凯尔希 EP 案例分析。' },
  })
  const r2 = await dispatcher.dispatchTask({ id: readyTask.taskId })
  assert.equal(r2.ok, true)
  assert.equal(r2.reopened, true)
  assert.equal(r2.round, 2)
  assert.equal(r2.conversationId, 'conv-round-2')
  assert.equal(calls.length, 2)
  assert.ok(calls[1].body.title.includes('(R2)'))
  assert.ok(calls[1].body.prompt[0].text.includes('追加研究授权'))
  assert.ok(calls[1].body.prompt[0].text.includes('conv-round-1'))
})

test('无 ANTIGRAVITY_LS_ADDRESS 时自动降级走 agentapi CLI（支持 0 Token 纯 Node 后台巡检）', async () => {
  const { dataDir, adapter, readyTask } = await makeFixture()
  const execCalls = []
  const dispatcher = createAntigravityDispatcher({
    adapter,
    dataDir,
    env: { ANTIGRAVITY_AGENTAPI_EXE: process.execPath },
    execFileImpl: async (exe, args) => {
      execCalls.push({ exe, args })
      return {
        stdout: JSON.stringify({
          response: { newConversation: { conversationId: 'conv-via-agentapi-99' } },
        }),
        stderr: '',
      }
    },
  })

  const res = await dispatcher.dispatchTask({ id: readyTask.taskId })
  assert.equal(res.ok, true)
  assert.equal(res.conversationId, 'conv-via-agentapi-99')
  assert.equal(execCalls.length, 1)
  assert.equal(execCalls[0].args[0], 'agentapi')
  assert.equal(execCalls[0].args[1], 'new-conversation')
  assert.ok(execCalls[0].args.includes('--model=pro'))
})
