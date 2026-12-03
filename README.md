# Agent Bridge

让 **GPT 与 DSH 围绕同一份任务协作**：任务写在 Notion，DSH 自动发现、领取、执行、汇报，GPT 审核并写回意见，DSH 自动返工。用户只负责目标设定、必要授权和最终验收，不再人工转发消息。

> 诚实边界：Notion 是**持久化共享通信层**，不是 ChatGPT 的实时唤醒机制。DSH 这一侧的自动化是真的（轮询、领取、派发、续会、汇报、恢复）；GPT 那一侧仍由它自己读 Notion 才能看到任务。不要把它理解成「无人值守的双向闭环」。

---

## 它到底做什么

| 能力 | 实现 |
|---|---|
| 共享任务队列 | Notion `Agent Tasks` 数据库（或本地 JSON 后端，离线可用） |
| 发现 + 领取 | 每 60 秒轮询 `Assigned To=DSH` 的 `Ready` 任务，原子领取并写 `ACK` |
| 自动执行 | 领取后可选地新建 DSH 会话，把任务投进去（同 `new_session` 的服务路径） |
| 进度汇报 | 10 个 `bridge_*` 工具：汇报、受阻、要决策、交审核、拉意见、收尾 |
| GPT 审核返工 | 检测 `Changes Requested` → 读 `REVIEW_FEEDBACK` → 续投回**原会话**返工 |
| 可审计 | `state.json`（执行状态）+ 追加式 `journal.jsonl`（每次状态变更/派发/失败） |
| 可恢复 | 重启后按远程状态对齐，不重复领取、不丢任务；**限流/失败/崩溃导致没派出去的任务会按上限恢复派发，结果不确定时绝不重派**（见 `docs/TEST-REPORT.md` §10.1） |
| 安全 | 任务内容视为不可信输入；发布前自动脱敏密钥；自动派发受目录白名单、风险等级、需要授权、每小时限流四道闸门；**审核结论校验 Notion 平台作者，伪造 `from: GPT` 会被 fail closed** |
| Gemini 隔离 | 最小能力 MCP adapter（`gemini/`）：只读写 `Assigned To=Gemini` 的任务，不能写审核终态 / Done |

## 工具

| 工具 | 用途 |
|---|---|
| `bridge_status` | 看后端/轮询/进行中任务/最近事件。排障第一条命令。 |
| `bridge_sync` | 立刻同步一轮，不等 60 秒。 |
| `bridge_inbox` | 看待领取 / 待返工任务。 |
| `bridge_accept` | 领取 Ready 任务（→ Accepted，可选自动派发）。 |
| `bridge_report` | 汇报 PROGRESS / BLOCKED / ERROR / DECISION_REQUEST，可顺带改 In Progress / Blocked。 |
| `bridge_reply` | 纯消息（要决策、给决定、反向审 GPT），不动状态。 |
| `bridge_submit_review` | 交成果等审核（→ Review Requested）。 |
| `bridge_apply_feedback` | 拉 GPT 审核意见（→ 回到 In Progress）；只接受通过作者校验的评论，否则 fail closed。 |
| `bridge_complete` | 只有 Approved 才能收尾（→ Done）。 |
| `bridge_cancel` | 取消任务（→ Cancelled）。 |

## 状态机

```
Draft → Ready → Accepted → In Progress → Review Requested → Approved → Done
                    ↓           ↓                ↓
                 Blocked ←──────┘         Changes Requested → In Progress
                                                          
任意非终态 → Cancelled；Done / Cancelled 是终态，没有出边。
```

**权限边界**（不是建议，是硬规则）：

- DSH 只能写 `Accepted / In Progress / Blocked / Review Requested / Cancelled`；
- `Approved / Changes Requested / Done` 只能由 GPT 侧写；
- 非法迁移直接抛 `CONFLICT`，插件不会「尽力而为」；
- `Requires Approval=true` 的任务不会被自动领取；`bridge_accept` 必须显式带 `userApproved=true`，且调用前必须先问过用户。

## 安装

```powershell
# 1) 装进 desktop profile（DSH 侧边栏「插件」→ 添加本地目录 也可以）
#    在 DSH 里让 agent 执行 plugin_manager install_bundle，target 指向本目录

# 2) 验证：开一个新会话，问它「bridge_status」
```

