# 测试报告

> 结论先行：**离线可测的部分全绿（2026-12-01：177 个用例）。** 本轮（AB-GPT-20261201-04）新增 38 个用例覆盖两个缺陷（派发悬挂、审核作者可伪造）与 Gemini 隔离接入；另有一个**真实进程级 MCP 握手**用例。真实 Notion 工作区已打通并验证（§9）；ChatGPT 的真实派单/审核往返见 §10.5（仍未由 DSH 冒充执行）。下面把「证明了什么」「没证明什么」分开写，不把 `application: applied` 当验收。

## 1. 环境

| 项 | 值 |
|---|---|
| 日期 | 2026-11-30（首版）/ 2026-12-01（缺陷修复 + Gemini 接入） |
| 系统 | Windows（PowerShell 5.1 会话 + `pwsh`） |
| Node（跑测试用） | v24.12.0（PATH 上的 `node`） |
| DSH | Desktop，profile = `desktop` |
| 插件版本 | `@local/agent-bridge@0.1.0` |
| 后端 | 测试用 `local` / 内存 Notion 模拟器；真实联调用 `notion` |

复现（**DSH 沙箱里必须加 `--test-isolation=none`**：默认的 test runner 会用管道 spawn 子进程，沙箱禁止命名管道 → EPERM）：

```powershell
cd <agent-bridge-dir>
node --test --test-isolation=none "test\*.test.mjs"
```

## 2. 汇总

`tests 177 / pass 177 / fail 0`，约 4–5 秒（含 5 次真子进程），**不联网、不写用户数据**（每个用例用独立临时目录）。

| 文件 | 用例 | 通过 | 覆盖 |
|---|---|---|---|
| `state-machine.test.mjs` | 10 | 10 | 10 状态全表、每条合法/非法迁移、终态无出边、写权限表、宽松读归一化 |
| `security.test.mjs` | 12 | 12 | 控制字符/限长、密钥扫描与脱敏、消息校验、成果路径规则、目录白名单、派发 prompt 包装与截断 |
| `message-format.test.mjs` | 9 | 9 | `[AB-MESSAGE v1]` 编解码往返、`---` 不误判、坏消息降级不丢内容、去重标记 |
| `store.test.mjs` | 11 | 11 | 原子写、重载持久化、`messageCount`/`lastSeenMessageCount` 分离、领取幂等、编号、限流、损坏备份、journal |
| `local-transport.test.mjs` | 13 | 13 | 创建/读取/只改给定字段、revision 变化、消息往返、过滤排序、持久化、跨进程可见、损坏重建 |
| `transport.test.mjs` | 10 | 10 | 后端选择与降级、token 每次重读、databaseId 文件解析、`NOT_CONFIGURED`、`describe()` 不泄密 |
| `poller.test.mjs` | 7 | 7 | 启停、成功/失败计数、指数退避与上限、间隔下限、不并发跑两份 |
| `dispatcher.test.mjs` | 8 | 8 | 建会话 + 首条消息、目录白名单、未启用/无服务拒绝、续会话、密钥不进 prompt |
| `notion-client.test.mjs` | 15 | 15 | 请求头、401/404/400 翻译、429 + Retry-After 重试、超时、5xx、分页与页数上限、日志脱敏、非 JSON 响应 |
| `notion-transport.test.mjs` | 17 | 17 | 属性映射、8 分节读写、只改目标字段、消息往返、正文块消息通道、revision、`expectedRevision` 冲突、枚举校验、`NOT_CONFIGURED` |
| `cli-setup-doctor.test.mjs` | 7 | 7 | **真跑 CLI 子进程**：notion-setup 建库（校验建出的 schema）、doctor 全绿/schema 坏/token 无效/缺凭据六种情形
| `e2e-notion.test.mjs` | 6 | 6 | **Notion 路径端到端**：health、收件箱、自动领取、汇报、交审核、GPT 驳回、返工、二次提交、通过、关闭、幂等、需授权拦截、非法枚举不写坏页面 |
| `plugin-load.test.mjs` | 6 | 6 | 用假 ctx 真 `apply()`、10 个工具齐全、schema/render、错误收敛 |
| `e2e-local.test.mjs` | 7 | 7 | 见 §3 的 T1–T10 |
| `dispatch-recovery.test.mjs`（新） | 9 | 9 | 限流跨小时恢复、明确失败重试、**不确定不重派**、崩溃重启、重试上限、遗留 Accepted 恢复、并发互斥、回滚开关、In Progress 不重派 |
| `review-trust.test.mjs`（新） | 15 | 15 | 伪造 from / 正文回退 / 自审 / 缺作者 / 空允许列表 / 重放 / 模拟身份 / 应急开关 + Notion 形状集成（合法、伪造、Gemini、正文、空列表、`at` 缺失、syncPass fail closed） |
| `agent-roles.test.mjs`（新） | 5 | 5 | 角色矩阵、跨角色 `FORBIDDEN`、Gemini 不能写审核终态、DSH 不领取/不接管 Gemini 任务 |
| `gemini-adapter.test.mjs`（新） | 9 | 9 | 6 工具固定、只读写自己的任务、状态/消息限制、JSON-RPC、**真进程 MCP 握手**、schema 不漂移 |

