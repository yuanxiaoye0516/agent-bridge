#!/usr/bin/env node
/**
 * notion-setup —— 在 Notion 里一次性创建 Agent Bridge 的 `Agent Tasks` 数据库。
 *
 * 用法：
 *   1. 在 Notion 里新建一个普通页面，命名「Agent Bridge」；
 *   2. 页面右上角 Share → 邀请你的 integration（把页面分享给它）；
 *   3. 运行：
 *
 *      set NOTION_API_TOKEN=secret_xxx
 *      node bin/notion-setup.mjs --parent <page-id 或页面 URL>
 *
 *      或者直接传 token：
 *      node bin/notion-setup.mjs --token secret_xxx --parent <page-id>
 *
 *   可选参数：
 *      --database-title "Agent Tasks"   数据库标题（默认 Agent Tasks）
 *      --json                           输出机器可读 JSON（失败时也输出，便于脚本解析）
 *      --verbose                        打印客户端请求日志（token 已脱敏）
 *      --help                           显示帮助
 *
 * 成功后会打印 database_id，把它填进插件配置的 config.databaseId。
 * 注意：任务消息走 Notion 评论（comments）通道；如果你的 integration 在
 * Developer portal 里有「Read comments / Insert comments」能力开关，记得打开，
 * 否则 listMessages/appendMessage 会收到 403。
 *
 * 本脚本不会打印 token，也不会把 token 写进任何文件。
 */

import path from 'node:path'
import { promises as fs } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { BridgeError, asBridgeError } from '../lib/errors.mjs'
import { createNotionClient } from '../lib/notion-client.mjs'
import { AGENT_TASKS_PROPERTIES } from '../lib/notion-schema.mjs'

/** 本包目录；默认数据目录与插件一致（<pkg>/data）。 */
const SELF_DIR = path.resolve(fileURLToPath(new URL('..', import.meta.url)))

/**
 * 数据目录：优先 --data，其次插件默认的 <pkg>/data。
 * 成功后会在这里写 notion-database.txt，插件启动时自动读取（省掉手改 YAML）。
 */
function resolveDataDir(value) {
  return path.resolve(typeof value === 'string' && value.trim() ? value.trim() : path.join(SELF_DIR, 'data'))
}

function printHelp() {
  process.stdout.write(
    [
      '用法：node bin/notion-setup.mjs --parent <page-id> [--token <token>] [--database-title <标题>] [--data <数据目录>] [--json] [--verbose]',
      '',
      '  --token            Notion integration token；也可用环境变量 NOTION_API_TOKEN，或先用 bridge-cli set-token 写入本地',
      '  --parent           必填：数据库的父页面 id 或页面 URL（该页面必须分享给 integration）',
      '  --database-title   数据库标题，默认 "Agent Tasks"',
      '  --data             插件数据目录，默认 <本包>/data；成功后把 database id 写这里',
      '  --base-url         仅联调用：覆盖 Notion API 基址（默认 https://api.notion.com/v1）',
      '  --json             输出机器可读 JSON',
      '  --verbose          打印请求日志（token 会脱敏成 Bearer ***）',
      '  --help             显示本帮助',
      '',
      '步骤：Notion 新建页面「Agent Bridge」→ Share → 邀请 integration → 运行本脚本。',
    ].join('\n') + '\n',
  )
}

