# 故障排查与回滚

## 0. 先跑这三条

```powershell
cd <agent-bridge-dir>
node bin/bridge-cli.mjs status        # 本地执行状态镜像（领取过什么、退避到何时）
node bin/bridge-cli.mjs health        # 后端连通性（本地 JSON / Notion）
node bin/bridge-cli.mjs tail-journal -n 30   # 最近 30 条审计事件
```

DSH 里再跑一次：

```
bridge_status verbose=true
```

日志：`<dataDir>/logs/plugin.log`（运行日志）与 `<dataDir>/journal.jsonl`（审计，只追加）。

---

## 1. 工具没出现（`bridge_*` 一个都没有）

| 检查 | 结论 |
|---|---|
| `plugin_manager action=list_plugins` 里有 `@local/agent-bridge` 且 enabled | 没有 → 没装上，重新 `install_bundle` |
| profile `package.json` 的 `dsh.profile.bundles` 有 `@local/agent-bridge` | 没有 → bundle 没被选中，重装 |
| 是不是**当前这个会话**里没有 | 插件是在进程级注册的；如果刚安装，**新开会话**才准 |

**最常见原因**：装完没重启。Host 插件代码不热重载 —— 安装后或改代码后要重启 DSH。

`plugin_manager` 返回 `"application":"applied"` 只说明配置写进去了，不代表工具在旧会话里可见。

---

## 2. `bridge_status` 说后端不可用

### 2.1 降级到了 local（最常见）

输出里会有 `降级原因：Notion token 未配置…` 或 `databaseId 未配置`。

- 检查 token：`node bin/bridge-cli.mjs health`
- 检查 databaseId：`cordis.patch.yml` 的 `config.notion.databaseId` 是否填了完整 UUID
- 环境变量方式需要**重启 DSH 进程**才生效（进程启动时读环境）
- 文件方式立刻生效（每次同步重新读）

### 2.2 `AUTH_FAILED`（401/403）

- token 过期/被删 → 去 Notion 重建 integration，重新 `set-token`
- token 是对的但页面没授权 → Notion 里打开 `Agent Bridge` 页面 → `⋯` → `Connections` → 加 integration
- 确认 token 是 **integration token**（`ntn_…` / `secret_…`），不是 OAuth access token

### 2.3 `NOT_FOUND`（404）

99% 是「数据库没分享给 integration」。Notion 的权限是页面级的，token 再对也没用。

### 2.4 `RATE_LIMITED`（429）

Notion 限制平均 3 请求/秒。插件已按 `Retry-After` 重试并指数退避；
如果持续 429：把 `poll.intervalSeconds` 调大到 120–300，或减少任务数量。

### 2.5 `NETWORK` / `SERVER`

代理、DNS、Notion 故障。插件会自动退避（最长 `poll.maxBackoffSeconds`，默认 15 分钟）。
`bridge_status` 的「退避中」会显示下次重试时间。恢复后自动清零。

---

## 3. 任务一直是 `Ready`，没被领取

按顺序排查：

1. `Assigned To` 是不是 `DSH`？（插件只领 DSH 的）
2. `poll.autoClaim` 是不是被关了？
3. `Requires Approval` 勾了 → **这是故意的**，不会自动领；需用户授权后 `bridge_accept userApproved=true`。
4. 这个任务之前已经被领过（本地 `state.json` 有 `claimedAt`）→ 幂等保护。要重新跑：先 `bridge_cancel` 再新建。
5. 轮询根本没跑：`bridge_status` 看 `轮询：运行中`。不在跑 → 检查 `poll.enabled`，或重启 DSH。
6. 手动试：`bridge_sync`，看返回的「扫描 N」。

---

## 4. 领取了但没自动执行

看 `bridge_status` 的「自动派发：开/关」和领取结果里的那行说明：

| 提示 | 原因 | 处理 |
|---|---|---|
| `dispatch.enabled=false` | 没开 | 改配置 |
| `任务需要用户授权` / `高风险任务不自动派发` | 安全闸门 | 手工执行，或降低风险等级 |
| `本小时已派发 N/M（限流）` | 防任务风暴 | 任务留在 `Accepted`，下一轮同步在跨小时/名额恢复后自动补派；也可调 `maxPerHour` |
| `当前 profile 没有可用的会话服务` | 非 Web/Desktop 部署 | 手工执行 |
| `目录不在白名单内` | `dispatch.workspace` 不在 `allowedRoots` | 改配置 |
| `派发失败：...` | 建会话时抛错 | 看 `journal.jsonl` 里 `dispatch-failed` 的 detail；下一轮会重试，上限 `maxRecoveryAttempts` |
| `派发结果不确定` | 会话可能已建、首条消息失败 | **不要手工再开一个会话**；用 `bridge-cli dispatch-state <任务>` 看 sessionId，核对那个会话 |

**注意（2026-12-01 后）**：派发失败不立即丢弃；`syncPass` 会按 `dispatch.maxRecoveryAttempts` 有限重试。
但「结果不确定」（进程崩溃/首条消息失败）**永不自动重派**，避免同一任务被执行两次。

—— 新增排障命令：

```powershell
node bin/bridge-cli.mjs dispatch-state <任务>   # sessionId / 尝试次数 / 是否不确定 / 最近错误
node bin/bridge-cli.mjs tail-journal -n 30      # 看 dispatch-* / review-* 事件
```

