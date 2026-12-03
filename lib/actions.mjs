/**
 * 业务动作层：工具、轮询器、CLI 共用同一套实现。
 *
 * 这样「用户看到的」「模型看到的」「后台自动做的」永远是同一份逻辑，
 * 不会出现「工具能做、轮询做不了」的分叉。
 *
 * 每个动作的固定套路：
 *   1. 解析任务（支持 Task ID / 远程 id / 标题片段）；
 *   2. 拉一次远程最新状态（不能拿本地缓存当过时判断）；
 *   3. 过状态机（非法迁移直接拒绝，不「尽力而为」）；
 *   4. 先写远程，再写本地镜像，最后记 journal；
 *   5. 给模型返回一段能直接读的短文本 + 结构化字段。
 */

import { BridgeError } from './errors.mjs'
import {
  ACTIVE_STATUSES,
  DSH_WRITABLE_STATUSES,
  assertTransition,
  isTerminal,
  guidance,
} from './state-machine.mjs'
import { assertRoleTask, assertRoleStatus } from './agent-roles.mjs'
import {
  buildReviewPolicy,
  describeRejections,
  evaluateReviewMessages,
} from './review-trust.mjs'
import { normalizeTask, taskLine, taskDetail } from './task-model.mjs'
import {
  normalizeMessage,
  normalizeArtifacts,
  prepareForPublish,
  MAX_SUMMARY_CHARS,
  UNTRUSTED_NOTICE,
} from './security.mjs'

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

function nowIso() {
  return new Date().toISOString()
}

/** Notion 页面 id 的两种写法：标准 UUID 或 32 位裸 hex。 */
const PAGE_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const COMPACT_ID_PATTERN = /^[0-9a-f]{32}$/i
/** 直接 getTask 失败后可以「改走列表匹配」的错误码；其余必须抛出。 */
const ID_LOOKUP_FALLBACK_CODES = new Set(['NOT_FOUND', 'INVALID_ARGUMENT', 'CONTRACT_INVALID'])

/**
 * @param {object} options
 * @param {object} options.transportStack
 * @param {object} options.store
 * @param {object} [options.config]
 * @param {(message: string) => void} [options.log]
 * @param {object} [options.dispatcher]
 */
