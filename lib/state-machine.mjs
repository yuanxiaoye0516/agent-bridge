/**
 * 任务状态机（唯一权威）。
 *
 * 设计约束（来自 SPEC §3.1 / §7.9 / §7.10）：
 *   - 只有表里列出的迁移是合法的；非法迁移一律拒绝，不「尽力而为」。
 *   - 终态（Done / Cancelled）不可再出发。
 *   - DSH 侧只允许主动发起其中一部分迁移（见 OWNED_BY.dsh），
 *     GPT 侧的状态由 GPT 写、DSH 只读；两边都改同一个字段时以「谁有权」为准。
 *   - 中断后能恢复：ACTIVE_STATUSES 里的任务在重启后必须重新核对远程状态。
 */

/** 标准状态枚举（写出去一律用这个写法，带空格）。 */
export const STATUSES = Object.freeze([
  'Draft',
  'Ready',
  'Accepted',
  'In Progress',
  'Blocked',
  'Review Requested',
  'Changes Requested',
  'Approved',
  'Done',
  'Cancelled',
])

/** 合法迁移表。key 是当前状态，value 是允许到达的状态。 */
export const TRANSITIONS = Object.freeze({
  Draft: Object.freeze(['Ready', 'Cancelled']),
  Ready: Object.freeze(['Accepted', 'Cancelled']),
  Accepted: Object.freeze(['In Progress', 'Blocked', 'Cancelled']),
  'In Progress': Object.freeze(['Blocked', 'Review Requested', 'Cancelled']),
  Blocked: Object.freeze(['In Progress', 'Cancelled']),
  'Review Requested': Object.freeze(['Approved', 'Changes Requested', 'Cancelled']),
  'Changes Requested': Object.freeze(['In Progress', 'Cancelled']),
  Approved: Object.freeze(['Done']),
  Done: Object.freeze([]),
  Cancelled: Object.freeze([]),
})

/** 终态：不再有出边。 */
export const TERMINAL_STATUSES = Object.freeze(['Done', 'Cancelled'])

/** 「未完成且可能被中断」的状态：重启后必须核对。 */
export const ACTIVE_STATUSES = Object.freeze(['Accepted', 'In Progress', 'Blocked', 'Changes Requested'])

/**
 * DSH 有权写出的目标状态。
 * Accepted/In Progress/Blocked/Review Requested/Cancelled 由 DSH 写；
 * Approved/Changes Requested/Done 由 GPT 写，DSH 只能读。
 * Ready/Draft 由创建者（通常是 GPT）写。
 */
export const DSH_WRITABLE_STATUSES = Object.freeze([
  'Accepted',
  'In Progress',
  'Blocked',
  'Review Requested',
  'Cancelled',
])

/** 宽松读：把常见变体归一化成标准写法；认不出来返回 null。 */
export function normalizeStatus(raw) {
  if (raw === null || raw === undefined) return null
  const text = String(raw).trim()
  if (!text) return null
  const wanted = text.toLowerCase().replace(/[\s_-]+/g, '')
  for (const status of STATUSES) {
    if (status.toLowerCase().replace(/[\s_-]+/g, '') === wanted) return status
  }
  return null
}

export function isStatus(value) {
  return STATUSES.includes(value)
}

export function isTerminal(status) {
  return TERMINAL_STATUSES.includes(status)
}

export function isActive(status) {
  return ACTIVE_STATUSES.includes(status)
}

/** 某个状态允许的去向（副本，调用方可随意改）。 */
export function allowedFrom(status) {
  return Array.isArray(TRANSITIONS[status]) ? [...TRANSITIONS[status]] : []
}

/** 从 from 到 to 是否合法。同状态不算迁移，返回 false。 */
export function canTransition(from, to) {
  const a = normalizeStatus(from)
  const b = normalizeStatus(to)
  if (a === null || b === null) return false
  return allowedFrom(a).includes(b)
}

/**
 * 断言迁移合法；不合法抛 BridgeError('CONFLICT')。
 * @throws {import('./errors.mjs').BridgeError}
 */
export function assertTransition(from, to, context = '') {
  const a = normalizeStatus(from)
  const b = normalizeStatus(to)
  if (a === null) throw new BridgeErrorFactory('CONTRACT_INVALID', `未知的当前状态：${String(from)}`, { context })
  if (b === null) throw new BridgeErrorFactory('CONTRACT_INVALID', `未知的目标状态：${String(to)}`, { context })
  if (a === b) throw new BridgeErrorFactory('CONFLICT', `状态已经是 ${a}，无需迁移`, { context })
  if (!allowedFrom(a).includes(b)) {
    throw new BridgeErrorFactory('CONFLICT', `非法状态迁移：${a} → ${b}（${a} 只允许 → ${allowedFrom(a).join(' / ') || '无'}）`, { context })
  }
  return { from: a, to: b }
}

// 这里用懒引用，避免 errors.mjs 与 state-machine.mjs 之间形成初始化环。
import { BridgeError as _BridgeError } from './errors.mjs'
/** @param {string} code @param {string} message @param {{context?: string}} [options] */
function BridgeErrorFactory(code, message, options = {}) {
  return new _BridgeError(code, options.context ? `${message}（${options.context}）` : message)
}

/**
 * 给模型的一句话「当前状态该做什么」。
 * 工具在 bridge_inbox / bridge_status 里用它提示下一步，避免模型乱迁移状态。
 */
export function guidance(status) {
  switch (status) {
    case 'Ready':
      return '待领取：用 bridge_accept 领取。'
    case 'Accepted':
      return '已领取：开始执行时用 bridge_report transition=In Progress 或首个 PROGRESS 汇报。'
    case 'In Progress':
      return '执行中：用 bridge_report 记进度；做完用 bridge_submit_review 交审核。'
    case 'Blocked':
      return '受阻：解决后 bridge_report transition=In Progress；需要 GPT/用户决策用 bridge_reply type=DECISION_REQUEST。'
    case 'Review Requested':
      return '等 GPT 审核：用 bridge_apply_feedback 拉取意见（GPT 写入后才会有）。'
    case 'Changes Requested':
      return '要返工：读意见 → 修改 → bridge_submit_review 再次提交。'
    case 'Approved':
      return '已通过：用 bridge_complete 收尾（status=Done）。'
    case 'Draft':
      return '草稿：还没派发，等创建者改为 Ready。'
    case 'Done':
      return '已关闭。'
    case 'Cancelled':
      return '已取消。'
    default:
      return ''
  }
}

export default {
  STATUSES,
  TRANSITIONS,
  TERMINAL_STATUSES,
  ACTIVE_STATUSES,
  DSH_WRITABLE_STATUSES,
  normalizeStatus,
  isStatus,
  isTerminal,
  isActive,
  allowedFrom,
  canTransition,
  assertTransition,
  guidance,
}