## 3. SPEC §9 验收项对照

| 编号 | 测试 | 离线是否通过 | 验证方式 |
|---|---|---|---|
| T1 | GPT 创建任务 | ✅ | `local.createTask({status:'Ready'})` 后字段完整 |
| T2 | DSH 发现任务（无需人工复制） | ✅ | `actions.syncPass()` → `claimed=1`，远程状态变 `Accepted`，本地记 `claimedAt` |
| T3 | DSH 执行任务（状态+日志正确） | ✅ | `bridge_report` → `In Progress`，消息落盘 |
| T4 | DSH 提交报告（GPT 能读） | ✅ | `submitReview` → `Review Requested`，`Result Summary` / `Artifact Links` / `REVIEW_REQUEST` 都在 |
| T5 | GPT 审核写意见 | ✅ | 模拟 GPT：写 `REVIEW_FEEDBACK` + `Changes Requested` |
| T6 | DSH 收到意见并返工 | ✅ | `syncPass` 发现新意见；`applyFeedback` 拉正文并回 `In Progress` |
| T7 | 二次审核 | ✅ | 再次 `submitReview` → `Review Requested` |
| T8 | 最终关闭 | ✅ | GPT → `Approved`；`complete` → `Done` + `FINAL_REPORT` |
| T9 | 中断恢复（不重复/不丢） | ✅ | 同 dataDir 重建实例 → 再同步 `claimed=0`、`claimedAt`/`attempts` 保留、`ACK` 仅 1 条；远程被改成 `Cancelled` 时能对齐 |
| T10 | 权限检查 | ✅ | 需授权任务不被自动领取；无 `userApproved` 领取被拒；`In Progress` 直接 `complete` 被拒；`report` 不能写 `Review Requested`/`Approved`；消息里的明文密钥被脱敏 |

补充用例（SPEC 没列但必须有的）：

- 重复派发（远程被写回 `Ready`）不会执行第二次；
- 非法迁移在真实调用路径上被拒（未领取就汇报 → `CONFLICT`）；
- 本地后端跨进程可见（CLI 写、插件读）；
- 自动派发：禁用/越界目录/无会话服务/无 workspace 四种情况都拒绝且不建会话。

### 3.1 「Notion 路径」端到端是怎么测的

`test/fake-notion.mjs` 是一个内存版 Notion HTTP 模拟器，只实现本插件用到的端点：
`/users/me`、`/databases/:id`、`/databases/:id/query`（filter: and/or/select/checkbox/title/rich_text/timestamp）、
`/pages` 的增删改查、`/blocks/:id/children` 的读/追加/删除、`/comments` 的读写。

`test/e2e-notion.test.mjs` 把 `createTransportStack({backend:'notion', notion:{fetchImpl: fake.fetch}})` 接进
**和真实环境同一套 `actions`**，因此 T1–T8 的每一步都真的经过了：

- 属性映射（Task ID / Status / Assigned To / Result Summary / Artifact Links …）；
- 8 个分节 heading 与子块读写、只重写变化的分节；
- 评论消息通道（`[AB-MESSAGE v1]` 编码 → 评论 → 读回解析）；
- `revision = last_edited_time|评论数` 的变化语义；
- `queryTasks` 的 filter/sort/分页与 `syncPass` 的领取判定。

