/**
 * notion-transport 测试。
 *
 * 用一个内存里的「小型 Notion」当 fakeFetch：pages / blocks / comments / databases，
 * 支持本实现用到的全部 endpoint，语义尽量贴近真实 Notion（含 last_edited_time 变化、
 * 评论分页、属性类型、块嵌套）。测试全程不联网。
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import { createNotionTransport } from '../lib/notion-transport.mjs'

const TOKEN = 'test-token'
const DEFAULT_DB_ID = 'db-1'

// ---- fake Notion --------------------------------------------------------------------

function makeResponse(status, payload) {
  const text = payload === undefined ? '' : JSON.stringify(payload)
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: { get: () => null },
    async text() {
      return text
    },
  }
}

function richTextResponse(items) {
  return (items || []).map((item) => {
    if (!item || typeof item !== 'object') {
      return { type: 'text', text: { content: '', link: null }, plain_text: '', href: null, annotations: {} }
    }
    if (item.type === 'text' && item.text) {
      const content = String(item.text.content === undefined ? '' : item.text.content)
      return { type: 'text', text: { content, link: null }, plain_text: content, href: null, annotations: {} }
    }
    if (item.type === 'mention') {
      const content = String(item.plain_text || '')
      return { type: 'mention', mention: item.mention, plain_text: content, href: null, annotations: {} }
    }
    if (item.type === 'equation') {
      const content = String((item.equation && item.equation.expression) || '')
      return { type: 'equation', equation: item.equation, plain_text: content, href: null, annotations: {} }
    }
    const content = String(item.plain_text || (item.text && item.text.content) || '')
    return { type: 'text', text: { content, link: null }, plain_text: content, href: null, annotations: {} }
  })
}

function normalizePropertyInput(name, value) {
  const base = { id: `prop-${name}` }
  if (!value || typeof value !== 'object') {
    return { ...base, type: 'rich_text', rich_text: [] }
  }
  if (Array.isArray(value.title)) {
    return { ...base, type: 'title', title: richTextResponse(value.title) }
  }
  if (Array.isArray(value.rich_text)) {
    return { ...base, type: 'rich_text', rich_text: richTextResponse(value.rich_text) }
  }
  if (value.select !== undefined) {
    if (value.select === null) return { ...base, type: 'select', select: null }
    return {
      ...base,
      type: 'select',
      select: { id: `opt-${value.select.name}`, name: String(value.select.name), color: 'default' },
    }
  }
  if (typeof value.checkbox === 'boolean') {
    return { ...base, type: 'checkbox', checkbox: value.checkbox }
  }
  if (value.date !== undefined) {
    if (value.date === null) return { ...base, type: 'date', date: null }
    return { ...base, type: 'date', date: { start: value.date.start, end: null, time_zone: null } }
  }
  return { ...base, type: 'rich_text', rich_text: [] }
}

function createFakeNotion(options = {}) {
  const expectedToken = options.token || TOKEN
  const state = {
    clock: Date.parse('2026-01-01T00:00:00.000Z'),
    pages: new Map(),
    blocks: new Map(),
    comments: [],
    databases: new Map(),
    pageSeq: 0,
    blockSeq: 0,
    commentSeq: 0,
    commentCharLimit: Infinity,
    requests: [],
  }

  function isoNow() {
    return new Date(state.clock).toISOString()
  }

  function tick() {
    state.clock += 1000
    return isoNow()
  }

  state.databases.set(DEFAULT_DB_ID, {
    id: DEFAULT_DB_ID,
    object: 'database',
    title: [{ type: 'text', text: { content: 'Agent Tasks', link: null }, plain_text: 'Agent Tasks' }],
    url: `https://www.notion.so/${DEFAULT_DB_ID}`,
    properties: {},
  })
  // 只认识默认的 db-1；传别的 id 就是「数据库不可访问」场景。

  function makePage({ properties, parent }) {
    state.pageSeq += 1
    const id = `page-${String(state.pageSeq).padStart(4, '0')}`
    const created = tick()
    const page = {
      id,
      object: 'page',
      parent,
      url: `https://www.notion.so/${id.replace(/-/g, '')}`,
      created_time: created,
      last_edited_time: created,
      properties: {},
      children: [],
    }
    for (const [name, value] of Object.entries(properties || {})) {
      page.properties[name] = normalizePropertyInput(name, value)
    }
    state.pages.set(id, page)
    return page
  }

  function pageResponse(page) {
    return {
      object: 'page',
      id: page.id,
      created_time: page.created_time,
      last_edited_time: page.last_edited_time,
      url: page.url,
      parent: page.parent,
      archived: false,
      properties: page.properties,
    }
  }

  function makeBlock(request, parentId, pageId) {
    state.blockSeq += 1
    const type = request.type
    const payload = (type && request[type]) || {}
    const record = {
      id: `block-${String(state.blockSeq).padStart(5, '0')}`,
      object: 'block',
      type,
      parentId,
      pageId,
      rich_text: richTextResponse(payload.rich_text),
      checked: payload.checked,
      language: payload.language,
      children: [],
      created_time: isoNow(),
      last_edited_time: isoNow(),
    }
    state.blocks.set(record.id, record)
    for (const childRequest of payload.children || []) {
      const child = makeBlock(childRequest, record.id, pageId)
      record.children.push(child.id)
    }
    return record
  }

  function blockResponse(record) {
    const payload = { rich_text: record.rich_text }
    if (record.type === 'code') payload.language = record.language || 'plain text'
    if (record.type === 'to_do') payload.checked = record.checked === true
    return {
      object: 'block',
      id: record.id,
      type: record.type,
      created_time: record.created_time,
      last_edited_time: record.last_edited_time,
      has_children: record.children.length > 0,
      archived: false,
      in_trash: false,
      parent: { type: 'page_id', page_id: record.pageId },
      [record.type]: payload,
    }
  }

  function childrenIds(parentId) {
    const page = state.pages.get(parentId)
    if (page) return page.children
    const block = state.blocks.get(parentId)
    if (block) return block.children
    return null
  }

  function touchPageOf(parentId) {
    const page = state.pages.get(parentId)
    if (page) {
      page.last_edited_time = tick()
      return
    }
    const block = state.blocks.get(parentId)
    if (!block) return
    const ancestorPage = state.pages.get(block.pageId)
    if (ancestorPage) ancestorPage.last_edited_time = tick()
  }

  function deleteBlockDeep(blockId) {
    const block = state.blocks.get(blockId)
    if (!block) return
    for (const childId of [...block.children]) deleteBlockDeep(childId)
    state.blocks.delete(blockId)
  }

  function commentResponse(comment) {
    return {
      object: 'comment',
      id: comment.id,
      parent: { type: 'page_id', page_id: comment.page_id },
      discussion_id: 'discussion-1',
      created_time: comment.created_time,
      last_edited_time: comment.created_time,
      created_by: { object: 'user', id: 'bot-1' },
      rich_text: comment.rich_text,
    }
  }

  function paginate(items, pageSize, startCursor) {
    const size = Math.min(100, Math.max(1, Number(pageSize) || 50))
    const offset = Number(startCursor) || 0
    const slice = items.slice(offset, offset + size)
    const next = offset + size
    const hasMore = next < items.length
    return {
      object: 'list',
      results: slice,
      has_more: hasMore,
      next_cursor: hasMore ? String(next) : null,
    }
  }

  function matchesFilter(page, filter) {
    if (!filter) return true
    if (Array.isArray(filter.or)) return filter.or.some((item) => matchesFilter(page, item))
    if (Array.isArray(filter.and)) return filter.and.every((item) => matchesFilter(page, item))
    if (filter.timestamp === 'last_edited_time' && filter.last_edited_time) {
      const after = filter.last_edited_time.after
      if (!after) return true
      return Date.parse(page.last_edited_time) > Date.parse(after)
    }
    if (filter.property) {
      const prop = page.properties[filter.property]
      if (filter.select && prop && prop.select) return prop.select.name === filter.select.equals
      if (filter.rich_text) {
        return prop && prop.rich_text ? prop.rich_text.map((t) => t.plain_text).join('') === filter.rich_text.equals : false
      }
      return false
    }
    return true
  }

  function listPagesInDatabase(databaseId) {
    return [...state.pages.values()].filter(
      (page) => page.parent && page.parent.type === 'database_id' && page.parent.database_id === databaseId,
    )
  }

  async function fetchImpl(inputUrl, init = {}) {
    const url = new URL(String(inputUrl))
    const method = String(init.method || 'GET').toUpperCase()
    const headers = init.headers || {}
    state.requests.push({ method, path: url.pathname, search: url.search, headers, body: init.body })
    if (headers.Authorization !== `Bearer ${expectedToken}`) {
      return makeResponse(401, { object: 'error', status: 401, code: 'unauthorized', message: 'API token is invalid.' })
    }
    if (!headers['Notion-Version']) {
      return makeResponse(400, { object: 'error', status: 400, code: 'missing_version', message: 'Notion-Version header is required.' })
    }
    const body = init.body ? JSON.parse(init.body) : undefined
    const path = url.pathname
    const query = url.searchParams
    let match

    if (method === 'GET' && path === '/v1/users/me') {
      return makeResponse(200, { object: 'user', id: 'bot-1', name: 'Agent Bridge Bot', type: 'bot', bot: { owner: {} } })
    }
    if (method === 'GET' && (match = path.match(/^\/v1\/databases\/([^/]+)$/))) {
      const database = state.databases.get(decodeURIComponent(match[1]))
      if (!database) return notFound()
      return makeResponse(200, database)
    }
    if (method === 'POST' && path === '/v1/databases') {
      const id = `db-${state.databases.size + 1}`
      const database = {
        id,
        object: 'database',
        title: body.title || [],
        url: `https://www.notion.so/${id}`,
        properties: body.properties || {},
      }
      state.databases.set(id, database)
      return makeResponse(200, database)
    }
    if (method === 'POST' && path === '/v1/pages') {
      const parent = body.parent || {}
      const databaseId = parent.database_id
      if (!databaseId || !state.databases.has(databaseId)) return notFound()
      const page = makePage({ properties: body.properties, parent: { type: 'database_id', database_id: databaseId } })
      return makeResponse(200, pageResponse(page))
    }
    if (method === 'GET' && (match = path.match(/^\/v1\/pages\/([^/]+)$/))) {
      const page = state.pages.get(decodeURIComponent(match[1]))
      if (!page) return notFound()
      return makeResponse(200, pageResponse(page))
    }
    if (method === 'PATCH' && (match = path.match(/^\/v1\/pages\/([^/]+)$/))) {
      const page = state.pages.get(decodeURIComponent(match[1]))
      if (!page) return notFound()
      for (const [name, value] of Object.entries(body.properties || {})) {
        page.properties[name] = normalizePropertyInput(name, value)
      }
      page.last_edited_time = tick()
      return makeResponse(200, pageResponse(page))
    }
    if (method === 'POST' && (match = path.match(/^\/v1\/databases\/([^/]+)\/query$/))) {
      const databaseId = decodeURIComponent(match[1])
      if (!state.databases.has(databaseId)) return notFound()
      let pages = listPagesInDatabase(databaseId).filter((page) => matchesFilter(page, body.filter))
      const sort = Array.isArray(body.sorts) && body.sorts[0]
      if (sort && sort.timestamp === 'last_edited_time') {
        pages = pages.slice().sort((left, right) => {
          const delta = Date.parse(right.last_edited_time) - Date.parse(left.last_edited_time)
          if (delta !== 0) return delta
          return String(left.id).localeCompare(String(right.id))
        })
      }
      const response = paginate(pages.map(pageResponse), body.page_size, body.start_cursor)
      return makeResponse(200, response)
    }
    if (method === 'GET' && (match = path.match(/^\/v1\/blocks\/([^/]+)\/children$/))) {
      const parentId = decodeURIComponent(match[1])
      const ids = childrenIds(parentId)
      if (!ids) return notFound()
      const records = ids.map((id) => state.blocks.get(id)).filter(Boolean)
      return makeResponse(200, paginate(records.map(blockResponse), query.get('page_size'), query.get('start_cursor')))
    }
    if (method === 'PATCH' && (match = path.match(/^\/v1\/blocks\/([^/]+)\/children$/))) {
      const parentId = decodeURIComponent(match[1])
      const ids = childrenIds(parentId)
      if (!ids) return notFound()
      const created = []
      for (const childRequest of body.children || []) {
        const record = makeBlock(childRequest, parentId, parentId.startsWith('page-') ? parentId : (state.blocks.get(parentId) || {}).pageId)
        ids.push(record.id)
        created.push(record)
      }
      touchPageOf(parentId)
      return makeResponse(200, {
        object: 'list',
        results: created.map(blockResponse),
        has_more: false,
        next_cursor: null,
      })
    }
    if (method === 'DELETE' && (match = path.match(/^\/v1\/blocks\/([^/]+)$/))) {
      const blockId = decodeURIComponent(match[1])
      const block = state.blocks.get(blockId)
      if (!block) return notFound()
      const siblings = childrenIds(block.parentId)
      if (siblings) {
        const index = siblings.indexOf(blockId)
        if (index >= 0) siblings.splice(index, 1)
      }
      deleteBlockDeep(blockId)
      touchPageOf(block.parentId)
      return makeResponse(200, { object: 'block', id: blockId, archived: true })
    }
    if (method === 'GET' && path === '/v1/comments') {
      const blockId = query.get('block_id')
      if (!blockId) {
        return makeResponse(400, { object: 'error', status: 400, code: 'validation_error', message: 'block_id is required' })
      }
      const comments = state.comments
        .filter((comment) => comment.page_id === blockId)
        .slice()
        .sort((left, right) => {
          const delta = Date.parse(left.created_time) - Date.parse(right.created_time)
          return delta !== 0 ? delta : left.id.localeCompare(right.id)
        })
      return makeResponse(200, paginate(comments.map(commentResponse), query.get('page_size'), query.get('start_cursor')))
    }
    if (method === 'POST' && path === '/v1/comments') {
      const pageId = body.parent && body.parent.page_id
      if (!pageId || !state.pages.has(pageId)) return notFound()
      const richText = richTextResponse(body.rich_text)
      const total = richText.map((item) => item.plain_text).join('').length
      if (total > state.commentCharLimit) {
        return makeResponse(400, {
          object: 'error',
          status: 400,
          code: 'validation_error',
          message: `comment content exceeds ${state.commentCharLimit} characters`,
        })
      }
      state.commentSeq += 1
      const comment = {
        id: `comment-${String(state.commentSeq).padStart(4, '0')}`,
        page_id: pageId,
        created_time: tick(),
        rich_text: richText,
      }
      state.comments.push(comment)
      return makeResponse(200, commentResponse(comment))
    }
    return notFound()
  }

  function notFound() {
    return makeResponse(404, { object: 'error', status: 404, code: 'object_not_found', message: 'Could not find object.' })
  }

  return {
    fetchImpl,
    state,
    requests: state.requests,
    getPageRecord(pageId) {
      return state.pages.get(pageId)
    },
    childrenRecords(parentId) {
      const ids = childrenIds(parentId)
      if (!ids) return []
      return ids.map((id) => state.blocks.get(id)).filter(Boolean)
    },
    commentsFor(pageId) {
      return state.comments.filter((comment) => comment.page_id === pageId)
    },
    setCommentCharLimit(limit) {
      state.commentCharLimit = limit
    },
    addRawComment(pageId, content, createdTime) {
      state.commentSeq += 1
      const comment = {
        id: `comment-${String(state.commentSeq).padStart(4, '0')}`,
        page_id: pageId,
        created_time: createdTime || tick(),
        rich_text: richTextResponse([{ type: 'text', text: { content } }]),
      }
      state.comments.push(comment)
      return comment
    },
    /** 模拟 GPT 直接往页面正文里贴一段文本（parentId 可以是 page 或某个 heading 块）。 */
    addBodyParagraph(parentId, content, options = {}) {
      const ids = childrenIds(parentId)
      if (!ids) throw new Error(`addBodyParagraph: parent ${parentId} not found`)
      const parentBlock = state.blocks.get(parentId)
      const pageId = parentId.startsWith('page-') ? parentId : parentBlock && parentBlock.pageId
      const record = makeBlock(
        { object: 'block', type: 'paragraph', paragraph: { rich_text: [{ type: 'text', text: { content } }] } },
        parentId,
        pageId,
      )
      if (options.createdTime) {
        record.created_time = options.createdTime
        record.last_edited_time = options.createdTime
      }
      ids.push(record.id)
      return record
    },
  }
}

