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

## PR #90 返修第 1 轮（按类别，2027-01-01）

回执 `local/review/follow/r1/result.md`（被审 `3a1a184`）。本轮修 F1–F8、F10、F13–F15、F17；每条都有 PGlite Mock 回归，集中在 `src/features/follow/repair-r1.test.ts`。
**F9、F11、F12 由并行的地基修订 8 处理，本轮不做，等地基**：F9 零头折现的原子过账、F11 本次操作二次认证，都缺上面"需要地基变更"表里的共享出口。F12 只做了板块内能做的一半（见第 2 类），关开关、截止、撤销批准与登记写入的同一事务门禁等地基修订 8 合入、经 `main` 同步进 `integration` 后再接。F16（交付开关与两视口证据）是建议项，仍按"卡点"等 `rules.decide` 与 CI。

### 第 1 类：钱的事务一致性（F1、F2、F4、F5、F6、F7、F8）

- **统一做法**：写钱的每一笔（核销、赎回拨现、卖完转应付、算账、迟到款退款、补付、转入子账户）各用一个事务。账本拒绝（`LedgerRejected`）一律转成 `RetryLater`，这一笔整笔回滚——付款单状态、交易编号、补付单、登记与充值记录、指令结果都不写——留到下一轮重试；简短原因写进任务结果的 `details`（`issues` 或指令结果里的 `retry:`/`wait:` 前缀，由 runner 记进 `job_runs`），核销另起一个事务给发起人写一条 `payout-result`（`verdict = ledger-rejected`，事件键按付款单与指令，重试不重复）。一笔失败不拖住同一轮别的。可撤回：只动本板块任务。
- **F1 时间**：W-37 的 `redemptions.submitted_at` 与 `redeem_nonces.used_at` 在 INSERT 里写 `coalesce(<步骤时钟>, now())`，同一事务的 `now()` 相同，不再把数据库时间读进 `Date`（只到毫秒）再写回；读进 `Date` 的一份只用来判断签名新不新。`follow.lock` 的"算不算进快照""还在等的登记"改在 SQL 里拿锁定行自己的 `closed_at`、`frozen_at` 比。runner 写入的时刻仍取任务时钟 `ctx.now`（本来就是 JavaScript 时刻，没有截断问题，场景的固定时钟也靠它）。回归：记录网页事务的 SQL 参数，确认时刻参数为空、由数据库写，且两行时刻相等（PGlite 的时钟只有毫秒精度，复现不了微秒截断本身，线上那两条写入策略照旧由 CI 的 PostgreSQL 把关）。
- **F2 核销**：`postToLedger` 不再"账本对不上也照样核销"，拒绝就整笔回滚（见统一做法）。
- **F4 同一笔来款只走一条路径**：赎回拨走可用现金时，同一事务里把他名下"没算进快照、也没退款"的已入账充值记为 `follow_deposits.reason = redeemed:<赎回编号>`（不加新状态，不改迁移）；冻结与迟到退款都跳过这样的款。算账的本金 = 他最后一次在快照里的本金 + 这次赎回拨走的充值入账金额（没冻结就赎回时只有后一项）；所得 = 他的赎回应付 − 还没付完的、进过账本的退款单（含补付），同一笔款不会既退款又当赎回所得。名下的钱都在退款路径上、没有可付的赎回，结为 `done`（`reason = nothing-to-redeem`），不生成付款单。
- **F5 少付与补付**：补付单按同一笔赎回（或退款）往上编版本（`max(version) + 1`），连续少付不撞 `payouts_one_current`；赎回是否付完看付款单链上还有没有欠着的单（待付、等待链上核对、冻结、没核销的金额不符；少付的单由它的补付单接着欠），全部结清才改 `paid`。补付的过账沿用 `payOutForPayoutSheet` 按（单、交易）去重，重跑不重复。
- **F6 重提凭证**：没核销任何转账的"金额不符"（地址、链、币种不对、早于付款单、读不出）接受新的已核验凭证；少付已核销，不再接。旧的核对结果留在那条指令的执行记录和它的 `payout-result` 通知里，新通知带 `previous`。
- **F7 转入子账户**：只给已认领到链上转账的登记入账（有交易编号和区块时间；"待核实"只在先前已认领、是入账核对没通过时可重提）；入账事务里 `for update` 锁住登记重新核对，并核对这条登记累计入账（已计入、已退回的充值 + 这一笔）不超过登记的到账金额（`exceeds-claim-amount`）。
- **F8 指定不了归属的款（计划 2.9 第 281 行）**：冻结后仍"待核实"的登记所列的候选转账，逐笔经 W-24 `transferByHash` 复核（最终确认、成功、原生 USDC、转到收款地址、回执里正好一笔），按链上读到的转出地址原路退回、按链上金额退。去重键 = 由"范围、链、交易编号"确定地算出的 uuid，写进 `payouts.refund_deposit_id`（这一列没有外键；跟投人充值记录的退款单照旧写真实的充值记录编号），`refund_claim_id` 记列出它的登记，发起人的 `payable-ready` 通知带交易编号，可追溯。退款单不带跟投人、不经持有人账本（钱没进过子账户账本）。与认领互斥：生成退款单、自动认领、指定归属都先取同一把按转账的事务级咨询锁再核对对方。可撤回：改回不退只动 `lock.ts` 的一个函数；已生成的单按付款单的作废流程处理。
  - **小决定**：只在冻结之后退（计划写的是"冻结时……指定不了归属的"）；没最终确认的候选这一轮跳过、下一轮再看；没有候选的"待核实"登记（一笔都没找到）没有可退的转账，仍由发起人在控制台处理。

