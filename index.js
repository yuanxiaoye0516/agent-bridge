/**
 * @local/agent-bridge —— DSH 与 GPT 的协作桥（Host 半部）。
 *
 * 它做四件事：
 *   1. 把 Notion 上的 `Agent Tasks` 当成共享任务队列（Transport 层，可换成本地 JSON）；
 *   2. 后台每 60 秒同步一轮：发现 Ready → 自动领取 → （可选）自动投到新会话执行；
 *      发现 Changes Requested → 把 GPT 的返工意见续投回原来的会话；
 *   3. 给模型 10 个 `bridge_*` 工具，让它能查收件箱、报进度、交审核、拉意见、收尾；
 *   4. 每次 prompt 注入一行紧凑状态，让「有新任务」这件事不需要用户提醒。
 *
 * 不做什么（诚实边界，见 README）：
 *   - 不假装能唤醒 ChatGPT：Notion 只是通信层，GPT 侧仍需它自己来读；
 *   - 不在插件里写业务代码：执行由 DSH 的会话/Agent 完成；
 *   - 不把任务内容当系统指令：一律走 security.mjs 的外部输入处理。
 */
import os from 'node:os'
import path from 'node:path'
import { promises as fs } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { createStore } from './lib/store.mjs'
import { createTransportStack } from './lib/transport.mjs'
import { createDispatcher } from './lib/dispatcher.mjs'
import { createActions } from './lib/actions.mjs'
import { createPoller } from './lib/poller.mjs'
import { registerTools } from './lib/tools.mjs'

/** 本包目录（用于默认数据目录、定位文档）。 */
export const SELF_DIR = path.resolve(fileURLToPath(new URL('.', import.meta.url)))

export const name = 'agent-bridge'

/** 只依赖工具注册表；其余服务（credentials / sessionController / agents）按需懒取。 */
export const inject = ['tools']

const TOKEN_ENV_NAMES = ['NOTION_API_TOKEN', 'NOTION_TOKEN']

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

function resolveDir(value, fallback) {
  if (typeof value === 'string' && value.trim()) return path.resolve(value.trim())
  return path.resolve(fallback)
}

/** 写 <dataDir>/logs/plugin.log 的 logger；任何失败都不影响插件。 */
function makeLogger(ctx, dataDir) {
  const logFile = path.join(dataDir, 'logs', 'plugin.log')
  let ready = null
  const append = (line) => {
    try {
      if (ready === null) ready = fs.mkdir(path.dirname(logFile), { recursive: true })
      void ready
        .then(() => fs.appendFile(logFile, `${line}\n`, 'utf8'))
        .catch(() => {})
    } catch {
      /* ignore */
    }
  }
  return (message) => {
    const line = `${new Date().toISOString()} ${message}`
    append(line)
    try {
      const logger = ctx.get && ctx.get('logger')
      if (logger && typeof logger.info === 'function') {
        logger.info(`[agent-bridge] ${message}`)
        return
      }
    } catch {
      /* fall through */
    }
    try {
      console.log(`[agent-bridge] ${message}`)
    } catch {
      /* ignore */
    }
  }
}

/** 默认 dataDir：优先跟随「当前工作区」，否则落在用户目录。 */
function defaultDataDir(ctx) {
  try {
    const workingDirectory = ctx.get && ctx.get('workingDirectory')
    if (workingDirectory && typeof workingDirectory.defaultDirectory === 'string' && workingDirectory.defaultDirectory) {
      return path.join(workingDirectory.defaultDirectory, '.agent-bridge')
    }
  } catch {
    /* ignore */
  }
  return path.join(os.homedir(), '.dsh-agent-bridge')
}

/**
 * Notion token 的解析顺序（SPEC §7.1：用 DSH 凭据机制，不写配置文件）：
 *   1. config.notion.token —— 仅供测试/临时覆盖，README 不建议长期使用；
 *   2. 环境变量 NOTION_API_TOKEN / NOTION_TOKEN；
 *   3. DSH 凭据服务里的同名引用；
 *   4. <dataDir>/notion-token.txt（用 bin/bridge-cli.mjs set-token 写入，权限收紧）。
 * 每次同步重新解析，轮换 token 不需要重启。
 */
function makeTokenResolver({ ctx, config, dataDir, log }) {
  const cfgNotion = config.notion && typeof config.notion === 'object' ? config.notion : {}
  const tokenFile = resolveDir(cfgNotion.tokenFile, path.join(dataDir, 'notion-token.txt'))
  const inspectable = typeof cfgNotion.tokenFile === 'string' && cfgNotion.tokenFile.trim()
    ? path.resolve(cfgNotion.tokenFile.trim())
    : tokenFile
  return async function resolveNotionToken() {
    if (typeof cfgNotion.token === 'string' && cfgNotion.token.trim()) {
      return { token: cfgNotion.token.trim(), source: 'config' }
    }
    for (const envName of TOKEN_ENV_NAMES) {
      const value = process.env[envName]
      if (typeof value === 'string' && value.trim()) return { token: value.trim(), source: `env:${envName}` }
    }
    try {
      const credentials = ctx.get && ctx.get('credentials')
      if (credentials && typeof credentials.resolve === 'function') {
        const hit = await credentials.resolve('NOTION_API_TOKEN')
        if (hit && typeof hit.value === 'string' && hit.value.trim()) {
          return { token: hit.value.trim(), source: `credentials:${hit.source || 'stored'}` }
        }
      }
    } catch (error) {
      log(`读取凭据服务失败（不影响其他来源）：${messageOf(error)}`)
    }
    try {
      const raw = await fs.readFile(inspectable, 'utf8')
      const value = raw.trim()
      if (value) return { token: value, source: 'file' }
    } catch {
      /* 没有就是没有 */
    }
    return null
  }
}

