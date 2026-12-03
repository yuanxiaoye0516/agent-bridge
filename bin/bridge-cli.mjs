#!/usr/bin/env node
/**
 * bridge-cli —— 不依赖 DSH 运行时的运维与自测入口。
 *
 * 用法（在 agent_bridge 目录下）：
 *
 *   node bin/bridge-cli.mjs status                # 读本地 state.json，看插件记了什么
 *   node bin/bridge-cli.mjs health                # 检查后端（本地/Notion）是否可用
 *   node bin/bridge-cli.mjs set-token             # 从标准输入读 Notion token 写进 <data>/notion-token.txt
 *   node bin/bridge-cli.mjs set-token --token xxx # 直接传（会进 shell 历史，不推荐）
 *   node bin/bridge-cli.mjs clear-token
 *   node bin/bridge-cli.mjs doctor                # 一次性检查 token / databaseId / 连通性 / schema / 评论通道
 *   node bin/bridge-cli.mjs review-authors <任务>  # 列出任务评论的真实 Notion 作者 id（配置允许列表用）
 *   node bin/bridge-cli.mjs inspect-task <任务>    # 只读看任务状态 + 通信（含作者/通道），真实三方测试取证用
 *   node bin/bridge-cli.mjs dispatch-state <任务>  # 看本地派发状态（sessionId / 尝试次数 / 是否不确定）
 *   node bin/bridge-cli.mjs tail-journal -n 20    # 看审计日志尾部
 *   node bin/bridge-cli.mjs reset-local           # 清空本地离线后端（只动 local-backend.json）
 *
 *   模拟 GPT 侧（离线跑 T1–T10 用）：
 *   node bin/bridge-cli.mjs as-gpt create --title "检查 xxx" --set-ready
 *   node bin/bridge-cli.mjs as-gpt list
 *   node bin/bridge-cli.mjs as-gpt approve <任务引用>
 *   node bin/bridge-cli.mjs as-gpt request-changes <任务引用> --content "第 2 点要补测试"
 *   node bin/bridge-cli.mjs as-gpt messages <任务引用>
 *
 * 全局参数：--data <目录>（默认 <本包>/data）、--backend local|notion、--json
 */

import path from 'node:path'
import { promises as fs } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { createLocalTransport } from '../lib/local-transport.mjs'
import { BridgeError, asBridgeError } from '../lib/errors.mjs'

const SELF_DIR = path.resolve(fileURLToPath(new URL('..', import.meta.url)))

/** 极简参数解析：`--key value` / `--flag` / 位置参数。 */
function parseArgs(argv) {
  const args = { _: [] }
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (token.startsWith('--')) {
      const key = token.slice(2)
      const next = argv[index + 1]
      if (next !== undefined && !next.startsWith('--')) {
        args[key] = next
        index += 1
      } else {
        args[key] = true
      }
    } else {
      args._.push(token)
    }
  }
  return args
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

function out(text) {
  process.stdout.write(`${text}\n`)
}

function fail(text, code = 1) {
  process.stderr.write(`${text}\n`)
  process.exitCode = code
}

async function readStdin() {
  const chunks = []
  for await (const chunk of process.stdin) chunks.push(chunk)
  return Buffer.concat(chunks).toString('utf8')
}

const SECTION_KEYS = ['brief', 'context', 'constraints', 'acceptance', 'executionLog', 'deliverables', 'review', 'finalResult']

function sectionsFrom(args) {
  const sections = {}
  for (const key of SECTION_KEYS) {
    const flag = key === 'acceptance' ? 'acceptance' : key
    if (typeof args[flag] === 'string') sections[key] = args[flag]
  }
  if (typeof args.brief === 'string') sections.brief = args.brief
  return sections
}

