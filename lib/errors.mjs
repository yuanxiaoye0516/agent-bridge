/**
 * 统一错误类型。
 *
 * 所有可预期的失败都用 BridgeError 抛出：调用方（工具层 / 轮询器）只看 `code`
 * 与 `retryable` 决定「报错 / 退避重试 / 降级」，不去猜 message 文案。
 */

/** @typedef {'NOT_CONFIGURED'|'AUTH_FAILED'|'NOT_FOUND'|'RATE_LIMITED'|'NETWORK'|'SERVER'|'CONTRACT_INVALID'|'INVALID_ARGUMENT'|'CONFLICT'|'FORBIDDEN'|'INTERNAL'} BridgeErrorCode */

/** 默认哪些 code 值得退避重试。 */
const RETRYABLE = Object.freeze(new Set(['RATE_LIMITED', 'NETWORK', 'SERVER']))

export class BridgeError extends Error {
  /**
   * @param {BridgeErrorCode|string} code
   * @param {string} message
   * @param {{ retryable?: boolean, detail?: unknown, cause?: unknown }} [options]
   */
  constructor(code, message, options = {}) {
    super(String(message || code))
    this.name = 'BridgeError'
    this.code = String(code || 'INTERNAL')
    this.retryable = typeof options.retryable === 'boolean' ? options.retryable : RETRYABLE.has(this.code)
    if (options.detail !== undefined) this.detail = options.detail
    if (options.cause !== undefined) this.cause = options.cause
  }

  /** 给模型看的一行文本：`CODE: message`。 */
  toLine() {
    return `${this.code}: ${this.message}`
  }
}

/** 把任意 throw 值收敛成 BridgeError，保留原始信息。 */
export function asBridgeError(error, fallbackCode = 'INTERNAL') {
  if (error instanceof BridgeError) return error
  if (error instanceof Error) {
    return new BridgeError(fallbackCode, error.message || String(error), { cause: error })
  }
  return new BridgeError(fallbackCode, String(error))
}

/** 失败结果的统一形状（工具层返回给模型）。 */
export function failure(error) {
  const e = asBridgeError(error)
  return { ok: false, code: e.code, retryable: e.retryable === true, error: e.message }
}

export default { BridgeError, asBridgeError, failure }
