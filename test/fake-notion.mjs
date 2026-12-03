/**
 * 内存版 Notion API 模拟器（只实现本插件用到的端点）。
 *
 * 目的：让 `notion-transport` + `actions` + 状态机在**真实 HTTP 形状**上跑一遍，
 * 而不是两边各自拿假对象互相骗。覆盖：
 *   GET  /users/me
 *   GET  /databases/:id
 *   POST /databases/:id/query      （filter: and / or / property select|checkbox|title|rich_text / timestamp after）
 *   POST /pages                    （parent.database_id + properties）
 *   GET  /pages/:id
 *   PATCH /pages/:id
 *   GET  /blocks/:id/children      （分页）
 *   PATCH /blocks/:id/children     （追加，支持 children 嵌套）
 *   DELETE /blocks/:id
 *   GET  /comments?block_id=...    （页面级）
 *   POST /comments
 *
 * 故意不实现：上传文件、OAuth、数据库创建、block 级 inline 评论、搜索。
 */

import { AGENT_TASKS_PROPERTIES } from '../lib/notion-schema.mjs'

const BASE_TIME = Date.now() - 6 * 3600 * 1000

function isoAt(step) {
  return new Date(BASE_TIME + step * 1000).toISOString()
}

function plain(richText) {
  if (!Array.isArray(richText)) return ''
  return richText.map((item) => (item && item.text && typeof item.text.content === 'string' ? item.text.content : '')).join('')
}

/** 把建库用的 schema 转成「GET /databases 返回的样子」（每个属性带 type）。 */
function withTypeFields(properties) {
  const result = {}
  for (const [name, definition] of Object.entries(properties || {})) {
    const type = Object.keys(definition)[0]
    result[name] = { id: `prop-${name}`, name, type, [type]: definition[type] || {} }
  }
  return result
}

