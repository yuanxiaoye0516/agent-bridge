/**
 * `bridge-cli doctor` 的实现：把所有「装没装对」的判断集中在一处。
 *
 * 为什么值得单独写一个：
 *   用户第一次接 Notion 时，最容易错的不是代码，而是
 *   「页面没分享给 integration」「数据库是手工建的、属性名不对」「token 放错地方」。
 *   这些错误在 bridge_status 里只会显示成一句 NOT_CONFIGURED / NOT_FOUND，
 *   而 doctor 会逐项告诉你**哪一项错了、怎么改**。
 *
 * 只读：不建任务、不改数据库、不写 token。
 */

import path from 'node:path'
import { promises as fs } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { validateDatabaseProperties, AGENT_TASKS_PROPERTY_TYPES } from './notion-schema.mjs'

const SELF_DIR = path.resolve(fileURLToPath(new URL('..', import.meta.url)))

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

const ICON = { ok: '✅', warn: '⚠️', fail: '❌', info: '·' }

/**
 * @param {object} options
 * @param {string} [options.token]
 * @param {string} [options.tokenSource]
 * @param {string} [options.databaseId]
 * @param {string} [options.databaseSource]
 * @param {string} [options.baseUrl]
 * @param {string} [options.dataDir]
 * @param {object} [options.config] - 插件配置（用于检查 dispatch 目录等）
 * @param {Function} [options.fetchImpl] - 测试注入
 */