---

## 5. 重启后重复领取 / 重复执行

理论上不会：`canClaim` 同时看远程状态和本地 `claimedAt`。如果真的发生了：

1. 先看 `state.json` 里该任务的 `claimedAt` 是否为空 —— 空 = 本地状态没落盘（磁盘满/权限）。
2. 检查 `dataDir` 是否被换了（不同 dataDir = 不同记忆）。
3. 手动修：把 `state.json` 里该任务的 `claimedAt` 补成时间戳，或直接把远程改成 `Cancelled` 重开。

## 6. 重启后任务丢了

远程任务不会丢。本地 `state.json` 丢了的后果只是「重新领一次」，而且 `Ready` 之外的不会重领。
恢复本地状态：把备份的 `state.json` 放回 `<dataDir>/`，重启 DSH。

## 7. GPT 的消息读不到 / 审核被拒

- `bridge_apply_feedback` 只认 `REVIEW_FEEDBACK` / `DECISION` 两类。GPT 写了别的类型不会显示。
- **现在会校验作者**：必须来自 Notion 评论通道、作者 id 在 `reviewTrust.allowedAuthorIds` 里、`to: DSH`、
  任务 `Assigned To=DSH`。`from: GPT` 只是正文声明，不作数。
- 返回 `REVIEW_UNTRUSTED`：用 `node bin/bridge-cli.mjs review-authors <任务>` 看真实作者 id，
  把允许的账号加进 `cordis.patch.yml` 的 `reviewTrust.allowedAuthorIds`（不要用 `enforce=false` 图省事）。
- 返回 `REVIEW_REPLAY`：这条意见之前已经处理过（防重放），不是新意见。
- 返回 `NO_FEEDBACK`：可能真的没有评论，或消息在「最后一条 REVIEW_REQUEST」之前（新一轮审核要重新写）。
- 消息必须是页面**评论**，或正文里以 `[AB-MESSAGE v1]` 开头的块；**正文块不参与审核**（没有作者语义）。
- 看原始消息：`node bin/bridge-cli.mjs inspect-task <任务>`（真实 Notion，只读；显示作者/通道）。

## 8. `state.json` / `local-backend.json` 损坏

插件会自动把坏文件 `rename` 成 `*.corrupt-<时间戳>` 再重建，**不会静默清空**。
恢复：确认备份文件完好 → 改名回原名 → 重启 DSH。

## 9. 自动派发出了太多会话

1. 立刻把 `dispatch.enabled` 改 `false`（下一轮生效），或直接 `bridge_status` 确认后停插件。
2. 把 `dispatch.maxPerHour` 调小（例如 1）。
3. 把飙出去的任务 `bridge_cancel`。
4. 检查任务是否被重复写成 `Ready`（见 §5）。

---

## 回滚

### R1. 关闭自动执行（最轻，30 秒）

`cordis.patch.yml`：

```yaml
dispatch:
  enabled: false
```

重启 DSH。任务仍会被领取并进收件箱，但不会自动开会话、不烧 token。

### R2. 完全静默

```yaml
poll:
  enabled: false
dispatch:
  enabled: false
```

之后只能手动 `bridge_sync`。

### R3. 切回离线后端（Notion 出问题时的降级）

```yaml
backend: local
```

注意：**两个后端不会自动合并**。切过去期间产生的任务只存在本地 `local-backend.json`。

### R4. 卸载插件

```
plugin_manager action=remove_bundle target=@local/agent-bridge
```

- profile 里的 `@local/agent-bridge` 行会被移除；
- `dataDir` 不会被删；
- 卸载后重启 DSH，`bridge_*` 工具消失。

### R5. 恢复到旧版本

```powershell
# 1) 备份当前
Copy-Item agent_bridge\data\state.json "agent_bridge\data\state.json.bak-$(Get-Date -Format yyyyMMdd-HHmmss)"
# 2) 把旧版目录覆盖回来（或 git checkout）
# 3) 重装
plugin_manager action=install_bundle target=<agent-bridge-dir>
# 4) 重启 DSH
```

`state.json` 的 `version` 字段会用于将来的迁移；当前只有 v1，改结构前必须先加迁移。

---

## 安全事件处置

### token 泄露（贴进聊天 / 提交到 git / 写进 Notion）

1. 立刻在 Notion 里 **revoke** 该 integration（my-integrations → 你的 integration → Delete/Revoke）；
2. 新建 token，`node bin/bridge-cli.mjs set-token` 覆盖；
3. 检查 `journal.jsonl` 里有没有异常消息；
4. 清理泄露载体（聊天记录、commit 历史）。

### 误派发了不该跑的任务

1. `bridge_cancel <任务> reason="误派发"`；
2. 去那个自动开的会话里发「停止」并检查它改了什么（git status / diff）；
3. 检查 `journal.jsonl` 的 `auto-dispatch` 记录，拿到 sessionId。

### 任务内容尝试注入指令

插件已经把任务正文标记为外部数据、禁止自动执行危险操作。若仍看到 DSH 执行了可疑指令：

1. 记录任务 id 与消息；
2. `bridge_cancel`；
3. 把该任务的 `Risk Level` 改 `High` 或加 `Requires Approval`；
4. 检查 `journal.jsonl` 与那个会话的 diff。
