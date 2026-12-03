/**
 * Notion REST 客户端（零依赖，只用全局 fetch）。
 *
 * 职责边界：
 * - 只负责「发 HTTP 请求 / 解析 JSON / 把 Notion 的错误翻译成 BridgeError / 有限重试 / 分页」；
 * - 不关心 Agent Bridge 的属性映射（那是 notion-transport.mjs 的事）。
 *
 * 安全约束：
 * - token 只出现在 Authorization 头里；日志、错误消息、错误 detail 里一律脱敏成 `Bearer ***`；
 * - 所有请求带 AbortSignal 超时；调用方传 signal 时两者同时生效。
 *
 * 可注入的测试用参数（契约之外的补充，生产默认值即可）：
 * - fetchImpl：替身 fetch；
 * - retryDelayMs：指数退避的基准毫秒数（默认 500）；
 * - sleepImpl：替身 sleep（重试前等待）；
 * - logger：`(line: string) => void`，已脱敏。
 */

import { BridgeError, asBridgeError } from './errors.mjs'

const DEFAULT_BASE_URL = 'https://api.notion.com/v1'
const DEFAULT_NOTION_VERSION = '2022-06-28'
const DEFAULT_TIMEOUT_MS = 20000
const DEFAULT_MAX_RETRIES = 2
const DEFAULT_RETRY_BASE_MS = 500
/** 单次等待上限：超过它的 Retry-After 不自己硬等，直接把 RATE_LIMITED 交给调用方退避。 */
const MAX_RETRY_WAIT_MS = 60000
const MAX_PAGE_SIZE = 100
const DEFAULT_MAX_PAGES = 20
const REDACTED = 'Bearer ***'
const TOKEN_PATTERN = /Bearer\s+[A-Za-z0-9._~+/=:-]+/gi

function noop() {}

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}

/** 脱敏：token 字面量与任意 `Bearer xxx` 形态都替换掉。 */
function makeRedactor(token) {
  const literal = typeof token === 'string' && token.trim() !== '' ? token.trim() : null
  return function redact(value) {
    let text
    if (typeof value === 'string') text = value
    else if (value === undefined) text = 'undefined'
    else if (value instanceof Error) text = value.message || String(value)
    else {
      try {
        text = JSON.stringify(value)
      } catch {
        text = String(value)
      }
    }
    if (literal) text = text.split(literal).join(REDACTED)
    return text.replace(TOKEN_PATTERN, REDACTED)
  }
}

function buildQuery(query) {
  if (!query || typeof query !== 'object') return ''
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null) continue
    if (Array.isArray(value)) {
      for (const item of value) params.append(key, String(item))
    } else {
      params.set(key, String(value))
    }
  }
  const text = params.toString()
  return text ? `?${text}` : ''
}

function parseJsonBody(text) {
  if (typeof text !== 'string' || text.trim() === '') return { ok: true, value: null }
  try {
    return { ok: true, value: JSON.parse(text) }
  } catch {
    return { ok: false, value: null }
  }
}

/** 从响应头 / 错误体里读 Retry-After（秒）。 */
function readRetryAfter(headers, apiError) {
  let raw = null
  try {
    raw = headers && typeof headers.get === 'function' ? headers.get('retry-after') : null
  } catch {
    raw = null
  }
  if (raw !== null && raw !== undefined && String(raw).trim() !== '') {
    const seconds = Number(raw)
    if (Number.isFinite(seconds) && seconds >= 0) return seconds
    const at = Date.parse(String(raw))
    if (!Number.isNaN(at)) return Math.max(0, (at - Date.now()) / 1000)
  }
  const additional = apiError && apiError.additional_data
  if (additional && additional.retry_after !== undefined) {
    const seconds = Number(additional.retry_after)
    if (Number.isFinite(seconds) && seconds >= 0) return seconds
  }
  return undefined
}

function compact(obj) {
  return Object.fromEntries(Object.entries(obj).filter(([, value]) => value !== undefined))
}

