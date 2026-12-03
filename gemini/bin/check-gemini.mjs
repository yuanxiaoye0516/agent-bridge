#!/usr/bin/env node
/**
 * Gemini 独立接入自检（只读）：
 *   - 只读取 Gemini 自己的 config.json 与 Gemini 独立凭据（绝不读取 DSH 凭据）。
 *   - 检查 token 有效性、bot 独立身份（确认不与 DSH bot 复用）、数据库 schema、评论权限、收件箱任务数与越权隔离。
 */

import { loadConfig, resolveGeminiToken, createAdapter } from '../mcp-server.mjs'
import { createNotionClient } from '../../lib/notion-client.mjs'
import { validateDatabaseProperties, AGENT_TASKS_PROPERTY_TYPES } from '../../lib/notion-schema.mjs'

const KNOWN_DSH_BOT_ID = '4289d790-a4d8-81aa-b90f-002797e268b5'

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

async function main() {
  const args = process.argv.slice(2)
  const json = args.includes('--json')
  const config = await loadConfig()
  const backend = String(config.backend || 'local').trim().toLowerCase()
  const databaseId = config.notion && typeof config.notion.databaseId === 'string' ? config.notion.databaseId.trim() : ''
  const timeoutMs = config.notion && Number.isFinite(config.notion.timeoutMs) ? config.notion.timeoutMs : 20000

  const report = {
    ok: true,
    backend,
    dataDir: config.dataDir,
    databaseId,
    tokenSource: 'none',
    bot: null,
    independentIdentity: null,
    schemaOk: null,
    commentsReadable: null,
    geminiTaskCount: null,
    isolationChecked: null,
    checks: [],
  }
  const add = (level, label, detail) => {
    report.checks.push({ level, label, detail })
    if (level === 'fail') report.ok = false
  }

  add('ok', '配置文件', `backend=${backend} dataDir=${config.dataDir}`)

  if (backend !== 'notion') {
    add('warn', '后端模式', `当前为 ${backend}，未检查真实 Notion 连通性`)
    emit(report, json)
    return
  }

  if (!databaseId) {
    add('fail', '数据库 ID', 'gemini/config.json 缺少 notion.databaseId')
    emit(report, json)
    return
  }

  let resolved
  try {
    resolved = await resolveGeminiToken(config, config.dataDir)
  } catch (error) {
    add('fail', 'Gemini 凭据读取', messageOf(error))
    emit(report, json)
    return
  }

  report.tokenSource = resolved.source
  if (!resolved.token) {
    add('fail', 'Gemini Notion Token', '未配置。请运行 `node gemini/bin/set-token.mjs` 写入独立 integration token（或设 AB_GEMINI_NOTION_TOKEN）')
    emit(report, json)
    return
  }
  if (resolved.source === 'file' && process.platform === 'win32') {
    add('warn', 'Gemini Notion Token', '来源：明文文件（建议改跑 `node gemini/bin/set-token.mjs` 升级为 Windows DPAPI 加密存储）')
  } else {
    add('ok', 'Gemini Notion Token', `已配置（来源：${resolved.source}；内容不显示）`)
  }

  const client = createNotionClient({ token: resolved.token, timeoutMs })

  try {
    const me = await client.retrieveBotUser()
    report.bot = { id: me && me.id ? me.id : '', name: me && me.name ? me.name : '(未命名)' }
    add('ok', 'Notion 身份有效', `bot=${report.bot.name} (${report.bot.id})`)
    if (report.bot.id && report.bot.id === KNOWN_DSH_BOT_ID) {
      report.independentIdentity = false
      add('fail', '独立身份校验', '检测到当前 Token 对应 DSH Bot！禁止复用 DSH Token，请为 Gemini 创建独立 Integration。')
    } else {
      report.independentIdentity = true
      add('ok', '独立身份校验', '确认为独立 Notion Integration（与 DSH Bot ID 不同）')
    }
  } catch (error) {
    add('fail', 'Notion 身份校验', messageOf(error))
    emit(report, json)
    return
  }

  try {
    const db = await client.retrieveDatabase(databaseId)
    const title = Array.isArray(db.title) ? db.title.map((i) => (i && i.text ? i.text.content : '')).join('') : ''
    add('ok', '数据库可访问', `${title || '(无标题)'} (${databaseId})`)
    const val = validateDatabaseProperties(db.properties)
    report.schemaOk = val.ok
    if (val.ok) {
      add('ok', '数据库 Schema', `${Object.keys(AGENT_TASKS_PROPERTY_TYPES).length} 个属性齐全`)
    } else {
      add('fail', '数据库 Schema', `缺属性=${val.missing.join(',')} 类型错=${val.wrongType.map((i) => i.name).join(',')}`)
    }
    const assignedOpts = db.properties && db.properties['Assigned To'] && db.properties['Assigned To'].select && Array.isArray(db.properties['Assigned To'].select.options)
      ? db.properties['Assigned To'].select.options.map((o) => o.name)
      : []
    const hasGeminiOpt = assignedOpts.includes('Gemini')
    add(
      hasGeminiOpt ? 'ok' : 'info',
      'Assigned To 选项',
      hasGeminiOpt
        ? `已包含 Gemini（全部：${assignedOpts.join(' / ')}）`
        : `当前选项：${assignedOpts.join(' / ') || '(空)'}（Notion 开放 select 在首次写入 Gemini 时会自动创建该选项）`,
    )
  } catch (error) {
    add('fail', '数据库不可访问', `${messageOf(error)}（请确认已在 Agent Tasks 页面右上 ⋯ → Connections 中授权 Gemini Integration）`)
    emit(report, json)
    return
  }

  let sampleNonGeminiId = ''
  try {
    const res = await client.queryDatabase(databaseId, { page_size: 10 })
    const pages = Array.isArray(res && res.results) ? res.results : []
    if (pages.length) {
      try {
        await client.listComments(pages[0].id)
        report.commentsReadable = true
        add('ok', '评论通道可读', `取样页面 ${pages[0].id.slice(0, 8)}…`)
      } catch (error) {
        report.commentsReadable = false
        add('warn', '评论通道', `读取失败：${messageOf(error)}（请确认 Gemini Integration 已勾选 Read comments / Insert comments）`)
      }
      const dshPage = pages.find((p) => {
        const sel = p && p.properties && p.properties['Assigned To'] && p.properties['Assigned To'].select
        return sel && sel.name && sel.name !== 'Gemini'
      })
      if (dshPage) sampleNonGeminiId = dshPage.id
    }
  } catch (error) {
    add('warn', '取样查询', messageOf(error))
  }

  try {
    const adapter = await createAdapter(config)
    const ownTasks = await adapter.listTasks({ limit: 50 })
    report.geminiTaskCount = ownTasks.length
    add('ok', 'Gemini 收件箱', `Assigned To=Gemini 任务共 ${ownTasks.length} 条`)
    if (sampleNonGeminiId) {
      let rejected = false
      try {
        await adapter.getTaskDetail({ id: sampleNonGeminiId })
      } catch (error) {
        if (error && error.code === 'FORBIDDEN') rejected = true
      }
      report.isolationChecked = rejected
      add(
        rejected ? 'ok' : 'fail',
        '角色隔离只读自检',
        rejected
          ? `通过：访问非 Gemini 任务 (${sampleNonGeminiId.slice(0, 8)}…) 被 adapter 以 FORBIDDEN 拒绝`
          : '失败：adapter 未拒绝非 Gemini 任务！',
      )
    }
  } catch (error) {
    add('fail', 'Adapter 自检', messageOf(error))
  }

  emit(report, json)
}

function emit(report, json) {
  if (json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
  } else {
    const icon = { ok: '✅', warn: '⚠️', fail: '❌', info: '·' }
    process.stdout.write('## Agent Bridge Gemini 独立接入自检\n')
    for (const c of report.checks) {
      process.stdout.write(`${icon[c.level] || '·'} ${c.label}：${c.detail}\n`)
    }
    process.stdout.write(`\n结论：${report.ok ? '通过' : '存在失败项，请按提示处理。'}\n`)
  }
  if (!report.ok) process.exitCode = 1
}

main().catch((error) => {
  process.stderr.write(`${messageOf(error)}\n`)
  process.exitCode = 1
})
