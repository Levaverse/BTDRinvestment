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
- r3 补充（C19 F3）：这把锁由核验、清码、执行三条路径共用（`verify.ts#lockConsoleScope`）；核验、清码拿到之后一律先锁指令行、再碰动态码。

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

## C11 锁定用例只由 CI 跑；交付开关本轮打开
- 决定：全量 e2e 只由 CI 跑（AGENTS.md 第 4 节），本机的预检也缺 `EXPECTED_DATABASE_HOST`，不绕过。本机用 PGlite 单元测试照锁定用例的步骤走读取、提交、核验、执行。`e2e/acceptance/delivered/console.json` 本轮改为 `true`：开关为 `false` 时 CI 一直跳过这 19 条，等不到"实际通过"。
- 理由：第 3 次尝试的续做说明写明"开交付开关跑完 19 条锁定用例"；AGENTS.md 第 4 节允许只改本板块这一个文件；notify（#62）同样做法。
- 合并前提：CI 在待交付提交上，桌面、手机各 19 条实际通过；没通过不合并。运行编号出来后补记在"进度"。
- 撤回：把开关改回 `false`。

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

## C13 PR #68 第 1 轮审查 F1（恢复快照）
- 决定：本板块保留自己的核对（提交时、执行前各比一次 `payload.pauseSnapshot`），W-03 共同入口的核对由地基修订 5 另做，本分支不碰 `src/lib/**`、`docs/wiring.md`。
- 理由：续做说明选了人工单的选项①：console 先修 F2–F6 并合入，F1 由地基修订 5 并行修，`rules` 合入之前必须合入。
- 衔接：指令里的快照是 64 位小写十六进制的 SHA-256，内容见 `src/features/console/pause-snapshot.ts`。地基修订 5 合入后，可以把这个函数换成地基的共用出口。
- 撤回：不适用（没有改动共同入口）。
- 后续（C17 F7）：地基修订 5（#69）已合入，W-03 统一核对；本板块执行前的重复核对已删掉，`pauseSnapshot` 改用地基出口。

## C14 PR #68 第 1 轮审查 F2–F6 的修法

| 项 | 修法 | 位置 |
|---|---|---|
| F2 跨链同编号被误拒 | 按"链编号 + 小写交易编号"查重；在途凭证的链编号取它那张付款单的。付款单不存在时拒绝 409 `payout-not-found` | `tx-use.ts`、`submit.ts`、`ui/forms.tsx` |
| F3 确认到期仍显示"已核验" | 已确认的建议按"建议有效期、担保它的指令有效期"较早的判断，过了显示"已失效"。核验通过但到期前没执行、建议还开着的，不再显示"已核验"，提示重新确认 | `read.ts#readProposal`、`sell/[id]/page.tsx` |
| F4 已关闭的运行先收到 400、413 | 次序改为身份、运行门禁、正文大小与格式、业务条件。正文先限量读完，再进事务里解析，事务不等网络 | `route.ts`、`web.ts#submitAsOwner` |
| F5 读不全时声称"不会下单" | 改为"无法判断交易是否暂停"，请发起人到暂停与恢复页确认 | `src/app/page.tsx` |
| F6 交付开关 | 见 C11 | `e2e/acceptance/delivered/console.json` |

- 担保指令由 `sell_proposals.command_id` 联到 `commands` 直接读：地基只有从指令查建议的 `proposalByCommand`，没有反向出口；只读，不改契约。
- 建议项没做：F7（截图与 axe 证据）等 CI 跑完 19 条自然产生；F8（候选转账用了原生单选框）要在 `src/components/ui/` 加共用单选组件，见下节。
- 撤回：按表中位置逐项改回。

## C15 `console:status` 锁定用例疑似有误（`spec_suspect`，搁置）
- 属于哪一种：定位器有歧义（《工作流手册》`spec_suspect` 三种情形的第一种）。
- 用例与位置：`console:status`，`e2e/acceptance/console.spec.ts:21` 的辅助函数 `block`，第 72 行第一次用到。
- 期望值：运行模式那一块里能找到"停买"。实测值：找不到这一块，0 个元素。
- 报错摘要：`expect(locator).toBeVisible() failed … Error: element(s) not found`，定位为 `locator('main').locator('section').filter({ has: locator('main').getByRole('heading', { name: '运行模式', exact: true }) }).last().getByText('停买', { exact: true })`。桌面、手机各跑两次都一样（运行 53027338823，提交 `241921b`）。
- 原因：Playwright 的 `has` 从外层元素（这里是 `section`）内部开始找。`block` 传进去的定位以 `main` 开头，等于要求 `section` 里面再有一个 `main`，所以任何正常页面都匹配不到。同一份失败报告的页面快照里，"运行模式"一块写着"暂停级别： 停买"。
- 计划依据：第 14 节名称表 `status.pauseBuy`"停买"、`status.mode`"运行模式"；第 4.6 节 `console:status`；`docs/wiring.md`"状态页的块"（按包住标题的最内层 `section` 找）。
- 为什么在可改路径里改不了：只有在每个 `section` 里再套一个 `main` 才能匹配，那是无效的页面结构，也会破坏无障碍要求。
- 最小补丁（只改定位的起点，不动断言）：

```diff
--- a/e2e/acceptance/console.spec.ts
+++ b/e2e/acceptance/console.spec.ts
@@ -21 +21 @@
-const block = (root: Locator, key: LabelKey) => root.locator("section").filter({ has: ui(root, key) }).last();
+const block = (root: Locator, key: LabelKey) => root.locator("section").filter({ has: ui(root.page(), key) }).last();
```

- 补丁的本机核对（用两个锁定场景的预置数据渲染真实首页，再用 Playwright 按这条用例的定位数元素；不是完整的锁定用例运行）：

| 场景 | 原写法 | 补丁后 |
|---|---|---|
| `console-status` | 各块全部 0 个 | 停买 1、正常 0、全停 0；满足 3、不满足 4、待核实 2、无法判断 3；三档各自的条数与三条依据都对上；异常里"送达失败"1 |
| `console-base` | 各块全部 0 个 | 正常 1、停买 0、全停 0；异常标题在；"送达失败"0 |

- 决定：不改锁定文件，不为它改页面，搁置等勘误。
- 恢复条件：在 `fix/foundation-<序号>` 上开一个只改这一行的勘误 PR（`locked-test-erratum`），经更严清单审查合入 `integration`；然后本分支同步，CI 上 19 条在两个视口都通过，再做独立审查。
- 撤回：若严格审查提供可复现的反证，保留本节的原始 CI 证据，撤回勘误提案并按复现结果重新归因。
- 结果（已解除）：勘误 #74 已合入 `integration`（`7f4bda2`），本分支已同步（`263d327`）。CI 运行 53031277319 上 19 条锁定用例在桌面、手机各通过一次（PR #70 审查 r1 回执确认）。

## C16 第 3 步复核（`must_human`，B 类锁定测试勘误）

