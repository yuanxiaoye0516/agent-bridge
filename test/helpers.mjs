/**
 * 测试脚手架：每个用例一个临时 dataDir，用本地后端和假 dispatcher 跑，
 * 不碰网络、不碰真实 Notion、不碰用户数据。
 */

import os from 'node:os'
import path from 'node:path'
import { promises as fs } from 'node:fs'
import { createStore } from '../lib/store.mjs'
import { createTransportStack } from '../lib/transport.mjs'
import { createActions } from '../lib/actions.mjs'

export function stubDispatcher(overrides = {}) {
  return {
    enabled: false,
    available: () => false,
    workspace: '',
    allowedRoots: [],
    async dispatchTask() {
      return { ok: false, code: 'DISABLED', error: 'dispatch disabled in test' }
    },
    async resumeWithFeedback() {
      return { ok: false, code: 'DISABLED', error: 'dispatch disabled in test' }
    },
    ...overrides,
  }
}

/** 记录型 dispatcher：用来断言「该派发的时候派发了」。 */
export function recordingDispatcher() {
  const calls = []
  return {
    calls,
    enabled: true,
    available: () => true,
    workspace: '',
    allowedRoots: [],
    async dispatchTask(input) {
      calls.push({ kind: 'dispatch', input })
      return { ok: true, sessionId: `session-fake-${calls.length}`, warnings: [] }
    },
    async resumeWithFeedback(input) {
      calls.push({ kind: 'resume', input })
      return { ok: true, sessionId: input.sessionId }
    },
  }
}

export { fs, os, path }

/**
 * 建一个可用的测试环境。
 * @param {{ userConfig?: object, dispatcher?: object, dataDir?: string, store?: object }} [options]
 */
export async function makeRig(options = {}) {
  const dataDir = options.dataDir || (await fs.mkdtemp(path.join(os.tmpdir(), 'ab-rig-')))
  const config = {
    backend: 'local',
    poll: { enabled: false, intervalSeconds: 60, autoClaim: true },
    dispatch: { enabled: false },
    // 本地后端没有平台身份：离线测试显式开启「模拟身份」，作者 id 由 from 推导
    // （local:GPT / local:DSH）。真实 Notion 绝不这样信任。
    reviewTrust: { allowedAuthorIds: ['local:GPT'], allowLocalSimulated: true },
    ...(options.userConfig || {}),
  }
  const log = () => {}
  const store = options.store || createStore({ dataDir, log, backend: 'local' })
  await store.load()
  const transportStack = createTransportStack({ config, dataDir, log })
  const local = await transportStack.transport()
  const dispatcher = options.dispatcher || stubDispatcher()
  const actions = createActions({ transportStack, store, config, log, dispatcher })
  return { dataDir, config, store, transportStack, local, actions, dispatcher }
}

/** 模拟「DSH 重启」：同一份 dataDir，全新的 store / transportStack / actions 实例。 */
export async function restart(rig) {
  return makeRig({ dataDir: rig.dataDir, dispatcher: rig.dispatcher, userConfig: rig.config })
}

/** GPT 侧造一个待领取任务。 */
export async function gptCreateTask(local, overrides = {}) {
  return local.createTask({
    title: '检查 agent_bridge 的状态机实现',
    status: 'Ready',
    project: 'Agent Bridge',
    assignedTo: 'DSH',
    createdBy: 'GPT',
    priority: 'Normal',
    riskLevel: 'Low',
    sections: {
      brief: '读 lib/state-machine.mjs，确认所有非法迁移都被拒绝。',
      context: '项目根：D:\\work\\agent-conversation\\agent_bridge',
      constraints: '不要改公共接口；不要引入新依赖。',
      acceptance: '1) 非法迁移抛 CONFLICT；2) 终态无出边；3) 有单元测试覆盖。',
    },
    ...overrides,
  })
}

/** GPT 侧写审核意见并置为 Changes Requested。 */
export async function gptRequestChanges(local, taskId, content) {
  await local.appendMessage(taskId, {
    type: 'REVIEW_FEEDBACK',
    from: 'GPT',
    to: 'DSH',
    content: content || '第 2 条验收标准缺测试，请补 state-machine.test.mjs 并重跑。',
  })
  return local.updateTask(taskId, { status: 'Changes Requested' })
}

/** GPT 侧通过审核。 */
export async function gptApprove(local, taskId) {
  await local.appendMessage(taskId, { type: 'DECISION', from: 'GPT', to: 'DSH', content: '验收通过。' })
  return local.updateTask(taskId, { status: 'Approved' })
}
