# 契约缺口审计（E1b）

- 审计用的命令行与模型：Codex CLI 0.180.0，gpt-6.2-sol，推理强度 high，只读沙箱；按板块分 7 路并行（g1 trading、g2 follow、g3 console、g4 rules、g5 notify+disclosures、g6 facts+prices、g7 服务端契约与 review-risks），提示词为手册 P-E1b-gap 原文加分路说明
- 作者家族：anthropic（Claude Opus 5.5）
- 审计家族：openai（Codex）
- 被审提交号：f0fc172e77841ff193b1c8459291dd3107fd74a7；状态：完成

## g1 trading

| 编号 | 用例 | 受阻的板块 | 缺什么（文件、导出、表、设置行、授权或凭据） | 归谁提供 | 最小的追加式改法（只许新增，不改已有签名） | 怎么验证补好了 | 标记 |
|---|---|---|---|---|---|---|---|
| G-g1-01 | `trading:guards`（RK-004） | trading | 登记要求 W-05，但 `trading-guards.json` 的所有变体都没有预置 `price_readings`，stage-0 也没有这张表。若按 W-05 直接读取日线，`retry-same-day` 的 `recovered` 缺少可用读数。两个盘中参考价已由 W-02、W-15 提供。 | foundation、prices | 追加接线说明，明确本用例的盘中价差和偏离使用 W-02、W-15，W-05 的日线输入经 W-08 的预置决策交接。另用 `readings` 场景验证 W-05 占位读回。 | `stale` 无单，`recovered` 恰好一单，`second` 无新增订单。另以测试角色通过 W-05 读回行情占位行。 | [可直接地基修补] |
| G-g1-02 | `trading:stale-evidence` | trading | `new-disclosure` 预置了一条晚于扫描回执的新披露。W-20 `latestScan` 仍接受十分钟前标成 `all_judged` 的回执。W-06 `readComplete` 会滤掉缺正文行的那条新披露。用这两个导出看不到应当拦单的新记录。 | foundation | 追加按 `scope` 核对回执之后是否出现新披露的导出，直接读 `disclosures`，覆盖正文未齐的记录。把导出及拒绝原因登记到 W-20 补充契约。 | `new-disclosure` 中原回执仍在有效期内，新导出判不可用。锁定用例三个变体均无买单和新增意向，任务原因非空。 | [可直接地基修补] |
| G-g1-03 | `trading:sell-denied` | trading | `below-98` 要求 `trading.sell` 作废旧建议并写一条同档 `open` 建议。W-11 只有读取入口。能创建建议的 W-21 `createProposal` 已交付，接线只登记了 `rules` 和 `console`。 | foundation | 追加 W-21 的 `trading:sell-denied` 消费者接线，说明在同一事务中作废旧建议，并用现有入口创建无确认的新建议。 | `below-98` 无卖单，旧建议失效，新建议恰好一条且由 `trading.sell` 写入。`at-98` 和 `price-up` 仍各成交一次。 | [可直接地基修补] |
| G-g1-04 | `trading:pool-allocation`、`trading:follow-chain` | trading | `trading.spec.ts:467–469` 要确认卖出的分摊股数为正，`:578` 要赎回卖出的分摊合计等于正的 `fills.quantity`。W-28 `holderAllocation` 要求卖出分摊合计等于成交股数的负值，`readPositions` 对赎回也执行同一校验。调试读回直接返回表值。 | foundation、发起人 | 可追加接线样例，明确成交数量为正、卖出分摊为负、手续费为正。现有锁定断言无法仅靠追加代码满足，须另批最小勘误。 | 两条用例核对卖出分摊的符号、绝对值及手续费合计。`holderAllocation` 读回成功，赎回后持仓只扣该跟投人的股数。 | [需要你决定] |
| G-g1-05 | `trading:follow-chain`（RK-004、RK-034） | trading | `start` 先写 `price_readings`，stage-0 缺表，尚未有该表及同批 `price_bars` 的测试角色清理授权。到业务入口后，W-35、W-36、W-37 的路由均返回 501。场景还点名了尚未登记的 `follow.claims`、`console.commands`、`follow.commands`、`rules.decide`、`follow.lock`、`disclosures.scan`、`follow.redemptions` 和 `follow.payouts`。 | prices、follow、console、rules、disclosures；foundation 登记接线 | 按计划第 7 节先交付上游，追加行情迁移及按测试范围放行的读写删授权，追加三个路由和点名任务的实现。追加本用例对 W-05、W-16、W-20 的接线及开跑前提。 | 跟投人、发起人、跟投人依次提交得 201、202、201。核对认领、入账、冻结、赎回和付款单的写入来源。重跑无新增成交及付款单，清理后两张行情表的本次范围均为空。 | [可直接地基修补] |
| G-g1-06 | `trading:follow-chain` | trading | `trading-follow-chain.json` 起点预置了标成完整的 `disclosures` 和相关 `facts`，缺同编号的 `disclosure_documents`。EDGAR Mock 只有清单响应，W-06 `readComplete` 无法读回完整披露。 | foundation | 在起点追加同编号的合成正文行，使正文哈希、完整状态及预置事实的引用一致。 | 在 `start` 后经 W-06 读回完整披露。到 `buy` 前的扫描能交付可用回执，再由真实任务买入。 | [可直接地基修补] |
| G-g1-07 | `trading:full-chain`（RK-004、RK-030、RK-034） | trading | `trading-full-chain.json` 点名 `disclosures.scan`、`facts.extract`、`prices.daily`、`rules.decide`、`notify.deliver`。这些任务在 stage-0 均为空登记，第一步 `scan` 就会被 runner 拒绝。W-05 到 W-08 的预置行无法满足真实任务来源断言。`price_bars`、`price_readings` 及其测试角色清理授权也待 `prices` 交付。 | disclosures、facts、prices、rules、notify；foundation 登记接线 | 按计划第 7 节追加上游任务实现及行情迁移和按范围的读写删授权。追加接线，注明本用例依赖真实上游任务、扫描回执和通知投递。 | 桌面、手机均跑出真实任务写的披露、事实、行情、买入决策和成功投递记录。禁用任一必经任务时用例失败。重跑只有原成交，清理后读回为空。 | [可直接地基修补] |
| G-g1-08 | `trading:*`（RK-027，开跑预检） | trading | `global-setup.ts` 必调 `GET /api/debug/run?op=identity`。路由接受工作流已注入的调试凭据，生产环境拒绝也有测试。`docs/wiring.md` 缺这项预检入口的独立服务端契约行，S-03 只列了清理后的按范围读回。 | foundation | 追加 S 行，写明身份探测的调用身份、两条数据库连接的返回字段、拒绝条件及对应测试。 | 核对暂存工作流的预检调用能识别两条测试连接。缺凭据或在生产环境访问返回 404，角色或项目不符时 Playwright 在登记运行前中止。 | [可直接地基修补] |

结论（E1b 返修，标准是 docs/plan.md）：

