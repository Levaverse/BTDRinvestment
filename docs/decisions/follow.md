# follow 板块的决策记录

板块：`follow`（plan 4.8、2.9，CR-002 到 CR-005）。任务：`follow.commands`、`follow.claims`、`follow.lock`、`follow.redemptions`、`follow.payouts`（按这个顺序跑）。

## 进度

- 第一阶段（完成）：以 E1c 参考实现（本机分支 `ref/follow`，它在 E1c 跑过锁定用例、`counted=yes`）为起点，只取本板块可写路径里的文件，跟上当前地基：测试不再装 W-05 兼容表（`prices` 已交付正式的 `price_readings`）。
- 第二阶段（完成）：补上参考实现没做的 `follow.lock`：截止后最多等 1 个交易日、写本金快照改为已冻结；截止后才到的、冻结时还没转入的款各生成一张退款付款单。
- 第三阶段（完成）：赎回签名接上 Privy 签名专用钱包（生产与 `manual-test`）；Mock 登录仍由服务端代签。
- 通过的测试：`src/features/follow/scenarios.test.ts`（approve、claim-once、lock 的任务部分、moved-in、move-in 提醒、redeem-cash、passive、settlement、payout-sheet、payout-verify）、`src/features/follow/web.test.ts`（redeem-sign、redeem-once、claim 三个变体与指定归属、approved-view、receive-page、switch-off）、`src/lib/testing/follow-share-view.test.ts`；typecheck、lint 通过。
- 接下来：由工作流跑全量 `pnpm verify` 与 CI 的 e2e；`e2e/acceptance/delivered/follow.json` 仍是 `false`，见"卡点"。

## 卡点

- **`follow:lock` 的 `close` 一步要 `rules.decide`**（W-08）：这一步只跑 `rules.decide`，由它在写决策的事务里调用 `closeLockOnFirstMet`。本分支上 `rules` 还没交付（`src/features/rules/jobs.ts` 为空，调试接口回 `jobs-not-delivered:rules.decide`），所以这条锁定用例在 `rules` 合进来之前过不了。板块内的单元测试先手工截止，再跑后面的 `waiting`、`restart`、`freeze`、`again`，断言照锁定用例写。
- **交付开关**：锁定用例要在桌面、手机两个视口实际通过才能把 `delivered/follow.json` 改为 `true`。全量 e2e 只由 CI 跑，本会话没有跑，开关先不动，等 CI 的结果（以及上一条）。

## AI 代决（第一阶段到第三阶段）

- **以参考实现为起点**：`ref/follow` 只改了本板块的可写路径，已在 E1c 用锁定用例验证过（正例通过、反例被抓到）。从它开始，比重写一份更稳。它没做的、记成缺口的部分在下面各条补上或写明。可撤回：换实现只动本板块的文件。
- **冻结的期限**：截止时刻往后数 1 个交易日的同一美东时刻（截止日不是交易日时，从它之后的第一个交易日算起）。到期前如果截止前到达的款都已有结果（没有"已确认到账、还没转入"的，也没有截止前登记、还在查找的），就提前冻结，好让 `trading` 早点按快照下单（计划写的是"最多等 1 个交易日"）。
- **冻结不另起版本**：截止与冻结是同一个锁定，当前行从已截止改为已冻结、写上快照，`produced_by` 改为 `follow.lock`。版本号只在赎回后重算时往上加（`follow.redemptions`）。
- **发起人本金** = 授权预算（`rules.v1.json` 的 `authorization.ownerBudgetUsdc`）− 试单损耗（`trial_runs.loss_usdc`，只读），与 W-26 `lockedPrincipal` 的"只有发起人"分支同一口径，按原值存。
- **算进快照的款**：登记状态是"已转入子账户"、认领到的区块时间早于截止、充值入账不晚于冻结时刻。其余"已确认到账"或"已转入"的登记都生成退款付款单（`kind = refund`，退到他登记的赎回收款地址，同一条链、同一个 USDC 合约）。已入账的按入账金额退，并经持有人账本从可用转为应付（`moveToPayable`，`ref = refund:<登记编号>`）；还在发起人钱包里的按登记金额退，账本不动。登记与充值记录改为"已退回"，并给发起人写一条 `payable-ready`。冻结之后每轮都会再扫一遍，按 `payouts_one_current` 唯一，不重复。
- **指定不了归属的款**（"待核实"、没有认定的转账）不生成退款单：没有认定的交易就不知道退多少、退给谁，仍由发起人在控制台指定归属之后处理。
- **赎回签名**：`AUTH_ADAPTER=privy` 时，服务端动作 `prepareRedeem` 给出要签的内容（应用编号是 `NEXT_PUBLIC_PRIVY_APP_ID`，签名钱包是批准名单里登记的地址），浏览器用 Privy 的 `useSignTypedData` 按 `redeemTypedData` 签名，再 POST `/api/follow/redemptions`，接口照旧独立核验。Mock 登录仍由 `signRedeemMock` 代签。
- **没开通通行密钥或验证器的人**：批准时已按 W-34 拒掉，进不了名单，所以跟投页不用另外判断。

## 参考实现里的决定（E1c，沿用）

## 任务分工

