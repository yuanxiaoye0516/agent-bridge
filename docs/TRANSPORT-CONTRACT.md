# Agent Bridge — Transport 契约（v1）

本文件是 `agent_bridge` 插件里「通信后端」的**唯一接口契约**。两个实现必须逐字遵守：

- `lib/local-transport.mjs` —— 离线后端（JSON 文件），用于开发、自测、断网时降级。
- `lib/notion-transport.mjs` —— Notion 后端（第一版正式后端），底层用 `lib/notion-client.mjs` 的 REST 客户端。

插件其余部分（状态机、轮询、工具、安全层）**只依赖本契约**，不直接碰 Notion 或 JSON 细节。

---

## 0. 术语

- **Task**：一个协作任务。远程对应 Notion 里 `Agent Tasks` 数据库的一行（一个页面）。
- **Message**：追加式消息日志的一条。远程对应任务页面下的评论（comment）或追加块（block）。
- **Revision**：远程对象的修订标记；本地用它判断「我上次看到的是不是同一份内容」。Notion 用 `last_edited_time`，本地后端自增整数。

## 1. 统一错误

所有方法失败时抛 `BridgeError`（`lib/errors.mjs`），不要抛裸 `Error`，不要靠返回 `null` 表示失败。

```js
new BridgeError(code, message, { retryable, detail })
```

约定 `code` 取值（本契约只要求这几个，其余可扩展）：

| code | retryable | 含义 |
|---|---|---|
| `NOT_CONFIGURED` | false | 后端未配置（缺 token / 缺 databaseId） |
| `AUTH_FAILED` | false | 401/403，token 无效或页面未授权给 integration |
| `NOT_FOUND` | false | 404，对象不存在或被删除 |
| `RATE_LIMITED` | true | 429 / 限流 |
| `NETWORK` | true | 超时、DNS、连接重置 |
| `SERVER` | true | 5xx |
| `CONTRACT_INVALID` | false | 远端返回的数据不符合契约（字段缺失/类型错） |
| `INVALID_ARGUMENT` | false | 调用方参数不合法 |
| `CONFLICT` | false | 乐观并发冲突（revision 不匹配） |

## 2. Task 形状（RawTask）

```ts
type TaskStatus =
  | 'Draft' | 'Ready' | 'Accepted' | 'In Progress' | 'Blocked'
  | 'Review Requested' | 'Changes Requested' | 'Approved' | 'Done' | 'Cancelled'

interface RawTask {
  id: string            // 远程唯一 id（Notion: page id，带连字符小写 UUID）
  taskId: string        // 人类可读编号，如 'AB-20261130-0001'；Notion 里是标题属性
  title: string         // 任务标题（可与 taskId 不同；Notion 里 Task ID 是标题，title 取 Brief 首行或单独文本属性）
  status: TaskStatus
  project: string       // 'Alexandria' | 'DSH' | '学习' | '研究' | 'Agent Bridge' | ...
  assignedTo: string    // 'GPT' | 'DSH' | 'User'
  createdBy: string     // 'GPT' | 'DSH' | 'User'
  priority: 'Low' | 'Normal' | 'High' | 'Urgent'
  riskLevel: 'Low' | 'Medium' | 'High'
  requiresApproval: boolean
  dueDate: string | null       // ISO 8601，或 null
  createdAt: string            // ISO 8601
  updatedAt: string            // ISO 8601
  revision: string             // 远程修订标记；同一个 revision 表示内容没变
  resultSummary: string        // '' 表示未填写
  artifactLinks: string        // 多行文本，每行一个链接/说明；'' 表示无
  url: string                  // 人可点的远程页面地址；离线后端为 'local://<id>'
  sections: TaskSections
}

interface TaskSections {
  brief: string
  context: string
  constraints: string
  acceptance: string
  executionLog: string
  deliverables: string
  review: string
  finalResult: string
}
```

**硬性要求**

- `status` 必须是上面 10 个枚举之一，否则抛 `CONTRACT_INVALID`。可以接受 `'InProgress'` 这种无空格写法并在内部归一化成 `'In Progress'`（宽松读、严格写：写出去一律用带空格的标准写法）。
- 时间一律 ISO 8601 字符串带时区（`new Date().toISOString()`）。
- 所有字符串字段缺失时归一化成 `''`，不要返回 `undefined`。
- `id` 与 `revision` 必须稳定：同一份未改动内容反复 `getTask` 得到的 `revision` 必须相同。

## 3. 方法

全部 `async`。实现文件 `export function createXxxTransport(config)` 返回对象。

