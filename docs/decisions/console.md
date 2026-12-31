# console 板块的小决定

每条写：决定、理由、撤回办法。依据的节号见 `docs/plan.md`。

## C0 起点
- 决定：以 E1c 参考实现 `ref/console`（4eb569e）为起点，搬到当前地基（main 8c246c3）上，按现在的锁定用例和接线契约改。
- 撤回：本分支不合并即可。

## C1 网页按钮都经 W-36 `POST /api/commands`
- 决定：页面上的提交都是客户端表单，`fetch` 以 `application/json` 发到 `/api/commands`（W-36，成功 202），成功后 `router.refresh()`，由服务端从数据库读出这条指令的状态显示"已提交，等待核验""已核验"。拒绝时表单里显示原因（只给原因代码对应的一句话，不回显内容和动态码）。一个表单在请求返回之前不发第二条，成功之后改了动态码才再允许提交（防连点、防同码再发；提交后不论成败都清空动态码，见 C12 F5）。E1c 参考实现的原生表单入口 `/api/commands/form` 去掉。
- 理由：锁定用例经 `e2e/support/web-submit.ts#clickAndAwaitCommand` 等的正是 `POST /api/commands` 的 202（docs/wiring.md"点提交之后先等响应"）；W-36 只收 JSON。
- 撤回：改 `src/features/console/ui/forms.tsx` 的 `useCommand`。

## C2 指令内容由服务端补全
- 决定：`sell` 的股数、价格下限、有效期都从那一条建议读出来，网页传的不算；确认时价格取 runner 保存的确认报价（W-02 `latestConfirmQuote`，docs/wiring.md"确认规则建议的报价"），价格下限沿用建议原有的（W-11 `answerProposal` 要两者一致）。`manual-sell` 的确认时价格同样取 `latestConfirmQuote`，价格下限用 `confirmPriceFloor`（× 0.98 向上取到分）。报价不可用（超过 2 分钟等）就拒绝 409，原因照抄 `latestConfirmQuote` 的原因（如 `quote-stale`），页面提示"报价超过 2 分钟，请稍后再试"。有效期 = 提交时刻之后的下一个常规时段结束（plan 4.6 console:bound），按内置日历算。
- 理由：plan 4.6 规定确认绑定股数、价格下限和有效期；W-21 ⑤、W-11 要求价格下限和确认时价格都必须有且为正。E1c 参考实现按价格下限 ÷ 0.98 反推确认价，已被 G2-g3-01 的接线改掉。
- 撤回：改 `src/features/console/submit.ts#prepareCommand` 对应的分支。

## C3 核验的细则
- 决定：
  - 稍后、拒绝、暂停这三种不要动态码（地基 `needsCode`），由 `console.commands` 直接记已核验；带了码的提交拒绝（400 `code-not-allowed`），原生表单里留空的码按没带处理。
  - 核验失败、提交时就过期、锁定中的指令，经 `markCommandExecuted` 记 `skipped`，原因同核验原因。
  - 提交时就过期（早于容许范围 2 到 20 个周期）的码也算一次连错。同一周期的码重复使用记 `code-reused`，不算连错。
  - 锁定按提交时间算：锁定期内提交的码一律拒绝，即使码是对的也不算连错。锁过期后连错次数重新数。
  - 第 5 次连错时登记通知 `totp-locked`（W-04，事件键是 `totp-locked:<解锁时刻毫秒>`）。
- 理由：plan 4.6 规定连错 5 次锁 1 小时，并且无论成败都删码。
- 撤回：改 `src/features/console/verify.ts`。

## C4 每条指令一个事务，同一范围串行
- 决定：每条指令核验时先取 `pg_advisory_xact_lock`（键为 `console-commands:<范围>`），再 `for update` 锁住这条还在待核验的指令。中断点有两个：`console.commands.after-claim` 和 `console.commands.after-verify-writes`。
- 理由：中断时整条回滚，重跑结果一样；两轮同时跑时，同一个周期只有一条能占到（还有 `totp_uses` 的唯一约束兜底）。
- 撤回：去掉咨询锁，只靠唯一约束。

## C5 没配动态码密钥
- 决定：要动态码的指令留在待核验，码不删，任务记 `failed`（原因 `totp-secret-missing`）。
- 理由：plan 4.7 规定任务失败就不发心跳，这样会被发现；同时不误判成"码不对"。
- 撤回：改 `jobs.ts`。

## C6 跟投人页
- 决定：
  - 本金与能否撤销经 `followerFunding`（W-31）：本金是 `credited` 入账合计；按 plan 2.9 和 G-g3-04 的答复，有过任何一条跟投登记、充值或已有本金的人没有"撤销批准"，直接提交也拒绝（409 `follower-has-claims`，判断用 W-31 `revocationCheck`）。指定归属经 `assignmentPath`：有候选时只认候选（409 `not-a-candidate`），候选为空时页面改为填交易编号（G2-g2-01）。
  - 一个页面同时有多张要码的表单。用户一碰某张表单，其余表单的动态码框就收起来，保证页面上看得见的"动态码"框只有一个。
  - 结束跟投先点按钮，再展开带动态码的确认表单。
