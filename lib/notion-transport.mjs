/**
 * Notion Transport —— 契约 docs/TRANSPORT-CONTRACT.md 的 Notion 实现。
 *
 * 远端布局：
 * - 一个任务 = `Agent Tasks` 数据库里的一行（一个 page）；
 * - 元数据 = 数据库属性（契约 §5 的 14 个属性）；
 * - 正文 = 页面 body 里 8 个固定标题的 heading_2 分节；
 * - 消息 = 页面评论（comments API，追加式，不改 last_edited_time）。
 *
 * 关键实现取舍（详见交付报告）：
 * 1. 分节正文写成 heading_2 的「子块」（nested children），而不是追加到页面末尾。
 *    原因：Notion `PATCH /blocks/{id}/children` 在 2022-06-28 版本只能追加到末尾，
 *    追加到页面末尾会把正文错挂到最后一个 heading 下面；写成 heading 的子块才能
 *    「只重写变化的 section」，且读回时顺序稳定。读取时同时兼容「heading 之后的
 *    扁平块」这种旧布局（优先 nested，nested 为空时用扁平块）。
 * 2. revision = `${last_edited_time}|${commentCount}`（契约 §3.9）。queryTasks 只查
 *    元数据、不逐页查评论，所以 revision 用 `${last_edited_time}|?`（§3.3 与 §3.9
 *    的折中，调用方应以 getTask 的 revision 为准）。
 * 3. appendMessage 优先用「一条评论 + 多个 rich_text 片段」（每个 text.content ≤2000）。
 *    若远端仍以 400 拒绝长评论，降级为多条评论，每条首行带
 *    `[AB-PART <group> i/n]` 标记，listMessages 按标记重组回完整线格式文本。
 */

import { randomBytes } from 'node:crypto'

import { BridgeError, asBridgeError } from './errors.mjs'
import { createNotionClient } from './notion-client.mjs'
import { MAGIC, decodeMessage, encodeMessage, messageRevision, unparsedMessage } from './message-format.mjs'

// ---- 契约里的枚举（写严格、读宽松） -------------------------------------------------

const STATUSES = Object.freeze([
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
const ASSIGNEES = Object.freeze(['GPT', 'DSH', 'Gemini', 'User'])
const PRIORITIES = Object.freeze(['Low', 'Normal', 'High', 'Urgent'])
const RISK_LEVELS = Object.freeze(['Low', 'Medium', 'High'])
const MESSAGE_TYPES = Object.freeze([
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

const DEFAULT_PROJECT = 'Agent Bridge'
const DEFAULT_STATUS = 'Draft'
const DEFAULT_ASSIGNED_TO = 'DSH'
const DEFAULT_CREATED_BY = 'DSH'
const DEFAULT_PRIORITY = 'Normal'
const DEFAULT_RISK_LEVEL = 'Low'

const MAX_MESSAGE_CONTENT = 8000
const DEFAULT_MESSAGE_LIMIT = 50
const MAX_MESSAGE_LIMIT = 100
const DEFAULT_TASK_LIMIT = 50
const MAX_TASK_LIMIT = 100
const COMMENT_CONTENT_LIMIT = 2000 // 单个 rich_text.text.content 上限
const COMMENT_PAGE_LIMIT = 100
const COMMENT_MAX_PAGES = 20
const RICH_TEXT_CHUNK = 2000
const MAX_BLOCKS_PER_APPEND = 100
const MAX_PAGES = 20

/** 分节定义：顺序即页面里 heading 的顺序。 */
const SECTION_DEFS = Object.freeze([
  { key: 'brief', heading: 'Task Brief' },
  { key: 'context', heading: 'Context' },
  { key: 'constraints', heading: 'Constraints' },
  { key: 'acceptance', heading: 'Acceptance Criteria' },
  { key: 'executionLog', heading: 'Execution Log' },
  { key: 'deliverables', heading: 'Deliverables' },
  { key: 'review', heading: 'Review' },
  { key: 'finalResult', heading: 'Final Result' },
])

const SECTION_KEYS = Object.freeze(SECTION_DEFS.map((item) => item.key))

const HEADING_TO_KEY = new Map(SECTION_DEFS.map((item) => [item.heading, item.key]))
const HEADING_TO_KEY_LOOSE = new Map(SECTION_DEFS.map((item) => [item.heading.toLowerCase(), item.key]))

/** 多段评论的段落标记（只在「一条评论装不下」时使用）。 */
const PART_LINE_RE = /^\[AB-PART ([0-9a-f]{8,32}) ([1-9]\d*)\/([1-9]\d*)\]$/

/**
 * 第二消息通道：页面正文里被贴进来的 `[AB-MESSAGE v1]` 块。
 * GPT 侧的 Notion Connector 不一定能写评论，但一定能改页面正文，所以正文里
 * 出现线格式文本时也要认。只认这些块类型，其余忽略。
 */
const BODY_MESSAGE_BLOCK_TYPES = Object.freeze(new Set(['paragraph', 'quote', 'callout', 'code', 'bulleted_list_item']))
const BODY_SCAN_MAX_DEPTH = 4
const BODY_SCAN_MAX_BLOCKS = 500
/** message-format.decodeMessage 在缺少 at 时用的默认值，用来判断「块里没写 at」。 */
const EPOCH_ISO = '1970-01-01T00:00:00.000Z'

/** updateTask 允许的 patch 字段（其余一律 INVALID_ARGUMENT）。 */
const UPDATE_PATCH_KEYS = Object.freeze([
  'status',
  'assignedTo',
  'priority',
  'riskLevel',
  'requiresApproval',
  'dueDate',
  'resultSummary',
  'artifactLinks',
  'sections',
  'expectedRevision',
])

const STATUS_LOOSE = new Map(STATUSES.map((value) => [value.toLowerCase().replace(/[\s_-]+/g, ''), value]))
const STATUS_SET = new Set(STATUSES)

// ---- 纯工具 -------------------------------------------------------------------------

function nowIso() {
  return new Date().toISOString()
}

function toIso(value) {
  if (typeof value !== 'string' || value.trim() === '') return null
  const time = Date.parse(value)
  if (Number.isNaN(time)) return null
  return new Date(time).toISOString()
}

/** 严格写：时间参数不合法直接 INVALID_ARGUMENT。 */
function requireIso(value, field) {
  const iso = toIso(value)
  if (iso === null) {
    throw new BridgeError('INVALID_ARGUMENT', `${field} 必须是合法的 ISO 8601 时间字符串：${String(value)}`)
  }
  return iso
}

function plainText(richText) {
  if (!Array.isArray(richText)) return ''
  let text = ''
  for (const item of richText) {
    if (!item || typeof item !== 'object') continue
    if (typeof item.plain_text === 'string') {
      text += item.plain_text
    } else if (item.text && typeof item.text.content === 'string') {
      text += item.text.content
    } else if (item.equation && typeof item.equation.expression === 'string') {
      text += item.equation.expression
    }
  }
  return text
}

/** 文本 → rich_text 数组；空字符串写成 []（清空语义），超长按 2000 切片。 */
function richTextOf(value) {
  const text = value === undefined || value === null ? '' : String(value)
  if (text === '') return []
  const chunks = []
  for (let index = 0; index < text.length && chunks.length < MAX_BLOCKS_PER_APPEND; index += RICH_TEXT_CHUNK) {
    chunks.push({ type: 'text', text: { content: text.slice(index, index + RICH_TEXT_CHUNK) } })
  }
  return chunks
}

/** Notion 的 select 选项名上限 100 字符。 */
function assertSelectName(value, field) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new BridgeError('INVALID_ARGUMENT', `${field} 必须是非空字符串`)
  }
  const trimmed = value.trim()
  if (trimmed.length > 100) {
    throw new BridgeError('INVALID_ARGUMENT', `${field} 超过 Notion select 选项名上限 100 字符`)
  }
  return trimmed
}

function selectProp(value, field) {
  if (value === null || value === undefined) return { select: null }
  return { select: { name: assertSelectName(value, field) } }
}

function titleProp(value) {
  const text = typeof value === 'string' ? value.trim() : String(value === undefined || value === null ? '' : value).trim()
  if (text === '') throw new BridgeError('INVALID_ARGUMENT', 'title 不能为空')
  return { title: richTextOf(text) }
}

function richTextProp(value) {
  return { rich_text: richTextOf(value) }
}

function checkboxProp(value) {
  if (typeof value !== 'boolean') {
    throw new BridgeError('INVALID_ARGUMENT', 'requiresApproval 必须是布尔值')
  }
  return { checkbox: value }
}

function dateProp(value) {
  if (value === null || value === undefined) return { date: null }
  return { date: { start: requireIso(value, 'date') } }
}

function normalizeStatus(value, field = 'status') {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new BridgeError('INVALID_ARGUMENT', `${field} 必须是非空字符串`)
  }
  const input = value.trim()
  if (STATUS_SET.has(input)) return input
  const canonical = STATUS_LOOSE.get(input.toLowerCase().replace(/[\s_-]+/g, ''))
  if (!canonical) {
    throw new BridgeError('INVALID_ARGUMENT', `${field} 的取值不合法：${input}（允许：${STATUSES.join(' / ')}）`)
  }
  return canonical
}

function matchStatus(value) {
  if (typeof value !== 'string') return null
  if (STATUS_SET.has(value)) return value
  return STATUS_LOOSE.get(value.toLowerCase().replace(/[\s_-]+/g, '')) || null
}

function normalizeEnum(value, allowed, field) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new BridgeError('INVALID_ARGUMENT', `${field} 必须是非空字符串`)
  }
  const input = value.trim()
  const exact = allowed.find((item) => item === input)
  if (exact) return exact
  const caseInsensitive = allowed.find((item) => item.toLowerCase() === input.toLowerCase())
  if (caseInsensitive) return caseInsensitive
  throw new BridgeError('INVALID_ARGUMENT', `${field} 的取值不合法：${input}（允许：${allowed.join(' / ')}）`)
}

