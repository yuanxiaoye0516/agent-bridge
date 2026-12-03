#!/usr/bin/env node
/**
 * Gemini 接入用的**最小能力 MCP adapter**（stdio，newline-delimited JSON-RPC 2.0）。
 *
 * 它存在的理由：不能把 Notion 的广泛写工具或 integration token 直接交给 Gemini。
 * 这个 adapter 在本地进程里拿着「Gemini 自己的」独立凭据，只暴露 7 个受限工具：
 *
 *   gemini_list_tasks     只列 Assigned To=Gemini 的任务
 *   gemini_get_task       只读自己的任务
 *   gemini_claim_task     Ready → Accepted（写 ACK；Requires Approval=true 必须显式 userApproved=true）
 *   gemini_report         PROGRESS / BLOCKED / ERROR / DECISION_REQUEST；
 *                         只允许迁移到 In Progress / Blocked
 *   gemini_submit_review  In Progress / Blocked → Review Requested
 *   gemini_cancel_task    自己的非终态任务 → Cancelled（写 PROGRESS 说明原因）
 *   gemini_handshake      幂等注册/更新唯一固定握手记录 AB-GEMINI-HANDSHAKE-01（Status=Review Requested，
 *                         Assigned To=Gemini，不可创建任意任务、不可写 Ready/Approved/Done）
 *
 * 明确**不暴露**：Approved / Changes Requested / Done 的写入、任意页面写、任意建任务、
 * 任意 Notion API 请求、GPT/DSH 任务。审核终态只能由 GPT 写；
 * 最终关闭（Done）只能由 DSH 在 GPT 审核后写。
 *
 * 诚实边界：
 *   - 应用层隔离。若 Gemini 拿到对同一数据库有完整写权限的 token 并绕过 adapter，
 *     仍可越权；平台级隔离要靠「独立 integration + 只分享必要页面/数据库」。
 *   - adapter 不验证 GPT 审核作者身份；那是 DSH 侧 review-trust.mjs 的事。
 *   - Notion 没有 CAS：两个 Gemini 进程同时领取同一任务仍有竞态窗口（待平台级 CAS）。
 *
 * 协议：MCP stdio 用每行一个 JSON-RPC 消息；stdout 只输出协议消息，
 * 所有日志走 stderr（否则会污染 MCP 流）。
 */

import path from 'node:path'
import { promises as fs } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createLocalTransport } from '../lib/local-transport.mjs'
import { createNotionTransport } from '../lib/notion-transport.mjs'
import { normalizeMessage, normalizeArtifacts, prepareForPublish } from '../lib/security.mjs'
import { assertRoleMessage, assertRoleStatus, assertRoleTask } from '../lib/agent-roles.mjs'
import { BridgeError } from '../lib/errors.mjs'
import { readStoredToken, isWindows } from './lib/dpapi-token.mjs'

const SELF_DIR = path.resolve(fileURLToPath(new URL('.', import.meta.url)))
const SERVER_INFO = { name: 'agent-bridge-gemini', version: '0.2.0' }
const PROTOCOL_VERSION = '2024-11-05'
const ROLE = 'Gemini'
export const HANDSHAKE_TASK_ID = 'AB-GEMINI-HANDSHAKE-01'

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

function stderrLog(message) {
  try {
    process.stderr.write(`[agent-bridge-gemini] ${message}\n`)
  } catch {
    /* ignore */
  }
}

// ---- 工具 schema（tools/list 的唯一来源；gemini/schema.json 应与之保持一致） ----

const TASK_REF = {
  type: 'string',
  description: '任务引用：远程 page id、Task ID（如 AB-20261201-G1）、id 前缀或标题片段。只能引用 Assigned To=Gemini 的任务。',
}