async function main() {
  const argv = process.argv.slice(2)
  const args = parseArgs(argv)
  const command = args._.shift() || 'status'
  const sub = args._.shift() || ''
  const dataDir = path.resolve(typeof args.data === 'string' ? args.data : path.join(SELF_DIR, 'data'))
  const json = args.json === true

  await fs.mkdir(dataDir, { recursive: true })

  const local = createLocalTransport({ dataDir, log: () => {} })

  function emit(payload, text) {
    if (json) out(JSON.stringify(payload, null, 2))
    else out(text)
  }

  switch (command) {
    case 'status': {
      let state = null
      try {
        state = JSON.parse(await fs.readFile(path.join(dataDir, 'state.json'), 'utf8'))
      } catch {
        fail(`还没有 state.json（插件还没跑过？）路径：${path.join(dataDir, 'state.json')}`)
        return
      }
      const tasks = Object.values(state.tasks || {})
      const byStatus = {}
      for (const task of tasks) byStatus[task.status] = (byStatus[task.status] || 0) + 1
      const lines = [
        `dataDir: ${dataDir}`,
        `backend: ${state.backend || '?'}`,
        `任务镜像: ${tasks.length} 个`,
        `最近同步: ${state.lastSyncAt || '从未'}`,
      ]
      if (Object.keys(byStatus).length) lines.push(`状态分布: ${Object.entries(byStatus).map(([k, v]) => `${k}=${v}`).join(' ')}`)
      if (state.backoff && state.backoff.attempt) lines.push(`退避: 连续失败 ${state.backoff.attempt} 次，下次 ${state.backoff.nextAt}`)
      if (state.lastError) lines.push(`最后错误: ${state.lastError}`)
      const active = tasks.filter((task) => ['Accepted', 'In Progress', 'Blocked', 'Changes Requested'].includes(task.status))
      if (active.length) {
        lines.push('', '进行中：')
        for (const task of active) lines.push(`- ${task.status} · ${task.taskId || task.id}「${task.title}」${task.sessionId ? ` 会话=${task.sessionId}` : ''}${task.lastError ? ` 错误=${task.lastError}` : ''}`)
      }
      emit({ dataDir, state }, lines.join('\n'))
      return
    }

    case 'health': {
      const localHealth = await local.health()
      const lines = [`本地后端: ${localHealth.ok ? '✅' : '❌'} ${localHealth.detail}`]
      const token = await readTokenFile(dataDir)
      lines.push(`Notion token: ${token ? `已配置（${path.join(dataDir, 'notion-token.txt')}）` : '未配置（用 set-token 写入，或设环境变量 NOTION_API_TOKEN）'}`)
      if (token) {
        const databaseId = typeof args.database === 'string' ? args.database : process.env.NOTION_DATABASE_ID || ''
        if (!databaseId) {
          lines.push('Notion 数据库: 未提供（--database 或 NOTION_DATABASE_ID），跳过连通性检查')
        } else {
          try {
            const { createNotionTransport } = await import('../lib/notion-transport.mjs')
            const notion = createNotionTransport({ token, databaseId })
            const health = await notion.health()
            lines.push(`Notion: ${health.ok ? '✅' : '❌'} ${health.detail}`)
          } catch (error) {
            lines.push(`Notion: ❌ ${messageOf(error)}`)
          }
        }
      }
      emit({ localHealth, tokenConfigured: Boolean(token) }, lines.join('\n'))
      return
    }

    case 'set-token': {
      let token = typeof args.token === 'string' ? args.token.trim() : ''
      if (!token) {
        // 注意：管道输入时 Node 里 process.stdin.isTTY 是 undefined，不是 false。
        // 只有明确处在终端（isTTY === true）且没给 --stdin 时才不去读管道。
        const canReadPipe = process.stdin.isTTY !== true || args.stdin === true
        if (canReadPipe) {
          token = (await readStdin()).trim()
        }
      }
      if (!token) {
        fail('没有拿到 token。用法：\n  node bin/bridge-cli.mjs set-token        （然后粘贴 token，Ctrl+Z 回车）\n  node bin/bridge-cli.mjs set-token --token ntn_xxx')
        return
      }
      if (!/^(ntn_|secret_)[A-Za-z0-9]{10,}$/.test(token)) {
        out('提示：这个 token 看起来不像 Notion integration token（通常以 ntn_ 或 secret_ 开头）。仍然写入，若连不上请确认。')
      }
      const file = path.join(dataDir, 'notion-token.txt')
      await fs.writeFile(file, `${token}\n`, { encoding: 'utf8', mode: 0o600 })
      out(`已写入 ${file}\n注意：不要把这个文件提交到 git，也不要粘贴到聊天里。`)
      return
    }

    case 'clear-token': {
      const file = path.join(dataDir, 'notion-token.txt')
      await fs.unlink(file).catch(() => {})
      out(`已删除 ${file}`)
      return
    }

    case 'tail-journal': {
      const count = Math.max(1, Number(args.n || args._[0] || 20))
      const file = path.join(dataDir, 'journal.jsonl')
      let text = ''
      try {
        text = await fs.readFile(file, 'utf8')
      } catch {
        fail(`没有 journal.jsonl：${file}`)
        return
      }
      const lines = text.split(/\r?\n/).filter(Boolean).slice(-count)
      out(lines.join('\n'))
      return
    }

    case 'reset-local': {
      if (args.yes !== true) {
        fail('这是破坏性操作：会清空本地离线后端里的任务与消息。确认请加 --yes')
        return
      }
      await local.reset()
      out(`已清空本地离线后端：${local.file}`)
      return
    }

    case 'doctor': {
      // 一次性把所有「装没装对」的检查跑完：token / databaseId / 连通性 / schema / 评论通道。
      const token = await readTokenFile(dataDir)
      const tokenSource = process.env.NOTION_API_TOKEN && process.env.NOTION_API_TOKEN.trim() ? 'env:NOTION_API_TOKEN' : token ? `file:${path.join(dataDir, 'notion-token.txt')}` : 'none'
      const resolved = await readDatabaseInfo(dataDir, args)
      const baseUrl = typeof args['base-url'] === 'string' ? args['base-url'] : process.env.NOTION_BASE_URL || ''
      const workspace = typeof args.workspace === 'string' ? args.workspace : ''
      const reviewTrust = await readReviewTrustFromPatch()
      const { runDoctor } = await import('../lib/doctor.mjs')
      const result = await runDoctor({
        token,
        tokenSource,
        databaseId: resolved.id,
        databaseSource: resolved.source,
        baseUrl,
        dataDir,
        config: {
          ...(workspace ? { dispatch: { enabled: true, workspace } } : {}),
          ...(reviewTrust ? { reviewTrust } : {}),
        },
      })
      if (json) out(JSON.stringify(result, null, 2))
      else out(result.text)
      if (!result.ok) process.exitCode = 1
      return
    }

    case 'as-gpt': {
      const result = await runAsGpt({ sub, args, local })
      emit(result.payload || {}, result.text)
      return
    }

    case 'review-authors': {
      const transport = await openNotion(dataDir, args)
      const target = await findRemoteTask(transport, args._[0] || sub)
      const messages = await transport.listMessages(target.id, { limit: 100 })
      const counts = new Map()
      for (const message of messages) {
        const id = message.author && message.author.id ? message.author.id : '(无作者)'
        const bucket = counts.get(id) || { count: 0, samples: [] }
        bucket.count += 1
        if (bucket.samples.length < 3) bucket.samples.push(`${message.type} ${message.from}→${message.to}`)
        counts.set(id, bucket)
      }
      const lines = [`任务 ${target.taskId || target.id} 的评论作者（平台 created_by）：`]
      if (!counts.size) lines.push('（还没有评论）')
      for (const [id, bucket] of counts) lines.push(`- ${id} · ${bucket.count} 条 · 样本：${bucket.samples.join('；')}`)
      lines.push('', '把允许作为审核人的作者 id 填进 cordis.patch.yml 的 reviewTrust.allowedAuthorIds。')
      emit({ taskId: target.taskId, id: target.id, authors: [...counts.keys()] }, lines.join('\n'))
      return
    }

    case 'inspect-task': {
      const transport = await openNotion(dataDir, args)
      const target = await findRemoteTask(transport, args._[0] || sub)
      const messages = await transport.listMessages(target.id, { limit: 100 })
      const lines = [
        `任务：${target.taskId || target.id}「${target.title}」`,
        `状态：${target.status}　Assigned To：${target.assignedTo}　Created By：${target.createdBy}`,
        `remote id：${target.id}`,
        `结果摘要：${target.resultSummary || '（空）'}`,
        '',
        `通信（${messages.length} 条；作者 = 平台 created_by，from 只是正文声明）：`,
      ]
      for (const message of messages) {
        const author = message.author && message.author.id ? message.author.id : '(无)'
        const channel = message.channel || '?'
        lines.push(`- ${message.at} ${message.type} from=${message.from}→${message.to} · 作者=${author} · 通道=${channel}`)
        lines.push(`  ${String(message.content || '').split('\n').slice(0, 2).join(' / ').slice(0, 240)}`)
      }
      emit({ task: target, messages }, lines.join('\n'))
      return
    }

    case 'dispatch-state': {
      let state = null
      try {
        state = JSON.parse(await fs.readFile(path.join(dataDir, 'state.json'), 'utf8'))
      } catch {
        fail(`还没有 state.json：${path.join(dataDir, 'state.json')}`)
        return
      }
      const ref = String(args._[0] || sub || '').trim().toLowerCase()
      const tasks = Object.values(state.tasks || {})
      const matched = tasks.find((task) => String(task.taskId || '').toLowerCase() === ref)
        || tasks.find((task) => String(task.id).toLowerCase().startsWith(ref) && ref)
        || tasks.find((task) => String(task.title || '').toLowerCase().includes(ref) && ref)
      if (!matched) {
        fail(`本地状态里找不到任务「${args._[0] || sub}」`)
        return
      }
      const lines = [
        `任务：${matched.taskId || matched.id}「${matched.title}」`,
        `本地状态：${matched.status}　远程 revision：${matched.remoteRevision || '?'}`,
        `领取：${matched.claimedAt || '未领取'}　会话：${matched.sessionId || '无'}`,
        `派发尝试：${matched.dispatchAttempts || 0} 次　最近：${matched.dispatchAttemptedAt || '从未'}`,
        `结果不确定：${matched.dispatchUncertain === true ? '是（不会自动重派，需人工核对会话）' : '否'}`,
        `最近派发错误：${matched.dispatchLastError || '无'}`,
      ]
      emit({ task: matched }, lines.join('\n'))
      return
    }

    default:
      fail(`未知命令：${command}\n可用：status / health / doctor / set-token / clear-token / tail-journal / reset-local / as-gpt / review-authors / inspect-task / dispatch-state`)
  }
}

