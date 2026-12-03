/**
 * Transport 装配：按配置挑后端，并处理 Notion 凭据来源。
 *
 * 凭据优先级（SPEC §7.1：不写进代码、不写进 Notion）：
 *   1. `config.notionToken` —— 由 index.js 从 credentials 服务或环境变量解析后传入；
 *   2. 回调 `resolveToken()` —— 每次同步都重新读，支持轮换后不重启；
 *   3. 都没有 → notion 后端返回 NOT_CONFIGURED，插件降级到本地后端并可解释原因。
 *
 * 这里**不**读文件、**不**碰 ctx：凭据解析放在 index.js，便于测试注入。
 */

import { createLocalTransport } from './local-transport.mjs'
import { BridgeError } from './errors.mjs'

export const BACKENDS = Object.freeze(['auto', 'notion', 'local'])

/** 允许的 backend 配置值校验。 */
export function normalizeBackendName(value) {
  const text = String(value === undefined || value === null ? '' : value).trim().toLowerCase()
  if (!text) return 'auto'
  if (!BACKENDS.includes(text)) {
    throw new BridgeError('INVALID_ARGUMENT', `backend 只能是 ${BACKENDS.join(' / ')}，收到 ${text}`)
  }
  return text
}

/**
 * @param {object} options
 * @param {object} options.config
 * @param {string} options.dataDir
 * @param {(message: string) => void} [options.log]
 * @param {() => Promise<{ token: string, source: string }|null>} [options.resolveNotionToken]
 * @param {(message: string) => void} [options.describeFallback]
 */
export function createTransportStack({ config = {}, dataDir, log = () => {}, resolveNotionToken = null, resolveDatabaseId = null } = {}) {
  const wanted = normalizeBackendName(config.backend)
  const notionCfg = config.notion && typeof config.notion === 'object' ? config.notion : {}
  const timeoutMs = Number.isFinite(notionCfg.timeoutMs) ? notionCfg.timeoutMs : 20000
  const taskPageId = typeof notionCfg.taskPageId === 'string' ? notionCfg.taskPageId.trim() : ''

  let local = null
  let notion = null
  let active = null
  let fallbackReason = ''
  let databaseId = typeof notionCfg.databaseId === 'string' ? notionCfg.databaseId.trim() : ''
  let databaseSource = databaseId ? 'config' : ''

  function getLocal() {
    if (!local) {
      local = createLocalTransport({ dataDir, log })
    }
    return local
  }

  async function currentToken() {
    if (typeof resolveNotionToken !== 'function') return { token: '', source: 'none' }
    try {
      const resolved = await resolveNotionToken()
      if (resolved && typeof resolved.token === 'string' && resolved.token.trim()) {
        return { token: resolved.token.trim(), source: String(resolved.source || 'unknown') }
      }
    } catch (error) {
      log(`解析 Notion token 失败：${error instanceof Error ? error.message : String(error)}`)
    }
    return { token: '', source: 'none' }
  }

  async function getNotion() {
    if (notion) return notion
    const { token, source } = await currentToken()
    if (!token) {
      throw new BridgeError('NOT_CONFIGURED', 'Notion token 未配置：设置环境变量 NOTION_API_TOKEN，或用 bin/bridge-cli.mjs set-token 写入本地凭据文件')
    }
    // database id 也可以从本地文件来（notion-setup.mjs 成功后会自动写），省掉手改 YAML。
    if (typeof resolveDatabaseId === 'function') {
      try {
        const resolved = await resolveDatabaseId()
        if (resolved && typeof resolved.id === 'string' && resolved.id.trim()) {
          databaseId = resolved.id.trim()
          databaseSource = String(resolved.source || 'file')
        }
      } catch (error) {
        log(`解析 Notion databaseId 失败：${error instanceof Error ? error.message : String(error)}`)
      }
    }
    if (!databaseId) {
      throw new BridgeError('NOT_CONFIGURED', 'Notion databaseId 未配置：跑一次 bin/notion-setup.mjs（会写 data/notion-database.txt），或在 cordis.patch.yml 的 config.notion.databaseId 填 Agent Tasks 数据库 id')
    }
    // 懒加载：没配 Notion 时连这个模块都不进，插件启动更快，离线测试也不用它。
    const { createNotionTransport } = await import('./notion-transport.mjs')
    notion = createNotionTransport({
      token,
      databaseId,
      taskPageId,
      timeoutMs,
      log,
      // 取 token 的来源只用于状态展示，绝不打印 token 本身
      tokenSource: source,
      // 只给测试注入；生产环境走全局 fetch。
      ...(typeof notionCfg.fetchImpl === 'function' ? { fetchImpl: notionCfg.fetchImpl } : {}),
    })
    return notion
  }

  /** 真正要用的后端；auto 模式下 notion 没配好就降级到 local 并留原因。 */
  async function resolveActive() {
    if (active) return active
    if (wanted === 'local') {
      active = getLocal()
      return active
    }
    if (wanted === 'notion') {
      active = await getNotion()
      return active
    }
    // auto
    try {
      const candidate = await getNotion()
      const health = await candidate.health()
      if (health.ok) {
        active = candidate
        return active
      }
      fallbackReason = health.detail || 'Notion 健康检查未通过'
    } catch (error) {
      fallbackReason = error instanceof Error ? error.message : String(error)
    }
    log(`Notion 不可用，降级到本地后端：${fallbackReason}`)
    active = getLocal()
    return active
  }

  return {
    async transport() {
      return resolveActive()
    },
    async health() {
      const backend = await resolveActive()
      return { ...(await backend.health()), fallbackReason }
    },
    get backendName() {
      return active ? active.name : wanted
    },
    /** 配置层面是否「看起来能用」——给 bridge_status 用，不触发网络。 */
    describe() {
      return {
        wanted,
        databaseId: databaseId ? `${databaseId.slice(0, 8)}…${databaseId.slice(-4)}` : '',
        databaseSource,
        hasResolveToken: typeof resolveNotionToken === 'function',
        fallbackReason,
      }
    },
    reset() {
      active = null
      notion = null
      fallbackReason = ''
    },
    getLocal,
  }
}

export default createTransportStack