- 问题：PR #70 的 `console:status` 在桌面和手机上都停在同一条定位断言。复核运行 53027338823 的报告，页面快照已显示「暂停级别：停买」，测试却要求在对应 `section` 内再找一个 `main`。C15 的一行补丁符合计划第 4.6 节和第 14 节，以及接线表「状态页的块」约定。
- 结果（已结）：勘误 #74 已合入 `integration`（`7f4bda2`），本分支已同步（`263d327`），不再待维护者决定；下面是当时的记录。
- 决定（当时）：console 搁置，PR #70 保持草稿。推荐由维护者安排单独的 `locked-test-erratum` PR，只应用 C15 第 21 行的补丁，按手册第 3.1c 节和附录 B.4 收齐勘误证据，经另一模型家族严格审查通过后，由维护者按高保障档放行。当前工作树没有本分支的 `local/review/*/latest.md`，PR #70 也没有审查回执。本次判断依据为 CI 报告、锁定用例和仓库规范。
- 理由：预计维护者会选择推荐方案。业务要求和补丁范围已经明确，仍需维护者安排独立勘误并放行受保护的锁定测试。此权限属于《必须你》⑥和 `AGENTS.md` 第 5 节。本板块无法完成该勘误。
- 备选：把勘误排入下一批，PR #70 继续保持草稿。勘误合入 `integration` 后，同步 console，再由 CI 跑完桌面和手机的 19 条锁定用例，随后独立审查。
- 撤回：勘误合入前可撤回单独的提案，继续按 `spec_suspect` 搁置。若审查复现推翻判断，按 C15 重新归因。

## C17 PR #70 审查 r1 的修法（F1–F3 必修，F7 建议）
回执：`local/review/console/r1/result.md`（被审提交 `263d327`）。每条先在当前代码上用 PGlite 回归用例复现（`review-r1.test.ts` 在修之前 6 条失败），修好后全部通过。

| 项 | 修法 | 位置 |
|---|---|---|
| F1 付款单指令不看付款单状态 | 提交事务里按这一刻的付款单校验（`PAYOUT_STATUS_FOR`）：提交付款凭证只对待付的（r2 F1 起也收凭证没核销的"金额不符"，见 C18），登记新收款地址只对冻结的，人工结清只对多付的。已被新版本取代的旧版本都不收。不合就 409 `payout-changed`，指令和动态码都不写。合格的指令在 payload 里记下 `payoutVersion`。runner 核验（`console.commands`）时用 `payoutCommandStale` 再复核一次；付款单变了就记核验 `failed`、执行 `skipped`，原因都是 `payout-changed`。这时不比码、不占周期、不算连错，码照样删 | `submit.ts`、`verify.ts`、`ui/forms.tsx` |
| F2 主动卖出用了比页面更低的下限 | 页面列出确认报价和按它算的价格下限（`readSellPage().referenceFloor`），表单把下限带进 `payload.priceFloor`。服务端这一刻的下限低于它，或没带，就 409 `floor-changed`；页面刷新后请发起人重新确认。报价上涨时下限只会更高，按这一刻的报价和下限写，不低于他看到的 | `submit.ts`、`read.ts`、`sell/page.tsx`、`ui/forms.tsx` |
| F3 首页暂停状态分两次读 | `readPauseSnapshot` 用同一条语句读系统状态行和"有没有未处理的暂停指令"（同一快照，口径同 W-22 `effectivePause`）。首页按实际生效级别（`StatusData.effective`）显示，有暂停指令等后台处理时已按全停；缺状态行仍显示"无法判断" | `read.ts`、`src/app/page.tsx` |
| F7 文档与重复核对 | 补记 #74 已合入、卡点已解除（C15、"卡点核对"、人工单）。恢复快照由 W-03 `transition` 统一核对，`execute.ts` 的重复核对已删；`pause-snapshot.ts` 改为转出地基的 `pauseSnapshot`，只留 `latestPauseAt` | `execute.ts`、`pause-snapshot.ts`、本文件 |

- 跨板块提示（不是地基变更）：付款单指令由 `follow` 执行（`follow` 还没交付）。console 能管到的是提交和核验两处；从核验到执行之间付款单又变了，要由 `follow` 执行前比 `payload.payoutVersion` 和状态。写进 PR #70 描述，等 `follow` 接手时核对（r2 补充见 C18"跨板块交接"）。
- F2 只拦"更低"、不拦"更高"：发起人同意的是"不低于他看到的下限"。更高的下限更保守，也符合 plan 2.7 第 8 项"下限 = 确认时价格 × 0.98"，所以不把每次报价上涨都变成 409。可撤回：要严格相等，把 `lt` 改成 `!eq` 即可。
- F4–F6 记为建议，这轮不做：F4 的证据由 CI 产生；F5 要等共用单选组件（见"需要地基变更"）；F6 是各页的加载与可重试错误态，另排。
- 撤回：按表中位置逐项改回；`review-r1.test.ts` 随之删掉。

## C18 PR #70 审查 r2 的修法（F1–F3 必修，F8 建议）
回执：`local/review/console/r2/result.md`（被审提交 `7034f0c`）。每条先按回执的 repro 写成 PGlite 回归用例（`review-r2.test.ts`，修之前 5 条失败：F1 两条返回 409 `payout-changed`；F2 超过两小时的码仍判"已核验"，没配密钥时留在待核验；F3 缺 `target` 仍 202），修好后全部通过；页面一侧另有 `payouts-page.test.ts`。

| 项 | 修法 | 位置 |
|---|---|---|
| F1 凭证没核销的"金额不符"不能更正 | 收不收付款凭证改为 `acceptsProof`：待付的收；`mismatch` 且原因不是 `short`、付款单上没记交易编号的（收款地址、链、币种不对，早于付款单，读不出：W-29 不核销，应付还在）也收。少付已核销这笔转账、差额走补付单，不收。仍要"没被新版本取代"（`payoutOpenFor` 原有的查法，补付单以原单为上一版本，少付单因此也算已换版）。提交时与 runner 核验时的复核共用 `PAYOUT_OPEN_FOR`，口径一致；指令照旧记 `payoutVersion`。付款单页把这种付款单列进"待付款单"，给"提交付款凭证"表单并说明应付还在；有在途凭证时显示"等待链上核对"、不给表单。交易编号查重不变（不核销的凭证不占编号） | `tx-use.ts`、`submit.ts`、`src/app/payouts/page.tsx` |
| F2 runner 停跑超过两小时后先核验、后清码 | `verifyOne` 锁住指令后第一步判码的存放期限：`command_secrets.created_at` 早于 now − 2 小时的，在这一条的事务里删码、记 `verify_status = 'expired'`（原因 `code-cleaned-up`，与清理任务同一原因）、执行记 `skipped`，不比码、不占周期、不算连错；没配动态码密钥时也照样处理。期限常量 `CODE_TTL_MS` 与 `cleanupCodes` 共用。没到期限的照旧按提交时刻验码（`console:totp-late` 的 50 分钟不受影响） | `verify.ts` |
| F3 已转入子账户自动补齐登记编号 | `target` 与 `payload.claimId` 都必须显式给出、都是 UUID（缺一处或格式不对 400 `claim-required`），而且是同一个（不分大小写比较，不一致 400 `claim-mismatch`）；不从另一处补齐，拒绝时不写指令和动态码。页面表单本来就两处都带 | `submit.ts` |
| F8 文档 | 本节；"进度"、"卡点"、下面"PR #70 描述"一节写明 #74 已解除和付款单执行复核的交接 | 本文件 |

- 跨板块交接（不是地基变更，`follow` 接手时核对）：付款单指令由 `follow` 执行。console 在提交和核验两处按 `PAYOUT_OPEN_FOR` 放行，从核验到执行之间付款单又变了，要由 `follow` 执行前再比：`payload.payoutVersion` 等于付款单这一刻的版本、付款单没被新版本取代、状态仍合这种指令。F1 之后付款凭证还会指向"凭证没核销的 `mismatch`"：E1c 参考实现 `ref/follow` 的 `follow.payouts` 只收 `pending`、`awaiting_chain`（其余记 `payout-<状态>`），改状态的 `update` 也只认这两种；`follow` 交付时要一并收这种 `mismatch`（原因不是 `short`、`tx_hash` 为空），改成别的状态时把 `mismatch_reason` 清成 null（迁移的检查要求非 `mismatch` 不带原因）。
- 小决定（可撤回）：F2 的原因沿用 `code-cleaned-up`，不新加原因代码，页面和清理任务看到的是同一种"码已过存放期限"。要分开，改 `verify.ts` 的 `CODE_CLEANED` 一处即可。
- F4–F7 记为建议，这轮不做（F4 证据由 CI 产生；F5 要等共用单选组件；F6 各页加载与可重试错误态另排；F7 首页"处理已超期"改读名称表另排）。
- 撤回：按表中位置逐项改回；`review-r2.test.ts`、`payouts-page.test.ts` 随之删掉。