它**不**证明真实 Notion 的权限模型、限流、长度上限与时间语义——那些在 §5.1。

### 3.2 用户要跑的两条命令也真跑过

用户第一次接 Notion 时，最容易错的不是插件代码，而是「页面没分享给 integration」「数据库手工建的属性名不对」。所以这两条命令有回归测试（`test/cli-setup-doctor.test.mjs`）：

- 起一个本地假 Notion HTTP 服务器（`test/fake-notion-server.mjs`），用 `spawn` **真跑子进程**：
  - `node bin/notion-setup.mjs --parent … --token … --base-url <假服务器>` → 退出码 0、stdout 有 `database_id`、`data/notion-database.txt` 落盘、假服务器里新建库的 **14 个属性名与类型**和 `lib/notion-schema.mjs` 完全一致；
  - `node bin/bridge-cli.mjs doctor --data … --base-url <假服务器> --json` → `ok:true`、`failures:0`、能识别 database id 来源是 `notion-database.txt`。
- `doctor` 的负向用例：schema 被改坏时明确说出「哪个属性、期望什么类型、怎么重建」；token 无效、数据库不存在、缺凭据都返回可读失败 + 退出码 1，不抛异常。

## 4. 真实 DSH 进程内验证（已做）

不只是单测 —— 在运行中的 DSH 里实际装上并调用了：

1. `plugin_manager install_bundle(target=...agent_bridge)` → `"application": "applied"`，profile 出现 `@local/agent-bridge`。
2. 工具注册是真的：安装后**当前运行会话立刻拿到 10 个 `bridge_*` 工具 schema**（HMR 注入），并实际调用：

```
> bridge_status
## Agent Bridge 状态
后端：local（可用）
说明：本地 JSON 后端可用：<agent-bridge-dir>\data\local-backend.json（0 个任务）
配置：backend=auto · 未填 Notion databaseId · 降级原因：Notion token 未配置…
本地状态：0 个任务镜像 · 最近同步 从未
自动领取：开 · 自动派发：开（每轮最多 3 个/小时）
轮询：运行中 · 每 60s · 成功 0 / 失败 0
```

```
> bridge_inbox
收件箱空：没有 Assigned To=DSH 的 Ready / Changes Requested 任务。

> bridge_accept id=不存在的任务
[NOT_FOUND] 找不到任务「不存在的任务」。先用 bridge_inbox 看有哪些。
```

3. 后台轮询确实在跑（`data/logs/plugin.log`）：

```
14:29:25 插件已加载：dataDir=… poll=on dispatch=on
14:29:25 已注册 10 个 bridge_* 工具
14:29:26 轮询已启动：每 60 秒一轮（退避上限 900 秒）
14:29:28 Notion 不可用，降级到本地后端：Notion token 未配置…
14:29:31 轮询成功（startup，9ms）：领取 0 · 派发 0 · 返工 0 · 错误 0 · 扫描 0
14:30:31 轮询成功（interval，3ms）：…
```

4. 降级逻辑在真实进程生效：没配 Notion 时不报错、不阻塞，`bridge_status` 明确写出降级原因。

## 5. 未验证（需要真实凭据 / 未做的部分）

| 项 | 状态 | 为什么没做 | 怎么补 |
|---|---|---|---|
| Notion **真实工作区**的创建/读取/更新/评论 | ✅ **已验证**（2026-12-01，见 §9） | — | — |
| ChatGPT 通过 Connector 派单/审核 | ❌ 未验证 | 无法从 DSH 侧确认 ChatGPT 连的是哪个工作区、能否创建评论 | 把 `docs/GPT-USAGE.md` 给 GPT，跑一轮真实往返 |
| 自动派发真的建出 DSH 会话并跑完任务 | ⚠️ 只做了单测 | 当前运行进程加载的是**修复前**的模块（Host 代码不热重载）；且需要真任务才触发 | 重启 DSH 后：CLI 造一个 Ready 任务 → `bridge_sync` → 观察是否出现新会话 |
| Notion 侧 429 实测 | ⚠️ 只有桩 | 不联网 | 接上真实 token 后看 `journal.jsonl` 是否有 `RATE_LIMITED` |
| 多 Worker 并发 | ❌ 不做 | SPEC 第一版不需要 | Phase 4 |

