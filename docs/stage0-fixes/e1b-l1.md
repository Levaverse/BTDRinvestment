# E1b 返修 · l1：共享契约与适配器

分支 `stage0-e1b/l1`（从 stage-0 头切出，草稿 PR #17 的 base）。审计清单：E1b `contract-gaps.md`。本线只追加：新增文件、导出、配置、接线文字和单元测试；已有导出的签名和语义都不变，没有新迁移，没有改锁定验收、夹具、场景。

## 怎么核对的

- **先证明缺口存在**：每组新用例先在本线改动之前的代码上跑（把改过的源文件换回 `HEAD` 版本，新文件暂时移走），全部失败：
  - `contracts/e1b-l1.test.ts`：整份失败，`Cannot find module './confirm-quote'`。其余新导出（`readCompleteWithBodies`、`factsForRules`、`latestScanCovering`、`voidAndReask`、`reminderCandidates`、`latestDecision`、`decisionsInMonth`、`CommandSubmission`、`followerProjectionTx`、`followerFunding`、`claimCandidates`）在旧代码里也都没有。
  - `notify/e1b-l1.test.ts`：`Cannot find module './recipient'`；`policy/deposit.test.ts`：`Cannot find module './deposit'`。
  - `ledger/holder-ledger-share.test.ts`：3 条都失败，`shareProfit is not a function`。
  - `adapters/chain/tx-lookup.test.ts`：4 条都失败，`chain.transferByHash is not a function`。
  - `adapters/exchange/withdraw.test.ts`：失败，`withdrawEnable` 读不出（旧 `NetworkConfig` 没有这个字段，`withdrawReadiness` 也不存在）。
- **再证明补上了**：换回新代码，新用例 29 条全过（contracts 13 条，其中含 1 条 `createProposal` 回归；ledger 3、notify 2、exchange 4、policy 3、chain 4）。
- **回归**：范围内的全部单元测试都跑了，`corepack pnpm vitest run src/lib/adapters src/lib/auth src/lib/contracts src/lib/follow src/lib/ledger src/lib/money src/lib/notify src/lib/policy src/lib/state --maxWorkers=1`：29 个文件、521 条全过。
- **没跑的**：按要求没跑 typecheck、lint、build、verify 和 e2e。类型改为人工核对：
  - `NetworkConfig` 只有 `parseDepositConfig` 一处在构造，`ChainAdapter` 只有 `createChain` 一处在实现，所以新增的必填字段和方法没有别的实现要跟着改；
  - 新代码用到的辅助函数都核对了签名，包括 `rpc`、`checkChain`、`hexToNumber`、`hexToUsdc`、`apply`、`ProposalRejected`、`withViewer`、`Binding`、`effectiveMode`、`FOLLOWER_TEMPLATE`、`SellProposalSchema.shape`；
  - 用脚本查过，改动文件里没有没用到的导入；
  - `latestScanCovering` 原来在闭包里改 `worst`，TypeScript 的类型收窄在这种写法下容易出错，改成了普通循环。

## 逐条

