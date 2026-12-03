# Gemini 侧接入实施与阶段交接报告（2026-12-01）

> 对应交接书：`AB-GPT-20261201-04`（GPT 发起 → Gemini / Antigravity 实施）
> 当前状态：**Phase 1–5 已全部落地并完成真实 Notion 在线握手；尚未完成真实三方验收（GT1–GT3 依赖 GPT 派单、在 `agent_bridge` 工作区通过 Antigravity UI 加载 MCP、以及用户择机重启 DSH 加载新代码）。**

---

## 0. 三行摘要

- **状态**：已完成 Gemini MCP 适配器审计加固、Windows DPAPI + NTFS ACL 加密凭据存储、工作区级隔离配置（方案 A：`.agents/mcp_config.json`）、全量回归 `182/182` 通过，并在**真实 Notion** 完成独立身份校验、真实 DSH 任务越权拒绝测试、自动补齐 `Assigned To = Gemini` 数据库选项，以及向 GPT 发出首封正式握手回信（`AB-GEMINI-HANDSHAKE-01`）。
- **下一步**：1）等待 GPT 定时监测发现 `AB-GEMINI-HANDSHAKE-01` 并创建 `AB-GPT-20261201-GT1`（及 GT2/GT3）；2）用户回电脑后在 Antigravity 打开隔离工作区 `<agent-bridge-dir>` 执行 GT1，并在不打断酒馆会话时重启 DSH 加载最新 `reviewTrust`/派发恢复代码；3）建议顺手在 Notion 轮换一次本次经聊天传递的 Gemini Integration Secret。
- **卡点**：真实三方验收（GT1–GT3）尚未执行，不能写成「真实三方通过」；后台自动收件箱（Phase 9）已评估可行方案，须待手动三方验收通过且用户确认频率与成本策略后再启用。

---

## 1. Phase 1–2 本机核查与安全加固

改动前已将原始 `gemini/` 与 `test/gemini-adapter.test.mjs` 完整备份至：`backup/2026-12-01-gemini-integration/`；未改动任何 DSH 核心 `lib/` 代码、未修改全局 `%USERPROFILE%\.gemini\config\mcp_config.json`、未触碰酒馆目录 `<gemini-workspace>\ying-home`。

| 文件 | 变更内容 |
|---|---|
| `gemini/lib/dpapi-token.mjs`（新） | Windows DPAPI (`CurrentUser`) 加密/解密（明文仅经 stdin/stdout 内存流，绝不进命令行参数）+ `icacls` 移除继承权限仅授权当前用户读写 |
| `gemini/bin/set-token.mjs` | 升级为掩码交互输入 + DPAPI 加密写入 `gemini/data/gemini-notion-token.dpapi`；禁用 `--token` 命令行参数；支持 `--stdin` / `--check` / `--clear` |
| `gemini/bin/check-gemini.mjs`（新） | 仅使用 Gemini 独立凭据的只读自检，强制校验 Gemini Bot ID ≠ DSH Bot ID (`4289d790-a4d8-81aa-b90f-002797e268b5`) |
| `gemini/mcp-server.mjs` & `gemini/schema.json` | 升级至 `v0.2.0`（7 个受限工具）：补齐 `Requires Approval=true` 强制拦截（`APPROVAL_REQUIRED`）、`Changes Requested → In Progress` 自动迁移、`getTaskDetail` 拉取完整 8 个正文分节、`timeoutMs` 透传、懒初始化容错、优雅处理 `Assigned To=Gemini` 尚未创建时的 400、新增锁定 `AB-GEMINI-HANDSHAKE-01` 的幂等受限握手工具 `gemini_handshake` |
| `.agents/mcp_config.json`（新） | 方案 A 工作区级隔离配置（指向绝对 Node 路径与 `gemini/mcp-server.mjs`，不含明文密钥） |
| `gemini/antigravity-plugin/`（新） | 预留的可开关插件包（当前未安装到全局，遵守用户选择的方案 A） |
| `test/gemini-adapter.test.mjs` | 扩充至 14 项用例（含 DPAPI 往返、Requires Approval、受限握手幂等与脱敏、未配 Token 容错、缺 select 选项容错）；全量回归 `182/182` 通过 |

---

## 2. Phase 3–5 真实 Notion 在线验证证据（2026-12-01）

1. **独立凭据与访问控制**
   - 凭据已加密保存至：`<agent-bridge-dir>\gemini\data\gemini-notion-token.dpapi`（`storage=windows-dpapi`，磁盘无明文）。
   - `icacls` 验证：仅 `<LOCAL_PC>\<USER>:(R,W)`，已移除继承权限。
   - **安全提示**：因用户当时不在电脑边，该密钥经聊天传递；建议回电脑后在 Notion `My Integrations` 中对 `Agent Bridge - Gemini` 点击 **Regenerate** 并本地重跑 `node gemini/bin/set-token.mjs` 完成轮换。
2. **独立身份与权限实测（`node gemini/bin/check-gemini.mjs` 全绿）**
   - Gemini Bot 名称：`Agent Bridge - Gemini`
   - Gemini Bot Author ID：`4299d790-a4d8-8123-ba14-002738132433`（已确认与 DSH Bot ID `4289d790-a4d8-81aa-b90f-002797e268b5` 完全独立）
   - 数据库：`Agent Tasks` (`4289d790-a4d8-81fb-9aa3-eb0d60159cf8`)，14 个属性齐全
   - `Assigned To` 选项：已自动创建并包含 `Gemini`（全部：`GPT / DSH / User / Gemini`）
   - 评论通道：可读、可写