**没有把「插件加载成功」当验收**：上面第 4 节是真调用了工具；第 5 节的表是明确留白。

### 5.1 Notion 真实行为 checklist（2026-12-01 已对真实工作区逐项核对）

| # | 行为 | 结论 |
|---|---|---|
| 1 | 单条评论总长上限 | 未触发：我们的消息都 <2000 字符。长消息拆 `[AB-PART]` 的分支仍只在单测里验过 |
| 2 | rich_text 属性跨段总长 | 未触发：`Result Summary` / `Artifact Links` 都很短 |
| 3 | 评论是否更新 `last_edited_time` | ✅ **实测：不更新**。证实 `revision = last_edited_time\|评论数` 是必须的 |
| 4 | comments 读写能力开关 | ✅ 实测可读可写（doctor 评论通道 + selftest 写回都通过） |
| 5 | `POST /databases` 空 schema 是否被接受 | ✅ **接受**（`{select:{}}` / `{date:{}}` / `{checkbox:{}}` 都建库成功） |
| 6 | 开放 select 写新值是否自动建选项 | ✅ 实测：写 `Project=Agent Bridge` 成功并读回 |
| 7 | **heading 子块 + `has_children` 行为** | ❌→✅ **发现真坑**：heading 只有创建时带 children 才允许后来追加；空 heading 追加会 400 `Block does not support children`。已改为「整页正文重建」，见 §9 |
| 8 | `PATCH /blocks/{id}/children` 只能末尾追加 | ✅ 实测符合，因此无法中间插入，只能重建 |
| 9 | 页面级评论是否包含 inline 评论 | 仍未核实（当前只统计页面级，够用） |
| 10 | 429 / 529 / 实际耗时 | 未触发限流；`getTask` 约 10 个请求，实测单次几百毫秒 |
| 11 | 2022-06-28 端点兼容性 | ✅ 用到的端点全部可用（2026-12-01） |

### 5.2 已知的「重试可能重复写」

`notion-client` 按任务要求对 5xx / 网络异常做有限重试，**包括 POST 写请求**。Notion 官方提示 503 时写操作可能已经提交，重试有重复创建的风险。当前影响面：

- 重复 `createTask` → 多一个任务（GPT 侧重发时按 `Task ID` 去重可缓解）；
- 重复 `appendMessage` → 评论/正文块重复，`listMessages` 的去重键（content+at）能把它们并成一条；
- 重复 `updateTask` → 幂等（同样的属性写两次结果相同）。

真要严谨，后续把「仅幂等方法重试」作为可配置项。

## 6. 真实环境验收清单（接上凭据后照做）

按顺序做，每步都有「期望结果」，不满足就停在那一步查（排障见 `TROUBLESHOOTING-ROLLBACK.md`）。

| # | 动作 | 期望结果 |
|---|---|---|
| 1 | `node bin/bridge-cli.mjs set-token` | 打印「已写入 …notion-token.txt」 |
| 2 | Notion 建页面 `Agent Bridge` → `⋯` → `Connections` 加 integration | 页面上能看到 integration |
| 3 | `node bin/notion-setup.mjs --parent <页面id或URL>` | 打印 `database_id:`，并写 `data/notion-database.txt` |
| 4 | `node bin/bridge-cli.mjs doctor` | 全部 ✅；若 schema 报错，按提示删库重建 |
| 4b | `node bin/bridge-cli.mjs health --database <database_id>` | `Notion: ✅ 已连接 …` |
| 5 | 重启 DSH，新会话问 `bridge_status` | `后端：notion（可用）`；`database=xxxx…xxxx`（截断显示） |
| 6 | 让 ChatGPT 按 `GPT-USAGE.md` 建任务（Status=Ready、Assigned To=DSH、正文 4 节） | 60 秒内被领取：状态变 `Accepted`，页面出现 ACK 评论 |
| 7 | 观察是否自动开会话（`dispatch.enabled=true`） | 出现标题 `Agent Bridge · AB-…` 的新会话；任务变 `In Progress` |
| 8 | 会话里 `bridge_submit_review` | `Review Requested`；`Result Summary` / `Artifact Links` 有值；有 `REVIEW_REQUEST` 评论 |
| 9 | GPT 写 `REVIEW_FEEDBACK` + 改 `Changes Requested` | 60 秒内原会话收到返工提示；任务回 `In Progress` |
| 10 | GPT 改 `Approved` → DSH `bridge_complete` | `Done` + `FINAL_REPORT`；历史消息一条不少 |

