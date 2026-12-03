# Gemini / Antigravity 接入（最小能力 MCP adapter）

> 目标：让 Gemini 能**独立**领取/执行/汇报「自己的」任务，同时不把 Notion 的广泛写权限或密钥交给它。
> 本文只描述已经实现、已经本地验证的部分；真实 Notion 授权需要用户点几下（见 §5），我们没有代为接受授权。

## 1. 架构

```
GPT（Notion Connector）                DSH（本插件）
        │ 写任务/审核                        ▲
        ▼                                   │ 10 个 bridge_* 工具 + 轮询
   Agent Tasks (Notion 数据库)  ◄───────────┘
        ▲   ▲
        │   └── Gemini adapter（gemini/mcp-server.mjs，stdio MCP）
        │         │ 只暴露 6 个受限工具；只读写 Assigned To=Gemini
        │         ▼
        └── Gemini / Antigravity（独立 Notion integration token）

角色隔离是**应用层**的：adapter 的每个入口都过 lib/agent-roles.mjs。
平台层只能做到页面级分享；若 Gemini 拿到对整库有写权限的 token 并绕过 adapter，仍可越权。
```

## 2. 角色矩阵

| 能力 | DSH | Gemini | GPT |
|---|---|---|---|
| 领取任务 | 只能 `Assigned To=DSH` | 只能 `Assigned To=Gemini` | 不领取（创建/审核） |
| 可写状态 | Accepted / In Progress / Blocked / Review Requested / Cancelled / Done（仅在 Approved 后） | Accepted / In Progress / Blocked / Review Requested / Cancelled | Draft / Ready / Approved / Changes Requested |
| 审核结论 | 只读 | **不能写** | 写 |
| 消息类型 | 全部 | ACK / PROGRESS / BLOCKED / REVIEW_REQUEST / DECISION_REQUEST / ERROR | 全部 |
| Done | 仅 Approved → Done | **不能写** | 不写 Done（DSH 收尾） |

实现：`lib/agent-roles.mjs`（`assertRoleTask` / `assertRoleStatus` / `assertRoleMessage`）；
DSH 的每个写操作在 `lib/actions.mjs` 入口都会 `assertOwned(task, ...)`，Gemini 的每个工具都走同一套规则。

## 3. MCP 工具（只有 6 个）

| 工具 | 作用 |
|---|---|
| `gemini_list_tasks` | 只列 `Assigned To=Gemini` 的任务 |
| `gemini_get_task` | 只读自己的任务（含最近通信） |
| `gemini_claim_task` | Ready → Accepted，写 ACK |
| `gemini_report` | PROGRESS / BLOCKED / ERROR / DECISION_REQUEST；只允许 In Progress / Blocked |
| `gemini_submit_review` | In Progress / Blocked → Review Requested，写 REVIEW_REQUEST |
| `gemini_cancel_task` | 自己的非终态任务 → Cancelled（写 PROGRESS 通知，不发 DECISION） |

**不暴露**：任意 Notion API、任意页面写、Approved / Changes Requested / Done、GPT/DSH 任务、删除操作。
工具 schema 的机器可读版本：`gemini/schema.json`（`test/gemini-adapter.test.mjs` 会校验它不漂移）。

## 4. 配置与凭据

`gemini/config.example.json` → 复制为 `gemini/config.json`：

```json
{
  "dataDir": "<agent-bridge-dir>\\gemini\\data",
  "backend": "notion",
  "notion": { "databaseId": "4289d790-a4d8-81fb-9aa3-eb0d60159cf8", "timeoutMs": 20000 }
}
```

**token 不写进配置**。来源优先级：

1. 环境变量 `AB_GEMINI_NOTION_TOKEN`（推荐；进程作用域，不落盘）；
2. `gemini/bin/set-token.mjs` 写入 `<dataDir>/gemini-notion-token.txt`（本地受限文件，别提交 git）。

（Windows 下也可以用系统凭据存储/进程注入，但本次没有替用户保存凭据，所以只提供上面两条安全路径。）

## 5. 用户需要做的（最少步骤）

1. **Notion 建 Gemini 独立 integration**：<https://www.notion.so/my-integrations> → New integration
   `Agent Bridge - Gemini`，能力只开读取 + 插入评论（不要 Update content 之外的权限；若只做任务页，就把页面单独分享给它）。
2. **只把这个 `Agent Tasks` 页面/数据库分享给 Gemini integration**（页面右上 `⋯` → Connections）。
   —— 如果以后要更强的平台级隔离，再给 Gemini 单独一个数据库（见 §7），当前先共享同一数据库，由 adapter 保证只能写自己的任务。
3. **把 token 放进 Gemini 进程的环境变量** `AB_GEMINI_NOTION_TOKEN`（或跑 `node gemini/bin/set-token.mjs` 粘贴）。
   不要把 token 贴进聊天、Notion、日志或命令参数。
4. **在 Antigravity 的 MCP 配置里加入 `gemini/mcp-config.example.json` 的那一项**：
   全局路径 `%USERPROFILE%\.gemini\config\mcp_config.json`（当前是空文件）。**我们没有替你改**：
   加 MCP server 会影响所有 Antigravity 会话，属于需要你确认的全局变更。
5. **重启 Antigravity** 让它加载 MCP（这一步也需要你操作）。
6. 验证：让 Gemini 调 `gemini_list_tasks`，应只看到 `Assigned To=Gemini` 的任务；
   调 `gemini_get_task` 用一个 DSH 任务 id，应被拒绝。

## 6. 本地已做的验证（不是 Antigravity 真机）

- `test/gemini-adapter.test.mjs`：
  - 工具清单固定 6 个，没有 approve/complete/notion_write；
  - 只列/只读 Gemini 任务，DSH 任务 `FORBIDDEN`；
  - 领取/汇报/交审核/取消只写允许状态；
  - `handleRpc` 的 initialize / tools/list / tools/call / -32601 / -32600；
  - **进程级 MCP 握手**：真的 `node gemini/mcp-server.mjs`（stdio 重定向到文件），发 initialize + tools/list + tools/call，读到正确响应。
- `test/agent-roles.test.mjs`：DSH 不领取/不接管 Gemini 任务；Gemini 不能写 Approved / Changes Requested / Done。
- `node --test --test-isolation=none "test\\*.test.mjs"`：177/177 通过（2026-12-01）。

**未验证 / 未做**：Antigravity 客户端真机连接、真实 Gemini integration token、真实在线领取。
这些依赖用户登录/授权，不能由我们代劳；真实三方测试计划见 `docs/GEMINI-TEST-PLAN.md`。

## 7. 更强的隔离（后续）

Notion 写作权限是页面级的，没有行级授权。如果要「平台级」隔离 Gemini：

- 给 Gemini 单独建一个 `Gemini Tasks` 数据库，GPT/DSH 通过本插件或人工同步任务；
- 或让 adapter 只持有「对单个任务页有评论权限」的 token（Notion 目前仍按页面分享，粒度有限）。

在做到之前，**不要把协议隔离说成技术隔离**：adapter 是应用层强制，绕过它直接调 API 仍可能越权。

## 8. 回滚

见 `docs/ROLLBACK-GEMINI-2026-12-01.md` 的「移除 Gemini」一节：删 MCP 配置项、停 adapter、吊销 integration、删本地 token/config。
