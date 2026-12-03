# 阶段交接：2026-12-01 Gemini 接入 / 安全修复

> 任务：AB-GPT-20261201-04。本文给「下一个接手的人 / GPT 审核」看；先看 §0 三行摘要。

## 0. 三行摘要

- **状态**：缺陷 1（限流/失败/崩溃导致 Accepted 永久悬挂）与缺陷 2（只看消息 type、可伪造 `from: GPT` 的审核）已修复并有回归测试；Gemini 最小能力 MCP adapter、角色隔离、schema/文档、本地进程级 MCP 握手已完成；全量离线测试 177/177 通过。**尚未重启 DSH、尚未接真实 Gemini integration**（需要用户操作）。
- **下一步**：用户加 Antigravity MCP 配置并提供 Gemini 的 Notion integration 授权 → 重启 DSH 加载新代码 → 按 `docs/GEMINI-TEST-PLAN.md` 让 GPT 建 `AB-GPT-…-GT1` 测试任务、Gemini 领取、GPT 真实账号审核。
- **卡点**：真实三方通信依赖 GPT 创建任务和用户授权 Gemini（不能由 DSH 冒充）；Notion 平台身份只能证明账号、不能证明「文字由模型生成」。

## 1. 改动清单（代码）

| 文件 | 改了什么 | 为什么 |
|---|---|---|
| `lib/store.mjs` | 任务记录新增 `dispatchAttempts/AttemptedAt/InFlight/Uncertain/LastError`、`seenReviewIds/lastTrustedReviewAt`；`load()` 把 `dispatchInFlight` 崩溃残留判为 uncertain；新增 `beginDispatch/finishDispatch/failDispatch/noteReviewSeen/hasSeenReview` | 派发写前标记 + 崩溃恢复 + 审核重放防护 |
| `lib/actions.mjs` | 领取/派发统一走 `attemptDispatch`（限流、写前标记、失败/不确定分流）；`syncPass` 增加 `recoverAcceptedDispatches` 与互斥；审核改用 `review-trust`；所有写操作加 `assertOwned` | 修复 Accepted 悬挂；作者校验；DSH 只碰自己的任务 |
| `lib/dispatcher.mjs` | 建会话成功但首条消息失败/续投失败 → 返回 `sessionId + uncertain:true`；新增 `resumeDispatch`（人工续投同一会话，不新建） | 避免「不确定时再开一个会话」导致重复执行 |
| `lib/review-trust.mjs`（新） | 审核策略、作者允许列表、通道/接收方/自审/重放校验、拒绝原因 | 缺陷 2 的单一权威 |
| `lib/agent-roles.mjs`（新） | DSH / Gemini 的任务归属、可写状态、消息类型、收发方 | Gemini 隔离的单一权威 |
| `lib/notion-transport.mjs` | 消息带 `author`（`created_by`）/`channel`；`identity='platform'`、`selfAuthorId()`；`Assigned To` 枚举加 Gemini | 可信作者来源；Gemini 任务可写入 |
| `lib/local-transport.mjs` | 模拟作者 `local:<from>`、`identity='simulated'`、`selfAuthorId()` | 离线测试可跑，但默认不信任 |
| `lib/security.mjs` / `lib/notion-schema.mjs` | 收发方/枚举加 Gemini | 协议一致性 |
| `lib/doctor.mjs` | 检查 reviewTrust（空允许列表 / 应急关闭 / 模拟身份）与 Gemini 配置 | 部署自检 |
| `lib/tools.mjs` | 更新 `bridge_accept` / `bridge_apply_feedback` 说明 | 让模型知道 DSH 只领 DSH 任务、审核要过作者校验 |
| `cordis.patch.yml` | 新增 `reviewTrust`（真实用户账号 id）与 `dispatch.maxRecoveryAttempts` | 生产配置（**下次重启 DSH 生效**） |
| `bin/bridge-cli.mjs` | 新命令 `review-authors` / `inspect-task` / `dispatch-state`；doctor 传 config | 配置允许列表 / 真实测试取证 / 派发排障 |
| `gemini/mcp-server.mjs`（新） | 最小能力 MCP adapter（6 工具，stdio JSON-RPC） | Gemini 接入层 |
| `gemini/schema.json`、`config.example.json`、`mcp-config.example.json`、`bin/set-token.mjs` | 工具 schema / 配置 / MCP 片段 / 凭据写入 | 可交付的接入物料 |
| `test/dispatch-recovery.test.mjs`（新） | 限流跨小时、失败重试、不确定不重派、崩溃重启、重试上限、遗留恢复、并发、回滚开关 | 缺陷 1 验收 |
| `test/review-trust.test.mjs`（新） | 伪造 from、正文回退、重放、Gemini 作者、合法 GPT、空允许列表、紧急开关 | 缺陷 2 验收 |
| `test/agent-roles.test.mjs`（新） | 角色矩阵 + DSH 不领取 Gemini 任务 | 隔离验收 |
| `test/gemini-adapter.test.mjs`（新） | 6 工具、越权拒绝、JSON-RPC、进程级 MCP 握手、schema 不漂移 | Gemini 验收 |
| `test/cli-setup-doctor.test.mjs`、`test/helpers.mjs`、`test/e2e-notion.test.mjs`、`test/fake-notion.mjs` | 子进程 stdio 改文件重定向（沙箱）；测试配置允许模拟作者；fake 评论作者可切换 | 让测试在 DSH 沙箱里可跑、能模拟 GPT 账号 |