function parseArgs(argv) {
  const args = { token: '', parent: '', databaseTitle: 'Agent Tasks', json: false, verbose: false, help: false, data: '', baseUrl: '' }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--help' || arg === '-h') {
      args.help = true
      continue
    }
    if (arg === '--json') {
      args.json = true
      continue
    }
    if (arg === '--verbose') {
      args.verbose = true
      continue
    }
    if (arg === '--token' || arg === '--parent' || arg === '--database-title' || arg === '--database' || arg === '--data' || arg === '--base-url') {
      const value = argv[index + 1]
      if (value === undefined || value.startsWith('--')) {
        throw new BridgeError('INVALID_ARGUMENT', `${arg} 需要一个参数值`)
      }
      index += 1
      if (arg === '--token') args.token = value
      else if (arg === '--parent') args.parent = value
      else if (arg === '--data') args.data = value
      else if (arg === '--base-url') args.baseUrl = value
      else args.databaseTitle = value
      continue
    }
    if (arg.startsWith('--token=')) args.token = arg.slice('--token='.length)
    else if (arg.startsWith('--parent=')) args.parent = arg.slice('--parent='.length)
    else if (arg.startsWith('--database-title=')) args.databaseTitle = arg.slice('--database-title='.length)
    else if (arg.startsWith('--data=')) args.data = arg.slice('--data='.length)
    else if (arg.startsWith('--base-url=')) args.baseUrl = arg.slice('--base-url='.length)
    else throw new BridgeError('INVALID_ARGUMENT', `无法识别的参数：${arg}`)
  }
  return args
}

