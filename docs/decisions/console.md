# console 板块的小决定

每条写：决定、理由、撤回办法。依据的节号见 `docs/plan.md`。

## C0 起点
- 决定：以 E1c 参考实现 `ref/console`（4eb569e）为起点，搬到当前地基（main 8c246c3）上，按现在的锁定用例和接线契约改。
- 撤回：本分支不合并即可。

## C1 网页按钮都经 W-36 `POST /api/commands`
- 决定：页面上的提交都是客户端表单，`fetch` 以 `application/json` 发到 `/api/commands`（W-36，成功 202），成功后 `router.refresh()`，由服务端从数据库读出这条指令的状态显示"已提交，等待核验""已核验"。拒绝时表单里显示原因（只给原因代码对应的一句话，不回显内容和动态码）。一个表单在请求返回之前不发第二条，成功之后改了动态码才再允许提交（防连点、防同码再发）。E1c 参考实现的原生表单入口 `/api/commands/form` 去掉。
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

## C7 人工结清的理由预填
- 决定：结清表单的理由预填"多付部分已由跟投人线下退回"，可以改，不能为空。
- 撤回：删掉 `SettleForm` 的默认值。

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

## C12 PR #61 第 1 轮审查的处理决定

- 决定 `must_human`。审查的 `VERDICT: human` 来自对 `5ac1e02` 的人工核对。F4 需要另开 B 类地基修订（手册 3.1c、B.4），同步保护范围内的付款验收和名称表。维护者需要决定现在安排这项修订，还是推迟 Console 交付。
- 理由。计划 2.9 要求发起人写明人工结清原因。`src/features/console/ui/forms.tsx:465` 的默认值会替发起人声称对方已在线下退回多付金额。提交入口已要求非空原因。`e2e/acceptance/console.spec.ts:506–517` 只填动态码就等待 202，并检查指令核验通过。去掉默认值后，这条用例缺一个必填操作。它涉及改变测试步骤，超出 `spec_suspect` 允许的定位、名称空白标点和舍入三类。证据来自代码与用例核对，浏览器尚未验证该修订。
- 推荐方案。在独立地基修订中为结清原因补登记名称。让 `console:payout-mark` 先填动态码，断言原因空白时仍不可提交，再填合成原因，保留现有 202、付款单绑定和动态码核验断言，并核对指令保存了所填原因。业务意图沿用计划 2.9。地基修订经独立严格审查后，Console 移除 C7 的默认值、要求发起人填写原因，并在同一待交付提交上用 Mock 跑桌面和手机两套锁定用例。当前交付开关为 `false`，审查记录的两个视口各跳过 19 条（F8）。
- 预判与备选。维护者很可能选择按计划补上必填原因。该答复解决推荐方案的选择，启动独立修订仍超出本任务权限。若本批暂缓，保留 Console 草稿，其余无依赖板块可继续。日后可以重新安排修订，获放行后续做本板块。

### 续做时可在 Console 范围内处理的审查项

| 项 | 已核对的依据和返修方向 |
|---|---|
| F1 | 按计划 2.9 Q12 展示和复制付款单已经算好的金额，保留 `619.005000` 的数值精度。两位小数恰好足够的夹具金额仍可显示成 `619.00`。 |
| F2 | W-21 的 `voidAndReask` 留空价格下限，W-11 的 `answerProposal` 已支持以经过核验的指令补齐空下限。页面可按有效报价显示候选下限；提交时由服务端复核，并在报价变化导致所见下限失效时要求重新确认。 |
| F3 | W-29 以付款单占用的交易编号判定已使用。未核销的失败凭证可用于正确的付款单；还在处理的凭证用单独的待处理状态提示。 |
| F5 | 计划 4.6 要求测试报告里只有动态码状态。遮罩输入并在请求被拒后清空，复核现有的 `textbox` 角色和「动态码」名称，覆盖浏览器截图。 |
| F6 | 依计划 1.5、4.6，提交恢复前用 W-03 的 `readSystemState` 核对页面所见暂停原因和红线的快照；变化时拒绝提交并要求刷新。W-03 的 `transition` 仍是执行入口，其核对使用提交时间与 `pauseSeenAt` 的较晚者，返修时要单测页面加载至提交间新增红线的情形。若要求进一步修改 W-03 的共享执行语义，另报地基修订。 |
| F7 | 在 JSON 解析前检查请求体大小，入队前限制账号提交速率，复核紧急暂停仍能提交。 |