### 3.1 `name: string`
`'local'` 或 `'notion'`。

### 3.2 `async health(): Promise<{ ok: boolean, backend: string, detail: string }>`
不抛异常（把异常吞掉转成 `ok:false`）。用于 `bridge_status`。

### 3.3 `async queryTasks(opts): Promise<RawTask[]>`

```ts
opts = {
  statuses?: TaskStatus[],   // 缺省 = 全部状态
  assignedTo?: string,       // 缺省 = 不筛
  updatedAfter?: string,     // ISO；只要 updatedAt > 这个值的（增量同步用，可选实现）
  limit?: number             // 默认 50，上限 100
}
```
按 `updatedAt` 倒序返回（最新在前）。只查元数据，**不**加载 sections 正文与消息（性能）。

### 3.4 `async getTask(id: string): Promise<RawTask>`
返回完整对象，`sections` 必须填好（Notion 从页面 body 的 heading 段落解析）。
找不到抛 `NOT_FOUND`。

### 3.5 `async createTask(input): Promise<RawTask>`

```ts
input = {
  taskId?: string,        // 不给则后端生成
  title: string,
  status?: TaskStatus,    // 默认 'Draft'
  project?: string,       // 默认 'Agent Bridge'
  assignedTo?: string,    // 默认 'DSH'
  createdBy?: string,     // 默认 'DSH'
  priority?: string,      // 默认 'Normal'
  riskLevel?: string,     // 默认 'Low'
  requiresApproval?: boolean,
  dueDate?: string | null,
  resultSummary?: string,
  artifactLinks?: string,
  sections?: Partial<TaskSections>
}
```
返回**完整** RawTask（含 id、revision、url）。

### 3.6 `async updateTask(id, patch): Promise<RawTask>`

```ts
patch = {
  status?, assignedTo?, priority?, riskLevel?, requiresApproval?,
  dueDate?, resultSummary?, artifactLinks?,
  sections?: Partial<TaskSections>   // 只替换给出的 section，其余保留
}
```
返回更新后的完整 RawTask（revision 必须已变化）。
实现必须保证：**只改给出的字段**，未给出的字段一个都不许动。

可选支持 `expectedRevision`：给了且与当前不一致 → 抛 `CONFLICT`。轮询器不传它；手工操作会传。

### 3.7 `async appendMessage(id, message): Promise<void>`

```ts
message = {
  type: 'TASK' | 'ACK' | 'PROGRESS' | 'BLOCKED' | 'REVIEW_REQUEST'
      | 'REVIEW_FEEDBACK' | 'DECISION_REQUEST' | 'DECISION'
      | 'FINAL_REPORT' | 'ERROR',
  from: string,     // 'GPT' | 'DSH' | 'User'
  to: string,       // 'GPT' | 'DSH' | 'User'
  content: string,  // 已由安全层清洗过，长度 ≤ 8000 字符
  at?: string       // 缺省 = 现在
}
```
追加式：不得修改或删除历史消息。写成功后该页面的 `revision` 必须变化（Notion 评论 API 不改 `last_edited_time`，实现可用「读 messages 条数」作为辅助 revision，见 §3.9 备注）。

### 3.8 `async listMessages(id, opts?): Promise<Message[]>`

```ts
opts = { limit?: number }  // 默认 50，上限 100
```
按时间正序返回（最旧在前）。每条：

```ts
interface Message {
  id: string          // 远程消息 id
  at: string          // ISO
  type: string
  from: string
  to: string          // 'GPT' | 'DSH' | 'Gemini' | 'User'
  content: string
  revision: string    // 该消息的稳定标记；用于去重
  // 2026-12-01 新增：可信审核校验必须用「平台作者 + 通道」，不能只看 from。
  channel?: 'comment' | 'body'   // comment = 评论通道；body = 页面正文兜底块
  author?: { id: string, object?: string } | null  // 平台 created_by；缺失 = 无法验证
}
```

- `from` 是**消息正文里声明的字段**，不可信；`author.id` 才是平台身份（Notion 评论的 `created_by.id`）。
- 本地后端没有平台身份：`identity='simulated'`，`author.id = 'local:<from>'`，只允许在 `allowLocalSimulated=true` 的离线测试里使用。
- 正文兜底通道（`channel='body'`）不能用于可信审核（没有评论语义，无法证明审核人）。
- transport 须声明 `identity: 'platform' | 'simulated'` 与 `selfAuthorId(): Promise<string>`（自己的平台作者 id，用于防自审）。

**消息的线格式（线上就是这段文本，本地后端与 Notion 后端都必须能双向解析）**