## C19 PR #70 审查 r3 的修法（F1–F4 必修，F9 建议；按类别把全部读写过一遍）
回执：`local/review/console/r3/result.md`（被审提交 `367ba36`）。三轮审查反复找出两类问题：一次页面或一次提交里分几次查询，两次查询之间被 runner 改了；不同路径加锁次序不一致。这一轮按类别把 console 的每个页面读取、每个提交入口、runner 的每条路径都过了一遍，结论见下面三张表。回归用例是 `review-r3.test.ts`（16 条）和 `controls-page.test.ts`（4 条）。先把修法临时关掉（`consistentRead` 只读一次、清码不取范围锁）跑一遍，有 7 条失败（F1 两条、F2 三条、F3 一条、F4 一条）；恢复修法后全部通过。

### 怎么做到"同一快照"
- 地基的事务是 read committed：`src/lib/db/core.ts#runTransaction` 用 `begin` 或 `begin read only` 开头，接着先跑绑定身份（`select set_config`），槽位模式下还先跑 `bindSlot` 的查询。事务里每条语句各取一个快照，`set transaction isolation level repeatable read` 只能放在第一条查询之前，console 插不进去。所以"放进同一个只读事务"本身并不等于同一快照。
- 地基已有的写法是把两样放进同一条语句（W-22 `effectivePause`、首页 `readPauseSnapshot`）。但付款单、建议、登记都要经地基的读取函数（W-29 `payoutHistory`、W-11 `openProposal`、W-31 `openClaims` 等），合成一条语句就得在 console 里重抄它们的映射和判断。
- 所以用 `snapshot.ts#consistentRead`：一组读取的前后各跑一条语句，算"这几张表里本范围各行的版本指纹"（`id`、`xmin`、`ctid`；每次 insert、update 都写出新的行版本，delete 让行消失）。前后一致，就说明中间没有任何提交改过这几张表的本范围行，中间每条语句读到的是同一份数据，等同于同一快照；不一致就整组重读。5 次都不稳定就抛 `SnapshotUnstable`：页面报错；提交返回 409 `snapshot-unstable`，什么都不写；核验记 `unstable`，这一条什么都不写，留到下一轮。只加 `select`，不加锁、不写；行级权限照常生效。`commands` 只看这一页相关的几种指令，别的指令在后台执行时不会让这一页白白重读。
- 小决定（可撤回）：重读上限 5 次（`SNAPSHOT_ATTEMPTS`）；指纹只覆盖下表列出的表。地基提供只读 repeatable read 事务后（见"需要地基变更"），把 `consistentRead` 换成那个选项即可，调用处不用改。

### 页面读取
| 入口 | 一起核对的表 | 结论与修法 |
|---|---|---|
| 首页 `/`（`readStatus`） | 系统状态与未处理的暂停指令（同一条语句） | 不改（r1 F3 已是同一条语句）。决策、持仓、收盘价、任务异常、通知各块来源独立，互不派生，各自一条语句（持仓 `readPositions` 只有在出现赎回卖出时才多读一条分配） |
| 暂停恢复页 `/controls`（`readControls`，**F4**） | `system_state`，`commands`（pause、resume） | 改用首页同一个 `readPauseSnapshot`。显示实际生效的级别（缺状态行按全停，同 W-22）；暂停指令已生效、后台还没落账时写明"暂停指令已提交……后台还没处理完"，不再同时显示"正常"和"暂停已生效"。这时不给恢复表单，因为落账后原因会变，按旧原因提交的恢复本来也会被 W-03 拒掉。恢复已提交、还没处理完时也不给表单 |
| 付款单页 `/payouts`（`readPayouts`，**F1**） | `payouts`，`commands`（三种付款单指令） | 付款单只读一次（`payoutHistory`，全部版本），不再另读 `openPayouts`。待付与历史由 `tx-use.ts#splitPayouts` 从这同一份记录划分，一张单只落在一边；在途指令、已占用编号、提交过的指令都在同一份里 |
| 跟投人页 `/followers`（`readFollowers`） | `followers`、`follow_claims`、`follow_deposits`，`commands`（五种跟投管理指令） | 同一份读出名单、本金与能否撤销、登记与候选、提交过的指令。这页不按在途指令收起表单（锁定用例的流程依赖提交后的表单状态；重复提交在执行时由 `follow` 复核拒绝），记为可选改进 |
| 卖出页 `/sell`（`readSellPage`） | `sell_proposals`，`commands`（sell、later、reject、manual-sell） | 待回答的建议与提交过的主动卖出在同一份里。持仓、确认报价来源独立，提交时服务端按这一刻复核 |
| 卖出确认页 `/sell/<编号>`（`readProposal`） | 同上 | 建议、这条建议上的指令、担保它的指令在同一份里。另修同类问题：确认已核验、还没落实到建议上时（`isInFlight`），原来仍给"同意卖出"，现在和待核验一样不给；过了有效期的确认照旧可以重新确认 |

### 提交入口（`POST /api/commands` → `insertCommand`，一个网页写事务，除暂停外先取 `console-submit:<范围>` 咨询锁，同时来的提交串行）
| 指令 | 校验依据 | 结论与修法 |
|---|---|---|
| `payout-proof`（**F2**） | 付款历史与在途凭证 | 两样经 `proofBasis` 核对成同一份，核销恰好在两次查询之间提交时整组重读（用例：A 的核销插在中间时 B 被拒 409 `tx-already-used`，不写）。提交到核验之间被核销的，由 runner 核验时再查一次（见下表） |
| `payout-readdress`、`settle-manually` | 付款历史（一条语句） | 不改；核验时照旧按 `PAYOUT_OPEN_FOR` 复核 |
| `resume` | 系统状态与未处理的暂停指令 | 原来只读系统状态；改为 `readPauseSnapshot`（同一条语句），有暂停指令待处理时 409 `pause-pending`，什么都不写；W-03 `transition` 执行前仍按快照核对 |
| `revoke-follower` | W-31 `revocationCheck`（先读名单、再读登记与充值，两条语句） | 包进 `consistentRead`（`followers`、`follow_claims`、`follow_deposits`）；`follow` 执行前仍要复核 |
| `sell`、`later`、`reject` | `openProposal`（一条语句）；`sell` 另读确认报价 | 不改：报价与建议来源独立；`answerProposal` 执行时锁住建议再核对 |
| `manual-sell` | 持仓、确认报价 | 不改：来源独立；`createProposal` 执行时再核对持仓 |
| `assign-transfer` | `claimCandidates`（一条语句） | 不改；`follow` 执行时复核 |
| `pause`、`end-follow`、`approve-follower`、`moved-in` | 不查库（格式与编号一致性） | 不改 |

