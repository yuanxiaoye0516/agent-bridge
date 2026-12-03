#!/usr/bin/env node
/**
 * Gemini Agent Bridge 任务派发与汇报 CLI（对标 DSH 的 new_session 自动派发）。
 *
 * 常用命令：
 *   node gemini/bin/dispatch-task.mjs inbox
 *   node gemini/bin/dispatch-task.mjs dispatch <taskRef> [--model pro] [--no-claim] [--user-approved] [--dry-run] [--force]
 *   node gemini/bin/dispatch-task.mjs poll [--model pro] [--dry-run] [--max 3]
 *   node gemini/bin/dispatch-task.mjs status
 *   node gemini/bin/dispatch-task.mjs report <taskRef> --message "..." [--type PROGRESS] [--transition "In Progress"]
 *   node gemini/bin/dispatch-task.mjs submit-review <taskRef> --summary "..." [--deliverables-file path] [--artifacts-file path] [--log-file path]
 */

import path from 'node:path'
import { promises as fs } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { loadConfig, createAdapter } from '../mcp-server.mjs'
import { createAntigravityDispatcher, DEFAULT_MODEL } from '../lib/antigravity-dispatcher.mjs'
import { runContentSyncProbe } from '../lib/content-probe.mjs'

const SELF_PATH = path.resolve(fileURLToPath(import.meta.url))

function parseArgs(argv) {
  const positionals = []
  const flags = {}
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (!arg.startsWith('--')) {
      positionals.push(arg)
      continue
    }
    const key = arg.slice(2)
    const eq = key.indexOf('=')
    if (eq >= 0) {
      flags[key.slice(0, eq)] = key.slice(eq + 1)
    } else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
      flags[key] = argv[i + 1]
      i += 1
    } else {
      flags[key] = true
    }
  }
  return { positionals, flags }
}

function usage() {
  return [
    '用法：node gemini/bin/dispatch-task.mjs <command> [args] [options]',
    '',
    '命令：',
    '  inbox                                   列出 Assigned To=Gemini 任务及本地派发状态',
    '  dispatch <taskRef> [options]            领取(默认)并为单条任务创建独立 Antigravity 新对话',
    '    --model <pro|flash|flash_lite|id>     新对话模型（默认 pro）',
    '    --no-claim                            只创建新对话，不调用 claimTask',
    '    --user-approved                       Requires Approval=true 时显式确认',
    '    --force-high-risk                     允许派发 High 风险任务',
    '    --force                               忽略本地已派发记录强制新建',
    '    --dry-run                             只演练不写入 Notion 也不创建对话',
    '    --note "<text>"                       附带给新对话的补充说明',
    '  poll [--model pro] [--dry-run] [--max 3] [--no-content-probe] 扫描 Ready 任务并运行本地内容同步探测',
    '  content-probe                           仅执行本地 ChatGPT 内容档案探测（不联网 Notion）',
    '  status                                  查看已派发任务及其 Antigravity 对话实时 runState',
    '  report <taskRef> --message "<text>" [--type PROGRESS|BLOCKED|ERROR|DECISION_REQUEST] [--transition "In Progress"|"Blocked"]',
    '  submit-review <taskRef> --summary "<text>" [--deliverables-file <md>] [--artifacts-file <json>] [--log-file <md>]',
  ].join('\n')
}

