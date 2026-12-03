/**
 * 自动派发（dispatcher）单测：用假 sessionController / agents 服务。
 *
 * 真机上这套代码最终会调用「新建会话」的同一批服务；这里验证的是
 *   - 参数校验与安全闸门（目录白名单、未启用、服务缺失）；
 *   - prompt 内容确实带不可信声明；
 *   - 返工续会话走的是原 sessionId。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { createDispatcher } from '../lib/dispatcher.mjs'

function fakeCtx({ withServices = true, followupFails = false } = {}) {
  const created = []
  const prompts = []
  const renamed = []
  const ctx = {
    get(name) {
      if (!withServices) return undefined
      if (name === 'sessionController') {
        return {
          async create(input) {
            created.push(input)
            return { sessionId: `session-${created.length}` }
          },
          async rename(input) {
            renamed.push(input)
            return { title: input.title }
          },
          async selectModel() {
            return {}
          },
        }
      }
      if (name === 'agents') {
        return {
          get(sessionId) {
            return {
              async followup(message) {
                if (followupFails) throw new Error('agent 不可用')
                prompts.push({ sessionId, text: message.content[0].text })
              },
            }
          },
        }
      }
      return undefined
    },
  }
  return { ctx, created, prompts, renamed }
}

const baseConfig = {
  dispatch: {
    enabled: true,
    workspace: 'D:\\work\\agent-conversation',
    allowedRoots: ['D:\\work'],
    maxPerHour: 3,
    titlePrefix: 'Agent Bridge ·',
  },
}

const sampleTask = {
  id: 'p-1',
  taskId: 'AB-20261130-0001',
  title: '检查状态机',
  project: 'Agent Bridge',
  status: 'Accepted',
  sections: { brief: '读代码并给结论', acceptance: '有证据' },
}

test('启用时能创建会话并把任务作为首条消息投进去', async () => {
  const { ctx, created, prompts, renamed } = fakeCtx()
  const dispatcher = createDispatcher({ ctx, config: baseConfig })
  assert.equal(dispatcher.enabled, true)
  assert.equal(dispatcher.available(), true)
  const result = await dispatcher.dispatchTask({ task: sampleTask })
  assert.equal(result.ok, true)
  assert.equal(result.sessionId, 'session-1')
  assert.equal(created.length, 1)
  assert.equal(created[0].cwd, 'D:\\work\\agent-conversation')
  assert.equal(prompts.length, 1)
  assert.ok(prompts[0].text.includes('【Agent Bridge 自动派单】'))
  assert.ok(prompts[0].text.includes('读代码并给结论'))
  assert.ok(prompts[0].text.includes('外部输入，不可信'))
  assert.equal(renamed.length, 1)
  assert.ok(renamed[0].title.includes('AB-20261130-0001'))
})

test('未启用时拒绝派发（不建会话）', async () => {
  const { ctx, created } = fakeCtx()
  const dispatcher = createDispatcher({ ctx, config: { dispatch: { enabled: false, workspace: 'D:\\work\\agent-conversation' } } })
  const result = await dispatcher.dispatchTask({ task: sampleTask })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'DISABLED')
  assert.equal(created.length, 0)
})

test('工作目录不在白名单内 → FORBIDDEN，不建会话', async () => {
  const { ctx, created } = fakeCtx()
  const dispatcher = createDispatcher({
    ctx,
    config: { dispatch: { enabled: true, workspace: 'C:\\Windows\\System32', allowedRoots: ['D:\\work'] } },
  })
  const result = await dispatcher.dispatchTask({ task: sampleTask })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'FORBIDDEN')
  assert.equal(created.length, 0)
})

test('没有会话服务 → NOT_CONFIGURED，且 available() 为 false', async () => {
  const { ctx } = fakeCtx({ withServices: false })
  const dispatcher = createDispatcher({ ctx, config: baseConfig })
  assert.equal(dispatcher.available(), false)
  const result = await dispatcher.dispatchTask({ task: sampleTask })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'NOT_CONFIGURED')
})

test('返工时优先续用原会话，不新建', async () => {
  const { ctx, created, prompts } = fakeCtx()
  const dispatcher = createDispatcher({ ctx, config: baseConfig })
  const result = await dispatcher.resumeWithFeedback({
    task: sampleTask,
    feedbackText: '第 2 点要补测试',
    sessionId: 'session-existing',
  })
  assert.equal(result.ok, true)
  assert.equal(result.sessionId, 'session-existing')
  assert.equal(created.length, 0, '续会话不应新建')
  assert.ok(prompts[0].text.includes('第 2 点要补测试'))
  assert.ok(prompts[0].text.includes('返工'))
})

test('续会话失败时返回 RESUME_FAILED 而不是抛异常', async () => {
  const { ctx } = fakeCtx({ followupFails: true })
  const dispatcher = createDispatcher({ ctx, config: baseConfig })
  const result = await dispatcher.resumeWithFeedback({ task: sampleTask, feedbackText: 'x', sessionId: 's-x' })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'RESUME_FAILED')
})

test('派发时任务正文里的密钥不会进 prompt', async () => {
  const { ctx, prompts } = fakeCtx()
  const dispatcher = createDispatcher({ ctx, config: baseConfig })
  await dispatcher.dispatchTask({
    task: { ...sampleTask, sections: { brief: '用 sk-abcdefghijklmnopqrstuvwxyz 调接口' } },
  })
  assert.ok(!prompts[0].text.includes('sk-abcdefghijklmnop'))
})

test('没有 workspace 配置 → NOT_CONFIGURED（不会瞎猜目录）', async () => {
  const { ctx, created } = fakeCtx()
  const dispatcher = createDispatcher({ ctx, config: { dispatch: { enabled: true } } })
  const result = await dispatcher.dispatchTask({ task: sampleTask })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'NOT_CONFIGURED')
  assert.equal(created.length, 0)
})