| 条目 | 结论 | 改了哪些文件 | 新增或改动的用例 | 提交 |
|---|---|---|---|---|
| G-g6-01 | 已补 | `src/lib/contracts/disclosure.ts`（`readCompleteWithBodies`、`DisclosureWithBodiesSchema`）；`docs/wiring.md`（事实键 `shares_outstanding_prior_year`，单位 `shares`；契约补充·W-06） | `contracts/e1b-l1.test.ts`："G-g6-01/G-g7-03 readCompleteWithBodies：读全的披露连正文原样返回；没读全、缺正文、别的运行范围、别的编号都不返回"（在 `test_worker` 身份下跑） | 84232b8、757b3cc |
| G-g6-02 到 G-g6-09 | 已补（共用 G-g6-01 的正文出口，没有另外的缺口） | 同 G-g6-01；契约补充·W-06 写明消费者是 `facts.extract`，这些用例都走它 | 同上 | 84232b8、757b3cc |
| G-g7-03 | 已补（和 G-g6-01 是同一个缺口） | `src/lib/contracts/disclosure.ts` | 同上 | 84232b8 |
| G-g4-03 | 已补 | `src/lib/contracts/fact.ts`（`factsForRules`、`RuleFactSchema`；`confirmedFacts` 不变） | "G-g4-03 factsForRules：返回全部状态与依据，待核实能和缺项区分；confirmedFacts 不变" | 84232b8 |
| G-g4-04 | 已补 | `src/lib/contracts/fact.ts`（`filedAt` 取同范围的 `disclosures.filed_at`；`cutoff` 之后公布的、发布时间不明的不返回；`cutoff` 写法不对抛错）。只需要披露头，不要求附件读全 | "G-g4-04 factsForRules 的 cutoff：同一期间两份披露，只读到截止前已公布的；发布时间不明的在截止时不读；cutoff 写法不对抛错" | 84232b8 |
| G-g1-02 | 已补 | `src/lib/contracts/scan-receipt.ts`（`latestScanCovering`；直接读 `disclosures`，没读全的新披露也拦下；新增原因 `new-disclosure`、`disclosure-undated`、`disclosure-unread`） | "G-g1-02 latestScanCovering：回执在有效期内但之后出现新披露（正文没读全也算）时不可用；没有新披露时与 latestScan 相同" | 84232b8 |
| G-g1-03 | 已补 | `src/lib/contracts/sell-proposal.ts`（`voidAndReask`：一个保存点内作废旧建议，再经 `createProposal` 写同档、同股数、同理由的 `open` 建议；失败整笔撤回；旧建议的 `produced_by` 不改） | "G-g1-03 voidAndReask：已确认的建议改为 void，同档同股数同理由写一条 open（由调用方任务写入）；不是已确认的拒绝、什么都不改；新建议被拒时整笔撤回"；回归用例 "createProposal 原有行为不变（回归）：规则建议照常写 open" | 7673d32 |
| G-g5-02 | 已补 | `src/lib/contracts/sell-proposal.ts`（`reminderCandidates`） | "G-g5-02 reminderCandidates：列出 open、later 且没过期的建议，带生成时间、暂缓截止；拒绝的不列" | 7673d32 |
| G-g3-01 | 已补 | `src/lib/contracts/decision.ts`（`latestDecision`）；`src/lib/notify/outbox.ts`（`statusIssues`，`heartbeat-failed` 通知还没投递也算） | "G-g3-01/G-g5-01 latestDecision、decisionsInMonth：不论结论读最近一条，带逐条依据；按日期上限、报告月份筛；别的运行和月份不混进来"；`notify/e1b-l1.test.ts`："G-g3-01 statusIssues：心跳送达失败的状态级通知仍待投递也列出；超期与送达失败分别列；别的运行不混进来；一般通知不列" | 7673d32、69c323f |
| G-g5-01 | 已补 | `src/lib/contracts/decision.ts`（`latestDecision` 的 `month`、`decisionsInMonth`） | 同 G-g3-01 的决策用例 | 7673d32 |
| G-g5-03 | 已补 | 新增 `src/lib/notify/recipient.ts`（`resolveRecipient`、`MOCK_OWNER_ADDRESS`） | "G-g5-03 resolveRecipient：Mock 下 owner 解析成固定的合成收件人、不读 NOTIFY_TO；真实发信用 NOTIFY_TO，缺了记明确失败的原因；只有到账模板接受跟投人邮箱" | 69c323f |
| G-g3-02 | 已补（契约）；入口实现归 `console` | `src/lib/contracts/command.ts`（`CODE_FREE_KINDS`、`needsCode`、`CommandSubmission`） | "G-g3-02 CommandSubmission：later、reject、pause 不带码才合格（带了拒绝）；其余种类缺码拒绝" | 53dabe9 |
| G-g3-03 | 部分补（照推荐）：读取契约和价格下限已补；写报价的 runner 任务和 `console-sell` 的合成报价行要别的线做 | 新增 `src/lib/contracts/confirm-quote.ts`（`latestConfirmQuote`、`confirmPriceFloor`、`CONFIRM_QUOTE_MAX_AGE_SECONDS`）。报价放在 `job_runs.details.confirmQuote`，不新建表 | "G-g3-03 latestConfirmQuote：读同范围最近一条成功任务记录里的确认报价，按采集时刻判新鲜；价格下限 = 确认价 × 0.98 向上到分" | 53dabe9 |
| G-g2-03 | 已补 | `src/lib/contracts/follow.ts`（`followerProjectionTx`、`FollowerProjectionSchema`）；`src/lib/auth/session.ts`（`readFollowerProjection`，`system` 身份只读）。`follow_locks` 的策略不放宽 | "G-g2-03 followerProjectionTx：跟投人会话直接读 follow_locks 读不到；投影只给本人的本金与份额、锁状态，没有别人的" | e0045cd |
| G-g3-04 | 部分补（按要求只做读取导出那一半，照推荐） | `src/lib/contracts/follow.ts`（`followerFunding`：`creditedPrincipal`、`everRegistered`、`revocable`） | "G-g3-04 followerFunding：已计入本金和是否登记过；从未登记的可撤销，登记过但还没计入本金的不可撤销" | e0045cd |
| G-g3-05 | 已补 | `src/lib/contracts/follow.ts`（`claimCandidates`、`isCandidate`、`ClaimCandidateSchema`） | "G-g3-05 claimCandidates：读出待核实登记的两笔候选（按区块时间排）；不是待核实、候选读不出、别的范围都不可用；isCandidate 只认这条登记的候选" | e0045cd |
| G-g2-06 | 已补 | `src/lib/ledger/holder-ledger.ts`（`shareProfit`：跟投人应付记 `settle`，发起人可用记 `credit`，关联单号 `profit-share:<赎回编号>`，同一个事务） | `ledger/holder-ledger-share.test.ts` 共 3 条："盈利：A 名下 650.00、本金 500.00 → 发起人得 30.00，A 合计 620.00、发起人可用 1030.00；重复执行不重复分成"；"亏损：分成为 0，什么都不写；舍入：619.005 的零头 0.005 留在 A 名下"；"A 的应付不够、或发起人没开户：整笔拒绝，两边都不写；不能从发起人名下分给发起人" | 692be44 |
| G-g2-05 | 已补 | `src/lib/adapters/chain/index.ts`（`ChainAdapter#transferByHash`、`TxLookup`、`TxTransferLog`）；`usdcTransfersTo` 不变 | `adapters/chain/tx-lookup.test.ts` 共 4 条："读出实际的链编号、收款方、合约、金额、区块时间与是否最终确认"；"收款方不对、币种不对都原样交出实际值（调用方据此判 wrong-address、wrong-token）；没最终确认、交易失败也标明"；"这条链上没有这笔交易：found = false（在别的链上查得到时，调用方判 wrong-chain）"；"读不清就不可用：链编号不对、回执交易编号或块号对不上、区块时间读不出、日志缺字段、交易编号写法不对" | 48a2536 |
| G-g2-07 | 部分补（照推荐）：判定契约已补，单测用合成响应分别覆盖两个条件；场景的 Mock 响应在 `e2e/fixtures`，不在本线范围 | `src/lib/adapters/exchange/parse.ts`（`NetworkConfig.withdrawEnable`、`withdrawReadiness`） | `adapters/exchange/withdraw.test.ts` 共 4 条："读出 withdrawEnable：只认布尔值，缺或别的写法为 null"；"还没交割（可用余额不够应付加提现费）：not-settled，不论能不能提现"；"余额够、但这条链不能提现（false 或没写）：not-withdrawable——只看余额的实现会在这里生成付款单"；"两条都满足才 ready；恰好等于应付加提现费也算够；读不到余额或这条链的设置：unreadable" | 48a2536 |
| G-g2-04 | 已补（照推荐） | 新增 `src/lib/policy/deposit.ts`、`deposit-destinations.v1.json`（live：Base、Arbitrum，全零地址、`v10Confirmed: false`）、`deposit-destinations.e2e.json`（两条链都是场景里已有的合成目的地 `0x…b2`，`v10Confirmed: true`）；`docs/wiring.md` 契约补充·W-25 | `policy/deposit.test.ts` 共 3 条："e2e- 范围：按链读合成目的地；场景的成功充值对得上，发起人钱包地址对不上"；"目的地错误、网络不对、缺地址：都对不上（调用方记待核实）"；"live：V-10 没确认、地址全零时不核对入账；配置里没有这条链也是 null" | 5b9e8bd、757b3cc |