### runner 路径与锁次序（**F3**）
- 固定次序：三条路径都先取 ① 范围级事务锁 `console-commands:<范围>`（`lockConsoleScope`，`pg_advisory_xact_lock`，写法同限速锁）。同时碰指令和动态码的核验、清码再按 ② `commands`（多行时按 `id` 升序）→ ③ `command_secrets` → ④ `totp_locks` → ⑤ `totp_uses` 锁行。执行不碰动态码，① 之后只读复核、不另加行锁，建议、系统状态与指令的行锁沿用地基 W-11、W-03 的次序（先锁对象，回写时 `markCommandExecuted` 再锁指令），不另起一种次序。

| 路径 | 修法 |
|---|---|
| 核验 `verifyOne` | 原来就先取范围锁、再锁指令、再删码；锁改为共用函数。付款凭证复核加查已核销编号：提交之后这个编号被别的付款单核销了记 `tx-already-used`；被先到的凭证占着（已核验待执行的，或比它先提交、还在待核验的）记 `tx-in-flight`。两种都记核验 `failed`、执行 `skipped`，删码，不占周期。复核依据不稳定时记 `unstable`，什么都不写 |
| 清码 `cleanupCodes` | 原来先删码（锁码行）再改指令，和核验次序相反，并发处理同一条过期记录会死锁。现在先取同一把范围锁，按过期码列出编号（只读），按 `id` 升序锁住这些指令，再删码、改状态 |
| 执行 `executeOne` | 先取同一把范围锁，再按这一刻复核指令：已不是"已核验、待执行"的，记跳过（`already-handled`），什么都不做（原来要做完再靠回写时的 `AlreadyHandled` 撤回）。不加行锁的理由：已确认、等 `trading` 卖出的卖出指令每轮都会列出来，加锁会和 `trading` 在这行上互等；范围锁已让 console 自己的几轮串行 |
| 列出待核验、待执行 | 只在只读事务里列编号和内容，每一条进各自的事务后在锁下重读，不拿列表时的状态做决定 |

- 并发回归：PGlite 只有一个会话，测不出两条连接互等。所以本机用例证明三件事：三条路径的第一条语句都是同一把范围锁；会锁或删码的语句都在锁指令行之后；同一条过期记录不论先清码后核验、先核验后清码，还是再跑一轮，都只记一次过期，之后读到"已处理"，不重复改、不占周期。真正的双连接用例要在 `ci.yml` 设了 `TEST_POSTGRES_URL` 的那一步里点名（守卫 r13-F2），`.github/` 不在本板块可写范围，本机也没有可连的 PostgreSQL 服务端（只有客户端工具），所以登记在"需要地基变更"，不绕过守卫。
- 同时跑两轮：锁定用例 `console:totp-replay` 让两轮同时跑。范围锁之下，后到的一轮在 ① 等前一轮提交，再读到提交后的状态。

### 其他
- 新原因代码（可撤回）：提交 409 `pause-pending`、`snapshot-unstable`（页面有对应提示）；核验结果 `unstable`（任务明细计数）；执行跳过 `already-handled`。
- 跨板块交接（给 `follow`，不是地基变更）：执行付款凭证前，除 C18 的版本、未换版、状态三项外，还要按这一刻确认这个交易编号没被别的付款单核销（唯一索引 `payouts_tx_applied_once` 是最后一道，撞上时按失败记录，不要整轮报错）。执行撤销批准前用 `revocationCheck(..., { forUpdate: true })` 再查一次。
- F5–F8 按本轮要求不做（F5 证据由 CI 产生；F6 要等共用单选组件；F7 各页加载与可重试错误态另排；F8 首页"处理已超期"改读名称表另排）。F9：本文件"人工单""卡点核对"两节改为已结，"PR #70 描述"按当前状态更新。
- 撤回：删掉 `snapshot.ts`，`read.ts`、`submit.ts` 改回各自直接读；`verify.ts`、`execute.ts` 去掉 `lockConsoleScope` 与执行前复核；`controls/page.tsx`、`sell/[id]/page.tsx` 改回；`review-r3.test.ts`、`controls-page.test.ts` 随之删掉。

## C20 PR #70 审查 r4 的修法（F1–F4 必修，F11 建议）
审查基线 `7f4bda2`，被审提交 `7168774`（CI 运行 53085619136：19 条锁定用例在桌面、手机各通过一次）。四条必修都按回执的 repro 先在代码里核对属实，再修，各补 PGlite 回归（`review-r4.test.ts`：页面经 `readAsOwner` 读 PGlite 库渲染）。

| 条目 | 核对到的问题 | 修法 | 文件 |
|---|---|---|---|
| F1 付款页不诱导重复付款（P1） | 凭证没核销的"金额不符"一律提示"按付款单重新转账"，读不出金额或时间（`unreadable`）时原款可能已经到账 | 提示改由 `payout-hint.ts#payoutHint` 按情形给：读不出——先核对原转账，核对无误就用同一个交易编号重新提交凭证，给出原交易编号；地址、链、币种不对，早于付款单——先核对，填错编号的改填那一笔，已经到收款地址的不要再转；待付单上次凭证没通过（动态码、核验复核、链上核对失败）——写原因，已经转出的不要再转、重新提交即可。补转只出现在"只有确认原款没有按付款单到账"之后（plan 2.9"算账与付款"；名称表只有"提交付款凭证""等待链上核对""金额不符"等，补转不是名称表用语，按计划的流程写成句子）。页首说明补"已经转出的不要再转"。同类检查：付款指令历史里执行失败的、原因认不出的，也先提醒核对原转账（`command-status.ts#failureText`）；网络出错不再说"没有提交成功"，改为"不确定，刷新看提交记录"（付款凭证重复提交会被查重挡下） | `payout-hint.ts`、`app/payouts/page.tsx`、`command-status.ts`、`ui/forms.tsx` |
| F2 不渲染登录邮箱 | 名单行和登记行显示登录邮箱（plan 第 5 节：只用来发到账邮件） | `FollowerView` 改为 `Omit<Follower, "email">` 并显式挑字段；`ClaimView` 去掉 `followerEmail`，改 `followerListed`；页面名单和登记都显示跟投人编号（登记按编号对上名单） | `read.ts`、`app/followers/page.tsx` |
| F3 核验状态与执行结果分开 | 指令历史只看 `verify_status`，主动卖出已核验、执行失败（全停、持仓变了）仍只显示"已核验" | `command-status.ts`：`verifyLine`（待核验、已核验仍用名称表原文）与 `execLine` 两行；执行失败按 `commands.reason` 给能照着做的原因（`blocked`→全停，恢复后再提交；`exceeds-position`→持仓变了，按现在的持仓重填；认不出的原样给代码和下一步）。核验时复核不通过的（`tx-already-used` 等）写明原因，不再说"动态码没有通过核验"。读指令时带上 `reason`（`read.ts#toRecord`；console 是 `commands` 的提供者） | `command-status.ts`、`ui/command-list.tsx`、`read.ts`、`app/sell/[id]/page.tsx` |
| F4 撤销批准的 Privy 编号 | `revoke-follower` 按跟投人编号校验，却存请求里只验格式的 `privyUserId` | 在同一份读里取 `revocationCheck` 与名单记录，指令的 `privyUserId` 从名单记录生成；请求另带的 `followerId`、`privyUserId` 与这个人对不上时 400 `follower-mismatch`，两张表都不写。页面撤销表单只带跟投人编号 | `submit.ts`、`ui/forms.tsx` |
| F11 交接 | PR 材料仍把 #74 列为待决定 | C16、"PR #70 描述"写明 #74 已合入、被审提交的验收结果 | 本文件 |

