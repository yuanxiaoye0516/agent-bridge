/**
 * 装配级冒烟：用假 ctx 真的 apply 一遍 index.js，再从注册表里调工具。
 *
 * 这个测试的价值在于：它覆盖了「插件能不能装起来」——包括 boot 顺序、gated actions、
 * 工具 schema/render、错误收敛。真实 DSH 里还有服务注入差异，见 TEST-REPORT.md。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import { promises as fs } from 'node:fs'
import { apply } from '../index.js'

function fakeCtx() {
  const tools = new Map()
  const effects = []
  const ctx = {
    get(name) {
      if (name === 'logger') return { info() {}, warn() {}, error() {} }
      return undefined
    },
    effect(fn) {
      const dispose = fn()
      effects.push(dispose)
      return dispose
    },
    on() {
      return () => {}
    },
    tools: {
      register(definition) {
        tools.set(definition.name, definition)
      },
    },
  }
  return { ctx, tools, effects }
}

async function boot() {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ab-plugin-'))
  const { ctx, tools, effects } = fakeCtx()
  apply(ctx, {
    dataDir,
    backend: 'local',
    poll: { enabled: false },
    dispatch: { enabled: false },
  })
  return { dataDir, ctx, tools, effects }
}

test('插件能装配起来，10 个 bridge_* 工具都在', async () => {
  const { tools } = await boot()
  const expected = [
    'bridge_status', 'bridge_sync', 'bridge_inbox', 'bridge_accept', 'bridge_report',
    'bridge_reply', 'bridge_submit_review', 'bridge_apply_feedback', 'bridge_complete', 'bridge_cancel',
  ]
  for (const name of expected) {
    assert.ok(tools.has(name), `缺少工具 ${name}`)
    const definition = tools.get(name)
    assert.equal(typeof definition.execute, 'function', `${name} 缺 execute`)
    assert.ok(definition.description.length > 10, `${name} 描述太短`)
    assert.equal(definition.parameters.type, 'object')
    assert.equal(typeof definition.output.render, 'function')
  }
})

test('bridge_status 能跑通并报告真实后端', async () => {
  const { tools, dataDir } = await boot()
  const result = await tools.get('bridge_status').execute({})
  assert.equal(result.ok, true)
  assert.ok(result.text.includes('Agent Bridge 状态'))
  assert.ok(result.text.includes('本地') || result.text.includes('local'), `实际输出：${result.text.slice(0, 200)}`)
  assert.ok(result.text.includes(dataDir) || result.text.includes('后端'), '应说明数据目录或后端')
})

test('工具返回值经过 render 后是文本块', async () => {
  const { tools } = await boot()
  const definition = tools.get('bridge_inbox')
  const result = await definition.execute({})
  const rendered = definition.output.render({}, result)
  assert.ok(Array.isArray(rendered))
  assert.equal(rendered[0].type, 'text')
  assert.equal(typeof rendered[0].text, 'string')
})

test('bridge_inbox 空库时给的是可执行提示，不是报错', async () => {
  const { tools } = await boot()
  const result = await tools.get('bridge_inbox').execute({})
  assert.equal(result.ok, true)
  assert.ok(result.text.includes('收件箱空'))
})

test('未配置 Notion 时降级本地，bridge_status 说明原因而不是挂掉', async () => {
  const { tools } = await boot()
  const result = await tools.get('bridge_status').execute({ verbose: true })
  assert.equal(result.ok, true)
  assert.ok(result.text.includes('降级') || result.text.includes('本地'), `实际：${result.text.slice(0, 300)}`)
})

test('调用工具失败时返回可读错误而不是抛异常', async () => {
  const { tools } = await boot()
  const result = await tools.get('bridge_accept').execute({ id: '不存在的任务' })
  assert.equal(result.ok, false)
  assert.ok(/NOT_FOUND|INVALID_ARGUMENT/.test(result.text), `实际：${result.text}`)
})
