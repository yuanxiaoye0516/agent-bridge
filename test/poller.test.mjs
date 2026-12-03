/**
 * 轮询器单测：只管「什么时候跑 / 失败怎么退避」。
 * 用 trigger() 直接驱动，不依赖真实定时器等待。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { createPoller } from '../lib/poller.mjs'

function fakeStore() {
  const state = { attempt: 0, nextAt: '', lastFailureAt: '' }
  return {
    setBackoff(attempt, nextAt, lastFailureAt) {
      state.attempt = attempt
      state.nextAt = nextAt
      state.lastFailureAt = lastFailureAt
    },
    getBackoff() {
      return { ...state }
    },
    raw: state,
  }
}

test('未启用时不启动定时器', () => {
  const store = fakeStore()
  const poller = createPoller({ runOnce: async () => ({ ok: true }), store, config: { enabled: false } })
  poller.start()
  assert.equal(poller.running, false)
  assert.equal(poller.state.enabled, false)
})

test('启动后 running=true，停止后 running=false', () => {
  const store = fakeStore()
  const poller = createPoller({ runOnce: async () => ({ ok: true }), store, config: { intervalSeconds: 60 } })
  poller.start()
  assert.equal(poller.running, true)
  poller.stop()
  assert.equal(poller.running, false)
})

test('成功一轮后计数增加、错误清空', async () => {
  const store = fakeStore()
  const poller = createPoller({
    runOnce: async () => ({ ok: true, scanned: 2, claimed: 1 }),
    store,
    config: { intervalSeconds: 60 },
  })
  poller.start()
  const result = await poller.trigger('test')
  assert.equal(result.ok, true)
  assert.equal(poller.state.runs, 1)
  assert.equal(poller.state.failures, 0)
  assert.equal(poller.state.lastError, '')
  assert.equal(poller.state.nextRunAt !== '', true)
  poller.stop()
})

test('失败一轮后进入退避，并记录错误', async () => {
  const store = fakeStore()
  let shouldFail = true
  const poller = createPoller({
    runOnce: async () => {
      if (shouldFail) {
        const error = new Error('网络抖动')
        error.code = 'NETWORK'
        throw error
      }
      return { ok: true }
    },
    store,
    config: { intervalSeconds: 60, maxBackoffSeconds: 900 },
  })
  poller.start()
  const failed = await poller.trigger('test')
  assert.equal(failed.ok, false)
  assert.equal(poller.state.failures, 1)
  assert.ok(poller.state.lastError.includes('网络抖动'))
  assert.ok(poller.state.lastError.includes('NETWORK'))
  assert.ok(store.raw.attempt >= 1, '应把退避次数写进 store')
  assert.ok(store.raw.nextAt, '应算出下次重试时间')

  shouldFail = false
  const recovered = await poller.trigger('retry')
  assert.equal(recovered.ok, true)
  assert.equal(poller.state.failures, 0, '成功后退避应清零')
  poller.stop()
})

test('退避间隔随失败次数指数增长且有上限', async () => {
  const store = fakeStore()
  const poller = createPoller({
    runOnce: async () => {
      throw new Error('总是失败')
    },
    store,
    log: () => {},
    config: { intervalSeconds: 15, maxBackoffSeconds: 60 },
  })
  poller.start()
  const delays = []
  for (let index = 0; index < 5; index += 1) {
    await poller.trigger('test')
    const next = Date.parse(poller.state.nextRunAt) - Date.now()
    delays.push(next)
  }
  // 15s → 30s → 60s 封顶（带 ±20% 抖动）
  assert.ok(delays[0] >= 12_000 && delays[0] <= 18_000, `第 1 次：${delays[0]}`)
  assert.ok(delays[1] >= 24_000 && delays[1] <= 36_000, `第 2 次：${delays[1]}`)
  for (const delay of delays.slice(2)) {
    assert.ok(delay >= 48_000 && delay <= 72_000, `封顶后：${delay}`)
  }
  poller.stop()
})

test('intervalSeconds 有下限，防止配置写成 1 秒打爆 Notion', () => {
  const store = fakeStore()
  const poller = createPoller({ runOnce: async () => ({ ok: true }), store, config: { intervalSeconds: 1 } })
  assert.equal(poller.state.intervalSeconds, 15)
})

test('轮询进行中再触发不会并发跑两份', async () => {
  const store = fakeStore()
  let running = 0
  let maxConcurrent = 0
  const poller = createPoller({
    runOnce: async () => {
      running += 1
      maxConcurrent = Math.max(maxConcurrent, running)
      await new Promise((resolve) => setTimeout(resolve, 30))
      running -= 1
      return { ok: true }
    },
    store,
    config: { intervalSeconds: 60 },
  })
  poller.start()
  const [a, b] = await Promise.all([poller.trigger('a'), poller.trigger('b')])
  assert.equal(maxConcurrent, 1, '同一时刻只能有一轮在跑')
  assert.ok(a && b)
  poller.stop()
})