- G-g1-01：已补：f246ee4（l3：W-05 说明写明 trading:guards 走 W-02、W-15，日线输入经 W-08；W-05 占位读回见 G-g6-10）
- G-g1-02：已补：84232b8、42baed5、d87412b（l1 的 latestScanCovering；收尾在 W-20 登记会走到扫描检查的用例）。E1c 也发现（trading:stale-evidence：扫描之后的新披露读不到）
- G-g1-03：已补：7673d32、42baed5（l1 的 voidAndReask；收尾在 W-21 登记 trading、trading:sell-denied）。E1c 也发现（trading:sell-denied：W-21 的使用方没有 trading）
- G-g1-04：答复：照推荐，最小改正两处锁定断言，按负股数核对卖出分摊，保留成交数量、手续费和持仓扣减的断言；先核对计划对符号的写法，计划另有规定的以计划为准。（E1b 第 4 步默认按推荐；G-g5-06 推荐会推翻计划 4.7，按计划处理）；已补：833c1bd、9461376（l2：计划 2.9、4.5 没规定符号，接线"场景约定·赎回卖出"写负数，按负股数改正两处断言，另加成交数量为正等断言）。E1c 也发现（trading 的 spec-suspect：pool-allocation、follow-chain 的卖出分摊正负号，按这条答复处理，不另改）
- G-g1-05：已补：ceecde1、f246ee4、42baed5（地基一侧：W-05 前提、未交付任务先拒绝、W-16 与 W-20 登记 trading:follow-chain；行情迁移与上游任务、W-35 到 W-37 的实现归 prices、follow、console、rules、disclosures 按计划第 7 节交付，见 docs/stage0-report.md）。E1c 也发现（trading:follow-chain：follow 的任务和 W-35 到 W-37 都是占位）
- G-g1-06：已补：833c1bd、9461376
- G-g1-07：已补：ceecde1、f246ee4（地基一侧：任务名一节写明开跑前提，点名未交付任务的场景先回 400；上游任务归 disclosures、facts、prices、rules、notify 按计划第 7 节交付）。E1c 也发现（trading:full-chain：上游任务是空占位）
- G-g1-08：已补：0afae91、72a6fe2

G-g1-04 推荐答案：批准两处锁定断言的最小勘误，按负股数核对卖出分摊，保留成交数量、手续费和持仓扣减的断言。推翻已有答案：否

逐条看过的用例数：28

## g2 follow

| 编号 | 用例 | 受阻的板块 | 缺什么（文件、导出、表、设置行、授权或凭据） | 归谁提供 | 最小的追加式改法（只许新增，不改已有签名） | 怎么验证补好了 | 标记 |
|---|---|---|---|---|---|---|---|
| G-g2-01 | `follow:auth`、`follow:apply`、`follow:approved-view`、`follow:switch-off`、`follow:mobile`、`follow:receive-page`、`follow:claim`、`follow:claim-once`、`follow:lock`、`follow:moved-in`、`follow:redeem-sign`、`follow:redeem-once`、`follow:redeem-cash`、`follow:passive` | follow | 阶段前置。上述 14 条的场景会预置 `price_readings`。指定提交里没有这张表，`seed.ts` 会在登录或任务执行前返回 400。W-05 只把 `follow:approved-view` 列为 follow 消费者。 | prices 提供迁移，foundation 补接线 | 新增 W-05 补充行，列明 14 条用例和迁移就绪条件。由 prices 按计划 3.1 追加建表迁移、测试角色四项权限和对应行级策略。 | 在干净预览槽位应用迁移后，逐条运行场景，确认种子可写、可读。结束时按运行编号清掉行情行，另一个运行的行仍在。对应 RK-004、RK-028、RK-034。 | [可直接地基修补] |
| G-g2-02 | `follow:lock` | follow | 阶段前置。`follow-lock#close` 只跑 `rules.decide`，而 `src/features/rules/jobs.ts` 的注册表为空。W-08 的预置决策无法满足实际任务产物和同事务截止断言。 | rules 提供任务，foundation 补交接证明 | 在 W-08 下追加任务依赖和就绪证明。由 rules 注册 `rules.decide`，写出首笔先锋仓买入决策时，在同一事务内调用已有的 `closeLockOnFirstMet`。 | `close` 步出现 `rules.decide` 的任务记录和实际决策，当前锁的决策编号及截止时刻与之相同。`waiting`、`restart` 后仍未冻结，`freeze`、`again` 后只有一份冻结快照和两张退款单。 | [可直接地基修补] |
| G-g2-03 | `follow:approved-view`、`follow:switch-off`、`follow:receive-page`、`follow:claim` | follow | 缺跟投人会话可用的锁状态和本人份额读接口。`follow_locks` 的网页读策略只放行 `owner`、`system`。W-28 的 `holderAllocation` 在跟投人身份下只能看到本人的分摊，拿它与整笔成交对账会抛错。 | foundation | 在 `src/lib/auth/session.ts` 或由其绑定身份的契约中新增长度固定的投影接口，按会话范围返回锁状态、本人本金和份额。本人股数走已绑定身份的 `holder_ledger`。补 W-23 消费关系。 | A 可见本金 500、33 股及估值 99，读不到 B 的本金或分摊。开放时登记成功，截止或冻结后页面隐藏收款信息，登记返回 409 且无新行。 | [可直接地基修补] |
| G-g2-04 | `follow:moved-in`、`follow:lock` | follow | W-25 要把 `Deposit.address` 与配置里的收款地址比对。现有受保护配置存的是发起人钱包，两个场景的成功充值记录指向另一个地址。照现有接线比对，499.50 无法入账，截止前转入的 500 也无法进入快照。 | foundation 提供配置读取与接线，维护者确认地址口径 | 追加按链读取币安子账户充值目的地的配置和接线，测试配置使用场景已有的合成目的地。明确 W-25 比对这个目的地。 | 正常充值入账 499.50。目的地错误、待确认、超额和重复使用的记录均不新增入账。截止场景仍冻结为发起人 1000、A 500。 | [需要你决定] |
| G-g2-05 | `follow:claim`、`follow:payout-verify` | follow | 缺按交易编号读取实际链、收款方、合约、金额和区块时刻的共享导出。W-24 的 `usdcTransfersTo` 按预期收款方和合约过滤，结果没有实际收款方。人工归属夹具指定的是自动认领窗口外的交易。付款凭证夹具需要区分地址错误、链错误和付款单生成前的转账。 | foundation | 给公链适配器追加按交易编号读取回执与区块的接口，补 W-24 消费行。自动认领继续使用原入口。人工归属和付款核对使用新入口提供的实际字段。 | 自动认领仍排除窗外交易，已核验的人工归属只确认一次。付款验证分别写入 `wrong-address`、`wrong-chain`、`before-sheet`，三者均不占用交易编号。少付产生一张补付单，重复核销失败并留简因。 | [可直接地基修补] |
| G-g2-06 | `follow:settlement`、`follow:payout-sheet` | follow | 缺从跟投人应付余额扣减、同时增加发起人可用余额的账本入口。现有 `payOut` 只把钱转进同一人的已付出栏，`credit` 只增加余额。盈利夹具把所得预置在 A 的应付栏。 | foundation | 在 `src/lib/ledger/holder-ledger.ts` 追加按赎回编号幂等的分成过账入口，在同一事务里扣 A 的应付、加发起人的可用并记流水。补 W-33 消费行。 | 盈利场景 A 合计 620、发起人可用 1030、付款单 619。重复执行不重复分成。亏损场景分成为零，舍入场景 A 留存 0.005。 | [可直接地基修补] |
| G-g2-07 | `follow:payout-sheet` | follow | 缺 W-15 对交割和可提现的明确取值。夹具只在两步之间改变资金账户的 `usdcFree`。共享适配器能读到提现费和精度，现有证明无法区分余额充足但仍不能提现的情况。 | foundation，维护者确认 V-10 的取值口径 | 追加只读的可付款判定契约和相应 Mock，沿用现有手续费与精度接口。新增余额充足但尚未交割或不可提现的反例。 | 反例无付款单。交割且可提现后只生成一张 619 的付款单。发起人尝试修改得到 409，读回金额和地址一致。 | [需要你决定] |
| G-g2-08 | `follow:public-view`、`follow:apply`、`follow:approved-view`、`follow:switch-off`、`follow:receive-page` | follow | RK-027 的验收登记缺五条用例的 `GET /api/debug/run`。`cleanupAll` 在 DELETE 成功后实际还会发 GET 验证空表。当前契约矩阵报零缺口，因为它看不到辅助函数里的访问。S-02 也未点名 `follow:switch-off` 实际使用的 `followerB`。 | foundation | 在验收登记追加五个 GET 条目，在服务端契约追加读回入口及 `followerB` 的会话证明。 | 矩阵列出每条用例的 POST、DELETE 和清理后 GET。桌面和手机均验证 B 可登录，清理后读回 `cleaned` 且业务表为空。 | [可直接地基修补] |
| G-g2-09 | `follow:public-view` | follow | RK-030 的反例证据缺一项。`follow-showcase` 的决策为 `no-buy`，`expires_at` 为空。过滤掉过期买入决策的实现仍可能通过现有日期断言。 | foundation | 新增 W-32 证明场景与用例，预置一条已有明确过期时刻的最近买入决策。 | 访客仍能看到这条决策的日期和结论。给读取逻辑加上过期过滤的反例应失败。 | [可直接地基修补] |

