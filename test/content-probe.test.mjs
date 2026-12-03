/**
 * 离线测试：Gemini 轮询接入本地 ChatGPT Content Studio 探测钩子（fail-open + 隐私隔离不泄露）。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import { promises as fs } from 'node:fs'
import { runContentSyncProbe } from '../gemini/lib/content-probe.mjs'

test('bridge 缺失时 fail-open 返回 skipped=true', async () => {
  const res = await runContentSyncProbe({
    bridgePath: path.join(os.tmpdir(), `nonexistent-bridge-${Date.now()}.mjs`),
  })
  assert.equal(res.ok, true)
  assert.equal(res.skipped, true)
  assert.equal(res.reason, 'content_studio_not_present')
})

test('bridge 抛错时 fail-open 返回 ok=false 而不阻塞主轮询', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ab-probe-err-'))
  const fakeBridge = path.join(tmpDir, 'bad_bridge.mjs')
  await fs.writeFile(fakeBridge, 'export async function runLocalContentProbe() { throw new Error("boom") }\n', 'utf8')
  const res = await runContentSyncProbe({ bridgePath: fakeBridge })
  assert.equal(res.ok, false)
  assert.equal(res.error, 'boom')
})

test('poller_bridge 使用隔离临时配置成功探测', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ab-probe-ok-'))
  const cfgPath = path.join(tmpDir, 'studio.config.json')
  const fakeBridge = path.join(tmpDir, 'ok_bridge.mjs')
  await fs.writeFile(
    fakeBridge,
    'export async function runLocalContentProbe({ configPath }) { return { ok: true, configPath, archiveStats: { totalIndexed: 0, eligibleForContent: 0 } } }\n',
    'utf8',
  )
  await fs.writeFile(
    cfgPath,
    JSON.stringify({
      dataDir: path.join(tmpDir, 'data'),
      reviewQueueDir: path.join(tmpDir, 'review'),
      poller: { enabled: true },
    }),
    'utf8',
  )
  const res = await runContentSyncProbe({ bridgePath: fakeBridge, configPath: cfgPath, checkListener: false })
  assert.equal(res.ok, true)
  assert.equal(res.archiveStats.totalIndexed, 0)
  assert.equal(res.archiveStats.eligibleForContent, 0)
})
