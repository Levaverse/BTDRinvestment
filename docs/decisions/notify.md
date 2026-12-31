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

## 第 2 轮审查代决（PR #62，`0bba8fb`）

`VERDICT: human` 对应 F1–F3 的人工复现。对照 plan §1.3、§4.7、§6 的 W-04、W-18、W-19、W-29 及问卷 R5，三项都能在 notify 的范围内返修。预判维护者会同意按计划修正并用 Mock 验证，直接进入返修。

| 审查项 | 决定与依据 | 备选与撤回 |
|---|---|---|
| F1 失败心跳让发布门禁变绿 | 只在本轮健康且成功心跳送达时返回 `ok`。`fail` 即使被 Healthchecks 接收也返回 `failed`，记录本轮不健康的原因；心跳未送达仍写原有的状态级通知。`heartbeatSince` 已用 `ok` 判绿，并会被之后的 `failed` 清除，生产端可直接使用现有门禁。 | 备选是在门禁加一层 `details.beat` 检查，涉及共享发布逻辑。选用 notify 的返回值修正，并用板块内的回归测试核对现有门禁。此改动及测试可单独回退。 |
| F2 付款单结清后仍催付 | 投递前及纳入汇总前按 `params.item` 经 W-29 `openPayouts` 复核同一范围的付款单，复用生成提醒时的待处理判断，排除已付、已结清、已作废及由补付单承接的少付原单。已排队的汇总在发送或重试前也复核其付款提醒。失效提醒用现有的终止状态 `refused`，原因记录为付款单已不待处理，保留原通知和 `delivery_attempts`；从实际邮件和 `MailMessage.events` 去掉失效项，汇总无剩余项时结束投递。 | 备选是给地基新增取消状态。现有状态和原因足以停止投递并保留历史。校验与状态写入可单独回退，无需迁移；偶发的契约读取错误按任务失败处理，留待下一轮复核。 |
| F3 月报并入汇总时丢失对账内容 | 汇总保留同一范围内已合并原件的事件键，发送时由原月报参数复用单封月报的正文渲染。这样可以带上账本股数、App 核对提示、条件、持仓与异常，也适用于此前已入队的汇总。原件仍按日限额规则记 `merged`，事件键留在 `MailMessage.events`。 | 备选是把月报正文复制进摘要字段或让月报绕过限额。前者受 W-04 的字符串长度约束，后者改变计划列出的例外。原件和汇总继续使用现有数据格式，渲染改动可单独回退。 |

返修验证用本板块的 PGlite 和 Mock 适配器。F1 检查失败轮次的 `fail` 已被 Mock 接收，`heartbeatSince` 仍为假，随后健康轮才为真。F2 让首发失败后将合成付款单设为已付，核对投递历史保留，且单发、汇总与待重试的汇总都没有旧催付。F3 在 20 封达到上限后生成 fills 月报并走实际汇总投递，直接检查 Mock 邮件正文及事件归属。现有调试读回只记录邮件收件人、标题和事件键，F3 的测试从 Mock 发信调用读取正文。

**已实施**：F1 改 `heartbeat.ts`；F2 加 `reminders.ts#pendingOwnerItems`、`staleOwnerReminder`，在 `deliver.ts`（单发、重试和已排队的汇总）和 `digest.ts`（并入汇总前）复核，失效提醒记 `refused`，原因 `owner-item-no-longer-pending`，汇总没有剩余项时记 `refused`，原因 `digest-empty`；F3 在 `compose.ts` 按汇总成员渲染正文，月报整段写进汇总。回归测试在 `review2.test.ts`，共 4 条，覆盖 F1 门禁、F2 单发和汇总、F3 正文。

F4–F8 仍是本轮审查建议。原浏览器报告绑定 `0bba8fb`，10 个 notify 锁定用例在桌面和手机均通过；返修后的提交需要由 CI 重新验证。

## 需要地基变更

无。

## 进度

- 已完成：五个任务（`src/features/notify/*.ts`）；`scenarios.test.ts` 在 PGlite 上经调试入口按锁定断言跑通 10 个锁定场景；`rules.test.ts` 测口径（提醒时点、每日上限、汇总时刻、美东日界）；`delivered/notify.json` 已改为 `true`。
- 已通过：`vitest run src/features/notify`，以及 `e2e/support/notify-restart.test.ts`、`scenarios-e1b3.test.ts`、`check-delivered.test.ts`、`delivered-gate.test.ts`、`src/lib/runner`、`src/lib/notify` 各组；`pnpm typecheck`、notify 目录的 eslint、`pnpm acceptance` 也已通过。
- 第 1 轮审查 F1–F3 已修，`vitest run src/features/notify`、typecheck、eslint 已通过。
- `5dc8a5b` 的一次全量 verify 里，`scripts/runner/runner-scripts.test.ts`（受保护路径，本板块没改 `scripts/`）有一条 sudo 规则用例失败；同一提交的复跑全绿，单独跑这个文件两次也都通过。判为全量并行下的偶发失败，不改代码。
- 第 2 轮审查 F1–F3 已修，`vitest run src/features/notify`、`e2e/support/notify-restart.test.ts`、`src/runner`、typecheck、eslint 均已通过。
- 下一步：由工作流跑全量 `pnpm verify`；桌面、手机两个视口的浏览器锁定验收由 CI 跑。