6–10 就是 SPEC §9 的「真实跨 Agent 测试」。跑完把 `data/journal.jsonl` 留档作为审计证据。

## 7. 测试命令速查

```powershell
cd <agent-bridge-dir>
node --test --test-isolation=none "test\*.test.mjs"   # 全量 177（DSH 沙箱必需 --test-isolation=none）
node --test --test-isolation=none "test\e2e-notion.test.mjs"
node --test --test-isolation=none "test\e2e-local.test.mjs"
```

> 注意 1：`node --test test`（直接给目录）在 Node 24 会把它当模块路径报 `MODULE_NOT_FOUND`，要用显式文件或 glob。
> 注意 2：DSH 的 Windows 沙箱不允许子进程使用管道 stdio；`node --test` 默认会把每个测试文件作为带管道的子进程跑，所以会 EPERM。
> `--test-isolation=none` 让测试在同一个进程内跑；CLI 测试本身也改成了「stdout/stderr 重定向到临时文件」，保留真子进程语义。

## 8. 已知限制（属于设计，不是 bug）

- 本地后端与 Notion 后端**不合并**：切换后端期间的任务各自独立。
- 本地 JSON 后端多进程写是 last-write-wins（只用于离线演练）。
- 自动派发失败现在**有上限地重试**（`dispatch.maxRecoveryAttempts`，默认 3）；结果不确定（可能已建会话）**永不自动重派**。
- Notion **没有 CAS**：两个 DSH/Gemini 进程同时抢同一任务仍有竞态窗口；单进程内用互斥 + 写前标记兜底，跨进程只能靠「先写远程状态、冲突即放弃」。
- 审核作者校验只能证明「Notion 账号」；真实 GPT 用用户账号写入时无法证明「文字由模型生成」（见 `docs/SECURITY-REVIEW-TRUST.md` §6）。
- `revision = last_edited_time + 评论数`：Notion 评论不更新 `last_edited_time`，这是刻意的折中。
- 只有 Host 半部，没有 Client UI：状态通过 `bridge_status` 工具与 prompt 一行体现。

---

## 9. 真实 Notion 首轮联调记录（2026-12-01）

### 9.1 做了什么

| 步骤 | 命令 | 结果 |
|---|---|---|
| 存 token | `node bin/bridge-cli.mjs set-token`（stdin 管道） | ✅ 写入 `data/notion-token.txt` |
| 建库 | `node bin/notion-setup.mjs --parent 4289d790-…` | ✅ 建出 `Agent Tasks`，`database_id=4289d790-a4d8-81fb-9aa3-eb0d60159cf8` |
| 自检 | `node bin/bridge-cli.mjs doctor` | ✅ token 有效（bot=`Agent Bridge - DSH`）、库可访问、14 个属性类型全对、评论通道可读 |
| 后端自测 | `node bin/notion-selftest.mjs` | ✅ 21 项全过：create/get/update/分节重建/status/select/checkbox/rich_text/评论读写/revision |

真实环境里额外证实的两条：

- **评论不更新页面 `last_edited_time`**（`2026-11-30T16:13:00.000Z|1 → …|2`，时间戳没变、评论数 +1）——`revision` 用「时间戳 + 评论数」不是过度设计。
- **开放 select 会写新选项**：`Project=Agent Bridge` 直接写入并读回成功。

### 9.2 抓到的真实 bug（模拟器掩盖了它）

**现象**：`updateTask({sections})` 报 `HTTP 400 [validation_error] Block does not support children.`

**根因**（实测定位）：`heading_2` 只有在**创建时带 `children`** 才允许后来 `PATCH /blocks/{id}/children`；创建时没带 children 的 heading（`has_children=false`）之后追加一律 400。而 `PATCH children` 只能在末尾追加，无法在中间插入——所以「逐节原地重写」在真实 API 上根本不成立。