`docs/wiring.md`："事实键"表末尾追加 1 行；"契约补充"一节末尾追加本线的一组条目，覆盖 W-04、W-06、W-07、W-08、W-11、W-15、W-18、W-20、W-21、W-23、W-24、W-25、W-31、W-33、W-36 和"确认报价"。其余段落没有改写，也没有调整顺序。提交 757b3cc。

## 小决定（可撤回）

1. **新出口记在"契约补充"，不进接线表。** 接线表的每一行都会被 `.ai/bin/required-tests.mjs` 和 `e2e/support/required-tests.json` 里消费者用例的 `contracts` 互相核对。本线改不了那份 json，硬加表行会让守卫报不一致，所以每个出口都写成"契约补充"里的一条。撤回办法：别的线补好 `contracts` 之后，把这些条目搬成表行。
2. **分成不加新的变动种类。** 迁移的检查约束只认 7 种变动，本线又不能加迁移，所以跟投人一侧记 `settle`、发起人一侧记 `credit`，关联单号都是 `profit-share:<赎回编号>`。核对过：`settle` 只有 `closeReservation` 在读，而它按关联单号查，不会把分成误当成预留结算。撤回办法：以后用迁移加一个 `profit_share` 种类，再改 `shareProfit` 的种类参数。
3. **确认报价放在 `job_runs.details.confirmQuote`。** 行情的正式表归 prices，地基不建；本线不加迁移。撤回办法：prices 的表交付后，`latestConfirmQuote` 改读那张表，返回形状不变。
4. **live 的充值目的地先用全零、未确认的占位。** 发起人完成 V-10 核对之前，`depositDestinationFor("live", …)` 返回 null，"已转入子账户"一律按待核实处理，不入账。V-10 之后由发起人填入真实地址，并把 `v10Confirmed` 改为 `true`。

