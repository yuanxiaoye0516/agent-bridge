/**
 * doctor / notion-setup 的真 CLI 端到端：
 *   起一个本地假 Notion HTTP 服务器 → 真跑 node 脚本 → 检查输出、退出码、落盘文件。
 *
 * 这样用户第一次接 Notion 时要跑的两条命令都经过真实调用路径（HTTP + 参数解析 + 文件写入），
 * 不是只测内部函数。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import { promises as fs } from 'node:fs'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createFakeNotion } from './fake-notion.mjs'
import { startFakeNotionServer } from './fake-notion-server.mjs'
import { runDoctor } from '../lib/doctor.mjs'
import { AGENT_TASKS_PROPERTY_TYPES, validateDatabaseProperties } from '../lib/notion-schema.mjs'

const PKG_DIR = path.resolve(fileURLToPath(new URL('..', import.meta.url)))
const TOKEN = 'ntn_fake_token_for_cli_tests_0000'

async function tempDir(prefix) {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix))
}

/**
 * 跑一个 node 脚本，返回 { code, stdout, stderr }。
 *
 * 用「重定向到临时文件」而不是管道：DSH 的 Windows 沙箱里子进程不能开命名管道，
 * spawn 时默认 stdio:'pipe' 会直接 EPERM。重定向到文件既绕开这个问题，
 * 又保留真实的「独立进程 + 退出码 + 标准输出」语义（不是把 CLI 改写成内部函数调用）。
 */
async function runNode(scriptArgs, { timeoutMs = 20000 } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ab-cli-'))
  const outPath = path.join(dir, 'stdout.txt')
  const errPath = path.join(dir, 'stderr.txt')
  const outHandle = await fs.open(outPath, 'w')
  const errHandle = await fs.open(errPath, 'w')
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, scriptArgs, {
      cwd: PKG_DIR,
      stdio: ['ignore', outHandle.fd, errHandle.fd],
    })
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error(`子进程超时（${timeoutMs}ms）：${scriptArgs.join(' ')}`))
    }, timeoutMs)
    child.on('error', async (error) => {
      clearTimeout(timer)
      await outHandle.close().catch(() => {})
      await errHandle.close().catch(() => {})
      reject(error)
    })
    child.on('close', async (code) => {
      clearTimeout(timer)
      await outHandle.close().catch(() => {})
      await errHandle.close().catch(() => {})
      const [stdout, stderr] = await Promise.all([
        fs.readFile(outPath, 'utf8').catch(() => ''),
        fs.readFile(errPath, 'utf8').catch(() => ''),
      ])
      resolve({ code, stdout, stderr })
    })
  })
}

test('notion-setup：真跑 CLI，建库 + 写 database 文件 + schema 与契约一致', async () => {
  const fake = createFakeNotion()
  const server = await startFakeNotionServer(fake)
  const dataDir = await tempDir('ab-setup-')
  try {
    const parentPageId = '12345678-1234-4123-8123-123456789abc'
    const result = await runNode([
      'bin/notion-setup.mjs',
      '--parent',
      parentPageId,
      '--token',
      TOKEN,
      '--base-url',
      server.url,
      '--data',
      dataDir,
    ])
    assert.equal(result.code, 0, `脚本应成功退出。stdout=${result.stdout}\nstderr=${result.stderr}`)
    assert.match(result.stdout, /database_id:\s*[0-9a-f-]{36}/i)

    // 落盘文件
    const saved = (await fs.readFile(path.join(dataDir, 'notion-database.txt'), 'utf8')).trim()
    assert.match(saved, /^[0-9a-f-]{36}/i, `notion-database.txt 内容不对：${saved}`)

    // 建出来的库 schema 必须是契约里的 14 个属性、类型正确
    const database = fake.getDatabase(saved)
    assert.ok(database, '假服务器里应该能查到刚建的库')
    const validation = validateDatabaseProperties(database.properties)
    assert.equal(validation.ok, true, `schema 不匹配：${JSON.stringify(validation)}`)
    assert.equal(Object.keys(database.properties).length, Object.keys(AGENT_TASKS_PROPERTY_TYPES).length)
    assert.equal(database.parent.page_id, parentPageId, '库应该建在指定页面下')
  } finally {
    await server.close()
  }
})

test('notion-setup：缺 token 时退出码 1 且给出可执行提示', async () => {
  const dataDir = await tempDir('ab-setup-fail-')
  const result = await runNode(['bin/notion-setup.mjs', '--parent', '12345678-1234-4123-8123-123456789abc', '--data', dataDir])
  assert.equal(result.code, 1)
  assert.match(`${result.stdout}${result.stderr}`, /token/i)
})

