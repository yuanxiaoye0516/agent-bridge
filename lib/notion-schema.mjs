/**
 * `Agent Tasks` 数据库的 schema（唯一来源）。
 *
 * 谁用：
 *   - `bin/notion-setup.mjs` 建库时按这里写 properties；
 *   - `bin/bridge-cli.mjs doctor` 校验真实数据库的属性名/类型对不对；
 *   - `test/fake-notion.mjs` 用它伪造一个「schema 正确」的数据库。
 *
 * 改这里 = 改契约；改完同步 `docs/TRANSPORT-CONTRACT.md` §5 与 `notion-transport.mjs` 的读写映射。
 */

/** Notion 数据库属性定义（POST /databases 的 properties 字段）。 */
export const AGENT_TASKS_PROPERTIES = Object.freeze({
  'Task ID': { title: {} },
  Title: { rich_text: {} },
  Project: { select: {} },
  Status: {
    select: {
      options: [
        { name: 'Draft' },
        { name: 'Ready' },
        { name: 'Accepted' },
        { name: 'In Progress' },
        { name: 'Blocked' },
        { name: 'Review Requested' },
        { name: 'Changes Requested' },
        { name: 'Approved' },
        { name: 'Done' },
        { name: 'Cancelled' },
      ],
    },
  },
  'Assigned To': {
    select: { options: [{ name: 'GPT' }, { name: 'DSH' }, { name: 'Gemini' }, { name: 'User' }] },
  },
  'Created By': {
    select: { options: [{ name: 'GPT' }, { name: 'DSH' }, { name: 'Gemini' }, { name: 'User' }] },
  },
  Priority: {
    select: { options: [{ name: 'Low' }, { name: 'Normal' }, { name: 'High' }, { name: 'Urgent' }] },
  },
  'Risk Level': {
    select: { options: [{ name: 'Low' }, { name: 'Medium' }, { name: 'High' }] },
  },
  'Requires Approval': { checkbox: {} },
  'Due Date': { date: {} },
  'Created At': { date: {} },
  'Updated At': { date: {} },
  'Result Summary': { rich_text: {} },
  'Artifact Links': { rich_text: {} },
})

/** 属性名 → 期望的 Notion 类型（doctor 用）。 */
export const AGENT_TASKS_PROPERTY_TYPES = Object.freeze(
  Object.fromEntries(Object.entries(AGENT_TASKS_PROPERTIES).map(([name, definition]) => [name, Object.keys(definition)[0]])),
)

/**
 * 校验一个真实数据库的 properties 是否满足契约。
 * @param {Record<string, {type?: string}>} actual - GET /databases/:id 返回的 properties
 * @returns {{ ok: boolean, missing: string[], wrongType: {name: string, expected: string, actual: string}[], extra: string[] }}
 */
export function validateDatabaseProperties(actual) {
  const properties = actual && typeof actual === 'object' ? actual : {}
  const missing = []
  const wrongType = []
  for (const [name, expected] of Object.entries(AGENT_TASKS_PROPERTY_TYPES)) {
    const property = properties[name]
    if (!property) {
      missing.push(name)
      continue
    }
    const actualType = typeof property.type === 'string' ? property.type : ''
    // title 类型在真实 API 里是 "title"；rich_text 在旧接口里也可能是 "rich_text"
    if (actualType && actualType !== expected) {
      wrongType.push({ name, expected, actual: actualType })
    }
  }
  const extra = Object.keys(properties).filter((name) => !(name in AGENT_TASKS_PROPERTY_TYPES))
  return { ok: missing.length === 0 && wrongType.length === 0, missing, wrongType, extra }
}

export default { AGENT_TASKS_PROPERTIES, AGENT_TASKS_PROPERTY_TYPES, validateDatabaseProperties }