- **结束跟投由 `follow.redemptions` 执行**，不在 `follow.commands`：被动赎回行的 `produced_by` 要是 `follow.redemptions`（`follow:passive`），而且要和锁定状态的改动在同一个事务里写。锁定为开放或已截止时改为"已结束"；已冻结时快照不动，卖出由 `trading.redeem-sell` 按 `lockedPrincipal`（只认已冻结的快照）照常做。
- **算账在 `follow.redemptions`，付款单在 `follow.payouts`**：赎回进入"应付"后，`follow.redemptions` 经 `settleRedemptionLedger` 过账分成并写结算记录；`follow.payouts` 只按 `redemptionSettlement` 读到的应付生成付款单。
- **付款凭证由 `follow.payouts` 核对**，按指令提交时间的先后；交易编号已核销过别的付款单时，这条指令记失败（`tx-already-used`）。查不到或没最终确认时把付款单改成"等待链上核对"，下一轮再查。
- ~~`follow.lock` 没有做~~：已在第二阶段补上，见上面"AI 代决"。

## 口径

- **跟投人自己的地址按小写存**（签名钱包、赎回收款地址、新收款地址），比对一律经 `getAddress`；USDC 合约地址照收款配置原样存。锁定用例按小写核对。
- **"指定这笔转账归谁"按接线 W-31**：有候选只认候选，候选为空才按交易编号指定；执行前经 `judgeAssignedTransfer` 逐项核对。
- **转入子账户的待核实款不进账本的"待核实"栏**：`follow_deposits` 记一行 `pending_review` 并通知发起人；等核对规则定了再接 `holdForReview`。
- **零头折现没做**：卖出按整股，剩余的零头股数不折现（目前的场景都是整股）。
- **还没有锁定记录时按"开放"处理**，跟投页照开关显示收款地址。

## 网页

- 赎回签名在 Mock 登录时由服务端动作 `signRedeemMock` 用 `MOCK_SIGNERS` 的公开测试私钥代签，浏览器照常 POST `/api/follow/redemptions`，核验仍在接口里。Privy 签名专用钱包的浏览器端签名已在第三阶段接上，见上面"AI 代决"。
- 签名时间：固定时钟的场景取最近一步的时钟（`webSubmittedAt`），否则取当前时刻，和接口写的提交时刻同一个口径。
- 付款单接口 `PUT/PATCH/DELETE /api/follow/payouts/<编号>`：发起人也一律 409（`payout-immutable`），改地址走"登记新收款地址"指令。

## 跟上 stage-0（dab7e93）

- 参考实现本来就从 `dab7e93` 切出，合并 `stage-0` 是空操作（Already up to date），没有新的地基出口要换。
- 逐条对照 `docs/contract-gaps.md`（含"E1c 参考实现发现的缺口"、G-g1-04、G-g3-03、G-g3-04）与 `docs/wiring.md` 的契约补充：参考实现已经用上 `markCommandExecuted`（W-10）、`followerFunding`（W-31，撤销门槛照 G-g3-04 以 plan 2.9 为准）、`readFollowerProjection`（W-23）、`transferByHash`（W-24）、`withdrawReadiness`（W-15）、`shareProfit`（W-33）、`claimRegisteredAt`。卖出分摊为负股数（G-g1-04）不影响这里：被动赎回的"锁定后买过"只看正股数的分摊。确认报价（G-g3-03）不涉及 follow。
- `reservationsFor`（G-e1c-03）只读 `kind = 'reserve'` 的预留，读不到 `profit-share:<赎回编号>` 的分成记录，付款单生成前"算账已做完"的判断照旧直接读 `holder_ledger_moves`（gaps 照旧记着）。
- `claimCandidates`、`isCandidate`（W-31，G-g3-05）仍不用在"指定归属"的执行上，理由见上面"口径"第二条。

## 跟上 stage-0（09ba67e）

- 换用地基新出口：`readFollowSwitch`、`followOpenTo`（跟投开关只读）、`withSessionWrite`（已清理范围 409 `run-not-active`）、`enqueueAt`（通知时刻取 `ctx.now`）、`revocationCheck`、`claimCandidates`、`assignmentPath`、`judgeAssignedTransfer`、`transferClaimedBy`、`redemptionSellState`、`holderBoughtAfterLock`、`pendingSaleProceeds`、`settleRedemptionLedger`、`redemptionSettlement`、`payOutForPayout`。
- 赎回卖出的所得还没到账（`pendingSaleProceeds` 里还有他的记录）时，不把赎回转为应付。
- 本节替掉上一节里关于直接读 `holder_ledger_moves`、不用 `claimCandidates` 的两条。
- **待决定（need_decision）**：补付单、退款单的提现费由谁承担计划没写。决定之前补付单核销不过账（账本的应付里仍留着这笔），结果通知里写 `topup-withdraw-fee-undecided`。

## 跟上 stage-0（2d8d043）

- 核销过账换用 `payOutForPayoutSheet`：赎回单扣结算快照里的提现费；退款单、补付单跟投人一侧不扣，实际提现费记在发起人名下。上一节"待决定"一条由发起人 2026-12-30 的答复解决。
- 退款单、补付单读不到提现设置时这一轮不核销（付款单显示等待链上核对），状态与账本过账一起提交。
