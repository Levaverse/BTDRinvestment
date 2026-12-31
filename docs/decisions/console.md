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
- 决定：console 搁置，PR #70 保持草稿。推荐由维护者安排单独的 `locked-test-erratum` PR，只应用 C15 第 21 行的补丁，按手册第 3.1c 节和附录 B.4 收齐勘误证据，经另一模型家族严格审查通过后，由维护者按高保障档放行。当前工作树没有本分支的 `local/review/*/latest.md`，PR #70 也没有审查回执。本次判断依据为 CI 报告、锁定用例和仓库规范。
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

## 需要地基变更
- ~~`console:status` 的定位勘误~~：已由 #74 合入，卡点解除（C15）。
- ~~W-03 恢复时核对暂停快照~~：已由地基修订 5（#69）合入，本板块的重复核对已删（C17 F7）。
- 建议（PR #68 审查 F8，P3）：在 `src/components/ui/` 加单选组件，加好后替换 `AssignTransferForm` 里的原生单选框，保留单选角色和可访问名称。

## 进度
- 第 1 阶段（完成）：从归档标签 `archive/f1b1/console/attempt-2`（`6a1ef68`）取回第 2 次尝试的成果。
- 第 2 阶段（完成）：修 F2–F5，打开交付开关；新增 `route.test.ts`、`home-page.test.ts`，补 `tx-use`、`guards` 的跨链与到期用例。
- 通过的检查：`verify` 的四项（typecheck、lint、全量 test、acceptance）、`secrets`、`build`。
- 第 3 阶段（完成）：CI 第一次真正跑本板块的锁定用例（运行 53027338823，提交 `241921b`）：18 条在桌面、手机都通过（36 次），`console:status` 两个视口都没过，原因见 C15，不是页面的问题。
- 第 4 阶段（完成）：只写卡点和人工单，没改代码。
- 第 5 阶段（完成）：勘误 #74、地基修订 5（#69）合入后同步（`263d327`）；CI 运行 53031277319 上 19 条在桌面、手机都通过；独立审查 r1 给出 F1–F3 必修。
- 第 6 阶段（完成）：按 C17 修 r1 的 F1–F3、F7，补 PGlite 回归（`7034f0c`）；CI 上 19 条在两个视口都通过，独立审查 r2 给出 F1–F3 必修。
- 第 7 阶段（本次）：按 C18 修 r2 的 F1–F3、F8，补 PGlite 回归；全量 `install --frozen-lockfile` 与 `verify` 通过后提交，等 CI 重跑与复审。
- 卡点：无。`console:status` 的勘误 #74 已合入、已同步，不再是卡点（C15）。

### 卡点核对（PR #70，被测提交 `241921b`；已解除：#74 合入后，`263d327` 上 19 条在两个视口都通过）
- 停在哪：`e2e` 为红，只差 `console:status` 一条（桌面、手机各一次，重试后仍失败）；`verify`、`guard`、`release-preview`、Vercel 都是绿。这次尝试还没做独立审查。
- 不是基础设施红：`classify-failure.mjs --show 70 241921b…` 输出 `content`（检查 `e2e`，运行 53027338823，原因码 `no-match`）；本地较新的两个提交只改了本文件，输出 `none`。没有 `local/judge/*/stop.md`。
- 已试过的办法：核对 CI 报告里的页面快照，"停买"已经显示；用同样结构的最小页面和真实首页各数过一次元素，原写法 0 个，补丁后数目都对（见 C15）。没有改锁定文件，也没有为它改页面。
- 同类写法只有这一处：锁定用例里其余 5 处 `has` 都从 `page` 开始找，不受影响。
- 勘误 PR 自己的 CI 证明不了补丁有效：`integration` 上 console 的交付开关还是 `false`，这 19 条会跳过。要等 console 同步后重跑才算数；C15 的本机核对也不是完整运行，这条用例后面的断言仍可能暴露别的问题。
- 与地基修订 5（PR #69）互不依赖：两者改的文件不重叠，谁先合都行。

## 人工单（已结：勘误 #74 已合入，console 已同步续做）

- 类别：B（锁定测试勘误 `locked-test-erratum`；高保障档要你点合并。不涉及花钱、真实资金、生产、新账号，也不改你在问卷或计划里的答案）
- 待决定事项：要不要现在另开一个只改一行的小 PR，修正首页验收用例的找法。页面已经正确显示"停买"，但用例要求在这一块里面再找一个整页容器，任何正常页面都通不过；这一行在锁定文件里，console 自己不能改
- 推荐：★ 现在开这个勘误 PR，只用 C15 的一行补丁，断言一条不动；由另一模型家族按更严清单审查通过后你点合并，再让 console 续做。其他选项：① 把勘误和 console 一起推迟到下一批（代价是 `follow`、`trading` 跟着等）。不推荐改页面去迁就用例，那要写出无效的页面结构
- 证据：运行 53027338823（提交 `241921b`）：console 19 条里 18 条在桌面、手机都通过，只有 `console:status` 失败；`e2e/acceptance/console.spec.ts:21` 和 `:72`；`docs/wiring.md`"状态页的块"；计划 4.6 与第 14 节名称表；本文件 C15（补丁与本机核对）、C16、"卡点核对"
- 最迟决定时间：没有查到外部截止时间。建议在本批停止派发（2027-01-01 01:09 UTC）之前；过了仍能续做，只是续做命令要加 `--extend-hours <1-12>`
- 暂缓时继续项：不依赖 console 的 `facts`、`rules` 可以照计划开发（`rules` 合入前仍要先合地基修订 5）；`follow`、`trading` 依赖 console，等待，不跳过；PR #70 保持草稿，不合并
- 恢复条件：勘误 PR（分支 `fix/foundation-<序号>`，目标 `integration`，正文带"## 勘误证据"六项）经严格审查后由你合入；你在 PR #70 上用 `node .ai/bin/approvals.mjs decide` 留下决定（没有这一步 `redo` 会拒绝）；然后停提交服务，运行 `bash .ai/bin/ledger.sh redo console --reason "<原因>"`，再启动服务。`redo` 会关掉 PR #70、删掉同名分支并打归档标签，新一次尝试从归档标签取回本次成果，带上勘误重跑 CI；19 条在桌面、手机都实际通过，并过独立审查，才能合并
- 撤销办法：勘误合入前关掉那个 PR 即可；合入后另开 PR 用 `git revert` 撤回，撤回后 console 回到等待状态。console 的改动合进 `integration` 之前都不生效；本次成果留在 `module/console`，`redo` 之后在归档标签里

## PR #70 描述（交接用；推送时照这一节更新 PR 正文）

- 完成内容：console 板块的状态页、卖出确认、主动卖出、暂停与恢复、跟投人、付款单各页与 W-36 `POST /api/commands`，`console.commands` 核验与执行、`console.codes-cleanup`；交付开关打开。审查 r1（C17）、r2（C18）的必修都已修，并有 PGlite 回归。
- 决策：见本文件 C0–C18。
- 需要地基变更：无（原有两项已由 #74、#69 合入；共用单选组件是建议，见上面"需要地基变更"）。
- 卡点：无。#74 已合入并同步，`console:status` 不再卡；只等 CI 在新提交上重跑与复审。
- 交接（给 `follow`）：付款单指令执行前复核 `payoutVersion`、未换版与状态，并收"凭证没核销的 `mismatch`"的更正凭证，见 C18"跨板块交接"。
