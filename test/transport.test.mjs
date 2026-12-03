/**
 * 后端装配（transport.mjs）单测：验证「配好了用 Notion、没配好降级本地」这条决策链。
 * 不联网：notion 分支只验证对象装配，不调 health()。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import { promises as fs } from 'node:fs'
import { createTransportStack, normalizeBackendName } from '../lib/transport.mjs'

async function tempDir() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'ab-transport-'))
}

test('backend 取值校验', () => {
  assert.equal(normalizeBackendName(undefined), 'auto')
  assert.equal(normalizeBackendName('LOCAL'), 'local')
  assert.equal(normalizeBackendName('notion'), 'notion')
  assert.throws(() => normalizeBackendName('sqlite'), (error) => error.code === 'INVALID_ARGUMENT')
})

test('backend=local 时直接用本地后端', async () => {
  const dataDir = await tempDir()
  const stack = createTransportStack({ config: { backend: 'local' }, dataDir })
  const transport = await stack.transport()
  assert.equal(transport.name, 'local')
})

test('backend=notion 但没有 token → NOT_CONFIGURED', async () => {
  const dataDir = await tempDir()
  const stack = createTransportStack({
    config: { backend: 'notion', notion: { databaseId: '00000000-0000-0000-0000-000000000000' } },
    dataDir,
    resolveNotionToken: async () => null,
  })
  await assert.rejects(() => stack.transport(), (error) => error.code === 'NOT_CONFIGURED')
})

test('backend=notion 有 token 但没 databaseId → NOT_CONFIGURED', async () => {
  const dataDir = await tempDir()
  const stack = createTransportStack({
    config: { backend: 'notion', notion: {} },
    dataDir,
    resolveNotionToken: async () => ({ token: 'ntn_fake_token_1234567890', source: 'test' }),
  })
  await assert.rejects(() => stack.transport(), (error) => error.code === 'NOT_CONFIGURED')
})

test('backend=notion 配齐后装配出 notion transport（不发请求）', async () => {
  const dataDir = await tempDir()
  const stack = createTransportStack({
    config: { backend: 'notion', notion: { databaseId: '00000000-0000-0000-0000-000000000000' } },
    dataDir,
    resolveNotionToken: async () => ({ token: 'ntn_fake_token_1234567890', source: 'test' }),
  })
  const transport = await stack.transport()
  assert.equal(transport.name, 'notion')
  for (const method of ['health', 'queryTasks', 'getTask', 'createTask', 'updateTask', 'appendMessage', 'listMessages']) {
    assert.equal(typeof transport[method], 'function', `notion transport 缺少 ${method}`)
  }
})

test('backend=auto 且没 token → 降级 local，并说明原因', async () => {
  const dataDir = await tempDir()
  const stack = createTransportStack({ config: { backend: 'auto' }, dataDir, resolveNotionToken: async () => null })
  const health = await stack.health()
  assert.equal(health.ok, true, '降级后本地后端应可用')
  assert.equal(health.backend, 'local')
  assert.ok((health.fallbackReason || '').length > 0, '应说明为什么降级')
  assert.ok(health.fallbackReason.includes('token'), `实际：${health.fallbackReason}`)
})

test('token 解析每次重新读取（轮换不用重启）', async () => {
  const dataDir = await tempDir()
  let current = null
  const stack = createTransportStack({
    config: { backend: 'notion', notion: { databaseId: '00000000-0000-0000-0000-000000000000' } },
    dataDir,
    resolveNotionToken: async () => (current ? { token: current, source: 'test' } : null),
  })
  await assert.rejects(() => stack.transport(), (error) => error.code === 'NOT_CONFIGURED')
  current = 'ntn_fake_token_1234567890'
  stack.reset()
  const transport = await stack.transport()
  assert.equal(transport.name, 'notion')
})

test('describe() 不泄露完整 token / databaseId', async () => {
  const dataDir = await tempDir()
  const stack = createTransportStack({
    config: { backend: 'auto', notion: { databaseId: '12345678-1234-1234-1234-123456789abc' } },
    dataDir,
    resolveNotionToken: async () => ({ token: 'ntn_secret_should_not_appear', source: 'test' }),
  })
  const described = stack.describe()
  const text = JSON.stringify(described)
  assert.ok(!text.includes('ntn_secret_should_not_appear'))
  assert.ok(described.databaseId.includes('…'), 'databaseId 应被截断显示')
})

test('databaseId 可以从文件解析（notion-setup 自动写入的路径）', async () => {
  const dataDir = await tempDir()
  const stack = createTransportStack({
    config: { backend: 'notion', notion: {} },
    dataDir,
    resolveNotionToken: async () => ({ token: 'ntn_fake_token_1234567890', source: 'test' }),
    resolveDatabaseId: async () => ({ id: '00000000-0000-0000-0000-000000000000', source: 'file' }),
  })
  const transport = await stack.transport()
  assert.equal(transport.name, 'notion')
  assert.equal(stack.describe().databaseSource, 'file')
})

test('token 有、databaseId 文件里也没有 → NOT_CONFIGURED 且提示跑 setup', async () => {
  const dataDir = await tempDir()
  const stack = createTransportStack({
    config: { backend: 'notion', notion: {} },
    dataDir,
    resolveNotionToken: async () => ({ token: 'ntn_fake_token_1234567890', source: 'test' }),
    resolveDatabaseId: async () => null,
  })
  await assert.rejects(
    () => stack.transport(),
    (error) => error.code === 'NOT_CONFIGURED' && error.message.includes('notion-setup')
  )
})