export async function runDoctor(options = {}) {
  const checks = []
  const add = (level, label, detail = '') => {
    checks.push({ level, label, detail })
    return { level, label, detail }
  }

  const dataDir = options.dataDir ? path.resolve(options.dataDir) : ''
  const config = options.config && typeof options.config === 'object' ? options.config : {}

  // ---- 1. 本地状态目录 ----------------------------------------------------
  if (dataDir) {
    try {
      await fs.mkdir(dataDir, { recursive: true })
      const probe = path.join(dataDir, `.doctor-${process.pid}`)
      await fs.writeFile(probe, 'ok', 'utf8')
      await fs.unlink(probe).catch(() => {})
      add('ok', '数据目录可写', dataDir)
    } catch (error) {
      add('fail', '数据目录不可写', `${dataDir}：${messageOf(error)}`)
    }
    try {
      const state = JSON.parse(await fs.readFile(path.join(dataDir, 'state.json'), 'utf8'))
      const count = Object.keys(state.tasks || {}).length
      add('info', '本地状态镜像', `${count} 个任务 · 最近同步 ${state.lastSyncAt || '从未'} · 后端 ${state.backend || '?'}`)
    } catch {
      add('info', '本地状态镜像', '还没有 state.json（插件还没跑过，或用的是别的 dataDir）')
    }
  }

  // ---- 2. token -----------------------------------------------------------
  const token = typeof options.token === 'string' ? options.token.trim() : ''
  if (token) {
    add('ok', 'Notion token', `已配置（来源：${options.tokenSource || '未知'}）`)
  } else {
    add(
      'fail',
      'Notion token',
      '未配置：设环境变量 NOTION_API_TOKEN，或跑 `node bin/bridge-cli.mjs set-token`（粘贴，别贴聊天）',
    )
  }

  // ---- 3. database id -----------------------------------------------------
  const databaseId = typeof options.databaseId === 'string' ? options.databaseId.trim() : ''
  if (databaseId) {
    add('ok', 'Agent Tasks 数据库 id', `${databaseId}（来源：${options.databaseSource || '未知'}）`)
  } else {
    add(
      'fail',
      'Agent Tasks 数据库 id',
      '未配置：跑 `node bin/notion-setup.mjs --parent <Agent Bridge 页面 id>`（成功后会自动写入 data/notion-database.txt）',
    )
  }

  // ---- 4. 自动派发配置（可选检查） ---------------------------------------
  const dispatch = config.dispatch && typeof config.dispatch === 'object' ? config.dispatch : null
  if (dispatch) {
    if (dispatch.enabled === true) {
      const workspace = typeof dispatch.workspace === 'string' ? dispatch.workspace.trim() : ''
      if (!workspace) {
        add('warn', '自动派发', 'dispatch.enabled=true 但没有配 workspace，领取后不会自动开会话')
      } else {
        try {
          const stat = await fs.stat(path.resolve(workspace))
          add(stat.isDirectory() ? 'ok' : 'warn', '自动派发工作目录', path.resolve(workspace))
        } catch {
          add('warn', '自动派发工作目录不存在', path.resolve(workspace))
        }
      }
    } else {
      add('info', '自动派发', '已关闭（只领取/汇报，不自动开会话）')
    }
  }

  // ---- 4.5 可信审核与 Gemini 接入（配置层检查，不发请求） ----------------
  const reviewTrust = config.reviewTrust && typeof config.reviewTrust === 'object' ? config.reviewTrust : null
  if (reviewTrust) {
    const ids = Array.isArray(reviewTrust.allowedAuthorIds) ? reviewTrust.allowedAuthorIds.filter((id) => typeof id === 'string' && id.trim()) : []
    if (!ids.length) {
      add('warn', '可信审核作者', 'reviewTrust.allowedAuthorIds 为空：所有 REVIEW_FEEDBACK / DECISION 都会被 fail closed 拒绝')
    } else {
      add('ok', '可信审核作者', `${ids.length} 个 Notion 平台作者 id；正文 from: GPT 不作为身份依据`)
    }
    if (reviewTrust.allowLocalSimulated === true) {
      add('warn', '本地模拟审核身份', 'allowLocalSimulated=true 只用于离线测试；真实环境应关掉')
    }
    if (reviewTrust.enforce === false) {
      add('warn', '可信审核作者（应急关闭）', 'reviewTrust.enforce=false：审核作者不再校验，等价旧行为；仅在确认所有写入者可信时短暂使用')
    }
  } else {
    add('warn', '可信审核作者', '未配置 reviewTrust：无法验证审核作者，按 fail closed 拒绝（见 docs/SECURITY-REVIEW-TRUST.md）')
  }
  try {
    const geminiConfig = JSON.parse(await fs.readFile(path.join(SELF_DIR, 'gemini', 'config.json'), 'utf8'))
    const geminiBackend = String(geminiConfig.backend || 'local')
    add('ok', 'Gemini 接入配置', `backend=${geminiBackend}（adapter 只会读 Assigned To=Gemini 的任务）`)
    if (geminiBackend !== 'local') {
      const envToken = process.env.AB_GEMINI_NOTION_TOKEN || process.env.GEMINI_NOTION_TOKEN || ''
      let fileToken = ''
      try {
        const geminiDataDir = geminiConfig.dataDir
          ? path.resolve(geminiConfig.dataDir)
          : path.join(SELF_DIR, 'gemini', 'data')
        fileToken = (await fs.readFile(path.join(geminiDataDir, 'gemini-notion-token.txt'), 'utf8')).trim()
      } catch {
        fileToken = ''
      }
      if (envToken || fileToken) {
        add('ok', 'Gemini Notion token', `已配置（来源：${envToken ? '环境变量' : '本地受限文件'}；内容不显示）`)
      } else {
        add('warn', 'Gemini Notion token', '未配置：设 AB_GEMINI_NOTION_TOKEN，或跑 gemini/bin/set-token.mjs；adapter 启动会 NOT_CONFIGURED')
      }
      if (!geminiConfig.notion || !geminiConfig.notion.databaseId) {
        add('warn', 'Gemini databaseId', 'gemini/config.json 的 notion.databaseId 未配置')
      }
    }
  } catch {
    add('info', 'Gemini 接入配置', '还没有 gemini/config.json（可选；见 docs/GEMINI-INTEGRATION.md）')
  }

  // ---- 5. 真实连通性 + schema（只有 token + db 都在才做） ----------------
  if (token && databaseId) {
    let client = null
    try {
      const { createNotionClient } = await import('./notion-client.mjs')
      client = createNotionClient({
        token,
        ...(options.baseUrl ? { baseUrl: options.baseUrl } : {}),
        ...(typeof options.fetchImpl === 'function' ? { fetchImpl: options.fetchImpl } : {}),
      })
    } catch (error) {
      add('fail', 'Notion 客户端', messageOf(error))
    }

    if (client) {
      try {
        const me = await client.retrieveBotUser()
        add('ok', 'token 有效', `bot=${me && typeof me.name === 'string' ? me.name : '(未命名)'}`)
      } catch (error) {
        add('fail', 'token 无效或 integration 不可用', messageOf(error))
      }

      try {
        const database = await client.retrieveDatabase(databaseId)
        const title = Array.isArray(database.title)
          ? database.title.map((item) => (item && item.text ? item.text.content : '')).join('')
          : ''
        add('ok', '数据库可访问', `${title || '(无标题)'}（${databaseId}）`)

        const validation = validateDatabaseProperties(database.properties)
        if (validation.ok) {
          add('ok', '数据库 schema', `${Object.keys(AGENT_TASKS_PROPERTY_TYPES).length} 个属性齐全、类型正确`)
        } else {
          const parts = []
          if (validation.missing.length) parts.push(`缺属性：${validation.missing.join('、')}`)
          if (validation.wrongType.length) {
            parts.push(`类型不对：${validation.wrongType.map((item) => `${item.name}（期望 ${item.expected}，实际 ${item.actual}）`).join('、')}`)
          }
          add('fail', '数据库 schema 不匹配契约', `${parts.join('；')}。建议删掉重建：node bin/notion-setup.mjs --parent <页面id>`)
        }
        if (validation.extra.length) add('info', '数据库多余属性（不影响使用）', validation.extra.join('、'))
      } catch (error) {
        add(
          'fail',
          '数据库不可访问',
          `${messageOf(error)}\n     最常见原因：页面没有分享给 integration（Notion 页面右上 ⋯ → Connections）。`,
        )
      }

      // 评论通道：数据库不是 block，只能拿一个任务页面来试读。
      try {
        const response = await client.queryDatabase(databaseId, { page_size: 1 })
        const page = response && Array.isArray(response.results) ? response.results[0] : null
        if (!page || typeof page.id !== 'string') {
          add('warn', '评论通道未验证', '数据库里还没有任务页面；等 GPT 派第一个任务后再跑一次 doctor')
        } else {
          await client.listComments(page.id)
          add('ok', '评论通道（消息日志）可读', `取样页面 ${page.id.slice(0, 8)}…`)
        }
      } catch (error) {
        add(
          'warn',
          '评论通道可能不可用',
          `${messageOf(error)}\n     若为 403：Notion integration 需要开启 Read/Write comments 能力。正文块消息通道仍可用。`,
        )
      }
    }
  }

  const failures = checks.filter((check) => check.level === 'fail').length
  const warnings = checks.filter((check) => check.level === 'warn').length
  const ok = failures === 0

  const lines = ['## Agent Bridge doctor']
  for (const check of checks) {
    lines.push(`${ICON[check.level] || '·'} ${check.label}${check.detail ? `：${check.detail}` : ''}`)
  }
  lines.push('')
  if (ok) {
    lines.push(warnings > 0 ? `结论：可用（${warnings} 项提醒）。` : '结论：全部通过，可以开始派任务了。')
  } else {
    lines.push(`结论：${failures} 项必须先修。修完再跑一次 doctor。`)
  }

  return { ok, failures, warnings, checks, text: lines.join('\n'), dataDir, tokenSource: options.tokenSource || '', databaseSource: options.databaseSource || '' }
}

export default runDoctor