export function createActions({ transportStack, store, config = {}, log = () => {}, dispatcher = null } = {}) {
  const dispatchCfg = config.dispatch && typeof config.dispatch === 'object' ? config.dispatch : {}
  const maxPerHour = Number.isFinite(dispatchCfg.maxPerHour) ? Math.max(0, Math.trunc(dispatchCfg.maxPerHour)) : 3
  const maxRecoveryAttempts = Number.isFinite(dispatchCfg.maxRecoveryAttempts)
    ? Math.max(1, Math.trunc(dispatchCfg.maxRecoveryAttempts))
    : 3
  const autoClaim = (config.poll && config.poll.autoClaim) !== false
  const autoDispatch = dispatchCfg.enabled === true
  const reviewTrustCfg = config.reviewTrust && typeof config.reviewTrust === 'object' ? config.reviewTrust : {}

  let poller = null
  const bindPoller = (instance) => {
    poller = instance
  }

  /** 同步轮次互斥：轮询与手动同步并发时，只跑一轮，另一轮明确回 BUSY。 */
  let syncInFlight = null

  async function transport() {
    return transportStack.transport()
  }

  async function journal(entry) {
    try {
      await store.journal(entry)
    } catch {
      /* journal 失败不影响业务 */
    }
  }

  /** 查远程列表并把非法行隔离掉（一行坏数据不该拖垮整轮同步）。 */
  async function queryRemote(options = {}) {
    const client = await transport()
    const rows = await client.queryTasks(options)
    const tasks = []
    const invalid = []
    for (const row of rows) {
      try {
        tasks.push(normalizeTask(row))
      } catch (error) {
        invalid.push({ id: row && row.id, error: messageOf(error) })
      }
    }
    return { tasks, invalid }
  }

  /**
   * 解析任务引用：完整 id / Task ID / id 前缀 / 标题片段。
   * 多义时抛 INVALID_ARGUMENT 并列出候选，避免「猜错任务」。
   */
  async function resolveTask(query) {
    const text = String(query === undefined || query === null ? '' : query).trim()
    if (!text) throw new BridgeError('INVALID_ARGUMENT', '缺少任务：给 id、Task ID（如 AB-20261130-0001）或标题片段')
    const client = await transport()
    // 1) 只有当它长得像 Notion 页面 id 时才直接 getTask。
    //    否则（例如传的是 Task ID「AB-20261201-01」）直接打 /pages/<taskId> 会被 Notion
    //    以 400 uuid 校验拒绝——真实日志里踩过一次，白丢一轮工具调用。
    if (PAGE_ID_PATTERN.test(text) || COMPACT_ID_PATTERN.test(text)) {
      try {
        return normalizeTask(await client.getTask(text))
      } catch (error) {
        const code = error instanceof BridgeError ? error.code : ''
        // 找不到 / 这个 id 没法用 / 远端数据不合约 → 当作「不是页面 id」，继续走列表匹配。
        // 认证、网络、限流这类问题必须抛出去，不能静默降级成「找不到任务」。
        if (!ID_LOOKUP_FALLBACK_CODES.has(code)) throw error
      }
    }
    // 2) 列表里匹配
    const { tasks } = await queryRemote({ limit: 100 })
    const lowered = text.toLowerCase()
    const byTaskId = tasks.filter((task) => (task.taskId || '').toLowerCase() === lowered)
    if (byTaskId.length === 1) return byTaskId[0]
    const byIdPrefix = tasks.filter((task) => task.id.toLowerCase().startsWith(lowered))
    const candidates = byTaskId.length > 1 ? byTaskId : byIdPrefix.length ? byIdPrefix : tasks.filter((task) => (task.title || '').toLowerCase().includes(lowered))
    if (candidates.length === 1) return candidates[0]
    if (candidates.length === 0) throw new BridgeError('NOT_FOUND', `找不到任务「${text}」。先用 bridge_inbox 看有哪些。`)
    const names = candidates.slice(0, 8).map((task) => `${task.taskId || task.id}「${task.title}」`).join('；')
    throw new BridgeError('INVALID_ARGUMENT', `「${text}」匹配到多个任务，请写更具体：${names}`)
  }

  /** 断言这次迁移既合法、又在 DSH 的写权限内。 */
  function assertDshTransition(task, to) {
    if (!DSH_WRITABLE_STATUSES.includes(to)) {
      throw new BridgeError('FORBIDDEN', `DSH 不能把状态改成 ${to}（只允许 ${DSH_WRITABLE_STATUSES.join(' / ')}）；${to} 由 GPT 侧写`)
    }
    assertTransition(task.status, to, `任务 ${task.taskId || task.id}`)
  }

  /** 写远程状态并同步本地镜像 + journal。 */
  async function writeStatus(task, to, note = '') {
    assertDshTransition(task, to)
    const client = await transport()
    const updated = normalizeTask(await client.updateTask(task.id, { status: to }))
    store.upsertTask({ id: updated.id, taskId: updated.taskId, title: updated.title, status: updated.status, revision: updated.revision }, { source: 'transition' })
    store.patchTask(updated.id, { status: updated.status, remoteRevision: updated.revision }, { history: { kind: 'transition', detail: `${task.status} → ${to}${note ? `（${note}）` : ''}` } })
    await journal({ kind: 'transition', taskId: updated.id, taskCode: updated.taskId, from: task.status, to, note })
    return updated
  }

  async function sendMessage(task, input) {
    const message = normalizeMessage(input)
    const client = await transport()
    await client.appendMessage(task.id, message)
    const record = store.getTask(task.id)
    if (record) store.patchTask(task.id, { lastReportAt: nowIso() })
    await journal({ kind: 'message', taskId: task.id, taskCode: task.taskId, type: message.type, to: message.to, redactions: message.redactions })
    return message
  }

  /** DSH 只能处理 Assigned To=DSH 的任务（缺陷修复：原 accept/applyFeedback 等没有校验）。 */
  function assertOwned(task, action) {
    return assertRoleTask('DSH', task, action)
  }

  /** 审核校验上下文：平台身份 + 自己的 bot 作者 id + 允许列表。 */
  async function reviewContext(client) {
    const identity = client && client.identity === 'simulated' ? 'simulated' : 'platform'
    let selfAuthorId = ''
    try {
      if (client && typeof client.selfAuthorId === 'function') {
        selfAuthorId = String((await client.selfAuthorId()) || '').trim()
      }
    } catch {
      selfAuthorId = ''
    }
    return { policy: buildReviewPolicy(reviewTrustCfg, { identity }), selfAuthorId, identity }
  }

  /** 在「最后一条 REVIEW_REQUEST 之后」评估审核结论（作者/通道/重放全过才算）。 */
  function evaluateTaskReviews({ messages, task, context, sinceIndex }) {
    const record = store.getTask(task.id)
    const seenIds = record && Array.isArray(record.seenReviewIds) ? record.seenReviewIds : []
    return evaluateReviewMessages({
      messages,
      task,
      policy: context.policy,
      selfAuthorId: context.selfAuthorId,
      sinceIndex,
      seenIds,
    })
  }

  /** 最后一条 REVIEW_REQUEST 的下标（之后的消息才算新一轮审核）。 */
  function lastReviewRequestIndex(messages) {
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      if (String(messages[index].type).toUpperCase() === 'REVIEW_REQUEST') return index
    }
    return -1
  }

  /**
   * 统一派发尝试：限流 → 写前标记 → dispatcher → 记录结果。
   * 返回 { dispatched, uncertain, sessionId, note }，不抛异常（除 dispatcher 自身抛）。
   */
  async function attemptDispatch(task) {
    const record = store.getTask(task.id) || {}
    if (record.dispatchUncertain === true) {
      return {
        dispatched: false,
        uncertain: true,
        sessionId: record.sessionId || '',
        note: `派发结果不确定（会话 ${record.sessionId || '未知'}）：不会自动重派，需人工核对会话是否已收到任务。`,
      }
    }
    const attempts = Number(record.dispatchAttempts) || 0
    if (attempts >= maxRecoveryAttempts) {
      return {
        dispatched: false,
        note: `自动派发已停止：已尝试 ${attempts} 次仍未成功（上限 ${maxRecoveryAttempts}）。用 bridge-cli status / tail-journal 排障后再手工处理。`,
      }
    }
    const eligibility = dispatchEligible(task)
    if (!eligibility.ok) return { dispatched: false, skipped: true, note: `未自动派发：${eligibility.reason}。` }
    const slot = store.takeDispatchSlot(maxPerHour)
    if (!slot.allowed) {
      return {
        dispatched: false,
        rateLimited: true,
        note: `自动派发已跳过：本小时名额已用 ${slot.used}/${slot.limit}（限流）。任务保持 Accepted；下一轮同步会在跨小时/名额恢复后自动补派。`,
      }
    }
    store.beginDispatch(task.id)
    let result
    try {
      result = await dispatcher.dispatchTask({ task })
    } catch (error) {
      // dispatcher 意外抛错：可能发生在建会话之后，按「不确定」处理，绝不自动重派。
      store.failDispatch(task.id, { error: messageOf(error), uncertain: true })
      await journal({ kind: 'dispatch-uncertain', taskId: task.id, taskCode: task.taskId, detail: messageOf(error) })
      return {
        dispatched: false,
        uncertain: true,
        note: `派发过程中出现未预期错误（${messageOf(error)}）：结果不确定，不会自动重派，需人工核对。`,
      }
    }
    if (result.ok) {
      store.finishDispatch(task.id, result.sessionId)
      await journal({ kind: 'dispatch', taskId: task.id, taskCode: task.taskId, sessionId: result.sessionId })
      return {
        dispatched: true,
        sessionId: result.sessionId,
        warnings: result.warnings || [],
        note: `已自动派发到新会话 ${result.sessionId}${result.warnings && result.warnings.length ? `（${result.warnings.join('；')}）` : ''}。`,
      }
    }
    if (result.uncertain === true) {
      store.failDispatch(task.id, { error: result.error, sessionId: result.sessionId, uncertain: true })
      await journal({ kind: 'dispatch-uncertain', taskId: task.id, taskCode: task.taskId, sessionId: result.sessionId || '', detail: result.error })
      return {
        dispatched: false,
        uncertain: true,
        sessionId: result.sessionId || '',
        note: `派发结果不确定（${result.code}：${result.error}）${result.sessionId ? `；已记录会话 ${result.sessionId}` : ''}。不会自动重派，需人工核对会话，避免同一任务被执行两次。`,
      }
    }
    store.failDispatch(task.id, { error: result.error, sessionId: '', uncertain: false })
    await journal({ kind: 'dispatch-failed', taskId: task.id, taskCode: task.taskId, detail: result.error })
    return {
      dispatched: false,
      note: `自动派发未成功（${result.code}: ${result.error}）；任务保持 Accepted，下一轮同步会在名额内重试（第 ${Number(record.dispatchAttempts || 0) + 1}/${maxRecoveryAttempts} 次）。`,
    }
  }

  /** 是否允许自动派发（安全闸门）。 */
  function dispatchEligible(task) {
    if (!autoDispatch) return { ok: false, reason: 'dispatch.enabled=false' }
    if (task.requiresApproval) return { ok: false, reason: '任务需要用户授权' }
    if (task.riskLevel === 'High') return { ok: false, reason: '高风险任务不自动派发' }
    if (task.assignedTo !== 'DSH') return { ok: false, reason: `任务指派给 ${task.assignedTo}` }
    if (!dispatcher || typeof dispatcher.available !== 'function' || !dispatcher.available()) {
      return { ok: false, reason: '当前 profile 没有可用的会话服务' }
    }
    return { ok: true, reason: '' }
  }

  // ---- 只读 ---------------------------------------------------------------

  async function status() {
    const health = await transportStack.health()
    const snapshot = store.snapshot()
    const cfg = transportStack.describe()
    const dispatchState = dispatcher && typeof dispatcher.enabled === 'boolean' ? dispatcher.enabled : autoDispatch
    const lines = [
      '## Agent Bridge 状态',
      `后端：${health.backend || cfg.wanted}${health.ok ? '（可用）' : '（不可用）'}`,
      `说明：${health.detail || ''}`,
      `配置：backend=${cfg.wanted}${cfg.databaseId ? ` · database=${cfg.databaseId}` : ' · 未填 Notion databaseId'}${cfg.fallbackReason ? ` · 降级原因：${cfg.fallbackReason}` : ''}`,
      `本地状态：${snapshot.taskCount} 个任务镜像 · 最近同步 ${snapshot.lastSyncAt || '从未'}`,
      `自动领取：${autoClaim ? '开' : '关'} · 自动派发：${dispatchState ? `开（每轮最多 ${maxPerHour} 个/小时）` : '关'}`,
    ]
    if (snapshot.backoff && snapshot.backoff.attempt > 0) {
      lines.push(`退避中：连续失败 ${snapshot.backoff.attempt} 次，下次重试 ${snapshot.backoff.nextAt || '未知'}`)
    }
    if (poller) {
      const state = poller.state
      lines.push(`轮询：${state.running ? '运行中' : '已停止'} · 每 ${state.intervalSeconds}s · 成功 ${state.runs} / 失败 ${state.failures}${state.lastRunAt ? ` · 上次 ${state.lastRunAt}` : ''}`)
      if (state.lastError) lines.push(`轮询错误：${state.lastError}`)
    }
    if (snapshot.active.length) {
      lines.push('', '进行中的任务：')
      for (const task of snapshot.active) {
        const dispatchBits = [
          task.sessionId ? `会话 ${task.sessionId}` : '',
          task.dispatchUncertain ? '派发结果不确定（需人工核对）' : '',
          !task.sessionId && task.dispatchAttempts ? `派发尝试 ${task.dispatchAttempts} 次` : '',
        ].filter(Boolean).join(' · ')
        lines.push(`- ${task.status} · ${task.taskCode || task.taskId || task.id.slice(0, 8)}「${task.title}」${dispatchBits ? ` · ${dispatchBits}` : ''}${task.lastError ? ` · 错误 ${task.lastError}` : ''}`)
      }
    }
    const journalTail = store.recent().slice(-8)
    if (journalTail.length) {
      lines.push('', '最近事件：')
      for (const entry of journalTail) lines.push(`- ${entry.at} ${entry.kind}${entry.taskCode ? ` ${entry.taskCode}` : ''}${entry.detail ? ` ${entry.detail}` : ''}${entry.to ? `→${entry.to}` : ''}`)
    }
    return { ok: true, text: lines.join('\n'), health, snapshot, config: cfg, poller: poller ? poller.state : null }
  }

  async function inbox(options = {}) {
    const includeActive = options.includeActive === true
    const limit = Math.min(20, Math.max(1, Number(options.limit) || 10))
    const statuses = includeActive
      ? ['Ready', 'Changes Requested', ...ACTIVE_STATUSES.filter((status) => status !== 'Changes Requested')]
      : ['Ready', 'Changes Requested']
    const { tasks, invalid } = await queryRemote({ assignedTo: 'DSH', statuses, limit: 100 })
    for (const task of tasks) store.upsertTask(task, { source: 'inbox' })
    const ready = tasks.filter((task) => task.status === 'Ready')
    const feedback = tasks.filter((task) => task.status === 'Changes Requested')
    const active = tasks.filter((task) => includeActive && ACTIVE_STATUSES.includes(task.status) && task.status !== 'Changes Requested')
    if (!ready.length && !feedback.length && !active.length) {
      return {
        ok: true,
        text: invalid.length
          ? `收件箱空（另有 ${invalid.length} 条远程数据不符合契约，已跳过）。`
          : '收件箱空：没有 Assigned To=DSH 的 Ready / Changes Requested 任务。',
        ready: [],
        feedback: [],
      }
    }
    const lines = [`收件箱：待领取 ${ready.length} · 待返工 ${feedback.length}${includeActive ? ` · 进行中 ${active.length}` : ''}`]
    if (ready.length) {
      lines.push('', '## 待领取')
      for (const task of ready.slice(0, limit)) {
        lines.push(taskLine(task))
        if (task.requiresApproval) lines.push('  ⚠ 需要用户授权：先用 bridge_accept userApproved=true，且之前必须已经问过用户')
        if (task.sections.brief) lines.push(`  Brief：${task.sections.brief.slice(0, 200).replace(/\n/g, ' ')}`)
      }
      lines.push('', `下一步：bridge_accept id=<id>${ready.some((task) => task.requiresApproval) ? '（需授权）' : ''}`)
    }
    if (feedback.length) {
      lines.push('', '## 待返工（GPT 要求修改）')
      for (const task of feedback.slice(0, limit)) {
        lines.push(taskLine(task))
        // 注意：notion 的 queryTasks 不加载评论数，所以 messageCount 可能拿不到；
        // 只要状态是 Changes Requested 且还没处理过意见，就直接提示去拉，别等计数。
        const record = store.getTask(task.id)
        const unseen = !record || record.lastSeenMessageCount === 0 || record.messageCount > record.lastSeenMessageCount
        if (unseen) lines.push('  ● GPT 要求修改：bridge_apply_feedback 拉取意见')
      }
      lines.push('', '下一步：bridge_apply_feedback id=<id>')
    }
    if (active.length) {
      lines.push('', '## 进行中')
      for (const task of active.slice(0, limit)) lines.push(taskLine(task))
    }
    if (invalid.length) lines.push('', `另有 ${invalid.length} 条远程数据不符合契约，已跳过。`)
    return { ok: true, text: lines.join('\n'), ready, feedback }
  }

  // ---- 状态迁移 -----------------------------------------------------------

  async function accept(options = {}) {
    const query = options.id || options.taskId || options.query
    const task = await resolveTask(query)
    assertOwned(task, '领取任务')
    if (task.status === 'Accepted' || task.status === 'In Progress') {
      return { ok: true, text: `任务 ${task.taskId || task.id} 已经是 ${task.status}，无需重复领取。${guidance(task.status)}`, task }
    }
    if (task.status !== 'Ready') {
      throw new BridgeError('CONFLICT', `只有 Ready 的任务能领取，当前是 ${task.status}。${guidance(task.status)}`)
    }
    if (task.requiresApproval && options.userApproved !== true) {
      return {
        ok: false,
        code: 'APPROVAL_REQUIRED',
        text: `任务 ${task.taskId || task.id} 标记了 Requires Approval=true。先向用户说明任务内容和风险、拿到明确同意，再用 bridge_accept userApproved=true 领取。`,
        task,
      }
    }
    const claim = store.canClaim(task)
    if (!claim.claimed) {
      return { ok: true, text: `不重复领取：${claim.reason}。`, task }
    }
    const updated = await writeStatus(task, 'Accepted', '领取')
    store.markClaimed(updated)
    await journal({ kind: 'claim', taskId: task.id, taskCode: task.taskId })
    const ack = await sendMessage(updated, {
      type: 'ACK',
      from: 'DSH',
      to: 'GPT',
      content: options.note
        ? String(options.note)
        : `DSH 已领取任务 ${updated.taskId || updated.id}，开始执行。`,
    })

    // 缺陷修复：限流/失败不再让任务永久悬挂在 Accepted。
    // 任务保持 Accepted 并留下 dispatchAttempts；syncPass 会按「跨小时恢复 + 有限次数」补派。
    const attempt = await attemptDispatch(updated)
    let dispatchLine = attempt.note || ''
    if (attempt.dispatched) {
      await writeStatus(updated, 'In Progress', '自动派发')
    }

    return {
      ok: true,
      task: updated,
      message: ack,
      text: [
        `已领取 ${updated.taskId || updated.id}「${updated.title}」，状态 Ready → Accepted。`,
        dispatchLine,
        '',
        '## 任务内容',
        taskDetail(updated),
      ].filter(Boolean).join('\n'),
    }
  }

  async function report(options = {}) {
    const task = await resolveTask(options.id || options.taskId || options.query)
    assertOwned(task, '汇报进度')
    if (!['Accepted', 'In Progress', 'Blocked', 'Changes Requested'].includes(task.status)) {
      throw new BridgeError('CONFLICT', `任务 ${task.taskId || task.id} 当前是 ${task.status}，还不能汇报进度。${guidance(task.status)}`)
    }
    const type = String(options.type || 'PROGRESS').toUpperCase()
    const allowedReportTypes = new Set(['PROGRESS', 'BLOCKED', 'ERROR', 'DECISION_REQUEST'])
    if (!allowedReportTypes.has(type)) {
      throw new BridgeError('INVALID_ARGUMENT', `bridge_report 的 type 只能是 ${[...allowedReportTypes].join(' / ')}；要交审核用 bridge_submit_review`)
    }
    let transition = options.transition ? String(options.transition).trim() : ''
    if (!transition) {
      if (type === 'BLOCKED') transition = 'Blocked'
      else if (task.status === 'Accepted') transition = 'In Progress'
      else if (task.status === 'Blocked') transition = 'In Progress'
    }
    if (transition) {
      // 允许模型写别的写法（InProgress / in progress）
      const normalized = transition.toLowerCase().replace(/[\s_-]+/g, '')
      const target = ['In Progress', 'Blocked'].find((status) => status.toLowerCase().replace(/[\s_-]+/g, '') === normalized)
      if (!target) throw new BridgeError('INVALID_ARGUMENT', `bridge_report 只能把状态改成 In Progress / Blocked（要交审核用 bridge_submit_review）。收到 ${transition}`)
      transition = target
    }

    let content = String(options.message || options.content || '').trim()
    if (!content) {
      content = type === 'PROGRESS'
        ? `进度更新：${options.detail ? String(options.detail) : '（未写说明）'}`
        : `${type}：${options.detail ? String(options.detail) : '（未写说明）'}`
    }
    const artifacts = Array.isArray(options.artifacts) ? normalizeArtifacts(options.artifacts) : null
    if (artifacts && artifacts.lines.length) content = `${content}\n\n成果：\n${artifacts.lines.join('\n')}`

    const message = await sendMessage(task, { type, from: 'DSH', to: 'GPT', content })
    let updated = task
    if (transition) {
      // 非法迁移在这里直接抛 CONFLICT，不做「尽力而为」。
      assertTransition(task.status, transition, `任务 ${task.taskId || task.id}`)
      updated = await writeStatus(task, transition, `汇报 ${type}`)
    }
    store.clearError(task.id)
    const warnings = artifacts && artifacts.warnings.length ? `\n注意：${artifacts.warnings.join('；')}` : ''
    return {
      ok: true,
      task: updated,
      message,
      text: `已向 GPT 汇报 ${type}（任务 ${updated.taskId || updated.id}）。当前状态：${updated.status}。${warnings}`,
    }
  }

  async function reply(options = {}) {
    const task = await resolveTask(options.id || options.taskId || options.query)
    assertOwned(task, '发消息')
    const type = String(options.type || 'DECISION_REQUEST').toUpperCase()
    const message = await sendMessage(task, {
      type,
      from: 'DSH',
      to: options.to || 'GPT',
      content: options.content || options.message || '',
    })
    return {
      ok: true,
      task,
      message,
      text: `已发送 ${message.type}（${message.from} → ${message.to}），任务 ${task.taskId || task.id} 状态不变（${task.status}）。`,
    }
  }

  async function submitReview(options = {}) {
    const task = await resolveTask(options.id || options.taskId || options.query)
    assertOwned(task, '提交审核')
    if (task.status === 'Review Requested') {
      return { ok: true, text: `任务 ${task.taskId || task.id} 已经在 Review Requested，等 GPT 审核即可。`, task }
    }
    if (!['In Progress', 'Blocked'].includes(task.status)) {
      throw new BridgeError('CONFLICT', `只有 In Progress（或 Blocked）能交审核，当前是 ${task.status}。${guidance(task.status)}`)
    }
    const artifacts = normalizeArtifacts(options.artifacts || [])
    const summary = prepareForPublish(options.summary || options.resultSummary || '', { maxChars: MAX_SUMMARY_CHARS })
    if (!summary.text.trim()) {
      throw new BridgeError('INVALID_ARGUMENT', '交审核需要 summary：一两句话说明做了什么、怎么验证的')
    }
    const patch = {
      status: 'Review Requested',
      resultSummary: summary.text,
      sections: {},
    }
    if (artifacts.lines.length) {
      patch.artifactLinks = artifacts.lines.join('\n').slice(0, 4000)
      patch.sections.deliverables = artifacts.lines.join('\n')
    }
    if (options.deliverables) patch.sections.deliverables = String(options.deliverables)
    if (options.executionLog) patch.sections.executionLog = String(options.executionLog)
    if (options.review) patch.sections.review = String(options.review)

    const client = await transport()
    const updated = normalizeTask(await client.updateTask(task.id, patch))
    store.upsertTask({ id: updated.id, taskId: updated.taskId, title: updated.title, status: updated.status, revision: updated.revision }, { source: 'review' })
    store.patchTask(updated.id, { status: updated.status, remoteRevision: updated.revision }, { history: { kind: 'submit-review' } })
    await journal({ kind: 'submit-review', taskId: updated.id, taskCode: updated.taskId, artifacts: artifacts.lines.length })

    const body = [
      `任务 ${updated.taskId || updated.id} 提交审核。`,
      '',
      `结果摘要：${summary.text}`,
      artifacts.lines.length ? `\n成果清单：\n${artifacts.lines.join('\n')}` : '',
      artifacts.warnings.length ? `\n${artifacts.warnings.join('；')}` : '',
      '',
      '验收标准：',
      updated.sections.acceptance || '（任务未填写验收标准）',
    ].filter(Boolean).join('\n')
    const message = await sendMessage(updated, { type: 'REVIEW_REQUEST', from: 'DSH', to: 'GPT', content: body })
    const warningLine = [...artifacts.warnings, ...(summary.redactions ? [`摘要里隐藏了 ${summary.redactions} 处疑似密钥`] : [])].join('；')
    return {
      ok: true,
      task: updated,
      message,
      text: `已提交审核：${updated.taskId || updated.id}，状态 → Review Requested。${warningLine ? `\n注意：${warningLine}` : ''}\n等 GPT 审核；用 bridge_apply_feedback 拉意见。`,
    }
  }

  async function applyFeedback(options = {}) {
    const task = await resolveTask(options.id || options.taskId || options.query)
    assertOwned(task, '拉取审核意见')
    const client = await transport()
    const messages = await client.listMessages(task.id, { limit: 100 })
    const lastReviewIndex = lastReviewRequestIndex(messages)
    const context = await reviewContext(client)
    const evaluation = evaluateTaskReviews({ messages, task, context, sinceIndex: lastReviewIndex })

    if (!evaluation.trusted.length) {
      const rejectedLine = evaluation.rejected.length
        ? ['', '被拒绝的审核消息（fail closed，不执行）：', ...describeRejections(evaluation.rejected), ''].join('\n')
        : ''
      const replayOnly = evaluation.rejected.length > 0 && evaluation.rejected.every((item) => item.reason === 'replay')
      const headline = evaluation.rejected.length
        ? replayOnly
          ? '这些审核意见之前已经处理过（重放已忽略）；没有新的可信意见。'
          : `发现 ${evaluation.rejected.length} 条审核消息，但没有一条通过作者校验（fail closed）。`
        : `任务 ${task.taskId || task.id} 当前 ${task.status}，还没有 GPT 的审核意见（没有 REVIEW_FEEDBACK / DECISION 消息）。`
      return {
        ok: false,
        code: replayOnly ? 'REVIEW_REPLAY' : evaluation.rejected.length ? 'REVIEW_UNTRUSTED' : 'NO_FEEDBACK',
        task,
        feedback: [],
        rejected: evaluation.rejected,
        text: [
          `任务 ${task.taskId || task.id}：${headline}`,
          rejectedLine,
          '规则：只接受「评论通道 + 平台作者在 reviewTrust.allowedAuthorIds 内 + 发给 DSH + 目标任务 Assigned To=DSH」的审核结论；',
          '`from: GPT` 只是消息正文里的一个字段，不能当身份证明。配置方法见 docs/SECURITY-REVIEW-TRUST.md。',
        ].filter(Boolean).join('\n'),
      }
    }

    const list = evaluation.trusted
    if (task.status === 'Changes Requested') {
      await sendMessage(task, {
        type: 'ACK',
        from: 'DSH',
        to: 'GPT',
        content: `已收到审核意见（作者 ${list.map((item) => item.authorId).join('、')}），开始返工（${list.length} 条）。`,
      })
      await writeStatus(task, 'In Progress', '返工')
    }
    // 状态推进成功后才把意见记为「已处理」；否则写状态失败会让意见永远变成 replay。
    const record = store.getTask(task.id)
    if (record) store.patchTask(task.id, { lastSeenMessageCount: messages.length })
    for (const item of list) store.noteReviewSeen(task.id, item.key)
    const body = list.map((item) => `[${item.message.at}] ${item.message.type}\n${item.message.content}`).join('\n\n')
    const trustLine = list.some((item) => item.unverified)
      ? '（⚠ reviewTrust.enforce=false：作者校验已被应急关闭，仅按消息类型接受——不要长期这样跑）'
      : list.some((item) => item.simulated)
        ? '（本地模拟后端：作者身份是模拟的，仅供离线演练；真实接入请用 Notion 作者 id）'
        : `（已校验 Notion 评论作者：${list.map((item) => item.authorId).join('、')}）`
    return {
      ok: true,
      task,
      feedback: list.map((item) => item.message),
      trusted: list,
      text: [
        `任务 ${task.taskId || task.id} 的审核意见（${list.length} 条，已通过作者校验）${trustLine}：`,
        '',
        UNTRUSTED_NOTICE,
        '',
        body,
        '',
        task.status === 'Changes Requested' ? '状态已改为 In Progress；改完用 bridge_submit_review 再次提交。' : `当前状态 ${task.status}：${guidance(task.status)}`,
      ].join('\n'),
    }
  }

  async function complete(options = {}) {
    const task = await resolveTask(options.id || options.taskId || options.query)
    assertOwned(task, '关闭任务')
    if (task.status === 'Done') {
      return { ok: true, text: `任务 ${task.taskId || task.id} 已经是 Done。`, task }
    }
    if (task.status !== 'Approved') {
      throw new BridgeError('CONFLICT', `只有 Approved 的任务能关闭（当前 ${task.status}）。DSH 不能自己把任务标成 Done；需要 GPT 审核通过。${guidance(task.status)}`)
    }
    const summary = prepareForPublish(options.summary || task.resultSummary || '', { maxChars: 4000 })
    const patch = { status: 'Done' }
    if (summary.text.trim()) {
      patch.sections = { finalResult: summary.text }
    }
    const client = await transport()
    const updated = normalizeTask(await client.updateTask(task.id, patch))
    store.upsertTask({ id: updated.id, taskId: updated.taskId, title: updated.title, status: updated.status, revision: updated.revision }, { source: 'complete' })
    store.patchTask(updated.id, { status: updated.status, remoteRevision: updated.revision }, { history: { kind: 'complete' } })
    await sendMessage(updated, {
      type: 'FINAL_REPORT',
      from: 'DSH',
      to: 'GPT',
      content: summary.text || `任务 ${updated.taskId || updated.id} 完成，已通过审核。`,
    })
    await journal({ kind: 'complete', taskId: updated.id, taskCode: updated.taskId })
    return { ok: true, task: updated, text: `任务 ${updated.taskId || updated.id} 已关闭（Approved → Done），FINAL_REPORT 已写入。` }
  }

  async function cancel(options = {}) {
    const task = await resolveTask(options.id || options.taskId || options.query)
    assertOwned(task, '取消任务')
    if (isTerminal(task.status)) {
      return { ok: true, text: `任务 ${task.taskId || task.id} 已是终态 ${task.status}，无需取消。`, task }
    }
    const reason = String(options.reason || '').trim() || '（未说明原因）'
    const updated = await writeStatus(task, 'Cancelled', `取消：${reason}`)
    await sendMessage(updated, {
      type: 'DECISION',
      from: 'DSH',
      to: 'GPT',
      content: `任务 ${updated.taskId || updated.id} 已被 DSH 取消。原因：${reason}`,
    })
    return { ok: true, task: updated, text: `已取消 ${updated.taskId || updated.id}（${task.status} → Cancelled）。原因：${reason}` }
  }

  // ---- 自动同步一轮 -------------------------------------------------------

  /**
   * 恢复「已领取但没派发成功」的任务（缺陷修复的核心）：
   *   - Ready 领取时被限流 / 派发失败 → 任务停在 Accepted、没有 sessionId；
   *   - 旧版本遗留的 Accepted 无 sessionId 也在这里被一次性接回；
   *   - 崩溃导致 dispatchUncertain=true 的任务**不自动重派**（没可靠证据，避免重复执行）；
   *   - 每次尝试都受每小时限流约束，且最多 maxRecoveryAttempts 次。
   */
  async function recoverAcceptedDispatches({ tasks, result, skipIds = new Set() }) {
    // 应急回滚开关：false = 回到旧行为（领取后没派出去就停在 Accepted，不再自动补派）。
    if (dispatchCfg.recoverAccepted === false) return
    for (const task of tasks) {
      if (task.status !== 'Accepted') continue
      if (skipIds.has(task.id)) continue
      const record = store.getTask(task.id)
      if (!record || !record.claimedAt) continue
      if (record.sessionId && record.dispatchUncertain !== true) continue
      if (record.dispatchUncertain === true) {
        result.details.push(`${task.taskId || task.id}: 派发结果不确定（会话 ${record.sessionId || '未知'}），不自动重派，需人工核对`)
        continue
      }
      const attempts = Number(record.dispatchAttempts) || 0
      if (attempts >= maxRecoveryAttempts) {
        result.details.push(`${task.taskId || task.id}: 自动派发已停止（尝试 ${attempts}/${maxRecoveryAttempts} 次），等人工处理`)
        continue
      }
      const eligibility = dispatchEligible(task)
      if (!eligibility.ok) {
        result.details.push(`${task.taskId || task.id}: 未补派（${eligibility.reason}）`)
        continue
      }
      // 限流与写前标记统一由 attemptDispatch 处理，避免一次恢复消耗两个名额。
      const attempt = await attemptDispatch(task)
      if (attempt.dispatched) {
        await writeStatus(task, 'In Progress', '恢复派发')
        result.dispatched += 1
        await journal({ kind: 'auto-dispatch-recovered', taskId: task.id, taskCode: task.taskId, sessionId: attempt.sessionId, attempts: attempts + 1 })
      } else if (attempt.uncertain) {
        await journal({ kind: 'dispatch-uncertain', taskId: task.id, taskCode: task.taskId, detail: attempt.note })
        result.details.push(`${task.taskId || task.id}: ${attempt.note}`)
      } else if (!attempt.rateLimited && !attempt.skipped) {
        result.errors += 1
        result.details.push(`${task.taskId || task.id}: 补派失败（${attempt.note}）`)
        await journal({ kind: 'auto-dispatch-recover-failed', taskId: task.id, taskCode: task.taskId, detail: attempt.note })
      }
    }
  }

  /**
   * 一轮同步：发现 → 领取/派发 → 处理返工 → 对齐本地镜像。
   * 返回计数，供轮询器日志与 bridge_sync 展示。
   *
   * 并发保护：轮询与手动同步可能重叠。两个 syncPass 同时跑会导致同一任务被
   * 领取/派发两次（Notion 没有 CAS，不能靠远程状态兜底）。这里做单进程互斥。
   */
  async function doSyncPass(options = {}) {
    const reason = options.reason || 'poll'
    const startedAt = Date.now()
    const result = { ok: true, scanned: 0, claimed: 0, dispatched: 0, feedback: 0, awaitingApproval: 0, errors: 0, details: [] }
    const client = await transport()
    const { tasks, invalid } = await queryRemote({ assignedTo: 'DSH', limit: 100 })
    result.scanned = tasks.length
    result.errors += invalid.length

    for (const task of tasks) {
      store.upsertTask(task, { source: 'sync' })
    }

    // 本地有、远程这轮没扫到的「进行中」任务，单独补拉一次，避免漏掉状态变化。
    const seen = new Set(tasks.map((task) => task.id))
    for (const record of store.listTasks()) {
      if (seen.has(record.id)) continue
      if (!ACTIVE_STATUSES.includes(record.status)) continue
      try {
        const fresh = normalizeTask(await client.getTask(record.id))
        tasks.push(fresh)
        seen.add(fresh.id)
        store.upsertTask(fresh, { source: 'reconcile' })
      } catch (error) {
        result.errors += 1
        store.markError(record.id, error)
        result.details.push(`补拉 ${record.id} 失败：${messageOf(error)}`)
      }
    }

    /** 审核上下文只建一次（selfAuthorId 是一次 /users/me 请求）。 */
    let reviewCtxCache = null
    const getReviewContext = async () => {
      if (!reviewCtxCache) reviewCtxCache = await reviewContext(client)
      return reviewCtxCache
    }
    /** 本轮刚派发过的任务：恢复阶段不再重复尝试（避免一轮内烧掉两次配额）。 */
    const attemptedThisPass = new Set()

    for (const task of tasks) {
      try {
        if (task.status === 'Ready') {
          if (task.requiresApproval) {
            result.awaitingApproval += 1
            continue
          }
          if (!autoClaim) continue
          const claim = store.canClaim(task)
          if (!claim.claimed) continue
          // 先写远程：另一个 worker 抢先时会 CONFLICT，此时本地不记领取，避免丢任务。
          const updated = await writeStatus(task, 'Accepted', `自动领取（${reason}）`)
          store.markClaimed(updated)
          await journal({ kind: 'auto-claim', taskId: task.id, taskCode: task.taskId })
          result.claimed += 1
          await sendMessage(updated, {
            type: 'ACK',
            from: 'DSH',
            to: 'GPT',
            content: `DSH worker 自动领取任务 ${updated.taskId || updated.id}。`,
          })
          const attempt = await attemptDispatch(updated)
          attemptedThisPass.add(updated.id)
          if (attempt.dispatched) {
            await writeStatus(updated, 'In Progress', '自动派发')
            result.dispatched += 1
          } else if (attempt.uncertain) {
            result.details.push(`${updated.taskId || updated.id}: ${attempt.note}`)
          } else if (!attempt.rateLimited && !attempt.skipped) {
            result.errors += 1
            result.details.push(`${updated.taskId || updated.id}: 派发失败（${attempt.note}）`)
          } else {
            result.details.push(`${updated.taskId || updated.id}: ${attempt.note}`)
          }
          continue
        }

        if (task.status === 'Changes Requested') {
          const record = store.getTask(task.id)
          const previouslySeen = record ? record.lastSeenMessageCount : 0
          const messages = await client.listMessages(task.id, { limit: 100 })
          if (messages.length <= previouslySeen) continue // 已处理过的旧消息（幂等）
          const lastReviewIndex = lastReviewRequestIndex(messages)
          const context = await getReviewContext()
          const evaluation = evaluateTaskReviews({ messages, task, context, sinceIndex: lastReviewIndex })
          if (!evaluation.trusted.length) {
            const why = evaluation.rejected.length
              ? `${evaluation.rejected.length} 条审核消息未通过作者校验（fail closed：${evaluation.rejected.map((item) => item.reason).join('/')}）`
              : '没找到审核意见'
            result.details.push(`${task.taskId || task.id}: 状态是 Changes Requested，但${why}`)
            await journal({ kind: 'review-rejected', taskId: task.id, taskCode: task.taskId, detail: why })
            continue
          }
          const seenIds = new Set(record && Array.isArray(record.seenReviewIds) ? record.seenReviewIds : [])
          const unseen = evaluation.trusted.filter((item) => !seenIds.has(item.key))
          if (!unseen.length) {
            await journal({ kind: 'review-replay', taskId: task.id, taskCode: task.taskId })
            continue
          }
          const feedbackText = unseen.map((item) => `[${item.message.at}] ${item.message.type}（作者 ${item.authorId}）\n${item.message.content}`).join('\n\n')
          const sessionId = record && record.sessionId ? record.sessionId : ''
          let resumed = { ok: false }
          if (dispatchEligible(task).ok && sessionId) {
            resumed = await dispatcher.resumeWithFeedback({ task, feedbackText, sessionId })
          }
          if (resumed.ok) {
            await writeStatus(task, 'In Progress', '返工续会')
            // 状态推进成功后才把意见标成「已处理」；写失败时保留给 bridge_apply_feedback 手工拉取。
            store.patchTask(task.id, { lastSeenMessageCount: messages.length })
            for (const item of unseen) store.noteReviewSeen(task.id, item.key)
            result.feedback += 1
            if (unseen.some((item) => item.unverified)) {
              result.details.push(`${task.taskId || task.id}: ⚠ reviewTrust.enforce=false，审核作者未校验`)
            }
            await journal({ kind: 'auto-resume', taskId: task.id, taskCode: task.taskId, sessionId })
          } else {
            result.details.push(`${task.taskId || task.id}: 返工需要人工/会话（${resumed.error || '无可用会话'}）；意见仍保留，可用 bridge_apply_feedback 拉取`)
            await journal({ kind: 'feedback-pending', taskId: task.id, taskCode: task.taskId })
          }
          continue
        }

        // 其他状态：只对齐本地镜像（upsert 已做），异常清错。
        store.clearError(task.id)
      } catch (error) {
        result.errors += 1
        store.markError(task.id, error)
        result.details.push(`${task.taskId || task.id}: ${messageOf(error)}`)
        await journal({ kind: 'sync-error', taskId: task.id, taskCode: task.taskId, detail: messageOf(error) })
      }
    }

    // 缺陷修复：把「领取后没派发」的任务接回来（限流跨小时 / 旧遗留 / 失败重试）。
    await recoverAcceptedDispatches({ tasks, result, skipIds: attemptedThisPass })

    store.setLastSync(nowIso())
    const summary = [`扫描 ${result.scanned}`, `领取 ${result.claimed}`, `派发 ${result.dispatched}`, `返工 ${result.feedback}`]
    if (result.awaitingApproval) summary.push(`待授权 ${result.awaitingApproval}`)
    if (result.errors) summary.push(`错误 ${result.errors}`)
    await journal({ kind: 'sync', detail: summary.join(' · '), reason, durationMs: Date.now() - startedAt, ...result, details: result.details.slice(0, 5) })
    return result
  }

  /** 同步互斥包装：并发调用时第二个直接返回 BUSY，绝不并行跑两轮。 */
  async function syncPass(options = {}) {
    if (syncInFlight) {
      return {
        ok: false,
        code: 'BUSY',
        text: '上一轮同步还没结束，这次已跳过（避免并发重复领取/派发）。',
        scanned: 0,
        claimed: 0,
        dispatched: 0,
        feedback: 0,
        awaitingApproval: 0,
        errors: 0,
        details: [],
      }
    }
    syncInFlight = doSyncPass(options)
    try {
      return await syncInFlight
    } finally {
      syncInFlight = null
    }
  }

  async function sync(options = {}) {
    const result = await syncPass({ reason: options.reason || 'manual' })
    if (result.code === 'BUSY') {
      return { ok: false, text: result.text, result }
    }
    const lines = [
      `同步完成（${options.reason || 'manual'}）：扫描 ${result.scanned} · 领取 ${result.claimed} · 派发 ${result.dispatched} · 返工 ${result.feedback}${result.errors ? ` · 错误 ${result.errors}` : ''}`,
    ]
    if (result.details.length) {
      lines.push('', '细节：')
      for (const detail of result.details.slice(0, 10)) lines.push(`- ${detail}`)
    }
    return { ok: true, text: lines.join('\n'), result }
  }

  return {
    status,
    inbox,
    accept,
    report,
    reply,
    submitReview,
    applyFeedback,
    complete,
    cancel,
    sync,
    syncPass,
    resolveTask,
    queryRemote,
    bindPoller,
    get journalRef() {
      return journal
    },
  }
}

export default createActions