- 新原因代码（可撤回）：提交 400 `follower-mismatch`（页面有提示）。
- 跨板块提示（不是地基变更）：`trading`、`follow` 执行指令失败时写的原因代码目前没有契约清单。console 对常见代码给了说明（`blocked`、`paused`、`exceeds-position`、`position-changed`、`expired`、`not-confirmed` 等），其余原样显示代码并给通用下一步。两板块交付时若用了别的代码，在 `command-status.ts` 的表里补一行即可。
- F5–F10 按本轮要求不做。
- 撤回：删 `payout-hint.ts`、`command-status.ts` 与 `review-r4.test.ts`，`command-list.tsx`、`payouts/page.tsx`、`followers/page.tsx`、`read.ts`、`submit.ts`、`forms.tsx` 改回 `7168774`。

## C21 PR #70 审查 r5 的修法（按类别：状态 → 显示与引导表；F1–F4 必修，F9 建议）
审查基线 `7f4bda2`，被审提交 `75c1fbf`（审查 r5 的离线报告：19 条锁定用例在桌面、手机各通过一次）。四条必修按回执的 repro 在代码里核对属实：F1 待付款单一栏把冻结、核对中的单和可付款的单放在一起，栏目说明统一给提现步骤，冻结单仍把旧地址标为"收款地址"；F2 建议先到期时详情同时出现"已失效"和"等待卖出"，指令到期后又隐藏已有执行结果；F3 原因认不出的卖出失败一律说"没有卖出"；F4 读不出之后的更正提交没过动态码，提示仍把它称作"原转账"。
根子相同：付款页、卖出页的提示散在各处（`payout-hint.ts`、`command-status.ts`、页面里的 `statusOf`、`STATUS_TEXT`、页首说明、`sellLapsed`/`invalid` 两个布尔量），没有按状态统一规定。

**设计**：`src/features/console/status-guide.ts` 是唯一的数据源，三张表加一张结果表，都是 `Record<状态, 行>`（少一种状态编译不过）：
- 每一行写明：显示的状态文字（名称表里有的取原文：已付、金额不符、多付、等待链上核对、已提交，等待核验、已核验、已失效）、允许的操作、下一步引导、明确禁止的引导（`Forbid`）。
- 禁止的引导有 8 类，每类一个检查函数（`FORBID_CHECK`）：`pay-steps` 转账或提现步骤、`payee-address` 把地址标为收款地址、`blind-retransfer` 无条件再转、`resubmit` 叫人再提交、`claim-not-sold` 断言没卖出或没下单、`claim-sold` 断言已卖出、`waiting-sell` 到期还说等待卖出、`unchecked-tx` 把没进入链上核对的编号称作原转账。
- 分类函数只看事实：付款单 `payoutState`（付款单、是否被取代、它的付款指令、在途指令）；卖出 `sellState`（建议、担保指令、确认有效期、订单与成交、等处理的稍后或拒绝、现在）；指令 `commandState`（核验、执行、原因代码，卖出类另带确认是否到期和订单结果）。
- 页面只渲染表的输出：付款单页按 `payoutBoard` 分三栏（待付款单、冻结或核对中、历史），卡片的状态文字、地址标签、下一步、表单全部取表；卖出详情页只显示一种状态，有效期取表给的 `validUntil`，结果另起一行；卖出页列表和各页指令历史（`CommandList`）取表。删掉 `payout-hint.ts`、`command-status.ts`、`tx-use.ts#splitPayouts`、页面里的状态判断和文案。
- 首页：只有暂停级别、三档条件、持仓、结论和异常，没有付款或卖出状态的提示，本轮不动（F8 不做）。
- 卖出结果要知道订单和成交：`read.ts#orderOutcome` 按 `order_intents.proposal_id` 读最近一个尝试号的状态，再合计 `fills` 的成交股数（plan 第 5 节 `OrderIntent`、`Fill` 的使用方有 console；网页身份有读权限）。`snapshot.ts` 的核对表加 `order_intents`、`fills`，卖出两页把它们和建议、指令读成同一份。

**逐状态结论（付款单，plan 2.9、W-29）**

| 状态 | 条件 | 显示 | 栏 | 允许 | 下一步 | 禁止 |
|---|---|---|---|---|---|---|
| payable | 待付，没提交过凭证 | 待付 | 待付款单 | 提交付款凭证 | 加提现白名单、按单提现、填编号；已转出的不要再转 | — |
| payable-retry | 待付，上次凭证已处理完没通过 | 待付（上次凭证没有通过） | 待付款单 | 提交付款凭证 | 写原因；已转出的不要再转；标明"上次提交的交易编号"和有没有进入链上核对；补转只在确认没到账之后 | 无条件再转、unchecked-tx |
| proof-checking | 有在途凭证 | 等待链上核对 | 冻结或核对中 | 无 | 不要再转，不要另填编号 | 转账步骤、再提交 |
| awaiting-chain | 付款单在链上核对 | 等待链上核对 | 冻结或核对中 | 无 | 同上 | 同上 |
| frozen | 冻结 | 冻结（跟投人要换赎回收款地址） | 冻结或核对中 | 登记新收款地址 | 停止付款；用原来认识的渠道核实身份；等新版本出现在待付款单再付 | 转账步骤、地址标为收款地址 |
| frozen-readdressing | 冻结，新地址在途 | 冻结（新收款地址已提交） | 冻结或核对中 | 无 | 新版本出现前不要付款 | 同上、再提交 |
| unreadable | 金额不符·读不出，没换版 | 金额不符（金额或时间读不出） | 待付款单 | 提交付款凭证 | 不要急着再转；标明"链上核对的原转账"和"最近一次提交"（F4）；核对无误用同一编号再交；补转只在确认没到账之后 | 无条件再转、unchecked-tx |
| mismatch | 金额不符·地址/链/币种/早于付款单，没换版 | 金额不符（原因） | 待付款单 | 提交付款凭证 | 先核对；填错的改填那一笔；已到账的不要再转 | 同上 |
| short | 少付 | 金额不符（少付，已按差额生成补付单） | 历史 | 无 | 付补付单，这张不要再转 | 转账步骤 |
| superseded | 被新版本取代 | 已被新版本取代 | 历史 | 无 | 按新版本处理 | 转账步骤、地址标为收款地址 |
| overpaid | 多付 | 多付 | 历史 | 人工结清 | 线下追回，写原因点人工结清 | 转账步骤 |
| overpaid-settling | 多付，结清在途 | 多付（人工结清已提交） | 历史 | 无 | 等核验 | 转账步骤、再提交 |
| paid、settled | 已付、已人工结清 | 已付、已人工结清 | 历史 | 无 | — | 转账步骤 |
| void | 已作废 | 已作废（原因） | 历史 | 无 | 不要按这一版付款 | 转账步骤、地址标为收款地址 |

"进入了链上核对"的凭证 = 已核验、执行方已处理（`done` 或 `failed`）；没核验通过的只叫"最近一次提交"。付款历史里每条指令的编号写成"提交的交易编号"，卡片上付款单自己记的编号写成"链上核销的交易编号"。

**逐状态结论（卖出建议，plan 2.5、2.7、4.6、W-10、W-11）**：有效期取建议和担保指令两者较早的；确认核验通过、还没执行的，到期后 W-10 不再交出，trading 在同一个事务里写订单和记指令已执行，所以"到期时还没执行"可以说没有下单。

