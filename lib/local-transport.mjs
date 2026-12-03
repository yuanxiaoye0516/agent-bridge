/**
 * 本地离线后端。
 *
 * 它不是玩具：契约里的每个方法都真的实现，所以
 *   - 没有 Notion token 时插件仍然能完整跑通（自动领取、汇报、审核、返工、恢复）；
 *   - `test/` 里的 T1–T10 端到端测试用它，不依赖网络；
 *   - 真实 Notion 出故障时可以 `backend: local` 降级（任务会记在本地，恢复后不自动搬迁，
 *     这点在 README 里写明，免得以为能自动合并）。
 *
 * 存储：`<dataDir>/local-backend.json`，单文件、原子写。
 */

import path from 'node:path'
import { promises as fs } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { BridgeError } from './errors.mjs'
import { encodeMessage, decodeMessage, unparsedMessage, messageRevision } from './message-format.mjs'

const BACKEND_VERSION = 1
const MAX_LIMIT = 100
const DEFAULT_LIMIT = 50

const STATUSES = ['Draft', 'Ready', 'Accepted', 'In Progress', 'Blocked', 'Review Requested',
  'Changes Requested', 'Approved', 'Done', 'Cancelled']

const SECTION_KEYS = ['brief', 'context', 'constraints', 'acceptance', 'executionLog', 'deliverables', 'review', 'finalResult']

const PRIORITIES = ['Low', 'Normal', 'High', 'Urgent']
const RISKS = ['Low', 'Medium', 'High']
const PARTIES = ['GPT', 'DSH', 'Gemini', 'User']

