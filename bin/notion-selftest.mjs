#!/usr/bin/env node
/**
 * notion-selftest —— 对着**真实** Notion 工作区把通信后端跑一遍。
 *
 * 为什么要它：`test/` 里的 Notion 测试跑在内存模拟器上，能证明「代码逻辑对」，
 * 但证明不了「真实 API 接受我们的请求形状」。这个脚本补的正是那一段：
 * 分节 heading 子块、评论消息、属性类型、revision 语义。
 *
 * 副作用：在 Agent Tasks 数据库里创建 **1 个测试任务**（Task ID = AB-SELFTEST-<时间>），
 * 跑完把它标成 `Cancelled` 并写一条说明。**不删任何东西**（插件本身也不提供删除）。
 * 看不过去就在 Notion 里手动删掉那一页。
 *
 * 用法：
 *   node bin/notion-selftest.mjs [--data <数据目录>] [--json]
 */

import path from 'node:path'
import { promises as fs } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { createNotionTransport } from '../lib/notion-transport.mjs'
import { createNotionClient } from '../lib/notion-client.mjs'

const SELF_DIR = path.resolve(fileURLToPath(new URL('..', import.meta.url)))

function parseArgs(argv) {
  const args = { data: '', json: false, keep: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--json') args.json = true
    else if (arg === '--keep') args.keep = true
    else if (arg === '--data') args.data = argv[++index] || ''
    else if (arg.startsWith('--data=')) args.data = arg.slice('--data='.length)
  }
  return args
}

function messageOf(error) {
  return error instanceof Error ? `${error.code ? `[${error.code}] ` : ''}${error.message}` : String(error)
}

async function readFirst(paths, envNames) {
  for (const name of envNames) {
    const value = process.env[name]
    if (typeof value === 'string' && value.trim()) return { value: value.trim(), source: `env:${name}` }
  }
  for (const file of paths) {
    try {
      const raw = await fs.readFile(file, 'utf8')
      const value = raw.trim().split(/\s+/)[0] || ''
      if (value) return { value, source: `file:${path.basename(file)}` }
    } catch {
      /* 下一个 */
    }
  }
  return { value: '', source: 'none' }
}