| 状态 | 显示 | 允许 | 说明 |
|---|---|---|---|
| open、later | 待确认、稍后再提醒 | 同意卖出、稍后、拒绝 | 不断言卖没卖出 |
| answer-submitted | 已提交「稍后」/「拒绝」 | 同意卖出 | 等后台处理 |
| confirm-submitted | 已提交，等待核验 | 无 | 核验前不要重复提交 |
| confirm-rejected | 核验没过的原因（动态码过期等） | 同意、稍后、拒绝 | 不会卖出，可重新确认 |
| confirm-failed | 执行失败（建确认被拒，建议还开着） | 同意、稍后、拒绝 | 没确认成功，不会据此下单 |
| confirm-lapsed | 上一次确认已失效 | 同意、稍后、拒绝 | 不显示"已核验""等待卖出"，有效期取建议自己的 |
| awaiting-sell | 已核验 · 等待卖出 | 无 | 两个期限都没到才有；不要重复提交 |
| lapsed | 已失效（确认过了有效期还没执行，没有卖出） | 无 | F2：建议先到期也只显示这一种 |
| ordered、order-unknown | 已失效 + 执行结果：已交给交易下单／订单状态不明 | 无 | 不断言卖没卖出，不叫人再提交 |
| filled、partial、zero-fill | 已失效 + 执行结果：全部成交／部分成交（剩余已撤单）／零成交，没有卖出 | 无 | 按订单终态与成交合计；部分成交后撤单而成交还没入账的按"已交给交易"说 |
| failed-known | 已失效 + 执行失败：表里的说明 | 无 | 表里都是下单前就拒绝的代码，可以说没有卖出 |
| failed-unknown | 已失效 + 执行失败：原因代码 | 无 | F3：说不清有没有下单，先核对订单、成交和持仓股数 |
| invalid | 已失效（已拒绝、已作废、已交给交易、已过有效期） | 无 | 不断言卖没卖出 |

"已失效"按 plan 4.6 `console:bound`"过期或已用的显示已失效"；已有执行结果的另起一行一直显示，不因到期隐藏（F2）。

**逐状态结论（指令历史，W-10）**：待核验、核验没过（只一行，不写执行结果）；已核验 + 等待卖出／等后台处理；卖出类到期未执行写"已失效"；已执行的卖出按上面的结果表，付款凭证只说"链上核对已处理，结果见这张付款单"，其余"已完成"；执行失败分认得的代码（说明）和认不出的（卖出类同 F3，付款类先核对原转账）；跳过写原因。

**测试**：`status-guide.test.ts` 逐个状态断言显示、允许操作、必须说到的引导，并跑表里声明的禁止检查；另有跨状态不变式（提现步骤只在可付款的单上、能交凭证的只在待付款单一栏、冻结/作废/取代的不标收款地址、已失效不出现等待卖出、原因不明和未到终态不断言卖没卖出），以及每类禁止检查本身的正反例。`review-r5.test.ts` 在 PGlite 上渲染真实页面，F1–F4 各一条回归。`review-r4`、`guards`、`review-r3`、`scenarios`、`payouts-page` 里原来直接用旧函数或旧文案的断言改为经状态表（r4 那条"原因认不出→没有卖出"的断言按 F3 改为"不说没有卖出"）。

- 跨板块提示（不是地基变更，写进交接）：trading 的卖出订单要写 `order_intents.proposal_id`，console 靠它显示成交；trading 记卖出指令已执行要和写订单同一个事务（console 据此认定"到期时还没执行 = 没下单"）；trading、follow 失败时的原因代码若要 console 说"没有卖出"，须是下单前就拒绝的，并在 `FAILED` 里补一行。follow 处理付款凭证后记 `done` 或 `failed`，console 把这两种认作"进入了链上核对"。
- F5–F8 按本轮要求不做。
- 撤回：删 `status-guide.ts`、`status-guide.test.ts`、`review-r5.test.ts`，其余改动文件改回 `75c1fbf`（恢复 `payout-hint.ts`、`command-status.ts`）。

## C22 PR #70 审查 r6 的修法（F1–F3 必修；下一批，第 4 次尝试）
回执：`independent-review` 运行 53096183326（被审提交 `a2e7a75`，第 6 轮，结论 `human`）。维护者在 PR #70 上的决定：console 推迟到下一批，下一批先处理 r6 F1–F3，并请审查者对付款页做一次整体复核。三条都先写成 `review-r6.test.ts` 的页面回归，在改之前 5 条全部失败。

| 项 | 修法 | 位置 |
|---|---|---|
| F1 单张付款单的凭证历史被全局 30 条挤掉 | 付款单页读全部付款指令来推断每张单的状态；30 条上限只用于页面下方的历史列表。同类检查：跟投人页（20）、卖出页（10）、暂停恢复页（10）的上限只用于历史列表，在途判断另读不限条数；卖出详情页按建议读全部 | `read.ts`、`app/payouts/page.tsx` |
| F2 执行前被拒的凭证被当成链上核对过 | 只有执行结果 `done` 算"链上核对过"。执行失败的说"不能确认是否经过链上核对，先在区块浏览器核对"；没过核验、被跳过的照旧说"没有进入链上核对"。没有任何 `done` 的凭证时不指认原转账，让发起人逐笔核对 | `status-guide.ts` |
| F3 较新的失败确认盖过还在途的有效确认 | 建议还没被担保时，先取仍在途、没过有效期的确认（已核验的取最早那条，其次待核验的），都没有才取最近一条。比它晚的已有结果的确认列在"这条建议上的其他确认"里 | `read.ts`、`app/sell/[id]/page.tsx` |

- `review-r4.test.ts` 有一条断言把"执行失败"写成"链上核对没有通过"，正是 F2 指出的无证据说法；改为断言"后台没有处理成功"和"不能确认是否经过链上核对"，其余检查不变。
- 交接改动（给 `follow`，替换 C21 的"记 `done` 或 `failed`"）：链上核对出结论的记 `done`（不论结论是已付还是金额不符）；核对前就拒绝、或没核对成的记 `failed`。console 只把 `done` 认作核对过。参考实现 `ref/follow` 现在就是这样。
- F4–F7 及历史建议项照回执记为 deferred，这轮不做。
- 撤回：按表中位置逐项改回；`review-r6.test.ts` 随之删掉。

## C23 PR #70 本轮复审的返修决定（第 4 次尝试）

审查对象 `5a2ee42`。F1–F3 都附了人工核对场景，回执按 `.ai/prompts/review-output.md` 给出 `human`。按计划 2.9、4.6、W-10、W-11 和 W-29，现有记录足以在 console 内修复。问卷 Q5、R5 和第四轮已把卖出确认与手动付款的权限定清。按 `.ai/prompts/predict-reply.md`，维护者看到这三处按现有规则纠正页面的做法，预期会答「照推荐」。本步 AI 代决，在 Mock 环境用合成数据复现，交下一步返修。

| 项 | 决定和理由 | 备选及取舍 |
|---|---|---|
| F1 付款指令历史 | 失败历史展示原因，并引导查看当前付款单。补转条件和步骤只从当前可付款版本的卡片显示。冻结单不能付款，换址后旧版本作废，历史失败记录不能把旧版本当成可付款单（计划 2.9）。 | 在历史里再查当前状态后显示补转条件，会让历史与卡片各自给付款指引。保留卡片一处。 |
| F2 待核验的卖出确认 | 仍有效的待核验确认显示建议与确认两者较早的期限。确认过期后显示「上一次确认已失效」，仅在建议仍可回答时恢复确认操作和建议自己的有效期。仍有效的在途确认照 C22 优先，已执行的结果继续可见。计划 4.6 `console:bound` 要求过期确认显示失效，W-10 排除过期确认，动态码有效性照 `console:totp-late` 按提交时间判断。 | 等后台核验后才显示过期，就会在等待期间隐藏可用的重新确认入口。页面按已有期限判断。 |
| F3 待核对的交易编号 | 付款单卡片按现有付款状态标注编号。`awaiting_chain` 的编号标为待链上核对。`paid`、少付、`overpaid`、`settled` 上已核销的编号继续标为链上核销。其他状态若留有编号，用中性标签。计划 2.9 要在核对后才显示已付，`tx-use.ts` 已区分核对中与核销。 | 统一用「交易编号」虽可避免误报，但会丢掉该笔款项是否已核销的对账信息。 |