```
[AB-MESSAGE v1]
at: 2026-11-30T14:22:31.000Z
type: PROGRESS
from: DSH
to: GPT
---
<正文，可多行>
```
首行魔数是 `[AB-MESSAGE v1]`，`---` 单独一行之后全是正文（正文里的 `---` 不用转义，因为只认第一个）。
解析失败的消息**不要丢弃**：归成 `{type:'ERROR', from:'unknown', to:'unknown', content: 原文}` 并在 content 前面加 `[unparsed]`。

### 3.9 备注：Notion 的 revision 语义

Notion 的 `last_edited_time` 只在属性/块变化时更新，**评论不算**。因此 notion 实现的 `revision` 定义为：

```
revision = `${last_edited_time}|${messageCount}`
```

`messageCount` 来自 `GET /v1/comments?block_id=<page>` 的 `results.length`。
`getTask`/`updateTask` 都要计算它（评论查询失败时退化成 `last_edited_time|?`，不要抛错）。

## 4. 只读约束

Transport **不提供删除**。任务只能被改成 `Cancelled`/`Done`，永不物理删除。
Transport 不写本地文件系统，本地文件由 `lib/store.mjs` 独占。

## 5. Notion 数据库结构（notion 实现必须按此读写）

`Agent Tasks` 数据库属性：

| 属性名 | 类型 | 映射字段 |
|---|---|---|
| `Task ID` | title | `taskId` |
| `Title` | rich_text | `title` |
| `Project` | select | `project` |
| `Status` | select | `status` |
| `Assigned To` | select | `assignedTo` |
| `Created By` | select | `createdBy` |
| `Priority` | select | `priority` |
| `Risk Level` | select | `riskLevel` |
| `Requires Approval` | checkbox | `requiresApproval` |
| `Due Date` | date | `dueDate` |
| `Created At` | date | `createdAt` |
| `Updated At` | date | `updatedAt` |
| `Result Summary` | rich_text | `resultSummary` |
| `Artifact Links` | rich_text | `artifactLinks` |

页面正文（body）用 heading 分节，标题固定为：

`Task Brief` / `Context` / `Constraints` / `Acceptance Criteria` / `Execution Log` / `Deliverables` / `Review` / `Final Result`

映射到 `sections.brief/context/constraints/acceptance/executionLog/deliverables/review/finalResult`。
每个 heading 之后、下一个 heading 之前的所有内容块是该节正文。实现需能把段落块（paragraph / bulleted_list_item / numbered_list_item / code / heading_1..3）的纯文本拼回 Markdown 近似文本。

`createTask` 时按上面的顺序一次性建好 8 个 heading（空正文），后续 `updateTask` 只重写有变化的 section。

## 6. 环境

- Node ESM，无第三方依赖，只用 `node:` 内置模块与全局 `fetch`。
- 不允许在模块顶层读环境变量或发网络请求（必须由 `createXxxTransport` 延迟初始化）。
- 所有网络请求必须接受 `AbortSignal`（超时由客户端内部实现，默认 20s）。
- Notion 请求头：`Authorization: Bearer <token>`、`Notion-Version: 2022-06-28`、`Content-Type: application/json`。

## 7. Notion 实现约束（2026-12-01 真实 API 实测定稿）

这几条是**实测**出来的，不是猜的；改 notion 实现前必须知道：

1. **heading 的 children 只能在创建时带上**。`has_children=false` 的 heading（哪怕刚创建）再
   `PATCH /blocks/{id}/children` 会返回 `400 validation_error: Block does not support children`。
   `toggle` 没有这个限制。
2. `PATCH /blocks/{id}/children` **只能追加到末尾**，不支持中间插入（2022-06-28 也没有 `position`）。
3. 因此「只重写某一个分节」在真实 API 上不可行。`notion-transport.mjs` 的做法是
   **整页正文重建**：删掉页面所有顶层块 → 按 8 节固定顺序把 heading + 子块分批重建
   （每批 ≤80 个块对象）。读取仍然兼容两种布局：heading 子块优先，其次「heading 之后的扁平块」。
4. **评论不更新页面 `last_edited_time`**，所以 `revision` 必须是 `last_edited_time|评论数`（§3.9）。
5. `POST /databases` 接受空 schema（`{select:{}}` / `{date:{}}` / `{checkbox:{}}`）；开放 select
   写新值会自动创建选项。
6. 评论通道可能被 integration 的 comments 权限开关影响（403）；正文块里贴 `[AB-MESSAGE v1]`
   是备用通道，因为改页面正文的权限通常都有。
