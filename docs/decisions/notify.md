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

## 第 3 轮审查决策（PR #62，`d7c7e16`）

结论 `must_human`。F3 的修复依赖下节的 B 类锁定夹具修订。已核对该提交的 CI 归档，10 个 notify 锁定用例在桌面和手机各通过一次。本地用 Mock 单跑 `scenarios.test.ts` 的 `notify:merge-day` 也通过。这个场景验证收件人、单发与状态，缺少金额、链和交易编号的邮件仍会记为 `sent`。

| 审查项 | 依据及恢复后修法 | 备选与撤回 |
|---|---|---|
| F1 多付单没有超期提醒 | 计划 §2.9 要发起人追回多付款并人工结清，§4.7 要求超过 48 小时提醒一次。W-29 的 `openPayouts` 已返回 `overpaid`，也排除了 `settled`。纳入既有等待提醒和超期状态，文字提示追回多付款并结清；用 Mock 核对提醒、超期记录、结清后停止待发提醒。 | 只依赖多付结果邮件会漏掉 48 小时提醒。可单独回退多付单分支和对应回归测试。 |
| F2 拒绝或稍后后仍会收到旧提醒 | 计划 §2.5、§4.7 和问卷 Q5 确定提醒节奏。复用 W-11 的 `reminderCandidates`，在单发、重试、并入汇总和汇总投递前检查建议仍有效且未暂缓，停止投递失效的提醒并保留投递历史。用 Mock 覆盖拒绝、稍后和过期。 | 只在新建提醒时过滤会漏掉已入队的提醒。可单独回退投递前复核和对应测试。 |
| F3 到账邮件缺少必填内容 | 计划 §2.9（CR-005）要求正文写金额、链和交易编号。夹具补齐字段后，在 notify 投递前校验三项；不全时记录拒发原因，完整时用 Mock 验证正文只含允许的明细。 | 在 Mock 下跳过校验或填默认交易数据会掩盖输入缺失。另开 PR 修正合成输入，保留锁定断言；需撤回时可分别回退夹具改动和模块校验。 |
| F4 结果不明后转汇总绕过重试次数 | 计划 §4.7 限制同一事件最多两次。已尝试且结果不明的通知遇到限额时保留原状态原因和投递历史，汇总排除这类重试，新美东日有额度时按原通知再试一次并标记可能重复。用 Mock 覆盖达到限额、汇总及跨日补发。 | 把该事件移到汇总会给它一组新的投递次数。可单独回退重试队列规则和对应测试。 |

本轮只记录决策与依赖；F1–F4 待恢复后返修，F5–F9 为审查建议。

## 需要地基变更

**第 3 轮 F3，B 类锁定测试勘误。** `e2e/fixtures/scenarios/notify-merge-day.json` 的 `follower-1` 只有 `summary`，该场景也没有可追溯的到账记录。`e2e/acceptance/notify.spec.ts` 要求当天有且只有一封寄给跟投人的到账邮件，且记录为 `sent`。启用计划要求的必填校验会拒发这条夹具通知。夹具位于 `.github/protected-paths.txt` 列出的 `e2e/fixtures/`，超出本任务授权。按 `docs/workflow-manual.md` §3.1c 由单独的维护者 PR 走 B 类审查和合并入口。

建议在 `follower-1.params` 保留现有 `summary` 并仅增加三项合成值：`"amount": "42.00"`、`"chainId": 8453`、`"txHash": "0x1111111111111111111111111111111111111111111111111111111111111111"`。现有收件人、事件键、场景流程和断言均可沿用。

预判维护者会同意补齐测试数据，字段和值可按计划和测试约定确定。需要维护者安排单独的地基修订任务；若这批无法安排，建议将 PR #62 暂缓到修订合入后再恢复。模块任务可在修订后补齐 F1–F4，并以新提交重跑 Mock 验证、两端锁定验收与审查。

## 进度

- 已完成：五个任务（`src/features/notify/*.ts`）；`scenarios.test.ts` 在 PGlite 上经调试入口按锁定断言跑通 10 个锁定场景；`rules.test.ts` 测口径（提醒时点、每日上限、汇总时刻、美东日界）；`delivered/notify.json` 已改为 `true`。
- 已通过：`vitest run src/features/notify`，以及 `e2e/support/notify-restart.test.ts`、`scenarios-e1b3.test.ts`、`check-delivered.test.ts`、`delivered-gate.test.ts`、`src/lib/runner`、`src/lib/notify` 各组；`pnpm typecheck`、notify 目录的 eslint、`pnpm acceptance` 也已通过。
- 第 1 轮审查 F1–F3 已修，`vitest run src/features/notify`、typecheck、eslint 已通过。
- `5dc8a5b` 的一次全量 verify 里，`scripts/runner/runner-scripts.test.ts`（受保护路径，本板块没改 `scripts/`）有一条 sudo 规则用例失败；同一提交的复跑全绿，单独跑这个文件两次也都通过。判为全量并行下的偶发失败，不改代码。
- 第 2 轮审查 F1–F3 已修，`vitest run src/features/notify`、`e2e/support/notify-restart.test.ts`、`src/runner`、typecheck、eslint 均已通过。
- 第 3 轮使用 `d7c7e16` 的双视口 CI 报告和本地 Mock 场景核对 F3。下一步等 B 类夹具修订合入，再恢复 notify 返修与验证。