function json(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function errorPayload(code, message, status) {
  return json({ object: 'error', status, code, message }, status)
}

/** Notion 的 filter 是一棵小树；这里只实现本插件用到的形状。 */
function evalFilter(page, filter) {
  if (!filter || typeof filter !== 'object') return true
  if (Array.isArray(filter.and)) return filter.and.every((child) => evalFilter(page, child))
  if (Array.isArray(filter.or)) return filter.or.some((child) => evalFilter(page, child))
  if (filter.timestamp === 'last_edited_time' && filter.last_edited_time) {
    const after = Date.parse(filter.last_edited_time.after || '')
    if (Number.isFinite(after)) return (Date.parse(page.last_edited_time) || 0) > after
    return true
  }
  if (!filter.property) return true
  const property = page.properties[filter.property]
  if (!property) return false
  if (filter.select) return (property.select && property.select.name) === filter.select.equals
  if (filter.checkbox) return property.checkbox === filter.checkbox.equals
  if (filter.title) return plain(property.title) === filter.title.equals
  if (filter.rich_text) return plain(property.rich_text) === filter.rich_text.equals
  if (filter.date) {
    const start = property.date && property.date.start
    if (filter.date.after) return (Date.parse(start) || 0) > Date.parse(filter.date.after)
    if (filter.date.equals) return start === filter.date.equals
  }
  return true
}

/**
 * @param {{ databaseId?: string, botName?: string, pageSize?: number }} [options]
 */
export function createFakeNotion(options = {}) {
  const databaseId = options.databaseId || '11111111-1111-4111-8111-111111111111'
  const botName = options.botName || 'Agent Bridge Test Bot'
  const pageSize = Number.isFinite(options.pageSize) ? options.pageSize : 100
  /** 评论作者 id：默认是本 fake bot 自己；测试 GPT 写入时用 setCommentAuthor 切换。 */
  let commentAuthorId = options.commentAuthorId || 'bot-user-id'
  /** 下一条评论的 created_time 覆盖（测试「评论没写 at」的排序用）。 */
  let nextCommentTime = ''

  let step = 0
  const pages = new Map()
  /** @type {Map<string, { id, type, richText, parentId, children: string[], createdTime }>} */
  const blocks = new Map()
  /** 父容器 id（页面 id 或块 id）→ 子块 id 顺序 */
  const childrenOf = new Map()
  /** 页面 id → 评论数组 */
  const comments = new Map()
  const requests = []
  /** @type {Map<string, object>} */
  const databases = new Map()
  databases.set(databaseId, {
    object: 'database',
    id: databaseId,
    title: [{ type: 'text', text: { content: 'Agent Tasks' } }],
    parent: { type: 'page_id', page_id: '00000000-0000-4000-8000-000000000000' },
    url: `https://www.notion.so/${databaseId.replace(/-/g, '')}`,
    properties: withTypeFields(AGENT_TASKS_PROPERTIES),
  })

  function nextId() {
    step += 1
    const suffix = String(step).padStart(12, '0')
    return `aaaaaaaa-bbbb-4ccc-8ddd-${suffix}`
  }

  function nextTime() {
    step += 1
    return isoAt(step)
  }

  function pageOf(id) {
    const key = String(id || '').toLowerCase()
    return pages.get(key) || null
  }

  function listChildren(parentId) {
    return (childrenOf.get(parentId) || []).map((id) => blocks.get(id)).filter(Boolean)
  }

  function blockJson(block) {
    const childIds = childrenOf.get(block.id) || []
    const payload = { rich_text: block.richText }
    if (childIds.length > 0) {
      payload.children = childIds.map((id) => {
        const child = blocks.get(id)
        return child ? blockJson(child) : null
      }).filter(Boolean)
    }
    return {
      object: 'block',
      id: block.id,
      type: block.type,
      created_time: block.createdTime,
      last_edited_time: block.createdTime,
      has_children: childIds.length > 0,
      [block.type]: payload,
    }
  }

  function createBlock(input, parentId) {
    const id = input.id || nextId()
    const type = input.type
    const body = input[type] && typeof input[type] === 'object' ? input[type] : {}
    const block = {
      id,
      type,
      richText: Array.isArray(body.rich_text) ? body.rich_text : [],
      parentId,
      createdTime: nextTime(),
    }
    blocks.set(id, block)
    const container = childrenOf.get(parentId) || []
    container.push(id)
    childrenOf.set(parentId, container)
    if (Array.isArray(body.children)) {
      for (const child of body.children) createBlock(child, id)
    }
    return block
  }

  function deleteBlock(id) {
    const block = blocks.get(id)
    if (!block) return false
    for (const childId of [...(childrenOf.get(id) || [])]) deleteBlock(childId)
    childrenOf.delete(id)
    blocks.delete(id)
    const container = childrenOf.get(block.parentId) || []
    childrenOf.set(block.parentId, container.filter((item) => item !== id))
    return true
  }

  function queryPages(targetDatabaseId, body = {}) {
    let rows = [...pages.values()].filter((page) => page.parent && page.parent.database_id === targetDatabaseId)
    if (body.filter) rows = rows.filter((page) => evalFilter(page, body.filter))
    const sorts = Array.isArray(body.sorts) ? body.sorts : []
    rows.sort((left, right) => {
      for (const sort of sorts) {
        const field = sort.timestamp === 'last_edited_time' ? 'last_edited_time' : sort.property
        const a = sort.timestamp ? Date.parse(left[field]) || 0 : plain(left.properties?.[field]?.title)
        const b = sort.timestamp ? Date.parse(right[field]) || 0 : plain(right.properties?.[field]?.title)
        const diff = typeof a === 'number' ? a - b : String(a).localeCompare(String(b))
        if (diff !== 0) return sort.direction === 'descending' ? -diff : diff
      }
      return 0
    })
    const size = Math.min(pageSize, Math.max(1, Number(body.page_size) || 100))
    const start = Number(body.start_cursor) || 0
    const slice = rows.slice(start, start + size)
    return {
      object: 'list',
      results: slice,
      has_more: start + size < rows.length,
      next_cursor: start + size < rows.length ? String(start + size) : null,
    }
  }

  /** 供 createNotionClient({ fetchImpl }) 用。 */
  async function fetchImpl(url, init = {}) {
    const requestUrl = new URL(String(url))
    const method = String(init.method || 'GET').toUpperCase()
    const path = requestUrl.pathname.replace(/^\/v1/, '')
    const body = typeof init.body === 'string' && init.body ? JSON.parse(init.body) : {}
    requests.push({ method, path, body })

    // GET /users/me
    if (method === 'GET' && path === '/users/me') {
      return json({ object: 'user', id: 'bot-user-id', name: botName, type: 'bot' })
    }

    // POST /databases（notion-setup.mjs 用）
    if (method === 'POST' && path === '/databases') {
      const parentPageId = body.parent && body.parent.page_id ? String(body.parent.page_id).toLowerCase() : ''
      if (!parentPageId) return errorPayload('validation_error', 'parent.page_id 缺失', 400)
      const id = nextId()
      const database = {
        object: 'database',
        id,
        title: Array.isArray(body.title) ? body.title : [{ type: 'text', text: { content: 'Untitled' } }],
        parent: { type: 'page_id', page_id: parentPageId },
        url: `https://www.notion.so/${id.replace(/-/g, '')}`,
        properties: withTypeFields(body.properties),
      }
      databases.set(id.toLowerCase(), database)
      return json(database)
    }

    // GET /databases/:id
    const databaseMatch = path.match(/^\/databases\/([^/]+)$/)
    if (method === 'GET' && databaseMatch) {
      const database = databases.get(databaseMatch[1].toLowerCase())
      if (!database) return errorPayload('object_not_found', '数据库不存在', 404)
      return json(database)
    }

    // POST /databases/:id/query
    const queryMatch = path.match(/^\/databases\/([^/]+)\/query$/)
    if (method === 'POST' && queryMatch) {
      const targetDatabaseId = queryMatch[1].toLowerCase()
      if (!databases.has(targetDatabaseId)) return errorPayload('object_not_found', '数据库不存在', 404)
      return json(queryPages(targetDatabaseId, body))
    }

    // POST /pages
    if (method === 'POST' && path === '/pages') {
      const parentDatabase = body.parent && body.parent.database_id ? String(body.parent.database_id).toLowerCase() : ''
      if (!parentDatabase || !databases.has(parentDatabase)) {
        return errorPayload('validation_error', `parent database 不存在：${parentDatabase || '(缺失)'}`, 400)
      }
      const id = nextId()
      const time = nextTime()
      const page = {
        object: 'page',
        id,
        created_time: time,
        last_edited_time: time,
        url: `https://www.notion.so/${id.replace(/-/g, '')}`,
        parent: { type: 'database_id', database_id: parentDatabase },
        properties: JSON.parse(JSON.stringify(body.properties || {})),
      }
      pages.set(id.toLowerCase(), page)
      if (Array.isArray(body.children)) {
        for (const child of body.children) createBlock(child, id)
      }
      return json(page)
    }

    // /pages/:id
    const pageMatch = path.match(/^\/pages\/([^/]+)$/)
    if (pageMatch) {
      const page = pageOf(pageMatch[1])
      if (!page) return errorPayload('object_not_found', '页面不存在', 404)
      if (method === 'GET') return json(page)
      if (method === 'PATCH') {
        const incoming = body.properties && typeof body.properties === 'object' ? body.properties : {}
        for (const [name, value] of Object.entries(incoming)) {
          page.properties[name] = JSON.parse(JSON.stringify(value))
        }
        page.last_edited_time = nextTime()
        return json(page)
      }
    }

    // /blocks/:id/children
    const childrenMatch = path.match(/^\/blocks\/([^/]+)\/children$/)
    if (childrenMatch) {
      const parentId = childrenMatch[1].toLowerCase()
      const isPage = Boolean(pageOf(parentId))
      const isBlock = blocks.has(parentId)
      if (!isPage && !isBlock) return errorPayload('object_not_found', '块或页面不存在', 404)
      if (method === 'GET') {
        const all = listChildren(parentId).map(blockJson)
        const size = Math.min(pageSize, Math.max(1, Number(requestUrl.searchParams.get('page_size')) || 100))
        const start = Number(requestUrl.searchParams.get('start_cursor')) || 0
        const slice = all.slice(start, start + size)
        return json({
          object: 'list',
          results: slice,
          has_more: start + size < all.length,
          next_cursor: start + size < all.length ? String(start + size) : null,
        })
      }
      if (method === 'PATCH') {
        // 复刻真实 Notion 的坑（2026-12-01 实测）：heading_1/2/3 只有在创建时带 children
        // 才允许后来追加；has_children=false 的 heading 追加会被 400 拒绝。
        // 模拟器必须复刻这条，否则「整页重建」方案之外的分节写法会在模拟器里假通过。
        const targetBlock = blocks.get(parentId)
        if (
          targetBlock &&
          ['heading_1', 'heading_2', 'heading_3'].includes(targetBlock.type) &&
          (childrenOf.get(parentId) || []).length === 0
        ) {
          return errorPayload('validation_error', 'Block does not support children.', 400)
        }
        const created = []
        for (const child of Array.isArray(body.children) ? body.children : []) {
          if (!child || typeof child !== 'object' || typeof child.type !== 'string') {
            return errorPayload('validation_error', 'children 里有非法块', 400)
          }
          created.push(blockJson(createBlock(child, parentId)))
        }
        const page = pageOf(parentId)
        if (page) page.last_edited_time = nextTime()
        return json({ object: 'list', results: created, has_more: false, next_cursor: null })
      }
    }

    // DELETE /blocks/:id
    const deleteMatch = path.match(/^\/blocks\/([^/]+)$/)
    if (method === 'DELETE' && deleteMatch) {
      const removed = deleteBlock(deleteMatch[1].toLowerCase())
      if (!removed) return errorPayload('object_not_found', '块不存在', 404)
      return json({ object: 'block', id: deleteMatch[1], archived: true })
    }

    // POST /comments
    if (method === 'POST' && path === '/comments') {
      const parent = body.parent || {}
      const pageId = String(parent.page_id || parent.block_id || '').toLowerCase()
      if (!pageOf(pageId)) return errorPayload('object_not_found', '评论父页面不存在', 404)
      const list = comments.get(pageId) || []
      const comment = {
        object: 'comment',
        id: `comment-${nextId()}`,
        created_time: nextCommentTime || nextTime(),
        last_edited_time: null,
        parent: { type: 'page_id', page_id: pageId },
        rich_text: Array.isArray(body.rich_text) ? body.rich_text : [],
        created_by: { object: 'user', id: commentAuthorId },
      }
      nextCommentTime = ''
      list.push(comment)
      comments.set(pageId, list)
      return json(comment)
    }

    // GET /comments?block_id=...
    if (method === 'GET' && path === '/comments') {
      const blockId = String(requestUrl.searchParams.get('block_id') || '').toLowerCase()
      const list = comments.get(blockId) || []
      const size = Math.min(pageSize, Math.max(1, Number(requestUrl.searchParams.get('page_size')) || 100))
      const start = Number(requestUrl.searchParams.get('start_cursor')) || 0
      const slice = list.slice(start, start + size)
      return json({
        object: 'list',
        results: slice,
        has_more: start + size < list.length,
        next_cursor: start + size < list.length ? String(start + size) : null,
      })
    }

    return errorPayload('invalid_request_url', `模拟器未实现：${method} ${path}`, 400)
  }

  return {
    databaseId,
    botName,
    fetch: fetchImpl,
    requests,
    /** 切换「下一条评论的作者」（模拟 GPT / Gemini 用自己的账号写评论）。 */
    setCommentAuthor(id) {
      commentAuthorId = String(id || 'bot-user-id')
    },
    /** 覆盖下一条评论的 created_time（ISO）；用于测试没有 at 字段时的排序兜底。 */
    setNextCommentTime(iso) {
      nextCommentTime = String(iso || '')
    },
    getCommentAuthor() {
      return commentAuthorId
    },
    /** 测试需要「GPT 直接在 Notion UI 里改了页面」时用。 */
    readPage(id) {
      return pageOf(id)
    },
    readComments(id) {
      return [...(comments.get(String(id).toLowerCase()) || [])]
    },
    /** 测试里检查 POST /databases 建出来的库（schema 是否按契约写）。 */
    getDatabase(id) {
      return databases.get(String(id).toLowerCase()) || null
    },
    /** 故意把某个属性改坏，用于 doctor 的负向用例。 */
    breakProperty(databaseIdToBreak, propertyName, actualType) {
      const database = databases.get(String(databaseIdToBreak).toLowerCase())
      if (!database) return
      database.properties[propertyName] = { id: `prop-${propertyName}`, name: propertyName, type: actualType }
    },
    blockCount() {
      return blocks.size
    },
    resetLog() {
      requests.length = 0
    },
  }
}

export default createFakeNotion