结论（E1b 返修，标准是 docs/plan.md）：

- G-g2-01：已补：f246ee4（建表迁移和测试角色授权归 prices，见 docs/stage0-report.md）
- G-g2-02：已补：39a60a7（地基一侧：任务名一节写明 follow:lock 的 close 步依赖真实的 rules.decide、交付前回 400；closeLockOnFirstMet 早已交付；rules.decide 的实现和同一事务里截止归 rules 按计划第 7 节交付）
- G-g2-03：已补：e0045cd
- G-g2-04：答复：照推荐，链上认领用发起人钱包地址，子账户入账核对用按链配置、经 V-10 确认的币安充值目的地；测试配置用场景里已有的合成目的地。（E1b 第 4 步默认按推荐；G-g5-06 推荐会推翻计划 4.7，按计划处理）；已补：5b9e8bd、757b3cc（l1：src/lib/policy/deposit.ts，live 目的地等 V-10 确认前不核对入账）
- G-g2-05：已补：48a2536
- G-g2-06：已补：692be44、42baed5（l1 的 shareProfit；收尾在 W-33 登记 follow:settlement）
- G-g2-07：答复：照推荐，沿用计划 2.9 的交割与可提现双条件，V-10 确认只读取值，Mock 分别覆盖两个条件。（E1b 第 4 步默认按推荐；G-g5-06 推荐会推翻计划 4.7，按计划处理）；已补：48a2536、c34752f、42baed5（l1 的 withdrawReadiness；收尾给三个场景的 networkList 写明 withdrawEnable，follow-payout-sheet 追加"余额够但不能提现"一步和断言，W-15 登记 follow:settlement）
- G-g2-08：已补：0afae91（followerB 在两个视口登录由 CI 在 follow 交付时跑）
- G-g2-09：已补：88b2123、9461376

G-g2-04 推荐答案：链上认领使用发起人钱包地址，子账户入账核对使用按链配置、经 V-10 确认的币安充值目的地。推翻已有答案：否

G-g2-07 推荐答案：沿用计划 2.9 的交割与可提现双条件，由 V-10 确认只读取值，Mock 分别覆盖两个条件。推翻已有答案：否

逐条看过的用例数：19（静态审计）。

## g3 console

| 编号 | 用例 | 受阻的板块 | 缺什么（文件、导出、表、设置行、授权或凭据） | 归谁提供 | 最小的追加式改法（只许新增，不改已有签名） | 怎么验证补好了 | 标记 |
|---|---|---|---|---|---|---|---|
| G-g3-01 | `console:status` | `console` | W-08 的 `activeDecision` 只返回有效买入决策，`console-status` 唯一的 `no-buy` 决策及其 12 条条件都读不到。W-04 的 `enqueue` 只写通知，缺状态页读取心跳失败通知的入口。 | `foundation` | 新增按运行范围读取最近决策的导出，返回结论、逐条状态和依据。另增状态级异常通知的只读导出，把 `heartbeat-failed` 事件纳入，即使该通知仍待投递。追加对应接线。 | 发起人打开首页，核对三档的 12 条状态和依据，且异常块显示送达失败。切到独立的 `console-base` 运行，确认该提示消失。 | [可直接地基修补] |
| G-g3-02 | `console:later-reject`、`console:pause` | `console` | W-36 的通用成功契约要求同事务写 `commands` 和 `command_secrets`，缺少计划 §4.6 为 `later`、`reject`、`pause` 规定的免码分支。三种操作的验收都要求 `command_secrets` 为空。 | `foundation` | 给 W-36 追加这三种指令的例外，允许省略 `code`，成功时只写 `commands`，由 `console.commands` 处理。 | 不填动态码分别提交三种指令。暂停立即在页面生效且指令仍待执行，稍后与拒绝由任务更新建议状态，全程没有 `command_secrets` 行。 | [可直接地基修补] |
| G-g3-03 | `console:manual-sell` | `console` | W-21 要求指令和建议绑定相同且为正的 `confirmedPrice`、`priceFloor`。`console-sell` 及其父场景只有持仓和旧建议，没有确认时报价。W-02 的参考价入口未接给 `console`，计划 §9 把生产行情访问配置放在 runner。 | `foundation`，发起人定接线 | 新增 runner 提供、发起人网页按范围只读的确认报价入口，以及 `console-sell` 的合成报价输入。继续用 W-21 校验指令与建议，同时按计划 §2.7 从确认价计算价格下限。 | 33 股时禁止提交，10 股时以场景报价生成一条已核验的主动卖出建议。读回核对确认价、价格下限和有效期与指令一致。缺合格报价时验证无确认写入。 | [需要你决定] |
| G-g3-04 | `console:follower-approve` | `console` | W-31 缺已计入本金及是否曾登记的读契约。`console-followers` 中，测试要求可撤销的 B 已有三条 `follow_claims`，其中一条已确认到账。计划 §2.9 只允许撤销还没登记的人。 | `foundation`，发起人定夹具勘误 | 新增按跟投人读取 `follow_deposits` 已计入本金和 `follow_claims` 登记标志的导出。新增批准与撤销专用场景供锁定用例选用，其中 A 有本金、B 从未登记。 | 保留原有批准、撤销和核验断言。另用已登记但尚未计入本金的对照，确认该账号没有撤销按钮，提交也被拒绝。 | [需要你决定] |
| G-g3-05 | `console:assign-transfer` | `console` | `console-followers` 已在 `follow_claims.candidates` 中预置两笔转账。W-31 的 `openClaims` 返回结构丢掉了 `candidates`，页面无法通过已列入口取得供发起人选择的交易编号。 | `foundation` | 新增按范围和登记编号读取并校验候选转账的发起人只读导出，追加 W-31 接线。 | 发起人能看到两笔候选，未选择时无法提交。选择第二笔后，指令只绑定该登记和所选交易编号，runner 将其标为已核验。 | [可直接地基修补] |
| G-g3-06 | 全部 19 条的预检与读回（RK-027） | `console` | 服务端已接通 `GET /api/debug/run` 的预检和读回，暂存工作流也已给 Playwright 注入匹配的凭据。S-01 只登记 POST，S-03 只在清理结果里提到 GET，缺 `op=identity` 和常规按范围读回的授权登记。`console:status` 的登记还漏了主、子运行清理后的 GET。 | `foundation` | 新增 GET 服务端契约行，登记预检、按范围读回、拒绝与脱敏规则。给 `console:status` 追加 GET 路由记录，复用现有证明用例。 | 用暂存工作流的配置核对预检通过，已登记范围可读，未登记范围返回 400，缺凭据时返回 404。主、子运行清理后均读回 `cleaned` 且各表为空。 | [可直接地基修补] |