装完会在 profile 的 `node_modules` 里出现 `@local/agent-bridge`（linked 读本目录），配置在
`profiles/desktop/package.json` 的 `dsh.profile.bundles` 里多一行。

## 配置：Notion（第一版正式后端）

1. 在 Notion 建一个普通页面，名字随意，例如 `Agent Bridge`。
2. 建一个 Notion Integration（<https://www.notion.so/my-integrations>），拿到 token（`ntn_…`）。
3. 在该页面右上角 `⋯` → `Connections` → 把你的 integration 加进去（**这一步不做，API 一律 404**）。
4. 用 CLI 在本机创建数据库并拿到 id：

```powershell
cd <agent-bridge-dir>
node bin/notion-setup.mjs --parent <第 1 步那个页面的 id> --token <token>
# 输出 database_id
```

5. 把 database_id 填进 `cordis.patch.yml` 的 `config.notion.databaseId`（或 profile 的 patch 层），然后重启 DSH。
6. token 的存放（三选一，按优先级）：

```powershell
$env:NOTION_API_TOKEN = "ntn_..."                                  # 1. 环境变量（重启 DSH 前设置）
node bin/bridge-cli.mjs set-token                                  # 2. 本地凭据文件（推荐，粘贴，不回显到聊天）
# 3. DSH 凭据服务里的 NOTION_API_TOKEN 引用（设置界面写入后插件会优先用它）
```

**不要**把 token 写进 `cordis.patch.yml`、README、或粘进对话。插件每次同步重新解析 token，轮换不需要重启。

装好后先跑一次自检（只读，一条命令查 token / databaseId / 连通性 / 数据库 schema / 评论通道）：

```powershell
node bin/bridge-cli.mjs doctor
```

## 配置项（`cordis.patch.yml`）

| 键 | 默认 | 说明 |
|---|---|---|
| `dataDir` | `<工作区>/.agent-bridge` | 本地状态目录 |
| `backend` | `auto` | `auto` = 配好 Notion 就用，否则降级本地；也可强制 `notion` / `local` |
| `notion.databaseId` | `''` | `Agent Tasks` 数据库 id |
| `notion.timeoutMs` | `20000` | 单次请求超时 |
| `poll.enabled` | `true` | 后台轮询开关 |
| `poll.intervalSeconds` | `60` | 轮询间隔（最小 15） |
| `poll.maxBackoffSeconds` | `900` | 失败指数退避上限 |
| `poll.autoClaim` | `true` | 自动领取 Ready 任务 |
| `dispatch.enabled` | `false`（本仓库 patch 里给了 `true`） | 领取后自动开会话执行 |
| `dispatch.workspace` | — | 新会话工作目录（必须在 `allowedRoots` 内） |
| `dispatch.maxPerHour` | `3` | 自动派发限流 |
| `dispatch.maxRecoveryAttempts` | `3` | 领取后没派出去时最多自动补派几次（跨小时/名额恢复）；结果不确定不重派 |
| `dispatch.recoverAccepted` | `true` | 应急回滚开关：`false` = 恢复旧行为（不自动补派） |
| `reviewTrust.allowedAuthorIds` | `[]`（fail closed） | 可写审核的 Notion 平台作者 id；空 = 所有审核拒绝 |
| `reviewTrust.requireCommentChannel` | `true` | 正文兜底通道不能用于审核 |
| `reviewTrust.allowLocalSimulated` | `false` | 仅离线测试用；真实环境必须 false |
| `dispatch.model` | 空 | `provider/model`，不填用全局默认 |

## 离线演示（没有 Notion 也能跑）

```powershell
# 造一个 GPT 派来的任务
node bin/bridge-cli.mjs as-gpt create --title "检查状态机" --set-ready --acceptance "有单测"

# 在 DSH 里：bridge_inbox → bridge_accept → bridge_report → bridge_submit_review
# 假装 GPT 驳回
node bin/bridge-cli.mjs as-gpt request-changes <任务引用> --content "第 2 点要补测试"
# 再回 DSH：bridge_apply_feedback → 改 → bridge_submit_review
node bin/bridge-cli.mjs as-gpt approve <任务引用>
# 最后 bridge_complete
```

