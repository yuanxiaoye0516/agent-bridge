# 可信审核作者校验（缺陷 2）

> 结论先说：**`from: GPT` 不是身份证明**。审核结论只认「Notion 评论通道 + 平台作者 id 在允许列表 + 发给 DSH + 任务 Assigned To=DSH」；任何一条不满足都 fail closed，不返工、不推进状态。

## 1. 原来的问题

`lib/actions.mjs` 的 `applyFeedback` / `syncPass` 只看消息类型：

```js
messages.filter((item) => ['REVIEW_FEEDBACK', 'DECISION'].includes(item.type))
```

任何能写这个 Notion 页面评论/正文的人（或 agent），只要在正文里写 `from: GPT`，就能触发 DSH 返工，
甚至把「验收通过」写进状态。Notion 的页面写权限不是行级授权，所以这不是理论风险。

## 2. 信任模型

| 规则 | 实现位置 | 失败结果 |
|---|---|---|
| 必须是 `REVIEW_FEEDBACK` / `DECISION` | `lib/review-trust.mjs` | 不算审核消息 |
| 必须发给 DSH（`to=DSH`） | 同上 | `wrong-recipient` |
| 必须来自**评论通道** | 同上 | `body-channel` |
| 必须有平台作者 id（Notion `created_by.id`） | `lib/notion-transport.mjs` | `missing-author` |
| 作者 id 必须在 `reviewTrust.allowedAuthorIds` 内 | 配置 | `author-not-allowlisted` |
| 不能是 DSH 自己的 bot id | `selfAuthorId()` | `self-authored` |
| 未配置允许列表 → 全拒 | `buildReviewPolicy` | `no-allowlist-configured` |
| 已处理过的消息 id/fingerprint → 拒 | `store.seenReviewIds` | `replay` |
| 目标任务必须 `Assigned To=DSH` | `evaluateReviewMessages` | `blocked` |

**重放防护**：通过 `reviewMessageKey()`（优先平台消息 id，其次作者+类型+时间+正文哈希）把已接受的审核消息记进
`state.json` 的 `seenReviewIds`（最多 200 条）。同一意见第二次拉取会返回 `REVIEW_REPLAY`，不会再次返工。

## 3. 真实环境实测（2026-12-01）

用真实 Notion API 读 `Agent Tasks` 页面的评论作者：

```text
bot: id=4289d790-a4d8-81aa-b90f-002797e268b5 name=Agent Bridge - DSH
AB-GPT-20261201-03 的「DECISION from: GPT」评论：
  created_by = 428d872b-594c-81fb-a3fd-000250904433（yuan zimeng，type=person）
AB-GPT-20261201-01 / AB-SMOKE-20261201-01 的「DECISION from: GPT」同样是这个 person id。
```

**含义（必须写进验收报告）**：

- ChatGPT 的 Notion Connector 是**用用户本人账号**写入的，所以「GPT 审核」的平台身份 = 用户账号。
- 因此允许列表里放的是 `428d872b-…`（用户账号 id）。它能证明「这条审核来自被授权的账号」，
  **不能证明**「文字是 GPT 模型生成的，而不是用户手打」——这是 Notion 侧的能力上限。
- 我们的 DSH bot id 是 `4289d790-a4d8-81aa-b90f-002797e268b5`，永远不放进允许列表（防自审）。
- 将来若 GPT 用独立 Notion bot 写入，把那个 bot 的 id 加进允许列表即可（`bridge-cli review-authors <任务>` 查看）。

## 4. 配置

`cordis.patch.yml`：

```yaml
reviewTrust:
  allowedAuthorIds:
    - '428d872b-594c-81fb-a3fd-000250904433'   # 用户本人 Notion 账号
  requireCommentChannel: true                    # 正文兜底不能用于审核
  allowLocalSimulated: false                     # 真实环境必须 false
  # enforce: true                                # 应急回滚开关，默认 true；false = 放弃作者校验（危险）
```

`allAuthorIds` 留空 = 所有审核 fail closed。这是**有意的**：不知道谁有权审核时，宁可不返工。

## 5. 工具行为

- `bridge_apply_feedback`
  - 合法：返回 「已通过作者校验」+ 作者 id，并在 `Changes Requested` 时写 ACK、回到 `In Progress`。
  - 不合法：返回 `ok:false`，`code=REVIEW_UNTRUSTED` 或 `REVIEW_REPLAY`，列出每条被拒消息的
    作者 id、正文声明的 `from`、拒绝原因。**不改状态、不返工**。
- `bridge_sync` 的 `Changes Requested` 分支：没有可信意见就不自动续会；有可信意见但续会失败时，
  意见保留（不标记已处理），可以再用 `bridge_apply_feedback` 拉。
- `bridge-cli review-authors <任务>`：只读列出真实作者 id，用于配置允许列表。

## 6. 适用边界（诚实清单）

1. **能证明账号，不能证明模型**：见 §3。
2. **Notion 没有 CAS**：评论本身可重放；我们用消息 id 去重，但无法阻止平台层重复评论产生新 id。
3. **正文兜底通道永久不参与审核**，即使作者 id 合法。
4. **平台身份依赖 Notion 返回 `created_by`**；若某些 API 版本不返回，按 fail closed 拒绝（不会回退成只看 from）。
5. **本地后端是模拟身份**，只在 `allowLocalSimulated=true` 的离线测试里可信；真实 Notion 后端不会进入该分支。

## 7. 回滚

- 应急（不建议长期）：`reviewTrust.enforce: false` → 恢复到「只按消息类型」的旧行为，工具输出会大声提示
  `⚠ reviewTrust.enforce=false`，`doctor` 也会给 warn。
- 正常修复配置：把正确的作者 id 加进 `allowedAuthorIds`，不要关校验。
- 完整回滚见 `docs/ROLLBACK-GEMINI-2026-12-01.md`。