function linkSignals(signals) {
  const list = signals.filter((item) => item && typeof item.addEventListener === 'function')
  if (list.length === 0) return { signal: null, cleanup: noop }
  if (list.length === 1) return { signal: list[0], cleanup: noop }
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.any === 'function') {
    try {
      // 优先用标准组合；它自己管理监听，不需要额外清理。
      return { signal: AbortSignal.any(list), cleanup: noop }
    } catch {
      /* 落到手动桥接 */
    }
  }
  const controller = new AbortController()
  const handlers = []
  for (const source of list) {
    if (source.aborted) {
      controller.abort(source.reason)
      break
    }
    const handler = () => controller.abort(source.reason)
    source.addEventListener('abort', handler, { once: true })
    handlers.push([source, handler])
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      for (const [source, handler] of handlers) {
        try {
          source.removeEventListener('abort', handler)
        } catch {
          /* 忽略 */
        }
      }
    },
  }
}

async function readResponseText(response) {
  if (!response) return ''
  if (typeof response.text === 'function') return await response.text()
  if (typeof response.json === 'function') {
    try {
      return JSON.stringify(await response.json())
    } catch {
      return ''
    }
  }
  return ''
}

function requireIdString(value, name) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new BridgeError('INVALID_ARGUMENT', `${name} 必须是非空字符串`)
  }
  return value.trim()
}

function pathId(value, name) {
  return encodeURIComponent(requireIdString(value, name))
}

function extractResults(response, what) {
  if (!response || typeof response !== 'object' || !Array.isArray(response.results)) {
    throw new BridgeError('CONTRACT_INVALID', `${what}的响应缺少 results 数组`, {
      detail: { responseType: typeof response },
    })
  }
  return response.results
}

/**
 * 创建 Notion 客户端。
 * @param {{
 *   token?: string,
 *   baseUrl?: string,
 *   notionVersion?: string,
 *   timeoutMs?: number,
 *   fetchImpl?: typeof fetch,
 *   maxRetries?: number,
 *   logger?: (line: string) => void,
 *   retryDelayMs?: number,
 *   sleepImpl?: (ms: number) => Promise<void>,
 * }} [options]
 */