## 顺带补的（举一反三）

- `latestScanCovering`：除了"有新披露"，也拦下"发布时间不明、又不是回执记下的最新那一份"和"在扫描之前发布、却没读全或在回执的未读清单里"。
- `factsForRules`：带上 `reason`，让"待核实"的依据能写出原因；`cutoff` 写法不对时抛错，不当作"不限"处理。
- `claimCandidates`：一条候选读不出就整条登记都不给，不给半份让人选。另加 `isCandidate`，供 console 的提交接口和 follow 的执行核对所选交易编号。
- `transferByHash`：交易编号写法、链编号、回执的交易编号与块号、区块时间、日志字段都严格核对，口径和 `usdcTransfersTo` 相同。
- `shareProfit`：两边只记了一边时，判账本不一致（`review-mismatch`），不自动补记；不许从发起人名下分给发起人。
- `voidAndReask`：作废旧建议时保留它原来的 `produced_by`，来源记录不被改写。

## 需要别的线配合

| 文件 | 要做什么 | 为什么 |
|---|---|---|
| `e2e/support/required-tests.json` | 如果要把契约补充里的新出口登成接线表的新行，先给对应消费者用例的 `contracts` 补上编号，再改 `docs/wiring.md` 的表 | 守卫要求表行和 `contracts` 互相对得上（小决定第 1 条） |
| `e2e/fixtures/scenarios/follow-payout-sheet.json`、`follow-settlement.json`、`trading-follow-chain.json` | 交易所 Mock 的 `networkList` 每条链加 `"withdrawEnable": true`；`follow-payout-sheet` 另加一个反例变体：余额已经够，但 `withdrawEnable: false` | 现有夹具没写这个字段，`withdrawReadiness` 会把正常路径判成 `not-withdrawable`；审计要求覆盖"余额够但不能提现"（G-g2-07） |
| `e2e/fixtures/scenarios/console-sell.json`（或它的父场景） | 预置一行 `job_runs`：`produced_by = fixture`，`status = ok`，`details.confirmQuote = { price, capturedAt, source }`；`capturedAt` 距步骤时钟不超过 120 秒 | 主动卖出要读这条确认报价（G-g3-03） |
| `e2e/fixtures/scenarios/console-followers.json`（或新的批准与撤销专用场景） | 让 B 从未登记（没有 `follow_claims`）；保留一个"已登记、还没计入本金"的人作对照 | 计划 2.9 只许撤销从没登记过的人；现在的 B 有三条登记（G-g3-04 的场景那一半） |
| `trading` | 下单前改用 `latestScanCovering`；`trading.sell` 在参考价低于确认价 98% 时调用 `voidAndReask`；`trading.reconcile` 每轮把带采集时刻的参考价写进 `details.confirmQuote` | G-g1-02、G-g1-03、G-g3-03 |
| `facts` | `facts.extract` 改用 `readCompleteWithBodies` 读正文；按 `shares_outstanding_prior_year` 写上一年同期股数 | G-g6-01 到 G-g6-09、G-g7-03 |
| `rules` | 改用 `factsForRules`（回放、事件前收盘价、红线新旧依据都传 `cutoff`） | G-g4-03、G-g4-04 |
| `console` | 状态页用 `latestDecision` 和 `statusIssues`；`POST /api/commands` 用 `CommandSubmission`，免码的三种指令不写 `command_secrets`；主动卖出用 `latestConfirmQuote` 和 `confirmPriceFloor`；跟投人页用 `followerFunding`、`claimCandidates` 和 `isCandidate` | G-g3-01 到 G-g3-05 |
| `notify` | 投递前用 `resolveRecipient` 解析收件人；提醒用 `reminderCandidates`；月报用 `latestDecision` 或 `decisionsInMonth` | G-g5-01 到 G-g5-03 |
| `follow` | 跟投人页和 `GET /api/follow/me` 用 `readFollowerProjection`；"已转入子账户"的核对用 `depositDestinationFor` 和 `matchesDestination`；赎回结算用 `shareProfit`；生成付款单前用 `withdrawReadiness`；付款凭证和人工归属的核对用 `transferByHash` | G-g2-03 到 G-g2-07 |
| 发起人（V-10） | 在真实账户上确认两件事：`usdcFree` 是否就是"已交割"，`withdrawEnable` 是否就是"能提现"；再把真实的子账户充值目的地填进 `src/lib/policy/deposit-destinations.v1.json`，并把 `v10Confirmed` 改为 `true` | 在那之前 live 不核对入账，取值口径以合成样例为准 |
| 以后的迁移（可选） | 给 `holder_ledger_moves.kind` 加一个 `profit_share` 种类 | 让分成流水更好认；不加也不影响正确性（小决定第 2 条） |