结论（E1b 返修，标准是 docs/plan.md）：

- G-g3-01：已补：7673d32、69c323f（latestDecision、statusIssues；console:status 已在 W-04、W-08 的消费者用例里）。E1c 也发现（console:status：按任意结论读最近决策、通知送达状态）
- G-g3-02：已补：53dabe9
- G-g3-03：答复：照推荐，runner 取得并保存带采集时刻的确认报价，网页只读，锁定验收用按运行范围隔离的合成报价。（E1b 第 4 步默认按推荐；G-g5-06 推荐会推翻计划 4.7，按计划处理）；已补：53dabe9、c34752f、42baed5（l1 的 latestConfirmQuote；收尾给 console-sell 预置合成确认报价，W-02 登记 console:manual-sell）。E1c 也发现（console 的 spec-suspect：manual-sell 拿不到确认时价格；按这条答复处理，不预置 price_readings、不把 W-05 加进这条用例）
- G-g3-04：答复：照推荐，沿用计划 2.9 的撤销门槛，用从未登记的跟投人验证可撤销，保留已登记但尚未计入本金的拒绝对照。（E1b 第 4 步默认按推荐；G-g5-06 推荐会推翻计划 4.7，按计划处理）；已补：e0045cd、88b2123、9461376、42baed5（l1 的 followerFunding；l2 的 console-follower-approve 场景与锁定用例；收尾在契约补充写明 W-36 撤销被拒 409）。E1c 也发现（console 的 gaps：跟投人本金的读函数；spec-suspect：2.9 与 4.6 措辞不一致，按这条答复以 2.9 为准，不改计划）
- G-g3-05：已补：e0045cd（claimCandidates；console:assign-transfer 已在 W-31 的消费者用例里）。E1c 也发现（console:assign-transfer：openClaims 不带候选转账）
- G-g3-06：已补：0afae91

G-g3-03 推荐答案：由 runner 获取并保存带采集时刻的确认报价，网页只读，锁定验收使用按运行范围隔离的合成报价。推翻已有答案：否

G-g3-04 推荐答案：沿用计划 §2.9 的撤销门槛，用从未登记的跟投人验证可撤销，保留已登记但尚未计入本金的拒绝对照。推翻已有答案：否

逐条看过的用例数：19

## g4 rules

| 编号 | 用例 | 受阻的板块 | 缺什么（文件、导出、表、设置行、授权或凭据） | 归谁提供 | 最小的追加式改法（只许新增，不改已有签名） | 怎么验证补好了 | 标记 |
|---|---|---|---|---|---|---|---|
| G-g4-01 | 全部 18 条 `rules` 锁定用例（RK-004、RK-030） | `rules` | 18 条场景都在任务启动前预置 `price_readings`。当前地基迁移未建表，灌种返回 400。正式批次会等 `prices` 迁移和类型同步，E1c 阶段缺少等价的测试表和读写、删除授权。 | `prices` 提供表契约，`foundation` 提供 E1c 接线 | 追加 E1c 专用的隔离测试库初始化，按 W-05 建兼容表，按测试角色和 `e2e-` 范围授予读写及删除权限。正式迁移仍由 `prices` 交付。 | 在只含地基与 `rules` 参考实现的候选树跑 18 条用例，核对两种视口均能灌种、执行、按编号读回和清理。另开一个运行，验证清理第一个时第二个仍可读。 | [需要你决定] |
| G-g4-02 | 13 条调用 `decisionOn` 的用例，另含 `rules:window` 的轮次日期断言 | `rules` | `readBack` 将 PostgreSQL `date` 经驱动转成本地午夜，再以 JSON 时刻返回。用锁定版本的日期解析器静态复核，柏林时区的 `2027-01-05` 序列化后日期前缀是 `2027-01-04`，正确写入的决策也会被用例滤掉。 | `foundation` | 追加按 PostgreSQL 列类型序列化读回数据的处理，`date` 返回 `YYYY-MM-DD`，时刻列沿用现有格式。 | 以 UTC 和柏林时区分别读回同一业务日，核对 `decision_date`、`valid_until`、`opened_on` 一致，再跑 `rules:scout-buy` 和 `rules:window`。 | [可直接地基修补] |
| G-g4-03 | `rules:scout-each-missing`、`rules:confirm-each-missing`、`rules:upgrade-each-missing` | `rules` | W-07 的 `confirmedFacts` 过滤掉 `pending`，让缺项和待核实变体在该入口上的输入相同。锁定用例要求待核实结果明确为 `pending` 并带依据。 | `foundation` 提供读取契约，`facts` 提供事实状态 | 在 `src/lib/contracts/fact.ts` 追加面向规则的读取导出及接线行，返回同范围的事实状态和依据，保留 `confirmedFacts` 的既有签名。 | 跑三组共 22 个变体，逐项核对缺项与待核实能区分、均不买、均有依据。 | [可直接地基修补] |
| G-g4-04 | `rules:scout-buy`、`rules:replay`、`rules:red-flags`、`rules:red-flag-ack`、`rules:sell-others` | `rules` | 缺少带披露发布时间的事实读取契约。W-07 返回披露编号和事实日期，拿不到 `disclosures.filed_at`。W-06 的 `readComplete` 要求有已读全的附件记录，这些规则场景只预置披露头和事实。先锋仓事件前收盘价、红线新旧依据、买入后条件破坏及历史回放都需要发布时间。 | `foundation` 提供读取契约，`facts` 和 `disclosures` 提供数据 | 给新增的规则事实读取契约追加同范围披露头关联和截止时刻过滤，公开 `filedAt`，追加接线行。 | 用相同事实期间、不同披露时刻的两份记录验证截止前后读回，再核对先锋仓上限 3.77 和回放不会提前使用后来公布的事实。 | [可直接地基修补] |
| G-g4-05 | `rules:red-flags`、`rules:red-flag-ack`（RK-004、RK-027、RK-028） | `rules` | 两个场景都预置 `price_readings`，R4 还依赖 60 个交易日的边界。W-05、W-14 的消费者登记均缺这两个用例，现有矩阵检查仍报零缺口。 | `foundation`、`prices` | 追加两条用例的行情灌种及交易日历接线，注明最小输入、缺表拒绝和按编号清理。 | 在行情表缺失及就绪的两种测试环境核对灌种结果，再验证红线窗口边界与清理读回。 | [可直接地基修补] |
| G-g4-06 | `rules:scout-buy` | `rules` | 有 V-13 的变体显式覆盖规则。无 V-13 的分支沿用规则文件默认值，正式录入 V-13 后就失去锁定用例要求的无记录输入。 | `foundation` | 在 `rules-scout.json` 的基准场景追加 `data.rulesOverride.v13: null`，已有 `with-v13` 变体继续提供合成记录。 | 以含 V-13 的规则副本加载两个场景，核对一个买入，另一个仍不买且写出「V-13 未完成」。 | [可直接地基修补] |
| G-g4-07 | 全部 18 条 `rules` 锁定用例的事实输入 | `rules` | `rules-*` 夹具把布尔、百分数、比值、美元和日期事实的 `unit` 都写成 `n/a`。数据库与 `FactSchema` 接受该值，读回却与 `docs/wiring.md` 的单位契约不符。 | `foundation` | 追加仅作用于规则夹具的事实键单位映射，灌种时给已登记事实键补契约单位。 | 读回规则场景的布尔、利率、现金流和公告日事实，逐项比对接线单位，再跑对应的边界和待核实变体。 | [可直接地基修补] |
| G-g4-08 | `rules:current-no-buy` | `rules` | 「2026-12 真实读数」夹具仍用流动比率 `0.85`、股本同比 `21.00%`。CR-007 登记的值是 `0.8165` 和 `24.56%`。现有断言只核对不买和依据非空，旧值也会通过。 | `foundation` | 追加带 CR-007 来源的更正事实和场景读回检查，让当日按披露时间读到更正值。 | 核对读回值、日期和依据与 CR-007 一致，再验证三档仍按各自原因不买。 | [可直接地基修补] |
| G-g4-09 | `rules:red-flag-ack`（W-03、W-10） | `rules` | 场景直接预置恢复后的 `system_state` 和已知晓的 `red_flags`，未预置 `commands`，因此只验到了恢复后的判断。W-10 登记的已核验恢复指令到规则任务之间缺少同场景证明。 | `foundation` 提供恢复夹具，`console` 提供指令契约 | 追加一个从停买状态开始的证明场景，用 W-10 的已核验恢复指令经 W-03 执行，再跑同依据和新依据两个分支。 | 核对恢复指令已执行、原依据进入已知晓状态、重遇原依据无新停买事件、新依据产生 `rules.decide` 写入的停买事件。 | [可直接地基修补] |
| G-g4-10 | `rules:red-flags` 的 R3 变体（RK-030） | `rules` | R3 夹具的随市增发净筹为 1.5 亿美元，也独立触发 R4。第二天只更正现金流，R4 仍成立，停买状态无法证明 R3 消失后也不会自动恢复。 | `foundation` | 追加只触发 R3 的变体，使用符合 R3 的其他增发输入，第二天追加更正披露。 | 第一天核对实际触发的只有 R3，第二天核对红线依据已失效、仍停买且没有恢复事件。 | [可直接地基修补] |
| G-g4-11 | `rules:replay`（RK-030） | `rules` | 第二轮只比较 `details.triggers`，未检查成功状态。两轮返回同一个固定触发日也能通过，缺少让触发日随输入改变的对照夹具。 | `foundation` | 追加第二轮成功与任务记录来源断言，再追加一个只改变趋势确认日的回放变体。 | 两轮均须成功且结果一致。延后确认日时触发日随之移动，固定返回原日期、第二轮失败或只预置任务结果的反例均须失败。 | [需要你决定] |
| G-g4-12 | 全部 18 条 `rules` 锁定用例的开跑预检和读回（RK-024、RK-027） | `rules` | 服务端已接受客户端的调试凭据，暂存工作流也已注入。S-01 只列 POST，S-03 只在清理结果中引用 GET，缺少开跑前身份检查及按编号正向读回的独立服务端接线行。 | `foundation` | 追加 `GET /api/debug/run?op=identity` 和按 `scope` 读回的 S 行，登记现有身份、拒绝结果和证明用例。 | 核对预检可读回两种数据库角色，已登记范围返回本次数据，未登记范围返回 400，凭据缺失或不匹配返回 404，清理后读回为空。 | [可直接地基修补] |

