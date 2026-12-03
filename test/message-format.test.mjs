import test from 'node:test'
import assert from 'node:assert/strict'
import { encodeMessage, decodeMessage, unparsedMessage, messageRevision, MAGIC } from '../lib/message-format.mjs'

test('编码/解析往返：字段完全一致', () => {
  const original = {
    at: '2026-11-30T14:22:31.000Z',
    type: 'PROGRESS',
    from: 'DSH',
    to: 'GPT',
    content: '第一阶段完成。\n\n- 状态机\n- 测试',
  }
  const encoded = encodeMessage(original)
  assert.ok(encoded.startsWith(MAGIC))
  const decoded = decodeMessage(encoded)
  assert.equal(decoded.ok, true)
  assert.deepEqual(decoded.message, original)
})

test('正文里的 --- 不会被当成分隔符（只认第一个）', () => {
  const content = '第一行\n---\n第二行\n---\n第三行'
  const decoded = decodeMessage(encodeMessage({ type: 'PROGRESS', from: 'DSH', to: 'GPT', content }))
  assert.equal(decoded.ok, true)
  assert.equal(decoded.message.content, content)
})

test('容忍前导空行与未知头部字段', () => {
  const raw = `\n\n${MAGIC}\nat: 2026-11-30T00:00:00.000Z\ntype: ACK\nfrom: DSH\nto: GPT\nfoo: bar\n---\n好的`
  const decoded = decodeMessage(raw)
  assert.equal(decoded.ok, true)
  assert.equal(decoded.message.type, 'ACK')
  assert.equal(decoded.message.content, '好的')
})

test('缺魔数 → 解析失败（调用方据此降级，不丢内容）', () => {
  const decoded = decodeMessage('这是一条没有魔数的消息')
  assert.equal(decoded.ok, false)
  assert.ok(decoded.reason.includes('魔数'))
})

test('缺分隔线 → 解析失败', () => {
  const decoded = decodeMessage(`${MAGIC}\ntype: ACK\nfrom: DSH\nto: GPT\n正文`)
  assert.equal(decoded.ok, false)
  assert.ok(decoded.reason.includes('分隔线'))
})

test('at 非法 → 解析失败', () => {
  const decoded = decodeMessage(`${MAGIC}\nat: 昨天\ntype: ACK\nfrom: DSH\nto: GPT\n---\n正文`)
  assert.equal(decoded.ok, false)
})

test('unparsedMessage：内容一个字都不丢，标成 ERROR', () => {
  const raw = 'GPT 随手写的一段话，没有线格式'
  const message = unparsedMessage(raw, { id: 'm1', at: '2026-11-30T00:00:00.000Z' })
  assert.equal(message.type, 'ERROR')
  assert.equal(message.from, 'unknown')
  assert.ok(message.content.startsWith('[unparsed] '))
  assert.ok(message.content.includes(raw))
  assert.equal(message.revision, 'm1')
})

test('messageRevision：有 id 用 id，没 id 用内容指纹', () => {
  assert.equal(messageRevision({ id: 'abc' }), 'abc')
  const a = messageRevision({ at: 't', content: 'hello world' }, 0)
  const b = messageRevision({ at: 't', content: 'hello world' }, 0)
  const c = messageRevision({ at: 't', content: 'hello worle' }, 0)
  assert.equal(a, b)
  assert.notEqual(a, c)
})

test('多行正文与末尾换行在往返后保持语义', () => {
  const content = 'a\n\nb\n\n\nc'
  const decoded = decodeMessage(encodeMessage({ type: 'FINAL_REPORT', from: 'DSH', to: 'GPT', content }))
  assert.equal(decoded.ok, true)
  assert.equal(decoded.message.content, content)
})