**修复**：
1. `notion-transport.mjs` 的分节更新改为 **`rebuildPageSections()` 整页正文重建**：删掉页面所有顶层块 → 按 8 节固定顺序把 heading + 子块分批重建（单批 ≤80 个块对象）。代价是一次分节更新约 8 删 + 1~8 次追加（3 req/s 下几秒），任务生命周期里只发生几次。
2. `test/fake-notion.mjs` **复刻这条规则**：heading 无 children 时 PATCH children 一律 400。这样以后任何「往空 heading 追加」的写法会在离线测试里直接失败，而不是等真实联调。
3. 测试同步调整：`updateTask({sections})` 的断言从「未改动分节的块 id 不变」改为「内容与 8 节结构不变」（重建语义下块 id 必然换新）。

修复后重跑：`node --test "test\*.test.mjs"` → **138/138 通过**；`notion-selftest.mjs` → **21/21 通过**。

### 9.3 清理

自检/诊断在库里造了 5 个测试页（`AB-SELFTEST-*` / `DIAG *`），已全部标成 `Cancelled` 并写说明；Notion 里可手动删除。插件本身不提供删除操作（审计需要）。

### 9.4 还没验的

- ChatGPT 侧通过 Notion Connector 真正派一个任务 → 这条要等它建第一个 `Ready` 任务。
- 插件进程切到 Notion 后端后的自动领取/自动派发（需要重启 DSH 加载新模块，然后看 `bridge_status` / `journal.jsonl`）。
- 限流（429/529）与超长评论：没触发过。

---

## 10. 缺陷修复与 Gemini 接入（2026-12-01，AB-GPT-20261201-04）

### 10.1 缺陷 1：领取后永久悬挂

**根因**：`accept()` / `syncPass` 在领取时先扣每小时配额，再用 `dispatcher.dispatchTask()`；
若配额已满或派发失败，任务停在 `Accepted` 且没有 `sessionId`，而 `syncPass` 只处理 `Ready` / `Changes Requested`，
永远不会再尝试派发。派发过程中崩溃则更糟：旧代码没有写前标记，重启后无法区分「没派过」与「可能已建会话」。

**修复**：

- 任务记录新增 `dispatchAttempts / dispatchAttemptedAt / dispatchInFlight / dispatchUncertain / dispatchLastError`；
- 调用 dispatcher 前先 `beginDispatch()` 落盘（写前标记）；成功 `finishDispatch()`；失败按「确定/不确定」分流；
- 崩溃后 `store.load()` 把 `dispatchInFlight=true` 判为 `dispatchUncertain=true` → **永不自动重派**；
- `syncPass` 新增 `recoverAcceptedDispatches()`：只对 `Accepted + 无 sessionId + 已领取 + 未不确定` 的任务补派，
  受每小时限流与 `maxRecoveryAttempts` 限制，跨小时自动恢复；
- dispatcher 在「会话已建、首条消息失败 / 续投失败」时返回 `sessionId + uncertain:true`，调用方记录会话而不是再开一个；
- `syncPass` 单进程互斥：并发调用第二个返回 `BUSY`；一轮内刚派过的任务不在恢复阶段重复尝试；
- 应急回滚开关 `dispatch.recoverAccepted=false`（回到旧行为）。

**测试**：`test/dispatch-recovery.test.mjs` 9 例（限流跨小时、失败重试、不确定、崩溃重启、上限、遗留恢复、并发、回滚、In Progress 不重派）。

### 10.2 缺陷 2：审核只看 type / `from: GPT` 可伪造

**根因**：`applyFeedback` 与 `syncPass` 用 `messages.filter(type in [REVIEW_FEEDBACK, DECISION])`，
不校验作者、通道、接收方；任何能写页面的人都能触发返工。

**修复**：新增 `lib/review-trust.mjs`，只接受「评论通道 + 平台作者 id 在允许列表 + 发给 DSH + 任务 Assigned To=DSH」；
`notion-transport` 消息带 `author`（`created_by`）与 `channel`；`store.seenReviewIds` 防重放；
未配置允许列表 = fail closed；`reviewTrust.enforce=false` 仅作应急回滚（doctor/工具会大声提示）。

