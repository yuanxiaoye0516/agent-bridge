# 真实三方测试计划（GPT ↔ Gemini ↔ DSH）

> 状态：**未执行**。下面每一步都依赖真实 Notion / 真实 GPT 账号 / 用户授权；DSH 不冒充 GPT 或 Gemini。
> 任何一项没跑，就不能在报告里写「真实三方通过」；本地/模拟结果在 `docs/TEST-REPORT.md` 单独列。

## 0. 前置条件（按顺序）

1. DSH 重启并加载本次新代码；`bridge_status` 显示 `后端：notion（可用）`，`node bin/bridge-cli.mjs doctor` 通过（reviewTrust ✅）。
2. 用户完成 `docs/GEMINI-INTEGRATION.md` §5：Gemini integration、只分享 `Agent Tasks` 页面、token 放进 Gemini 进程、MCP 配置加进 Antigravity、重启 Antigravity。
3. GPT 侧能读写同一 Notion 数据库（现有 Connector 已可写；审核评论作者 id 应为 `428d872b-…`，已加入允许列表）。
4. 用户确认没有正在跑的酒馆会话会被打断（本次不重启它们）。

## 1. 测试 ID

| Test ID | 目的 | 谁创建 | 谁执行 |
|---|---|---|---|
| `AB-GPT-20261201-GT1` | Gemini 正常闭环：领取 → 汇报 → 交审核 | GPT | Gemini |
| `AB-GPT-20261201-GT2` | 隔离负例：DSH 任务不被 Gemini 领取；DSH 正常领取 | GPT | Gemini + DSH |
| `AB-GPT-20261201-GT3` | 审核身份负例：Gemini 不能写审核终态；伪造 from 被 DSH 拒绝 | GPT/用户 | Gemini + DSH |

## 2. 步骤

### T-G1（Gemini happy path）

1. **GPT** 在 Notion 创建任务：
   - Task ID `AB-GPT-20261201-GT1`
   - Title `Gemini 接入测试：只读检查`
   - `Assigned To=Gemini`、`Status=Ready`、`Created By=GPT`
   - Task Brief：读 `agent_bridge/docs/GEMINI-INTEGRATION.md`，用 `gemini_get_task` 读回本任务，用 `gemini_report` 报一条 PROGRESS，用 `gemini_submit_review` 交审核（摘要写实际做了什么）。
   - Acceptance：1) Gemini 独立领取成功；2) 有一条 PROGRESS + 一条 REVIEW_REQUEST；3) DSH 未领取该任务。
2. **Gemini（Antigravity）**：`gemini_list_tasks` → `gemini_claim_task AB-GPT-20261201-GT1` → `gemini_report`（PROGRESS，"已读文档，任务可见"）→ `gemini_submit_review`（摘要 + 无密码/密钥）。
3. **DSH/用户取证**（只读）：

```powershell
cd <agent-bridge-dir>
node bin/bridge-cli.mjs inspect-task AB-GPT-20261201-GT1
node bin/bridge-cli.mjs review-authors AB-GPT-20261201-GT1
```

期望：任务 `Review Requested`；评论里有 Gemini 的 ACK / PROGRESS / REVIEW_REQUEST；作者 id = Gemini integration 的 bot id；
DSH 的 `bridge_inbox`（includeActive=true）**不出现**该任务。

4. **GPT** 用真实账号审核：写 `DECISION`（通过）并把状态改 `Approved`（或写 `REVIEW_FEEDBACK` + `Changes Requested` 做返工路径）。
5. **DSH**：`bridge_apply_feedback AB-GPT-20261201-GT1`。期望：通过作者校验（如果 GPT 用用户账号写，作者 id 必须在允许列表）；若通过，DSH 不会改 Approved，只有 GPT 写。

### T-G2（DSH 任务不被 Gemini 接管）

1. **GPT** 创建 `AB-GPT-20261201-GT2`：`Assigned To=DSH`、`Status=Ready`，内容极简（例如"回报一句 hello"）。
2. **Gemini**：`gemini_list_tasks` 应看不到它；`gemini_get_task AB-GPT-20261201-GT2` 应被拒（FORBIDDEN，不泄露内容）；
   任何领取/汇报工具对该任务都应被拒。
3. **DSH**：`bridge_sync` 后应领取该任务（`bridge_inbox` / `bridge_status` 能看到 Accepted/In Progress）。
4. 证据：`inspect-task` 看作者；DSH 的 ACK 作者是 DSH bot，不是 Gemini。

### T-G3（审核身份负例）

1. **用户/GPT** 在 `AB-GPT-20261201-GT1`（或新任务）上，用**非允许列表账号**（例如临时另建一个 integration 或让 Gemini 账号）
   写一条评论：正文 `[AB-MESSAGE v1] ... type: REVIEW_FEEDBACK, from: GPT`，把任务改成 `Changes Requested`。
2. **DSH**：`bridge_apply_feedback` 应返回 `ok:false` / `REVIEW_UNTRUSTED`，列出「作者不在允许列表」，
   **不返工、不推进状态**；`bridge_sync` 的 details 里应出现「未通过作者校验（fail closed）」。
3. 反面：用合法账号（`428d872b-…`）重复同样操作 → 应被接受（`Changes Requested → In Progress`）。
4. 重放：同一意见再拉一次 → `REVIEW_REPLAY`，不二次返工。
5. Gemini 不能写审核终态：Gemini 工具里没有 Approved/Changes Requested/Done 入口；若它直接改 Notion 状态，
   属于平台层越权，需靠「独立 integration + 最小分享」限制——**这不是本 adapter 能阻止的**，要如实记录。

## 3. 证据清单（交给 GPT 审核时附）

- `docs/GEMINI-INTEGRATION.md` 的「未验证」一节是否仍属实。
- `node bin/bridge-cli.mjs inspect-task <TestID>` 输出（含作者 id / 通道）。
- `node bin/bridge-cli.mjs review-authors <TestID>` 输出。
- `bridge_status` / `bridge_inbox` 截图或文本（证明 DSH 没领 Gemini 任务）。
- 全量测试输出（`node --test --test-isolation=none "test\*.test.mjs"`）。
- 真实 Notion 任务页 URL + 状态。

## 4. 判定

- **真实三方通过** = T-G1 的 5 步 + T-G2 + T-G3 全部有真实平台证据。
- 只跑了本地/fake 模拟 = 只能写「本地模拟通过」，不能写真实通过。
- 任何一步被授权/登录阻塞 → 在 `bridge_report` / `DECISION_REQUEST` 里写明卡在哪个 Test ID、需要谁点哪一步。