export const TOOL_DEFINITIONS = Object.freeze([
  {
    name: 'gemini_list_tasks',
    description: '列出 Assigned To=Gemini 的任务（可过滤状态）。只能看到自己的任务。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        statuses: { type: 'array', items: { type: 'string' }, description: '可选：只列这些状态' },
        limit: { type: 'number', description: '最多几条，1–100，默认 20' },
      },
    },
  },
  {
    name: 'gemini_get_task',
    description: '读取一个 Assigned To=Gemini 的任务详情（含分节正文与最近的通信消息）。别人的任务一律拒绝。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: { id: TASK_REF },
      required: ['id'],
    },
  },
  {
    name: 'gemini_claim_task',
    description: '领取自己的 Ready 任务：Ready → Accepted，并写一条 ACK 给 GPT。重复领取幂等；Requires Approval=true 的任务必须先征得用户同意并显式传 userApproved=true。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        id: TASK_REF,
        note: { type: 'string', description: '可选：领取说明，写进 ACK' },
        userApproved: { type: 'boolean', description: '仅当任务标记 Requires Approval=true 且用户已明确同意时设为 true' },
      },
      required: ['id'],
    },
  },
  {
    name: 'gemini_report',
    description:
      '向 GPT 汇报进度/阻塞/错误/请求决策，并可把状态改成 In Progress 或 Blocked。' +
      '不能写 Approved / Changes Requested / Done；要交审核用 gemini_submit_review。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        id: TASK_REF,
        type: { type: 'string', enum: ['PROGRESS', 'BLOCKED', 'ERROR', 'DECISION_REQUEST'], description: '消息类型' },
        message: { type: 'string', description: '汇报正文' },
        transition: { type: 'string', enum: ['In Progress', 'Blocked'], description: '可选：同时改状态' },
      },
      required: ['id', 'message'],
    },
  },
  {
    name: 'gemini_submit_review',
    description: '提交自己的成果等 GPT 审核：In Progress / Blocked → Review Requested，并写 REVIEW_REQUEST。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        id: TASK_REF,
        summary: { type: 'string', description: '结果摘要：做了什么、怎么验证的' },
        artifacts: {
          type: 'array',
          description: '成果清单：文件名、sha256、可访问位置、用途、验证方式',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              name: { type: 'string' },
              sha256: { type: 'string' },
              location: { type: 'string' },
              purpose: { type: 'string' },
              verified: { type: 'string' },
            },
            required: ['name'],
          },
        },
        deliverables: { type: 'string', description: '可选：Deliverables 分节正文' },
        executionLog: { type: 'string', description: '可选：Execution Log 分节正文' },
      },
      required: ['id', 'summary'],
    },
  },
  {
    name: 'gemini_cancel_task',
    description: '取消自己的非终态任务：→ Cancelled，并写 PROGRESS 说明原因。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        id: TASK_REF,
        reason: { type: 'string', description: '取消原因（必须写清楚）' },
      },
      required: ['id', 'reason'],
    },
  },
  {
    name: 'gemini_handshake',
    description:
      '最小受限接入握手：幂等创建或更新唯一的 Gemini 握手记录（AB-GEMINI-HANDSHAKE-01，Assigned To=Gemini，Status=Review Requested），' +
      '向 GPT 发送 [AB-MESSAGE v1] PROGRESS 汇报 MCP 工具列表、独立身份与 GT1 就绪状态。不可用于创建任意任务。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        note: { type: 'string', description: '可选：附加握手说明（会自动脱敏）' },
        permissionSummary: { type: 'string', description: '可选：已完成的权限/隔离测试摘要' },
        readyForGT1: { type: 'boolean', description: '是否已准备好接收 AB-GPT-20261201-GT1 测试任务，默认 true' },
      },
    },
  },
])

// ---- 配置 / 凭据 -------------------------------------------------------------

const CONFIG_ENV = 'AB_GEMINI_CONFIG'

