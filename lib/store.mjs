/**
 * 本地状态存储（插件自己的事实层）。
 *
 * 分工：
 *   - 远程（Notion）是「两个 Agent 共享的通信层」，任务内容与消息以它为准；
 *   - 本地这份 JSON 是「DSH 自己的执行状态」：我领取过什么、上次看到哪个 revision、
 *     有没有派发过会话、退避到什么时候。它丢了不会毁掉任务，只会让恢复变慢；
 *     远程丢了才是真丢。
 *
 * 因此：
 *   - 所有写都是「原子替换」（tmp + rename），半个文件写坏比没写更糟；
 *   - 单独一份 append-only 的 journal.jsonl 记审计（SPEC §7.8），永不覆盖；
 *   - 文件损坏时备份原文件再重建，绝不静默清空。
 */

import path from 'node:path'
import { promises as fs } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { BridgeError } from './errors.mjs'

const STATE_VERSION = 1
const MAX_HISTORY = 100
const MAX_JOURNAL_MEMORY = 300
const MAX_CONSECUTIVE_ERRORS = 999

function nowIso() {
  return new Date().toISOString()
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/** 本地日期键（用于每日任务编号）。 */
function dayKey(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0')
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`
}

/** 小时键（用于自动派发限流）。 */
function hourKey(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0')
  return `${dayKey(date)}${pad(date.getHours())}`
}

function emptyState(backend) {
  return {
    version: STATE_VERSION,
    backend: backend || 'local',
    createdAt: nowIso(),
    updatedAt: nowIso(),
    lastSyncAt: '',
    lastError: '',
    tasks: {},
    counters: { taskSeq: {}, dispatch: { hourKey: '', count: 0 } },
    backoff: { attempt: 0, nextAt: '', lastFailureAt: '' },
  }
}

/** 把一段文本切成 list，用于 bridge_status 的紧凑输出。 */
function errorLine(error) {
  if (!error) return ''
  return error instanceof Error ? `${error.code || 'ERROR'} ${error.message}` : String(error)
}

/**
 * @param {object} options
 * @param {string} options.dataDir
 * @param {(message: string) => void} [options.log]
 * @param {string} [options.backend]
 */
export function createStore({ dataDir, log = () => {}, backend = 'local' }) {
  const dir = path.resolve(String(dataDir))
  const stateFile = path.join(dir, 'state.json')
  const journalFile = path.join(dir, 'journal.jsonl')

  /** @type {ReturnType<typeof emptyState>} */
  let state = emptyState(backend)
  /** @type {object[]} 最近的 journal 条目（内存镜像，供 bridge_status 读） */
  let recentJournal = []
  /** 串行写链：并发调用不会交错写同一个文件。 */
  let writeChain = Promise.resolve()
  let loaded = false
  let journalChain = Promise.resolve()

  /** 原子写：先写 tmp 再 rename；Windows 上 rename 覆盖同目录文件是原子的。 */
  async function atomicWriteJson(file, value) {
    await fs.mkdir(path.dirname(file), { recursive: true })
    const tmp = `${file}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`
    const text = `${JSON.stringify(value, null, 2)}\n`
    await fs.writeFile(tmp, text, 'utf8')
    try {
      await fs.rename(tmp, file)
    } catch (error) {
      // 某些 Windows 场景 rename 会因杀毒软件短暂占用失败：退化为直接覆盖一次。
      try {
        await fs.writeFile(file, text, 'utf8')
        await fs.unlink(tmp).catch(() => {})
      } catch {
        await fs.unlink(tmp).catch(() => {})
        throw error
      }
    }
  }

  async function load() {
    if (loaded) return state
    await fs.mkdir(dir, { recursive: true })
    let raw = null
    try {
      raw = await fs.readFile(stateFile, 'utf8')
    } catch (error) {
      if (!error || error.code !== 'ENOENT') log(`读取 state.json 失败：${messageOf(error)}`)
    }
    if (raw !== null) {
      try {
        const parsed = JSON.parse(raw)
        if (!parsed || typeof parsed !== 'object' || typeof parsed.tasks !== 'object' || parsed.tasks === null) {
          throw new Error('state.json 结构不符合预期')
        }
        state = { ...emptyState(backend), ...parsed, backend, tasks: { ...parsed.tasks } }
        if (state.version !== STATE_VERSION) {
          log(`state.json 版本 ${state.version} ≠ ${STATE_VERSION}：保留原文件，按当前版本继续（不改写旧字段）`)
        }
      } catch (error) {
        const backup = `${stateFile}.corrupt-${Date.now()}`
        try {
          await fs.rename(stateFile, backup)
          log(`state.json 损坏（${messageOf(error)}），已备份到 ${backup}，按空状态重建`)
        } catch (renameError) {
          log(`state.json 损坏且备份失败（${messageOf(renameError)}），按空状态继续`)
        }
        state = emptyState(backend)
      }
    }
    loaded = true
    // 崩溃恢复：dispatchInFlight=true 意味着「进程在派发中途死了」——会话可能已经建出来，
    // 也可能没有。没有可靠证据，绝不自动重派；标成 uncertain，交给人工核对。
    let crashRecovered = false
    for (const record of Object.values(state.tasks || {})) {
      if (!record || typeof record !== 'object') continue
      if (record.dispatchInFlight === true) {
        record.dispatchInFlight = false
        record.dispatchUncertain = true
        record.dispatchLastError = '上次派发中途进程退出：是否已创建会话不确定'
        if (!Array.isArray(record.history)) record.history = []
        record.history.push({ at: nowIso(), kind: 'dispatch-crash', status: record.status, detail: record.dispatchLastError })
        if (record.history.length > MAX_HISTORY) record.history = record.history.slice(-MAX_HISTORY)
        crashRecovered = true
      }
    }
    if (crashRecovered) await save()
    // 冷启动时把 journal 尾部读进内存，供广播/状态查询使用。
    try {
      const text = await fs.readFile(journalFile, 'utf8')
      const lines = text.split(/\r?\n/).filter(Boolean)
      recentJournal = lines.slice(-MAX_JOURNAL_MEMORY).map((line) => {
        try {
          return JSON.parse(line)
        } catch {
          return { at: nowIso(), kind: 'unparsed', detail: line }
        }
      })
    } catch {
      recentJournal = []
    }
    return state
  }

  function ensureLoaded() {
    if (!loaded) throw new BridgeError('INTERNAL', 'store 还没 load()，这是插件装配错误')
  }

  /** 排队保存；返回的 promise 在真正落盘后 resolve。 */
  function save() {
    ensureLoaded()
    state.updatedAt = nowIso()
    const snapshot = JSON.parse(JSON.stringify(state))
    const task = writeChain.then(() => atomicWriteJson(stateFile, snapshot))
    writeChain = task.catch(() => {})
    return task
  }

  /** 追加一条审计日志；写盘失败只记 log，不让业务失败。 */
  async function journal(entry) {
    const record = { at: nowIso(), ...entry }
    recentJournal.push(record)
    if (recentJournal.length > MAX_JOURNAL_MEMORY) recentJournal = recentJournal.slice(-MAX_JOURNAL_MEMORY)
    const line = `${JSON.stringify(record)}\n`
    const task = journalChain.then(async () => {
      await fs.mkdir(dir, { recursive: true })
      await fs.appendFile(journalFile, line, 'utf8')
    })
    journalChain = task.catch(() => {})
    try {
      await task
    } catch (error) {
      log(`journal 写入失败：${messageOf(error)}`)
    }
    return record
  }

  // ---- 任务记录 -----------------------------------------------------------

  /** @param {string} id */
  function getTask(id) {
    ensureLoaded()
    return state.tasks[String(id)] || null
  }

  function listTasks() {
    ensureLoaded()
    return Object.values(state.tasks)
  }

  /**
   * 把远程任务写进本地镜像。revision 变化时记一条 history。
   * @param {{ id: string, taskId?: string, title?: string, status?: string, revision?: string }} remote
   * @param {{ source?: string }} [options]
   */
  function upsertTask(remote, options = {}) {
    ensureLoaded()
    if (!remote || !remote.id) return null
    const id = String(remote.id)
    const previous = state.tasks[id]
    const record = previous || {
      id,
      taskId: '',
      title: '',
      status: '',
      remoteRevision: '',
      messageCount: 0,
      lastSeenMessageCount: 0,
      claimedAt: '',
      claimedBy: '',
      attempts: 0,
      consecutiveErrors: 0,
      lastError: '',
      sessionId: '',
      lastReportAt: '',
      // 派发状态机（缺陷修复）：区分「没派发过」「派发失败」「派发中崩溃」「结果不确定」。
      //   dispatchAttempts     真正调用过 dispatcher 的次数（限流跳过不算）
      //   dispatchAttemptedAt  最近一次真正尝试派发的时间
      //   dispatchInFlight     写前标记：true 表示「正在派发」，崩溃后由 load() 判定为不确定
      //   dispatchUncertain    结果不确定（可能已建会话）→ 永不自动重派
      //   dispatchLastError    最近一次派发错误（排障用）
      dispatchAttempts: 0,
      dispatchAttemptedAt: '',
      dispatchInFlight: false,
      dispatchUncertain: false,
      dispatchLastError: '',
      // 已处理过的审核消息 key（防重放；最多保留 200 条）
      seenReviewIds: [],
      lastTrustedReviewAt: '',
      artifacts: [],
      history: [],
      createdAt: nowIso(),
    }
    const revisionChanged = Boolean(remote.revision) && remote.revision !== record.remoteRevision
    record.taskId = remote.taskId || record.taskId || ''
    record.title = remote.title || record.title || ''
    if (remote.status) record.status = remote.status
    if (remote.revision) record.remoteRevision = remote.revision
    // messageCount 是「远程现在有几条消息」；lastSeenMessageCount 是「我处理到第几条」。
    // 两者必须分开：同步时顺手把 messageCount 记下来，不能算作「已处理」，
    // 否则刚写进来的审核意见会被当成旧的跳过（T6 会失败）。
    if (typeof remote.messageCount === 'number') record.messageCount = remote.messageCount
    record.updatedAt = nowIso()
    if (revisionChanged && previous) {
      record.history.push({ at: nowIso(), kind: options.source || 'sync', remoteStatus: record.status, revision: record.remoteRevision })
      if (record.history.length > MAX_HISTORY) record.history = record.history.slice(-MAX_HISTORY)
    }
    state.tasks[id] = record
    return record
  }

  /** 改本地镜像里的一个字段（不改远程）。 */
  function patchTask(id, patch, options = {}) {
    ensureLoaded()
    const record = state.tasks[String(id)]
    if (!record) return null
    const allowed = ['taskId', 'title', 'status', 'remoteRevision', 'messageCount', 'lastSeenMessageCount', 'claimedAt', 'claimedBy',
      'attempts', 'consecutiveErrors', 'lastError', 'sessionId', 'lastReportAt', 'artifacts',
      'dispatchAttempts', 'dispatchAttemptedAt', 'dispatchInFlight', 'dispatchUncertain', 'dispatchLastError',
      'seenReviewIds', 'lastTrustedReviewAt']
    for (const key of Object.keys(patch || {})) {
      if (!allowed.includes(key)) continue
      record[key] = patch[key]
    }
    record.updatedAt = nowIso()
    if (options.history) {
      record.history.push({ at: nowIso(), kind: options.history.kind || 'patch', detail: options.history.detail || '', status: record.status })
      if (record.history.length > MAX_HISTORY) record.history = record.history.slice(-MAX_HISTORY)
    }
    void save().catch((error) => log(`保存 state.json 失败：${messageOf(error)}`))
    return record
  }

  /**
   * 领取判定：只有远程是 Ready / Draft 之外可领、本地没领过、没执行过才算。
   * 返回 { claimed, reason }；调用方拿 claimed=true 后才去改远程状态。
   */
  function canClaim(remote) {
    ensureLoaded()
    const id = String(remote && remote.id)
    if (!id) return { claimed: false, reason: '远程任务缺少 id' }
    const record = state.tasks[id]
    if (record) {
      if (record.sessionId) return { claimed: false, reason: `已经派发过会话 ${record.sessionId}` }
      if (record.claimedAt) return { claimed: false, reason: `已于 ${record.claimedAt} 领取过` }
    }
    return { claimed: true, reason: '' }
  }

  /** 记一次领取（幂等：重复调用只更新时间戳，不会重复派发）。 */
  function markClaimed(remote, claimedBy = 'DSH') {
    ensureLoaded()
    const id = String(remote.id)
    let record = state.tasks[id]
    if (!record) record = upsertTask(remote, { source: 'claim' })
    if (record.claimedAt) return record
    record.claimedAt = nowIso()
    record.claimedBy = claimedBy
    record.attempts = (record.attempts || 0) + 1
    record.status = 'Accepted'
    record.history.push({ at: nowIso(), kind: 'claim', status: 'Accepted' })
    if (record.history.length > MAX_HISTORY) record.history = record.history.slice(-MAX_HISTORY)
    void save().catch((error) => log(`保存 state.json 失败：${messageOf(error)}`))
    return record
  }

  /** 记一次失败（供退避与排障）。 */
  function markError(id, error) {
    ensureLoaded()
    const record = state.tasks[String(id)]
    if (!record) return null
    record.consecutiveErrors = Math.min(MAX_CONSECUTIVE_ERRORS, (record.consecutiveErrors || 0) + 1)
    record.lastError = errorLine(error)
    record.updatedAt = nowIso()
    void save().catch(() => {})
    return record
  }

  function clearError(id) {
    ensureLoaded()
    const record = state.tasks[String(id)]
    if (!record) return null
    if (record.consecutiveErrors === 0 && !record.lastError) return record
    record.consecutiveErrors = 0
    record.lastError = ''
    void save().catch(() => {})
    return record
  }

  // ---- 派发状态（缺陷修复：限流/失败/崩溃后的恢复） -----------------------

  /**
   * 写前标记：真正调用 dispatcher 之前先落盘。
   * 这样进程在派发中途崩溃时，重启后能识别出「结果不确定」，
   * 而不是把「可能已经建了会话的任务」当成没派发过、再开一个会话（重复执行）。
   */
  function beginDispatch(id) {
    ensureLoaded()
    const record = state.tasks[String(id)]
    if (!record) return null
    record.dispatchInFlight = true
    record.dispatchAttemptedAt = nowIso()
    record.dispatchAttempts = (record.dispatchAttempts || 0) + 1
    record.dispatchUncertain = false
    record.dispatchLastError = ''
    record.updatedAt = nowIso()
    void save().catch((error) => log(`保存派发标记失败：${messageOf(error)}`))
    return record
  }

  /** 派发成功：记录会话 id，清掉写前标记。 */
  function finishDispatch(id, sessionId) {
    ensureLoaded()
    const record = state.tasks[String(id)]
    if (!record) return null
    record.dispatchInFlight = false
    if (sessionId) record.sessionId = String(sessionId)
    record.dispatchUncertain = false
    record.dispatchLastError = ''
    record.updatedAt = nowIso()
    void save().catch((error) => log(`保存派发结果失败：${messageOf(error)}`))
    return record
  }

  /** 派发失败：区分「确定没建会话」与「结果不确定」。 */
  function failDispatch(id, { error, sessionId, uncertain } = {}) {
    ensureLoaded()
    const record = state.tasks[String(id)]
    if (!record) return null
    record.dispatchInFlight = false
    if (sessionId) record.sessionId = String(sessionId)
    record.dispatchUncertain = uncertain === true
    record.dispatchLastError = errorLine(error)
    record.updatedAt = nowIso()
    void save().catch(() => {})
    return record
  }

  /** 记一条已处理的审核消息（防重放）。 */
  function noteReviewSeen(id, key) {
    ensureLoaded()
    const record = state.tasks[String(id)]
    if (!record || !key) return null
    if (!Array.isArray(record.seenReviewIds)) record.seenReviewIds = []
    if (!record.seenReviewIds.includes(String(key))) record.seenReviewIds.push(String(key))
    if (record.seenReviewIds.length > 200) record.seenReviewIds = record.seenReviewIds.slice(-200)
    record.lastTrustedReviewAt = nowIso()
    void save().catch(() => {})
    return record
  }

  /** 这条审核消息是否处理过。 */
  function hasSeenReview(id, key) {
    ensureLoaded()
    const record = state.tasks[String(id)]
    if (!record || !Array.isArray(record.seenReviewIds)) return false
    return record.seenReviewIds.includes(String(key))
  }

  // ---- 游标 / 退避 / 编号 -------------------------------------------------

  function setLastSync(at) {
    ensureLoaded()
    state.lastSyncAt = at || nowIso()
    void save().catch(() => {})
  }

  function setBackoff(attempt, nextAt, lastFailureAt) {
    ensureLoaded()
    state.backoff = { attempt, nextAt: nextAt || '', lastFailureAt: lastFailureAt || '' }
    void save().catch(() => {})
  }

  function getBackoff() {
    ensureLoaded()
    return { ...state.backoff }
  }

  /** 下一个人工任务编号：AB-YYYYMMDD-NNNN，按天重置。 */
  function nextTaskId() {
    ensureLoaded()
    const day = dayKey()
    const counters = state.counters.taskSeq || {}
    const next = (Number(counters[day]) || 0) + 1
    counters[day] = next
    state.counters.taskSeq = counters
    // 只留最近 7 天，避免无限增长
    const keys = Object.keys(counters).sort()
    while (keys.length > 7) {
      const drop = keys.shift()
      delete counters[drop]
    }
    void save().catch(() => {})
    return `AB-${day}-${String(next).padStart(4, '0')}`
  }

  /**
   * 自动派发限流：同一个小时内最多 limit 次。
   * @returns {{ allowed: boolean, used: number, limit: number }}
   */
  function takeDispatchSlot(limit) {
    ensureLoaded()
    const key = hourKey()
    const dispatch = state.counters.dispatch || { hourKey: key, count: 0 }
    if (dispatch.hourKey !== key) {
      dispatch.hourKey = key
      dispatch.count = 0
    }
    const allowed = dispatch.count < limit
    if (allowed) dispatch.count += 1
    state.counters.dispatch = dispatch
    void save().catch(() => {})
    return { allowed, used: dispatch.count, limit }
  }

  // ---- 只读快照 -----------------------------------------------------------

  /** 给 bridge_status 用的紧凑快照。 */
  function snapshot() {
    ensureLoaded()
    const tasks = listTasks()
    const byStatus = {}
    for (const task of tasks) {
      byStatus[task.status] = (byStatus[task.status] || 0) + 1
    }
    return {
      backend: state.backend,
      createdAt: state.createdAt,
      updatedAt: state.updatedAt,
      lastSyncAt: state.lastSyncAt,
      lastError: state.lastError,
      backoff: { ...state.backoff },
      taskCount: tasks.length,
      byStatus,
      active: tasks.filter((task) => ['Accepted', 'In Progress', 'Blocked', 'Changes Requested'].includes(task.status)).map((task) => ({
        id: task.id,
        taskId: task.taskId,
        title: task.title,
        status: task.status,
        sessionId: task.sessionId,
        dispatchUncertain: task.dispatchUncertain === true,
        dispatchAttempts: Number(task.dispatchAttempts) || 0,
        lastError: task.lastError,
      })),
      dispatch: { ...(state.counters.dispatch || {}) },
      journal: recentJournal.slice(-30),
    }
  }

  function recent() {
    return recentJournal.slice(-60)
  }

  return {
    dir,
    stateFile,
    journalFile,
    load,
    save,
    journal,
    getTask,
    listTasks,
    upsertTask,
    patchTask,
    canClaim,
    markClaimed,
    markError,
    clearError,
    beginDispatch,
    finishDispatch,
    failDispatch,
    noteReviewSeen,
    hasSeenReview,
    setLastSync,
    setBackoff,
    getBackoff,
    nextTaskId,
    takeDispatchSlot,
    snapshot,
    recent,
    get state() {
      ensureLoaded()
      return state
    },
  }
}

export default createStore