3. **真实 Notion 越权隔离实测（经 `gemini/mcp-server.mjs` 真实 stdio MCP 进程）**
   - `gemini_get_task` 读取真实 DSH 任务 `AB-GPT-20261201-04`（`4289d790-a4d8-819e-979b-dd424f70fbd5`）→ 返回 `isError: true`，`[FORBIDDEN] Gemini 不能读取任务：任务 AB-GPT-20261201-04 的 Assigned To=DSH，只允许处理 Assigned To=Gemini 的任务。`
   - `gemini_claim_task` 尝试领取该 DSH 任务 → 返回 `isError: true`，`[FORBIDDEN]`。
4. **首次真实握手通知（已写入 Notion）**
   - 任务编号：`AB-GEMINI-HANDSHAKE-01`（`Assigned To=Gemini`，`Created By=Gemini`，`Status=Review Requested`）
   - Notion 页面 URL：<https://app.notion.com/p/AB-GEMINI-HANDSHAKE-01-4299d790a4d8812ea2a5f800825a589d>
   - `bridge-cli inspect-task AB-GEMINI-HANDSHAKE-01` & `review-authors` 核实：评论通道（`channel=comment`）存在 `PROGRESS from=Gemini→GPT`，平台 `created_by = 4299d790-a4d8-8123-ba14-002738132433`。
   - DSH 轮询日志核实（`data/journal.jsonl`，`2026-12-01T02:08:51.736Z`）：`claimed: 0, dispatched: 0, errors: 0`，未误领 Gemini 握手记录。

---

## 3. Phase 9 自动收件箱能力评估（Antigravity 2.36.0，尚未启用）

已核查 Antigravity 2.36.0 原生定时自动化机制（`~/.gemini/config/sidecars/<id>/sidecar.json`，`"builtin": "schedule"`）：

- **可行性**：支持标准 cron + `CRON_TZ=Asia/Shanghai`，每次触发新建独立对话检查收件箱，不干扰用户的其他 Antigravity 会话（含酒馆会话）。
- **工作区与权限隔离**：可通过 `agent_permissions.workspace_uris: ["file:///D:/work/agent-conversation/agent_bridge"]` 严格限定仅访问 Agent Bridge 工作区，并通过 `access_grants` 仅放行显式 MCP 工具（如 `mcp(agent-bridge-gemini/gemini_list_tasks)` 等），其余未授权命令自动拒绝。
- **防并发与成本控制（第一版保守策略草案）**：
  - 定时频率保守（例如每 15–30 分钟或按需每小时），无 `Ready` 任务立即结束；
  - 每次触发最多处理 1 个低/中风险且 `Requires Approval=false` 的任务；高风险或需授权任务仅报告等待用户确认；
  - 默认禁用，需用户在 Antigravity **Automations Dashboard** 手动开启，且可随时一键暂停；
  - 局限：Notion 无原生 CAS，若上一轮执行超长跨过下一个 cron 周期存在重叠窗口，首版应搭配本地锁文件或在定时周期内保持单任务短执行。
- **当前状态**：未创建、未启用，待 GT1–GT3 真实三方验收通过并经用户确认具体频率后再配置。

---

## 4. 尚未完成与真实限制

1. **真实三方验收（GT1–GT3）尚未执行**：需等待 GPT 看到 `AB-GEMINI-HANDSHAKE-01` 后创建 `AB-GPT-20261201-GT1` / `GT2` / `GT3`。
2. **Antigravity UI 实机加载验证**：方案 A 的 `.agents/mcp_config.json` 已就位，待用户在 Antigravity 中打开 `<agent-bridge-dir>` 工作区后，在会话内实测原生调用 `agent-bridge-gemini` MCP 工具完成 GT1。
3. **DSH 尚未重启**：DSH 当前仍在跑旧版本代码；GT2/GT3 验收前需用户择机重启 DSH 加载 `reviewTrust` 与派发恢复逻辑。
4. **平台层隔离诚实边界**：`Agent Tasks` 数据库仍由 GPT / DSH / Gemini 共享；角色隔离目前由 MCP Adapter 应用层强制执行，独立 Integration + 仅分享 `Agent Tasks` 限制了外泄面，但 Notion 不支持行级写权限。
5. **DPAPI 同用户边界**：Windows DPAPI (`CurrentUser`) + NTFS ACL 防止明文泄露与跨账号读取，但不隔离同一 Windows 账号下的同权进程。

---

## 5. 回滚方法（不影响 DSH 与酒馆）

1. 删除工作区配置：`<agent-bridge-dir>\.agents\mcp_config.json`。
2. 清理本地加密凭据：`node gemini/bin/set-token.mjs --clear`。
3. 在 Notion `My Integrations` 吊销 `Agent Bridge - Gemini` 并从 `Agent Tasks` 的 Connections 中移除。
4. 如需回退 `gemini/` 代码：从 `backup/2026-12-01-gemini-integration/` 覆盖恢复。