- 回归证据由返修步骤补齐。用本模块已有的 PGlite 页面测试方式，先在旧行为上验证失败，再验证修复：冻结、作废的付款单各配一条已核验但执行失败的换址指令，检查历史说明与当前卡片，保留可付款卡片上补转前查原款的断言；有效建议分别配仍有效和已过期的待核验确认，断言显示期限、状态和确认操作；分别渲染带编号的核对中和已核销付款单，断言各自的标签。保留已有回归的保护意图及全部锁定验收。
- 撤回时按项撤回返修提交中的页面展示逻辑及对应新增回归。三个修法都使用现有字段，没有数据迁移或共享契约变更。记录决定的那一步只写了本节。
- 实现（返修步骤）：`status-guide.ts`（历史说明、`txLabel`、待核验确认的期限）、`app/payouts/page.tsx`；回归 `review-c23.test.ts`，改之前 7 条失败（其中 `awaiting_chain` 那条另因运行范围名带下划线，改名后才有效）。`status-guide.test.ts` 的"confirm-submitted"夹具原来没给确认有效期，按"读不出算已到期"（W-10）补上未到期的值，断言不变。本机 console 目录测试、typecheck、lint 通过；全量检查、CI 和复审由工作流接着做。

## C24 PR #70 本轮复审的返修决定（第 4 次尝试，第 2 轮）

审查对象 `744316e`。回执的 `human` 来自 F1、F2 的人工核对场景。计划 2.9「算账与付款」、4.6 `console:payout-mark`、4.8 `follow:payout-verify` 和 W-29 已规定发起人提交凭证、后台核销、少付按差额另生成补付单。问卷第四轮已经把提现和转账交给发起人。现有付款单与该单的凭证指令足够纠正提示。按 `.ai/prompts/predict-reply.md`，维护者预期会答「照推荐」。本步 AI 代决，下一步用 Mock 合成数据复现并实现。

| 项 | 决定和理由 | 备选及取舍 |
|---|---|---|
| F1 已核对的凭证与最近提交的凭证 | `status-guide.ts` 用中性的「最近完成链上核对的凭证」标 `verified` 且 `done` 的编号。另有较新的提交时，单列它的编号和已知状态。动态码被拒或指令被跳过只能说明这一提交没进入链上核对，提示发起人也核对该编号。执行失败且查链情况不明时明说不确定。用收款地址、链、USDC 合约、实到金额和时间判断转账是否对应付款单。W-29 的未核销付款单没有记下交易编号，指令处理状态也不能证明转账归属。 | 只显示最近的编号会丢掉旧凭证的核对记录。沿用「原转账」会把核对过和归属这张单混在一起。 |
| F2 原款有部分到账 | `unreadable`、其他未核销的 `mismatch` 和 `payable-retry` 共用同一条付款引导。查到适用于这张单的转账（含部分到账）就提交实际到账交易的编号。少付等后台按实到金额核销并生成补付单，再按补付单付差额。仍有转账或金额待核实就等核实结果。只有确认此前每笔可能对应这张单的转账都未给这张单付到任何金额，才保留按当前可付款单金额补转的条件。原句「没有按付款单到账」也涵盖少付，会使发起人照原金额再付。 | 删除所有补转提示也能规避歧义，但发起人确认分文未到后仍需知道怎么处理。明确零到账的条件，并保留已到账时提交凭证的路径。 |

- 回归先在旧行为上证实失败。沿用本模块 PGlite 的付款页测试。F1 用 `wrong-address` 的单配已核对的 A 和因动态码被拒的 B，断言 A 只标为已核对凭证，B 明确提示还要查链，页面不推断两笔款的归属。保留执行失败是否查链不明的回归。F2 用应付 100 USDC、首次核对 `unreadable`、合成到账 60 USDC 的场景，断言页面引导提交这笔到账凭证、等待核销和差额单，只有确认零到账才给原额补转提示。用 `short` 原单和 40 USDC 补付单夹具核对两张卡片各自的操作。同步检查 `mismatch` 和 `payable-retry` 的同一提示，更新旧文字断言及其检查条件，保留对误导补转和误标编号的覆盖。
- 撤回时按项撤回本次付款提示和对应回归。渲染使用 W-29 和已有凭证字段，返修范围在 console 内。锁定验收照常由 CI 跑，付款核销及生成补付单仍由 `follow` 按现有规则处理。记录决定的那一步只写了本节。
- 实现（返修步骤）：`status-guide.ts`（`CHECK_FIRST`、新的共用引导 `PAY_RULE`、`proofLines`，以及两类禁止检查：补转的前提改为"零到账"；不许断言某编号是或不是原转账）。回归 `review-c24.test.ts`，改之前 4 条失败（`short` 加补付单那条原本就通过）。`review-r4`、`r5`、`r6`、`c23`、`status-guide` 测试里绑着旧措辞的断言同步改写，旧的"原款没有按付款单到账"现在是禁止检查的反例。本机 console 目录测试、typecheck、lint 通过；全量检查、CI 和复审由工作流接着做。

## 需要地基变更
- ~~`console:status` 的定位勘误~~：已由 #74 合入，卡点解除（C15）。
- ~~W-03 恢复时核对暂停快照~~：已由地基修订 5（#69）合入，本板块的重复核对已删（C17 F7）。
- 建议（PR #68 审查 F8，P3）：在 `src/components/ui/` 加单选组件，加好后替换 `AssignTransferForm` 里的原生单选框，保留单选角色和可访问名称。
- 建议（r3，C19）：`runTransaction`／`withViewer` 加一个只读 repeatable read 选项（`begin isolation level repeatable read read only`，隔离级别写在 `begin` 里，绑定身份、槽位的查询照旧在后）。有了它，页面读取直接用同一快照，`snapshot.ts#consistentRead` 可以换掉。不阻塞本板块。
- 需要（r3，C19 F3）：在 `ci.yml` 设了 `TEST_POSTGRES_URL` 的那一步点名一个 console 的双连接用例文件（例如 `src/features/console/lock-concurrency.test.ts`），让"两路并发处理同一条过期记录不死锁、不重复执行"在 PostgreSQL 上实跑。守卫 r13-F2 要求每个只在 PostgreSQL 上跑的文件都被点名，所以这个文件要等 `ci.yml` 改好后再由本板块加。本轮以 PGlite 上的锁次序与幂等用例代替，不阻塞本板块。