**真实证据（只读）**：

- DSH bot id：`4289d790-a4d8-81aa-b90f-002797e268b5`；
- 真实「`DECISION from: GPT`」评论的 `created_by`：`428d872b-594c-81fb-a3fd-000250904433`（用户账号，person）；
- 因此 `cordis.patch.yml` 的 `reviewTrust.allowedAuthorIds` 放用户账号 id。

**真实数据又抓到一个解析 bug**：GPT 通过 Notion Connector 写的评论**不带 `at:` 字段**（`AB-GPT-20261201-03/01` 都如此）。
`decodeMessage` 会给 epoch 时间，导致这条审核在 `listMessages` 里被排到 1970 年、落到「最后一条 REVIEW_REQUEST 之前」，
于是「有审核却拉不到」。修复：评论消息在 `at` 缺失时用 `comment.created_time` 兜底（与正文块通道一致），
并加回归用例（`review-trust.test.mjs` 的「没有 at 字段」集成用例）。**这是真实环境才暴露的问题，内存模拟器原本掩盖了它。**

用真实 Notion 只读复验（2026-12-01）：

```text
task=AB-GPT-20261201-03 status=Approved messages=6
authors=4289d790…（DSH）, 428d872b…（用户/GPT 审核）
[allowed]        ok=true  「已通过作者校验（428d872b…）」→ 读到 DECISION 正文
[empty allowlist] ok=false REVIEW_UNTRUSTED「未配置 reviewTrust.allowedAuthorIds，按 fail closed 拒绝（作者 id=428d872b…）」
```

**测试**：`test/review-trust.test.mjs` 15 例（伪造 from、正文回退、自审、缺作者、空允许列表、重放、模拟身份、应急开关、Notion 形状集成、`at` 缺失兜底、syncPass fail closed）。

### 10.3 Gemini 接入 / 隔离

- 新增 `gemini/mcp-server.mjs`：6 个受限工具、stdio JSON-RPC；只读写 `Assigned To=Gemini`；无 Approved / Changes Requested / Done 入口。
- 新增 `lib/agent-roles.mjs`：DSH / Gemini 的任务归属、可写状态、消息类型；DSH 所有写操作加 `assertOwned`。
- schema/配置/凭据/文档：`gemini/schema.json`、`config.example.json`、`mcp-config.example.json`、`bin/set-token.mjs`、`docs/GEMINI-INTEGRATION.md`。
- **真实 Antigravity 未接**：没有改全局 `mcp_config.json`、没有替用户创建 integration/接受授权；本地做了真实进程 MCP 握手（stdio 重定向到文件）。

### 10.4 本轮验证命令与结果

```powershell
cd <agent-bridge-dir>
node --test --test-isolation=none "test\*.test.mjs"
# → tests 177 / pass 177 / fail 0（2026-12-01）

node bin/bridge-cli.mjs doctor
# → 真实 Notion：token 有效、数据库可访问、schema 14 属性通过、评论通道可读；
#   reviewTrust 若已配置为真实用户 id 则显示 ✅

node bin/bridge-cli.mjs inspect-task AB-GPT-20261201-04   # 只读：任务状态 + 消息作者/通道
node bin/bridge-cli.mjs review-authors AB-GPT-20261201-03 # 只读：真实评论作者 id

# Gemini adapter 在没 token 时必须 fail closed（不启动、不泄露、不挂起）
'{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}' | node gemini/mcp-server.mjs
# → stderr: 启动失败：Gemini 的 Notion token 未配置…；exit=1
```

### 10.5 仍未验证（不能写成通过）

- 真实三方：GPT 建 Gemini 任务 → Gemini 独立领取/汇报 → GPT 真实审核 → 重复执行被拒 → DSH 任务不被 Gemini 领取。
  计划与 Test ID 见 `docs/GEMINI-TEST-PLAN.md`；依赖 GPT 创建任务 + 用户授权 Gemini。
- 重启 DSH 加载新代码（会打断当前会话；本次未做）。
- Antigravity 真机 MCP 连接。
- 在线 Notion 429/529 与超长评论仍未触发。