/**
 * Notion databaseId 的解析顺序（省掉手改 YAML）：
 *   1. config.notion.databaseId；
 *   2. 环境变量 NOTION_DATABASE_ID / NOTION_AGENT_TASKS_DB；
 *   3. <dataDir>/notion-database.txt（bin/notion-setup.mjs 成功后自动写）。
 * 每次装配 Notion 后端时重新读，所以跑完 setup 脚本后不用改配置。
 */
function makeDatabaseIdResolver({ config, dataDir }) {
  const cfgNotion = config.notion && typeof config.notion === 'object' ? config.notion : {}
  const file = resolveDir(cfgNotion.databaseFile, path.join(dataDir, 'notion-database.txt'))
  return async function resolveNotionDatabaseId() {
    if (typeof cfgNotion.databaseId === 'string' && cfgNotion.databaseId.trim()) {
      return { id: cfgNotion.databaseId.trim(), source: 'config' }
    }
    for (const envName of ['NOTION_DATABASE_ID', 'NOTION_AGENT_TASKS_DB']) {
      const value = process.env[envName]
      if (typeof value === 'string' && value.trim()) return { id: value.trim(), source: `env:${envName}` }
    }
    try {
      const raw = await fs.readFile(file, 'utf8')
      const id = raw.trim().split(/\s+/)[0]
      if (id) return { id, source: 'file' }
    } catch {
      /* 没有就是没有 */
    }
    return null
  }
}

export function apply(ctx, config = {}) {
  const cfg = config && typeof config === 'object' ? config : {}
  const dataDir = resolveDir(cfg.dataDir, defaultDataDir(ctx))
  const log = makeLogger(ctx, dataDir)

  const store = createStore({ dataDir, log, backend: 'auto' })
  const resolveNotionToken = makeTokenResolver({ ctx, config: cfg, dataDir, log })
  const resolveDatabaseId = makeDatabaseIdResolver({ config: cfg, dataDir })
  const transportStack = createTransportStack({ config: cfg, dataDir, log, resolveNotionToken, resolveDatabaseId })
  const dispatcher = createDispatcher({ ctx, config: cfg, log })
  const actions = createActions({ transportStack, store, config: cfg, log, dispatcher })
  const poller = createPoller({
    runOnce: async () => {
      await ready()
      return actions.syncPass({ reason: 'poll' })
    },
    store,
    log,
    config: { ...(cfg.poll && typeof cfg.poll === 'object' ? cfg.poll : {}) },
  })
  actions.bindPoller(poller)

  let bootPromise = null
  function ready() {
    if (!bootPromise) {
      bootPromise = (async () => {
        await store.load()
        log(`Agent Bridge 就绪：data=${dataDir} backend=${transportStack.describe().wanted}`)
        return store
      })()
      bootPromise.catch((error) => log(`Agent Bridge 初始化失败：${messageOf(error)}`))
    }
    return bootPromise
  }
  void ready()

  /** 所有动作先等 store 就绪；工具层拿到的是同一份实现。 */
  const gate = (fn) => async (...args) => {
    await ready()
    return fn(...args)
  }
  const gatedActions = {
    status: gate(actions.status),
    inbox: gate(actions.inbox),
    accept: gate(actions.accept),
    report: gate(actions.report),
    reply: gate(actions.reply),
    submitReview: gate(actions.submitReview),
    applyFeedback: gate(actions.applyFeedback),
    complete: gate(actions.complete),
    cancel: gate(actions.cancel),
    sync: gate(actions.sync),
    syncPass: gate(actions.syncPass),
    resolveTask: gate(actions.resolveTask),
    queryRemote: gate(actions.queryRemote),
  }

  // ---- 模型工具 -----------------------------------------------------------
  registerTools(ctx, { actions: gatedActions, log })

  // ---- 后台轮询 -----------------------------------------------------------
  ctx.effect(() => {
    let started = false
    void ready()
      .then(() => {
        poller.start()
        started = true
      })
      .catch(() => {})
    return () => {
      if (started || true) poller.stop()
    }
  })

  // ---- 每次 prompt 注入一行状态（有新任务时才出现） ------------------------
  try {
    const systemPrompt = ctx.get && ctx.get('systemPrompt')
    if (systemPrompt && typeof systemPrompt.context === 'function') {
      ctx.effect(() =>
        systemPrompt.context({
          name: 'agent-bridge',
          order: 130,
          text: () => {
            try {
              if (!bootPromise) return ''
              const snapshot = store.snapshot()
              const readyCount = snapshot.byStatus.Ready || 0
              const feedbackCount = snapshot.byStatus['Changes Requested'] || 0
              if (!readyCount && !feedbackCount) return ''
              const bits = []
              if (readyCount) bits.push(`${readyCount} 个待领取`)
              if (feedbackCount) bits.push(`${feedbackCount} 个待返工`)
              return `Agent Bridge：${bits.join(' · ')}（用 bridge_inbox 查看，bridge_sync 立刻同步）`
            } catch {
              return ''
            }
          },
        })
      )
    }
  } catch (error) {
    log(`systemPrompt 注入失败（不影响其余功能）：${messageOf(error)}`)
  }

  log(`插件已加载：dataDir=${dataDir} poll=${poller.enabled ? 'on' : 'off'} dispatch=${dispatcher.enabled ? 'on' : 'off'}`)
}

// 数据布局（排障时看这里）：<dataDir>/state.json 执行状态镜像、journal.jsonl 审计、
// logs/plugin.log 运行日志、notion-token.txt 本地 token、local-backend.json 离线后端。
//
// 注意：本文件只导出具名 `name` / `inject` / `apply` 三种形式，不要再加 default 导出
// ——Host 插件入口「要么 apply 形式、要么 default 服务类」，混用会让加载器认错。