- 理由：plan 2.9"还没登记跟投的人，发起人可以撤销批准"；G-g3-04 答复以 2.9 为准（跟上 stage-0 时由"以入账为准"改过来）。
- 撤回：改 `src/features/console/read.ts` 的 `readFollowers` 和 `ui/forms.tsx` 的 `ActiveForms`。

## C7 人工结清的理由由发起人自己写
- 决定：结清原因初始为空、必填，名称取 `payouts.settleReason`；原因和动态码都填了才能提交。第 1 次尝试里预填的理由已删掉。
- 理由：plan 2.9"人工结清……写明原因"；锁定用例 `console:payout-mark` 已由地基修订 4（#63）按此修订。
- 撤回：改 `ui/forms.tsx` 的 `SettleForm`。

## C8 页面读数经地基出口
- 决定（跟上 stage-0 时改）：状态页的最近决策用 `latestDecision`（不传日期，取范围里最新一份），异常用 `jobIssues`（失败、中断、开始超过 30 分钟未结束）和 `statusIssues`（只有 `delivery-failed` 显示"送达失败"，超期、拒发另列）；卖出页列表用 `reminderCandidates` 加 `openProposal`（只列待回答的 open、later，已确认的不再列在首屏列表里）。页面的"现在"与提交时刻同一表达式（步骤时钟或数据库 `now()`）。系统状态经 W-03 `readSystemState`（缺行显示"无法判断"）；列出本板块提交过的指令直接读 `commands`（console 是它的提供者）。
- 撤回：改 `src/features/console/read.ts`。

## C9 执行结果的回写
- 决定：`console.commands` 执行指令只经 `answerProposal`（稍后、拒绝、同意卖出）、`createProposal`（主动卖出）、`transition`（暂停、恢复）改对象，执行结果只经 `markCommandExecuted` 回写。回写时发现指令已不是 pending（两轮同时跑），抛 `AlreadyHandled` 让这一条的事务整体撤回、记跳过。同意卖出、主动卖出先经 W-11 `proposalByCommand` 查这条指令担保过建议没有，有就记跳过（指令留给 trading）；主动卖出在保存点里调 `createProposal`，被唯一索引拒绝后再查一次，已建过的记跳过。
- 理由：G-e1c-02、G-e1c-07；锁定用例 console:totp-replay 会让两轮同时跑。
- 撤回：改 `src/features/console/execute.ts`、`jobs.ts`。

## C10 网页写入的运行门禁
- 决定：提交指令经地基 `withSessionWrite`（W-13、W-23）：e2e- 范围已在清理或清理完时返回 409 `run-not-active`，什么都不写。
- 撤回：改 `src/features/console/web.ts#submitAsOwner`。

## C11 本机跑不了锁定用例
- 决定：本机 `pnpm e2e` 的预检要 `EXPECTED_DATABASE_HOST`（核对测试项目），本工作树的 `.env.local` 没有配，预检整轮中止；不绕过预检、不读连接串去补。本板块 19 条锁定用例交给 CI（按 `segmentGrep("console", 1)`、`segmentGrep("console", 2)` 分段跑），执行一侧用 PGlite 单元测试（`src/features/console/execute.test.ts`、`verify.test.ts`）照锁定用例的步骤走一遍。交付开关 `e2e/acceptance/delivered/console.json` 不在本板块可写路径里，保持 `false`，等两个视口实际通过再由交付流程改。
- 撤回：配好 `EXPECTED_DATABASE_HOST` 后在本机按段跑。

## C12 第 1 次尝试（PR #61）审查意见 F1–F7 的修法
第 1 次尝试停在 `80023b1`，因为 F4 要先改锁定用例；该修订已随 #63 合进来，第 2 次尝试（本分支）接着改完。