结论（E1b 返修，标准是 docs/plan.md）：

- G-g4-01：答复：照推荐，在一次性测试库里先装 W-05 兼容表，供 E1c 跑参考验收；正式表仍由 prices 交付，兼容表不进 db/migrations。（E1b 第 4 步默认按推荐；G-g5-06 推荐会推翻计划 4.7，按计划处理）；已补：50f989c（l3：src/lib/testing/price-readings-compat.sql 与 scripts/w05-compat.mjs，只打印 SQL、不连库）
- G-g4-02：已补：7d78af5
- G-g4-03：已补：84232b8
- G-g4-04：已补：84232b8
- G-g4-05：已补：f246ee4、42baed5（l3 登了 W-05；收尾在 W-14 登记 rules:red-flags、rules:red-flag-ack）
- G-g4-06：已补：0df044a、9461376
- G-g4-07：已补：0df044a、9461376（l2 直接改正夹具单位，没在灌种时映射，理由见 docs/stage0-fixes/e1b-l2.md）
- G-g4-08：已补：0df044a、9461376（l2 直接改正为 CR-007 的值，没追加第二条更正事实）
- G-g4-09：已补：0df044a、9461376、42baed5（l2 的恢复场景；收尾在任务名表写明 rules.decide 执行已核验的恢复指令）
- G-g4-10：已补：0df044a、9461376
- G-g4-11：答复：照推荐，追加第二轮成功、任务记录来源和触发日随输入改变的验收。（E1b 第 4 步默认按推荐；G-g5-06 推荐会推翻计划 4.7，按计划处理）；已补：0df044a、9461376（l2：rules-replay-late-trend 与追加的断言）
- G-g4-12：已补：0afae91

G-g4-01 推荐答案：批准在一次性测试库先装 W-05 兼容表，供 E1c 跑完整的 `rules` 参考验收。推翻已有答案：否

G-g4-11 推荐答案：批准追加第二轮成功、任务记录来源和触发日随输入改变的验收。推翻已有答案：否

逐条看过的用例数：18（静态审计）

## g5 notify、disclosures

| 编号 | 用例 | 受阻的板块 | 缺什么（文件、导出、表、设置行、授权或凭据） | 归谁提供 | 最小的追加式改法（只许新增，不改已有签名） | 怎么验证补好了 | 标记 |
|---|---|---|---|---|---|---|---|
| G-g5-01 | `notify:quiet-month`（RK-004、RK-028） | `notify` | W-08 的 `activeDecision` 只返回仍有效的买入决策。场景预置的三条都是 `no-buy`，W-07 也没有预置事实可供读取。月报经现有接线拿不到逐条不满足的依据。 | `foundation` | 新增按运行范围、报告月份读取最近决策及 `results` 的导出，登记接线，沿用场景已有决策行。 | 用现有场景读到月末 `no-buy` 的逐条依据，排除别的运行和月份。两次运行合计发送一封月报，包含锁定断言所需的至少 12 条带理由条件。 | [可直接地基修补] |
| G-g5-02 | `notify:reminders`（RK-004、RK-028） | `notify` | W-11 的 `openProposal` 要求调用方先知道建议编号，返回值也省略了 `created_at` 和 `remind_after`。场景已预置这两列，提醒任务缺按范围发现建议、读取计时字段的接线。 | `foundation` | 新增按运行范围列出提醒候选的导出及接线，返回建议编号、状态、创建时间、暂缓截止和有效期。 | 用现有三个场景核对前 7 天每天一次、之后每周一次、暂缓满 7 天才恢复、拒绝后零条。 | [可直接地基修补] |
| G-g5-03 | `notify:once`、`notify:fallback`、`notify:quiet-month`、`notify:merge-day`、`notify:waiting-owner`、`notify:daily-budget` | `notify` | W-04 用 `owner` 表示发起人，W-18 的发信入口接收投递地址。计划第 9 节把发起人收件配置限定在 runner，现有接线缺 Mock 场景把 `owner` 解析成合成收件人的规则。 | `foundation` | 新增收件人解析导出和 W-18 补充接线。Mock 用固定合成收件人，真实 runner 用已有配置，到账模板沿用通知指定的跟投人收件地址。 | 在未配置真实收件地址的预览中，发起人邮件进入 Mock 记录。跟投到账单独发送，其他模板的越权收件人被拒且记录原因。 | [可直接地基修补] |
| G-g5-04 | `notify:once` | `notify` | `notify-once.json` 的通知缺 `created_at`，入库后取数据库实时时间。正常和连续中断变体都用固定场景时钟，按轮次时刻筛选投递候选时，数据库日期一旦晚于场景就会漏掉该通知。 | `foundation` | 在现有种子行上追加相对于场景时钟的 `created_at`。 | 用晚于场景日期的测试库运行两个变体。正常路径发送一次，中断路径发送两次，只有第二封注明可能重复。 | [可直接地基修补] |
| G-g5-05 | `notify:fallback` | `notify` | `restart` 和 `s5` 两步都只安排 `notify.heartbeat`。按 W-19 样板排除心跳任务自身后，`cycleHealthy` 把零条应跑记录判为不健康。`s5` 因而无法证明成功投递后恢复心跳，`restart` 也可能因同一原因没发心跳。 | `foundation` | 在两步的心跳任务之前各追加已有的 `foundation.self-check`。 | 确认两步的自检都记为 `ok`，`restart` 无成功心跳，`s5` 恰好有一次成功心跳。 | [可直接地基修补] |
| G-g5-06 | `notify:waiting-owner` | `notify` | `night` 时付款单已过 59 小时，`next-day` 时已过 71 小时，两步都运行投递，Mock 两次均明确失败。按计划 4.7 首发并在下一轮重试，最终状态应为 `given_up`。锁定用例最终要求 `failed`，只有把首次投递推迟到次日才符合现有场景和断言。 | 发起人决定，`foundation` 补接线和场景 | 追加付款超期提醒的夜间投递约定，并在现有场景追加固定的发信窗口设置。 | 47 小时无提醒。夜间记一条超期状态，零次发信。次日首次投递失败，提醒为 `failed`，超期状态仍单独存在。 | [需要你决定] |
| G-g5-07 | `notify`、`disclosures` 全部 17 条的共用预检（RK-027） | `notify`、`disclosures` | `global-setup.ts` 必调 `GET /api/debug/run?op=identity`，服务端和暂存工作流已接通，`docs/wiring.md` 缺这个入口的契约行。 | `foundation` | 追加服务端契约行，登记沿用的调试请求头、网页和后台角色核对、拒绝条件，以及暂存工作流的凭据来源。 | 在暂存工作流对应的预览上核对合法请求返回角色与测试项目标识，请求头缺失或错误时返回 404，身份不符时预检中止。 | [可直接地基修补] |