async function main() {
  const { positionals, flags } = parseArgs(process.argv.slice(2))
  const cmd = String(positionals[0] || '').trim().toLowerCase()
  const jsonOut = flags.json === true || flags.json === 'true'

  if (!cmd || cmd === 'help' || flags.help) {
    process.stdout.write(`${usage()}\n`)
    return
  }

  if (cmd === 'content-probe') {
    const probeRes = await runContentSyncProbe({
      configPath: typeof flags.config === 'string' ? flags.config : '',
      checkListener: !flags['no-listener-check'],
    })
    process.stdout.write(`${JSON.stringify(probeRes, null, 2)}\n`)
    return
  }

  const config = await loadConfig()
  const adapter = await createAdapter(config)
  const dispatcher = createAntigravityDispatcher({
    adapter,
    dataDir: config.dataDir,
    model: typeof flags.model === 'string' && flags.model.trim() ? flags.model.trim() : DEFAULT_MODEL,
    cliPath: SELF_PATH,
  })

  if (cmd === 'inbox') {
    const statuses = typeof flags.statuses === 'string' && flags.statuses.trim()
      ? flags.statuses.split(',').map((s) => s.trim()).filter(Boolean)
      : undefined
    const tasks = await adapter.listTasks({ statuses, limit: 50 })
    const state = await dispatcher.store.load()
    const enriched = tasks.map((task) => {
      const rec = state.tasks[task.id] || null
      return {
        ...task,
        dispatchedConversationId: rec ? rec.conversationId || null : null,
        dispatchUncertain: Boolean(rec && rec.uncertain),
      }
    })
    if (jsonOut) {
      process.stdout.write(`${JSON.stringify(enriched, null, 2)}\n`)
      return
    }
    if (!enriched.length) {
      process.stdout.write('（没有 Assigned To=Gemini 的任务）\n')
      return
    }
    for (const t of enriched) {
      const conv = t.dispatchedConversationId
        ? ` [会话: ${t.dispatchedConversationId}]`
        : t.dispatchUncertain
          ? ' [派发状态不确定]'
          : ''
      process.stdout.write(`- ${t.status} · ${t.taskId || t.id}「${t.title}」 (P:${t.priority}, Risk:${t.riskLevel})${conv}\n`)
    }
    return
  }

  if (cmd === 'dispatch') {
    const ref = positionals[1]
    if (!ref) {
      process.stderr.write('缺少 <taskRef>\n')
      process.exitCode = 1
      return
    }
    const res = await dispatcher.dispatchTask({
      id: ref,
      claim: !flags['no-claim'],
      userApproved: Boolean(flags['user-approved']),
      forceHighRisk: Boolean(flags['force-high-risk']),
      force: Boolean(flags.force),
      dryRun: Boolean(flags['dry-run']),
      modelOverride: typeof flags.model === 'string' ? flags.model : '',
      projectIdOverride: typeof flags['project-id'] === 'string' ? flags['project-id'] : '',
      extraNote: typeof flags.note === 'string' ? flags.note : '',
    })
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`)
    if (!res.ok) process.exitCode = 1
    return
  }

  if (cmd === 'poll') {
    const res = await dispatcher.pollAndDispatch({
      dryRun: Boolean(flags['dry-run']),
      modelOverride: typeof flags.model === 'string' ? flags.model : '',
      projectIdOverride: typeof flags['project-id'] === 'string' ? flags['project-id'] : '',
      maxDispatch: Number(flags.max) > 0 ? Number(flags.max) : 3,
    })
    const contentProbe = flags['no-content-probe']
      ? { ok: true, skipped: true, reason: 'disabled_by_flag' }
      : await runContentSyncProbe({ checkListener: !flags['dry-run'] })
    process.stdout.write(`${JSON.stringify({ ...res, contentProbe }, null, 2)}\n`)
    return
  }

  if (cmd === 'status') {
    const res = await dispatcher.inspectStatus()
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`)
    return
  }

  if (cmd === 'report') {
    const ref = positionals[1]
    const message = typeof flags.message === 'string'
      ? flags.message
      : typeof flags['message-file'] === 'string'
        ? await fs.readFile(path.resolve(flags['message-file']), 'utf8')
        : ''
    if (!ref || !message.trim()) {
      process.stderr.write('用法：report <taskRef> --message "<text>"（或 --message-file <path>）\n')
      process.exitCode = 1
      return
    }
    const res = await adapter.report({
      id: ref,
      type: typeof flags.type === 'string' ? flags.type : 'PROGRESS',
      message,
      transition: typeof flags.transition === 'string' ? flags.transition : '',
    })
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`)
    return
  }

  if (cmd === 'submit-review') {
    const ref = positionals[1]
    const summary = typeof flags.summary === 'string'
      ? flags.summary
      : typeof flags['summary-file'] === 'string'
        ? await fs.readFile(path.resolve(flags['summary-file']), 'utf8')
        : ''
    if (!ref || !summary.trim()) {
      process.stderr.write('用法：submit-review <taskRef> --summary "<text>"（或 --summary-file <path>）\n')
      process.exitCode = 1
      return
    }
    let artifacts
    if (typeof flags['artifacts-file'] === 'string') {
      artifacts = JSON.parse(await fs.readFile(path.resolve(flags['artifacts-file']), 'utf8'))
    }
    const deliverables = typeof flags['deliverables-file'] === 'string'
      ? await fs.readFile(path.resolve(flags['deliverables-file']), 'utf8')
      : typeof flags.deliverables === 'string'
        ? flags.deliverables
        : undefined
    const executionLog = typeof flags['log-file'] === 'string'
      ? await fs.readFile(path.resolve(flags['log-file']), 'utf8')
      : undefined
    const res = await adapter.submitReview({
      id: ref,
      summary,
      artifacts,
      deliverables,
      executionLog,
    })
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`)
    return
  }

  process.stderr.write(`未知命令：${cmd}\n${usage()}\n`)
  process.exitCode = 1
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
})
