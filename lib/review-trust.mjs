/**
 * 可信审核校验：决定「这条 REVIEW_FEEDBACK / DECISION 到底能不能当成 GPT 的审核意见」。
 *
 * 为什么不能只按消息 type 过滤（原实现的缺陷）：
 *   - `[AB-MESSAGE v1]` 的 `from: GPT` 是**消息正文里的一个字段**，任何能写评论/正文的人
 *     都能写 `from: GPT`；它不是身份证明。
 *   - 页面正文里的消息块（body 通道）连「评论作者」都没有，只适合当通信兜底，
 *     不能用于可信审核。
 *   - 不校验作者就会把「任何拿到页面写权限的人/agent」的意见当成 GPT 的驳回或通过。
 *
 * 本模块的信任锚点，按优先级：
 *   1. 平台返回的评论作者 id（Notion `comment.created_by.id`）；
 *   2. 作者 id 必须在显式允许列表（reviewTrust.allowedAuthorIds）里；
 *   3. 不能是 DSH 自己的 bot id（禁止自审）；
 *   4. 必须是评论通道、必须发给 DSH、目标任务必须 Assigned To=DSH；
 *   5. 消息 id/fingerprint 未被处理过（防重放）。
 *
 * 诚实边界（必须写进交付文档）：
 *   - Notion 只能证明「这条评论是某个平台账号写的」。如果 GPT 的 Notion Connector
 *     用用户本人的账号写入，那么平台身份 = 用户账号：能证明「来自被授权的账号」，
 *     不能证明「文字由 GPT 模型生成而不是用户手打」。这是 Notion 侧的能力上限。
 *   - 作者 id 是平台标识，不是密码；允许列表本身不提供抗抵赖。
 *   - 校验失败一律 fail closed：不返工、不推进状态，把原因回给调用方。
 */

import { createHash } from 'node:crypto'

/** 可以触发「审核结论」的消息类型。 */
export const REVIEW_TYPES = Object.freeze(['REVIEW_FEEDBACK', 'DECISION'])

/** 作者 id 归一化：去空白、小写（Notion id 是 UUID/hex，大小写不敏感）。 */
export function normalizeAuthorId(value) {
  if (value === null || value === undefined) return ''
  return String(value).trim().toLowerCase()
}

/**
 * 组装审核策略。
 * @param {object} config - 插件 config.reviewTrust
 * @param {{ identity?: 'platform'|'simulated' }} [options]
 * @returns {{ identity: string, allowedAuthorIds: Set<string>, simulatedAuthorIds: Set<string>,
 *   allowLocalSimulated: boolean, requireCommentChannel: boolean }}
 */
export function buildReviewPolicy(config = {}, options = {}) {
  const cfg = config && typeof config === 'object' ? config : {}
  const identity = options.identity === 'simulated' ? 'simulated' : 'platform'
  const toSet = (value) => new Set((Array.isArray(value) ? value : []).map(normalizeAuthorId).filter(Boolean))
  return {
    identity,
    enforce: cfg.enforce !== false,
    allowedAuthorIds: toSet(cfg.allowedAuthorIds),
    simulatedAuthorIds: toSet(cfg.localSimulatedAuthorIds),
    allowLocalSimulated: cfg.allowLocalSimulated === true,
    requireCommentChannel: cfg.requireCommentChannel !== false,
  }
}

/** 消息的稳定去重键：有平台 id 用 id，没有就按作者+类型+时间+正文哈希。 */
export function reviewMessageKey(message) {
  if (!message || typeof message !== 'object') return 'invalid'
  if (message.id) return `id:${String(message.id)}`
  const authorId = normalizeAuthorId(message.author && message.author.id) || 'unknown'
  const type = String(message.type || '').toUpperCase()
  const at = String(message.at || '')
  const hash = createHash('sha256').update(`${authorId}|${type}|${at}|${String(message.content || '')}`).digest('hex').slice(0, 32)
  return `fp:${hash}`
}

/** 审核失败原因 → 给人看的中文说明。 */
export function describeReviewReason(code) {
  switch (code) {
    case 'task-not-owned-by-dsh':
      return '任务不是 Assigned To=DSH，DSH 不处理其他 agent 的任务'
    case 'not-review-type':
      return '不是审核结论类型（REVIEW_FEEDBACK / DECISION）'
    case 'wrong-recipient':
      return '消息不是发给 DSH 的'
    case 'body-channel':
      return '消息来自页面正文兜底通道（无平台作者信息），不能用于可信审核'
    case 'missing-author':
      return '消息缺少平台作者 id'
    case 'self-authored':
      return '消息由 DSH 自己的 bot 账号写入，不能自审'
    case 'no-allowlist-configured':
      return '未配置 reviewTrust.allowedAuthorIds，按 fail closed 拒绝'
    case 'simulated-identity':
      return '本地模拟后端不提供真实作者身份，且未开启 allowLocalSimulated'
    case 'author-not-allowlisted':
      return '作者 id 不在允许列表里'
    case 'replay':
      return '这条审核意见之前已经处理过（重放）'
    default:
      return '未通过审核作者校验'
  }
}

