/**
 * Agent 角色与能力边界（DSH / Gemini）。
 *
 * 为什么单独成模块：
 *   - 「谁的任务」「谁能写哪个状态」「谁能发哪种消息」是三条独立规则，
 *     写进 actions 的 if 里会散、会漏；
 *   - DSH 与 Gemini 共用同一套 Notion 数据库，平台侧只能做到「页面级分享」，
 *     没有行级授权（Notion 页面写权限不是行级授权）。所以角色隔离是
 *     应用层策略，必须由每个入口（DSH 工具 / Gemini MCP adapter）都调用同一份规则，
 *     不能靠「调用方记得检查」。
 *
 * 诚实边界：
 *   - 这里是**应用层**隔离。如果 Gemini 拿到的是一个对该数据库有完整写权限的
 *     Notion integration token，它绕过 adapter 直接调 Notion API 仍然能越权；
 *     技术隔离要靠「只分享必要页面 / 独立 integration / 独立数据库」落地。
 *   - 本模块不验证 Notion 平台作者身份（那是 review-trust.mjs 的事）。
 */

import { BridgeError } from './errors.mjs'
import { DSH_WRITABLE_STATUSES } from './state-machine.mjs'

/** 消息里允许出现的收发方（与 notion-transport 的 Assigned To 枚举保持一致）。 */
export const PARTIES = Object.freeze(['GPT', 'DSH', 'Gemini', 'User'])

/** 全部消息类型（与 security.normalizeMessage / notion-transport 保持一致）。 */
export const MESSAGE_TYPES = Object.freeze([
  'TASK',
  'ACK',
  'PROGRESS',
  'BLOCKED',
  'REVIEW_REQUEST',
  'REVIEW_FEEDBACK',
  'DECISION_REQUEST',
  'DECISION',
  'FINAL_REPORT',
  'ERROR',
])

/**
 * 角色定义。
 * - taskOwner：该角色只能碰 `Assigned To` 等于它的任务；
 * - writableStatuses：该角色允许主动写出的目标状态；
 * - claimableStatuses：允许从哪些状态「领取」；
 * - messageTypes：允许以本角色身份发出的消息类型；
 * - recipients：允许发给谁。
 */
export const ROLES = Object.freeze({
  DSH: Object.freeze({
    name: 'DSH',
    taskOwner: 'DSH',
    writableStatuses: Object.freeze([...DSH_WRITABLE_STATUSES]),
    claimableStatuses: Object.freeze(['Ready']),
    messageTypes: Object.freeze([...MESSAGE_TYPES]),
    recipients: Object.freeze(['GPT', 'Gemini', 'User']),
  }),
  Gemini: Object.freeze({
    name: 'Gemini',
    taskOwner: 'Gemini',
    writableStatuses: Object.freeze(['Accepted', 'In Progress', 'Blocked', 'Review Requested', 'Cancelled']),
    claimableStatuses: Object.freeze(['Ready']),
    // Gemini 只能打招呼、报进度、报阻塞、交审核、求助、报错；
    // 不能发 REVIEW_FEEDBACK / DECISION / FINAL_REPORT（审核终态与最终关闭归 GPT/DSH）。
    messageTypes: Object.freeze(['ACK', 'PROGRESS', 'BLOCKED', 'REVIEW_REQUEST', 'DECISION_REQUEST', 'ERROR']),
    recipients: Object.freeze(['GPT', 'DSH', 'User']),
  }),
})

/** 取角色定义；未知角色抛 INVALID_ARGUMENT。 */
export function getRole(roleName) {
  const role = ROLES[roleName]
  if (!role) {
    throw new BridgeError('INVALID_ARGUMENT', `未知角色：${String(roleName)}（可用：${Object.keys(ROLES).join(' / ')}）`)
  }
  return role
}

/**
 * 任务归属校验：角色只能操作 Assigned To=自己的任务。
 * @param {'DSH'|'Gemini'} roleName
 * @param {object} task
 * @param {string} [action] 只用于错误信息
 */
export function assertRoleTask(roleName, task, action = '操作任务') {
  const role = getRole(roleName)
  if (!task || typeof task !== 'object' || !task.id) {
    throw new BridgeError('INVALID_ARGUMENT', `${action}需要任务对象`)
  }
  const owner = String(task.assignedTo || '').trim()
  if (owner !== role.taskOwner) {
    throw new BridgeError(
      'FORBIDDEN',
      `${role.name} 不能${action}：任务 ${task.taskId || task.id} 的 Assigned To=${owner || '(空)'}，只允许处理 Assigned To=${role.taskOwner} 的任务。`,
    )
  }
  return task
}

/** 目标状态是否在角色写权限内。 */
export function canRoleWriteStatus(roleName, to) {
  const role = getRole(roleName)
  return role.writableStatuses.includes(String(to || '').trim())
}

/** 断言目标状态可写；否则 FORBIDDEN。 */
export function assertRoleStatus(roleName, to, context = '') {
  const role = getRole(roleName)
  const status = String(to || '').trim()
  if (status === 'Done' && roleName !== 'DSH') {
    // Done 只能由 DSH 在 GPT 审核通过后写；Gemini 永不能写 Done。
    throw new BridgeError('FORBIDDEN', `${role.name} 不能把任务改成终态 ${status}${context ? `（${context}）` : ''}`)
  }
  if (!role.writableStatuses.includes(status)) {
    throw new BridgeError(
      'FORBIDDEN',
      `${role.name} 不能把状态改成 ${status || '(空)'}${context ? `（${context}）` : ''}；只允许 ${role.writableStatuses.join(' / ')}`,
    )
  }
  return status
}

/** 消息是否允许由该角色发出。 */
export function assertRoleMessage(roleName, message) {
  const role = getRole(roleName)
  const from = String(message && message.from ? message.from : '').trim()
  const to = String(message && message.to ? message.to : '').trim()
  const type = String(message && message.type ? message.type : '').trim().toUpperCase()
  if (from !== role.name) {
    throw new BridgeError('FORBIDDEN', `${role.name} 只能以自己的身份发消息（from=${role.name}），收到 from=${from || '(空)'}`)
  }
  if (!role.messageTypes.includes(type)) {
    throw new BridgeError('FORBIDDEN', `${role.name} 不能发 ${type || '(空)'} 类型消息；允许 ${role.messageTypes.join(' / ')}`)
  }
  if (!role.recipients.includes(to)) {
    throw new BridgeError('FORBIDDEN', `${role.name} 只能发给 ${role.recipients.join(' / ')}，收到 ${to || '(空)'}`)
  }
  return { from, to, type }
}

/** 角色的一句话说明（给文档/工具输出用）。 */
export function describeRole(roleName) {
  const role = getRole(roleName)
  return {
    name: role.name,
    taskOwner: role.taskOwner,
    writableStatuses: [...role.writableStatuses],
    claimableStatuses: [...role.claimableStatuses],
    messageTypes: [...role.messageTypes],
    recipients: [...role.recipients],
  }
}

export default {
  PARTIES,
  MESSAGE_TYPES,
  ROLES,
  getRole,
  assertRoleTask,
  canRoleWriteStatus,
  assertRoleStatus,
  assertRoleMessage,
  describeRole,
}