| 项 | 修法 | 位置 |
|---|---|---|
| F1 付款金额被截成两位 | `amountText`：几位就写几位，至少两位（`619.005000` → `619.005`）；付款单、跟投登记、候选转账、本金、价格下限都用它 | `ui/format.ts` |
| F2 没有价格下限的建议不能确认 | 页面按有效确认报价列出候选下限，提交时带回；服务端按提交时的报价重算，不一致拒绝 409 `floor-changed`，刷新后重新确认 | `submit.ts`、`read.ts#readProposal` |
| F3 失败凭证的编号被当成用过 | 只有付款单占着的编号算用过（已付、少付、多付、已结清）；核对中或指令没处理完的另报 409 `tx-in-flight`；没核销的可以改交到正确的付款单 | `tx-use.ts` |
| F4 预填结清理由 | 见 C7 | `ui/forms.tsx` |
| F5 截图里露出动态码 | 输入框用 CSS `-webkit-text-security: disc` 显示成圆点，角色仍是 textbox；提交后不论成功还是被拒都清空 | `ui/code.module.css`、`ui/forms.tsx` |
| F6 恢复了没看过的红线 | 恢复页带上所列级别与原因的指纹 `payload.pauseSnapshot`；提交时不一致拒绝 409 `pause-changed`；执行前在同一事务里锁住状态行再比一次，不一致记 `failed`。没有指纹的指令（只有场景预置的）照 W-03 原规则 | `pause-snapshot.ts`、`submit.ts`、`execute.ts` |
| F7 正文大小与提交频率 | 解析前限 8 KB（413 `body-too-large`）；每个范围每分钟最多 20 条指令（429 `too-many-requests`），在写入的事务里取锁再数。"暂停全部交易"不限频率、不等锁 | `body.ts`、`submit.ts` |

- 413、429 是 W-36 原来没列的状态码，正文仍是 `{"reason": "..."}`，不影响已有的成功与拒绝约定。
- 409 之后页面自动刷新，让发起人看到最新状态再决定。没有系统状态行时不给恢复表单，直接提交返回 409 `no-state-row`。
- 撤回：按表中位置逐项改回。

## 需要地基变更

- **PR #68 第 1 轮审查 F1（P1，B 类地基修订）。** W-03 的 `transition` 必须在锁住状态行和读取已核验指令后，对网页恢复指令校验发起人确认过的暂停级别、原因和红线依据。快照不一致时维持暂停，保留原因与知晓记录，等待发起人重新确认。快照格式由地基共用，兼容规则与原有 `pauseSeenAt` 路径一并写入 W-03/W-10 接线约定，覆盖现有预置指令。
- **证据。** `src/features/console/execute.ts` 的 `resume` 分支已持锁比对 `payload.pauseSnapshot`。`docs/wiring.md`「已核验的恢复指令」明确 `rules.decide` 也会直接调用 W-03。`src/lib/state/system-state.ts` 的恢复分支只比 `submitted_at`、`pauseSeenAt` 和原因的 `at`，随后把所有当前红线记为已知晓。核验后追加一条 `at` 早于指令提交时间的新红线，可通过这项时间判断。`src/features/console/guards.test.ts` 已覆盖相同情形经 console 路径被拒；地基修订应补同情形直调 W-03 的回归，核对暂停级别、原因、知晓记录均未变，并核对快照一致时仍能恢复。

## C13 PR #68 第 1 轮审查决定

- **决定。** `must_human`。请发起人安排一轮独立的 B 类地基修订，按《工作流手册》3.1c 走更严清单的独立审查与高保障档放行。恢复须经本人明确确认，依据是问卷 Q11、S3 和计划 1.5、4.6；发起人无需重新决定交易规则。
- **理由。** 即使发起人回复「照推荐」，本步骤的板块权限也只到 console。W-03 的共同入口及其接线契约归地基，计划 4.0 要求登记后搁置。
- **备选。** 暂缓这轮地基修订，保留 PR #68 草稿，独立板块可按原计划继续。继续只在网页和 console 执行前核对快照，仍覆盖不到 W-03 的另一条调用路径。
- **恢复与撤回。** 如发起人暂缓，可在维护时段重新排入修订。如修订已合入，先核对 W-03 回归和可信基线，再在同批次恢复 console 返修；如修订撤回，console 回到等待地基修订的状态。
- **待续项。** F2–F5 分别是付款凭证按链与交易编号查重、按指令与建议中较早的期限显示卖出确认失效、先检查会话绑定的运行门禁再判断正文、首页读数失败时显示状态无法判断。F6 属交付流程：审查所用报告绑定 `8477824`，桌面和手机各跳过 19 条 console 用例。交付开关不在本任务的可写路径内，最终交付仍需有两个视口各 19 条实际通过的证据。

## 进度
- 第 1 阶段（完成，wip 1417e1e）：把第 1 次尝试的成果搬到当前基线，单元测试、类型检查、lint 通过。
- 第 2 阶段（完成）：改完 F1–F7，补 `guards`、`body`、`tx-use`、`ui/format`、`ui/forms` 单测；`scenarios.test.ts` 用 5 个锁定场景的预置数据在 PGlite 上走读取、提交和核验。
- 通过的检查：`vitest run src/features/console`、`typecheck`、`eslint`（console 与页面）、`build`。
- 没做的：19 条锁定用例没有在浏览器里跑过（C11），所以交付开关保持 `false`。
- 第 3 阶段（本次）：审查返回 `VERDICT: human`，确认 F1 需要独立地基修订并登记。恢复条件见 C13。