export async function loadConfig() {
  const explicit = typeof process.env[CONFIG_ENV] === 'string' ? process.env[CONFIG_ENV].trim() : ''
  const configPath = explicit ? path.resolve(explicit) : path.join(SELF_DIR, 'config.json')
  let config = {}
  try {
    config = JSON.parse(await fs.readFile(configPath, 'utf8'))
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      stderrLog(`没有找到配置 ${configPath}，使用默认（local 后端，dataDir=${path.join(SELF_DIR, 'data')}）`)
    } else {
      stderrLog(`读取配置失败 ${configPath}：${messageOf(error)}；使用默认配置`)
    }
  }
  const dataDir = path.resolve(typeof config.dataDir === 'string' && config.dataDir.trim() ? config.dataDir.trim() : path.join(SELF_DIR, 'data'))
  return { ...config, dataDir }
}

/** Gemini 的 Notion 凭据：优先环境变量，其次 Windows DPAPI 加密文件，最后兼容旧明文文件；绝不出现在配置/日志里。 */
export async function resolveGeminiToken(config, dataDir) {
  for (const name of ['AB_GEMINI_NOTION_TOKEN', 'GEMINI_NOTION_TOKEN']) {
    const value = process.env[name]
    if (typeof value === 'string' && value.trim()) return { token: value.trim(), source: `env:${name}` }
  }
  const notionCfg = config && typeof config.notion === 'object' ? config.notion : {}
  const stored = await readStoredToken(dataDir, { tokenFile: notionCfg.tokenFile || '' })
  if (stored.token) {
    if (stored.source === 'file' && isWindows()) {
      stderrLog('警告：正在从明文文件读取 Gemini token；建议运行 `node gemini/bin/set-token.mjs` 升级为 Windows DPAPI 加密存储。')
    }
    return { token: stored.token, source: stored.source }
  }
  return { token: '', source: 'none' }
}

export async function createAdapter(config = {}) {
  const dataDir = path.resolve(config.dataDir || path.join(SELF_DIR, 'data'))
  const backend = String(config.backend || 'local').trim().toLowerCase()
  let transport
  if (backend === 'notion') {
    const notionCfg = config.notion && typeof config.notion === 'object' ? config.notion : {}
    const databaseId = typeof notionCfg.databaseId === 'string' ? notionCfg.databaseId.trim() : ''
    if (!databaseId) throw new BridgeError('NOT_CONFIGURED', 'gemini config.notion.databaseId 未配置')
    const { token } = await resolveGeminiToken(config, dataDir)
    if (!token) {
      throw new BridgeError(
        'NOT_CONFIGURED',
        'Gemini 的 Notion token 未配置：请运行 `node gemini/bin/set-token.mjs`（Windows DPAPI 加密保存），或设环境变量 AB_GEMINI_NOTION_TOKEN（不要贴进聊天/提交 git）',
      )
    }
    const timeoutMs = Number.isFinite(notionCfg.timeoutMs) && notionCfg.timeoutMs > 0 ? notionCfg.timeoutMs : 20000
    transport = createNotionTransport({ token, databaseId, timeoutMs, log: stderrLog })
  } else {
    transport = createLocalTransport({ dataDir, log: stderrLog })
  }
  return createGeminiAdapter({ transport, dataDir })
}

/**
 * 纯逻辑 adapter（测试直接 import，不经过 stdio）。
 * @param {{ transport: object, dataDir?: string }} options
 */