function stamp() {
  const now = new Date()
  const pad = (n) => String(n).padStart(2, '0')
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const dataDir = path.resolve(args.data.trim() || path.join(SELF_DIR, 'data'))

  const token = await readFirst([path.join(dataDir, 'notion-token.txt')], ['NOTION_API_TOKEN', 'NOTION_TOKEN'])
  const database = await readFirst([path.join(dataDir, 'notion-database.txt')], ['NOTION_DATABASE_ID', 'NOTION_AGENT_TASKS_DB'])

  const checks = []
  const record = (ok, label, detail = '') => {
    checks.push({ ok, label, detail })
    const icon = ok === null ? '·' : ok ? '✅' : '❌'
    if (!args.json) process.stdout.write(`${icon} ${label}${detail ? `：${detail}` : ''}\n`)
  }

  if (!token.value || !database.value) {
    record(false, '凭据缺失', `token=${token.source} databaseId=${database.source}`)
    return 1
  }
  record(token.value.startsWith('ntn_') || token.value.startsWith('secret_') ? true : null, 'token 形式', token.source)
  record(true, 'databaseId', `${database.value}（${database.source}）`)

  const transport = createNotionTransport({
    token: token.value,
    databaseId: database.value,
    log: () => {},
  })

  const health = await transport.health()
  record(health.ok, 'health', health.detail)
  if (!health.ok) return 1

  const taskId = `AB-SELFTEST-${stamp()}`
  let task = null
  try {
    task = await transport.createTask({
      taskId,
      title: 'Agent Bridge 自检任务（可删除）',
      status: 'Draft',
      project: 'Agent Bridge',
      assignedTo: 'DSH',
      createdBy: 'DSH',
      priority: 'Low',
      riskLevel: 'Low',
      sections: {
        brief: '自检：验证 8 个分节的写入与读回。',
        context: '由 bin/notion-selftest.mjs 创建，跑完会标成 Cancelled。',
        constraints: '无。只会读写这一页。',
        acceptance: '分节内容能原样读回，评论能读回，状态能迁移。',
      },
    })
    record(true, 'createTask', `page=${task.id} taskId=${task.taskId}`)
  } catch (error) {
    record(false, 'createTask', messageOf(error))
    return 1
  }

  const id = task.id
  let failures = 0
  const expect = (ok, label, detail) => {
    if (!ok) failures += 1
    record(ok, label, detail)
  }

  try {
    // 1) 分节读回
    const fetched = await transport.getTask(id)
    expect(fetched.sections.brief === '自检：验证 8 个分节的写入与读回。', '分节 brief 读回', fetched.sections.brief.slice(0, 60))
    expect(fetched.sections.acceptance.includes('分节内容能原样读回'), '分节 acceptance 读回')
    expect(fetched.status === 'Draft', 'status 读回', fetched.status)
    expect(fetched.requiresApproval === false, 'checkbox 读回')
    expect(fetched.project === 'Agent Bridge', 'select 读回', fetched.project)

    // 2) 查询过滤
    const queried = await transport.queryTasks({ statuses: ['Draft'], assignedTo: 'DSH', limit: 20 })
    expect(queried.some((row) => row.id === id), 'queryTasks 过滤命中', `${queried.length} 条 Draft/DSH`)

    // 3) 只改一个分节，其他分节必须保留
    await transport.updateTask(id, { sections: { executionLog: '第一行\n\n第二行' } })
    const afterSection = await transport.getTask(id)
    expect(afterSection.sections.executionLog === '第一行\n\n第二行', '分节 rewrite 读回', JSON.stringify(afterSection.sections.executionLog))
    expect(afterSection.sections.brief === fetched.sections.brief, '未改分节保持不变')

    // 4) 状态迁移 + 属性写
    await transport.updateTask(id, { status: 'Ready', resultSummary: '自检中' })
    const afterStatus = await transport.getTask(id)
    expect(afterStatus.status === 'Ready', 'status 写入', afterStatus.status)
    expect(afterStatus.resultSummary === '自检中', 'rich_text 写入', afterStatus.resultSummary)

    // 5) 评论消息通道
    const content = `自检消息 ${stamp()}：这一行必须能原样读回。`
    await transport.appendMessage(id, { type: 'ACK', from: 'DSH', to: 'GPT', content })
    const messages = await transport.listMessages(id, { limit: 20 })
    const parsed = messages.filter((message) => message.type === 'ACK')
    expect(parsed.length >= 1, '评论写入/读回', `${messages.length} 条消息`)
    expect(parsed.some((message) => message.content === content), '评论正文原样读回')
    expect(messages.every((message) => message.type !== 'ERROR'), '没有解析失败噪音')

    // 6) revision 语义：评论后必须变
    const revisionBefore = (await transport.getTask(id)).revision
    await transport.appendMessage(id, { type: 'PROGRESS', from: 'DSH', to: 'GPT', content: '第二条自检消息' })
    const revisionAfter = (await transport.getTask(id)).revision
    expect(revisionAfter !== revisionBefore, '评论后 revision 变化', `${revisionBefore} → ${revisionAfter}`)

    // 7) 真实 Notion 行为取证：评论到底改不改 last_edited_time（§5.1 第 3 条）
    const client = createNotionClient({ token: token.value })
    const pageBefore = await client.retrievePage(id)
    await transport.appendMessage(id, { type: 'PROGRESS', from: 'DSH', to: 'GPT', content: '第三条自检消息（测 last_edited_time）' })
    const pageAfter = await client.retrievePage(id)
    const bumped = pageBefore.last_edited_time !== pageAfter.last_edited_time
    record(null, '取证：评论是否更新 last_edited_time', bumped ? `会更新（${pageBefore.last_edited_time} → ${pageAfter.last_edited_time}）；我们的 revision 仍正确` : '不更新——证实了 revision 必须用评论数补偿')

    // 8) 收尾：标成 Cancelled（不删除）
    await transport.updateTask(id, { status: 'Cancelled' })
    await transport.appendMessage(id, {
      type: 'DECISION',
      from: 'DSH',
      to: 'GPT',
      content: `自检任务 ${taskId} 结束，已标为 Cancelled。这是 bin/notion-selftest.mjs 造的测试页，可手动删除。`,
    })
    const finalTask = await transport.getTask(id)
    expect(finalTask.status === 'Cancelled', '收尾状态 Cancelled', finalTask.status)
  } catch (error) {
    failures += 1
    record(false, '自检中断', messageOf(error))
  }

  if (!args.json) {
    process.stdout.write(`\n结论：${failures === 0 ? '全部通过（真实 Notion 读写链路可用）' : `${failures} 项失败`}\n`)
    process.stdout.write(`测试页：${id}（Task ID ${taskId}，状态已设为 Cancelled，可在 Notion 里删除）\n`)
  } else {
    process.stdout.write(`${JSON.stringify({ ok: failures === 0, checks, taskId, pageId: id }, null, 2)}\n`)
  }
  return failures === 0 ? 0 : 1
}

main().then((code) => {
  process.exitCode = code
}).catch((error) => {
  process.stderr.write(`${messageOf(error)}\n`)
  process.exitCode = 1
})