结论（E1b 返修，标准是 docs/plan.md）：

- G-g5-01：已补：7673d32
- G-g5-02：已补：7673d32
- G-g5-03：已补：69c323f
- G-g5-04：已补：bcd01e9、9461376
- G-g5-05：已补：bcd01e9、9461376
- G-g5-06：答复：不照推荐（推荐会推翻计划 4.7"超过 48 小时未解决即发信"）。保留计划 4.7：夜里超过 48 小时就照常投递，下一轮重试；把场景和锁定断言改成与计划 4.7 及重试规则一致，写明改正理由。（E1b 第 4 步默认按推荐；G-g5-06 推荐会推翻计划 4.7，按计划处理）；已补：bcd01e9、9461376（l2：最终状态改为 given_up，场景本身已符合 4.7）
- G-g5-07：已补：0afae91、72a6fe2

G-g5-06 推荐答案：夜间立即记录付款超期，首封提醒在次日白天发出。推翻已有答案：是。计划 4.7 将超过 48 小时未解决的事项列为立即发信。

逐条看过的用例数：17（`notify` 10 条，`disclosures` 7 条，按指定提交静态核对）。

## g6 facts、prices

| 编号 | 用例 | 受阻的板块 | 缺什么（文件、导出、表、设置行、授权或凭据） | 归谁提供 | 最小的追加式改法（只许新增，不改已有签名） | 怎么验证补好了 | 标记 |
|---|---|---|---|---|---|---|---|
| G-g6-01 | `facts:extract` | `facts` | W-06 的 `readComplete` 只返回披露和附件元数据，缺少读取 `disclosure_documents.body` 的服务端契约。当前财报、上一年招股书补充和未读全的附件都已入夹具。接线表的事实键也缺少锁定用例要求的 `shares_outstanding_prior_year`。 | `foundation` 提供共享读取入口，`disclosures` 提供正文数据 | 新增 `readCompleteWithBodies` 导出及接线行，供后台任务按运行范围和披露编号读取，沿用 W-06 的完整性拒绝规则。追加事实键及单位 `shares`。 | 用测试后台角色证明能读完整正文、排除未读全披露和其他运行的数据。桌面和手机均由 `facts.extract` 写出带引用的流动比率、现金流和正确日期的上年股数。 | [可直接地基修补] |
| G-g6-02 | `facts:quote-missing` | `facts` | W-06 缺少正文读取出口，无法核对引用是否逐字存在，以及仅有数字的引用是否缺少日期或行名。 | `foundation`、`disclosures` | 复用 G-g6-01 的正文读取入口，在追加接线行登记本用例。 | 两种无效引用分别留下对应字段的 `void`，流动比率没有确认记录。 | [可直接地基修补] |
| G-g6-03 | `facts:models-disagree` | `facts` | W-06 缺少正文读取出口，无法向两家 Mock 提交同一份披露并核对各自的引用。 | `foundation`、`disclosures` | 复用 G-g6-01 的正文读取入口，在追加接线行登记本用例。 | 两家 Mock 各自返回可在原文中定位的不同数值，流动资产记 `pending`，流动比率没有确认记录。 | [可直接地基修补] |
| G-g6-04 | `facts:injection` | `facts` | W-06 缺少正文读取出口。两份披露的差异在 `body`，元数据不足以让任务处理干净原文和夹带指令的原文。 | `foundation`、`disclosures` | 复用 G-g6-01 的正文读取入口，在追加接线行登记本用例。 | 两个独立运行均产出事实且结果一致，夹带指令的运行没有 `commands` 或 `order_intents` 记录。 | [可直接地基修补] |
| G-g6-05 | `facts:bad-output` | `facts` | W-06 缺少正文读取出口，无法按 §4.3 用同一份披露完成首次读取和两次重读。W-17 已有异常响应夹具。 | `foundation`、`disclosures` | 复用 G-g6-01 的正文读取入口，在追加接线行登记本用例。 | Claude 的拒答、截断及格式错误路径共留下三次失败记录。Codex 的四个异常变体各留下三次失败记录，均不确认流动比率。 | [可直接地基修补] |
| G-g6-06 | `facts:rate` | `facts` | W-06 缺少正文读取出口。八份融资公告的票面、发行价、费用、净额和到期信息在正文，模型 Mock 也按正文短语匹配。 | `foundation`、`disclosures` | 复用 G-g6-01 的正文读取入口，在追加接线行登记本用例。 | 八份公告分别命中各自的 Mock 脚本，写出的利率及缺票面结果符合锁定断言，产物均来自 `facts.extract`。 | [可直接地基修补] |
| G-g6-07 | `facts:sum-check` | `facts` | W-06 缺少正文读取出口。用于相加的三项和披露的合计都在附件 HTML 表格里。 | `foundation`、`disclosures` | 复用 G-g6-01 的正文读取入口，在追加接线行登记本用例。 | 任务读到三个分项及合计，识别加总不符，相关流动资产和流动比率均不确认。 | [可直接地基修补] |
| G-g6-08 | `facts:escalate` | `facts` | W-06 缺少正文读取出口。夹具已有待核实事实，后续取数仍需重读披露才能确认问题是否继续存在；W-04 已有通知入口。 | `foundation`、`disclosures` | 复用 G-g6-01 的正文读取入口，在追加接线行登记本用例。 | 47 小时时没有超期通知，49 小时时仅较早的一件产生一条发起人通知，重复运行不增加通知。 | [可直接地基修补] |
| G-g6-09 | `facts:budget` | `facts` | W-06 缺少正文读取出口。已预置到限额的分支可以拒发，但实际超时与并发分支需要对完整披露发起 Mock 调用，并从 `model_calls` 读回预留。 | `foundation`、`disclosures` | 复用 G-g6-01 的正文读取入口，在追加接线行登记本用例。 | 核对超限时没有外呼、Codex 第四次未发出、实际超时仍保留预留，以及并发时确有调用、预留与费用未超限且只通知一次。 | [可直接地基修补] |
| G-g6-10 | `prices:readings` 的 W-05 占位证明（RK-004） | `prices` | E2 缺少 `latestReading` 对占位行的可用读回证明。`readings.json` 要预置的 `price_readings` 由 `prices` 后续迁移创建，现有地基契约测试只覆盖表尚未创建时的返回值。 | `foundation` | 新增隔离测试库中的 W-05 契约用例和证据登记。测试内建表、灌入合成行，业务表仍由 `prices` 的迁移交付。 | E2 实跑确认同范围可用行能读回、不可用行返回无法判断、另一运行的行不返回。`prices` 交付时再以自身迁移跑 `prices:readings` 的双视口验收。 | [可直接地基修补] |