文档：`docs/SECURITY-REVIEW-TRUST.md`、`docs/GEMINI-INTEGRATION.md`、`docs/GEMINI-TEST-PLAN.md`、
`docs/ROLLBACK-GEMINI-2026-12-01.md`、本文件；`docs/TRANSPORT-CONTRACT.md`、`docs/TEST-REPORT.md` 已更新。

## 2. 测试命令与实测结果（2026-12-01）

```powershell
cd <agent-bridge-dir>

# 全量离线（DSH 沙箱里 `node --test` 会因 spawn 管道 EPERM，必须用 in-process 隔离）
node --test --test-isolation=none "test\*.test.mjs"
# → tests 177 / pass 177 / fail 0（4–5 秒）

# 真实 Notion 自检（会读真实 token/database；doctor 只读）
node bin/bridge-cli.mjs doctor
# → token 有效、数据库可访问、schema 通过、评论通道可读；reviewTrust 若配置正确显示 ✅
```

真实环境证据（只读）：

- 真实 Notion 评论作者：`428d872b-594c-81fb-a3fd-000250904433`（用户账号，person）；
  DSH bot：`4289d790-a4d8-81aa-b90f-002797e268b5`。
- 真实任务 `AB-GPT-20261201-03` 的 `DECISION from: GPT` 由上述 person 账号写入 → 允许列表据此配置。
- 用新代码 + 真实 Notion 只读跑 `applyFeedback`：允许列表包含该账号 → `ok=true`，读到 DECISION 正文；
  允许列表为空 → `ok=false / REVIEW_UNTRUSTED`，明确列出作者 id 并 fail closed。
- 真实数据暴露一个解析 bug：GPT 评论不带 `at:`，原先用 epoch 排序会把审核排到 REVIEW_REQUEST 之前；
  已改为用 `comment.created_time` 兜底，并加集成用例。
- `bridge-cli review-authors AB-GPT-20261201-03` 输出：DSH bot 4 条、用户账号 2 条（DECISION GPT→DSH）。

## 3. 部署 / 切换（不要现在重启 DSH）

新代码已写进工作区；`profiles/desktop/node_modules/@local/agent-bridge` 是**指向本目录的 Junction**，
但 DSH Host 代码不热重载。切换需要：

1. 确认没有正在跑的酒馆/自动化会话需要保护（本次不重启、不中断）。
2. 备份 `data/state.json`（含 `seenReviewIds` / 派发标记）与 `cordis.patch.yml`。
3. 在合适时机重启 DSH → 新代码加载；`bridge_status` 应仍显示 `后端：notion（可用）`。
4. `bridge_status` 里应能看到 `reviewTrust` 相关提示（doctor 也会检查）。
5. 观察一轮轮询：已存在的 `In Progress` 任务（包括本任务）不会被重派；遗留的 `Accepted` 无 sessionId
   任务会在名额内**有上限地**补派一次。

切换前/后都可以跑：`node bin/bridge-cli.mjs dispatch-state <任务>` 看本地派发状态。

## 4. 仍然需要谁做什么

| 事项 | 谁做 | 具体动作 |
|---|---|---|
| 让新代码生效 | 用户 | 在方便时重启 DSH（不影响本次交付；不重启则旧行为继续） |
| 真实 Gemini 任务 | GPT | 建 `Assigned To=Gemini`、`Status=Ready` 的测试任务，Task ID 建议 `AB-GPT-20261201-GT1` |
| Gemini 授权 | 用户 | 建 Gemini integration、只分享 `Agent Tasks` 页面、把 token 放进 Gemini 进程环境（见 `docs/GEMINI-INTEGRATION.md` §5） |
| Antigravity MCP | 用户 | 把 `gemini/mcp-config.example.json` 的一项合并进 `%USERPROFILE%\.gemini\config\mcp_config.json`，重启 Antigravity |
| 真实审核 | GPT | 用自己的真实账号写 `REVIEW_FEEDBACK`/`DECISION` 评论（作者 id 会被 DSH 校验） |
| 最终验收 | GPT | 按 `docs/GEMINI-TEST-PLAN.md` 的三方步骤看证据并决定 |

## 5. 回滚

见 `docs/ROLLBACK-GEMINI-2026-12-01.md`。最短路径：
`dispatch.enabled=false`（止血）→ `reviewTrust.enforce=false`（仅应急）/ `dispatch.recoverAccepted=false`（回旧派发行为）→
移除 Gemini MCP 项 + 吊销 integration。