## 进度
- 第 1 阶段（已完成，wip 1f491d1）：搬入 E1c 参考实现，改为经 W-36 JSON 提交，接上 `withSessionWrite`、`latestConfirmQuote`（规则建议确认）、`revocationCheck`、`assignmentPath`、`proposalByCommand`、`readSystemState`。
- 第 2 阶段（已完成）：补 `execute.test.ts`（7 条：同意卖出绑定报价与有效期、报价过期拒绝、稍后与拒绝、主动卖出由 console.commands 建确认且重跑不重复、恢复记已知晓红线、两个中断点整体回滚、同码两条只一条有效）。`corepack pnpm verify` 全绿（单元测试 111 个文件 1766 条通过）；`corepack pnpm secrets` 通过。
- 没做的：本机跑不了锁定用例（C11），19 条锁定用例两段都还没在两个视口实跑过；交付开关保持 `false`。
- 下一步：由 CI 按段跑 `console` 的锁定用例；失败按报告修。
- 第 1 轮审查（需要你决定）：`5ac1e02` 的 verify 与 CI 步骤通过，审查结论 `human`，提出 F1–F7（F1 为 P1），已逐条读代码核实（见 C12）。其中 F4 要改锁定用例 `console:payout-mark` 的步骤，超出本板块权限，也不属于 `spec_suspect`，按 needs-human 停下，现场保留在 `module/console`，没有改代码。

## 人工单

- 类别：B（锁定测试勘误 `locked-test-erratum`，连带 `e2e/support/labels.md` 名称表的地基修订 `foundation-repair`；不涉及 M、R、C、D 类和"必须你"清单，业务意图沿用计划 2.9）
- 待决定事项：现在要不要安排一项独立的 B 类地基修订，让 `console:payout-mark` 先断言原因留空时不能提交、再填写合成原因，并为"结清原因"补登记名称；还是把 Console 推迟到下一批
- 推荐：★ 现在安排这项 B 类修订（经另一模型家族按 `.ai/prompts/strict-review.md` 审查）；修订合进后，Console 删掉 C7 的默认理由、要求发起人自己填写，同时在 Console 范围内修 F1–F3、F5–F7（修法见 C12 的表），在同一待交付提交上用 Mock 跑桌面、手机两套锁定用例（其他选项：Console 推迟到下一批，现在就停；保留默认理由、不改锁定用例——不推荐，会替发起人声称对方已线下退回多付金额，违背计划 2.9）
- 证据：`local/review/console/latest.md`、`local/review/console/r1/`（被审提交 `5ac1e029df62fc1d0a033a740b9a149bd25c4607`，清单 standard，结论 human）；F4 `src/features/console/ui/forms.tsx:465` 的 `SettleForm` 默认值；`e2e/acceptance/console.spec.ts:506–517` 只填动态码就等 202；F1 `src/app/payouts/page.tsx:50` 把 `619.005000` 显示成 `619.00`；`classify-failure.mjs --show 61 5c8b1e1` 没有输出（不是基础设施红）；没有 `local/judge/*/stop.md`
- 最迟决定时间：没有外部截止时间；建议在本批收尾之前决定（2027-01-04 前），以免 Console 草稿与 `main` 拉开太远
- 暂缓时继续项：不依赖 Console 的其他板块照常进行；PR #61 保持草稿，不合并；交付开关 `e2e/acceptance/delivered/console.json` 保持 `false`
- 恢复条件：B 类修订经严格审查合进 `main` 后，你在 PR #61 上用 `node .ai/bin/approvals.mjs decide` 留下决定评论或把决定写进任务说明；然后在同一批里用 `ledger.sh redo console` 续做，从 `fix` 开始，范围是 F1–F7
- 撤销办法：返修只在 `module/console` 上追加提交，合进 `integration` 之前都不生效；不要哪一项就 `git revert` 对应提交（不改写历史）后重新审查；地基修订另成一个 PR，可单独 revert；也可以回到 `5ac1e02` 加本节这次提交的状态重新决定