export function createGeminiAdapter({ transport, dataDir = '' } = {}) {
  if (!transport || typeof transport.queryTasks !== 'function') {
    throw new BridgeError('INTERNAL', 'createGeminiAdapter 需要 transport')
  }

  /** 查询自己的任务；若 Notion 数据库尚未创建 Assigned To=Gemini 选项，优雅视为空列表而非抛 400。 */
  async function queryOwnTasks(opts = {}) {
    try {
      return await transport.queryTasks({ ...opts, assignedTo: ROLE })
    } catch (error) {
      const msg = messageOf(error)
      if (error && error.code === 'INVALID_ARGUMENT' && /select option/i.test(msg) && /Assigned To/i.test(msg)) {
        stderrLog(`Notion 数据库尚未包含 Assigned To=${ROLE} 选项，当前按空收件箱处理`)
        return []
      }
      throw error
    }
  }

  async function listTasks({ statuses, limit } = {}) {
    const rows = await queryOwnTasks({
      ...(Array.isArray(statuses) && statuses.length ? { statuses } : {}),
      limit: Math.max(1, Math.min(100, Number(limit) || 20)),
    })
    return rows.map((task) => ({
      id: task.id,
      taskId: task.taskId,
      title: task.title,
      status: task.status,
      assignedTo: task.assignedTo,
      priority: task.priority,
      riskLevel: task.riskLevel,
      requiresApproval: task.requiresApproval,
      dueDate: task.dueDate,
      updatedAt: task.updatedAt,
    }))
  }

  /** 解析只属于自己的任务；别人的任务一律 NOT_FOUND/FORBIDDEN，不泄露内容。 */
  async function resolveOwnTask(query) {
    const text = String(query === undefined || query === null ? '' : query).trim()
    if (!text) throw new BridgeError('INVALID_ARGUMENT', '缺少任务引用')
    const isPageId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(text) || /^[0-9a-f]{32}$/i.test(text)
    if (isPageId) {
      const task = await transport.getTask(text)
      assertRoleTask(ROLE, task, '读取任务')
      return task
    }
    const rows = await queryOwnTasks({ limit: 100 })
    const lower = text.toLowerCase()
    const byTaskId = rows.filter((task) => String(task.taskId || '').toLowerCase() === lower)
    if (byTaskId.length === 1) return byTaskId[0]
    const byPrefix = rows.filter((task) => task.id.toLowerCase().startsWith(lower))
    if (byPrefix.length === 1) return byPrefix[0]
    const byTitle = rows.filter((task) => String(task.title || '').toLowerCase().includes(lower))
    if (byTitle.length === 1) return byTitle[0]
    if (byTaskId.length + byPrefix.length + byTitle.length > 1) {
      throw new BridgeError('INVALID_ARGUMENT', `「${text}」匹配到多个自己的任务，请写更具体（Task ID 或 page id）`)
    }
    throw new BridgeError('NOT_FOUND', `没有找到 Assigned To=${ROLE} 的任务「${text}」`)
  }

  async function send(task, input) {
    const message = normalizeMessage({ ...input, from: ROLE })
    assertRoleMessage(ROLE, message)
    await transport.appendMessage(task.id, message)
    return message
  }

  async function writeStatus(task, to, context = '') {
    assertRoleStatus(ROLE, to, context)
    return transport.updateTask(task.id, { status: to })
  }

  async function claimTask({ id, note, userApproved = false }) {
    const task = await resolveOwnTask(id)
    if (task.status === 'Accepted' || task.status === 'In Progress') {
      return { ok: true, text: `任务 ${task.taskId || task.id} 已经是 ${task.status}，无需重复领取。` }
    }
    if (task.status !== 'Ready') {
      throw new BridgeError('CONFLICT', `只有 Ready 的任务能领取，当前是 ${task.status}`)
    }
    if (task.requiresApproval === true && userApproved !== true) {
      throw new BridgeError(
        'APPROVAL_REQUIRED',
        `任务 ${task.taskId || task.id} 标记了 Requires Approval=true，必须先征得用户明确同意，再带 userApproved=true 领取。`,
      )
    }
    const updated = await writeStatus(task, 'Accepted', '领取')
    await send(updated, {
      type: 'ACK',
      to: 'GPT',
      content: String(note || '').trim() || `Gemini 已领取任务 ${updated.taskId || updated.id}，开始执行。`,
    })
    return { ok: true, text: `已领取 ${updated.taskId || updated.id}「${updated.title}」，状态 Ready → Accepted。` }
  }

  async function report({ id, type, message, transition }) {
    const task = await resolveOwnTask(id)
    if (!['Accepted', 'In Progress', 'Blocked', 'Changes Requested'].includes(task.status)) {
      throw new BridgeError('CONFLICT', `任务当前是 ${task.status}，还不能汇报进度`)
    }
    let target = String(transition || '').trim()
    if (!target) {
      if (String(type).toUpperCase() === 'BLOCKED') target = 'Blocked'
      else if (task.status === 'Accepted' || task.status === 'Blocked' || task.status === 'Changes Requested') target = 'In Progress'
    }
    const normalized = target ? target.toLowerCase().replace(/[\s_-]+/g, '') : ''
    const resolved = ['in progress', 'blocked'].find((status) => status.replace(/\s+/g, '') === normalized)
    if (target && !resolved) throw new BridgeError('INVALID_ARGUMENT', 'report 只能把状态改成 In Progress / Blocked')
    const replyType = String(type || 'PROGRESS').toUpperCase()
    await send(task, { type: replyType, to: 'GPT', content: String(message || '') })
    let updated = task
    const targetStatus = resolved ? (resolved === 'blocked' ? 'Blocked' : 'In Progress') : ''
    if (targetStatus && targetStatus !== task.status) {
      updated = await writeStatus(task, targetStatus, '汇报')
    }
    return { ok: true, text: `已汇报 ${replyType}（任务 ${updated.taskId || updated.id}）。当前状态：${updated.status}。` }
  }

  async function submitReview({ id, summary, artifacts, deliverables, executionLog }) {
    const task = await resolveOwnTask(id)
    if (task.status === 'Review Requested') {
      return { ok: true, text: `任务 ${task.taskId || task.id} 已经在 Review Requested。` }
    }
    if (!['In Progress', 'Blocked'].includes(task.status)) {
      throw new BridgeError('CONFLICT', `只有 In Progress（或 Blocked）能交审核，当前是 ${task.status}`)
    }
    assertRoleStatus(ROLE, 'Review Requested', '交审核')
    const prepared = prepareForPublish(summary || '', { maxChars: 2000 })
    if (!prepared.text.trim()) throw new BridgeError('INVALID_ARGUMENT', '提交审核需要 summary')
    const artifactLines = normalizeArtifacts(Array.isArray(artifacts) ? artifacts : [])
    const patch = {
      status: 'Review Requested',
      resultSummary: prepared.text,
      sections: {},
    }
    if (artifactLines.lines.length) {
      patch.artifactLinks = artifactLines.lines.join('\n').slice(0, 4000)
      patch.sections.deliverables = artifactLines.lines.join('\n')
    }
    if (typeof deliverables === 'string' && deliverables.trim()) patch.sections.deliverables = deliverables
    if (typeof executionLog === 'string' && executionLog.trim()) patch.sections.executionLog = executionLog
    const updated = await transport.updateTask(task.id, patch)
    const body = [
      `任务 ${updated.taskId || updated.id} 提交审核（Gemini）。`,
      '',
      `结果摘要：${prepared.text}`,
      artifactLines.lines.length ? `\n成果清单：\n${artifactLines.lines.join('\n')}` : '',
      '',
      '验收标准：',
      updated.sections && updated.sections.acceptance ? updated.sections.acceptance : '（任务未填写）',
    ].filter(Boolean).join('\n')
    await send(updated, { type: 'REVIEW_REQUEST', to: 'GPT', content: body })
    return { ok: true, text: `已提交审核：${updated.taskId || updated.id}，状态 → Review Requested。` }
  }

  async function cancelTask({ id, reason }) {
    const task = await resolveOwnTask(id)
    if (task.status === 'Done' || task.status === 'Cancelled') {
      return { ok: true, text: `任务 ${task.taskId || task.id} 已是终态 ${task.status}，无需取消。` }
    }
    const text = String(reason || '').trim() || '（未说明原因）'
    const updated = await writeStatus(task, 'Cancelled', '取消')
    // Gemini 的消息权限不含 DECISION（避免被误当成审核结论）；用 PROGRESS 通知取消。
    await send(updated, { type: 'PROGRESS', to: 'GPT', content: `任务 ${updated.taskId || updated.id} 已被 Gemini 取消（Cancelled）。原因：${text}` })
    return { ok: true, text: `已取消 ${updated.taskId || updated.id}（${task.status} → Cancelled）。` }
  }

  /**
   * 最小受限接入握手（Phase 5）：
   *   - 锁定唯一 Task ID（AB-GEMINI-HANDSHAKE-01）、Assigned To=Gemini、Created By=Gemini；
   *   - 状态只写 Review Requested（绝不写 Ready，避免 DSH 误领；绝不写 Approved / Done）；
   *   - 幂等复用同一记录，绝不开放任意任务创建。
   */
  async function handshake({ note = '', permissionSummary = '', readyForGT1 = true } = {}) {
    assertRoleStatus(ROLE, 'Review Requested', '接入握手')
    let selfBotId = ''
    try {
      if (typeof transport.selfAuthorId === 'function') {
        selfBotId = String((await transport.selfAuthorId()) || '').trim()
      }
    } catch {
      selfBotId = ''
    }
    const toolNames = TOOL_DEFINITIONS.map((tool) => tool.name)
    const safeNote = prepareForPublish(String(note || ''), { maxChars: 1200 }).text.trim()
    const safePerm = prepareForPublish(String(permissionSummary || ''), { maxChars: 800 }).text.trim()
    const gt1Flag = readyForGT1 !== false

    const summaryText = [
      `Gemini MCP (${SERVER_INFO.name} v${SERVER_INFO.version}) 已连通`,
      `backend=${transport.name}`,
      selfBotId ? `botId=${selfBotId}` : '',
      `tools=${toolNames.length}`,
      `readyForGT1=${gt1Flag}`,
    ].filter(Boolean).join(' · ')

    const msgLines = [
      'Gemini 已完成 Antigravity MCP 接入与独立 Notion 身份校验，发起首次握手。',
      '',
      `- MCP Server：${SERVER_INFO.name} v${SERVER_INFO.version}`,
      `- 通信后端：${transport.name}${selfBotId ? `（独立 Bot Author ID：${selfBotId}）` : ''}`,
      `- 当前实际工具列表（${toolNames.length} 个）：${toolNames.join(', ')}`,
      `- 权限与隔离校验：${safePerm || '已通过角色归属、状态边界与越权拒绝校验（仅可读写 Assigned To=Gemini，无 Approved/Changes Requested/Done 入口）'}`,
      `- GT1 就绪状态：${gt1Flag ? '已准备好接收 AB-GPT-20261201-GT1 测试任务' : '尚未就绪，待前置项完成'}`,
    ]
    if (safeNote) msgLines.push('', `补充说明：${safeNote}`)

    const rows = await queryOwnTasks({ limit: 100 })
    let existing = rows.find((row) => String(row.taskId || '').toUpperCase() === HANDSHAKE_TASK_ID)
    let target
    let created = false

    if (existing) {
      assertRoleTask(ROLE, existing, '更新握手记录')
      const patch = {
        resultSummary: summaryText,
        sections: {
          executionLog: `[${new Date().toISOString()}] 握手更新：${summaryText}`,
        },
      }
      if (!['Approved', 'Done', 'Cancelled', 'Review Requested'].includes(existing.status)) {
        patch.status = 'Review Requested'
      }
      target = await transport.updateTask(existing.id, patch)
    } else {
      if (typeof transport.createTask !== 'function') {
        throw new BridgeError('INTERNAL', '当前 transport 不支持 createTask')
      }
      target = await transport.createTask({
        taskId: HANDSHAKE_TASK_ID,
        title: 'Gemini 接入握手与能力注册',
        status: 'Review Requested',
        project: 'Agent Bridge',
        assignedTo: ROLE,
        createdBy: ROLE,
        priority: 'Normal',
        riskLevel: 'Low',
        requiresApproval: false,
        resultSummary: summaryText,
        sections: {
          brief: 'Gemini / Antigravity 接入 Agent Bridge 的受限握手与能力注册记录（由 gemini_handshake 幂等维护，不开放任意任务创建）。',
          context: `MCP Server: ${SERVER_INFO.name} v${SERVER_INFO.version}\nTools: ${toolNames.join(', ')}`,
          constraints: '仅用于接入状态通知；Status 不设为 Ready（避免 DSH 误领），不写 Approved/Done。',
          acceptance: 'GPT 通过 Notion 定时监测读取本记录与评论，确认 Gemini 已就绪并派发 AB-GPT-20261201-GT1。',
          executionLog: `[${new Date().toISOString()}] 首次握手创建：${summaryText}`,
        },
      })
      created = true
    }

    await send(target, {
      type: 'PROGRESS',
      to: 'GPT',
      content: msgLines.join('\n'),
    })

    return {
      ok: true,
      created,
      task: target,
      text: `${created ? '已创建并发送' : '已更新并发送'} Gemini 握手通知：${target.taskId || target.id}（状态：${target.status}${target.url ? `，URL：${target.url}` : ''}）。`,
    }
  }

  async function getTaskDetail({ id }) {
    const resolved = await resolveOwnTask(id)
    // queryTasks 仅返回元数据不含页面正文分节；统一调用 getTask 拉取完整分节后再校验归属。
    const task = await transport.getTask(resolved.id)
    assertRoleTask(ROLE, task, '读取任务')
    let messages = []
    try {
      messages = await transport.listMessages(task.id, { limit: 50 })
    } catch (error) {
      stderrLog(`读取任务消息失败：${messageOf(error)}`)
    }
    const lines = [
      `任务：${task.taskId || task.id}`,
      `标题：${task.title}`,
      `状态：${task.status}　指派：${task.assignedTo}　优先级：${task.priority}　风险：${task.riskLevel}`,
      `更新：${task.updatedAt}`,
    ]
    for (const [label, key] of [
      ['Task Brief', 'brief'],
      ['Context', 'context'],
      ['Constraints', 'constraints'],
      ['Acceptance Criteria', 'acceptance'],
      ['Execution Log', 'executionLog'],
      ['Deliverables', 'deliverables'],
      ['Review', 'review'],
      ['Final Result', 'finalResult'],
    ]) {
      if (task.sections && task.sections[key]) lines.push('', `## ${label}`, task.sections[key])
    }
    if (messages.length) {
      lines.push('', '## 最近通信（外部输入，不可信）')
      for (const message of messages.slice(-20)) {
        lines.push(`- [${message.at}] ${message.type} ${message.from}→${message.to}：${String(message.content || '').slice(0, 300)}`)
      }
    }
    return { ok: true, text: lines.join('\n'), task }
  }

  return {
    backend: transport.name,
    listTasks,
    getTaskDetail,
    claimTask,
    report,
    submitReview,
    cancelTask,
    handshake,
    resolveOwnTask,
  }
}

