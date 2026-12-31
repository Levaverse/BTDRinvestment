# notify 决策记录

板块：`notify`（plan 4.7，通知、月报、心跳）。任务：`notify.reminders`、`notify.monthly`、`notify.digest`、`notify.deliver`、`notify.heartbeat`（按这个顺序跑，心跳最后）。

## AI 代决（都可撤回，只影响通知口径，不涉及资金、生产或"必须你"清单）

1. **不加表、不加迁移**：全部状态放在地基已有的 `notifications`、`delivery_attempts` 里（任务卡的可写路径不含 `db/`）。跨事件的连续明确失败次数每次从 `delivery_attempts` 现算：最近一次 `sent` 之后的 `failed` 条数，`unknown` 不算，所以重启后计数不丢。
2. **投递记录**：每次投递前先单独提交一条 `outcome = started` 的 `delivery_attempts`（`at` 写 `ctx.now`），发出后再把这一行改成 `sent`、`failed` 或 `unknown`。下一轮开始时，残留的 `started`（发出后、记录前中断）改记 `unknown`（`detail = interrupted-before-record`）。
3. **重试与状态**：一轮里每条通知最多投递一次，重试都放到之后的轮次。第 1 次明确失败记 `failed`。第 1 次结果不明仍记 `pending`（`status_reason = delivery-unknown`），下一轮再发一次，标题前加"[可能重复]"。第 2 次仍没送达记 `given_up`。
4. **每日上限**：按美东自然日计数，计 `sent`、`unknown` 和残留的 `started`，明确失败的不算。其余类到 20 封为止。例外类在当天总数 40 封以内照发：`trade-fill`、`auto-pause`、`redemption`、`payable-ready`、`payout-result`（"付款"取后两种）和 `follow-deposit-confirmed`。`daily-digest` 不受上限。超出上限的即时通知保持 `pending`，记 `status_reason = daily-cap`，由当天 21:30 的汇总并进去。
5. **汇总**：`notify.digest` 在美东 21:30 至 24:00 到点。它把收件人是发起人、还在 `pending` 的通知合进一封，包括 `digest` 级通知和带 `daily-cap` 原因的即时通知，事件键是 `daily-digest:<美东日期>:<序号>`。合进去的通知记 `merged`，`status_reason` 写汇总的事件键。一封最多 50 件，多出来的进下一封。邮件 `events` 列出合进去的全部事件键。
6. **状态级通知不发邮件**：`level = status` 的通知（`heartbeat-failed`、`overdue-issue`）只在状态页显示，`notify.deliver` 不投递它们。
7. **心跳**：本轮除心跳自己以外的应跑任务要都成功（W-19 `cycleHealthy`），连续明确失败还要不到 3 次，满足时发 `ok`。否则发 `fail`（HC-03），由 Healthchecks 告警。只要 ping 没送到（正文不是正好 `OK`），任务就记 `failed`，并写一条状态级 `heartbeat-failed`，事件键 `heartbeat-failed:<美东日期>`，一天只写一条。
8. **卖出建议提醒节奏**：提醒时点从建议生成时刻算起，第 1 到第 7 天每天一个，之后每 7 天一个。错过的时点只补最近的那一个，事件键 `reminder:sell:<编号>:<天数>`。点了"稍后"的建议，在 `remind_after` 之前不提醒，从那一刻起按周提醒，事件键 `reminder:sell:<编号>:later<毫秒>-<天数>`。"拒绝"的建议 `reminderCandidates` 不返回，所以不再提醒。
9. **等你处理**：付款单状态是 `pending` 或 `mismatch`，从生成时刻算；跟投登记状态是 `pending_review`，从登记时刻算，因为契约里没有"进入待核实"的时刻。满 48 小时后各写一条即时 `reminder`（`reminder:<种类>:<编号>:48h`）和一条状态级 `overdue-issue`（`overdue:<种类>:<编号>`），都只写一次。
10. **月报**：美东每月 1 至 7 日到点，给上个月写一封，事件键 `monthly-report:<YYYY-MM>`，已有就跳过。`conditions` 取当月最后一条决策的逐条结果，每行写成 `<档>/<条件>: <状态> — <依据>`；当月没有决策时，取当月及以前最近的一条。另写当月每种结论的计数、持仓和当月异常的条数。有持仓、且 `POSITION_SOURCE` 不是 `api`（默认 `fills`）时，写 `sharesToVerify`（账本股数）和核对提示。
11. **"3 项抽查指标"**：plan 4.7 只列了这个名目，没说是哪三项。月报先写 `spotChecks: ["待核实: 计划没有定义三项抽查指标"]`，等计划补上定义再填。这一项不影响锁定验收。
12. **验收开关**：按手册与 AGENTS.md 第 4 节，把 `e2e/acceptance/delivered/notify.json` 改为 `true`。任务卡的可写路径没列这个文件，prices 也是这样做的。

## 第 1 轮审查返修（`61eb851`）

审查（codex-cli）提了三项 P2，复现栏都没跑通，经仲裁维持。三项都在本板块内照审查意见修。

| 审查项 | 修法与依据 |
|---|---|
| F1 少付原单仍按原金额催付 | `ownerItems` 跳过 `mismatch` 且 `mismatchReason = short` 的原单。这种原单已核销那笔转账，差额由补付单承接（W-29），所以只给补付单（`pending`）计 48 小时。其余原因的 `mismatch`（地址、链、币种不对等）没核销，原单仍要发起人处理，照旧提醒。 |
| F2 到账邮件带出地址等参数 | `follow-deposit-confirmed` 的正文按白名单只写金额（`amount`）、链（`chainId` 或 `chain`）和交易编号（`txHash`），其余参数一概不进正文（plan 2.9，CR-005）。 |
| F3 汇总正文带出事件键 | `daily-digest` 的正文只写日期、件数和各件摘要。事件键只经 `MailMessage.events` 给调试读回（W-18）。 |

测试：`rules.test.ts` 加了三条，分别是到账邮件带额外地址参数、汇总带事件键、少付原单加补付单。

## 需要地基变更

无。

## 进度

- 已完成：五个任务（`src/features/notify/*.ts`）；`scenarios.test.ts` 在 PGlite 上经调试入口按锁定断言跑通 10 个锁定场景；`rules.test.ts` 测口径（提醒时点、每日上限、汇总时刻、美东日界）；`delivered/notify.json` 已改为 `true`。
- 已通过：`vitest run src/features/notify`，以及 `e2e/support/notify-restart.test.ts`、`scenarios-e1b3.test.ts`、`check-delivered.test.ts`、`delivered-gate.test.ts`、`src/lib/runner`、`src/lib/notify` 各组；`pnpm typecheck`、notify 目录的 eslint、`pnpm acceptance` 也已通过。
- 第 1 轮审查 F1–F3 已修，`vitest run src/features/notify`、typecheck、eslint 已通过。
- `5dc8a5b` 的一次全量 verify 里，`scripts/runner/runner-scripts.test.ts`（受保护路径，本板块没改 `scripts/`）有一条 sudo 规则用例失败；同一提交的复跑全绿，单独跑这个文件两次也都通过。判为全量并行下的偶发失败，不改代码。
- 下一步：由工作流跑全量 `pnpm verify`；桌面、手机两个视口的浏览器锁定验收由 CI 跑。
