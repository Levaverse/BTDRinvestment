# follow 板块的决策记录

E1c 参考实现（分支 `ref/follow`）里做的可撤回的小决定。每条写明依据；推翻时只动 `src/features/follow/` 里对应的文件。

## 任务分工

- **结束跟投由 `follow.redemptions` 执行**，不在 `follow.commands`：被动赎回行的 `produced_by` 要是 `follow.redemptions`（`follow:passive`），而且要和锁定状态的改动在同一个事务里写。锁定为开放或已截止时改为"已结束"；已冻结时快照不动，卖出由 `trading.redeem-sell` 按 `lockedPrincipal`（只认已冻结的快照）照常做。
- **算账在 `follow.redemptions`，付款单在 `follow.payouts`**：赎回进入"应付"后，`follow.redemptions` 经 `settleRedemptionLedger` 过账分成并写结算记录；`follow.payouts` 只按 `redemptionSettlement` 读到的应付生成付款单。
- **付款凭证由 `follow.payouts` 核对**，按指令提交时间的先后；交易编号已核销过别的付款单时，这条指令记失败（`tx-already-used`）。查不到或没最终确认时把付款单改成"等待链上核对"，下一轮再查。
- **`follow.lock`（截止后的冻结、退款）没有做**：`follow:lock` 的截止一步要真实的 `rules.decide`，这份参考实现验证不了；计划只要求 E1c 验证批准、赎回和付款核对（CR-002）。

## 口径

- **跟投人自己的地址按小写存**（签名钱包、赎回收款地址、新收款地址），比对一律经 `getAddress`；USDC 合约地址照收款配置原样存。锁定用例按小写核对。
- **"指定这笔转账归谁"按接线 W-31**：有候选只认候选，候选为空才按交易编号指定；执行前经 `judgeAssignedTransfer` 逐项核对。
- **转入子账户的待核实款不进账本的"待核实"栏**：`follow_deposits` 记一行 `pending_review` 并通知发起人；等核对规则定了再接 `holdForReview`。
- **零头折现没做**：卖出按整股，剩余的零头股数不折现（目前的场景都是整股）。
- **还没有锁定记录时按"开放"处理**，跟投页照开关显示收款地址。

## 网页

- 赎回签名在 Mock 登录时由服务端动作 `signRedeemMock` 用 `MOCK_SIGNERS` 的公开测试私钥代签，浏览器照常 POST `/api/follow/redemptions`，核验仍在接口里。Privy 签名专用钱包的浏览器端签名没有接（见 gaps）。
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