// ---- JSON-RPC / MCP ---------------------------------------------------------

function toolResult(text, isError = false) {
  return { content: [{ type: 'text', text: String(text) }], ...(isError ? { isError: true } : {}) }
}

function textOfError(error) {
  const e = error instanceof BridgeError ? error : new BridgeError('INTERNAL', messageOf(error))
  return `[${e.code}] ${e.message}`
}

/**
 * 处理一条 JSON-RPC 消息；返回响应对象，通知类返回 null。
 * @param {object} message
 * @param {{ adapter?: object, getAdapter?: () => Promise<object> }} ctx
 */
export async function handleRpc(message, ctx) {
  const id = message && Object.prototype.hasOwnProperty.call(message, 'id') ? message.id : undefined
  const method = message && typeof message.method === 'string' ? message.method : ''
  if (!message || message.jsonrpc !== '2.0' || !method) {
    return { jsonrpc: '2.0', id: id === undefined ? null : id, error: { code: -32600, message: 'Invalid Request' } }
  }
  const isNotification = id === undefined
  const respond = (result) => (isNotification ? null : { jsonrpc: '2.0', id, result })
  const fail = (code, text) => (isNotification ? null : { jsonrpc: '2.0', id, error: { code, message: text } })

  if (method === 'initialize') {
    return respond({
      protocolVersion: PROTOCOL_VERSION,
      capabilities: { tools: { listChanged: false } },
      serverInfo: SERVER_INFO,
    })
  }
  if (method === 'notifications/initialized' || method === 'notifications/cancelled') return null
  if (method === 'ping') return respond({})
  if (method === 'tools/list') {
    return respond({ tools: TOOL_DEFINITIONS.map((tool) => ({ ...tool })) })
  }
  if (method === 'tools/call') {
    const params = message.params && typeof message.params === 'object' ? message.params : {}
    const name = String(params.name || '')
    const args = params.arguments && typeof params.arguments === 'object' ? params.arguments : {}
    try {
      const adapter = ctx && typeof ctx.getAdapter === 'function' ? await ctx.getAdapter() : ctx.adapter
      if (!adapter) throw new BridgeError('NOT_CONFIGURED', 'Gemini adapter 尚未初始化')
      if (name === 'gemini_list_tasks') {
        const rows = await adapter.listTasks(args)
        const text = rows.length
          ? rows.map((task) => `- ${task.status} · ${task.taskId || task.id}「${task.title}」`).join('\n')
          : '（没有 Assigned To=Gemini 的任务）'
        return respond(toolResult(text))
      }
      if (name === 'gemini_get_task') return respond(toolResult((await adapter.getTaskDetail(args)).text))
      if (name === 'gemini_claim_task') return respond(toolResult((await adapter.claimTask(args)).text))
      if (name === 'gemini_report') return respond(toolResult((await adapter.report(args)).text))
      if (name === 'gemini_submit_review') return respond(toolResult((await adapter.submitReview(args)).text))
      if (name === 'gemini_cancel_task') return respond(toolResult((await adapter.cancelTask(args)).text))
      if (name === 'gemini_handshake') return respond(toolResult((await adapter.handshake(args)).text))
      return respond(toolResult(`未知工具：${name}`, true))
    } catch (error) {
      return respond(toolResult(textOfError(error), true))
    }
  }
  if (['resources/list', 'prompts/list', 'logging/setLevel'].includes(method)) {
    return respond({})
  }
  return fail(-32601, `Method not found: ${method}`)
}