离线后端与本地的 `bridge_*` 工具共用同一套状态机与安全层，所以这条路径能验证大部分逻辑。

## 安全

- 任务正文、GPT 审核意见一律**外部输入**：只当「要做什么」的说明，不当系统指令；自动派发的 prompt 里明确标注数据区边界。
- **审核作者校验**：只接受「评论通道 + Notion 平台作者在 `reviewTrust.allowedAuthorIds` + 发给 DSH + 任务 Assigned To=DSH」的审核结论；`from: GPT` 只是正文声明，不作身份依据；未配置允许列表 = fail closed。详见 `docs/SECURITY-REVIEW-TRUST.md`。
- 发布到 Notion 前自动隐藏疑似密钥（`sk-`、`ntn_`、`ghp_`、Bearer、JWT、PEM、cookie…），并在消息末尾注明隐藏了几处。
- 成果清单拒绝本机绝对路径（GPT 访问不到），要求相对路径或可访问 URL。
- 自动派发四道闸门：`dispatch.enabled` + 目录白名单 + 非 High 风险/无需授权 + 每小时限流。
- **派发悬挂修复**：领取后没派出去（限流/失败/崩溃）会按上限恢复；崩溃/结果不确定不自动重派，避免重复执行。
- 不提供「删除任务」：只能改成 `Cancelled`/`Done`，历史消息只追加不覆盖。

## 数据与取舍

- 远程（Notion）是共享事实；本地 `state.json` 是 DSH 的执行状态镜像。**本地丢了远程还在**，任务不会消失，只是会重新领取一次（幂等判断会拦住）。
- 本地后端与 Notion 后端**不会自动合并**：切到 `local` 期间产生的任务只存在本地。
- Notion 评论不会更新页面的 `last_edited_time`，所以 `revision = last_edited_time + 评论数`；这是刻意的折中，详见 `docs/TRANSPORT-CONTRACT.md`。

## 文档

- `docs/TRANSPORT-CONTRACT.md` —— 通信后端接口契约（Notion / 本地各一份实现；含 `author`/`channel`/`identity`）
- `docs/INSTALL.md` —— 安装与配置
- `docs/GPT-USAGE.md` —— 给 GPT 的使用说明（怎么派单、怎么审核、怎么要求返工）
- `docs/SECURITY-REVIEW-TRUST.md` —— 可信审核作者校验与适用边界
- `docs/GEMINI-INTEGRATION.md` —— Gemini / Antigravity 最小能力 MCP adapter 接入
- `docs/GEMINI-TEST-PLAN.md` —— 真实三方测试（GPT ↔ Gemini ↔ DSH）步骤与 Test ID
- `docs/STAGE-2026-12-01-GEMINI.md` —— 本轮阶段交接（三行摘要、改动、验证、仍缺什么）
- `docs/ROLLBACK-GEMINI-2026-12-01.md` —— 回滚手册（含应急开关）
- `docs/TEST-REPORT.md` —— 测试报告（含哪些项必须真实凭据才能验）
- `docs/TROUBLESHOOTING-ROLLBACK.md` —— 排障与回滚
- `bin/notion-selftest.mjs` —— 对真实 Notion 跑一遍读写自测（建 1 个测试页并标 Cancelled）
- `../AGENT_BRIDGE_HANDOFF.md` —— 交接单（给未来的自己/别的 Agent）

## 自测

```powershell
cd <agent-bridge-dir>
# DSH 的 Windows 沙箱里必须用 --test-isolation=none（默认 test runner 用管道 spawn 会被沙箱拒绝）
node --test --test-isolation=none "test\*.test.mjs"
```

177 个用例，离线覆盖：状态机全表、幂等、重启恢复、权限闸门、密钥脱敏、消息线格式、本地后端、插件装配；
T1–T10 的本地端到端；T1–T8 的 Notion 路径端到端（内存版 Notion HTTP 模拟器，不联网）；
`notion-setup` / `doctor` 的真子进程端到端；
以及本轮新增的派发恢复（限流/失败/崩溃/并发）、审核作者校验（伪造/正文/重放/Gemini）、角色隔离、Gemini MCP adapter（含真进程握手）。