/**
 * 评估一批消息里的审核结论。
 *
 * @param {object} options
 * @param {object[]} options.messages - transport.listMessages 的结果（按时间正序）
 * @param {object} options.task - 归一化后的任务（必须带 assignedTo/status）
 * @param {ReturnType<typeof buildReviewPolicy>} options.policy
 * @param {string} [options.selfAuthorId] - DSH 自己的平台作者 id（防自审）
 * @param {number} [options.sinceIndex] - 只考虑这个下标之后的消息（通常是最后一条 REVIEW_REQUEST）
 * @param {string[]} [options.seenIds] - 已处理过的审核消息 key
 * @returns {{ blocked: string|null, trusted: object[], rejected: object[], skipped: number }}
 */
export function evaluateReviewMessages({ messages, task, policy, selfAuthorId = '', sinceIndex = -1, seenIds = [] } = {}) {
  const list = Array.isArray(messages) ? messages : []
  const seen = new Set((Array.isArray(seenIds) ? seenIds : []).map(String))
  const trusted = []
  const rejected = []
  let skipped = 0

  const taskOwner = String((task && task.assignedTo) || '').trim()
  if (taskOwner !== 'DSH') {
    return {
      blocked: 'task-not-owned-by-dsh',
      trusted,
      rejected,
      skipped,
    }
  }

  for (let index = 0; index < list.length; index += 1) {
    if (index <= sinceIndex) continue
    const message = list[index] || {}
    const type = String(message.type || '').trim().toUpperCase()
    if (!REVIEW_TYPES.includes(type)) {
      skipped += 1
      continue
    }
    const key = reviewMessageKey(message)
    const authorId = normalizeAuthorId(message.author && message.author.id)

    // 应急回滚开关（默认开启校验）：等价于旧版「只按 message.type 过滤」。
    // 只允许在明确知道所有能写该页面的人可信时短暂使用；doctor/工具输出会大声提示。
    if (policy.enforce === false) {
      if (seen.has(key)) {
        rejected.push({ key, message, authorId, reason: 'replay', detail: describeReviewReason('replay') })
        continue
      }
      trusted.push({
        key,
        message,
        authorId,
        declaredFrom: String(message.from || 'unknown'),
        simulated: policy.identity === 'simulated',
        unverified: true,
      })
      continue
    }

    const pushReject = (reason) => rejected.push({ key, message, authorId, reason, detail: describeReviewReason(reason) })

    if (String(message.to || '').trim() !== 'DSH') {
      pushReject('wrong-recipient')
      continue
    }
    if (policy.requireCommentChannel && message.channel !== 'comment') {
      pushReject('body-channel')
      continue
    }
    if (!authorId) {
      pushReject('missing-author')
      continue
    }
    if (selfAuthorId && authorId === normalizeAuthorId(selfAuthorId)) {
      pushReject('self-authored')
      continue
    }
    if (policy.identity === 'simulated') {
      if (!policy.allowLocalSimulated) {
        pushReject('simulated-identity')
        continue
      }
      const allowed = policy.simulatedAuthorIds.size > 0 ? policy.simulatedAuthorIds : policy.allowedAuthorIds
      if (!allowed.has(authorId)) {
        pushReject('author-not-allowlisted')
        continue
      }
    } else {
      if (policy.allowedAuthorIds.size === 0) {
        pushReject('no-allowlist-configured')
        continue
      }
      if (!policy.allowedAuthorIds.has(authorId)) {
        pushReject('author-not-allowlisted')
        continue
      }
    }
    if (seen.has(key)) {
      pushReject('replay')
      continue
    }
    trusted.push({
      key,
      message,
      authorId,
      declaredFrom: String(message.from || 'unknown'),
      simulated: policy.identity === 'simulated',
    })
  }

  return { blocked: null, trusted, rejected, skipped }
}

/** 把拒绝项拼成一段可读文本（工具输出用）。 */
export function describeRejections(rejected, limit = 5) {
  const list = Array.isArray(rejected) ? rejected : []
  return list.slice(0, limit).map((item) => {
    const at = item.message && item.message.at ? item.message.at : '未知时间'
    const declared = item.message && item.message.from ? `，正文声明 from=${item.message.from}` : ''
    const author = item.authorId ? `作者 id=${item.authorId}` : '无作者 id'
    return `- ${at} ${item.message && item.message.type ? item.message.type : '?'}：${item.detail}（${author}${declared}）`
  })
}

export default {
  REVIEW_TYPES,
  normalizeAuthorId,
  buildReviewPolicy,
  reviewMessageKey,
  describeReviewReason,
  evaluateReviewMessages,
  describeRejections,
}