function matchEnum(value, allowed) {
  if (typeof value !== 'string') return null
  const exact = allowed.find((item) => item === value)
  if (exact) return exact
  return allowed.find((item) => item.toLowerCase() === value.toLowerCase()) || null
}

function clampLimit(value, field, fallback, max) {
  if (value === undefined || value === null) return fallback
  if (!Number.isInteger(value) || value <= 0) {
    throw new BridgeError('INVALID_ARGUMENT', `${field} 必须是正整数`)
  }
  return Math.min(value, max)
}

function emptySections() {
  const sections = {}
  for (const def of SECTION_DEFS) sections[def.key] = ''
  return sections
}

function headingSectionKey(block) {
  if (!block || typeof block !== 'object') return null
  const type = block.type
  if (type !== 'heading_1' && type !== 'heading_2' && type !== 'heading_3') return null
  const payload = block[type] || {}
  const text = plainText(payload.rich_text).trim()
  if (text === '') return null
  const direct = HEADING_TO_KEY.get(text)
  if (direct) return direct
  return HEADING_TO_KEY_LOOSE.get(text.toLowerCase()) || null
}

/** 块 → Markdown 近似文本（契约 §5）。 */
function blockToText(block) {
  const type = block && block.type
  if (!type) return ''
  const payload = block[type] || {}
  const text = plainText(payload.rich_text)
  switch (type) {
    case 'paragraph':
    case 'quote':
    case 'callout':
    case 'toggle':
      return text
    case 'bulleted_list_item':
      return text ? `- ${text}` : ''
    case 'numbered_list_item':
      return text ? `1. ${text}` : ''
    case 'to_do':
      return `${payload.checked === true ? '[x]' : '[ ]'} ${text}`.trimEnd()
    case 'code':
      return `\`\`\`${payload.language || ''}\n${text}\n\`\`\``
    case 'heading_1':
      return text ? `# ${text}` : ''
    case 'heading_2':
      return text ? `## ${text}` : ''
    case 'heading_3':
      return text ? `### ${text}` : ''
    case 'divider':
      return '---'
    default:
      // 不认识的块类型：至少把文字捞回来。
      return text
  }
}

/** 分节文本 → 段落块。空行分段，单段内部保留换行（靠多个 rich_text 片段承载）。 */
function textToBlocks(text) {
  const normalized = String(text === undefined || text === null ? '' : text)
    .replace(/\r\n?/g, '\n')
    .trim()
  if (normalized === '') return []
  const paragraphs = normalized.split(/\n{2,}/)
  const blocks = []
  for (const paragraph of paragraphs) {
    const content = paragraph.trim()
    if (content === '') continue
    blocks.push({
      object: 'block',
      type: 'paragraph',
      paragraph: { rich_text: richTextOf(content) },
    })
    if (blocks.length >= MAX_BLOCKS_PER_APPEND) break
  }
  return blocks
}