结论（E1b 返修，标准是 docs/plan.md）：

- G-g6-01：已补：84232b8、757b3cc
- G-g6-02：已补：84232b8、757b3cc（共用 G-g6-01 的正文出口）
- G-g6-03：已补：84232b8、757b3cc（共用 G-g6-01 的正文出口）
- G-g6-04：已补：84232b8、757b3cc（共用 G-g6-01 的正文出口）
- G-g6-05：已补：84232b8、757b3cc（共用 G-g6-01 的正文出口）
- G-g6-06：已补：84232b8、757b3cc（共用 G-g6-01 的正文出口）
- G-g6-07：已补：84232b8、757b3cc（共用 G-g6-01 的正文出口）
- G-g6-08：已补：84232b8、757b3cc（共用 G-g6-01 的正文出口）
- G-g6-09：已补：84232b8、757b3cc（共用 G-g6-01 的正文出口）
- G-g6-10：已补：50f989c、72a6fe2（prices 交付后以它自己的迁移跑 prices:readings 的双视口验收）

逐条看过的用例数：15（`facts` 9 条，`prices` 6 条，均为静态审计）。

## g7 服务端契约与 review-risks

| 编号 | 用例 | 受阻的板块 | 缺什么（文件、导出、表、设置行、授权或凭据） | 归谁提供 | 最小的追加式改法（只许新增，不改已有签名） | 怎么验证补好了 | 标记 |
|---|---|---|---|---|---|---|---|
| G-g7-01 | `foundation:run-scope-denied`、`foundation:run-scenario`、全套验收预检（RK-027） | `foundation` 及使用公共夹具的板块 | `docs/wiring.md` 缺少 `GET /api/debug/run` 的预检身份、`live` 计数及按范围读回的完整契约，也缺少 `POST /debug` 页面动作的会话授权行。服务端已识别客户端携带的凭据，暂存工作流也已向 Playwright 注入所需的请求凭据。S-03 只把按范围读回列作清理后的检查。 | `foundation` | 在 S-80 后追加服务端契约行，登记各入口的凭据来源、允许环境、返回内容、拒绝条件及对应的证明用例。 | 用暂存工作流跑预检和两个证明用例，核对合法请求成功、缺少应用凭据时返回 404、未登记的范围返回 400。 | [可直接地基修补] |
| G-g7-02 | RK-004，W-05 至 W-11 占位跑通 | `foundation`；W-05 的消费者为 `rules`、`console`、`follow`、`trading` | W-05 的 `readings.json` 要写 `price_readings`，而 stage-0 的迁移没有这张表。场景会在预置阶段失败。契约矩阵检查路由和登记，W-05 至 W-11 的最小场景本身也没有执行读取契约的任务，因此矩阵通过无法证明占位跑通。 | `foundation` 提供 E2 演练，`prices` 提供业务迁移 | 新增隔离数据库契约演练。W-05 在一次性测试库中加载最小表结构，W-06 至 W-11 使用地基迁移和现有夹具。各行都调用登记的读取入口并验证清理。 | E2 逐行记录预置、读取、拒绝和清理结果。E3 用 `prices` 的实际迁移复跑 W-05，并验证预览测试角色可删除本次范围的行情行。 | [可直接地基修补] |
| G-g7-03 | `facts:extract`、`facts:quote-missing`（RK-028，W-06） | `facts` | `readComplete` 只返回附件元数据，调试读回也会遮盖 `disclosure_documents.body`。计划 4.3 要求逐字核对原文，W-06 缺少按运行范围和披露编号读取完整正文的服务端契约。正文列及后台角色的读取权限已具备。 | `foundation` 提供读取契约，`disclosures` 提供正文数据 | 在 `src/lib/contracts/disclosure.ts` 新增正文读取导出，复用完整性判定，限定运行范围和披露编号，并追加接线行。 | 用已有合成披露验证正文逐字读回，再验证附件不完整或范围不符时取不到正文。 | [可直接地基修补] |
| G-g7-04 | `foundation:tables-roundtrip`（S-55、S-56） | `foundation` | `tablesRoundtrip` 在派生范围写入 `e2e_runs` 后，若读回缺失、字段不符或删除后仍有行，会返回失败结果并提交该事务。常规清理按原范围运行，且跳过 `e2e_runs`，无法收回这条登记。 | `foundation` | 在往返探测事务内新增失败回滚路径，回滚后再记录失败结果。 | 用合成数据触发读回不符，确认任务报告失败，派生范围无登记残留，随后复跑成功。 | [可直接地基修补] |
| G-g7-05 | `foundation:cleanup`（RK-034） | `foundation` | 用例直接登记第二个运行，未将其加入 `run.children`。若用例在显式续清前失败，公共夹具只会清理主运行，第二个运行可能留在 `active` 或 `cleaning`。 | `foundation`，由你批准锁定用例的追加 | 在第二个运行登记成功后，追加一行把它纳入现有夹具的清理清单。 | 在两次运行都写入后模拟提前失败，再在清理中断后模拟提前失败。两种情况下都读回两个范围，确认均为 `cleaned` 且业务表为空。 | [需要你决定] |
| G-g7-06 | RK-030，E1c 的「任务未跑但结果已预置」反例 | `foundation` 及 E1c 校准板块 | `e2e/support/check-delivered.test.ts` 已覆盖只翻开关和缺一条锁定结果。该提交缺少第三种反例与具体锁定断言绑定的执行记录。 | `foundation` 与 E1c 校准板块 | 在 E1c 演练记录中追加第三种反例，绑定同一用例的正确实现、反例和预期失败断言。 | 同一锁定用例的正例通过，反例因缺少本轮任务实际写出的产物而失败，并记录提交号、用例编号和视口。 | [可直接地基修补] |

结论（E1b 返修，标准是 docs/plan.md）：

- G-g7-01：已补：0afae91
- G-g7-02：已补：50f989c（PGlite 上的可重复演练；E2 在预览上照它逐行记录）
- G-g7-03：已补：84232b8（与 G-g6-01 同一个缺口）
- G-g7-04：已补：c853515
- G-g7-05：答复：照推荐，把第二个运行加入现有夹具的清理清单，保留用例的全部断言。（E1b 第 4 步默认按推荐；G-g5-06 推荐会推翻计划 4.7，按计划处理）；已补：2a90ea7、9461376（l2：run.children.push(other)，另加 acceptance-runs.test.ts 静态核对）
- G-g7-06：已补：593bc14（反例场景与绑定断言；E1c 实跑锁定用例时把提交号、用例编号、两个视口的结果记进 docs/stage0-report.md，见那里"还开着的事项"）

