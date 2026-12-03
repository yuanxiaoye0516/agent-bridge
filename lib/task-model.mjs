/**
 * 任务对象归一化 + 给模型看的文本渲染。
 *
 * Transport 负责「怎么拿到」，这一层负责「拿到的东西可信不可信、怎么展示」。
 * 宽松读：字段缺失补默认值、状态写法归一化；
 * 严格写：写回远程之前必须过 state-machine 与 security。
 */

import { BridgeError } from './errors.mjs'
import { normalizeStatus, isStatus } from './state-machine.mjs'
import { sanitizeText, MAX_SECTION_CHARS, MAX_SUMMARY_CHARS, MAX_ARTIFACT_LINKS_CHARS, MAX_TITLE_CHARS } from './security.mjs'

export const SECTION_KEYS = Object.freeze(['brief', 'context', 'constraints', 'acceptance', 'executionLog', 'deliverables', 'review', 'finalResult'])

export const SECTION_LABELS = Object.freeze({
  brief: 'Task Brief',
  context: 'Context',
  constraints: 'Constraints',
  acceptance: 'Acceptance Criteria',
  executionLog: 'Execution Log',
  deliverables: 'Deliverables',
  review: 'Review',
  finalResult: 'Final Result',
})

const SECTION_LIMITS = Object.freeze({
  brief: MAX_SECTION_CHARS,
  context: MAX_SECTION_CHARS,
  constraints: MAX_SECTION_CHARS,
  acceptance: MAX_SECTION_CHARS,
  executionLog: MAX_SECTION_CHARS,
  deliverables: MAX_SECTION_CHARS,
  review: MAX_SECTION_CHARS,
  finalResult: MAX_SECTION_CHARS,
})

function isoOrNow(value) {
  if (typeof value === 'string' && value && !Number.isNaN(Date.parse(value))) return new Date(value).toISOString()
  return new Date().toISOString()
}

function isoOrNull(value) {
  if (typeof value === 'string' && value && !Number.isNaN(Date.parse(value))) return new Date(value).toISOString()
  return null
}

function text(value, max) {
  return sanitizeText(value, { maxChars: max })
}

/**
 * 把 transport 返回的原始对象收敛成插件内部统一形状。
 * @param {object} raw
 * @returns {object}
 */
export function normalizeTask(raw) {
  if (!raw || typeof raw !== 'object') {
    throw new BridgeError('CONTRACT_INVALID', 'transport 返回的任务不是对象')
  }
  const id = typeof raw.id === 'string' ? raw.id.trim() : ''
  if (!id) throw new BridgeError('CONTRACT_INVALID', 'transport 返回的任务缺少 id')
  const status = normalizeStatus(raw.status)
  if (status === null || !isStatus(status)) {
    throw new BridgeError('CONTRACT_INVALID', `transport 返回了未知状态：${String(raw.status)}（任务 ${id}）`)
  }
  const rawSections = raw.sections && typeof raw.sections === 'object' ? raw.sections : {}
  const sections = {}
  for (const key of SECTION_KEYS) sections[key] = text(rawSections[key], SECTION_LIMITS[key])
  return {
    id,
    taskId: text(raw.taskId, 120),
    title: text(raw.title, MAX_TITLE_CHARS),
    status,
    project: text(raw.project, 80) || 'Agent Bridge',
    assignedTo: text(raw.assignedTo, 20) || 'DSH',
    createdBy: text(raw.createdBy, 20) || 'GPT',
    priority: text(raw.priority, 20) || 'Normal',
    riskLevel: text(raw.riskLevel, 20) || 'Low',
    requiresApproval: raw.requiresApproval === true,
    dueDate: isoOrNull(raw.dueDate),
    createdAt: isoOrNow(raw.createdAt),
    updatedAt: isoOrNow(raw.updatedAt),
    revision: text(raw.revision, 120),
    messageCount: Number.isFinite(raw.messageCount) ? raw.messageCount : 0,
    resultSummary: text(raw.resultSummary, MAX_SUMMARY_CHARS),
    artifactLinks: text(raw.artifactLinks, MAX_ARTIFACT_LINKS_CHARS),
    url: text(raw.url, 400),
    sections,
  }
}

/** 任务的一行摘要（列表用）。 */
export function taskLine(task, options = {}) {
  const parts = [`${task.status}`, task.taskId || task.id.slice(0, 8), task.title || '(无标题)']
  if (task.project && task.project !== 'Agent Bridge') parts.push(task.project)
  if (task.priority && task.priority !== 'Normal') parts.push(`优先级 ${task.priority}`)
  if (task.riskLevel && task.riskLevel !== 'Low') parts.push(`风险 ${task.riskLevel}`)
  if (task.requiresApproval) parts.push('需授权')
  if (task.dueDate) parts.push(`截止 ${task.dueDate.slice(0, 16).replace('T', ' ')}`)
  if (options.withId !== false) parts.push(`id=${task.id}`)
  return `- ${parts.join(' · ')}`
}

/** 任务详情文本（bridge_inbox / bridge_apply_feedback 用）。 */
export function taskDetail(task, options = {}) {
  const lines = [
    `任务：${task.taskId || task.id}`,
    `标题：${task.title || '(无标题)'}`,
    `状态：${task.status}${task.requiresApproval ? '（需要用户授权后才能执行）' : ''}`,
    `项目：${task.project}　优先级：${task.priority}　风险：${task.riskLevel}`,
    `指派：${task.assignedTo}　创建：${task.createdBy}　更新：${task.updatedAt}`,
  ]
  if (task.dueDate) lines.push(`截止：${task.dueDate}`)
  if (task.url) lines.push(`远程：${task.url}`)
  const sections = options.sections || ['brief', 'context', 'constraints', 'acceptance']
  for (const key of sections) {
    const body = task.sections[key]
    if (!body) continue
    lines.push('', `## ${SECTION_LABELS[key] || key}`, body)
  }
  if (task.resultSummary) lines.push('', '## 结果摘要', task.resultSummary)
  if (task.artifactLinks) lines.push('', '## 成果链接', task.artifactLinks)
  if (options.extraLines && options.extraLines.length) lines.push('', ...options.extraLines)
  return lines.join('\n')
}

export default { SECTION_KEYS, SECTION_LABELS, normalizeTask, taskLine, taskDetail }
