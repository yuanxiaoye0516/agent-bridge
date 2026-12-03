# 回滚手册：2026-12-01 安全修复 + Gemini 接入

> 工作区不是 git 仓库（`<agent-conversation-dir>` 没有 `.git`），所以本次没有「一键 checkout 回旧代码」。
> 回滚分四档，从轻到重；**每一档都不需要动酒馆/其他项目**。

## 档 0：备份在哪

- 改动后快照：`backup/2026-12-01-gemini/`（改过的源文件 + `MANIFEST.sha256` + `state-snapshot-2026-12-01.json`）。
  用于「未来某次改坏了，恢复到本次交付状态」，也用于核对现场文件是否被改过（`Get-FileHash` 对比 MANIFEST）。
- **改动前的旧代码没有备份**：工作区不是 git 仓库，这是本次任务之前就存在的运维缺口；回旧代码见档 4。
- 部署前请再备份：`data/state.json`、`data/journal.jsonl`、`cordis.patch.yml`。
- **下次动这个插件前，建议先 `git init` 或至少整目录复制备份**；这是本次留下的改进项。

## 档 1：立即止血（不重启 DSH 也能做配置层？需要重启才生效）

`cordis.patch.yml`：

```yaml
dispatch:
  enabled: false          # 停止自动领取后的自动派发与 Accepted 补派
poll:
  intervalSeconds: 300    # 可选：降低轮询频率
```

重启 DSH 后生效。效果：不再自动开会话、不再自动返工；任务与消息都留在 Notion/本地，不丢。
（若连轮询也要停：`poll.enabled: false`。）

## 档 2：行为回退（保留新代码，但恢复旧行为）

```yaml
reviewTrust:
  enforce: false          # ⚠ 回到「只按消息 type 过滤」的旧行为，放弃作者校验；doctor 会 warn
dispatch:
  recoverAccepted: false  # 回到旧派发行为：领取后没派出去就停在 Accepted，不再自动补派
```

重启 DSH 生效。**不建议长期使用**：这两个开关就是为了应急，不是正常配置。

角色隔离（DSH 只能碰 DSH 任务、Gemini 只能碰 Gemini 任务）没有回退开关，是安全底线；
它不会导致任务丢失，只会拒绝越权写。

## 档 3：移除 Gemini 接入（不碰 DSH）

1. 从 `%USERPROFILE%\.gemini\config\mcp_config.json` 删掉 `agent-bridge-gemini` 这一项（本次没有替你加，若你加过就删）。
2. 删除 `agent_bridge/gemini/config.json`、`agent_bridge/gemini/data/gemini-notion-token.txt`（若存在）。
3. 到 Notion `Settings → Integrations` 吊销 Gemini integration 的 token，并从 `Agent Tasks` 页面 Connections 里移除它。
4. 重启 Antigravity（让 MCP 列表刷新）。
5. DSH 侧无需改动；Gemini 任务会留在 Notion，可由 GPT/用户改派或取消。

## 档 4：完全回到本次交付前

1. 先完成档 1（停自动派发），避免回滚过程中又开新会话。
2. 用 `backup/2026-12-01-gemini/state-snapshot-2026-12-01.json` 恢复 `data/state.json`（如果只是想恢复本地状态；
   **不要**用它覆盖 Notion）。
3. 本次没有旧代码快照；若必须回旧代码，需要从本次任务的 diff 逆向恢复（`docs/STAGE-2026-12-01-GEMINI.md` §1 列了每个文件的改动点），
   或者联系本次执行者。回旧代码后务必至少保留档 1 的 `dispatch.enabled=false`，否则旧的「永久悬挂」缺陷会回来。
4. 回滚后跑：

```powershell
cd <agent-bridge-dir>
node --test --test-isolation=none "test\*.test.mjs"
node bin/bridge-cli.mjs doctor
```

## 验证回滚是否成功

- `bridge_status`：确认自动派发状态、轮询状态符合预期。
- `node bin/bridge-cli.mjs dispatch-state <任务>`：看是否还有 uncertain / 尝试次数在增长。
- `node bin/bridge-cli.mjs tail-journal -n 30`：不应再出现 `dispatch` / `auto-resume` 新记录（档 1/2 后）。
- Notion 页面：不要出现新的 DSH 会话/ACK（除了正在跑的任务自身）。