async function readTokenFile(dataDir) {
  if (process.env.NOTION_API_TOKEN && process.env.NOTION_API_TOKEN.trim()) return process.env.NOTION_API_TOKEN.trim()
  try {
    const raw = await fs.readFile(path.join(dataDir, 'notion-token.txt'), 'utf8')
    return raw.trim() || ''
  } catch {
    return ''
  }
}

/** database id 来源：--database > 环境变量 > data/notion-database.txt（notion-setup 写的）。 */
async function readDatabaseInfo(dataDir, args = {}) {
  const fromArg = typeof args.database === 'string' ? args.database.trim() : ''
  if (fromArg) return { id: fromArg, source: '--database' }
  for (const envName of ['NOTION_DATABASE_ID', 'NOTION_AGENT_TASKS_DB']) {
    const value = process.env[envName]
    if (typeof value === 'string' && value.trim()) return { id: value.trim(), source: `env:${envName}` }
  }
  try {
    const raw = await fs.readFile(path.join(dataDir, 'notion-database.txt'), 'utf8')
    const id = raw.trim().split(/\s+/)[0] || ''
    if (id) return { id, source: 'file:notion-database.txt' }
  } catch {
    /* 没有就是没有 */
  }
  return { id: '', source: 'none' }
}

/** 从包内的 cordis.patch.yml 读 reviewTrust（doctor 用；不引入 YAML 依赖）。 */
async function readReviewTrustFromPatch() {
  try {
    const text = await fs.readFile(path.join(SELF_DIR, 'cordis.patch.yml'), 'utf8')
    const lines = text.split(/\r?\n/)
    const start = lines.findIndex((line) => /^\s*reviewTrust:\s*$/.test(line))
    if (start < 0) return null
    const ids = []
    let enforce
    for (let index = start + 1; index < lines.length; index += 1) {
      const line = lines[index]
      if (line.trim() === '') continue
      if (/^\S/.test(line)) break // 下一个顶层键
      if (/^\s*enforce:\s*false/.test(line)) enforce = false
      const match = line.match(/^\s*-\s*'?([0-9a-fA-F-]{20,})'?\s*$/)
      if (match) ids.push(match[1])
    }
    return { allowedAuthorIds: ids, ...(enforce === false ? { enforce: false } : {}) }
  } catch {
    return null
  }
}

