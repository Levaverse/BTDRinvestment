# follow 板块的决策记录

板块：`follow`（plan 4.8、2.9，CR-002 到 CR-005）。任务：`follow.commands`、`follow.claims`、`follow.lock`、`follow.redemptions`、`follow.payouts`（按这个顺序跑）。

## PR #90 第一轮审查的决定

审查对应 `3a1a184`。回执规则要求资金、权限等必修项只有人工核对证据时给 `human`。板块内的修法可由返修会话按计划落实。当前步骤只记录决策，下面的共享缺口按手册 3.1c 单独处理。

### 需要地基变更

| 审查项 | 已核对的缺口 | 单独修订需要证明的行为 |
| --- | --- | --- |
| F11 · 本次操作的二次认证 | 计划 1.2 要求登记跟投、赎回签名用通行密钥或验证器。`src/lib/auth/session.ts` 和 `src/lib/adapters/privy/token.ts` 只证明登录身份和会话。`lookupUser` 的 MFA 字段记录已开通的方式。 | 由共享 Privy 会话提供服务端可验证的本次操作认证，绑定账号和会话，拒绝仅邮箱登录、短信及重放。赎回仍独立核对登记钱包的签名。 |
| F12 · 登记与关闭的事务门禁 | `follow_claims_web_submit_live` 只约束会话绑定、数据库时间和新行状态。`follow_locks` 对跟投人身份不可见，生产网页角色也不能锁住用于串行化的状态行。`withSessionWrite` 只协调测试范围的清理。 | W-35 的写入和关开关、截止、撤销批准有同一个事务协调点。用两个连接验证关闭或撤销先提交时登记被拒，且跟投人读不到他人锁定份额。 |
| F9 · 零头折现过账 | 计划 2.9 要求发起人按当天收盘价买下零头。`src/lib/ledger/holder-ledger.ts` 的现有接口可处理交易所成交扣股与所得到账，缺少发起人与跟投人之间原子、幂等地转移零头股份和相应现金的操作。 | 按计划在卖单终态、所得到账后结算。验证双方股数和现金守恒、重复执行只过账一次、任一边过账失败时整笔回滚。 |

**维护者事项（B 类 `foundation-repair`）**：请安排独立地基修订，经更严清单审查后按高保障档放行，再恢复跟投。备选是推迟跟投交付。预判维护者会采纳修订建议，修订的工程方向可直接给出，独立修订的放行仍须维护者操作。此步骤仅登记缺口，可撤回这项排程建议，任何已发布的修订按其独立 PR 的回退流程处理。

### 规则依赖与可撤回的测试决定

- **决定**：保留 follow 现有的 Mock 单元测试，从测试数据已截止的状态验证等待、重启、冻结和重跑；待 `rules.decide` 经 `rules` 板块交付后，由 CI 在桌面、手机重跑完整锁定验收，再据结果设置本板块的交付开关。
- **理由**：计划第 7 节（CR-011）允许提前开工并用预置数据，但 `e2e/acceptance/follow.spec.ts` 的 `follow:lock` 首步实际要求 `rules.decide` 在同一事务写决策和截止，并检查任务名、决策编号与时间。当前分支和 `origin/integration` 的 `src/features/rules/jobs.ts` 都只导出空任务列表。F16 所指的同提交报告中，follow 在两个视口各跳过 19 条锁定用例。
- **备选**：等 `rules` 交付后才验证任何锁定阶段，代价是延后对独立冻结逻辑的反馈。把首步改成预置截止会去掉对决策与截止同事务的验证，并涉及锁定验收勘误，须另走 B 类流程。当前没有证据表明首步断言与计划 2.9 不符。
- **撤回**：`rules.decide` 可用后结束对预置截止状态的依赖，按需保留现有 Mock 单元回归覆盖。此决定只涉及测试安排。

### 板块返修线索