function nowIso() {
  return new Date().toISOString()
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

function emptyDoc() {
  return { version: BACKEND_VERSION, seq: 0, tasks: {}, messages: {} }
}

function normalizeStatus(value) {
  const text = String(value === undefined || value === null ? '' : value).trim()
  if (!text) return 'Draft'
  const wanted = text.toLowerCase().replace(/[\s_-]+/g, '')
  for (const status of STATUSES) {
    if (status.toLowerCase().replace(/[\s_-]+/g, '') === wanted) return status
  }
  throw new BridgeError('CONTRACT_INVALID', `本地后端收到未知状态：${text}`)
}

function pickOneOf(value, allowed, fallback, label) {
  if (value === undefined || value === null || value === '') return fallback
  const text = String(value).trim()
  const matched = allowed.find((item) => item.toLowerCase() === text.toLowerCase())
  if (!matched) throw new BridgeError('INVALID_ARGUMENT', `${label} 只能是 ${allowed.join(' / ')}，收到 ${text}`)
  return matched
}

function normalizeSections(input) {
  const sections = {}
  for (const key of SECTION_KEYS) sections[key] = ''
  if (input && typeof input === 'object') {
    for (const key of SECTION_KEYS) {
      if (typeof input[key] === 'string') sections[key] = input[key]
    }
  }
  return sections
}

/**
 * @param {{ dataDir: string, log?: (message: string) => void, latencyMs?: number }} config
 */
export function createLocalTransport(config = {}) {
  const dataDir = path.resolve(String(config.dataDir || path.join(process.cwd(), '.agent-bridge')))
  const file = path.join(dataDir, 'local-backend.json')
  const log = typeof config.log === 'function' ? config.log : () => {}
  const latencyMs = Number.isFinite(config.latencyMs) ? Math.max(0, config.latencyMs) : 0

  let writeChain = Promise.resolve()

  async function sleep(ms) {
    if (ms <= 0) return
    await new Promise((resolve) => setTimeout(resolve, ms))
  }

  async function atomicWrite(value) {
    await fs.mkdir(dataDir, { recursive: true })
    const tmp = `${file}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`
    const text = `${JSON.stringify(value, null, 2)}\n`
    await fs.writeFile(tmp, text, 'utf8')
    try {
      await fs.rename(tmp, file)
    } catch (error) {
      try {
        await fs.writeFile(file, text, 'utf8')
        await fs.unlink(tmp).catch(() => {})
      } catch {
        await fs.unlink(tmp).catch(() => {})
        throw error
      }
    }
  }

  /**
   * 每次都从磁盘读：CLI（另一个进程）可能刚写过 local-backend.json，
   * 缓存会让「CLI 造任务 → 插件同步」看不见彼此。文件很小，代价可以忽略。
   */
  async function readDoc() {
    try {
      const raw = await fs.readFile(file, 'utf8')
      const parsed = JSON.parse(raw)
      if (!parsed || typeof parsed !== 'object' || typeof parsed.tasks !== 'object' || parsed.tasks === null) {
        throw new Error('local-backend.json 结构不符合预期')
      }
      return { ...emptyDoc(), ...parsed, tasks: { ...parsed.tasks }, messages: { ...parsed.messages } }
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        return emptyDoc()
      }
      if (error instanceof BridgeError) {
        throw error
      }
      const backup = `${file}.corrupt-${Date.now()}`
      try {
        await fs.rename(file, backup)
        log(`local-backend.json 损坏（${messageOf(error)}），已备份到 ${backup}，按空库重建`)
      } catch {
        log(`local-backend.json 损坏（${messageOf(error)}），按空库继续`)
      }
      return emptyDoc()
    }
  }

  /** 串行写盘；调用方传自己的那份 doc。 */
  async function commit(doc) {
    const snapshot = JSON.parse(JSON.stringify(doc))
    const task = writeChain.then(() => atomicWrite(snapshot))
    writeChain = task.catch(() => {})
    await task
  }

  function requireTask(d, id) {
    const task = d.tasks[String(id)]
    if (!task) throw new BridgeError('NOT_FOUND', `本地后端没有任务 ${String(id)}（可能只在真实 Notion 里）`)
    return task
  }

  function toRaw(d, task) {
    const messages = d.messages[task.id] || []
    return {
      id: task.id,
      taskId: task.taskId,
      title: task.title,
      status: task.status,
      project: task.project,
      assignedTo: task.assignedTo,
      createdBy: task.createdBy,
      priority: task.priority,
      riskLevel: task.riskLevel,
      requiresApproval: task.requiresApproval === true,
      dueDate: task.dueDate || null,
      createdAt: task.createdAt,
      updatedAt: task.updatedAt,
      revision: `${task.updatedAt}|${messages.length}`,
      messageCount: messages.length,
      resultSummary: task.resultSummary || '',
      artifactLinks: task.artifactLinks || '',
      url: task.url || `local://${task.id}`,
      sections: normalizeSections(task.sections),
    }
  }

  function touch(task) {
    task.updatedAt = nowIso()
  }

  function nextTaskId(d) {
    d.seq = (Number(d.seq) || 0) + 1
    const date = new Date()
    const pad = (n) => String(n).padStart(2, '0')
    return `LB-${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${String(d.seq).padStart(4, '0')}`
  }

  async function health() {
    try {
      const d = await readDoc()
      await fs.mkdir(dataDir, { recursive: true })
      const probe = path.join(dataDir, `.health-${process.pid}`)
      await fs.writeFile(probe, 'ok', 'utf8')
      await fs.unlink(probe).catch(() => {})
      return { ok: true, backend: 'local', detail: `本地 JSON 后端可用：${file}（${Object.keys(d.tasks).length} 个任务）` }
    } catch (error) {
      return { ok: false, backend: 'local', detail: `本地后端不可用：${messageOf(error)}` }
    }
  }

  async function queryTasks(opts = {}) {
    const d = await readDoc()
    await sleep(latencyMs)
    const limit = Math.max(1, Math.min(MAX_LIMIT, Number(opts.limit) || DEFAULT_LIMIT))
    const statuses = Array.isArray(opts.statuses) && opts.statuses.length
      ? opts.statuses.map((status) => normalizeStatus(status))
      : null
    const assignedTo = typeof opts.assignedTo === 'string' && opts.assignedTo.trim() ? opts.assignedTo.trim() : ''
    const updatedAfter = typeof opts.updatedAfter === 'string' && opts.updatedAfter ? Date.parse(opts.updatedAfter) : null
    let rows = Object.values(d.tasks)
    if (statuses) rows = rows.filter((task) => statuses.includes(task.status))
    if (assignedTo) rows = rows.filter((task) => task.assignedTo === assignedTo)
    if (updatedAfter !== null && Number.isFinite(updatedAfter)) {
      rows = rows.filter((task) => Date.parse(task.updatedAt) > updatedAfter)
    }
    rows.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
    return rows.slice(0, limit).map((task) => toRaw(d, task))
  }

  async function getTask(id) {
    const d = await readDoc()
    await sleep(latencyMs)
    return toRaw(d, requireTask(d, id))
  }

  async function createTask(input = {}) {
    const d = await readDoc()
    await sleep(latencyMs)
    const title = String(input.title || '').trim()
    if (!title) throw new BridgeError('INVALID_ARGUMENT', 'createTask 需要 title')
    const id = randomUUID()
    const at = nowIso()
    const task = {
      id,
      taskId: String(input.taskId || '').trim() || nextTaskId(d),
      title,
      status: normalizeStatus(input.status || 'Draft'),
      project: String(input.project || 'Agent Bridge').trim(),
      assignedTo: pickOneOf(input.assignedTo, PARTIES, 'DSH', 'assignedTo'),
      createdBy: pickOneOf(input.createdBy, PARTIES, 'DSH', 'createdBy'),
      priority: pickOneOf(input.priority, PRIORITIES, 'Normal', 'priority'),
      riskLevel: pickOneOf(input.riskLevel, RISKS, 'Low', 'riskLevel'),
      requiresApproval: input.requiresApproval === true,
      dueDate: input.dueDate ? String(input.dueDate) : null,
      createdAt: at,
      updatedAt: at,
      resultSummary: String(input.resultSummary || ''),
      artifactLinks: String(input.artifactLinks || ''),
      url: `local://${id}`,
      sections: normalizeSections(input.sections),
    }
    d.tasks[id] = task
    d.messages[id] = []
    await commit(d)
    return toRaw(d, task)
  }

  async function updateTask(id, patch = {}) {
    const d = await readDoc()
    await sleep(latencyMs)
    const task = requireTask(d, id)
    if (patch.expectedRevision !== undefined && patch.expectedRevision !== null && patch.expectedRevision !== '') {
      const current = `${task.updatedAt}|${(d.messages[task.id] || []).length}`
      if (String(patch.expectedRevision) !== current) {
        throw new BridgeError('CONFLICT', `revision 不匹配：期望 ${patch.expectedRevision}，实际 ${current}`)
      }
    }
    if (patch.status !== undefined) task.status = normalizeStatus(patch.status)
    if (patch.assignedTo !== undefined) task.assignedTo = pickOneOf(patch.assignedTo, PARTIES, task.assignedTo, 'assignedTo')
    if (patch.priority !== undefined) task.priority = pickOneOf(patch.priority, PRIORITIES, task.priority, 'priority')
    if (patch.riskLevel !== undefined) task.riskLevel = pickOneOf(patch.riskLevel, RISKS, task.riskLevel, 'riskLevel')
    if (patch.requiresApproval !== undefined) task.requiresApproval = patch.requiresApproval === true
    if (patch.dueDate !== undefined) task.dueDate = patch.dueDate ? String(patch.dueDate) : null
    if (patch.resultSummary !== undefined) task.resultSummary = String(patch.resultSummary)
    if (patch.artifactLinks !== undefined) task.artifactLinks = String(patch.artifactLinks)
    if (patch.sections && typeof patch.sections === 'object') {
      for (const key of SECTION_KEYS) {
        if (typeof patch.sections[key] === 'string') task.sections[key] = patch.sections[key]
      }
    }
    touch(task)
    await commit(d)
    return toRaw(d, task)
  }

  async function appendMessage(id, message = {}) {
    const d = await readDoc()
    await sleep(latencyMs)
    const task = requireTask(d, id)
    const encoded = encodeMessage(message)
    const decoded = decodeMessage(encoded)
    if (!decoded.ok) throw new BridgeError('INTERNAL', `本地后端编码后无法解析：${decoded.reason}`)
    d.messages[task.id] = d.messages[task.id] || []
    d.messages[task.id].push({
      id: randomUUID(),
      at: decoded.message.at,
      raw: encoded,
    })
    touch(task)
    await commit(d)
  }

  async function listMessages(id, opts = {}) {
    const d = await readDoc()
    await sleep(latencyMs)
    const task = requireTask(d, id)
    const limit = Math.max(1, Math.min(MAX_LIMIT, Number(opts.limit) || DEFAULT_LIMIT))
    const rows = (d.messages[task.id] || []).slice(-limit)
    return rows.map((row, index) => {
      const decoded = decodeMessage(row.raw)
      if (!decoded.ok) {
        return {
          ...unparsedMessage(row.raw, { id: row.id, at: row.at, revision: row.id }),
          // 本地后端没有平台作者：作者 id 是「从 from 字段推出来的模拟值」。
          // review-trust 会把它标成 simulated，默认不信任（allowLocalSimulated=false）。
          channel: 'comment',
          author: { id: `local:${decoded.message ? decoded.message.from : 'unknown'}`, object: 'user' },
        }
      }
      return {
        id: row.id,
        at: decoded.message.at,
        type: decoded.message.type,
        from: decoded.message.from,
        to: decoded.message.to,
        content: decoded.message.content,
        revision: messageRevision({ id: row.id }, index),
        channel: 'comment',
        author: { id: `local:${decoded.message.from}`, object: 'user' },
      }
    })
  }

  /** 测试/演示辅助：清空本地库（只重置本文件，不动别的东西）。 */
  async function reset() {
    await commit(emptyDoc())
  }

  return {
    name: 'local',
    dataDir,
    file,
    /** 本地后端不提供可验证的平台身份；review-trust 默认 fail closed。 */
    identity: 'simulated',
    async selfAuthorId() {
      return 'local:DSH'
    },
    health,
    queryTasks,
    getTask,
    createTask,
    updateTask,
    appendMessage,
    listMessages,
    reset,
  }
}

export default createLocalTransport