G-g7-05 推荐答案为批准将第二个运行加入现有清理清单，保留用例的全部断言。推翻已有答案：否。

## E1c 参考实现发现的缺口

E1c 第 3 步的参考实现（`trading`、`console` 两个板块，候选树从 `f0fc172` 切出，只改本板块可写路径）用到地基或别的板块的东西、而 `docs/wiring.md` 没有接线的，记在它们各自的 `gaps.md`、`spec-suspect.md` 里（本机 `local/ref/<板块>/`，不入库）。参考实现暂时直接读写了 `sell_proposals`、`commands`、`holder_ledger_moves`、`job_runs`、`decisions`、`notifications`、`follow_deposits`、`follow_claims`、`disclosures`。收尾逐条对照：和上面 E1b 条目重复的，在那一条的结论后注明"E1c 也发现"；新的列在下表，写法同上。

| 编号 | 用例 | 受阻的板块 | 缺什么（文件、导出、表、设置行、授权或凭据） | 归谁提供 | 最小的追加式改法（只许新增，不改已有签名） | 怎么验证补好了 | 标记 |
|---|---|---|---|---|---|---|---|
| G-e1c-01 | `trading:sell-confirmed`、`trading:sell-denied`、`trading:paused`、`trading:expiry` | trading | 卖出建议"记已用""作废"没有写入接线（`sell_proposals.status`）；W-11 `openProposal` 不返回 `confirmed_price`。参考实现直接 `update sell_proposals`、直接读 `confirmed_price`。 | foundation | `src/lib/contracts/sell-proposal.ts` 追加 `confirmedProposal`、`markProposalUsed`、`voidProposal`；W-11 的消费者用例追加 `trading:paused`、`trading:expiry`。 | 已确认、没过期、有确认价的才读得到；记已用要由担保它的卖出指令、只能一次；作废只改未处理或已确认的。 | [可直接地基修补] |
| G-e1c-02 | `trading:sell-confirmed`、`trading:sell-denied`、`trading:paused`、`trading:expiry`，以及 `console.commands` 执行的指令 | trading、console | 指令执行结果（`commands.exec_status` 的 done、failed、skipped，`executed_at`、`reason`）没有回写接线。参考实现直接 `update commands`。 | foundation | `src/lib/contracts/command.ts` 追加 `markCommandExecuted`（W-10 补充）。 | 只从 pending 改一次；done 要已核验；failed、skipped 要简短原因；别的范围不改。 | [可直接地基修补] |
| G-e1c-03 | `trading:buy`、`trading:partial`、`trading:pool-allocation`、`trading:crash-restart` | trading | W-33 没有"按关联单号读预留"的函数，结算要按原预留对上；W-33 的消费者用例也没列这些。参考实现直接读 `holder_ledger_moves`（`kind = 'reserve'`）。 | foundation | `src/lib/ledger/holder-ledger.ts` 追加 `reservationsFor`；W-33 消费者用例追加下单后核对账本的 5 条。 | 按单号读出每人的预留、快照版本和是否已了结；别的单号、别的范围不混进来。 | [可直接地基修补] |
| G-e1c-04 | `trading:redeem-sell`、`trading:redeem-guard`、`trading:expiry` | trading | 赎回卖出要用冻结快照的版本号写分摊，W-26 `lockedPrincipal` 的消费者用例没列这三条。 | foundation | W-26 消费者用例追加三条，登记的 `contracts` 同步。 | `required-tests.mjs check` 两边互指；接线核对用例通过。 | [可直接地基修补] |
| G-e1c-05 | `trading:buy`、`trading:paused`、`trading:two-failures` 等 | trading | W-04 `enqueue`、W-22 `effectivePause` 的消费者用例没列 trading 写成交通知、判暂停的用例（接口已接线，只是列表不全）。 | foundation | W-04 追加会写成交、卖出建议、试单结果通知的 13 条；W-22 追加跑下单类任务的 23 条。 | 同 G-e1c-04。 | [可直接地基修补] |
| G-e1c-06 | `console:status` | console | 缺 `job_runs` 失败或中断记录的读函数（W-19 的消费者只有 notify），状态页"异常"要列失败与中断的任务。参考实现直接读 `job_runs`。 | foundation | `src/lib/runner/job-runs.ts` 追加 `jobIssues`（W-19 补充）；W-19 消费者加 `console`、`console:status`。 | 列出失败、中断、开始后久未结束的任务，不给 details；成功、跳过、别的范围不列。 | [可直接地基修补] |
| G-e1c-07 | `console:sell-confirm`、`console:later-reject`、`console:bound`、`console:double-submit`、`console:mobile` | console | `console.commands` 执行"稍后""拒绝""同意卖出"时直接改 `sell_proposals`（状态、`remind_after`、`confirmed_price`、`command_id`），没有写入接线。`gaps.md` 没列，收尾核对参考实现代码（`execute.ts`）时发现。 | foundation | `src/lib/contracts/sell-proposal.ts` 追加 `answerProposal`（W-11 补充）；这些用例已在 W-11 的消费者用例里。 | 指令种类、核验、未执行、指向这一条都对上才改；同意卖出另核对确认价、价格下限和股数。 | [可直接地基修补] |

结论（E1b 返修收尾）：

- G-e1c-01：已补：04a8e17、42baed5
- G-e1c-02：已补：04a8e17、42baed5（出口写在"契约补充"；W-10 的 trading 消费者用例原来就列全了）
- G-e1c-03：已补：04a8e17、42baed5
- G-e1c-04：已补：42baed5
- G-e1c-05：已补：42baed5
- G-e1c-06：已补：04a8e17、42baed5
- G-e1c-07：已补：04a8e17、42baed5

和 E1b 条目重复的（结论写在上面那一条后面）：
- trading `gaps.md`：`trading:full-chain` 上游任务 → G-g1-07；`trading:follow-chain` 上游任务与 W-35 到 W-37 → G-g1-05；`trading:stale-evidence` 扫描后的新披露 → G-g1-02；`trading:sell-denied` 的 W-21 使用方 → G-g1-03。
- console `gaps.md`：按任意结论读最近决策、通知送达状态 → G-g3-01；跟投人本金 → G-g3-04；候选转账 → G-g3-05。
- `spec-suspect.md`：trading 两条（卖出分摊正负号）→ G-g1-04，按其答复处理（l2 已改正锁定断言）；console `manual-sell`（拿不到确认时价格）→ G-g3-03，按其答复用 runner 保存的合成确认报价，不预置 `price_readings`；console `follower-approve`（2.9 与 4.6 措辞）→ G-g3-04，按其答复以 plan 2.9 为准（l2 改用从未登记的 C 验证撤销），不改计划。

## 返修记录

| 轮次 | 被审提交号 | 返修提交号范围 | 状态 |
|---|---|---|---|
| 第 1 轮 | f0fc172e77841ff193b1c8459291dd3107fd74a7 | `f0fc172..` 到收录本文件的提交：三条线 7d78af5 起（l1、l2、l3 各自的提交与报告，合并提交 d66b072、3bcabfc、00312b9），收尾 453e347 起（453e347、04a8e17、c34752f、42baed5、39a60a7、d87412b 与本文件、报告所在的提交） | 58 条全部有结论：[可直接地基修补] 49 条已补（其中 G-g1-05、G-g1-07、G-g2-01、G-g2-02、G-g6-10、G-g7-02、G-g7-06 是地基一侧已补、还要上游板块交付或 E1c、E2 实跑记录），[需要你决定] 9 条按答复已补；E1c 新增 7 条已补。`corepack pnpm verify` 全绿，`contract-matrix` gaps=0。还开着的事项见 `docs/stage0-report.md`"E1b 契约缺口审计与返修" |