- F1 在写两行的 SQL 中取同一事务的数据库时间，保留 Mock 固定时钟。F3 由 runner 幂等建立开放锁，登记要求已有开放锁。F14 在跟投 API 层按 W-35/W-37 返回 `reason`，并在解析前检查测试范围门禁。
- F2、F5、F6 用 Mock 覆盖账本拒绝后的整笔回滚、连续少付与补齐、错误凭证后重提。F4、F7 核对已认领的实收本金，并验证退款和赎回只能占用同一笔款一次。F8 可用 W-24 的 `transferByHash` 复核转出地址和最终确认；返修时验证未归属来款的持久去重，以及退款与后续认领互斥。
- F10 验证仅配置的测试账号取得 `test` 权限。F13 在 API 和登记入口验证请求大小、速率及待处理数。F15 用会话绑定身份读赎回、退款和付款凭证状态。F17 的响应式布局和现有文案可在板块内修复，缺少的共享文案按接线流程登记。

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

## 搁置：需要维护者决定（needs-human，2027-01-01）

- **卡在哪**：PR #90 第一轮审查（被审提交 `3a1a184`，清单 standard，审查者 codex-cli）结论是 `human`。板块内能修的项（F1–F8、F10、F13–F15、F17）已列在上面"板块返修线索"，返修会话可以自己做。F9、F11、F12 缺的是共享契约（`holder-ledger.ts` 的零头转移、Privy 会话的本次操作认证、登记与关闭的事务协调点）。它们都在受保护路径里，本板块改不了，按 AGENTS.md 第 1 节和 must-human"缺共享契约"搁置。档位是高保障（`tier: high`），地基修订（B 类 `foundation-repair`）审查通过后要维护者批准，还要签发批准记录（手册 3.1c、附录里 `release-approvals.json` 一节）。
- **已查过的**：`classify-failure.mjs --show 90` 没有报 `infra-` 事件，不是基础设施等待。`local/judge/` 下没有本分支的 `stop.md`。`origin/main` 的授权清单里没有覆盖地基修订或合并 `main` 的预授权。
- **要维护者决定**：是否安排一次独立的地基修订（`foundation-repair`），补上 F9、F11、F12 三个共享出口（要证明的行为见上面"需要地基变更"表），而 follow 在修订合入、同步进 `integration` 之后再返修、交付。
- **推荐**：安排这次修订，三项放在同一个修订 PR，经另一模型家族用更严清单审查，再由你按高保障档放行。理由：F11、F12 是资金与权限门禁，F9 是计划 2.9 写明的结算规则。不补的话，跟投无论怎么返修都过不了审查。
- **如果不批（暂缓或推迟交付）**：follow 留在 `module/follow` 草稿 PR #90，`delivered/follow.json` 仍为 `false`。批次里依赖 follow 的板块（`trading` 按快照下单、赎回卖出）照样等待，不跳过。不依赖 follow 的板块照常推进。返修会话可以先在本板块内修 F1–F8、F10、F13–F15、F17，一共 2 轮，先不碰三个共享缺口。`follow:lock` 的完整锁定验收还要等 `rules.decide` 交付（见"卡点"）。

## 人工单

- 类别：B 类 `foundation-repair`（带批准记录的地基修订，高保障档审查通过后由你放行）
- 待决定事项：是否安排独立地基修订，补上 F9 零头折现的原子过账（`holder-ledger.ts`）、F11 本次操作二次认证（共享 Privy 会话）、F12 登记与关闭的事务门禁，然后再恢复 follow 交付；也可以推迟跟投交付
- 推荐：安排修订，三项合成一个 `foundation-repair` PR，经另一模型家族用更严清单审查通过后，由你签发批准记录并放行
- 证据：`local/review/follow/latest.md`（PR #90 第 1 轮，被审提交 3a1a184，结论 human）；本文件"需要地基变更"表；`classify-failure.mjs --show 90` 没有 infra 事件
- 最迟决定时间：2027-01-15（研报买点在 2027 年一季度以后，跟投要在第一次先锋仓决策之前就绪）
- 暂缓时继续项：返修会话在本板块内修 F1–F8、F10、F13–F15、F17（最多 2 轮）；不依赖 follow 的板块照常推进；`trading` 等依赖 follow 的板块继续等待
- 恢复条件：修订 PR 合入 `main`，并经 `main` 同步进 `integration`，`node .ai/bin/overlap.mjs <头提交号>` 报 `sync-needed` 后 follow 同步、返修；`rules.decide` 交付后，由 CI 在两个视口跑完整锁定验收
- 撤销办法：这张单只是排程建议，不改代码；修订发布之后按它自己那个 PR 的回退流程撤回；如果选推迟交付，关闭这张单，`delivered/follow.json` 保持 `false`