/** Notion id 可能来自 URL、带连字符或裸 32 位 hex；统一成标准小写 UUID。 */
function normalizeNotionId(raw) {
  const text = String(raw === undefined || raw === null ? '' : raw).trim()
  if (text === '') return ''
  const hex = text.replace(/-/g, '').toLowerCase()
  if (/^[0-9a-f]{32}$/.test(hex)) {
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
  }
  const tail = text.match(/([0-9a-fA-F]{32})(?:[?#].*)?$/)
  if (tail) return normalizeNotionId(tail[1])
  return text
}

function hintForError(error) {
  const bridgeError = asBridgeError(error)
  const detail = bridgeError.detail || {}
  if (bridgeError.code === 'NOT_CONFIGURED') {
    return '先设置环境变量 NOTION_API_TOKEN，或用 --token 传 integration token（不要写进代码或提交到仓库）。'
  }
  if (bridgeError.code === 'AUTH_FAILED') {
    return 'token 无效，或 integration 没有被添加进这个 workspace。检查 --token / NOTION_API_TOKEN 是否正确。'
  }
  if (bridgeError.code === 'NOT_FOUND') {
    return '父页面不存在，或者没有分享给 integration。在 Notion 里打开页面 → 右上角 Share → 邀请你的 integration，再重试。'
  }
  if (bridgeError.code === 'INVALID_ARGUMENT' && detail.status === 409) {
    return '同一父页面下已有同名数据库（Notion 返回 409）。加 --json 看已有 database 的 id，或换一个 --database-title。'
  }
  if (bridgeError.code === 'INVALID_ARGUMENT') {
    if (detail.status === undefined) {
      return '参数有误：检查命令写法（--parent 需要页面 id 或页面 URL，例如 --parent 1a2b3c4d5e6f...）。'
    }
    return `请求被 Notion 拒绝（HTTP ${detail.status}）：${bridgeError.message}。确认 --parent 是一个普通页面（不是数据库页），且 integration 有编辑权限。`
  }
  if (bridgeError.code === 'RATE_LIMITED') {
    return '被 Notion 限流了，等一会儿再重试。'
  }
  if (bridgeError.code === 'NETWORK') {
    return '网络问题（或请求超时），检查网络后重试。'
  }
  if (bridgeError.code === 'SERVER') {
    return 'Notion 服务端错误，稍后重试。'
  }
  return `未预期的错误：${bridgeError.code}`
}

function emitJson(payload) {
  process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`)
}

async function main() {
  let args
  try {
    args = parseArgs(process.argv.slice(2))
  } catch (error) {
    const bridgeError = asBridgeError(error)
    process.stderr.write(`${bridgeError.message}\n\n`)
    printHelp()
    process.exitCode = 1
    return
  }
  if (args.help) {
    printHelp()
    return
  }

  const dataDir = resolveDataDir(args.data)
  const tokenFile = path.join(dataDir, 'notion-token.txt')
  const databaseFile = path.join(dataDir, 'notion-database.txt')
  // token 来源：--token > 环境变量 > 本机凭据文件（bridge-cli set-token 写的那个）
  let token = (args.token || process.env.NOTION_API_TOKEN || '').trim()
  if (token === '') {
    try {
      token = (await fs.readFile(tokenFile, 'utf8')).trim()
    } catch {
      /* 没有就是没有 */
    }
  }
  const parentPageId = normalizeNotionId(args.parent)
  const databaseTitle = (args.databaseTitle || 'Agent Tasks').trim()
  const json = args.json

  const fail = (error) => {
    const bridgeError = asBridgeError(error)
    const hint = hintForError(bridgeError)
    if (json) {
      emitJson({ ok: false, code: bridgeError.code, message: bridgeError.message, hint })
    } else {
      process.stderr.write(`✗ 创建 Agent Tasks 数据库失败：${bridgeError.message}\n→ ${hint}\n`)
    }
    process.exitCode = 1
  }

  if (token === '') {
    fail(
      new BridgeError(
        'NOT_CONFIGURED',
        `缺少 Notion API token（用 --token 传、设环境变量 NOTION_API_TOKEN，或先跑 \`node bin/bridge-cli.mjs set-token\` 写入 ${tokenFile}）`,
      ),
    )
    return
  }
  if (parentPageId === '') {
    fail(new BridgeError('INVALID_ARGUMENT', '缺少 --parent（父页面 id 或页面 URL；该页面必须先 Share 给 integration）'))
    return
  }

  const client = createNotionClient({
    token,
    // 仅用于本地假服务器/代理联调；正常不传，走 https://api.notion.com/v1
    ...(args.baseUrl.trim() ? { baseUrl: args.baseUrl.trim() } : {}),
    logger: args.verbose
      ? (line) => {
          process.stderr.write(`[notion-client] ${line}\n`)
        }
      : undefined,
  })

  try {
    const database = await client.createDatabase({
      parent: { type: 'page_id', page_id: parentPageId },
      title: [{ type: 'text', text: { content: databaseTitle } }],
      properties: AGENT_TASKS_PROPERTIES,
    })
    const databaseId = database && typeof database.id === 'string' ? database.id : ''
    if (databaseId === '') {
      throw new BridgeError('CONTRACT_INVALID', 'Notion 没有返回 database id')
    }
    const url =
      typeof database.url === 'string' && database.url !== ''
        ? database.url
        : `https://www.notion.so/${databaseId.replace(/-/g, '')}`

    // 把 database id 写进本地文件：插件启动时会读它，不需要手改 cordis.patch.yml。
    let savedTo = ''
    try {
      await fs.mkdir(dataDir, { recursive: true })
      await fs.writeFile(databaseFile, `${databaseId}\n`, 'utf8')
      savedTo = databaseFile
    } catch (error) {
      process.stderr.write(`提示：database id 没能写进 ${databaseFile}（${asBridgeError(error).message}），请手填到 config.notion.databaseId。\n`)
    }

    if (json) {
      emitJson({ ok: true, databaseId, url, title: databaseTitle, parentPageId, savedTo })
    } else {
      process.stdout.write(
        [
          `✓ 已在页面 ${parentPageId} 下创建数据库「${databaseTitle}」`,
          `database_id: ${databaseId}`,
          `database url: ${url}`,
          savedTo ? `已写入: ${savedTo}（插件启动时自动读取，不用手改 YAML）` : '把 database_id 填进插件 config.notion.databaseId。',
          '',
          '接下来：重启 DSH → 新会话里问 `bridge_status`，期望看到「后端：notion（可用）」。',
          '另确认 integration 打开了评论读写能力（消息通道走 comments API）。',
        ].join('\n') + '\n',
      )
    }
  } catch (error) {
    fail(error)
  }
}

main().catch((error) => {
  const bridgeError = asBridgeError(error)
  process.stderr.write(`✗ ${bridgeError.message}\n`)
  process.exitCode = 1
})