/** 打开真实 Notion 后端（只读命令用）：token + databaseId 任一缺失都直接报错。 */
async function openNotion(dataDir, args = {}) {
  const token = await readTokenFile(dataDir)
  if (!token) {
    throw new BridgeError('NOT_CONFIGURED', '没有 Notion token：用 set-token 写入，或设 NOTION_API_TOKEN')
  }
  const resolved = await readDatabaseInfo(dataDir, args)
  if (!resolved.id) {
    throw new BridgeError('NOT_CONFIGURED', '没有 Agent Tasks 数据库 id：用 --database，或先跑 notion-setup')
  }
  const { createNotionTransport } = await import('../lib/notion-transport.mjs')
  return createNotionTransport({ token, databaseId: resolved.id })
}

const PAGE_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** 在远程任务里按 page id / Task ID / 前缀 / 标题找唯一任务。 */
async function findRemoteTask(transport, query) {
  const text = String(query || '').trim()
  if (!text) throw new BridgeError('INVALID_ARGUMENT', '需要一个任务引用（page id / Task ID / 标题片段）')
  if (PAGE_ID_RE.test(text)) {
    try {
      return await transport.getTask(text)
    } catch (error) {
      if (!error || error.code !== 'NOT_FOUND') throw error
    }
  }
  const rows = await transport.queryTasks({ limit: 100 })
  const lower = text.toLowerCase()
  const byTaskId = rows.filter((row) => String(row.taskId || '').toLowerCase() === lower)
  if (byTaskId.length === 1) return byTaskId[0]
  const byPrefix = rows.filter((row) => row.id.toLowerCase().startsWith(lower))
  if (byPrefix.length === 1) return byPrefix[0]
  const byTitle = rows.filter((row) => String(row.title || '').toLowerCase().includes(lower))
  if (byTitle.length === 1) return byTitle[0]
  if (byTaskId.length + byPrefix.length + byTitle.length > 1) {
    throw new BridgeError('INVALID_ARGUMENT', `「${text}」匹配到多个任务，请写更具体`)
  }
  throw new BridgeError('NOT_FOUND', `找不到任务「${text}」`)
}