function chunkString(text, size) {
  const chunks = []
  for (let index = 0; index < text.length; index += size) {
    chunks.push(text.slice(index, index + size))
  }
  return chunks.length > 0 ? chunks : ['']
}

function compareComments(a, b) {
  const timeA = Date.parse(a && a.created_time ? a.created_time : '') || 0
  const timeB = Date.parse(b && b.created_time ? b.created_time : '') || 0
  if (timeA !== timeB) return timeA - timeB
  return String((a && a.id) || '').localeCompare(String((b && b.id) || ''))
}

function commentText(comment) {
  return plainText(comment && comment.rich_text)
}

/** 去重键：content 相同 + at 相同 → 同一条消息（评论与正文块两条通道会重复）。 */
function messageDedupeKey(message) {
  return `${message && message.at}\u0000${message && message.content}`
}

function stripFirstLine(text) {
  const index = text.indexOf('\n')
  return index === -1 ? '' : text.slice(index + 1)
}

function describeError(error) {
  const bridgeError = asBridgeError(error)
  return `${bridgeError.code}: ${bridgeError.message}`
}

function compactId(value, field) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new BridgeError('INVALID_ARGUMENT', `${field} 必须是非空字符串`)
  }
  return value.trim()
}

function defineWarnings(target, warnings) {
  try {
    Object.defineProperty(target, 'warnings', { value: warnings, enumerable: false, configurable: true })
  } catch {
    /* 忽略 */
  }
  return target
}

// ---- 工厂 ---------------------------------------------------------------------------

/**
 * 创建 Notion transport。
 * @param {{
 *   token?: string,
 *   databaseId?: string,
 *   taskPageId?: string,
 *   timeoutMs?: number,
 *   fetchImpl?: typeof fetch,
 *   logger?: (line: string) => void,
 *   notionVersion?: string,
 *   baseUrl?: string,
 *   maxRetries?: number,
 *   retryDelayMs?: number,
 *   sleepImpl?: (ms: number) => Promise<void>,
 * }} [config]
 */