### 第 2 类：状态前置条件（F3、F10、F12 的板块部分）

- **F3**：`follow.lock` 在范围里还没有任何锁定记录时幂等建版本 1 的开放锁（`ensureOpenLock`，唯一索引兜底并发）；跟投页与 W-35 在没有锁定记录时不开放（`409 lock-missing`）。所有场景夹具都预置了锁定记录，不受影响。
- **F10**：`follow.commands` 每轮开头按配置同步 `test_account`：只有配置的那一位为真，其余（含配置换人后残留的）改回假；批准时新建的行也当场按配置写。`live` 取 runner 配置 `FOLLOW_TEST_PRIVY_USER_ID`（格式不对或没配按"没有"，全部为假）；`e2e-` 范围只在场景数据给了 `followTestPrivyUserId` 时同步，否则不动夹具预置的标记。
- **F12 板块部分**：W-35 的写入事务里按会话身份重查看得到的门禁（本人仍在批准名单、开关仍对他开放），并按跟投人取事务级咨询锁串行同一人的提交。锁定状态对跟投人身份不可见、三种状态变更没有共同的协调点——这一半等地基修订 8。

### 第 3 类：网页接口与显示（F13、F14、F15、F17）

- **F13 上限（可撤回的小决定，常量在 `web.ts#WEB_LIMITS`、`api.ts`）**：正文最多 8 KB，先看 `content-length`、再边读边数，超限 `413 body-too-large`，不解析；按会话（范围 + 账号 + 路径）每分钟最多 10 次资金 POST，超了 `429 rate-limited`（实例内存里的第一道闸）；写入事务里按数据库再数：未完成的登记（查找中、已看到、待核实）最多 3 条（`409 too-many-open-claims`），10 分钟内最多写 6 条登记、用 6 个一次性编号（`429 rate-limited`），数的是 `created_at`（数据库时钟），不看场景时钟。锁定用例每个范围只登记一次、赎回最多提交 8 次，都在上限内。
- **F14**：两个 POST 共用 `followerPost`：身份（`401 {"reason":"unauthenticated"}`、`403 {"reason":"not-approved"}`）→ 会话范围仍可写（已清理 `409 run-not-active`，先于解析正文）→ 限流 → 限大小解析 → 各自的判断。
- **F15**：跟投页按会话绑定身份读本人最近一条赎回、他名下没作废的付款单（状态、金额、核销的交易编号），刷新后照样看得到；已退回的登记只在退款单（含补付）都核销、没有还欠着的单时写"已付"，之前按最新一张退款单的状态写。
- **F17**：手机端本金区改为单列（`grid-cols-1`，`sm` 两列、`lg` 四列）；赎回标题用 `invest.redeem`，付款单状态用 `payouts.*`、`nav.payouts`、`invest.processing`，本金一格用 `invest.principal`，展示页的条件状态用 `condition.*`。为避免和锁定用例按完整文字找的"已在处理"撞成两处，持久化的进度写成"已在处理 · 时刻"一整句。
  - **需要地基变更（名称表，`e2e/support/labels.md` 受保护）**：还缺这些固定文案的条目，按接线流程登记后再替换——跟投页"份额""锁定后计算""名下股数""估算价值（USDC）""暂无收盘价""跟投登记""只转原生 USDC……"，申请说明里给发起人和访客的两句，已退回登记的"已退款"；展示页的档名（先锋仓、确认仓、升级仓）、结论（买入、不买、不动、卖出）、策略说明段落、"还没有决策记录。""规则版本"。

## 接上地基修订 8（attempt 3，2027-01-02）

地基修订 8（#92）和 `rules`（#80）已在本分支（到 `b017ad3`）。三个缺口已接上，回归在 `src/features/follow/repair-r2.test.ts`。

- **F12**：W-35 的判断与写入改为 `withFollowClaimGate` 一个事务（先 `consumeActionAuth`，再看链开放，再写登记），原来的 `recheckInWrite` 删掉；`follow.redemptions` 执行"结束跟投"改锁定前先 `lockFollowGate`。
- **F11**：新增 `POST /api/follow/auth`（身份、限流、正文上限同 W-35）发挑战；W-35、W-37 正文带 `actionAuth`，事务外核验、写入事务里消费。页面默认用通行密钥；Privy 登录时另有"动态码"框，填了走验证器；Mock 登录用挑战带的 `mockProof`。
- **F9**：名下只剩零头时 `follow.redemptions` 就把赎回转为应付，算账前在同一事务里 `settleOddLot`（当天收盘价），所得自然计入 `proceeds`。

小决定（可撤回）：