test('doctor：配置齐全时全绿（含评论通道取样）', async () => {
  const fake = createFakeNotion()
  const server = await startFakeNotionServer(fake)
  const dataDir = await tempDir('ab-doctor-')
  try {
    // 先造一个任务页面，让 doctor 能检查评论通道
    const { createNotionClient } = await import('../lib/notion-client.mjs')
    const client = createNotionClient({ token: TOKEN, baseUrl: server.url })
    const page = await client.createPage({
      parent: { database_id: fake.databaseId },
      properties: { 'Task ID': { title: [{ type: 'text', text: { content: 'AB-1' } }] } },
    })
    assert.ok(page.id)

    const result = await runDoctor({
      token: TOKEN,
      tokenSource: 'test',
      databaseId: fake.databaseId,
      databaseSource: 'test',
      baseUrl: server.url,
      dataDir,
      config: { reviewTrust: { allowedAuthorIds: ['gpt-user'] } },
    })
    assert.equal(result.ok, true, result.text)
    assert.equal(result.failures, 0, result.text)
    assert.ok(result.text.includes('token 有效'), result.text)
    assert.ok(result.text.includes('数据库 schema'), result.text)
    assert.ok(result.text.includes('评论通道'), result.text)
    // 允许「Gemini token 未配置」这类提醒（本机可能没有 Gemini 凭据）；核心检查必须全过。
    assert.ok(result.text.includes('结论：可用') || result.text.includes('结论：全部通过'), result.text)
  } finally {
    await server.close()
  }
})

test('doctor：schema 被改坏时明确指出哪一项、怎么修', async () => {
  const fake = createFakeNotion()
  fake.breakProperty(fake.databaseId, 'Result Summary', 'title')
  fake.breakProperty(fake.databaseId, 'Requires Approval', 'rich_text')
  const server = await startFakeNotionServer(fake)
  const dataDir = await tempDir('ab-doctor-bad-')
  try {
    const result = await runDoctor({
      token: TOKEN,
      tokenSource: 'test',
      databaseId: fake.databaseId,
      databaseSource: 'test',
      baseUrl: server.url,
      dataDir,
    })
    assert.equal(result.ok, false)
    assert.ok(result.text.includes('schema 不匹配'), result.text)
    assert.ok(result.text.includes('Result Summary'), result.text)
    assert.ok(result.text.includes('notion-setup'), '应提示怎么重建')
  } finally {
    await server.close()
  }
})

test('doctor：token 无效 / 数据库不存在都是可读失败，不是异常', async () => {
  const fake = createFakeNotion()
  const server = await startFakeNotionServer(fake)
  const dataDir = await tempDir('ab-doctor-missing-')
  try {
    const wrongDb = await runDoctor({
      token: TOKEN,
      tokenSource: 'test',
      databaseId: '99999999-9999-4999-8999-999999999999',
      databaseSource: 'test',
      baseUrl: server.url,
      dataDir,
    })
    assert.equal(wrongDb.ok, false)
    assert.ok(wrongDb.text.includes('数据库不可访问'), wrongDb.text)
    assert.ok(wrongDb.text.includes('Connections'), '应提示页面分享给 integration')

    const noToken = await runDoctor({ dataDir, baseUrl: server.url })
    assert.equal(noToken.ok, false)
    assert.ok(noToken.text.includes('Notion token'), noToken.text)
    assert.ok(noToken.text.includes('Agent Tasks 数据库 id'), noToken.text)
  } finally {
    await server.close()
  }
})

test('doctor：真跑 CLI 也有同样的结论（含 --json）', async () => {
  const fake = createFakeNotion()
  const server = await startFakeNotionServer(fake)
  const dataDir = await tempDir('ab-doctor-cli-')
  try {
    await fs.writeFile(path.join(dataDir, 'notion-token.txt'), `${TOKEN}\n`, 'utf8')
    await fs.writeFile(path.join(dataDir, 'notion-database.txt'), `${fake.databaseId}\n`, 'utf8')
    const result = await runNode([
      'bin/bridge-cli.mjs',
      'doctor',
      '--data',
      dataDir,
      '--base-url',
      server.url,
      '--json',
    ])
    assert.equal(result.code, 0, `stdout=${result.stdout}\nstderr=${result.stderr}`)
    const parsed = JSON.parse(result.stdout)
    assert.equal(parsed.ok, true)
    assert.equal(parsed.failures, 0)
    assert.match(parsed.databaseSource, /notion-database\.txt/)
  } finally {
    await server.close()
  }
})

test('doctor：缺凭据时 CLI 退出码 1', async () => {
  const dataDir = await tempDir('ab-doctor-nocred-')
  const result = await runNode(['bin/bridge-cli.mjs', 'doctor', '--data', dataDir])
  assert.equal(result.code, 1)
  assert.match(result.stdout, /必须先修|未配置/)
})
