# 安装与配置

> 目标：装完以后，`bridge_*` 工具出现在 DSH 里，后台轮询在跑，Notion 上派的任务能自动被领取。

## 0. 前置条件

| 需要 | 说明 |
|---|---|
| DSH Desktop | 本插件在 `desktop` profile 上验证 |
| Node ≥ 22 | 只用于跑本包自带脚本与测试；插件运行时用 DSH 自己的 Node |
| Notion 账号 | 第一版正式后端；**没有也能装**，会降级到本地 JSON 后端 |
| Notion Integration | 在 <https://www.notion.so/my-integrations> 创建，拿 token |

## 1. 安装 bundle

在 DSH 里让 Agent 执行：

```
plugin_manager action=install_bundle target=<agent-bridge-dir>
```

或者在侧边栏 **插件** → **添加插件** → 选本地目录 `<agent-bridge-dir>`。

安装成功的标志（三选一，越靠后越可信）：

1. `plugin_manager` 返回 `"application": "applied"`；
2. `profiles/desktop/package.json` 的 `dependencies` 多了 `"@local/agent-bridge"`，`dsh.profile.bundles` 多了 `"@local/agent-bridge"`；
3. **新开一个会话**，能看到 `bridge_status` 等 10 个工具 —— 这是唯一可信的「装好了」证据。

> 安装 / 升级后如果工具没变化：DAH 的 Host 代码不会随文件改动热重载，**重启一次 DSH**（或从托盘退出重开）才会加载新模块。

## 2. 配置 Notion（推荐）

### 2.1 建页面 + 授权 integration

1. Notion 里新建一个普通页面，例如 `Agent Bridge`。
2. 打开 **Connections**（页面右上 `⋯` → `Connections`）→ 添加你的 integration。
   - 不做这一步，API 会对该页面一律返回 404（Notion 的权限模型是「页面级授权」，不是 token 级）。
3. 确认 integration 有 **Insert content** 与 **Read content** 权限（默认就有）。

### 2.2 建数据库

```powershell
cd <agent-bridge-dir>
node bin/notion-setup.mjs --parent <Agent Bridge 页面 id>
# token 来源顺序：--token > 环境变量 NOTION_API_TOKEN > data/notion-token.txt（所以先做 2.3 也行）
```

输出 `database_id: xxxxxxxx-...`，并把它写进 `data/notion-database.txt`。
数据库 `Agent Tasks` 的属性/分节模板由脚本按 `docs/TRANSPORT-CONTRACT.md` §5 一次建好，不需要手工建。

### 2.3 填配置（通常不用改）

插件按这个顺序找 database id：

1. `cordis.patch.yml` 的 `config.notion.databaseId`；
2. 环境变量 `NOTION_DATABASE_ID`；
3. `data/notion-database.txt`（2.2 自动写入）。

所以跑完 2.2 就**不需要手改 YAML**。要覆盖时才改（注意：profile 层覆盖是**整块替换**，要把所有想保留的键写全）。

### 2.4 放 token

优先级从高到低：

```powershell
# A. 环境变量（DSH 进程启动前设置；托盘退出重开才生效）
setx NOTION_API_TOKEN "ntn_..."

# B. 本地凭据文件（推荐：不回显、不进 shell 历史）
node bin/bridge-cli.mjs set-token          # 粘贴 token 后 Ctrl+Z 回车
node bin/bridge-cli.mjs set-token --token ntn_...

# C. DSH 凭据服务里的 NOTION_API_TOKEN 引用
```

插件每次同步都重新解析 token，**轮换 token 不需要重启**。

> 绝不要把 token 写进 `cordis.patch.yml`、README、git，或粘进对话。`config.notion.token` 只为临时测试存在。

## 3. 验证

**先跑 doctor**（一条命令把配置/连通性/schema/评论通道全查一遍，只读）：

```powershell
cd <agent-bridge-dir>
node bin/bridge-cli.mjs doctor
```

- 全绿 → 继续；
- 报 `数据库 schema 不匹配契约` → 删掉那个数据库，重新跑 `notion-setup.mjs`；
- 报 `数据库不可访问` → 页面没分享给 integration；
- 报 `token 无效` → token 放错或已被 revoke。

再单独查连通性：

```powershell
node bin/bridge-cli.mjs health --database <database_id>
```

最后做一次**真实读写自测**（会建 1 个 `AB-SELFTEST-*` 测试页，跑完标 `Cancelled`，可在 Notion 里手删）：

```powershell
node bin/notion-selftest.mjs
```

它验证的是 doctor 查不到的东西：分节读写、评论消息往返、revision 语义。

然后在 DSH 里：

```
bridge_status
```

期望看到 `后端：notion（可用）`、`database=...`。

再跑一次真实往返（见 `docs/TEST-REPORT.md` 的 T1–T8）。

## 4. 配置项速查

| 键 | 默认 | 说明 |
|---|---|---|
| `dataDir` | `<工作区>/.agent-bridge` | 本地状态目录；建议用固定绝对路径 |
| `backend` | `auto` | `auto` / `notion` / `local` |
| `notion.databaseId` | `''` | Agent Tasks 数据库 id |
| `notion.timeoutMs` | `20000` | 单请求超时 |
| `notion.tokenFile` | `<dataDir>/notion-token.txt` | 本地 token 文件 |
| `poll.enabled` | `true` | 后台轮询 |
| `poll.intervalSeconds` | `60` | 最小 15 / 最大 3600 |
| `poll.maxBackoffSeconds` | `900` | 失败退避上限 |
| `poll.autoClaim` | `true` | 自动领取 Ready |
| `dispatch.enabled` | patch 里 `true` | 领取后自动开会话执行 |
| `dispatch.workspace` | — | 必须绝对路径且在 `allowedRoots` 内 |
| `dispatch.allowedRoots` | `D:\work`、`<DSH_HOME>` | 白名单 |
| `dispatch.maxPerHour` | `3` | 派发限流 |
| `dispatch.model` | 空 | `provider/model` |
| `dispatch.titlePrefix` | `Agent Bridge ·` | 新会话标题前缀 |

## 5. 关掉 / 卸载

- **只想停自动执行**：把 `dispatch.enabled` 改 `false`（任务仍会进收件箱，模型可手工推进）。
- **想完全静默**：`poll.enabled: false`（仍可用 `bridge_sync` 手动同步）。
- **卸载**：`plugin_manager action=remove_bundle target=@local/agent-bridge`。
  本地 `data/` 目录不会被删；要清就手动删。

## 6. 升级

```powershell
# 改完代码后
plugin_manager action=install_bundle target=<agent-bridge-dir>
# 然后重启 DSH（Host 模块不热重载）
```

升级前先备份 `data/state.json`（回滚时要用），见 `docs/TROUBLESHOOTING-ROLLBACK.md`。