/** 找到任务（Task ID / id 前缀 / 标题片段）。 */
async function findTask(local, query) {
  const text = String(query || '').trim()
  if (!text) throw new BridgeError('INVALID_ARGUMENT', '需要一个任务引用')
  try {
    return await local.getTask(text)
  } catch {
    /* fall through */
  }
  const rows = await local.queryTasks({ limit: 100 })
  const lowered = text.toLowerCase()
  const matched = rows.filter((row) => (row.taskId || '').toLowerCase() === lowered
    || row.id.toLowerCase().startsWith(lowered)
    || (row.title || '').toLowerCase().includes(lowered))
  if (matched.length === 1) return matched[0]
  if (!matched.length) throw new BridgeError('NOT_FOUND', `找不到任务「${text}」`)
  throw new BridgeError('INVALID_ARGUMENT', `「${text}」匹配到多个：${matched.map((row) => row.taskId || row.id).join('、')}`)
}

async function runAsGpt({ sub, args, local }) {
  switch (sub) {
    case 'create': {
      const task = await local.createTask({
        title: String(args.title || '未命名任务'),
        status: args['set-ready'] === true ? 'Ready' : String(args.status || 'Draft'),
        project: String(args.project || 'Agent Bridge'),
        assignedTo: String(args.assignTo || 'DSH'),
        createdBy: 'GPT',
        priority: String(args.priority || 'Normal'),
        riskLevel: String(args.risk || 'Low'),
        requiresApproval: args['requires-approval'] === true,
        sections: sectionsFrom(args),
      })
      return {
        payload: { task },
        text: `已创建任务 ${task.taskId}（${task.status}）id=${task.id}\n标题：${task.title}`,
      }
    }
    case 'list': {
      const rows = await local.queryTasks({ limit: 100 })
      const text = rows.length
        ? rows.map((row) => `- ${row.status} · ${row.taskId}「${row.title}」 id=${row.id}`).join('\n')
        : '（本地后端里没有任务）'
      return { payload: { tasks: rows }, text }
    }
    case 'approve': {
      const target = await findTask(local, args._[0])
      const updated = await local.updateTask(target.id, { status: 'Approved' })
      return { payload: { task: updated }, text: `已设为 Approved：${updated.taskId}` }
    }
    case 'request-changes': {
      const target = await findTask(local, args._[0])
      const content = String(args.content || '').trim() || '（GPT 未写具体意见）'
      await local.appendMessage(target.id, { type: 'REVIEW_FEEDBACK', from: 'GPT', to: 'DSH', content })
      const updated = await local.updateTask(target.id, { status: 'Changes Requested' })
      return { payload: { task: updated }, text: `已写入 REVIEW_FEEDBACK 并置为 Changes Requested：${updated.taskId}` }
    }
    case 'messages': {
      const target = await findTask(local, args._[0])
      const messages = await local.listMessages(target.id, { limit: 100 })
      const text = messages.length
        ? messages.map((item) => `[${item.at}] ${item.type} ${item.from}→${item.to}\n${item.content}`).join('\n\n')
        : '（没有消息）'
      return { payload: { messages }, text }
    }
    default:
      throw new BridgeError('INVALID_ARGUMENT', `as-gpt 子命令：create / list / approve / request-changes / messages，收到「${sub}」`)
  }
}

main().catch((error) => {
  const e = asBridgeError(error)
  fail(`${e.code}: ${e.message}`)
})
