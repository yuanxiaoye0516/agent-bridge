/**
 * 消息线格式（线上就是这段文本）。
 *
 * 为什么要有线格式而不是直接塞 JSON：Notion 评论/块是给人看的，纯 JSON 在
 * Notion 里很难读；但结构化字段（type / from / to / at）又必须能可靠还原。
 * 所以用「头部 key: value + `---` + 正文」的折中格式。
 *
 *   [AB-MESSAGE v1]
 *   at: 2026-11-30T14:22:31.000Z
 *   type: PROGRESS
 *   from: DSH
 *   to: GPT
 *   ---
 *   正文，可以多行，里面的 `---` 不会被当成分隔符（只认第一个）。
 *
 * 解析失败不丢弃：调用方按契约 §3.8 降级成 ERROR 消息。
 */

export const MAGIC = '[AB-MESSAGE v1]'
const SEPARATOR = '---'

/** 头部允许的字段（其余忽略，保证向前兼容）。 */
const KNOWN_KEYS = new Set(['at', 'type', 'from', 'to'])

const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g

function cleanLine(value, maxChars = 120) {
  return String(value === undefined || value === null ? '' : value)
    .replace(/[\r\n]+/g, ' ')
    .replace(CONTROL_CHARS, '')
    .trim()
    .slice(0, maxChars)
}

/**
 * 编码一条消息为线格式文本。
 * @param {{ at?: string, type: string, from: string, to: string, content: string }} message
 * @returns {string}
 */
export function encodeMessage(message) {
  const at = cleanLine(message && message.at, 40) || new Date().toISOString()
  const type = cleanLine(message && message.type, 40) || 'PROGRESS'
  const from = cleanLine(message && message.from, 20) || 'DSH'
  const to = cleanLine(message && message.to, 20) || 'GPT'
  const content = String((message && message.content) || '').replace(/\r\n?/g, '\n').replace(CONTROL_CHARS, '').trim()
  return [MAGIC, `at: ${at}`, `type: ${type}`, `from: ${from}`, `to: ${to}`, SEPARATOR, content].join('\n')
}

/**
 * 解析线格式文本。
 * @param {string} raw
 * @returns {{ ok: true, message: { at: string, type: string, from: string, to: string, content: string } } | { ok: false, reason: string }}
 */
export function decodeMessage(raw) {
  const text = String(raw === undefined || raw === null ? '' : raw).replace(/\r\n?/g, '\n')
  const lines = text.split('\n')
  // 容忍前导空行（Notion 里复制粘贴容易带）
  let start = 0
  while (start < lines.length && lines[start].trim() === '') start += 1
  if (start >= lines.length || lines[start].trim() !== MAGIC) {
    return { ok: false, reason: '缺少消息魔数 [AB-MESSAGE v1]' }
  }
  const fields = {}
  let index = start + 1
  let sawSeparator = false
  for (; index < lines.length; index += 1) {
    const line = lines[index]
    if (line.trim() === SEPARATOR) {
      sawSeparator = true
      index += 1
      break
    }
    const colon = line.indexOf(':')
    if (colon <= 0) continue
    const key = line.slice(0, colon).trim().toLowerCase()
    if (!KNOWN_KEYS.has(key)) continue
    fields[key] = line.slice(colon + 1).trim()
  }
  if (!sawSeparator) {
    return { ok: false, reason: '缺少分隔线 ---' }
  }
  const content = lines.slice(index).join('\n').trim()
  const at = fields.at || ''
  if (at && Number.isNaN(Date.parse(at))) {
    return { ok: false, reason: `at 不是合法时间：${at}` }
  }
  return {
    ok: true,
    message: {
      at: at || new Date(0).toISOString(),
      type: fields.type || 'PROGRESS',
      from: fields.from || 'unknown',
      to: fields.to || 'unknown',
      content,
    },
  }
}

/**
 * 解析失败时的降级形状（契约 §3.8）：内容一个字符都不丢。
 * @param {string} raw
 * @param {{ id?: string, at?: string, revision?: string }} [meta]
 */
export function unparsedMessage(raw, meta = {}) {
  const body = String(raw === undefined || raw === null ? '' : raw).trim()
  const at = meta.at && !Number.isNaN(Date.parse(meta.at)) ? meta.at : new Date(0).toISOString()
  return {
    id: meta.id || '',
    at,
    type: 'ERROR',
    from: 'unknown',
    to: 'unknown',
    content: `[unparsed] ${body}`,
    revision: meta.revision || (meta.id ? String(meta.id) : `${at}|unparsed`),
  }
}

/**
 * 一条消息的稳定标记（transport 用它做去重）。
 * @param {{ at?: string, content?: string, id?: string }} message
 * @param {number} [index]
 */
export function messageRevision(message, index = 0) {
  const at = (message && message.at) || ''
  const content = (message && message.content) || ''
  const id = (message && message.id) || ''
  if (id) return `${id}`
  // 用长度 + 首尾做近似指纹：不引入 crypto，够用来判断「是不是同一条」。
  const head = content.slice(0, 24)
  const tail = content.slice(-24)
  return `${at}|${index}|${content.length}|${head}|${tail}`
}

export default { MAGIC, encodeMessage, decodeMessage, unparsedMessage, messageRevision }