export function createNotionTransport(config = {}) {
  const settings = config && typeof config === 'object' ? config : {}
  const token = typeof settings.token === 'string' ? settings.token.trim() : ''
  const databaseId = typeof settings.databaseId === 'string' ? settings.databaseId.trim() : ''
  const taskPageId = typeof settings.taskPageId === 'string' ? settings.taskPageId.trim() : ''
  // 兼容两种日志注入名：契约里写 logger，装配层 lib/transport.mjs 传的是 log。
  const baseLogger =
    typeof settings.logger === 'function' ? settings.logger : typeof settings.log === 'function' ? settings.log : () => {}

  function log(message) {
    try {
      baseLogger(`[notion-transport] ${message}`)
    } catch {
      /* 日志失败不影响主流程 */
    }
  }

  const client = createNotionClient({
    token,
    baseUrl: settings.baseUrl,
    notionVersion: settings.notionVersion,
    timeoutMs: settings.timeoutMs,
    fetchImpl: settings.fetchImpl,
    maxRetries: settings.maxRetries,
    retryDelayMs: settings.retryDelayMs,
    sleepImpl: settings.sleepImpl,
    logger: (line) => {
      try {
        baseLogger(line)
      } catch {
        /* 忽略 */
      }
    },
  })

  const state = { warnings: [] }

  function missingConfig() {
    const missing = []
    if (token === '') missing.push('token（config.token 或 NOTION_API_TOKEN）')
    if (databaseId === '') missing.push('databaseId（先跑 `node bin/notion-setup.mjs --parent <page-id>` 创建 Agent Tasks 数据库并填入）')
    return missing
  }

  function ensureConfigured() {
    const missing = missingConfig()
    if (missing.length > 0) {
      throw new BridgeError('NOT_CONFIGURED', `Notion 后端未配置：缺少 ${missing.join('；')}`, {
        detail: { missing },
      })
    }
  }

  // ---- 读：页面属性 ---------------------------------------------------------------

  function getProp(page, name) {
    const properties = page && page.properties
    if (!properties || typeof properties !== 'object') return undefined
    return properties[name]
  }

  function readTitle(page, name, warnings) {
    const prop = getProp(page, name)
    if (!prop) {
      warnings.push(`页面缺少属性「${name}」，按空字符串处理`)
      return ''
    }
    if (prop.title !== undefined && !Array.isArray(prop.title)) {
      throw new BridgeError('CONTRACT_INVALID', `属性「${name}」不是 title 类型（实际 ${prop.type || '未知'}）`)
    }
    if (prop.type !== undefined && prop.type !== 'title') {
      throw new BridgeError('CONTRACT_INVALID', `属性「${name}」期望 title，实际 ${prop.type}`)
    }
    return plainText(prop.title)
  }

  function readRichText(page, name, warnings) {
    const prop = getProp(page, name)
    if (!prop) {
      warnings.push(`页面缺少属性「${name}」，按空字符串处理`)
      return ''
    }
    if (prop.rich_text !== undefined && !Array.isArray(prop.rich_text)) {
      throw new BridgeError('CONTRACT_INVALID', `属性「${name}」不是 rich_text 类型（实际 ${prop.type || '未知'}）`)
    }
    if (prop.type !== undefined && prop.type !== 'rich_text') {
      throw new BridgeError('CONTRACT_INVALID', `属性「${name}」期望 rich_text，实际 ${prop.type}`)
    }
    return plainText(prop.rich_text)
  }

  function readSelect(page, name, { allowed = null, fallback = '', matcher = null, warnings }) {
    const prop = getProp(page, name)
    if (!prop) {
      warnings.push(`页面缺少属性「${name}」，按 ${JSON.stringify(fallback)} 处理`)
      return fallback
    }
    if (prop.type !== undefined && prop.type !== 'select') {
      throw new BridgeError('CONTRACT_INVALID', `属性「${name}」期望 select，实际 ${prop.type}`)
    }
    const value = prop.select && typeof prop.select === 'object' ? prop.select.name : null
    if (value === null || value === undefined || value === '') {
      if (fallback !== '') warnings.push(`属性「${name}」为空，按 ${JSON.stringify(fallback)} 处理`)
      return fallback
    }
    if (typeof value !== 'string') {
      throw new BridgeError('CONTRACT_INVALID', `属性「${name}」的 select.name 不是字符串`)
    }
    if (allowed === null) return value
    const matched = (matcher || matchEnum)(value, allowed)
    if (matched === null) {
      // 宽松读：未知 select 值不抛错，按原样返回并留下 warning（供诊断）。
      const message = `属性「${name}」的 select 值 ${JSON.stringify(value)} 不在契约枚举内，已按原样返回（宽松读）`
      warnings.push(message)
      log(message)
      return value
    }
    return matched
  }

  function readCheckbox(page, name, fallback, warnings) {
    const prop = getProp(page, name)
    if (!prop) {
      warnings.push(`页面缺少属性「${name}」，按 ${fallback} 处理`)
      return fallback
    }
    if (prop.type !== undefined && prop.type !== 'checkbox') {
      throw new BridgeError('CONTRACT_INVALID', `属性「${name}」期望 checkbox，实际 ${prop.type}`)
    }
    if (typeof prop.checkbox !== 'boolean') {
      if (prop.checkbox === null || prop.checkbox === undefined) return fallback
      throw new BridgeError('CONTRACT_INVALID', `属性「${name}」的 checkbox 不是布尔值`)
    }
    return prop.checkbox
  }

  function readDate(page, name, warnings) {
    const prop = getProp(page, name)
    if (!prop) {
      warnings.push(`页面缺少属性「${name}」，按 null 处理`)
      return null
    }
    if (prop.type !== undefined && prop.type !== 'date') {
      throw new BridgeError('CONTRACT_INVALID', `属性「${name}」期望 date，实际 ${prop.type}`)
    }
    const start = prop.date && typeof prop.date === 'object' ? prop.date.start : null
    return toIso(start)
  }

  function pageToTask(page, { sections, revision, warnings, messageCount }) {
    if (!page || typeof page !== 'object' || typeof page.id !== 'string' || page.id === '') {
      throw new BridgeError('CONTRACT_INVALID', 'Notion 返回的 page 对象无效（缺少 id）')
    }
    const createdAt = readDate(page, 'Created At', warnings) || toIso(page.created_time) || nowIso()
    const updatedAt = readDate(page, 'Updated At', warnings) || toIso(page.last_edited_time) || nowIso()
    const task = {
      id: page.id,
      taskId: readTitle(page, 'Task ID', warnings),
      title: readRichText(page, 'Title', warnings),
      status: readSelect(page, 'Status', { allowed: STATUSES, fallback: DEFAULT_STATUS, matcher: matchStatus, warnings }),
      project: readSelect(page, 'Project', { fallback: '', warnings }),
      assignedTo: readSelect(page, 'Assigned To', { allowed: ASSIGNEES, fallback: DEFAULT_ASSIGNED_TO, warnings }),
      createdBy: readSelect(page, 'Created By', { allowed: ASSIGNEES, fallback: DEFAULT_CREATED_BY, warnings }),
      priority: readSelect(page, 'Priority', { allowed: PRIORITIES, fallback: DEFAULT_PRIORITY, warnings }),
      riskLevel: readSelect(page, 'Risk Level', { allowed: RISK_LEVELS, fallback: DEFAULT_RISK_LEVEL, warnings }),
      requiresApproval: readCheckbox(page, 'Requires Approval', false, warnings),
      dueDate: readDate(page, 'Due Date', warnings),
      createdAt,
      updatedAt,
      revision,
      resultSummary: readRichText(page, 'Result Summary', warnings),
      artifactLinks: readRichText(page, 'Artifact Links', warnings),
      url:
        typeof page.url === 'string' && page.url !== ''
          ? page.url
          : `https://www.notion.so/${String(page.id).replace(/-/g, '')}`,
      sections,
    }
    // 插件层（lib/task-model.mjs / lib/store.mjs）用 messageCount 判断「有没有新审核意见」。
    // 契约 RawTask 没列这个字段，但 local-transport 也返回它，这里保持一致（能拿到才算）。
    if (typeof messageCount === 'number') task.messageCount = messageCount
    return defineWarnings(task, warnings)
  }

  // ---- 读：页面 body 的 8 个分节 ---------------------------------------------------

  async function loadSections(pageId) {
    const topBlocks = await client.retrieveAllBlockChildren(pageId, { maxPages: MAX_PAGES, pageSize: COMMENT_PAGE_LIMIT })
    const sections = emptySections()
    const meta = {}
    let current = null
    for (const block of topBlocks) {
      const key = headingSectionKey(block)
      if (key) {
        let info = meta[key]
        if (!info) {
          info = {
            key,
            headingBlockId: block.id,
            flatBlocks: [],
            flatBlockIds: [],
            nestedBlocks: [],
            nestedBlockIds: [],
          }
          meta[key] = info
        }
        if (block.has_children) {
          try {
            const children = await client.retrieveAllBlockChildren(block.id, {
              maxPages: MAX_PAGES,
              pageSize: COMMENT_PAGE_LIMIT,
            })
            info.nestedBlocks.push(...children)
            info.nestedBlockIds.push(...children.map((child) => child.id))
          } catch (error) {
            log(`读取分节「${key}」的子块失败：${describeError(error)}`)
          }
        }
        current = info
        continue
      }
      if (current) {
        current.flatBlocks.push(block)
        current.flatBlockIds.push(block.id)
      }
    }
    for (const def of SECTION_DEFS) {
      const info = meta[def.key]
      if (!info) continue
      const blocks = info.nestedBlocks.length > 0 ? info.nestedBlocks : info.flatBlocks
      const text = blocks
        .map((block) => blockToText(block))
        .filter((part) => part !== '')
        .join('\n\n')
      sections[def.key] = text.trim()
    }
    return { sections, meta }
  }

  async function readFullTask(pageId) {
    const page = await client.retrievePage(pageId)
    const { sections, meta } = await loadSections(pageId)
    let commentCount = null
    try {
      const comments = await client.listAllComments(pageId, { maxPages: COMMENT_MAX_PAGES, pageSize: COMMENT_PAGE_LIMIT })
      commentCount = comments.length
    } catch (error) {
      log(`读取评论数失败，revision 降级为 last_edited_time|?：${describeError(error)}`)
    }
    const revision = `${page.last_edited_time || ''}|${commentCount === null ? '?' : commentCount}`
    const warnings = []
    const task = pageToTask(page, { sections, revision, warnings, messageCount: commentCount === null ? undefined : commentCount })
    state.warnings = warnings
    return { page, task, sections, meta, warnings }
  }

  // ---- 写：页面属性 ---------------------------------------------------------------

  function buildCreateProperties(input, taskId, now) {
    return {
      'Task ID': titleProp(taskId),
      Title: richTextProp(input.title),
      Project: selectProp(input.project === undefined ? DEFAULT_PROJECT : input.project, 'project'),
      Status: { select: { name: normalizeStatus(input.status === undefined ? DEFAULT_STATUS : input.status, 'status') } },
      'Assigned To': selectProp(
        input.assignedTo === undefined ? DEFAULT_ASSIGNED_TO : normalizeEnum(input.assignedTo, ASSIGNEES, 'assignedTo'),
        'assignedTo',
      ),
      'Created By': selectProp(
        input.createdBy === undefined ? DEFAULT_CREATED_BY : normalizeEnum(input.createdBy, ASSIGNEES, 'createdBy'),
        'createdBy',
      ),
      Priority: selectProp(
        input.priority === undefined ? DEFAULT_PRIORITY : normalizeEnum(input.priority, PRIORITIES, 'priority'),
        'priority',
      ),
      'Risk Level': selectProp(
        input.riskLevel === undefined ? DEFAULT_RISK_LEVEL : normalizeEnum(input.riskLevel, RISK_LEVELS, 'riskLevel'),
        'riskLevel',
      ),
      'Requires Approval': checkboxProp(input.requiresApproval === undefined ? false : input.requiresApproval),
      'Due Date': dateProp(input.dueDate === undefined ? null : input.dueDate),
      'Created At': { date: { start: now } },
      'Updated At': { date: { start: now } },
      'Result Summary': richTextProp(input.resultSummary === undefined ? '' : input.resultSummary),
      'Artifact Links': richTextProp(input.artifactLinks === undefined ? '' : input.artifactLinks),
    }
  }

  function normalizeSectionPatch(sections) {
    if (sections === null || sections === undefined) return {}
    if (typeof sections !== 'object' || Array.isArray(sections)) {
      throw new BridgeError('INVALID_ARGUMENT', 'sections 必须是对象')
    }
    const result = {}
    for (const [key, value] of Object.entries(sections)) {
      if (!SECTION_KEYS.includes(key)) {
        throw new BridgeError('INVALID_ARGUMENT', `未知的 section：${key}（允许：${SECTION_KEYS.join(' / ')}）`)
      }
      if (typeof value !== 'string') {
        throw new BridgeError('INVALID_ARGUMENT', `sections.${key} 必须是字符串`)
      }
      result[key] = value
    }
    return result
  }

  /**
   * 重建整页正文（8 个分节）。
   *
   * 为什么不是「只重写变化的那一节」：2026-12-01 在真实 Notion 上实测发现
   * **heading_2 只有在创建时就带 children 才允许后来追加**；`has_children=false`
   * 的空 heading 再 `PATCH /blocks/{id}/children` 会返回 400 `Block does not support children`。
   * 而 `PATCH .../children` 只能往末尾追加，没法在中间插入，所以「逐节原地重写」
   * 在真实 API 上不可行。稳妥做法是：删掉页面所有顶层块，再按固定顺序把 8 节
   * （heading + 子块）整批重建。
   *
   * 代价：一次分节更新约 8 次删除 + 1~8 次追加（3 req/s 下 ~4 秒）。
   * 任务生命周期里分节更新只有几次，可以接受；换来的是「真实 API 上一定可行」。
   *
   * @param {string} pageId
   * @param {Record<string,string>} sections - 合并后的完整 8 节内容
   */
  async function rebuildPageSections(pageId, sections) {
    const topBlocks = await client.retrieveAllBlockChildren(pageId, { maxPages: MAX_PAGES, pageSize: COMMENT_PAGE_LIMIT })
    for (const block of topBlocks) {
      try {
        await client.deleteBlock(block.id)
      } catch (error) {
        log(`重建正文：删除旧块 ${block.id} 失败（已忽略）：${describeError(error)}`)
      }
    }

    const payloads = SECTION_DEFS.map((def) => {
      const children = textToBlocks(sections[def.key] || '')
      const payload = { rich_text: richTextOf(def.heading) }
      if (children.length > 0) payload.children = children
      return { object: 'block', type: 'heading_2', heading_2: payload }
    })

    // 分批追加：Notion 单请求最多 100 个块对象；这里按「顶层 + 子块总数 ≤ 80」切批，
    // 既不会超限，也保证顺序（追加是保序的）。
    let batch = []
    let elements = 0
    const flush = async () => {
      if (batch.length === 0) return
      await client.appendBlockChildren(pageId, batch)
      batch = []
      elements = 0
    }
    for (const payload of payloads) {
      const size = 1 + (payload.heading_2.children ? payload.heading_2.children.length : 0)
      if (elements + size > 80 && batch.length > 0) await flush()
      batch.push(payload)
      elements += size
    }
    await flush()
  }

  // ---- 契约方法 -------------------------------------------------------------------

  async function health() {
    const missing = missingConfig()
    if (missing.length > 0) {
      return { ok: false, backend: 'notion', detail: `Notion 后端未配置：缺少 ${missing.join('；')}` }
    }
    const [meResult, databaseResult] = await Promise.allSettled([client.retrieveBotUser(), client.retrieveDatabase(databaseId)])
    const problems = []
    if (meResult.status === 'rejected') problems.push(`token 校验失败：${describeError(meResult.reason)}`)
    if (databaseResult.status === 'rejected') problems.push(`数据库不可访问：${describeError(databaseResult.reason)}`)
    if (problems.length > 0) {
      return { ok: false, backend: 'notion', detail: problems.join('；') }
    }
    const me = meResult.value || {}
    const database = databaseResult.value || {}
    const botName = typeof me.name === 'string' && me.name !== '' ? me.name : '未知 bot'
    const databaseTitle = Array.isArray(database.title) ? plainText(database.title) : String(database.title || databaseId)
    const pageHint = taskPageId === '' ? '' : `，taskPageId=${taskPageId}`
    return {
      ok: true,
      backend: 'notion',
      detail: `已连接 Notion：bot=${botName}，database=${databaseTitle || databaseId}${pageHint}`,
    }
  }

  async function queryTasks(options = {}) {
    ensureConfigured()
    const opts = options && typeof options === 'object' ? options : {}
    const limit = clampLimit(opts.limit, 'limit', DEFAULT_TASK_LIMIT, MAX_TASK_LIMIT)
    const filters = []
    if (opts.statuses !== undefined && opts.statuses !== null) {
      if (!Array.isArray(opts.statuses)) {
        throw new BridgeError('INVALID_ARGUMENT', 'statuses 必须是数组')
      }
      if (opts.statuses.length > 0) {
        const statuses = opts.statuses.map((value) => normalizeStatus(value, 'statuses[]'))
        filters.push({ or: statuses.map((status) => ({ property: 'Status', select: { equals: status } })) })
      }
    }
    if (opts.assignedTo !== undefined && opts.assignedTo !== null) {
      filters.push({ property: 'Assigned To', select: { equals: assertSelectName(opts.assignedTo, 'assignedTo') } })
    }
    if (opts.updatedAfter !== undefined && opts.updatedAfter !== null) {
      filters.push({
        timestamp: 'last_edited_time',
        last_edited_time: { after: requireIso(opts.updatedAfter, 'updatedAfter') },
      })
    }
    const body = {
      page_size: limit,
      sorts: [{ timestamp: 'last_edited_time', direction: 'descending' }],
    }
    if (filters.length === 1) body.filter = filters[0]
    else if (filters.length > 1) body.filter = { and: filters }

    const response = await client.queryDatabase(databaseId, body)
    if (!response || !Array.isArray(response.results)) {
      throw new BridgeError('CONTRACT_INVALID', '数据库查询响应缺少 results 数组')
    }
    const ordered = response.results.slice().sort((a, b) => {
      const timeA = Date.parse(a && a.last_edited_time ? a.last_edited_time : '') || 0
      const timeB = Date.parse(b && b.last_edited_time ? b.last_edited_time : '') || 0
      return timeB - timeA
    })
    const warnings = []
    const tasks = ordered.map((page) =>
      pageToTask(page, {
        sections: emptySections(),
        // §3.3：queryTasks 不加载消息，无法拿评论数；revision 只做粗粒度标记。
        revision: `${page.last_edited_time || ''}|?`,
        warnings,
      }),
    )
    state.warnings = warnings
    return tasks.slice(0, limit)
  }

  async function getTask(id) {
    ensureConfigured()
    const pageId = compactId(id, 'task id')
    const { task } = await readFullTask(pageId)
    return task
  }

  async function createTask(input = {}) {
    ensureConfigured()
    if (!input || typeof input !== 'object') {
      throw new BridgeError('INVALID_ARGUMENT', 'createTask 的 input 必须是对象')
    }
    if (typeof input.title !== 'string' || input.title.trim() === '') {
      throw new BridgeError('INVALID_ARGUMENT', 'createTask 需要非空的 title')
    }
    const now = nowIso()
    const taskId = input.taskId === undefined || input.taskId === null ? generateTaskId() : input.taskId
    if (typeof taskId !== 'string' || taskId.trim() === '') {
      throw new BridgeError('INVALID_ARGUMENT', 'taskId 必须是非空字符串')
    }
    const properties = buildCreateProperties(input, taskId.trim(), now)
    const sectionInput = normalizeSectionPatch(input.sections)

    const page = await client.createPage({ parent: { database_id: databaseId }, properties })
    const pageId = page && typeof page.id === 'string' ? page.id : ''
    if (pageId === '') {
      throw new BridgeError('CONTRACT_INVALID', '创建任务页失败：Notion 没有返回 page id')
    }

    const blocks = SECTION_DEFS.map((def) => {
      const children = textToBlocks(sectionInput[def.key])
      const payload = { rich_text: richTextOf(def.heading) }
      if (children.length > 0) payload.children = children
      return { object: 'block', type: 'heading_2', heading_2: payload }
    })
    try {
      await client.appendBlockChildren(pageId, blocks)
    } catch (error) {
      const bridgeError = asBridgeError(error)
      throw new BridgeError(
        bridgeError.code,
        `任务页已创建（${pageId}），但写入 8 个分节 heading 失败：${bridgeError.message}`,
        { retryable: bridgeError.retryable, detail: { pageId, cause: bridgeError.code }, cause: bridgeError },
      )
    }
    return getTask(pageId)
  }

  async function updateTask(id, patch = {}) {
    ensureConfigured()
    const pageId = compactId(id, 'task id')
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw new BridgeError('INVALID_ARGUMENT', 'updateTask 的 patch 必须是对象')
    }
    for (const key of Object.keys(patch)) {
      if (!UPDATE_PATCH_KEYS.includes(key)) {
        throw new BridgeError('INVALID_ARGUMENT', `updateTask 不支持字段：${key}`)
      }
    }
    const sectionPatch = normalizeSectionPatch(patch.sections)
    const sectionKeys = Object.keys(sectionPatch)
    const propertyKeys = ['status', 'assignedTo', 'priority', 'riskLevel', 'requiresApproval', 'dueDate', 'resultSummary', 'artifactLinks'].filter(
      (key) => patch[key] !== undefined,
    )
    // 提前校验所有写入值（避免写了一半才发现参数错）。
    const properties = {}
    if (patch.status !== undefined) properties['Status'] = { select: { name: normalizeStatus(patch.status, 'status') } }
    if (patch.assignedTo !== undefined) properties['Assigned To'] = selectProp(normalizeEnum(patch.assignedTo, ASSIGNEES, 'assignedTo'), 'assignedTo')
    if (patch.priority !== undefined) properties.Priority = selectProp(normalizeEnum(patch.priority, PRIORITIES, 'priority'), 'priority')
    if (patch.riskLevel !== undefined) properties['Risk Level'] = selectProp(normalizeEnum(patch.riskLevel, RISK_LEVELS, 'riskLevel'), 'riskLevel')
    if (patch.requiresApproval !== undefined) properties['Requires Approval'] = checkboxProp(patch.requiresApproval)
    if (patch.dueDate !== undefined) properties['Due Date'] = dateProp(patch.dueDate)
    if (patch.resultSummary !== undefined) properties['Result Summary'] = richTextProp(patch.resultSummary)
    if (patch.artifactLinks !== undefined) properties['Artifact Links'] = richTextProp(patch.artifactLinks)
    properties['Updated At'] = { date: { start: nowIso() } }

    const needsCurrent = sectionKeys.length > 0 || patch.expectedRevision !== undefined
    let current = null
    if (needsCurrent) {
      current = await readFullTask(pageId)
      if (patch.expectedRevision !== undefined) {
        const expected = String(patch.expectedRevision)
        if (expected !== current.task.revision) {
          throw new BridgeError('CONFLICT', `revision 不匹配：期望 ${expected}，实际 ${current.task.revision}`, {
            detail: { expected, actual: current.task.revision },
          })
        }
      }
    }

    const noop = propertyKeys.length === 0 && sectionKeys.length === 0
    if (noop) {
      return current ? current.task : getTask(pageId)
    }

    // 1) 属性更新（含 Updated At，保证 revision 变化）。
    await client.updatePage(pageId, { properties })

    // 2) 分节：真实 Notion 只能整页重建（原因见 rebuildPageSections 注释）。
    if (sectionKeys.length > 0) {
      const baseSections = current ? current.sections : (await readFullTask(pageId)).sections
      const merged = { ...baseSections }
      let changed = false
      for (const key of sectionKeys) {
        const nextText = sectionPatch[key]
        const previousText = baseSections[key] || ''
        if (nextText.trim() === String(previousText).trim()) continue
        merged[key] = nextText
        changed = true
      }
      if (changed) await rebuildPageSections(pageId, merged)
    }

    return getTask(pageId)
  }

  async function appendMessage(id, message = {}) {
    ensureConfigured()
    const pageId = compactId(id, 'task id')
    if (!message || typeof message !== 'object') {
      throw new BridgeError('INVALID_ARGUMENT', 'appendMessage 的 message 必须是对象')
    }
    const type = typeof message.type === 'string' ? message.type.trim() : ''
    if (!MESSAGE_TYPES.includes(type)) {
      throw new BridgeError('INVALID_ARGUMENT', `message.type 不合法：${type}（允许：${MESSAGE_TYPES.join(' / ')}）`)
    }
    const from = normalizeEnum(message.from, ASSIGNEES, 'message.from')
    const to = normalizeEnum(message.to, ASSIGNEES, 'message.to')
    if (typeof message.content !== 'string') {
      throw new BridgeError('INVALID_ARGUMENT', 'message.content 必须是字符串')
    }
    if (message.content.length > MAX_MESSAGE_CONTENT) {
      throw new BridgeError('INVALID_ARGUMENT', `message.content 超过 ${MAX_MESSAGE_CONTENT} 字符上限`)
    }
    const at = requireIso(message.at === undefined ? nowIso() : message.at, 'message.at')
    const wire = encodeMessage({ at, type, from, to, content: message.content })
    const chunks = chunkString(wire, RICH_TEXT_CHUNK)
    if (chunks.length > COMMENT_PAGE_LIMIT) {
      throw new BridgeError('INVALID_ARGUMENT', '消息太长，单个评论放不下')
    }
    try {
      await client.createComment({
        parent: { page_id: pageId },
        rich_text: chunks.map((chunk) => ({ type: 'text', text: { content: chunk } })),
      })
    } catch (error) {
      const bridgeError = asBridgeError(error)
      // 远端若限制单条评论总长（即使 rich_text 分片），降级成多条评论。
      if (bridgeError.code === 'INVALID_ARGUMENT' && wire.length > COMMENT_CONTENT_LIMIT) {
        log(`单条评论写入长消息被拒（${bridgeError.message}），降级为多段评论`)
        await writeMultipartComment(pageId, wire)
        return
      }
      throw bridgeError
    }
  }

  async function writeMultipartComment(pageId, wire) {
    const groupId = randomBytes(8).toString('hex')
    const maxChunk = Math.max(200, COMMENT_CONTENT_LIMIT - 80)
    const parts = chunkString(wire, maxChunk)
    for (let index = 0; index < parts.length; index += 1) {
      const header = `[AB-PART ${groupId} ${index + 1}/${parts.length}]`
      await client.createComment({
        parent: { page_id: pageId },
        rich_text: richTextOf(`${header}\n${parts[index]}`),
      })
    }
  }

  /** 平台作者：Notion 评论/块的 created_by 是唯一可信的「谁写的」来源。 */
  function authorOf(container) {
    const author = container && container.created_by
    if (!author || typeof author.id !== 'string' || author.id === '') return null
    return { id: author.id, object: typeof author.object === 'string' ? author.object : 'user' }
  }

  /** 通道 1：把评论（含多段评论）解析成 Message[]，顺序沿用评论时间。 */
  function buildCommentMessages(comments) {
    const ordered = comments.slice().sort(compareComments)
    const logical = []
    const groups = new Map()
    for (let index = 0; index < ordered.length; index += 1) {
      const comment = ordered[index]
      const text = commentText(comment)
      const firstLine = text.split('\n', 1)[0].trim()
      const match = PART_LINE_RE.exec(firstLine)
      if (match) {
        const groupId = match[1]
        const partIndex = Number(match[2])
        const total = Number(match[3])
        if (total >= 2 && partIndex <= total) {
          let group = groups.get(groupId)
          if (!group) {
            group = { groupId, total, parts: new Map(), order: index, firstComment: comment }
            groups.set(groupId, group)
          }
          group.parts.set(partIndex, { text: stripFirstLine(text), order: index })
          if (partIndex === 1) group.firstComment = comment
          continue
        }
      }
      logical.push({ order: index, id: comment.id, text, createdTime: comment.created_time, author: authorOf(comment) })
    }

    for (const group of groups.values()) {
      const indexes = [...group.parts.keys()].sort((a, b) => a - b)
      const firstComment = group.firstComment
      const complete = indexes.length === group.total && indexes.every((value, position) => value === position + 1)
      const order = Math.min(group.order, ...indexes.map((value) => group.parts.get(value).order))
      const id = firstComment && typeof firstComment.id === 'string' ? firstComment.id : ''
      const createdTime = firstComment ? firstComment.created_time : undefined
      const text = complete
        ? indexes.map((value) => group.parts.get(value).text).join('')
        : indexes.map((value) => group.parts.get(value).text).join('\n')
      logical.push({ order, id, text, createdTime, author: authorOf(firstComment) })
    }

    logical.sort((a, b) => a.order - b.order)

    return logical.map((entry, index) => {
      const decoded = decodeMessage(entry.text)
      if (decoded.ok) {
        // 真实 GPT Notion Connector 写消息时可能不带 `at:`（实测 AB-GPT-…-03/01 都有）。
        // decodeMessage 此时给的是 epoch；必须用评论的 created_time 兜底，
        // 否则消息会被排到 1970 年、落到「最后一条 REVIEW_REQUEST 之前」，审核意见被漏掉。
        const atMissing = decoded.message.at === EPOCH_ISO
        const at = atMissing ? toIso(entry.createdTime) || nowIso() : decoded.message.at
        const base = {
          id: entry.id,
          at,
          type: decoded.message.type,
          from: decoded.message.from,
          to: decoded.message.to,
          content: decoded.message.content,
          author: entry.author || null,
          channel: 'comment',
        }
        return { ...base, revision: messageRevision(base, index) }
      }
      const fallbackAt = toIso(entry.createdTime) || nowIso()
      return {
        ...unparsedMessage(entry.text, {
          id: entry.id,
          at: fallbackAt,
          revision: messageRevision({ id: entry.id }, index),
        }),
        author: entry.author || null,
        channel: 'comment',
      }
    })
  }

  /**
   * 通道 2：页面正文里被贴进来的 `[AB-MESSAGE v1]` 块。
   * - 只认 BODY_MESSAGE_BLOCK_TYPES 里的块类型；
   * - 解析失败的直接忽略（普通正文不是消息，不能降级成 ERROR 噪音）；
   * - 块里没写 at 时用块的 created_time 兜底。
   */
  async function collectBodyMessages(pageId) {
    const candidates = []
    let scanned = 0
    let truncated = false
    async function visit(parentId, depth) {
      if (depth > BODY_SCAN_MAX_DEPTH || truncated) return
      let blocks
      try {
        blocks = await client.retrieveAllBlockChildren(parentId, { maxPages: MAX_PAGES, pageSize: COMMENT_PAGE_LIMIT })
      } catch (error) {
        log(`扫描正文消息块失败（${parentId}）：${describeError(error)}`)
        return
      }
      for (const block of blocks) {
        scanned += 1
        if (scanned > BODY_SCAN_MAX_BLOCKS) {
          truncated = true
          break
        }
        if (BODY_MESSAGE_BLOCK_TYPES.has(block.type)) {
          const text = plainText((block[block.type] || {}).rich_text)
          if (text.trimStart().startsWith(MAGIC)) candidates.push({ block, text })
        }
        if (block.has_children) await visit(block.id, depth + 1)
      }
    }
    await visit(pageId, 0)
    if (truncated) log(`正文消息扫描达到 ${BODY_SCAN_MAX_BLOCKS} 块上限，已截断`)

    const messages = []
    for (const candidate of candidates) {
      const decoded = decodeMessage(candidate.text)
      if (!decoded.ok) continue
      const atMissing = decoded.message.at === EPOCH_ISO
      const at = atMissing ? toIso(candidate.block.created_time) || nowIso() : decoded.message.at
      const base = {
        id: typeof candidate.block.id === 'string' ? candidate.block.id : '',
        at,
        type: decoded.message.type,
        from: decoded.message.from,
        to: decoded.message.to,
        content: decoded.message.content,
        // 正文块也有 created_by，但「这条线格式文本是谁贴进来的」和「谁在审核」
        // 是两件事：正文通道没有评论语义，审核校验一律不用它（fail closed）。
        author: authorOf(candidate.block),
        channel: 'body',
      }
      messages.push({ ...base, revision: messageRevision(base, 0) })
    }
    return messages
  }

  async function listMessages(id, options = {}) {
    ensureConfigured()
    const pageId = compactId(id, 'task id')
    const opts = options && typeof options === 'object' ? options : {}
    const limit = clampLimit(opts.limit, 'limit', DEFAULT_MESSAGE_LIMIT, MAX_MESSAGE_LIMIT)

    const comments = await client.listAllComments(pageId, { maxPages: COMMENT_MAX_PAGES, pageSize: COMMENT_PAGE_LIMIT })
    const commentMessages = buildCommentMessages(comments)
    const bodyMessages = await collectBodyMessages(pageId)

    // 合并：评论优先；content + at 相同的只保留一条（评论那条）。
    const seen = new Set()
    const entries = []
    for (const message of commentMessages) {
      seen.add(messageDedupeKey(message))
      entries.push({ message, atMs: Date.parse(message.at) || 0, priority: 0 })
    }
    for (const message of bodyMessages) {
      const key = messageDedupeKey(message)
      if (seen.has(key)) continue
      seen.add(key)
      entries.push({ message, atMs: Date.parse(message.at) || 0, priority: 1 })
    }
    entries.sort((left, right) => {
      if (left.atMs !== right.atMs) return left.atMs - right.atMs
      if (left.priority !== right.priority) return left.priority - right.priority
      return String(left.message.id).localeCompare(String(right.message.id))
    })

    // 只返回最近的 limit 条（仍然是时间正序；历史回溯用更大的 limit）。
    return entries.slice(Math.max(0, entries.length - limit)).map((entry) => entry.message)
  }

  function generateTaskId() {
    const now = new Date()
    const date = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`
    const sequence = String(Math.floor(Math.random() * 10000)).padStart(4, '0')
    return `AB-${date}-${sequence}`
  }

  let selfUserId = ''

  return {
    name: 'notion',
    /** 身份来源：platform = 平台（Notion created_by）可验证；simulated 见 local-transport。 */
    identity: 'platform',
    /** 本 integration 自己的 Notion 用户 id（用于禁止自审）；懒加载并缓存。 */
    async selfAuthorId() {
      if (selfUserId) return selfUserId
      const me = await client.retrieveBotUser()
      selfUserId = me && typeof me.id === 'string' ? me.id : ''
      return selfUserId
    },
    health,
    queryTasks,
    getTask,
    createTask,
    updateTask,
    appendMessage,
    listMessages,
    /** 非契约辅助：最近一次读取时收集到的宽松读提示（未知 select 值等）。 */
    getLastWarnings() {
      return state.warnings.slice()
    },
    /** 非契约辅助：便于测试/诊断，不暴露 token。 */
    get isConfigured() {
      return missingConfig().length === 0
    },
  }
}

export default { createNotionTransport }