function setupTransport(overrides = {}) {
  const fake = createFakeNotion()
  const loggerLines = []
  const transport = createNotionTransport({
    token: TOKEN,
    databaseId: overrides.databaseId || DEFAULT_DB_ID,
    fetchImpl: fake.fetchImpl,
    logger: (line) => loggerLines.push(String(line)),
    ...overrides,
  })
  return { fake, transport, loggerLines }
}

function blockText(record) {
  return (record.rich_text || []).map((item) => item.plain_text || '').join('')
}

function headingRecord(fake, pageId, title) {
  return fake.childrenRecords(pageId).find((record) => record.type === 'heading_2' && blockText(record) === title)
}

function snapshotProperties(page, names) {
  const snapshot = {}
  for (const name of names) {
    snapshot[name] = page.properties[name] === undefined ? null : JSON.parse(JSON.stringify(page.properties[name]))
  }
  return snapshot
}

const WATCHED_PROPERTIES = [
  'Task ID',
  'Title',
  'Project',
  'Status',
  'Assigned To',
  'Created By',
  'Priority',
  'Risk Level',
  'Requires Approval',
  'Due Date',
  'Created At',
  'Result Summary',
  'Artifact Links',
]

// ---- 测试 ---------------------------------------------------------------------------

test('createTask → getTask 往返：8 个分节与属性映射正确', async () => {
  const { fake, transport } = setupTransport()
  const input = {
    taskId: 'AB-20261130-0001',
    title: '测试任务标题',
    status: 'Ready',
    project: 'DSH',
    assignedTo: 'GPT',
    createdBy: 'User',
    priority: 'High',
    riskLevel: 'Medium',
    requiresApproval: true,
    dueDate: '2026-12-01T00:00:00.000Z',
    resultSummary: '已经做完一半',
    artifactLinks: 'https://example.com/a\nhttps://example.com/b',
    sections: { brief: '第一段\n\n第二段', review: '待评审' },
  }
  const created = await transport.createTask(input)

  assert.ok(typeof created.id === 'string' && created.id.length > 0)
  assert.equal(created.taskId, input.taskId)
  assert.equal(created.title, input.title)
  assert.equal(created.status, 'Ready')
  assert.equal(created.project, 'DSH')
  assert.equal(created.assignedTo, 'GPT')
  assert.equal(created.createdBy, 'User')
  assert.equal(created.priority, 'High')
  assert.equal(created.riskLevel, 'Medium')
  assert.equal(created.requiresApproval, true)
  assert.equal(created.dueDate, input.dueDate)
  assert.equal(created.resultSummary, input.resultSummary)
  assert.equal(created.artifactLinks, input.artifactLinks)
  assert.equal(created.sections.brief, input.sections.brief)
  assert.equal(created.sections.review, '待评审')
  assert.equal(created.sections.context, '')
  assert.deepEqual(Object.keys(created.sections), [
    'brief',
    'context',
    'constraints',
    'acceptance',
    'executionLog',
    'deliverables',
    'review',
    'finalResult',
  ])
  assert.match(created.revision, /\|0$/)
  assert.equal(created.messageCount, 0)
  assert.match(created.url, /^https:\/\/www\.notion\.so\//)
  assert.equal(created.createdAt, created.updatedAt)

  // 页面里确实有 8 个 heading_2，顺序与标题正确
  const headings = fake.childrenRecords(created.id)
  assert.equal(headings.length, 8)
  assert.deepEqual(
    headings.map((record) => record.type),
    Array(8).fill('heading_2'),
  )
  assert.deepEqual(headings.map(blockText), [
    'Task Brief',
    'Context',
    'Constraints',
    'Acceptance Criteria',
    'Execution Log',
    'Deliverables',
    'Review',
    'Final Result',
  ])

  // 属性类型映射（直接看远端页面）
  const raw = fake.getPageRecord(created.id)
  assert.equal(raw.properties['Task ID'].type, 'title')
  assert.equal(blockText(raw.properties['Task ID'].title.length ? { rich_text: raw.properties['Task ID'].title } : { rich_text: [] }), input.taskId)
  assert.equal(raw.properties.Title.type, 'rich_text')
  assert.equal(raw.properties.Status.type, 'select')
  assert.equal(raw.properties.Status.select.name, 'Ready')
  assert.equal(raw.properties['Requires Approval'].type, 'checkbox')
  assert.equal(raw.properties['Requires Approval'].checkbox, true)
  assert.equal(raw.properties['Due Date'].type, 'date')
  assert.equal(raw.properties['Due Date'].date.start, input.dueDate)
  assert.ok(raw.properties['Created At'].date.start)
  assert.ok(raw.properties['Updated At'].date.start)

  // 再读一次：内容一致、revision 稳定
  const fetched = await transport.getTask(created.id)
  assert.deepEqual(fetched.sections, created.sections)
  assert.equal(fetched.revision, created.revision)
  assert.equal(fetched.status, 'Ready')
})

test('updateTask({status}) 只改 status，其他属性不变', async () => {
  const { fake, transport } = setupTransport()
  const created = await transport.createTask({ title: '只改状态', priority: 'Low', sections: { brief: '背景' } })
  const rawPage = fake.getPageRecord(created.id)
  const before = snapshotProperties(rawPage, WATCHED_PROPERTIES)

  const updated = await transport.updateTask(created.id, { status: 'In Progress' })
  assert.equal(updated.status, 'In Progress')

  const after = snapshotProperties(fake.getPageRecord(created.id), WATCHED_PROPERTIES)
  for (const name of WATCHED_PROPERTIES) {
    if (name === 'Status') continue
    assert.deepEqual(after[name], before[name], `属性「${name}」不应被修改`)
  }
  assert.equal(after.Status.select.name, 'In Progress')
  assert.notEqual(updated.revision, created.revision)
  assert.equal(updated.sections.brief, '背景')
})

test('updateTask({sections:{review}}) 只改 review 内容，其他分节内容原样保留', async () => {
  // 注意：真实 Notion 上 heading 只有创建时带 children 才能后来追加，
  // 所以分节更新走「整页正文重建」——块 id 会换新，但内容与结构必须不变。
  const { fake, transport } = setupTransport()
  const created = await transport.createTask({
    title: '只改一个分节',
    sections: { brief: '旧 brief', review: '旧 review', finalResult: '最终结论' },
  })
  assert.equal(fake.childrenRecords(created.id).length, 8, '创建时应有 8 个分节 heading')

  const updated = await transport.updateTask(created.id, { sections: { review: '新的 review 内容' } })

  assert.equal(updated.sections.review, '新的 review 内容')
  assert.equal(updated.sections.brief, '旧 brief', '未改分节的内容必须原样保留')
  assert.equal(updated.sections.finalResult, '最终结论', '未改分节的内容必须原样保留')
  assert.notEqual(updated.revision, created.revision)

  // 重建后结构仍是 8 个分节，顺序不变，内容各归其位
  const headings = fake.childrenRecords(created.id)
  assert.equal(headings.length, 8)
  assert.deepEqual(headings.map((record) => blockText(record)), [
    'Task Brief',
    'Context',
    'Constraints',
    'Acceptance Criteria',
    'Execution Log',
    'Deliverables',
    'Review',
    'Final Result',
  ])
  const reviewHeading = headingRecord(fake, created.id, 'Review')
  assert.deepEqual(fake.childrenRecords(reviewHeading.id).map(blockText), ['新的 review 内容'])
  const briefHeading = headingRecord(fake, created.id, 'Task Brief')
  assert.deepEqual(fake.childrenRecords(briefHeading.id).map(blockText), ['旧 brief'])
})

test('空字符串属性写成 []（清空 Result Summary）', async () => {
  const { fake, transport } = setupTransport()
  const created = await transport.createTask({ title: '清空属性', resultSummary: '先有内容' })
  assert.equal(created.resultSummary, '先有内容')
  const updated = await transport.updateTask(created.id, { resultSummary: '' })
  assert.equal(updated.resultSummary, '')
  const raw = fake.getPageRecord(created.id)
  assert.deepEqual(raw.properties['Result Summary'].rich_text, [])
})

test('appendMessage → listMessages 往返：线格式与字段解析正确', async () => {
  const { fake, transport } = setupTransport()
  const task = await transport.createTask({ title: '消息任务' })
  const at = '2026-11-30T14:22:31.000Z'
  await transport.appendMessage(task.id, {
    type: 'PROGRESS',
    from: 'DSH',
    to: 'GPT',
    content: '第一行\n第二行\n---\n正文里的分隔线',
    at,
  })
  await transport.appendMessage(task.id, {
    type: 'ACK',
    from: 'GPT',
    to: 'DSH',
    content: '收到',
    at: '2026-11-30T14:30:00.000Z',
  })

  const messages = await transport.listMessages(task.id)
  assert.equal(messages.length, 2)
  assert.equal(messages[0].type, 'PROGRESS')
  assert.equal(messages[0].from, 'DSH')
  assert.equal(messages[0].to, 'GPT')
  assert.equal(messages[0].at, at)
  assert.equal(messages[0].content, '第一行\n第二行\n---\n正文里的分隔线')
  assert.ok(messages[0].id.length > 0)
  assert.ok(messages[0].revision.length > 0)
  assert.equal(messages[1].type, 'ACK')
  assert.equal(messages[1].from, 'GPT')
  assert.ok(Date.parse(messages[0].at) <= Date.parse(messages[1].at))

  // 远端确实写的是线格式
  const rawComments = fake.commentsFor(task.id)
  assert.equal(rawComments.length, 2)
  assert.match(blockText(rawComments[0]), /^\[AB-MESSAGE v1\]/)
  assert.match(blockText(rawComments[0]), /\n---\n/)
})

test('坏消息（缺魔数）降级成 ERROR 且不丢内容', async () => {
  const { fake, transport } = setupTransport()
  const task = await transport.createTask({ title: '坏消息' })
  await transport.appendMessage(task.id, { type: 'PROGRESS', from: 'DSH', to: 'GPT', content: '正常消息' })
  fake.addRawComment(task.id, '这不是线格式的消息，但必须保留原文')

  const messages = await transport.listMessages(task.id)
  const broken = messages.filter((message) => message.type === 'ERROR')
  assert.equal(broken.length, 1)
  assert.equal(broken[0].from, 'unknown')
  assert.equal(broken[0].to, 'unknown')
  assert.match(broken[0].content, /^\[unparsed\] /)
  assert.ok(broken[0].content.includes('这不是线格式的消息，但必须保留原文'))
  assert.equal(messages.filter((message) => message.type !== 'ERROR').length, 1)
})

test('正文块里的合法消息也能被 listMessages 读到（GPT 走正文通道）', async () => {
  const { fake, transport } = setupTransport()
  const task = await transport.createTask({ title: '正文消息' })
  const reviewHeading = headingRecord(fake, task.id, 'Review')
  assert.ok(reviewHeading)

  const wire = [
    '[AB-MESSAGE v1]',
    'at: 2026-11-30T15:00:00.000Z',
    'type: REVIEW_FEEDBACK',
    'from: GPT',
    'to: DSH',
    '---',
    '这是贴在 Review 一节后面的消息',
  ].join('\n')
  const block = fake.addBodyParagraph(reviewHeading.id, wire, { createdTime: '2026-11-30T15:00:01.000Z' })

  const messages = await transport.listMessages(task.id)
  const found = messages.find((message) => message.content === '这是贴在 Review 一节后面的消息')
  assert.ok(found, `应读到正文块消息，实际：${JSON.stringify(messages)}`)
  assert.equal(found.type, 'REVIEW_FEEDBACK')
  assert.equal(found.from, 'GPT')
  assert.equal(found.to, 'DSH')
  assert.equal(found.at, '2026-11-30T15:00:00.000Z')
  assert.equal(found.id, block.id)
  assert.equal(found.revision, block.id)

  // 块里没写 at 时，用块的 created_time 兜底
  const noAtWire = [
    '[AB-MESSAGE v1]',
    'type: DECISION',
    'from: GPT',
    'to: DSH',
    '---',
    '没有 at 的消息',
  ].join('\n')
  fake.addBodyParagraph(reviewHeading.id, noAtWire, { createdTime: '2026-11-30T16:00:00.000Z' })
  const withNoAt = await transport.listMessages(task.id)
  const noAtMessage = withNoAt.find((message) => message.content === '没有 at 的消息')
  assert.ok(noAtMessage)
  assert.equal(noAtMessage.at, '2026-11-30T16:00:00.000Z')
  assert.equal(noAtMessage.type, 'DECISION')

  // 同一段正文（content + at 相同）评论与正文块重复时只留评论那条
  await transport.appendMessage(task.id, {
    at: '2026-11-30T15:00:00.000Z',
    type: 'REVIEW_FEEDBACK',
    from: 'GPT',
    to: 'DSH',
    content: '这是贴在 Review 一节后面的消息',
  })
  const deduped = await transport.listMessages(task.id)
  const same = deduped.filter((message) => message.content === '这是贴在 Review 一节后面的消息')
  assert.equal(same.length, 1)
  assert.match(same[0].id, /^comment-/, '重复时评论优先')
})

test('正文里的普通段落不会被当成消息（也不产生 ERROR 噪音）', async () => {
  const { fake, transport } = setupTransport()
  const task = await transport.createTask({ title: '普通正文' })
  const briefHeading = headingRecord(fake, task.id, 'Task Brief')
  fake.addBodyParagraph(task.id, '这只是普通正文，不是消息。')
  fake.addBodyParagraph(briefHeading.id, '分节里的普通说明文字。')
  fake.addBodyParagraph(task.id, '[AB-MESSAGE] 缺版本号，也不是合法线格式。')

  const messages = await transport.listMessages(task.id)
  assert.deepEqual(messages, [])
})

test('revision 在评论增加后变化', async () => {
  const { transport } = setupTransport()
  const task = await transport.createTask({ title: 'revision' })
  const before = (await transport.getTask(task.id)).revision
  assert.match(before, /\|0$/)
  await transport.appendMessage(task.id, { type: 'PROGRESS', from: 'DSH', to: 'GPT', content: '一条评论' })
  const after = await transport.getTask(task.id)
  assert.notEqual(after.revision, before)
  assert.match(after.revision, /\|1$/)
  assert.equal(after.messageCount, 1)
})

test('超长消息：单条评论装不下时降级为多段评论，仍能还原', async () => {
  const { fake, transport } = setupTransport()
  fake.setCommentCharLimit(2000)
  const task = await transport.createTask({ title: '长消息' })
  const content = `${'长内容。'.repeat(400)}\n\n${'x'.repeat(2000)}`
  await transport.appendMessage(task.id, { type: 'FINAL_REPORT', from: 'DSH', to: 'GPT', content })

  const messages = await transport.listMessages(task.id)
  assert.equal(messages.length, 1)
  assert.equal(messages[0].type, 'FINAL_REPORT')
  assert.equal(messages[0].content, content)
  assert.ok(fake.commentsFor(task.id).length > 1, '应该拆成多条评论')
  assert.match(blockText(fake.commentsFor(task.id)[0]), /^\[AB-PART /)
})

test('queryTasks：updatedAt 倒序、按 status/assignedTo 过滤、不加载正文', async () => {
  const { transport } = setupTransport()
  const a = await transport.createTask({ title: 'A', assignedTo: 'GPT', status: 'Ready', sections: { brief: 'A 正文' } })
  const b = await transport.createTask({ title: 'B', assignedTo: 'DSH', status: 'Ready' })
  const c = await transport.createTask({ title: 'C', assignedTo: 'DSH', status: 'Ready' })
  await transport.updateTask(b.id, { status: 'Approved' })

  const all = await transport.queryTasks()
  assert.deepEqual(
    all.map((task) => task.id),
    [b.id, c.id, a.id],
  )
  assert.deepEqual(
    all.map((task) => task.title),
    ['B', 'C', 'A'],
  )
  // §3.3：不加载 sections 正文
  assert.equal(all.find((task) => task.id === a.id).sections.brief, '')

  const approved = await transport.queryTasks({ statuses: ['Approved'] })
  assert.deepEqual(
    approved.map((task) => task.id),
    [b.id],
  )

  const assignedToGpt = await transport.queryTasks({ assignedTo: 'GPT' })
  assert.deepEqual(
    assignedToGpt.map((task) => task.id),
    [a.id],
  )

  const limited = await transport.queryTasks({ limit: 2 })
  assert.equal(limited.length, 2)
  assert.deepEqual(
    limited.map((task) => task.id),
    [b.id, c.id],
  )
})

test('updateTask 支持 expectedRevision，不匹配抛 CONFLICT', async () => {
  const { transport } = setupTransport()
  const task = await transport.createTask({ title: '并发控制' })
  await assert.rejects(
    () => transport.updateTask(task.id, { status: 'Ready', expectedRevision: 'bogus-revision' }),
    (error) => {
      assert.equal(error.code, 'CONFLICT')
      assert.equal(error.detail.expected, 'bogus-revision')
      assert.equal(error.detail.actual, task.revision)
      return true
    },
  )
  const updated = await transport.updateTask(task.id, { status: 'Ready', expectedRevision: task.revision })
  assert.equal(updated.status, 'Ready')
})

test('写枚举非法值 → INVALID_ARGUMENT；未知 section / 未知 patch 字段同样拒绝', async () => {
  const { transport } = setupTransport()
  const task = await transport.createTask({ title: '严格写' })
  await assert.rejects(
    () => transport.updateTask(task.id, { status: 'Nope' }),
    (error) => error.code === 'INVALID_ARGUMENT',
  )
  await assert.rejects(
    () => transport.createTask({ title: 'x', priority: '最高' }),
    (error) => error.code === 'INVALID_ARGUMENT',
  )
  await assert.rejects(
    () => transport.updateTask(task.id, { sections: { unknownSection: 'x' } }),
    (error) => error.code === 'INVALID_ARGUMENT',
  )
  await assert.rejects(
    () => transport.updateTask(task.id, { unexpectedField: 1 }),
    (error) => error.code === 'INVALID_ARGUMENT',
  )
})

test('读未知 select 值：宽松读保留原值并记录 warning', async () => {
  const { fake, transport } = setupTransport()
  const task = await transport.createTask({ title: '宽松读' })
  fake.getPageRecord(task.id).properties.Status = {
    id: 'prop-Status',
    type: 'select',
    select: { id: 'opt-weird', name: 'WeirdStatus', color: 'default' },
  }
  const read = await transport.getTask(task.id)
  assert.equal(read.status, 'WeirdStatus')
  const warnings = transport.getLastWarnings()
  assert.ok(
    warnings.some((line) => line.includes('WeirdStatus')),
    `warnings 应提示未知 select 值，实际：${warnings.join(' / ')}`,
  )
})

test('未配置 → NOT_CONFIGURED（health 不抛，返回 ok:false）', async () => {
  const unconfigured = createNotionTransport({})
  assert.equal(unconfigured.name, 'notion')
  await assert.rejects(
    () => unconfigured.getTask('page-1'),
    (error) => error.code === 'NOT_CONFIGURED',
  )
  await assert.rejects(
    () => unconfigured.createTask({ title: 'x' }),
    (error) => error.code === 'NOT_CONFIGURED',
  )
  await assert.rejects(
    () => unconfigured.queryTasks(),
    (error) => error.code === 'NOT_CONFIGURED',
  )
  const health = await unconfigured.health()
  assert.equal(health.ok, false)
  assert.equal(health.backend, 'notion')
  assert.match(health.detail, /token/)
  assert.match(health.detail, /databaseId/)

  // 缺 databaseId 也算未配置
  const fake = createFakeNotion()
  const halfConfigured = createNotionTransport({ token: TOKEN, fetchImpl: fake.fetchImpl })
  const halfHealth = await halfConfigured.health()
  assert.equal(halfHealth.ok, false)
  assert.match(halfHealth.detail, /databaseId/)
})

test('health：配置正确时 ok:true；数据库不可访问时 ok:false', async () => {
  const { transport } = setupTransport()
  const health = await transport.health()
  assert.equal(health.ok, true)
  assert.equal(health.backend, 'notion')
  assert.match(health.detail, /已连接 Notion/)
  assert.match(health.detail, /Agent Tasks/)

  const broken = setupTransport({ databaseId: 'db-missing' })
  const brokenHealth = await broken.transport.health()
  assert.equal(brokenHealth.ok, false)
  assert.match(brokenHealth.detail, /数据库不可访问/)
})

test('getTask 对不存在的页面抛 NOT_FOUND', async () => {
  const { transport } = setupTransport()
  await assert.rejects(
    () => transport.getTask('page-does-not-exist'),
    (error) => error.code === 'NOT_FOUND',
  )
})