- **零头的判定**：剩余股数小于 `rules.money.defaultShareStep`（整股），或小于币安 `rules()` 的最小下单量。读不到最小下单量时只按步长判。撤回：改 `redemptions.ts#unsellable`。
- **"当天"**：美东当天的读数。当天还没有可用读数（未收盘、周末、休市）就等下一轮，记 `odd-lot-waiting-close`。撤回：改 `buyOddLot` 取最近一个交易日。
- **发挑战的上限**：同一人 10 分钟 20 条（`CHALLENGES_PER_10_MIN`）。
- **文案**：动态码框复用名称表 `sell.code`。

## 进度

- 第一阶段（完成）：以 E1c 参考实现（本机分支 `ref/follow`，它在 E1c 跑过锁定用例、`counted=yes`）为起点，只取本板块可写路径里的文件，跟上当前地基：测试不再装 W-05 兼容表（`prices` 已交付正式的 `price_readings`）。
- 第二阶段（完成）：补上参考实现没做的 `follow.lock`：截止后最多等 1 个交易日、写本金快照改为已冻结；截止后才到的、冻结时还没转入的款各生成一张退款付款单。
- 第三阶段（完成）：赎回签名接上 Privy 签名专用钱包（生产与 `manual-test`）；Mock 登录仍由服务端代签。
- 通过的测试：`src/features/follow/scenarios.test.ts`（approve、claim-once、lock 的任务部分、moved-in、move-in 提醒、redeem-cash、passive、settlement、payout-sheet、payout-verify）、`src/features/follow/web.test.ts`（redeem-sign、redeem-once、claim 三个变体与指定归属、approved-view、receive-page、switch-off）、`src/lib/testing/follow-share-view.test.ts`；typecheck、lint 通过。
- 返修第 1 轮（按类别）：新增 `src/features/follow/repair-r1.test.ts`（F1–F8、F10、F13–F15 的回归），原有测试照旧通过。
- 接下来：由工作流跑全量 `pnpm verify` 与 CI 的 e2e；`e2e/acceptance/delivered/follow.json` 仍是 `false`，见"卡点"。
- 续做（attempt 3，2027-01-02）：F9、F11、F12 已接上。typecheck、lint、acceptance、secrets、build 通过；`vitest` 2328 项通过、17 项跳过、1 项失败（`src/features/rules/buy.test.ts` 跟投截止，`integration` 上原样失败，见"卡点"）。锁定浏览器验收本机没跑成（预检缺 `EXPECTED_DATABASE_HOST`），页面上的认证流程没有在浏览器里跑过。
- 接下来：`rules.decide` 修好并进 `integration` 后同步，跑 `pnpm verify` 与 CI 两视口验收，全过再打开交付开关。
- 续做（attempt 4，2027-01-02）：分支已含 `rules` 返修（#107）。打开交付开关后 `pnpm verify`、`secrets`、`build` 本机通过；锁定浏览器验收本机没跑，等 CI。接下来：推送后看 CI 两视口结果，红了按失败返修。
- 续做（attempt 4，第 3 步）：已核对绑定到 `6e10e09` 的 CI 报告，桌面和手机项目各通过 19 条跟投锁定验收。独立审查仍给出 `human`，当轮阻塞项与恢复条件见第二轮历史人工单。[浏览器验收](https://github.com/Levaverse/BTDRinvestment/actions/runs/53263865911/job/164949024930)
- 续做（attempt 2，2027-01-01）：分支已带上交付分支的新提交（到 `1b8d654`）；typecheck 和本板块测试（`src/features/follow`、`src/lib/testing/follow-share-view.test.ts`）通过。板块内没有新的代码改动可做。接下来等地基修订 8（PR #92）合入并同步进 `integration`，再接 F9、F11、F12；`rules.decide` 交付后由 CI 跑完整锁定验收。
- 续做（attempt 5，2027-01-02）：按第二轮历史人工单的推荐项做板块内返修（审查 r2 的 F1–F8），见"PR #90 返修第 2 轮"。本次运行即为这轮返修。本机 `pnpm verify`（2336 项通过、17 项跳过）、`secrets`、`build` 通过；锁定浏览器验收本机没跑。接下来：工作流推送、CI 两视口锁定验收、独立复审。
- 续做（attempt 5，第 3 步）：PR #90 已推送 `5dc24ed`，CI 的 `verify`、`guard`、`e2e` 和 `Vercel` 通过。浏览器日志记录 `CHECK-DELIVERED sha=5dc24ed9a9cc module=follow cases=19 pass=38 skipped=0 missing=-`，桌面、手机各通过 19 条锁定验收。第三轮独立审查结论为 `human`，F1–F7 仍待处理。[浏览器验收](https://github.com/Levaverse/BTDRinvestment/actions/runs/53270226236/job/164969141401) · [独立审查](https://github.com/Levaverse/BTDRinvestment/actions/runs/53271838528)

## 卡点

- 两轮板块返修用完。第三轮独立审查确认 F6、F7 涉及共享契约，F2、F3、F5 需要跨板块的发起人核验入口。PR #90 保持草稿，恢复条件见"人工单"。
- 历史：开放锁已存在时的 `cutoff-not-held` 已由 [#107](https://github.com/Levaverse/BTDRinvestment/pull/107) 修复。空范围缺首条锁仍触发第三轮 F6。

### 需要地基变更

- **F6 · 首次截止**（计划 §2.9、§4.8 的 `follow:lock`、§6 W-08）：`rules.decide` 写入首笔买入决策后调用 `closeLockOnFirstMet`。缺当前锁时，契约返回 `no-current-lock`，决策仍可提交。`follow.lock` 会补写已截止记录，空档里登记也会被拒收。计划要求缺锁时同样在决策事务内写入截止。单独修订需复用现有门禁和决策时刻，幂等创建已截止首锁，并保留历史补建；验证空范围只执行 `rules.decide` 就能读到同决策、同时刻的截止记录。
- **F7 · 原路退款来源**（计划 §2.9、§5 `Payout`、§6 W-29）：`refundTransfer` 把链上来源的去重 UUID 写进 `refund_deposit_id`，`openPayouts` 直接映射为 `refundDepositId`，但该 UUID 指不到 `follow_deposits` 的充值记录。单独修订需为原路退款提供可追查的链上来源及按范围、链和交易编号去重的持久化字段，未入子账户的退款保留空充值引用。验证重跑只出一张单，已入账退款仍可回查对应充值，既有原路退款和补付仍可追查。
- **F2、F3、F5 · 发起人核验入口**：与 `console` 对齐经动态码核验的来款确认、错误付款凭证更正及执行状态（计划 §4.6、§4.8，W-29/W-31）。没有可归属登记的来款先待核实；稳定保存结束时刻，并以认领窗口和候选关系判断是否还有归属可能。更正凭证时同一事务保留旧提交、结束旧指令并恢复待付，保留已核销交易的去重。需要的共享指令契约由独立修订提供。
- 不拦交付：`docs/wiring.md` 的"本次操作认证"一条还没登记发挑战入口 `POST /api/follow/auth`，请求 `{action, method, relyingParty?}`，成功 201 返回 `beginActionAuth` 的结果。

## AI 代决（第一阶段到第三阶段）

- **以参考实现为起点**：`ref/follow` 只改了本板块的可写路径，已在 E1c 用锁定用例验证过（正例通过、反例被抓到）。从它开始，比重写一份更稳。它没做的、记成缺口的部分在下面各条补上或写明。可撤回：换实现只动本板块的文件。
- **冻结的期限**：截止时刻往后数 1 个交易日的同一美东时刻（截止日不是交易日时，从它之后的第一个交易日算起）。到期前如果截止前到达的款都已有结果（没有"已确认到账、还没转入"的，也没有截止前登记、还在查找的），就提前冻结，好让 `trading` 早点按快照下单（计划写的是"最多等 1 个交易日"）。
- **冻结不另起版本**：截止与冻结是同一个锁定，当前行从已截止改为已冻结、写上快照，`produced_by` 改为 `follow.lock`。版本号只在赎回后重算时往上加（`follow.redemptions`）。
- **发起人本金** = 授权预算（`rules.v1.json` 的 `authorization.ownerBudgetUsdc`）− 试单损耗（`trial_runs.loss_usdc`，只读），与 W-26 `lockedPrincipal` 的"只有发起人"分支同一口径，按原值存。
- **算进快照的款**：登记状态是"已转入子账户"、认领到的区块时间早于截止、充值入账不晚于冻结时刻。其余"已确认到账"或"已转入"的登记都生成退款付款单（`kind = refund`，退到他登记的赎回收款地址，同一条链、同一个 USDC 合约）。已入账的按入账金额退，并经持有人账本从可用转为应付（`moveToPayable`，`ref = refund:<登记编号>`）；还在发起人钱包里的按登记金额退，账本不动。登记与充值记录改为"已退回"，并给发起人写一条 `payable-ready`。冻结之后每轮都会再扫一遍，按 `payouts_one_current` 唯一，不重复。
- ~~**指定不了归属的款**不生成退款单~~：返修第 1 轮按计划 2.9 改为原路退回，见上面"PR #90 返修第 1 轮"第 1 类 F8。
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
- ~~零头折现没做~~：attempt 3 已接上，见"接上地基修订 8"。
- ~~还没有锁定记录时按"开放"处理~~：返修第 1 轮改为没有锁定记录时不开放登记，由 `follow.lock` 幂等建首条开放锁（F3）。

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

## 首次搁置（2027-01-01，续做状态见人工单）

- **卡在哪**：PR #90 第一轮审查（被审提交 `3a1a184`，清单 standard，审查者 codex-cli）结论是 `human`。板块内能修的项（F1–F8、F10、F13–F15、F17）已列在上面"板块返修线索"，返修会话可以自己做。F9、F11、F12 缺的是共享契约（`holder-ledger.ts` 的零头转移、Privy 会话的本次操作认证、登记与关闭的事务协调点）。它们都在受保护路径里，本板块改不了，按 AGENTS.md 第 1 节和 must-human"缺共享契约"搁置。档位是高保障（`tier: high`），地基修订（B 类 `foundation-repair`）审查通过后要维护者批准，还要签发批准记录（手册 3.1c、附录里 `release-approvals.json` 一节）。
- **已查过的**：`classify-failure.mjs --show 90` 没有报 `infra-` 事件，不是基础设施等待。`local/judge/` 下没有本分支的 `stop.md`。`origin/main` 的授权清单里没有覆盖地基修订或合并 `main` 的预授权。
- **要维护者决定**：是否安排一次独立的地基修订（`foundation-repair`），补上 F9、F11、F12 三个共享出口（要证明的行为见上面"需要地基变更"表），而 follow 在修订合入、同步进 `integration` 之后再返修、交付。
- **推荐**：安排这次修订，三项放在同一个修订 PR，经另一模型家族用更严清单审查，再由你按高保障档放行。理由：F11、F12 是资金与权限门禁，F9 是计划 2.9 写明的结算规则。不补的话，跟投无论怎么返修都过不了审查。
- **如果不批（暂缓或推迟交付）**：follow 留在 `module/follow` 草稿 PR #90，`delivered/follow.json` 仍为 `false`。批次里依赖 follow 的板块（`trading` 按快照下单、赎回卖出）照样等待，不跳过。不依赖 follow 的板块照常推进。返修会话可以先在本板块内修 F1–F8、F10、F13–F15、F17，一共 2 轮，先不碰三个共享缺口。`follow:lock` 的完整锁定验收还要等 `rules.decide` 交付（见"卡点"）。

## 续做判定（2027-01-01）

- **停因**：缺共享契约（`contract-missing`）。F9、F11、F12 要的共享出口还没进 `integration`（`1b8d654`）。本板块分支已合到这个提交，typecheck 和 follow 相关测试通过（`ADAPTER_MODE=mock`，4 个文件、33 项）。板块内没有剩下的代码改动。
- **已经试过的**：首轮审查的板块内必修项 F1–F8、F10、F13–F15、F17 已返修（`9f8b6fd`）。三个共享缺口已由地基修订 8（[PR #92](https://github.com/Levaverse/BTDRinvestment/pull/92)）去做，它还没合入。PR #90 的本地审查回执仍对应返修前的 `3a1a184`。
- **#92 现状**（头提交 `d51a7a3`）：[严格审查](https://github.com/Levaverse/BTDRinvestment/actions/runs/53138430033)结论是 `human`（第 1 轮），五项必修：
  - F1：真实 Privy 用户过不了二次认证。网页没有 `PRIVY_APP_SECRET`（计划第 9 节只放在 runner），现在是失败即拒（503）。这一项要你决定。
  - F2–F5：收盘价超过 6 位小数时零头折现报错、认证到期时间用事务开始时刻比较、动态码永久去重、截止时间早于排他锁。都是工程问题，返修会话能做。
  - `guard`、`release-preview`、`preview-schema` 红，原因是缺批准记录（`approval-record-missing`）。[预览部署](https://github.com/Levaverse/BTDRinvestment/actions/runs/53137954369/job/164548985072)红是因为这个提交没有成功的 `preview-schema` 结果，浏览器步骤跳过。
- **不是基础设施等待**：`classify-failure.mjs --show` 对 #90（`9f8b6fd`、`288610b`）和 #92（`d51a7a3`）都返回 `none`。本分支没有 `local/judge/` 的 `stop.md`。
- **自动处理只能覆盖一部分**：`main` 的授权清单 A13 允许提交服务为 `contract-missing` 开地基子任务。#92 已经开着，应在它上面续做，不另开第二个。F1 涉及新的密钥落点和改计划第 9 节（"必须你"⑤⑦），子任务不能代你定。高保障档的批准记录也要你签发（手册 3.1c、`release-approvals.json` 一节），`main` 上现在没有任何记录。
- **规则板块**：[PR #80](https://github.com/Levaverse/BTDRinvestment/pull/80)（`b037e0c`）检查全绿，仍是草稿、未合入。`follow:lock` 的完整锁定验收继续等 `rules.decide`。按计划第 7 节（CR-011）先用预置"已截止"状态的 Mock 回归，交付开关保持 `false`。

## 决策复核（attempt 3）

- 核对远端 `integration` 仍为 `b017ad3`。计划 §2.9 要求先锋仓首次满足条件时，在写入决策的同一事务内截止。当前 `rules.decide` 写入后直接调用 `closeLockOnFirstMet`，跟投开放时因此触发 `cutoff-not-held`；§4.8 的锁定用例 `follow:lock` 覆盖这条路径。
- `local/review/follow/latest.md` 审查的是 `3a1a184`。其 F9、F11、F12 发现早于本轮接线提交 `5b43a04`，接线后的验证状态见上文进度。
- 预判发起人会采纳已有补丁。实现方向由计划和测试确定，发起人只需安排 `rules` 范围内的独立返修，并按当前档位放行。把范围归为 `rules` 返修，可避免缺共享契约的自动任务重复核对已交付的地基接口。
- 停因 `other`。本工作树的 Git 元数据只读，指定的 `delivery.sh park-cause module other` 在读取交付档位的 fetch 步骤失败，停因尚未写入工作流；本记录保留该决定。

## 搁置前复核（attempt 3，工作流第 2 步）

- **要维护者决定的事**：只有一件，安不安排 `rules` 的独立返修（见下面人工单）。之前的 F9、F11、F12 和 `PRIVY_APP_SECRET` 都已了结。
- **复现**：本分支 `1b69d11`（已含 `integration` `b017ad3`）上单跑 `src/features/rules/buy.test.ts`，8 项通过、1 项失败："跟投截止"一项，锁定仍是 `open`、`decision_id` 为空。
- **补丁**：上面"需要地基变更"第 1 项是完整补丁，`git apply --check` 通过。本步没有重新应用它跑测试。
- **现有返修**：打开中的 PR 里没有改 `src/features/rules/decide.ts` 的；地基修订 10（PR #101）管的是融资事件，不覆盖这一项。
- **不是基础设施等待**：`classify-failure.mjs --show 90` 对本地头 `1b69d11` 和远端头 `9a38d23` 都返回 `none`。远端头上唯一红的 `preview-schema` 说明是 `released`。本分支没有 `local/judge/` 的 `stop.md`。
- **远端落后**：PR #90 远端还停在 `9a38d23`，上面的绿灯不代表本轮接线提交；接线提交要推送后由 CI 重新验。
- **授权**：`main` 的授权清单 A3、A4 覆盖"你另开的返修会话"提交、开草稿 PR、合进 `integration`；要由你开这个会话，本步不代开。

## 已了结的搁置：rules 独立返修（attempt 3 提出，#107 已合入）

- 类别：F2 独立 `rules` 返修（停因 `other`，修改超出 `follow` 可写范围）。
- 待决定事项：是否按 `docs/fix-entry.md` 安排独立的 `rules` 返修，把原"需要地基变更"第 1 项的补丁（全文见提交 `15cd694`）打进 `src/features/rules/decide.ts`。
- 推荐：★ 安排返修，检查和审查通过后按当前档位合入 `integration`，恢复开放跟投时的首次买入决策以及 `follow:lock` 验收。备选：暂缓，跟投与依赖它的交付一起等。
- 证据：`buy.test.ts` 的"跟投截止"在 `integration` `b017ad3` 上就失败，本步在本分支复现（8/9）；第 1 步在临时副本应用补丁后 9/9、类型检查通过。
- 最迟决定时间：2027-01-15
- 暂缓时继续项：follow 保持草稿 PR #90、交付开关 `false`；`trading` 等依赖跟投快照的交付一起等，不依赖的板块照常推进。
- 恢复条件：修订合入 `integration` 后，follow 在原分支同步，跑 `pnpm verify` 与 CI 两视口锁定验收，全过再打开交付开关。
- 撤销办法：按修订 PR 的回退流程回退那次提交。

## PR #90 第二轮审查复核（attempt 4，第 3 步）

- 回执和浏览器报告均对应 `6e10e093e47290b7ca11635ec70c6b78258163a3`。核对了报告绑定的 SHA-256 与结果文件，桌面、手机项目各 19 项通过。赎回整页截图和 axe 用例在两个项目中都设成 390px，桌面项目这条用例仅能证明 390px 的表现。[浏览器验收](https://github.com/Levaverse/BTDRinvestment/actions/runs/53263865911/job/164949024930)
- F1 已核对（能否在板块内修，以下面"停因复核"为准）。runner 先跑 `rules.decide`，后跑 `follow.lock`。#107 已让决策在门禁排他锁内取截止时间，仍会忽略 `closeLockOnFirstMet` 的 `no-current-lock` 返回。随后 `ensureOpenLock` 在空范围创建开放记录，W-35 就可能接受登记。现有 `follow:lock` 夹具的预置开放锁覆盖了已有锁的分支。
- 可撤回的测试安排是在 Mock 里构造空范围、已有首条决策的无锁范围，以及登记和首次决策并发的场景，核对截止时间与决策时间相同且重跑不再开放。备选是只用预置开放锁的既有验收，其结果无法区分这次发现的缺锁路径。这些回归可以独立于锁定验收添加；撤回时可单独撤回新增的 Mock 用例。
- F2、F3、F5、F6 的返修根据已入子账户与仍在发起人钱包的资金状态分别验证退款和补付、等待和冻结、结束前到账款、错误凭证重提。F2 先核对退款单的入账依据与补付继承关系，账本内退款继续走 W-33，链上交易去重须覆盖两条路径。F7 复用 W-33 结算记录，验证应付为零时有终态并保留可追查的余额；若需要新的账本过账，按共享契约流程处理。
- F4 可先核对 W-24 `usdcTransfersTo` 已支持省略金额。返修验证完全没有登记的来款、链上回执及原路地址，并覆盖仍可认领的来款和重复扫描。F8 的三档进度按计划 §4.8 在板块内补齐并加回归；如需改锁定用例的逐档断言或视口设置，经手册 3.1c 的 B 类流程。当前发现是覆盖不足，未发现可按 `spec-suspect` 更正的定位、文字或舍入歧义。

## 停因复核（attempt 4，工作流第 2 步，2027-01-02）

上一步把停因定为缺共享契约（`contract-missing`）。复核代码后改判：F1 在本板块内就能堵住，不用地基修订。

- **依据**：没有当前锁时，`checkFollowGateTx`（`src/lib/contracts/follow.ts`）以 `lock-missing` 拒绝登记，所以从首个决策提交到下一次 `follow.lock` 之间收不进任何登记。漏洞只在 `runLock` 随后建了**开放**锁（`lock.ts`、`store.ts#ensureOpenLock`，都在可写路径里）。
- **修法**：建首条锁前，在同一事务里先取 `lockFollowGate`（地基已导出，`rules.decide` 写首个买入决策前取的是同一把排他锁），再查本范围最早的"先锋仓第一笔、结论买入"决策。有就直接建"已截止"行，`closed_at` 取决策的 `created_at`，带上 `decision_id`；没有才建开放行。已有决策、缺锁的范围同样覆盖。
- **和计划的差别**：缺锁这一种情况下，已截止的行由后一个事务写入，不在决策的同一事务里（计划 2.9 写的是同一事务）。截止时间相同，中间没有可收登记的时刻。审查者建议在同一事务里处理，复审可能仍提这一点。
- **没验证的**：以上是读代码得出的，没有改代码、没跑测试。F2–F8 按审查所指文件看都能在板块内改（F6 只需让付款单回到控制台 `acceptsProof` 接受的状态）；F7 如果返修时发现要新的账本过账，再按缺共享契约处理。F8 页面在板块内补；改锁定用例的断言另走 B 类流程。
- **停因码**：应记 `other`，不要记 `contract-missing`（授权 A13 会据此自动开地基子任务）。查过本工作树，停因码文件还不存在；本步只写决策文件，没有记录。
- **基础设施**：`classify-failure.mjs --show 90` 对本地头 `ce619d4` 和远端头 `6e10e09` 都返回 `none`；没有本分支的 `local/judge/` `stop.md`。

**要维护者决定的事**：只有一件，是否让 follow 在原分支、PR #90 上再做一轮板块内返修（F1–F8）。按预判，你会回"照推荐"。按记录已返修过 1 轮，这是第 2 轮，也是最后一轮；再不过就熔断。

## 历史人工单（第二轮，返修已执行）

- 类别：独立审查结论 `human`（第 2 轮），停因 `other`；不涉及资金、生产、新密钥或改护栏。
- 待决定事项：是否在 `module/follow`、草稿 PR #90 上安排一轮板块内返修，修审查的 F1–F8，F1 按上面"停因复核"的修法做，不开地基修订。
- 推荐：★ 安排返修，改完由另一模型家族复审新提交。备选一：坚持"决策与截止同一事务"的字面要求，先开地基修订改 `closeLockOnFirstMet`（多一轮高保障放行）。备选二：暂缓 follow。
- 证据：`local/review/follow/latest.md`（被审 `6e10e09`）；`checkFollowGateTx` 缺锁即拒；`runLock` 缺锁时建开放锁；[浏览器验收](https://github.com/Levaverse/BTDRinvestment/actions/runs/53263865911/job/164949024930)两视口各 19 条通过。
- 最迟决定时间：2027-01-15
- 暂缓时继续项：follow 留在草稿 PR #90，不合入；依赖跟投快照的 `trading` 场景一起等，不依赖的板块照常推进。
- 恢复条件：返修提交后 `pnpm verify`、CI 两视口锁定验收全绿，独立复审不再给 `human` 或由你看过放行。
- 撤销办法：不批就什么都不用改；返修后要退回，在 PR #90 上回退返修提交（不强推、不 rebase）。

## PR #90 返修第 2 轮（attempt 5，2027-01-02）

审查 r2（被审 `6e10e09`）的必修项 F1–F8，全部在本板块可写路径内改完，没有改迁移、共享契约或锁定验收。回归在 `repair-r1.test.ts` 的"第二轮审查返修"。这是最后一轮返修。

- **F1**：建首条锁前取 `lockFollowGate`；本范围已有"先锋仓第一笔、结论买入"决策时直接建"已截止"，截止时间取最早那条决策的 `created_at`。与计划 2.9"同一事务"的差别见上面"停因复核"。
- **F2**：只有钱记在跟投人"赎回应付"里的单才过账（赎回单，或带 `refund_deposit_id` 和跟投人的退款单与它的补付单）。没转进子账户的退款核销不动账本。
- **F3**：有认领凭证（交易编号、区块时间）的"待核实"登记，和"已确认到账"一样等待、期满退款。
- **F4**：冻结或结束后扫各链收款地址的来款，链上回执复核后按转出地址原路退。
- **F5**：冻结前结束跟投时，没转入的已认领款生成退款单；结束后"已转入子账户"指令记 `follow-ended`。已转入的仍走被动赎回。
- **F6**：凭证确定不能用（交易失败、没有转账、编号已用）时，同一事务把"等待链上核对"的单改回待付。
- **F7**：算账后应付为零，赎回记 `done`（`nothing-to-pay`），费用和余额留在账本与结算记录里。页面只在 `paid` 时写"已付"，`done` 不再写（名称表没有"已结束、无应付"的词条）。
- **F8**：展示页固定列三档，没读数的档写"无法判断"。锁定用例只核对区块标题，逐档断言要走 B 类流程，本轮没改。
- 建议项 F11：登记表单请求异常时显示错误，提交期间按钮禁用。

### AI 代决（可撤回，只动本板块）

- **无登记来款的范围**：起点是第一位跟投人的批准时刻，终点是冻结（结束跟投时按当时时刻）后 30 天；低于 0.01 USDC 不生成（`lock.ts#UNREGISTERED_SCAN_DAYS`）。收款地址是发起人自己的钱包，期限内他自己的入账也会生成退款单，付不付由发起人决定，系统不自动动钱。撤回：删 `refundUnregistered` 的调用。
- **还可能认领的来款**：同链同额还有"查找中、已看到"或没认领到转账的"待核实"登记时不退，等发起人指定归属。

### 看到但没改

- 付款凭证的交易编号填错（链上一直查不到）时，付款单停在"等待链上核对"，控制台不收新凭证。第三轮审查 F5 重新列为必修，见上方"需要地基变更"。

## 第三轮审查后的搁置复核（attempt 5，写搁置记录，2027-01-02）

- **停在哪**：PR #90 远端头 `5dc24ed`，本机头 `4b3bf6f` 只多改了本文件。第三轮独立审查结论 `human`，七项必修 F1–F7（回执在本工作树 `local/review/follow/latest.md`，删工作树前先备份）。`verify`、`guard`、`e2e`、`Vercel` 绿，红的是 `independent-review`。`classify-failure.mjs --show 90` 对本机头返回 `none`，不是基础设施等待；`local/judge/` 下没有 `stop.md`。
- **试过的**：首轮审查返修一次，第二轮审查返修一次（见上面两节）。两轮用完，本步不改代码。
- **七项分在哪里改**（读代码和审查意见得出，没有另写复现、没跑测试）：
  - 本板块内能改：F1（还有预留时先不结算）、F4（结束跟投前已发起的转入照常核对）。F3 的认领窗口判断、F2 里"结束时刻要固定下来"也能在本板块处理。
  - 要动别处：F6（`src/lib/contracts/follow.ts` 的缺锁截止）；F7（`payouts` 缺原路来款的来源和去重字段，要追加迁移，本板块可写路径没有 `db/migrations`）；F2、F3 的发起人确认入口和 F5 的更正凭证（控制台属于 `console` 板块，指令契约是共享的）。
- **停因码**：按 `other`。上面决策步选的 `contract-missing` 没有写成停因码文件；这次还牵涉数据库字段和 `console`，不只是补一个共享契约，授权清单的"搁置后自动处理"也不含改数据库结构。没有停因码文件时 PR 正文按 `other` 记，本步不另写。
- **看到的风险**：现在的代码会把发起人收款钱包里没有登记的入账开成"待付"退款单（F2）。系统不自动付款；这一版合入前，不要按这类单付钱。

## 人工单

- 类别：B 类，地基修订（`foundation-repair`，手册 3.1c），停因 `other`；两轮返修已用完（熔断）。
- 待决定事项：跟投没过独立审查。要不要另开一个地基修订补上缺的共用部分，并在它合入后给跟投多一轮返修？
- 推荐：★ 另开地基修订，一次补齐三样：首次买入决策时同时记下截止；退款单能查回原来那笔链上来款；发起人能确认来历不明的入账、更正填错的付款凭证。合入后跟投在原分支、PR #90 上再返修一轮（超出原定两轮，需要你同意），修 F1–F7。其他选项：跟投推迟到下一批；或先找懂代码的人看过再定。
- 证据：第三轮审查（被审 `5dc24ed`，[运行记录](https://github.com/Levaverse/BTDRinvestment/actions/runs/53271838528)）列出 7 项必修，其中 5 项为 P1；[浏览器验收](https://github.com/Levaverse/BTDRinvestment/actions/runs/53270226236/job/164969141401)桌面、手机各 19 条通过，但没覆盖这些情形。
- 最迟决定时间：2027-01-15
- 暂缓时继续项：跟投留在草稿 PR #90，不合入；依赖它的 `trading` 一起等，其他不依赖跟投的板块照常推进。
- 恢复条件：你同意且地基修订合入 `integration`；跟投同步后返修，`pnpm verify`、两视口锁定验收通过，独立复审不再给 `human`。
- 撤销办法：现在不批就什么都不会改；批了之后要撤回，停掉修订任务，已合入的部分按它的 PR 回退（不强推、不 rebase）。

## 维护者处理（2027-01-02，第三轮审查后；从下一次续做起按本节做）

按发起人的长期授权做宏观判断：不开地基修订、不改 `console`，在本板块内把做法收窄后再返修一轮（超出两轮熔断，本节即放行）。本节与上面的推荐、人工单不一致处，以本节为准。

- **没登记的来款（F2、F3、F7）**：不再自动开退款单。链上扫到、没有任何登记认领的来款，只写进任务记录并通知发起人"待核实"（每笔通知一次），不写付款单、不动账本；删掉 `refundUnregistered` 的自动开单路径。有跟投登记的退款照旧。退款单的充值记录编号不得拿链上交易的去重编号冒充，没有就留空。锁定验收明确要求的开单情形照锁定验收做，并在这里写明是哪一条。
- **F1、F4**：照审查意见在本板块内修好，带回归测试。
- **推迟项**（欠账，打开跟投开关、动真钱之前关闭；本轮不做，审查按已登记的推迟项看）：
  1. 没登记来款由发起人确认后开退款单的入口（与计划 2.9"原路退回"的差别：多一步人工确认，确认入口后补）；
  2. F5 填错付款凭证的更正入口（要改控制台与指令契约）；
  3. F6 缺锁时截止与决策同一事务（沿用上面"停因复核"的板块内做法：时刻一致，无锁期间登记被拒）。
- 撤销办法：回退本板块这轮返修提交。