## 搁置说明（第 3 轮审查后，等维护者决定）

- **卡在哪里**：第 3 轮审查还有四项必修（F1–F4）。F1、F2、F4 在本板块内就能修。F3 要先补锁定测试数据，本任务无权改。
- **已经试过**：两轮返修（`5dc8a5b`、`d7c7e16`）修完了前两轮的必修项，第 3 轮提出的是新的四项。按 `AGENTS.md` 第 5 节最多修 2 轮，第 3 次熔断，所以再修一轮也要维护者同意。
- **不是基础设施问题**：`d7c7e16` 的 `verify`、`guard`、`e2e` 都通过，只有 `independent-review` 为失败；`classify-failure.mjs --show 62` 对 `d7c7e16` 和 `4d7c598` 都输出 `none`。没有 `local/judge/notify/stop.md`。
- **夹具修订的归类要先核对**：只改这一个夹具文件，形状上符合"锁定测试勘误"。但严格清单 S3 要求窄勘误属于三种情形之一（定位歧义、空白标点、金额舍入），补必填数据不在其中，审查可能因此退回。开 PR 后先看 `release-preview` 的类别；审查认为超出窄勘误的，改按带批准记录的地基修订走，依据写计划 §2.9（CR-005），断言不变。
- **与 PR #63 的关系**：#63（`fix/foundation-4`）没有改 `notify-merge-day.json`，合入它解不开这里的卡点。建议另开 PR，不往 #63 里加，免得它重新审查。

| 选项 | 结果 |
|---|---|
| ★ 补测试数据，再修一轮 | 四项一起修完再合并。要多等一个小 PR 和一轮审查。 |
| 推迟到下一批 | PR #62 保持草稿。依赖 notify 的 `follow`、`trading` 继续等。 |
| 先合并，四项记欠账 | `prices`（#54）有过先例，下游可以先开工。四项的门都是 `F2-testnet`，测试网开跑前仍要修完；在那之前，多付单没有 48 小时提醒，已拒绝的卖出建议可能还会收到提醒。 |

## 人工单

- 类别：B（锁定测试数据修订，另含审查熔断后再修一轮；不涉及资金、生产、新账号或推翻问卷答案）
- 待决定事项：要不要另开一个小 PR，给"到账邮件"的锁定测试数据补上金额、链和交易编号，合入后让 notify 再修一轮，只修第 3 轮审查的 F1–F4
- 推荐：★ 同意补测试数据，合入后再修一轮，只限 F1–F4；若下一轮审查又有新的必修项，就停下，推迟到下一批（其他选项：现在就推迟到下一批；先合并 PR #62，把四项记欠账，测试网开跑前修完）
- 证据：`local/review/notify/r3/result.md`（被审提交 `d7c7e16`，结论 human）；`e2e/fixtures/scenarios/notify-merge-day.json` 的 `follower-1` 只有 `summary`；计划 §2.9（CR-005）；10 个 notify 锁定用例在桌面和手机都通过；`classify-failure.mjs --show 62` 输出 `none`
- 最迟决定时间：2027-01-05 01:30 UTC
- 暂缓时继续项：不依赖 notify 的板块照常进行；`follow`、`trading` 依赖 notify，等待，不跳过；PR #62 保持草稿，不合并；F5–F9 作为建议项跟踪
- 恢复条件：测试数据修订合进 `integration`，且你在 PR #62 上用 `node .ai/bin/approvals.mjs decide` 留下同意的决定；然后在同一批里用 `ledger.sh redo notify` 续做 F1–F4，每项配 Mock 回归测试，再重跑 verify、CI 和独立审查
- 撤销办法：测试数据修订合入前直接关掉那个 PR；合入后另开 PR 用 `git revert` 撤回，并同时撤回 F3 的必填校验；notify 的返修只在 `module/notify` 上追加提交，合进 `integration` 前不生效，不要的用 `git revert`