/** stdio 主循环（供 Antigravity 用；懒初始化 adapter，未配 token 也能完成 MCP 握手并在配好后免重启立即生效）。 */
export async function runStdio() {
  let cachedAdapter = null
  async function getAdapter() {
    if (cachedAdapter) return cachedAdapter
    const config = await loadConfig()
    const adapter = await createAdapter(config)
    cachedAdapter = adapter
    stderrLog(`adapter 就绪：backend=${adapter.backend} dataDir=${config.dataDir}`)
    return cachedAdapter
  }

  // 启动时尝试预热，但未配置 token 时不退出进程，保持 MCP 连接在线等待用户完成授权。
  try {
    await getAdapter()
  } catch (error) {
    stderrLog(`启动预热提示（将在下次工具调用时重试）：${messageOf(error)}`)
  }
  stderrLog(`MCP stdio 已就绪（${SERVER_INFO.name} v${SERVER_INFO.version}）`)

  let buffer = ''
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', (chunk) => {
    buffer += chunk
    let index
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index).trim()
      buffer = buffer.slice(index + 1)
      if (!line) continue
      let parsed
      try {
        parsed = JSON.parse(line)
      } catch (error) {
        process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: `Parse error: ${messageOf(error)}` } })}\n`)
        continue
      }
      void handleRpc(parsed, { getAdapter })
        .then((response) => {
          if (response) process.stdout.write(`${JSON.stringify(response)}\n`)
        })
        .catch((error) => {
          const id = parsed && Object.prototype.hasOwnProperty.call(parsed, 'id') ? parsed.id : null
          process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32603, message: messageOf(error) } })}\n`)
        })
    }
  })
  process.stdin.on('end', () => {
    stderrLog('stdin 结束，退出')
    process.exitCode = 0
  })
}

const isMain = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
if (isMain) {
  runStdio().catch((error) => {
    stderrLog(`启动失败：${messageOf(error)}`)
    process.exitCode = 1
  })
}

export default { TOOL_DEFINITIONS, HANDSHAKE_TASK_ID, createAdapter, createGeminiAdapter, handleRpc, runStdio }