## 进度
- 第 1 阶段（完成）：从归档标签 `archive/f1b1/console/attempt-2`（`6a1ef68`）取回第 2 次尝试的成果。
- 第 2 阶段（完成）：修 F2–F5，打开交付开关；新增 `route.test.ts`、`home-page.test.ts`，补 `tx-use`、`guards` 的跨链与到期用例。
- 通过的检查：`verify` 的四项（typecheck、lint、全量 test、acceptance）、`secrets`、`build`。
- 第 3 阶段（完成）：CI 第一次真正跑本板块的锁定用例（运行 53027338823，提交 `241921b`）：18 条在桌面、手机都通过（36 次），`console:status` 两个视口都没过，原因见 C15，不是页面的问题。
- 第 4 阶段（完成）：只写卡点和人工单，没改代码。
- 第 5 阶段（完成）：勘误 #74、地基修订 5（#69）合入后同步（`263d327`）；CI 运行 53031277319 上 19 条在桌面、手机都通过；独立审查 r1 给出 F1–F3 必修。
- 第 6 阶段（完成）：按 C17 修 r1 的 F1–F3、F7，补 PGlite 回归（`7034f0c`）；CI 上 19 条在两个视口都通过，独立审查 r2 给出 F1–F3 必修。
- 第 7 阶段（完成）：按 C18 修 r2 的 F1–F3、F8，补 PGlite 回归（`367ba36`）；独立审查 r3 给出 F1–F4 必修。
- 第 8 阶段（完成）：按 C19 按类别修 r3 的 F1–F4 和同类问题，做 F9（`7168774`）；CI 运行 53085619136 上 19 条在两个视口都通过，独立审查 r4 给出 F1–F4 必修。
- 第 9 阶段（完成）：按 C20 修 r4 的 F1–F4、F11，补 PGlite 回归（`75c1fbf`）；审查 r5 的离线报告里 19 条在两个视口都通过，独立审查 r5 给出 F1–F4 必修。
- 第 10 阶段（本次，返修第 5 轮）：按 C21 把付款页、卖出页和指令历史的状态与提示收成一张表，修 r5 的 F1–F4、F9，整表写成测试并补 PGlite 回归；全量 `install --frozen-lockfile` 与 `verify` 通过后提交，等推送、CI 重跑与复审。
- 第 11 阶段（完成，第 4 次尝试）：同步 `integration`（`6d1fa08`），按 C22 修 r6 的 F1–F3，补 PGlite 回归。本机全量 `verify` 通过（138 个测试文件、2062 条通过，10 条跳过）；19 条锁定用例的两视口实跑、CI 和复审由工作流接着做。
- 卡点：无。`console:status` 的勘误 #74 已合入、已同步，不再是卡点（C15）。"需要地基变更"里 r3 的两项都不阻塞本板块。

### 卡点核对（PR #70，被测提交 `241921b`；已解除：#74 合入后，`263d327` 上 19 条在两个视口都通过）
- 停在哪：`e2e` 为红，只差 `console:status` 一条（桌面、手机各一次，重试后仍失败）；`verify`、`guard`、`release-preview`、Vercel 都是绿。这次尝试还没做独立审查。
- 不是基础设施红：`classify-failure.mjs --show 70 241921b…` 输出 `content`（检查 `e2e`，运行 53027338823，原因码 `no-match`）；本地较新的两个提交只改了本文件，输出 `none`。没有 `local/judge/*/stop.md`。
- 已试过的办法：核对 CI 报告里的页面快照，"停买"已经显示；用同样结构的最小页面和真实首页各数过一次元素，原写法 0 个，补丁后数目都对（见 C15）。没有改锁定文件，也没有为它改页面。
- 同类写法只有这一处：锁定用例里其余 5 处 `has` 都从 `page` 开始找，不受影响。
- 勘误 PR 自己的 CI 证明不了补丁有效：`integration` 上 console 的交付开关还是 `false`，这 19 条会跳过。要等 console 同步后重跑才算数；C15 的本机核对也不是完整运行，这条用例后面的断言仍可能暴露别的问题。
- 与地基修订 5（PR #69）互不依赖：两者改的文件不重叠，谁先合都行。

## 人工单（已结，不再待决定）
- 原来的事项：要不要另开勘误 PR，修正 `console:status` 的定位写法（C15、C16）。
- 结果：勘误 #74 已合入 `integration`（`7f4bda2`），本分支已同步（`263d327`），19 条锁定用例在桌面、手机都通过。没有待维护者决定的事项。原文的证据、恢复条件、撤销办法见 git 历史（`367ba36` 及之前本文件的这一节）。

## PR #70 描述（交接用；推送时照这一节更新 PR 正文）
> 审查 r5 F9：离线材料里的 PR 正文还是旧版，仍把已合入的 #74 写成待维护者决定。本会话不推送、不改 PR；推送的会话按下面这一节整段替换 PR 正文。

- 完成内容：console 板块的状态页、卖出确认、主动卖出、暂停与恢复、跟投人、付款单各页与 W-36 `POST /api/commands`，`console.commands` 核验与执行、`console.codes-cleanup`；交付开关打开。审查 r1（C17）、r2（C18）、r3（C19）、r4（C20）、r5（C21）、r6（C22）的必修都已修，并有 PGlite 回归。本轮复审（C23）：付款指令历史不给补转指引；待核验的卖出确认按实际期限显示；待链上核对的交易编号单独标注。第二轮复审（C24）：核对过的凭证和最近提交的凭证分开写、不推断归属；部分到账先提交实际到账的编号，只有确认零到账才提示按原额补转。请审查者对付款单页做一次整体复核（每张单的状态、地址标签、表单、引导从哪些记录推出来），而不只复查 r6 的三处。r6：付款单状态按该单的全部凭证推断；只有链上核对完（`done`）的编号才称作原转账；较新的失败确认不盖过还在途的有效确认。r5：付款单、卖出建议、指令历史的状态文字、允许操作、下一步和禁止的引导收进一张表（`status-guide.ts`），页面只从表取，整表写成测试；冻结、核对中的付款单单列一栏、不给转账步骤；卖出建议只显示一种状态，已有执行结果到期后照样显示，成交按订单与成交记录显示；原因认不出的卖出失败不断言没有卖出；只把链上核对过的交易编号称作原转账。r4：付款单页读不出或判断不了时先提示核对原转账，确认原款没到账才提示补转；名单与登记不再带登录邮箱，按跟投人编号关联；指令历史分开显示核验状态和执行结果，执行失败写明能照着做的原因；撤销批准的 Privy 编号从名单记录生成。
- 决策：见本文件 C0–C24。
- 需要地基变更：两项建议，都不阻塞。① 只读 repeatable read 事务选项，可换掉 `consistentRead`；② 在 `ci.yml` 点名一个 console 的双连接并发用例文件（守卫 r13-F2）。共用单选组件仍是建议。
- 卡点：无。`console:status` 的勘误 #74 已合入 `integration`（`7f4bda2`）并同步（`263d327`），已结案，不是待维护者决定的事项（见"人工单"）。验收：`7168774` 在 CI 运行 53085619136 上、`75c1fbf` 在审查 r5 的离线报告里，19 条锁定用例都在桌面、手机各通过一次；`a2e7a75` 在 PR 的 `e2e` 检查上通过；本提交等 CI 重跑与复审。
- 交接（给 `follow`）：执行付款单指令前复核 `payoutVersion`、没被换版、状态仍合这种指令；收"凭证没核销的 `mismatch`"的更正凭证（C18）；执行付款凭证前再确认这个交易编号没被别的付款单核销，撞唯一索引 `payouts_tx_applied_once` 时记失败；执行撤销批准前用 `revocationCheck` 加锁再查（C19）；撤销指令的 `payload.privyUserId` 由 console 从名单记录生成，与 `target` 是同一个人（C20）。执行失败的原因代码写简短英文代码，console 对常见的给说明（C20）；链上核对出结论记 `done`，核对前拒绝或没核对成记 `failed`，console 只把 `done` 认作核对过（C22）。
- 交接（给 `trading`，C21）：卖出订单写 `order_intents.proposal_id`，console 按它显示全部成交、部分成交、零成交；记卖出指令已执行和写订单在同一个事务；失败原因代码只有下单前就拒绝的才能让 console 说"没有卖出"，用了新代码请在 `status-guide.ts#FAILED` 补一行，认不出的 console 只说"说不清有没有下单"。
