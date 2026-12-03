/**
 * 轮询器：定时跑一次同步，失败就指数退避。
 *
 * SPEC §5.1 的要求：
 *   - 默认 60 秒一轮；
 *   - 只查 Ready + Assigned To=DSH 的任务（实际实现会多查几个状态，见 actions.syncPass）；
 *   - 网络错误指数退避，避免频繁请求；
 *   - 可关闭、可手动同步、能看到日志；
 *   - 电脑关机期间任务留在 Notion，开机后第一轮就能恢复。
 *
 * 这里只负责「什么时候跑」，跑什么在 actions.syncPass；这样轮询逻辑可以单独测。
 */

function nowMs() {
  return Date.now()
}

/**
 * @param {object} options
 * @param {() => Promise<{ ok: boolean, [key: string]: unknown }>} options.runOnce
 * @param {{ setBackoff: Function, getBackoff: Function }} options.store
 * @param {(message: string) => void} [options.log]
 * @param {object} [options.config]
 */
export function createPoller({ runOnce, store, log = () => {}, config = {} } = {}) {
  const intervalSeconds = clampNumber(config.intervalSeconds, 60, 15, 3600)
  const maxBackoffSeconds = clampNumber(config.maxBackoffSeconds, 900, intervalSeconds, 6 * 3600)
  const enabled = config.enabled !== false

  let timer = null
  let stopped = true
  let running = false
  let lastRunAt = ''
  let lastResult = null
  let lastError = ''
  let nextRunAt = ''
  let runs = 0
  let failures = 0
  let inFlight = null

  function clampNumber(value, fallback, min, max) {
    const n = Number(value)
    if (!Number.isFinite(n)) return fallback
    return Math.max(min, Math.min(max, Math.trunc(n)))
  }

  function backoffDelayMs(attempt) {
    const base = intervalSeconds * 1000
    const raw = Math.min(maxBackoffSeconds * 1000, base * Math.pow(2, Math.max(0, attempt - 1)))
    const jitter = raw * 0.2 * (Math.random() * 2 - 1)
    return Math.max(base, Math.round(raw + jitter))
  }

  function schedule(delayMs, reason) {
    if (stopped) return
    clearTimeout(timer)
    const delay = Math.max(0, delayMs)
    nextRunAt = new Date(nowMs() + delay).toISOString()
    timer = setTimeout(() => {
      timer = null
      void tick(reason)
    }, delay)
    // 让进程能正常退出（Electron 主进程里 unref 仍能靠其它句柄存活）
    if (timer && typeof timer.unref === 'function') timer.unref()
  }

  async function tick(reason) {
    if (stopped || running) return
    running = true
    const startedAt = nowMs()
    try {
      const result = await runOnce()
      lastRunAt = new Date().toISOString()
      lastResult = result && typeof result === 'object' ? result : { ok: true }
      lastError = ''
      failures = 0
      runs += 1
      try {
        store.setBackoff(0, '', '')
      } catch {
        /* ignore */
      }
      const delay = intervalSeconds * 1000
      schedule(delay, 'interval')
      log(`轮询成功（${reason || 'interval'}，${nowMs() - startedAt}ms）：${summarize(lastResult)}`)
      return lastResult
    } catch (error) {
      failures += 1
      lastError = error instanceof Error ? `${error.code || 'ERROR'} ${error.message}` : String(error)
      lastRunAt = new Date().toISOString()
      lastResult = { ok: false, error: lastError }
      const delay = backoffDelayMs(failures)
      try {
        store.setBackoff(failures, new Date(nowMs() + delay).toISOString(), new Date().toISOString())
      } catch {
        /* ignore */
      }
      schedule(delay, 'backoff')
      log(`轮询失败第 ${failures} 次：${lastError}；${Math.round(delay / 1000)} 秒后重试`)
      return lastResult
    } finally {
      running = false
    }
  }

  function summarize(result) {
    if (!result || typeof result !== 'object') return ''
    const bits = []
    if (Number.isFinite(result.claimed)) bits.push(`领取 ${result.claimed}`)
    if (Number.isFinite(result.dispatched)) bits.push(`派发 ${result.dispatched}`)
    if (Number.isFinite(result.feedback)) bits.push(`返工 ${result.feedback}`)
    if (Number.isFinite(result.errors)) bits.push(`错误 ${result.errors}`)
    if (Number.isFinite(result.scanned)) bits.push(`扫描 ${result.scanned}`)
    return bits.join(' · ') || 'ok'
  }

  /** 启动（幂等）。 */
  function start() {
    if (!enabled) {
      log('轮询未启动：config.poll.enabled=false')
      return
    }
    if (!stopped) return
    stopped = false
    // 启动后先等 5 秒再跑第一轮：让其他插件把服务装好。
    schedule(5000, 'startup')
    log(`轮询已启动：每 ${intervalSeconds} 秒一轮（退避上限 ${maxBackoffSeconds} 秒）`)
  }

  function stop() {
    stopped = true
    clearTimeout(timer)
    timer = null
    nextRunAt = ''
  }

  /** 手动触发一次（不等定时器）。 */
  async function trigger(reason = 'manual') {
    if (stopped) {
      // 手动同步即使在轮询关闭时也要能跑
      const result = await runOnce()
      lastRunAt = new Date().toISOString()
      lastResult = result && typeof result === 'object' ? result : { ok: true }
      lastError = ''
      return lastResult
    }
    clearTimeout(timer)
    timer = null
    if (inFlight) return inFlight
    inFlight = tick(reason).finally(() => {
      inFlight = null
    })
    return inFlight
  }

  return {
    get enabled() {
      return enabled
    },
    get running() {
      return !stopped
    },
    get state() {
      return {
        enabled,
        running: !stopped,
        intervalSeconds,
        maxBackoffSeconds,
        runs,
        failures,
        lastRunAt,
        nextRunAt,
        lastResult,
        lastError,
        busy: running,
      }
    },
    start,
    stop,
    trigger,
  }
}

export default createPoller