export function createNotionClient(options = {}) {
  const token = typeof options.token === 'string' ? options.token.trim() : ''
  const baseUrl = String(options.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, '')
  const notionVersion = String(options.notionVersion || DEFAULT_NOTION_VERSION)
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs >= 0 ? Number(options.timeoutMs) : DEFAULT_TIMEOUT_MS
  const maxRetries = Number.isInteger(options.maxRetries) && options.maxRetries >= 0 ? options.maxRetries : DEFAULT_MAX_RETRIES
  const retryDelayMs = Number.isFinite(options.retryDelayMs) && options.retryDelayMs >= 0 ? Number(options.retryDelayMs) : DEFAULT_RETRY_BASE_MS
  const sleepImpl = typeof options.sleepImpl === 'function' ? options.sleepImpl : sleep
  const fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : globalThis.fetch
  if (typeof fetchImpl !== 'function') {
    throw new BridgeError('INVALID_ARGUMENT', '当前运行环境没有可用的 fetch，请通过 fetchImpl 注入')
  }
  const logger = typeof options.logger === 'function' ? options.logger : noop

  const redact = makeRedactor(token)

  function log(message) {
    try {
      logger(redact(message))
    } catch {
      /* 日志失败不影响主流程 */
    }
  }

  function buildUrl(path, query) {
    const rawPath = typeof path === 'string' && path !== '' ? path : '/'
    const withSlash = rawPath.startsWith('/') ? rawPath : `/${rawPath}`
    return `${baseUrl}${withSlash}${buildQuery(query)}`
  }

  function interpretResponse({ status, headers, text }) {
    const parsed = parseJsonBody(text)
    const payload = parsed.ok ? parsed.value : null
    const apiError = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : null
    const apiCode = apiError && typeof apiError.code === 'string' ? apiError.code : undefined
    const apiMessage = apiError && typeof apiError.message === 'string' ? redact(apiError.message) : undefined
    const bodySnippet =
      apiMessage === undefined && typeof text === 'string' && text.trim() !== '' ? redact(text).slice(0, 500) : undefined
    const retryAfterSeconds = readRetryAfter(headers, apiError)
    const detail = compact({
      status,
      code: apiCode,
      message: apiMessage === undefined ? bodySnippet : apiMessage,
      retryAfterSeconds,
    })

    if (status >= 200 && status < 300) {
      if (!parsed.ok) {
        throw new BridgeError('CONTRACT_INVALID', `Notion 返回了无法解析的响应体（HTTP ${status}）`, { detail })
      }
      return payload === null ? {} : payload
    }

    if (status === 401 || status === 403) {
      throw new BridgeError(
        'AUTH_FAILED',
        `Notion 鉴权失败（HTTP ${status}）：token 无效，或目标页面/数据库没有分享给该 integration。`,
        { detail },
      )
    }
    if (status === 404) {
      const suffix = apiMessage ? `：${apiMessage}` : ''
      throw new BridgeError('NOT_FOUND', `Notion 对象不存在（HTTP 404）${apiCode ? `[${apiCode}]` : ''}${suffix}`, { detail })
    }
    if (status === 429) {
      const suffix = retryAfterSeconds !== undefined ? `，Retry-After=${retryAfterSeconds}s` : ''
      throw new BridgeError('RATE_LIMITED', `Notion 限流（HTTP 429）${suffix}`, { retryable: true, detail })
    }
    if (status >= 500) {
      throw new BridgeError('SERVER', `Notion 服务端错误（HTTP ${status}）${apiMessage ? `：${apiMessage}` : ''}`, {
        retryable: true,
        detail,
      })
    }
    throw new BridgeError(
      'INVALID_ARGUMENT',
      `Notion 拒绝了请求（HTTP ${status}）${apiCode ? `[${apiCode}]` : ''}${apiMessage ? `：${apiMessage}` : ''}`,
      { detail },
    )
  }

  async function requestOnce(method, path, { body, query, signal } = {}) {
    const url = buildUrl(path, query)
    log(`→ ${method} ${url}`)
    let response
    try {
      response = await performFetchWithMethod(method, url, body, signal)
    } catch (caught) {
      if (caught instanceof BridgeError) throw caught
      throw asBridgeError(caught, 'NETWORK')
    }
    const text = await readResponseText(response)
    const status = Number(response && response.status) || 0
    return interpretResponse({ status, headers: response && response.headers, text })
  }

  async function performFetchWithMethod(method, url, body, callerSignal) {
    const controller = new AbortController()
    let timedOut = false
    let timer = null
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true
        controller.abort(new Error('notion-request-timeout'))
      }, timeoutMs)
    }
    const linked = linkSignals([controller.signal, callerSignal])
    const headers = {
      Authorization: `Bearer ${token}`,
      'Notion-Version': notionVersion,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    }
    const init = { method, headers, signal: linked.signal || controller.signal }
    if (body !== undefined && body !== null) init.body = JSON.stringify(body)
    try {
      return await fetchImpl(url, init)
    } catch (caught) {
      const name = caught && caught.name
      const message = redact(caught && caught.message ? caught.message : caught)
      if (timedOut) {
        throw new BridgeError('NETWORK', `请求 Notion 超时（${timeoutMs}ms）：${message}`, { retryable: true, cause: caught })
      }
      if (name === 'AbortError' || (caught && caught.code === 'ABORT_ERR')) {
        throw new BridgeError('NETWORK', `请求 Notion 被取消：${message}`, { retryable: false, cause: caught })
      }
      throw new BridgeError('NETWORK', `无法连接 Notion：${message}`, { retryable: true, cause: caught })
    } finally {
      if (timer !== null) clearTimeout(timer)
      linked.cleanup()
    }
  }

  function computeDelayMs(error, attempt) {
    const detail = error && error.detail
    const retryAfterSeconds = detail && typeof detail.retryAfterSeconds === 'number' ? detail.retryAfterSeconds : undefined
    const base = retryAfterSeconds !== undefined ? retryAfterSeconds * 1000 : retryDelayMs * 2 ** attempt
    if (!Number.isFinite(base) || base < 0) return 0
    if (base > MAX_RETRY_WAIT_MS) return null
    const jitter = 0.8 + Math.random() * 0.4 // ±20%
    return Math.round(base * jitter)
  }

  /**
   * 发一个请求并返回已 JSON 解析的响应体。
   * @param {string} method
   * @param {string} path 以 `/` 开头的路径，如 `/pages/{id}`
   * @param {{ body?: unknown, query?: Record<string, unknown>, signal?: AbortSignal, retries?: number }} [options]
   *   retries：本次调用允许的重试次数（覆盖客户端默认 maxRetries）
   */
  async function request(method, path, options = {}) {
    const { body, query, signal, retries } = options
    if (typeof method !== 'string' || method.trim() === '') {
      throw new BridgeError('INVALID_ARGUMENT', 'request 的 method 必须是非空字符串')
    }
    const upperMethod = method.trim().toUpperCase()
    const totalAttempts =
      Number.isInteger(retries) && retries >= 0 ? retries + 1 : Math.max(0, Number.isInteger(maxRetries) ? maxRetries : 0) + 1
    let lastError = null
    for (let attempt = 0; attempt < totalAttempts; attempt += 1) {
      try {
        return await requestOnce(upperMethod, path, { body, query, signal })
      } catch (caught) {
        lastError = asBridgeError(caught, 'NETWORK')
        log(`✖ ${upperMethod} ${path} → ${lastError.code}: ${lastError.message}`)
        const isLastAttempt = attempt >= totalAttempts - 1
        if (!lastError.retryable || isLastAttempt) throw lastError
        const delay = computeDelayMs(lastError, attempt)
        if (delay === null) throw lastError
        log(`← ${upperMethod} ${path} 失败（${lastError.code}），${delay}ms 后重试（第 ${attempt + 1} 次）`)
        await sleepImpl(delay)
      }
    }
    throw lastError || new BridgeError('INTERNAL', 'Notion 请求未执行')
  }

  function requireToken() {
    if (token === '') {
      throw new BridgeError('AUTH_FAILED', '缺少 Notion API token（config.token / NOTION_API_TOKEN）')
    }
  }

  /** 带鉴权前置检查的 request 包装：缺 token 直接 AUTH_FAILED，不发请求。 */
  async function authedRequest(method, path, options) {
    requireToken()
    return request(method, path, options)
  }

  // ---- 契约要求的方法（每个都接受可选的 { signal }，便于调用方整体取消） ----

  function queryDatabase(databaseId, body = {}, { signal } = {}) {
    return authedRequest('POST', `/databases/${pathId(databaseId, 'databaseId')}/query`, { body, signal })
  }

  function retrievePage(pageId, { signal } = {}) {
    return authedRequest('GET', `/pages/${pathId(pageId, 'pageId')}`, { signal })
  }

  function createPage(body, { signal } = {}) {
    return authedRequest('POST', '/pages', { body, signal })
  }

  function updatePage(pageId, body, { signal } = {}) {
    return authedRequest('PATCH', `/pages/${pathId(pageId, 'pageId')}`, { body, signal })
  }

  function retrieveBlockChildren(blockId, { pageSize, startCursor, signal } = {}) {
    return authedRequest('GET', `/blocks/${pathId(blockId, 'blockId')}/children`, {
      query: { page_size: pageSize, start_cursor: startCursor },
      signal,
    })
  }

  function appendBlockChildren(blockId, children, { signal } = {}) {
    return authedRequest('PATCH', `/blocks/${pathId(blockId, 'blockId')}/children`, { body: { children }, signal })
  }

  function deleteBlock(blockId, { signal } = {}) {
    return authedRequest('DELETE', `/blocks/${pathId(blockId, 'blockId')}`, { signal })
  }

  function listComments(blockId, { pageSize, startCursor, signal } = {}) {
    return authedRequest('GET', '/comments', {
      query: { block_id: requireIdString(blockId, 'blockId'), page_size: pageSize, start_cursor: startCursor },
      signal,
    })
  }

  function createComment(body, { signal } = {}) {
    return authedRequest('POST', '/comments', { body, signal })
  }

  function retrieveDatabase(databaseId, { signal } = {}) {
    return authedRequest('GET', `/databases/${pathId(databaseId, 'databaseId')}`, { signal })
  }

  function createDatabase(body, { signal } = {}) {
    return authedRequest('POST', '/databases', { body, signal })
  }

  function retrieveBotUser({ signal } = {}) {
    return authedRequest('GET', '/users/me', { signal })
  }

  // ---- 分页辅助 ----

  async function paginate(fetchPage, { maxPages = DEFAULT_MAX_PAGES, what = '分页' } = {}) {
    const cap = Number.isInteger(maxPages) && maxPages > 0 ? maxPages : DEFAULT_MAX_PAGES
    const all = []
    let cursor
    let pages = 0
    while (pages < cap) {
      const response = await fetchPage(cursor)
      all.push(...extractResults(response, what))
      pages += 1
      const nextCursor = response.next_cursor
      if (response.has_more !== true || !nextCursor) {
        return all
      }
      cursor = nextCursor
    }
    log(`${what}达到页数上限 ${cap}，已截断（共 ${all.length} 条）`)
    return all
  }

  async function queryAllDatabasePages(databaseId, body = {}, { maxPages = DEFAULT_MAX_PAGES, pageSize, signal } = {}) {
    const base = body && typeof body === 'object' ? { ...body } : {}
    if (pageSize !== undefined) base.page_size = pageSize
    return paginate(
      (cursor) => {
        const pageBody = { ...base }
        if (cursor) pageBody.start_cursor = cursor
        return queryDatabase(databaseId, pageBody, { signal })
      },
      { maxPages, what: '数据库查询分页' },
    )
  }

  async function retrieveAllBlockChildren(blockId, { maxPages = DEFAULT_MAX_PAGES, pageSize, signal } = {}) {
    const base = {}
    if (pageSize !== undefined) base.page_size = pageSize
    return paginate(
      (cursor) => {
        const options = { ...base, signal }
        if (cursor) options.startCursor = cursor
        return retrieveBlockChildren(blockId, options)
      },
      { maxPages, what: '块分页' },
    )
  }

  async function listAllComments(blockId, { maxPages = DEFAULT_MAX_PAGES, pageSize, signal } = {}) {
    const validId = requireIdString(blockId, 'blockId')
    const base = {}
    if (pageSize !== undefined) base.page_size = pageSize
    return paginate(
      (cursor) => {
        const options = { ...base, signal }
        if (cursor) options.startCursor = cursor
        return listComments(validId, options)
      },
      { maxPages, what: '评论分页' },
    )
  }

  return {
    request,
    queryDatabase,
    retrievePage,
    createPage,
    updatePage,
    retrieveBlockChildren,
    appendBlockChildren,
    deleteBlock,
    listComments,
    createComment,
    retrieveDatabase,
    createDatabase,
    retrieveBotUser,
    queryAllDatabasePages,
    retrieveAllBlockChildren,
    listAllComments,
    /** 脱敏函数（transport/setup 打印错误时可复用）。 */
    redact,
    /** 客户端当前是否带 token（不暴露 token 本身）。 */
    get hasToken() {
      return token !== ''
    },
  }
}

export default { createNotionClient }
