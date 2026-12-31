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
| G-e1c-08 | `follow:redeem-cash`，以及 `trading:follow-chain` 的赎回卖出 | follow | 缺"某笔赎回的卖出单是否都已到终态"的出口（`order_intents` 归 `trading`）；卖完才能把所得转为应付。参考实现直接读 `order_intents`。（E1c 第二轮：`follow` 参考实现，候选树从 `dab7e93` 切出） | foundation | `src/lib/contracts/follow.ts` 追加 `redemptionSellState`（W-28 补充）。 | 只看 `purpose = 'redeem-sell'` 的意向：没有为 `none`，有没到终态的为 `open`，都到终态为 `done`；已成交股数按十进制字符串；别的赎回、别的范围不混进来。 | [可直接地基修补] |
| G-e1c-09 | `follow:passive` | follow | 缺"某位持有人锁定后是否分到过股数"的出口（W-28 `holderAllocation` 只按成交读）；"名下为 0 且锁定后买过"才算已清仓。参考实现直接读 `follow_allocations`。 | foundation | `src/lib/contracts/follow.ts` 追加 `holderBoughtAfterLock`（W-28 补充）。 | 有股数大于 0 的分摊才为真；传了快照版本只看不早于它的；别的持有人、别的范围不算。 | [可直接地基修补] |
| G-e1c-10 | `console:manual-sell`（`console.commands` 重跑时的幂等） | console | 缺"按担保它的指令编号读建议"的出口；`verifiedCommands` 下一轮还会返回已建过建议的主动卖出指令。参考实现直接 `select … from sell_proposals where command_id = …`。 | foundation | `src/lib/contracts/sell-proposal.ts` 追加 `proposalByCommand`（W-11 补充）。 | 读得到这条指令担保的建议；没有、别的范围、编号不是 uuid 都返回 null，不抛错。 | [可直接地基修补] |
| G-e1c-11 | 全部 `rules` 锁定用例（交付时 `pnpm verify` 的单测一步） | rules，以及之后交付的各板块 | 地基单测 `src/lib/debug/run.test.ts` 的 G-g1-07 写死 `rules.decide` 未交付；`rules` 一登记任务，地基用例就失败，"verify 全绿"达不到。举一反三：`evidence.test.ts` 写死 `prices` 未交付、`delivered-gate.test.ts` 读真实交付文件、`contracts.test.ts` 假定共享库没有行情表（同 G2-g6-01）。 | foundation | 未交付的对照改用合成任务名并核对它不在登记里；读交付开关的测试按实际值判断或替换读文件的结果；"表还没建"另开只装地基迁移的库。 | `run.test.ts` 核对合成任务名不在任务登记里；`evidence.test.ts` 按交付文件的实际值比对；`delivered-gate.test.ts` 开关为 false、true 两种都测；`contracts.test.ts` 的缺表对照在只装地基迁移的库里跑。没有把参考实现放进副本实跑（本机不跑 e2e）；`rules` 参考实现报的那一条，原因（写死 `rules.decide`）已去掉。 | [可直接地基修补] |
| G-e1c-12 | `rules.decide` 的 14 条用例；`trading` 下单类 18 条 | rules、trading | W-03 只登了 `transition`。`rules.decide` 要读停买等级和已知晓的红线（`loadState`、`acknowledged`，已存在但没登记）；`trading` 下单前要在只读事务里读模式与暂停级别，参考实现直接 `select mode, pause_level from system_state`。 | foundation | W-03 消费者用例与登记追加这 32 条；契约补充写明后台写状态用 `loadState`、`acknowledged`，只读检查用 `readSystemState`（G2-g3-02 已交付）。 | 登记两边互指；接线普查用例通过。 | [可直接地基修补] |
| G-e1c-13 | `rules:expiry`（场景 `rules-expiry-ready`） | rules | 场景没有 `phase2_delivered`、`lc_effective`；2029-12-28 时 R1 的二期与信用证期限早已过去，按计划先停买，锁定用例要的"买先锋仓"做不到，"只因到期而不买"也证明不了（a7 F15）。（`rules` spec-suspect 第 1 条；不属于 AGENTS 允许的三类 spec_suspect，是场景前提缺项） | foundation | 场景追加两条已确认事实（期间 `2026-Q4`、披露 `0001899123-27-000021`），用例追加"两天都没有红线"的断言；不改原有断言。 | 两条事实读得回、都是确认的布尔真；参考实现的纯函数核对 2029-12-28 买先锋仓第一笔、2030-01-02 只因到期不买。 | [可直接地基修补] |
| G-e1c-14 | `console:assign-transfer` | console | E1c `console` 变异 M-18（"不选候选也能提交"）没被抓到：唯一的"按钮是灰的"断言在填码之前，按钮因没填码也是灰的。 | foundation | 填好码、仍不选候选时再断言一次按钮是灰的；不改原有步骤与断言。 | 静态核对断言排在填码之后、选候选之前；变异在这条断言上失败。 | [可直接地基修补] |
| G-e1c-15 | `console:manual-sell`（生产上的主动卖出） | trading、console | 契约补充"确认报价"写由 `trading.reconcile` 每轮写，它按计划每天 21:00 才跑，白天的报价早已过期，网页提交不了。（`trading` gaps 第 3 条） | foundation，有效期与轮次的冲突要发起人定 | 契约补充改为由 `trading` 每一轮都跑的任务写（参考实现是 `trading.recover`），`trading.reconcile` 照写。 | 锁定用例不受影响（用预置的合成报价）；常规时段一轮 5 分钟与 120 秒有效期的冲突列进报告"需要你决定"。 | [可直接地基修补] |

结论（E1b 返修收尾）：

- G-e1c-01：已补：04a8e17、42baed5
- G-e1c-02：已补：04a8e17、42baed5（出口写在"契约补充"；W-10 的 trading 消费者用例原来就列全了）
- G-e1c-03：已补：04a8e17、42baed5
- G-e1c-04：已补：42baed5
- G-e1c-05：已补：42baed5
- G-e1c-06：已补：04a8e17、42baed5
- G-e1c-07：已补：04a8e17、42baed5

E1c 第二轮（参考实现跟上 `dab7e93` 之后，`rules`、`follow` 新跑，`trading`、`console` 复核；本机 `local/ref/<板块>/`）新增的结论（E1b 第二轮返修收尾）：

- G-e1c-08：已补：3595cd9、c567be6
- G-e1c-09：已补：3595cd9、c567be6
- G-e1c-10：已补：3595cd9、c567be6
- G-e1c-11：已补：bc2b7f5
- G-e1c-12：已补：c567be6
- G-e1c-13：已补：85b09ce
- G-e1c-14：已补：f518a6c
- G-e1c-15：已补：c567be6（写入方改定；有效期与轮次的冲突见报告"需要你决定"）

和 E1b 条目重复的（结论写在上面那一条后面）：
- trading `gaps.md`：`trading:full-chain` 上游任务 → G-g1-07；`trading:follow-chain` 上游任务与 W-35 到 W-37 → G-g1-05；`trading:stale-evidence` 扫描后的新披露 → G-g1-02；`trading:sell-denied` 的 W-21 使用方 → G-g1-03。
- console `gaps.md`：按任意结论读最近决策、通知送达状态 → G-g3-01；跟投人本金 → G-g3-04；候选转账 → G-g3-05。
- `spec-suspect.md`：trading 两条（卖出分摊正负号）→ G-g1-04，按其答复处理（l2 已改正锁定断言）；console `manual-sell`（拿不到确认时价格）→ G-g3-03，按其答复用 runner 保存的合成确认报价，不预置 `price_readings`；console `follower-approve`（2.9 与 4.6 措辞）→ G-g3-04，按其答复以 plan 2.9 为准（l2 改用从未登记的 C 验证撤销），不改计划。
- E1c 第二轮和 E1b 第二轮条目重复的（结论写在第二轮那一条后面，注"E1c 也发现"）：`follow` 跟投开关直接读 `system_state` → G2-g2-04；`follow` 按关联单号确认算账已做完 → G2-g2-02；`follow` live 的浏览器签名 → G2-g2-06；`follow:claim` 指定的转账不在候选里 → G2-g2-01；`rules` 预置决策的条件键 → G2-g4-01；`console` 状态页读状态 → G2-g3-02（`trading` 的只读状态读取同一出口，登记见 G-e1c-12）。
- 不是缺口：`console` 列出本范围已提交的指令（`read.ts#recentCommands`）——`commands` 由 `console` 自己的 W-36 写，读自己的表不需要接线；`trading` 两条链路用例的上游任务 → G-g1-05、G-g1-07（G2-g1-05、G2-g1-06），地基一侧已登记，等上游交付。`trading`、`console` 的 spec-suspect 跟上 `dab7e93` 后为 0 条，`follow` 为 0 条。

## 第二轮（被审 dab7e93）

- 审计用的命令行与模型：Codex CLI 0.180.0，gpt-6.2-sol，推理强度 high，只读沙箱；7 路并行（g2、g6 因服务商限流 429 重跑一次），提示词为手册 P-E1b-gap 原文加分路说明和第二轮说明（核对第一轮"已补"是否补好、重点看新加和改过的契约与用例）
- 作者家族：anthropic（Claude Opus 5.5）
- 审计家族：openai（Codex）
- 被审提交号：dab7e93b8a011fc1a4fca4636384a4d614139e0f；状态：完成

七节按 `contract-gaps-r2.md` 原样（标题降一级），每节表后是逐条结论。三条线（l1、l2、l3）的逐条报告在 `docs/stage0-fixes/e1b2-l1.md`、`e1b2-l2.md`、`e1b2-l3.md`；收尾的提交从 `bc2b7f5` 起。[需要你决定] 的 14 条发起人一律答复照推荐、推翻已有答案：否。

### g1 trading

| 编号 | 用例 | 受阻的板块 | 缺什么（文件、导出、表、设置行、授权或凭据） | 归谁提供 | 最小的追加式改法（只许新增，不改已有签名） | 怎么验证补好了 | 标记 |
|---|---|---|---|---|---|---|---|
| G2-g1-01 | `trading:follow-chain` | trading、follow | `trading.spec.ts:559` 在赎回、结算和重跑之后，仍要求 `is_current` 快照由 `follow.lock` 写入且本金为 1500。计划 2.9 和 `follow:redeem-cash` 要求赎回后保留旧快照，由 `follow.redemptions` 写当前版本，剩余本金为 1000。两条锁定用例对当前快照的要求冲突。 | 发起人批准勘误，foundation 提供 | 追加锁定勘误，把原有的 1500 断言放到 `freeze` 后核对。流程结束时追加新旧版本、剩余本金和买入分摊引用旧版本的断言。 | 双视口核对冻结时本金 1500，赎回后当前本金 1000，旧版仍可读，重跑没有额外快照、成交或付款单。 | [需要你决定] |
| G2-g1-02 | `trading:pool-allocation`（原 G-e1c-01、G-e1c-02） | trading | `trading-pool.json` 的 `buy` 步依赖 W-08 决策，`sell` 步预置已核验指令和已确认建议。W-08、W-10、W-11 及用例登记都漏了这条用例。新增的 `confirmedProposal`、`markProposalUsed`、`markCommandExecuted` 已可调用。 | foundation | 在三条 W 行及 `required-tests.json` 追加 `trading:pool-allocation` 的对应登记，注明卖出记已用、指令记已执行和订单意向在同一事务。 | 三条接线双向匹配。先买入 99 股，再用本次运行的确认卖出一次。确认和指令各消费一次，负股数及手续费分摊通过。 | [可直接地基修补] |
| G2-g1-03 | `trading:cap`、`trading:duplicate-id`、`trading:unknown-halt`、`trading:guards`、`trading:paused`、`trading:two-failures`、`trading:trial`、`trading:trial-partial`、`trading:lock-wait`、`trading:redeem-guard`、`trading:sell-denied`、`trading:expiry`、`trading:full-chain`（原 G-e1c-03） | trading | W-33 仍漏登记这些会预留、释放或结算的用例。现有 `readLedger`、`credit` 也没有登记为账本读取和卖出款到账的入口。`settle` 要求已有同单预留，只能扣实际支出和调整股数，无法单独记入卖出所得。 | foundation | 在 W-33 追加现有出口和消费者登记，写明卖出扣股、交割后入账及赎回转应付的衔接，明确各步的幂等关联编号。 | 以测试角色核对成功买入、拒单释放、重复查单、卖出扣股和交割入账。重跑无重复流水，未到账款不计入可用余额。 | [可直接地基修补] |
| G2-g1-04 | `trading:full-chain`（关联原 G-g5-04） | trading、notify | W-04 `enqueue` 省略 `notifications.created_at`，由数据库实时时钟写入。全链路要求 `trading.buy` 在固定时钟下真实写入通知，并在同一步投递。数据库时刻晚于场景时，按轮次时刻筛选的 `notify.deliver` 会漏掉这条通知。原返修只给预置行补了时间。 | foundation | 在 W-04 追加可传任务时刻的入队出口，由真实任务传 `ctx.now`，沿用现有事件键去重。 | 在数据库时刻晚于场景的测试环境跑 `buy` 和 `rerun`。成交通知由 `trading.buy` 写入，匹配的成功投递和 Mock 邮件各出现一次。 | [可直接地基修补] |
| G2-g1-05 | `trading:follow-chain`（原 G-g1-05，RK-004、RK-034） | trading | 在被审提交上，`start` 仍因缺 `price_readings` 而无法灌种。W-35 到 W-37 仍返回 501，场景点名的 `follow`、`console`、`rules`、`disclosures` 上游任务也仍是空登记。第一轮补齐了接线和拒绝路径，实际交付前只改 `trading` 无法跑通。 | prices、follow、console、rules、disclosures | 按计划第 7 节先追加行情表迁移及测试角色的范围内读写删授权，交付已登记的上游任务和三个业务入口。 | 跟投人、发起人、跟投人依次提交得到 201、202、201。逐步读回真实登记、入账、冻结、赎回和付款单，清理后行情及业务行全部为空。 | [可直接地基修补] |
| G2-g1-06 | `trading:full-chain`（原 G-g1-07，RK-004、RK-030、RK-034） | trading | `scan` 首步仍会因 `disclosures.scan` 未交付返回 400。`facts.extract`、`prices.daily`、`rules.decide`、`notify.deliver` 也仍是空登记，真实行情表和清理授权待交付。现有占位行无法满足锁定用例的任务来源断言。 | disclosures、facts、prices、rules、notify | 按计划第 7 节先交付这些任务和行情迁移，由 `prices` 一并追加测试角色的范围内读写删授权。 | 双视口核对披露、事实、行情、决策及投递各来自对应任务。禁用任一必经任务时用例失败，正常重跑仅有原成交，清理后读回为空。 | [可直接地基修补] |
| G2-g1-07 | 全部 28 条的预检，`trading:follow-chain` 的 Mock 登录（RK-023、RK-027） | trading | `global-setup.ts` 先调用 `GET /api/health`，服务端契约只登记了下一步的 S-81 身份探测。暂存工作流已提供预览放行和调试请求所需的凭据。健康接口只报所选登录适配器，服务端缺少有效的 Mock 会话签名配置时仍可通过预检，随后 S-02 登录返回 404。 | foundation | 追加健康预检接线行，登记现有请求身份和中止条件。追加只返回布尔值的 Mock 登录就绪字段，并在预检中核对。 | 缺少服务端签名配置时在登记运行前中止。配置齐备时两步预检通过，S-02 能建立同一运行范围的发起人和跟投人会话。 | [可直接地基修补] |

G2-g1-01 推荐答案为批准锁定勘误，在冻结后核对 1500，在赎回后核对当前版本为 1000，并验证原成交仍引用旧版。推翻已有答案：否。

逐条看过的用例数：28（静态核对）。

结论（E1b 第二轮返修）：

- G2-g1-01：答复：照推荐（推翻已有答案：否）；已补：98b245c、41ffb3c（l2 的锁定勘误：冻结后核对 1500，赎回后当前版本 1000，原成交仍引用旧版）
- G2-g1-02：已补：c567be6（W-08、W-10、W-11 的消费者用例与 `required-tests.json` 都追加 `trading:pool-allocation`，两边互指；契约补充写明 `trading.sell` 在一个事务里 `confirmedProposal` → `markProposalUsed` → `markCommandExecuted` → 写订单意向；`scenarios-e1b2-wrap.test.ts` 核对）
- G2-g1-03：已补：75d2350、a01c5f5（l1 的卖出两步 `recordSale`、`creditSaleProceeds`、`pendingSaleProceeds`）；收尾 c567be6 把 l1 写进 W-33 的 14 条用例登进验收登记
- G2-g1-04：已补：d7b216d、a01c5f5（l1 的 `enqueueAt`）
- G2-g1-05：已补：c567be6（地基一侧的开跑前提与拒绝路径都已登记：W-05 开跑前提与 `w05-premise.test.ts`；场景点名的任务没交付时调试入口先回 400 `jobs-not-delivered:…`、不灌种，`run.test.ts` 用合成任务名核对，bc2b7f5；W-16、W-20 第一轮已登记，本轮补 W-06、W-07、W-03；"任务名"一节列了这条用例要的上游任务；W-35 到 W-37 未交付时 501）。其余是上游：`prices` 的迁移与测试角色授权、`follow`、`console`、`rules`、`disclosures` 的任务和三个入口，按计划第 7 节由各板块交付后在 `integration` 双视口跑
- G2-g1-06：已补：c567be6（地基一侧同 G2-g1-05：`trading:full-chain` 的登记含 W-04、W-05、W-06、W-07、W-08、W-16、W-17、W-18、W-20；"任务名"一节的开跑前提写明读数由真实的 `prices.daily` 写、不预置；未交付的任务先回 400；锁定用例逐项核对各产物的 `produced_by`，禁用任一必经任务就失败）。其余是上游：`disclosures`、`facts`、`prices`、`rules`、`notify` 的任务和行情迁移，按计划第 7 节交付
- G2-g1-07：已补：173ba23（l3：健康探针报 `mockLogin`）、a92aaa7（收尾：`preflight.ts#healthProblems` 在 `mockLogin` 不是 true 时整轮中止，三条单测）

### g2 follow

| 编号 | 用例 | 受阻的板块 | 缺什么（文件、导出、表、设置行、授权或凭据） | 归谁提供 | 最小的追加式改法（只许新增，不改已有签名） | 怎么验证补好了 | 标记 |
|---|---|---|---|---|---|---|---|
| G2-g2-01 | `follow:claim` | follow | 原 G-g2-05 的按交易编号读回已补，人工归属仍受新增 W-31 限制。`follow-claim@none#assigned` 指定的是自动窗口外的交易，登记的候选列表为空。W-31 明确要求 `follow.commands` 所选交易必须在候选里，照此执行无法到达用例要求的 `confirmed`。 | foundation、console、维护者 | 在 W-31 追加候选为空时的人工指定契约。提交仍须经发起人核验，执行时用 W-24 按编号确认链、原生 USDC、收款地址、金额、最终确认及未被占用。保留现有候选选择入口。 | 跑 `none` 的 `after-window`、`assigned`、`assigned-again`，核对只认领一次、只产生一封到账通知。另核对有候选时提交名单外的编号仍被拒绝。 | [需要你决定] |
| G2-g2-02 | `follow:settlement`、`follow:payout-sheet` | follow | 原 G-g2-06 的分成过账已补，W-33 仍缺按赎回编号读取结算结果的契约。`follow.redemptions` 把应付栏从 650 扣到 620 后，`follow.payouts` 跨轮只能从已登记的入口读到扣减后的余额。`shareProfit` 重跑只返回 `duplicate`，零分成也没有流水，付款任务无法区分已结算、零分成和结算失败。 | foundation | 追加按赎回编号保存及读取结算结果的契约。把原所得、分成、提现费和应付与过账同事务保存，零分成也记已结算。付款任务读取该结果后再用 W-15 判断是否可生成付款单。 | 在过账后、生成付款单前中断并重跑。`unsettled` 和 `not-withdrawable` 均无付款单，`settled` 只生成一张 619.00 的单，发起人只增加 30.00，舍入场景仍保留 0.005。 | [可直接地基修补] |
| G2-g2-03 | `follow:payout-verify` | follow | W-29 交付了凭证判定，缺计划 §2.8 所需的核销过账接线。`follow-payout-verify.json` 预置了付款单和凭证，却没有对应的 `holder_ledger` 应付余额或付款时的提现费输入。按现有 `payOut` 同事务过账会找不到持有人账本。只改付款状态可以满足现有断言，但无法交付含提现费的已付出账。 | foundation | 给 W-29、W-33 追加 `payOut` 的核销接线，保存付款单的提现费快照，并在场景追加合成的应付余额和费用。用付款单及核销交易绑定过账记录。 | 精确付款同步增加已付出，少付只记实际核销部分并生成一张差额单。错地址、错链、早于付款单及重复凭证均无新增账本流水。 | [可直接地基修补] |
| G2-g2-04 | `follow:switch-off`、`follow:receive-page`、`follow:claim` | follow | W-03 登记的是写入用的 `transition`。同文件的 `loadState` 也先对 `system_state` 执行 `INSERT`。网页展示和 W-35 拒绝路径缺按会话范围只读跟投开关的接线。 | foundation | 在 W-03 追加只读开关查询，缺行按关闭处理。登记 `/invest` 与 W-35 都使用该查询和 W-23 的会话身份。 | 用网页角色在只读事务验证 `off`、`test`、`on` 和缺行。关闭或仅测试账号可用时，被拒的登记返回 409，`system_state` 和 `follow_claims` 均无新增行。 | [可直接地基修补] |
| G2-g2-05 | `follow:approve` | follow | `follow-approve.json` 没有 `chain_checks`。计划 §2.9 要求批准通知附开放链和发起人的收款地址，W-25 对没有可用记录的链按关闭处理。现有用例只数一封待发通知，空的收款核对信息也能过。 | foundation | 给批准正例追加可用和不可用的合成链状态，在 W-25 登记批准通知的消费关系，追加通知内容的证明。 | 用正例读回待发通知，核对它带配置中的收款地址和开放链，且省略不可用链。三个拒绝变体仍不新增批准名单行。 | [可直接地基修补] |
| G2-g2-06 | `follow:claim`、`follow:mobile`、`follow:redeem-sign`、`follow:redeem-once`（RK-027、RK-028） | follow | `required-tests.json` 已登记网页提交的 POST，但 W-35、W-37 的消费者用例仍只列 `trading:follow-chain`。矩阵对板块自有路由直接判通过，无法证明这些锁定用例与相应提交契约双向登记。W-30 也只列核验入口，未列网页正例使用的会话绑定 Mock 签名入口。 | foundation | 给 W-35、W-37 和验收登记追加对应的 `follow` 消费关系。在 W-30 补记现有 Mock 钱包映射与 `redeemTypedData`，明确网页正例按会话身份选取签名钱包。 | 核对接线表和验收登记双向匹配。桌面和手机均从按钮走实际 POST，并读回登记或赎回及一次性编号。 | [可直接地基修补] |

G2-g2-01 推荐答案为保留已有候选选择的限制，在候选为空时允许发起人经核验按交易编号指定，执行前逐项核对链上证据。推翻已有答案：否。

逐条看过的用例数：19（静态审计，未实跑双视口）。

结论（E1b 第二轮返修）：

- G2-g2-01：答复：照推荐（推翻已有答案：否）；已补：38990ab、a01c5f5（l1 的 `assignmentPath`、`judgeAssignedTransfer`、`transferClaimedBy`）。E1c 也发现（`follow` 的 `docs/decisions/follow.md`：`follow:claim` 的 assigned 一步指定的转账不在候选里；按这条答复，候选为空时按交易编号指定）
- G2-g2-02：已补：75d2350、a01c5f5（l1 的 `settleRedemptionLedger`、`redemptionSettlement`）。E1c 也发现（`follow` gaps：`follow:settlement`、`follow:payout-sheet` 要按关联单号确认算账已做完；`follow.payouts` 改读 `redemptionSettlement`）
- G2-g2-03：已补：75d2350、a01c5f5（l1 的 `payOutForPayout`）、8b0ea66、41ffb3c（l2 的应付余额夹具）、f63701b（收尾：每张付款单的赎回预置结算记录，提现费快照随结算记录保存、不加列；`follow:payout-verify` 追加 620.00、619.99、620.00 的过账，已付出 1859.99、应付余 2581.01，不核销的没有 `pay_out`，重跑不重复）、c567be6（场景写法 `~ref:` 与单测）
- G2-g2-04：已补：73e13d4、a01c5f5（l1 的 `readFollowSwitch`、`followOpenTo`）；收尾 c567be6 把 `follow:receive-page`、`follow:claim` 的 W-03 登进验收登记。E1c 也发现（`follow` gaps：`follow:switch-off`、`follow:receive-page`、`follow:claim` 直接读 `system_state.follow_switch`）
- G2-g2-05：已补：8b0ea66、41ffb3c（l2 的批准通知断言）、c567be6（W-25 的消费者用例与登记追加 `follow:approve`）
- G2-g2-06：已补：c567be6（W-35 追加 `follow:claim`，W-37 追加 `follow:mobile`、`follow:redeem-sign`、`follow:redeem-once`，W-36 追加 `console` 的 17 条，验收登记同步；`scenarios-e1b2-wrap.test.ts` 逐条核对 POST 了这三个入口的用例两边互指；契约补充 W-30 写明 Mock 登录按会话绑定的 `privyUserId` 在 `MOCK_SIGNERS` 取签名钱包、live 用 Privy 内嵌钱包 `signTypedData` 签 `redeemTypedData` 的输出）。E1c 也发现（`follow` gaps：live 的浏览器签名没有接线）

### g3 console

| 编号 | 用例 | 受阻的板块 | 缺什么（文件、导出、表、设置行、授权或凭据） | 归谁提供 | 最小的追加式改法（只许新增，不改已有签名） | 怎么验证补好了 | 标记 |
|---|---|---|---|---|---|---|---|
| G2-g3-01 | `console:bound`、`console:sell-confirm`、`console:totp-late`、`console:totp-replay`、`console:totp-lock`、`console:double-submit`、`console:mobile` | `console` | 原 G-e1c-07 部分未补。W-11 `answerProposal` 要求普通卖出指令携带正的 `payload.confirmedPrice`。W-02 只给主动卖出登记了 `latestConfirmQuote`，合成报价只在 `console-sell`，`console:bound` 使用的 `console-bound` 没有这行。预置建议上的价格下限无法提供确认时的实际报价。 | `foundation` | 给 W-02 追加普通卖出确认的消费者登记。在 `console-bound` 追加同范围的合成报价行，沿用现有的 120 秒校验。 | 两个场景均经发起人会话读到合格报价。跑完核验后，用 `answerProposal` 读回建议绑定的指令、确认价和价格下限。缺报价或报价过期时确认操作被拒。 | [可直接地基修补] |
| G2-g3-02 | `console:status`、`console:resume` | `console` | 首页要读运行模式，恢复页要读暂停原因和红线依据。W-03 只登记了写入口 `transition`。现有 `loadState` 先尝试插入 `system_state`，不能用于只读事务，生产网页角色也没有该表的生产范围插入权限。 | `foundation` | 在 W-03 下追加按会话范围读取 `system_state` 的只读导出，返回模式、暂停级别、原因及红线依据。 | 用预览和生产网页角色分别在其允许范围内开启只读事务。预览读回状态页和恢复页夹具的原值。缺状态行时返回明确结果，各范围均无新增行。 | [可直接地基修补] |
| G2-g3-03 | 所有经 `/api/commands` 提交的 `console` 用例（RK-034） | `console` | S-03 的清理与场景任务通过同一条 `e2e_runs` 登记行协调。W-36 缺网页提交的同事务接线。清理完成后，尚有效的 Mock 会话仍可通过 `requireOwner`，而测试角色仍有权限插入 `commands` 和 `command_secrets`。 | `foundation` 登记契约，`console` 接入 | 给 W-36 追加按会话范围使用 `activeRunDb` 的接线，传入现有网页事务，在写入前锁定同一条有效登记。沿用已关闭运行的 409。 | 保留发起人会话，分别在清理中断后和清理完成后提交合法指令，两次都返回 409 且两张表无新增。另测提交先取得锁时，清理会等待提交并收回这两张表的行。 | [可直接地基修补] |
| G2-g3-04 | `console:follower-approve` | `console` | 原 G-g3-04 部分未补。W-36 规定有过登记或已计入本金时均拒绝撤销，并指定用 `followerFunding.revocable` 判定。该字段只检查是否有登记，未纳入已算出的本金。迁移没有约束每条充值记录必须关联现存登记。当前 A、B、C 场景没有单独覆盖本金条件。 | `foundation` | 给 W-31 追加一个复用 `followerFunding` 的撤销判定导出，同时检查登记和已计入本金。给 W-36 追加该判定的接线。 | 分别验证有登记且零本金、有已计入本金但缺登记、从未登记且零本金。前两种返回 409 且不写两张指令表，最后一种可提交并核验。 | [可直接地基修补] |
| G2-g3-05 | `console:totp-lock`、`console:later-reject`、`console:manual-sell`、`console:resume`、`console:end-follow`、`console:payout-mark` | `console` | 缺提交完成与下一次夹具请求之间的同步。前五条在相关按钮点击后直接跑任务，`payout-mark` 在点击人工结清后直接读表。W-36 走异步 JSON 请求，点击完成时事务可能仍未提交，任务或读回会先一步执行。 | `foundation`，由你确认锁定用例追加 | 在相关点击前挂接该次 W-36 成功响应的等待，再触发场景任务或读表。保留现有断言。 | 在 Mock 中延迟提交响应，核对场景任务和读回都等到响应成功，两种视口复跑均通过。 | [需要你决定] |
| G2-g3-06 | `console:manual-sell`（RK-030，原 G-g7-06 的 `console` 侧） | `console` | 锁定用例只核对主动卖出建议的条数、档、股数和 `confirmed` 状态。它没有把产物绑定到本次提交并核验的指令，也没核对 `produced_by`。仅预置一条符合断言的建议仍可通过。现有 RK-030 反例绑定的是 `rules:scout-buy`。 | `foundation`，由你确认锁定用例追加 | 追加断言，核对任务前没有主动卖出确认，任务后建议由 `console.commands` 写入，`command_id` 指向本次已核验的指令，确认价、价格下限和有效期与指令一致。 | 同一用例在两种视口验证正例通过。只预置相同建议、跳过核验任务的反例须在新增断言处失败。 | [需要你决定] |

G2-g3-05 推荐答案：批准追加等待提交成功的断言。推翻已有答案：否

G2-g3-06 推荐答案：批准追加产物来源、指令绑定和反例验证。推翻已有答案：否

逐条看过的用例数：19（静态审计，未运行浏览器验收）。

结论（E1b 第二轮返修）：

- G2-g3-01：已补：f605e08、41ffb3c（l2 的 `console-bound` 合成确认报价与读回断言）、c567be6（W-02 的消费者用例与登记追加普通卖出确认的 7 条）
- G2-g3-02：已补：73e13d4、a01c5f5（l1 的 `readSystemState`）。E1c 也发现（`console` gaps：状态页、暂停、恢复直接读 `system_state`；`trading` gaps：下单前要只读的状态读取，契约补充写明用 `readSystemState`，登记见 G-e1c-12）
- G2-g3-03：已补：74f3ea3、a01c5f5（l1 的 `assertRunWritable`、`withSessionWrite`）、c567be6（`src/lib/db/run-gate-concurrency.test.ts`：CI 的真实 PostgreSQL 上两条连接的并发证明；本机没有 `TEST_POSTGRES_URL` 时跳过）
- G2-g3-04：已补：38990ab、a01c5f5（l1 的 `revocationCheck`）
- G2-g3-05：答复：照推荐（推翻已有答案：否）；已补：f605e08、41ffb3c（l2：`clickAndAwaitCommand` 先等 202 再看页面，`console:bound` 同样改）
- G2-g3-06：答复：照推荐（推翻已有答案：否）；已补：f605e08、41ffb3c

### g4 rules

| 编号 | 用例 | 受阻的板块 | 缺什么（文件、导出、表、设置行、授权或凭据） | 归谁提供 | 最小的追加式改法（只许新增，不改已有签名） | 怎么验证补好了 | 标记 |
|---|---|---|---|---|---|---|---|
| G2-g4-01 | `rules:sell-others` 的 `condition-broken` | `rules` | `rules-sell-others.json` 的买入决策把现金流条件写成 `operating-cash-improved`，规则文件登记的是 `operating-cash-improved`。租金和毛利条件也用了不同键。W-09 原样返回 `conditionsAtBuy`，按规则文件查找时拿不到这两项曾满足的基本面条件。 | `foundation` | 给预置买入决策的 `results` 追加规则文件登记的 `rent-collected` 和 `ai-cloud-margin-2q`，标为 `met` 并带原依据。 | 经 W-09 读到三个登记的基本面条件键。分别让其中一项失效，周线保持在均线之上，每次都应产生一条建议。 | [可直接地基修补] |
| G2-g4-02 | `rules:sell-scout`、`rules:sell-others`（RK-027、RK-028） | `rules` | W-14 及两条用例的 `contracts` 缺日历接线。先锋仓红线分支要计算 R4 的 60 个交易日窗口，确认仓均线分支要从 W-05 的日线定位每周最后一个交易日。 | `foundation` | 在 W-14 和验收登记中追加这两条用例，补充如何组合 W-05 和 W-14 取周收盘及红线窗口。 | 用周五休市的一周核对周收盘取周四。用相邻交易日核对 R4 窗口内外的建议结果。 | [可直接地基修补] |
| G2-g4-03 | `rules:red-flags` 的 `R3-only`（原 G-g4-10，RK-030） | `rules` | 第二天只检查历史 `red_flags` 仍有一条 R3、状态仍停买、没有恢复事件。跳过第二天重算，或继续沿用更正前的现金流，都能通过。 | `foundation` | 追加第二天 `rules.decide` 成功及当日 `decisions.red_flags` 已无 R3 的断言。 | 正例中第一天仅触发 R3，第二天 R3 不再成立但仍停买。跳过第二天任务或忽略更正披露时，用例失败。 | [需要你决定] |
| G2-g4-04 | `rules:red-flag-ack` 的 `resume-new-basis`（原 G-g4-09） | `rules` | 新披露预置在恢复指令提交之前，恢复与再停买在同一步执行。缺少先恢复、随后收到新披露的跨轮夹具。 | `foundation` | 追加两步变体。第一步只用原依据和已核验指令恢复，第二步再灌入发布时刻晚于恢复时刻的新披露和事实。 | 第一步读回指令已执行、原依据已知晓、状态正常。第二步读回 `rules.decide` 以新依据写出的停买事件。 | [需要你决定] |
| G2-g4-05 | `rules:replay`（原 G-g4-04 的回放验证，RK-030） | `rules` | W-07 已支持按披露时间截止。两个回放场景的必需事实都早于首个趋势确认日，晚趋势对照只改行情。回放任务即使按整段结束时刻读取事实，也能通过。 | `foundation` | 追加只延后一项必需事实发布时间的回放对照，行情沿用原场景。 | 发布时间前无触发，发布时间后才有首个触发，两轮结果一致。用整段结束时刻统一读事实时，用例失败。 | [需要你决定] |
| G2-g4-06 | `rules:current-no-buy`（原 G-g4-08） | `rules` | 三项数值已更正。`rules-current.json` 仍把 V-6 的第三季度读数标成 `2026-Q4`，未记录 `as_of`，依据仍是通用合成引文。锁定用例只核对数值和依据非空。 | `foundation` | 追加有第三季度期间、数据截止日和 CR-007 来源说明的 V-6 对照场景，并追加读回断言。 | 核对三项数值、期间和依据对应同一份 V-6 记录。三档仍按各自条件给出不买结果。 | [需要你决定] |
| G2-g4-07 | `rules:scout-second` 的 `offering`、`terms-withdrawn` | `rules` | 两个否决变体都引用 `2027-01-04` 已公布的披露，第一笔到 `2027-01-05` 才成交。夹具缺少第一笔成交后、第二笔判断前才发生的增发或撤回。 | `foundation` | 追加成交后发布的两个独立变体，每个只引入对应的否决事实。 | 成交满 28 天时正常变体可买。两个新增变体分别因增发和条款撤回不买，依据指向成交后公布的披露。 | [需要你决定] |
| G2-g4-08 | `rules:once-a-day`、`rules:sell-scout`、`rules:sell-others`（RK-030） | `rules` | `Run.scenario` 只核对 HTTP 200。重复运行的第二轮即使任务失败，第一轮决策仍能满足唯一性断言。卖出反例的任务失败时，空建议同样能通过。 | `foundation` | 追加对第二轮及卖出反例各步骤的 `job_runs` 断言，确认对应任务由 runner 记录且成功完成。 | 单独让第二轮或任一反例的任务抛错，HTTP 仍为 200，该用例应失败。恢复任务后，原业务断言通过。 | [需要你决定] |

G2-g4-03 推荐答案：追加第二天成功重算且 R3 已消失的断言。推翻已有答案：否

G2-g4-04 推荐答案：追加先恢复、后收到新披露的两步证明。推翻已有答案：否

G2-g4-05 推荐答案：追加一组只延后必需事实发布时间的回放对照。推翻已有答案：否

G2-g4-06 推荐答案：保留 CR-007 数值，追加带第三季度期间和来源的对照。推翻已有答案：否

G2-g4-07 推荐答案：追加成交后才出现增发和条款撤回的两个变体。推翻已有答案：否

G2-g4-08 推荐答案：追加重复轮次和负向分支的任务成功断言。推翻已有答案：否

逐条看过的用例数：18（静态审计）

结论（E1b 第二轮返修）：

- G2-g4-01：已补：c15f385、41ffb3c（l2 直接改正错误的条件键，另改 `decision-buy`、`trading-trial-gate` 两处）。E1c 也发现（`rules` spec-suspect 第 2 条：`rules-sell-others` 预置决策的两个条件键）
- G2-g4-02：已补：c567be6（W-14 的消费者用例与登记追加 `rules:sell-scout`、`rules:sell-others`；契约补充写明周收盘取这一周最后一个交易日（`tradingDay`，周五休市取周四）再读 W-05，R4 窗口用 `addTradingDays(<决策日>, -59)`）
- G2-g4-03：答复：照推荐（推翻已有答案：否）；已补：c15f385、41ffb3c
- G2-g4-04：答复：照推荐（推翻已有答案：否）；已补：c15f385、41ffb3c
- G2-g4-05：答复：照推荐（推翻已有答案：否）；已补：c15f385、41ffb3c
- G2-g4-06：答复：照推荐（推翻已有答案：否）；已补：c15f385、41ffb3c（改法与审计不同：直接改正 `rules-current`，理由见 `docs/stage0-fixes/e1b2-l2.md`）
- G2-g4-07：答复：照推荐（推翻已有答案：否）；已补：c15f385、41ffb3c
- G2-g4-08：答复：照推荐（推翻已有答案：否）；已补：c15f385、41ffb3c

### g5 notify、disclosures

| 编号 | 用例 | 受阻的板块 | 缺什么（文件、导出、表、设置行、授权或凭据） | 归谁提供 | 最小的追加式改法（只许新增，不改已有签名） | 怎么验证补好了 | 标记 |
|---|---|---|---|---|---|---|---|
| G2-g5-01 | `notify`、`disclosures` 全部 17 条的共同预检（RK-023、RK-027） | `notify`、`disclosures` | `e2e/support/global-setup.ts` 先调用 `GET /api/health`，通过后才进入 S-81 的身份探测。健康入口已实现，暂存工作流已提供预览保护所需的凭据。`docs/wiring.md` 缺健康入口的服务端契约，契约矩阵也看不到这次全局调用。 | `foundation` | 追加一条服务端契约，登记浅层健康检查、预览保护放行凭据的来源，以及部署、Mock、测试项目、槽位或代际不符时的中止条件。 | 核对暂存工作流能完成健康检查和 S-81 身份探测。分别给出提交号不符、适配器非 Mock、槽位代际不符的响应，确认预检在登记任何运行前中止。 | [可直接地基修补] |
| G2-g5-02 | `notify:quiet-month`、`notify:merge-day`、`notify:daily-budget`、`notify:waiting-owner`（G-g5-04 同类缺口） | `notify` | G-g5-04 已补齐预置通知的 `created_at`。这四条还要在固定时钟的一步内生成通知并投递。W-04 的 `enqueue` 没有业务时刻入参，写入取数据库的 `now()`。数据库时钟晚于场景时，按 `ctx.now` 截止筛选的投递会漏掉刚生成的月报、汇总或超期提醒。 | `foundation` | 在 `src/lib/notify/outbox.ts` 追加接收显式业务时刻的入队导出，复用现有校验及事件键去重，并在 W-04 登记。 | 在数据库时钟晚于场景时钟的测试库中，用既有场景核对新通知的 `created_at` 等于产生它的步骤时钟，月报和汇总当轮投递，付款提醒在夜间和次日各尝试一次。 | [可直接地基修补] |
| G2-g5-03 | `notify:fallback`（原 G-g5-05 的重启证明） | `notify` | `restart` 已补成功自检，但仍是一次普通 `runScenario` 调用。地基只重建本步适配器，执行任务的进程和模块内存可以沿用。把失败次数存在按 `scope` 分组的进程内存里，也能通过现有重启断言。 | `foundation` | 在场景步骤追加重启选项，让 `restart` 在新启动的隔离测试进程中沿用同一测试库和已登记范围，执行已有的自检与心跳任务，并登记该选项的接线。 | 仅在内存保存计数的对照实现应在 `restart` 发出成功心跳并使验收失败。持久化实现应在 `restart` 无成功心跳，成功投递后在 `s5` 恢复一次心跳。 | [可直接地基修补] |
| G2-g5-04 | `notify:waiting-owner`（原 G-g5-06 的投递证明） | `notify` | 返修后的 `failed`、`given_up` 与计划 §4.7 一致。夜间 Mock 发信断言仍允许零次，次日也没有核对 Mock 发信记录。两步只写失败尝试、实际未调用发信适配器，仍可通过。 | `foundation`，由发起人批准追加锁定断言 | 在 `e2e/acceptance/notify.spec.ts` 追加 `night`、`next-day` 各恰好一条 Mock 发信记录的断言，并核对两封的事件键都指向同一条付款提醒。 | 桌面和手机均验证 47 小时零封，59 和 71 小时各一封。让任一步只写失败记录而跳过 Mock 发送，验收应失败。 | [需要你决定] |
| G2-g5-05 | `notify:quiet-month`、`notify:monthly-shares`、`notify:reminders`（RK-004、RK-027、RK-028） | `notify` | 两个月报场景走同一个 `notify.monthly`。按计划 §4.7，同一任务要读取逐条决策和持仓，但 W-08 漏登 `notify:monthly-shares`，W-09 漏登 `notify:quiet-month`，验收登记也同样缺项。另有一处占位证明缺口，`placeholder-drill.test.ts` 的 W-08、W-11 仍只调用 `activeDecision`、`openProposal`，独立单测虽覆盖新导出，E2 占位演练尚未串起实际月报和提醒种子的读取、拒绝与清理。 | `foundation` | 在 W-08、W-09 和验收登记中追加对应编号。在占位演练追加读取月报和提醒种子的步骤，经 `latestDecision` 或 `decisionsInMonth`、`reminderCandidates` 读回，并复用按范围清理。 | 上游任务未交付时，从月报种子读到当月逐条依据，从提醒种子读到候选及暂缓截止，验证拒绝和过期建议被排除。清理后本范围为空，另一并行范围仍可读，登记检查和契约矩阵均通过。 | [可直接地基修补] |

G2-g5-04 推荐答案为批准追加两轮 Mock 发信次数和事件键断言，保留计划 §4.7 的投递时点和重试规则。推翻已有答案：否。

逐条看过的用例数：17（`notify` 10 条，`disclosures` 7 条，按指定提交静态核对）。

结论（E1b 第二轮返修）：

- G2-g5-01：已补：173ba23（l3 的 S-85）、c567be6（134 条用例的 `routes` 登记 `GET /api/health`，新开 W-38）
- G2-g5-02：已补：d7b216d、a01c5f5（同 G2-g1-04 的 `enqueueAt`）
- G2-g5-03：已补：5f6ce81（l3 的步骤选项 `restart` 与 `runStepsWithRestart`）、8556bfb（收尾：`notify-fallback` 的 `restart` 步标 `restart: true`）。部署上的证明边界记在 `docs/decisions/foundation.md`；notify 自己的单测在 notify 交付时补
- G2-g5-04：答复：照推荐（推翻已有答案：否）；已补：e2f73fb、41ffb3c
- G2-g5-05：已补：c567be6（W-08 追加 `notify:monthly-shares`、W-09 追加 `notify:quiet-month`，登记同步）、ba0efe7（占位演练追加月报与提醒种子：`decisionsInMonth`、`latestDecision`、`readPositions`、`reminderCandidates` 读回，拒绝与过期的不算，两运行隔离，清理后为空）

### g6 facts、prices

| 编号 | 用例 | 受阻的板块 | 缺什么（文件、导出、表、设置行、授权或凭据） | 归谁提供 | 最小的追加式改法（只许新增，不改已有签名） | 怎么验证补好了 | 标记 |
|---|---|---|---|---|---|---|---|
| G2-g6-01 | `prices` 全部 6 条的交付检查（RK-004，原 G-g6-10、G-g7-02） | `prices` | 新增的 `placeholder-drill.test.ts` 和 `e1c-preseeded.test.ts` 经 `createTestDb` 先应用全部迁移，再装 W-05 兼容表。`prices` 按计划 §4.1 交付正式表后，两份测试的初始化都会因同名表已存在而失败。`placeholder-drill.test.ts` 和 `contracts.test.ts` 的缺表对照也会读到正式表，得不到 `price-readings-missing`。 | `foundation` | 追加只加载地基引导迁移的测试库入口，供兼容表演练和缺表对照使用。另用常规测试库验证正式迁移。 | 在只有地基迁移、以及追加了 `prices` 正式迁移的两种检出上分别跑 `pnpm verify`。兼容表演练和缺表对照均通过。用正式表验证 W-05 读回、按范围清理和 `prices:readings` 双视口。 | [可直接地基修补] |
| G2-g6-02 | `prices` 全部 6 条的交付检查 | `prices` | `src/lib/db/rls.test.ts` 把整个迁移目录断言为只有一份地基迁移。任何合法的 `*_prices_*.sql` 都会使 `verify` 失败。该文件还有三个追加迁移测试直接创建 `price_readings`，正式表落地后也会因同名表已存在而失败。 | `foundation` | 追加专用于引导迁移的文件清单与测试库夹具，引导断言核对这份清单，三项追加迁移对照在该库初始化。保留常规库对全部实际迁移的权限检查。 | 加入合规的 `prices` 迁移后，`verify` 和 PostgreSQL 权限检查均通过。缺 `scope` 的业务唯一键、缺行级权限的对照仍被拦住。 | [可直接地基修补] |
| G2-g6-03 | `facts` 9 条、`prices` 6 条的共同预检（RK-027） | `facts`、`prices` | `e2e/support/global-setup.ts` 在 S-81 身份探测前必调 `GET /api/health`。服务端已响应，暂存工作流已有预检输入。`docs/wiring.md` 缺这条接线，15 条的 `routes` 均未登记这次访问，契约矩阵报零缺口时也没核对它。 | `foundation` | 追加公共预检的服务端接线行和 `routes` 登记，写明健康探针校验的部署版本、Mock 适配器、测试库及槽位代际，引用现有预检用例和 `foundation:home-health`。 | 核对 15 条均能追到两段预检。健康探针报告与工作流预期一致时才登记运行，提交号、适配器模式或槽位代际不符时在登记前中止。 | [可直接地基修补] |
| G2-g6-04 | `facts:budget` 的并发额度分支（计划 §4.3） | `facts` | `facts-budget-concurrent.json` 的 `a`、`b` 收到相同的两份披露和相同输入，缺少各自认领一份披露及在预留前同步的夹具。顺序执行也会满足现有断言，因为首笔结算后余额依然不足以预留第二笔。 | `foundation` 提供夹具和证明，`facts` 提供原子预留 | 追加分别点名两份披露的步骤输入，并在隔离测试库增加两事务并发证明，使两次预留在首笔结算前竞争同一额度。追加断言核对两份披露确实进入预留路径。 | 两份披露各有一次预留尝试，只有一份发出 Mock 请求，账面金额不超限，另一份只产生一次通知。用去掉原子预留的对照确认它会失败。 | [需要你决定] |
| G2-g6-05 | `facts:escalate` 的 48 小时边界（计划 §4.3） | `facts` | `facts-escalate.json` 中较早事项的 `first_seen_at` 早于披露发布，Codex 的流动资产数值也与它引用的原文不符。锁定用例只在两步都结束后检查一条通知，47 小时提前发出的通知也能通过。 | `foundation` | 追加一份边界场景，让两家分别返回有原文依据的不同数值，且披露先于事项首次出现。追加 47 小时、49 小时和重跑后的读回断言。 | 47 小时没有通知，49 小时仅较早事项产生一条发起人通知，重跑后仍只有这条，两步均无已确认的对应流动比率。 | [需要你决定] |
| G2-g6-06 | `prices:split` 的历史重算（计划 §4.1） | `prices` | `prices-split.json` 只有拆合股后的一步，两源直接给出已复权历史。锁定用例只看当日读数，留下错误的旧历史记录也能通过。缺同一运行中拆合股前后的两份行情输入和历史读回断言。 | `foundation` 提供夹具与断言，`prices` 提供重算 | 追加一个两步场景，先让任务写入拆合股前的历史，再用拆合股后的两源行情重跑。追加对 `price_bars` 及当日指标的断言。 | 首步读回拆合股前的历史。次步核对相同交易日的历史已按新口径重算、无重复且无虚假突破。保留旧历史的对照必须失败。 | [需要你决定] |

G2-g6-04 推荐答案：批准追加可确定复现的并发额度证明，沿用计划 §4.3 的额度和计费规则。推翻已有答案：否

G2-g6-05 推荐答案：批准追加有效原文夹具及 47 小时、49 小时、重跑三处断言。推翻已有答案：否

G2-g6-06 推荐答案：批准追加两步拆合股场景，核对已落库的历史确实重算。推翻已有答案：否

逐条看过的用例数：15（`facts` 9 条，`prices` 6 条，均为静态核对）。

结论（E1b 第二轮返修）：

- G2-g6-01：已补：17f74d3、690ee4c（l3）、bc2b7f5（收尾：`contracts.test.ts` 的"行情表还没建"改到只装地基迁移的库）
- G2-g6-02：已补：17f74d3、50eb563、690ee4c
- G2-g6-03：已补：173ba23（l3 的接线行）、c567be6（各用例的 `routes` 登记 `GET /api/health`）
- G2-g6-04：答复：照推荐（推翻已有答案：否）；已补：455cf1a、41ffb3c（l2：两步各点名一份披露的夹具与锁定断言）、c567be6（契约补充写明原子预留的口径——同一事务里先 `pg_advisory_xact_lock` 再合计本月再写 `reserved`——以及 `facts` 交付时要带的两连接并发单测和去掉锁的对照）。按 `data.accessions` 取披露、原子预留本身与它的并发单测归 `facts`，交付时补；地基不在调试入口加跨请求的同步点（理由见决策文件）
- G2-g6-05：答复：照推荐（推翻已有答案：否）；已补：455cf1a、41ffb3c
- G2-g6-06：答复：照推荐（推翻已有答案：否）；已补：455cf1a、41ffb3c（l2 的两步场景与 `price_readings` 断言）、6828b83（收尾：`price_bars` 的最少列写进契约，`prices:split` 追加两步的 `price_bars` 断言）

### g7 服务端契约与 review-risks

| 编号 | 用例 | 受阻的板块 | 缺什么（文件、导出、表、设置行、授权或凭据） | 归谁提供 | 最小的追加式改法（只许新增，不改已有签名） | 怎么验证补好了 | 标记 |
|---|---|---|---|---|---|---|---|
| G2-g7-01 | `foundation:run-scenario`、`foundation:debug-guard`（原 G-g7-01，S-84） | `foundation` | S-84 缺页面清理动作和动作拒绝的运行证明。前一用例只点运行按钮，后一用例只检查页面访问和调试 API。`server-contract.test.ts` 对 S-84 只核对登记文字。 | `foundation` | 追加服务端动作测试，覆盖有调试权限的会话清理本次运行、普通会话和生产环境拒绝执行。 | 清理成功后读回 `cleaned`、业务表为空、另一运行仍在。拒绝路径返回 404，数据库无写入。 | [可直接地基修补] |
| G2-g7-02 | W-05 至 W-11 占位演练（原 G-g7-02，RK-004） | `foundation`、`facts`、`rules`、`trading` | `placeholder-drill.test.ts` 的 W-06 负例只查不存在的披露编号，W-07 只查不存在的事实键。取消完整性过滤或确认状态过滤，这两个负例仍然绿。风险登记也缺该演练的具体检查入口。 | `foundation` | 给演练追加有披露头但附件未读全的输入，以及已存在的 `pending`、`void` 事实。为 RK-004 追加演练文件和 E2 逐行记录位置。 | W-06、W-07 各自读出合格行并排除已存在的不合格行。分别去掉过滤条件，对应用例变红。E2 记录 W-05 至 W-11 每行的灌种、读回、拒绝和清理结果。 | [可直接地基修补] |
| G2-g7-03 | `rules:scout-buy`（原 G-g7-06，RK-030） | `foundation`、`rules` | 缺同一锁定用例的正例和反例双视口记录。`e1c-preseeded.test.ts` 通过 Mock 注册反例场景，另写判断函数模拟锁定断言。实际用例请求的是 `rules-scout@with-v13`。交接报告目前只列出 `trading`、`console` 两棵参考实现候选树，与计划第 0 节要求的 `rules`、`trading` 有缺口。 | `foundation`、`rules` 参考实现会话 | 按计划追加 `rules` 候选树和针对 `rules:scout-buy` 的变异。保留任务名登记，跳过本轮决策逻辑，让原场景读到恰好一条来源为 `fixture` 的当日决策。 | 同一候选基线的正例在桌面和手机通过，反例在两个视口都失败于 `produced_by` 断言。将提交号、用例编号和视口结果记入 E1c 记录。 | [可直接地基修补] |
| G2-g7-04 | 全套验收开跑预检（RK-023、RK-027） | `foundation` 及使用公共夹具的板块 | `global-setup.ts` 先调用 `GET /api/health`，再执行 S-81。服务端契约表缺第一步的独立接线行，包含预览保护层放行、应用响应字段和预检中止条件。暂存工作流已给 Playwright 提供放行凭据。 | `foundation` | 追加健康预检的 S 行，登记平台放行、应用层公开浅探针、环境与提交核对、Mock 与槽位核对，并关联 `preflight.test.ts` 和 E2 证明。 | 预览返回 200 后才调用 S-81。生产环境、提交不符、适配器非 Mock 或槽位代际不符时，在登记运行前中止。 | [可直接地基修补] |
| G2-g7-05 | 本机工作树的 S-81 预检 | `foundation` 及使用公共夹具的板块 | `scripts/sync-env.mjs` 的允许名单漏掉 `EXPECTED_DATABASE_HOST`。只同步主副本测试配置后，`identityProblems` 因缺少预期数据库项目而中止整轮。本轮用合成输入复核了变量被丢弃。 | `foundation` | 将该测试项目变量追加到同步名单，并补同步测试。 | 用合成工作树配置验证该变量被保留。身份核对接受预期测试项目，仍拒绝项目不符。 | [可直接地基修补] |
| G2-g7-06 | `foundation:cleanup`、`trading:follow-chain`（RK-034，W-35 至 W-37） | `foundation`、`console`、`follow`、`trading` | 网页写入缺与 S-03 协调的事务门禁。场景任务持锁检查 `e2e_runs.status`，W-35 至 W-37 的会话与时钟契约只给身份和时间。清理完成后，已发出的网页请求仍可能向本次范围写入指令、跟投登记或赎回。 | `foundation` 提供事务检查，`console`、`follow` 接入 | 追加受会话约束的测试范围写入检查。在网页写入事务中锁住登记行，确认 `active` 后才写，并将拒绝规则补登到 W-35 至 W-37。 | 在隔离库并发执行提交与清理。先获锁的写入由清理收回，清理开始后的写入被拒。读回本次范围全空，相邻范围完整。 | [可直接地基修补] |
| G2-g7-07 | E1c、E2 的 W-05 兼容表清理（关联原 G-g4-01、G-g7-02） | `foundation`、`prices` | `scripts/w05-compat.mjs --drop` 生成按当前 schema 删除 `price_readings` 的 SQL，缺兼容表身份校验。当前 schema 若已有正式行情表，生成的 SQL 可删掉它。 | `foundation` | 为兼容表追加可核对的标记，并在清理 SQL 前追加一次性测试 schema 和兼容表标记校验。 | 在隔离库中，带标记的兼容表可清理。同名正式表和非一次性 schema 均被拒，读回原表和原行仍在。 | [可直接地基修补] |

结论（E1b 第二轮返修）：

- G2-g7-01：已补：e3753cc
- G2-g7-02：已补：5c6eca7（l3 的演练）、c567be6（`docs/review-risks.md` RK-004 的检查入口与 E2 记录位置）
- G2-g7-03：部分补。地基一侧已补：c992f99（`e1c-preseeded.test.ts` 的反例写法）。双视口实跑已有记录，但反例的核对仍没有判合格。最终审查 r15 F2（必修）之后按 `local/ref/rules/m10/check.md` 第 1、4 项重做了一次，以重做为准。同一基线是候选树 `ref/rules` 的 `2fdd8289112227026f675fb68b3338951124a202`（基 `f8bac78`，本机 `local/ref/rules/`，不入库）。正例：`rules:scout-buy` 在 ref-verify 里桌面、手机都通过（`counted=yes`）。反例：改受保护的夹具 ref-verify 不许，所以在 ref-verify 之外单独实跑两次，A 只打预置补丁，B 打收窄后的实现补丁（只换掉写当日决策那一句插入）加预置补丁；A、B 的桌面、手机都失败在 `e2e/acceptance/rules.spec.ts:18:25` 的 `expect(d.produced_by).toBe("rules.decide")`，报 `Received: "fixture"`。`job_runs` 里 `rules.decide` 四行都是 `ok`、`null`、`foundation.run-cycle`，`details` 是 `existing: true`：参考实现查到预置的那条就提前返回，B 没有执行到实现补丁改的那一行。Codex 核对（`m10/check2.md`）结论是**退回**：实现补丁退回（执行到改动处时跟投截止会因查不到决策而回滚）、作为第三种反例的证据退回（B 没有触发变异，没有覆盖"任务漏跑"）；预置补丁、报告一致性两项合格。还开着：要让"任务没跑"由实现补丁造成、不由预置行造成的反例写法，交给编排决定。详见 `docs/stage0-report.md`"E1c / 第三种反例"。最终审查 r16 F1（必修）照旧没过：`m10/check2.md` 末行仍不是 `M10-CHECK: 合格`。判断会话定了新写法，在同一基线上把实现补丁改成 `rules.decide` 照常登记、处理函数整体空返回（不跑任何决策逻辑），再加原来的预置补丁；地基里没有要改的，交编排（见报告"审查欠账与这一轮的返修 / G"）。还是"部分补"。
- G2-g7-04：已补：173ba23
- G2-g7-05：已补：073b466
- G2-g7-06：已补：74f3ea3、a01c5f5（同 G2-g3-03 的出口，覆盖 W-35 到 W-37）、c567be6（两连接并发证明）
- G2-g7-07：已补：0059371（l3）；收尾 c567be6 在 W-05 说明补上 `--drop` 只删带标记的兼容表

## 第三轮（被审 09ba67e，只复核第二轮改动）

- 审计用的命令行与模型：Codex CLI 0.180.0，gpt-6.2-sol，推理强度 high，只读沙箱；3 路（a 契约与适配器、b 夹具场景用例、c 调试与测试设施），只复核第二轮改动
- 作者家族：anthropic
- 审计家族：openai
- 被审提交号：09ba67e6541fb68317b4d6eccab463a7defdc97e；状态：完成

三份结果原样贴在下面（只看 `dab7e93..09ba67e`，共 17 条），每节表后是逐条结论。[需要你决定] 的三条（G3-a-01、G3-b-02、G3-b-04）发起人答复照推荐、推翻已有答案：否。返修提交：`2ecbc2f`（代码出口与测试设施）、`27356af`（场景、锁定用例改正、登记与接线说明）、`686ef0e`（任务名一节补 `trading.reconcile`）；逐条的核对用例在 `src/lib/contracts/e1b3.test.ts`、`src/lib/debug/e1b3-readback.test.ts`、`e2e/support/scenarios-e1b3.test.ts`，以及 `src/lib/db/rls.test.ts`、`scripts/w05-compat.test.ts` 里以 G3- 开头的用例。

### a 契约与适配器

| 编号 | 用例或条目 | 受阻的板块 | 缺什么 | 归谁提供 | 最小的追加式改法 | 怎么验证补好了 | 标记 |
|---|---|---|---|---|---|---|---|
| G3-a-01 | `trading:follow-chain`（原 G2-g1-03、G2-g2-02） | `trading`、`follow` | W-33 要求赎回卖出所得先交割入账，再按赎回编号结算。`settle` 步只跑 `follow.redemptions` 和 `follow.payouts`，后续 `rerun` 也没有登记负责交割入账的 `trading.reconcile`。照现有接线实现，卖出款仍在待入账清单里，跟投人的应付余额不足以完成结算。 | `foundation`、`trading` | 在 `settle` 步的两个跟投任务之前追加 `trading.reconcile`，并在 W-33 登记这一步的交割交接。 | 双视口跑全链路，读回先扣股、交割后将卖出所得转入该笔赎回应付，随后只生成一张付款单。 | [需要你决定] |
| G3-a-02 | `follow:claim` 的 `none#assigned`（原 G2-g2-01） | `follow` | W-31 补充要求执行人工指定时走 `assignmentPath`，并经 W-25 校验链开放。W-31、W-25 的消费者用例和验收登记均漏了 `follow:claim`。 | `foundation` | 在 W-31、W-25 和该用例的 `contracts` 追加双向登记。 | 核对两处登记互指，跑 `none#assigned` 和 `assigned-again`，只认领一次并生成一封到账通知。 | [可直接地基修补] |
| G3-a-03 | `follow:payout-verify`（原 G2-g2-03） | `follow` | `payOutForPayout` 在契约补充里同时挂到 W-33、W-29。W-33 已登记该用例，W-29 的消费者和该用例的 `contracts` 仍漏了这条付款核销接线。 | `foundation` | 给 W-29 追加消费者 `follow` 和用例 `follow:payout-verify`，同步验收登记。 | 核对 W-29 双向登记，并确认付款状态与账本过账在同一事务提交。 | [可直接地基修补] |
| G3-a-04 | W-33 付款凭证去重（原 G2-g2-03） | `follow` | `payOutForPayout` 在同一范围内只按交易编号查重，缺少链编号。付款单的唯一约束按范围、链和交易编号识别凭证，因此账本会把不同链上编号相同的两笔交易误判为同一笔。 | `foundation` | 追加按链核销的出口，按付款单及链编号、交易编号绑定过账，保留现有流水引用格式。 | 同链同编号只能核销一张单，异链同编号可分别核销，各自重跑均无重复过账。 | [可直接地基修补] |
| G3-a-05 | `follow:mobile`、`follow:redeem-sign`、`follow:redeem-once`（原 G2-g2-06） | `follow` | W-30 新补充指定 W-37 调用 `verifyRedeemSignature`，实际公开的核验入口是 `src/lib/follow/eip712.ts#verifyRedeem`。按新补充导入会编译失败。 | `foundation` | 在 W-30 补充中明确 W-37 调用现有的 `verifyRedeem`。 | 按接线从网页提交签名，核对合法请求返回 201、无效签名和重放被拒。 | [可直接地基修补] |
| G3-a-06 | `trading:follow-chain`（原 G2-g1-05、G2-g2-06、G2-g7-06） | `trading`、`console`、`follow` | 用例实际向 W-35、W-36、W-37 发三次 POST，验收登记的 `routes` 三条全缺。新增运行门禁又点名该用例，W-13、W-23 及用例的 `contracts` 均未登记这两条身份接线。 | `foundation` | 给该用例追加三条 POST 路由，并在 W-13、W-23 和验收登记中补齐双向引用。 | 从用例的实际请求逐项对照 `routes`、W 行和 `contracts`，确认三个入口及各自的身份接线均可追溯。 | [可直接地基修补] |
| G3-a-07 | `prices:split` 的 `two-step`（原 G2-g6-06） | `prices` | 锁定用例两步都读取 `price_bars`，W-05 补充也规定了该表的列和权限。场景约定仍写着只核对 `price_readings`，W-05 和验收登记也没有挂上新增的 `price_bars` 读回关系。 | `foundation` | 追加适用于 `prices:split` 的 W-05 读回登记，并注明收尾的 `price_bars` 契约覆盖早先的场景说明。 | 核对双向登记，用测试角色读回两步的历史复权价从 0.30 更新到 3.00，每个来源在该交易日各一行。 | [可直接地基修补] |
| G3-a-08 | W-04 `enqueueAt`（原 G2-g1-04、G2-g5-02） | `trading`、`notify` | 新导出的 `notificationTime` 未登记。它也会把不存在的日历日期自动滚到下个月，导致 `enqueueAt` 接受契约要求拒绝的时刻并落库。 | `foundation` | 在 W-04 补登 `notificationTime`，复用现有的 `isoInstant` 校验字符串日期。 | 合法时区偏移正确转为 UTC，不存在的日历日期抛错且无新增通知。 | [可直接地基修补] |
| G3-a-09 | W-33 `redemptionSettlement`（原 G2-g2-02） | `follow` | 契约补充把读回的结算时刻写成 `at`，实际 `SettlementReading` 返回 `settledAt`。按文档读取会取不到结算时刻。 | `foundation` | 追加返回字段说明，明确写入参数为 `at`、读取字段为 `settledAt`。 | 写入结算后经 `redemptionSettlement` 读回同一时刻，重跑仍返回首次保存的时刻。 | [可直接地基修补] |

G3-a-01 推荐答案是在 `settle` 步先运行 `trading.reconcile`，沿用已登记的交割入账规则。推翻已有答案：否。

结论（E1b 第三轮返修）：

- G3-a-01：答复：照推荐（推翻已有答案：否）；已补：`27356af`、`686ef0e`（"任务名"一节的开跑前提补上 `trading.reconcile`；`trading-follow-chain` 的 `settle` 步依次跑 `trading.reconcile`、`follow.redemptions`、`follow.payouts`，`rerun` 在 `follow.redemptions` 之前也跑 `trading.reconcile`，原有任务与次序不变；接线说明"契约补充·E1b 第三轮返修"的 W-33 一条写明交割入账 → 结算 → 只出一张付款单的交接；`scenarios-e1b3.test.ts` 核对）。双视口实跑等 `trading`、`follow` 交付（同 G2-g1-05）
- G3-a-02：已补：`27356af`（W-31 消费者加 `follow`，W-31、W-25 的消费者用例与 `follow:claim` 的 `contracts` 两边互指；W-31 自登记后另有 18 条预置了 `followers` 的 `follow` 用例读的是自己写的名单，在 `scenarios-e1b2-wrap.test.ts` 的例外表里写明理由）
- G3-a-03：已补：`27356af`（同 G3-b-01：W-29 消费者加 `follow`、消费者用例加 `follow:payout-verify`，登记的 `contracts` 引用 W-29。W-29 的提供者就是 `follow`，照 W-35 到 W-37 的先例自登记）。"付款状态与账本过账同一事务"由 `follow` 交付时按契约补充实现，地基一侧的过账出口见 G3-a-04
- G3-a-04：已补：`2ecbc2f`（`holder-ledger.ts#payOutForPayoutOnChain`：付款单要在本范围、链编号相符；同链同编号只核销一张单，异链同编号分别核销，各自重跑 `duplicate`，流水关联单号格式不变；`payOutForPayout` 原样保留，对异链同编号是更严的拒绝；`e1b3.test.ts` 核对）、`27356af`（契约补充写明 `follow.payouts` 改用这个出口）。收尾核对后补：`3d2c054`（chk3：同单同链同交易换持有人重跑仍能再过账——流水唯一键带持有人。`payOutForPayoutOnChain` 改为核对 `payouts.follower_id` 等于持有人、没有归属也拒绝，同一组（单、交易）已记给另一位持有人拒绝 `payout-mismatch`；`payOutForPayoutSheet` 经它一并生效，`payOutForPayout` 补同一条；`e1b3.test.ts`"G3-a-04 收尾"一组核对，账本只留一条流水）
- G3-a-05：已补：`27356af`（W-30 一条改为"经 W-37 由 `src/lib/follow/eip712.ts#verifyRedeem` 核验"，原名写在勘误里；`scenarios-e1b3.test.ts` 核对文中不再把 `verifyRedeemSignature` 当入口、`eip712.ts` 确有 `verifyRedeem`）
- G3-a-06：已补：`27356af`（W-13、W-23 消费者加 `trading`、消费者用例加 `trading:follow-chain`，登记的 `contracts` 引用两行）。`routes` 三条不是缺口：三个 POST 在用例里是字面地址，`contract-matrix.mjs` 直接识别（`--all` 输出里 calls 1 到 3 分别经 W-35、W-36、W-37 认到提供者），`routes` 的 `extra` 只给经辅助函数发的请求补录，再写一遍会被数成两次访问；`scenarios-e1b3.test.ts` 用矩阵自己的输出核对
- G3-a-07：已补：`27356af`（W-05 消费者加 `prices`、消费者用例加 `prices:split`，两边互指；两步场景约定里"暂只核对 `price_readings`"一句后注明被收尾的 `price_bars` 契约覆盖、两张表都要读回），`2ecbc2f`（S-82 的 `price_bars` 读回配额，见 G3-c-04）
- G3-a-08：已补：`2ecbc2f`（`notificationTime` 对字符串按真实日历日与时刻回算，2027-02-30、平年 02-29、24 点、60 分都抛错，`enqueueAt` 不写入；带偏移、省略秒的合法时刻照旧；`e1b3.test.ts` 核对），`27356af`（契约补充补登 `notificationTime`）。和 `isoInstant` 同一个认法，没有直接调用它：`isoInstant` 要求有秒，会拒绝 `enqueueAt` 原来接受的省略秒写法
- G3-a-09：已补：`2ecbc2f`（`e1b3.test.ts` 核对读回字段是 `settledAt`、没有 `at`，重跑仍是首次时刻）、`27356af`（契约补充写明写入参数 `at`、读回字段 `settledAt`）

### b 夹具场景用例

| 编号 | 用例或条目 | 受阻的板块 | 缺什么 | 归谁提供 | 最小的追加式改法 | 怎么验证补好了 | 标记 |
|---|---|---|---|---|---|---|---|
| G3-b-01 | `follow:payout-verify`（原 G2-g2-03） | `follow` | 新增断言要求按 W-29、W-33 的核销契约过账。契约补充已写明两个编号，接线表和验收登记只给这条用例登记了 W-33。 | `foundation` | 在 W-29 追加消费者 `follow` 和用例 `follow:payout-verify`，在该用例的 `contracts` 追加 W-29。 | 核对 W-29、W-33 都能从验收登记双向追到该用例，双视口通过核销和重跑断言。 | [可直接地基修补] |
| G3-b-02 | `rules:once-a-day`（原 G2-g4-08） | `rules` | 新增断言要求第二轮也返回 `ok`。任务查到当天已有决策后以 `skipped` 结束，符合 runner 对已检查且无待办的定义，也满足计划 §4.4 的当日唯一性，但会被锁定用例拒绝。 | `foundation` | 追加 `again` 步的成功语义，允许 `ok` 或带当天已有决策原因的 `skipped`，保留 runner 来源、结束时刻和决策唯一性断言。 | 首轮产出唯一决策，第二轮查重后返回 `skipped` 时双视口通过，第二轮抛错时失败。 | [需要你决定] |
| G3-b-03 | `prices:split`（原 G2-g6-06） | `prices` | 新增断言在拆合股前后都读取 `price_bars`。场景约定仍写暂只验 `price_readings`，契约补充则要求 `price_bars` 入库并重算。按前一处实现会卡在首步读回。 | `foundation` | 在两步场景约定下追加收尾勘误，明确两张表都要读回，并指向 `price_bars` 的最少列和唯一键。 | 按接线完成迁移后，双视口读回同一交易日的 `price_bars.adj_close` 从 `0.30` 重算为 `3.00`。 | [可直接地基修补] |
| G3-b-04 | `console:assign-transfer`（第二轮新增步骤） | `console` | 用例现在要求选候选前就能填写动态码。按计划 §4.6 的顺序，页面可以先禁用输入框，选中候选后再启用。该实现满足未选不能提交，却会在新增填写步骤超时。 | `foundation` | 追加对两种表单状态的判定。输入框未启用时核对提交按钮禁用，已启用时填码后再核对提交按钮禁用。 | 两种表单在桌面和手机都能走完选候选、填码、提交和核验。未选候选时提交按钮均禁用。 | [需要你决定] |

G3-b-02 推荐允许第二轮在确认当天已有决策后以 `skipped` 成功结束。推翻已有答案：否。  
G3-b-04 推荐兼容选候选后才启用动态码输入框的表单。推翻已有答案：否。

结论（E1b 第三轮返修）：

- G3-b-01：已补：`27356af`（同 G3-a-03）
- G3-b-02：答复：照推荐（推翻已有答案：否）；已补：`27356af`（`rules:once-a-day` 第一轮照旧 `ranOk`；第二轮允许 `ok`，或 `reason` 写出 2027-01-05 的 `skipped`；来源 `foundation.run-cycle`、结束时刻、当天唯一一条结论、`decisionOn` 的写入来源都照旧核对，第二轮失败、中断、推迟都不算通过。这是改正卡死的一处：`skipped` 是 runner 定义的"查过、没有要做的事"，计划 §4.4 只要求当天唯一。契约补充写明 `skipped` 的原因要写出那一天；第二轮钉住原文的核对 `scenarios-e1b2-l2.test.ts` 跟着改正）。收尾核对后补：`3d2c054`（chk3：只看原因含当天日期，别的跳过原因也能过。第二轮 `skipped` 改为核对确因当天已有决策：`reason` 恰好是 `decision-exists:2027-01-05`、`details.decisionId` 指向当天那一条决策、那条决策写在第一轮与第二轮登记之间（数据库时钟）；`e2e/support/rules-once.ts#onceADayAgainProblems`，`rules-once.test.ts` 单测不该通过的跳过；契约补充同步）
- G3-b-03：已补：`27356af`（同 G3-a-07 的场景约定勘误）
- G3-b-04：答复：照推荐（推翻已有答案：否）；已补：`27356af`（`console.spec.ts` 追加 `fillIfEnabled`：选候选之前输入框能填就填错码，没启用或没出现就不填，两种表单都断言按钮是灰的；之后选候选、填码、提交、核验照旧。这是改正：原写法对"选中后才出现"的表单会在填码一步超时；对"先禁用"的表单其实不会超时（`fillSecret` 走 `evaluate`，不等可操作），但会往禁用框里写值，两种都由 `fillIfEnabled` 处理。"未选不能提交"的断言保留；第二轮 M-18 的位置核对 `scenarios-e1b2-wrap.test.ts` 跟着改正）

### c 调试与测试设施

| 编号 | 用例或条目 | 受阻的板块 | 缺什么 | 归谁提供 | 最小的追加式改法 | 怎么验证补好了 | 标记 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| G3-c-01 | G2-g6-02，`prices` 交付检查 | `prices` | `src/lib/db/rls.test.ts:229` 仍在加载全部迁移的库里，把所有 `*_scope_fixed` 策略所属的表与地基表清单做精确比较。正式行情迁移按接线追加同名规则的策略后，`verify` 会失败。 | `foundation` | 将地基策略清单的精确比较限定在地基表上，继续在完整迁移库检查所有业务表的权限。 | 加载带范围固定策略的正式行情迁移后跑 `verify`。缺少地基策略或新增表未开启行级权限时，仍由对应检查拒绝。 | [可直接地基修补] |
| G3-c-02 | G2-g5-03，`notify:fallback` | `notify` | 调试入口解析 `restart: true` 后仍按普通步骤调用 `runCycle`，没有执行计划 §4.7 要求的进程重启。当前只有 Vitest 辅助函数会重载模块，板块在自己的可写路径内无法让部署上的锁定场景真正重启。 | `foundation` | 为 S-01 的 `restart` 步追加仅测试环境可用的隔离执行入口，沿用同一测试库及已登记范围，并补登接线。 | 在两个视口核对第三次失败后的自检和心跳确实由新进程执行，失败计数仍生效，成功投递后下一轮恢复心跳。 | [可直接地基修补] |
| G3-c-03 | G2-g7-07，W-05 兼容表清理 | `foundation`、`prices` | `--drop` 只排除生产角色和生产模式，再核对表注释。共享测试库若误装了带标记的兼容表，生成的 SQL 仍会删表，缺少原条目要求的一次性库校验。 | `foundation` | 为一次性库追加显式登记，生成的清理 SQL 在核对表标记前先核对当前库及模式与该登记一致。 | 在隔离库模拟一次性目标和共享目标，分别放入同样带标记的表。只允许清理已登记的一次性目标，共享目标和无标记的正式表及原行均保留。 | [可直接地基修补] |
| G3-c-04 | `prices:split` 的 `two-step`，关联 G2-g6-06 | `prices` | 新增历史断言仍走验收登记里的普通 S-82 读回。两步分别可写入 512 和 522 条 `price_bars`，而 S-82 每表无排序地截取 500 条。按交易日顺序写入的合规实现可能读不到断言指定的 1 月 8 日。 | `foundation` | 为 S-82 的 `price_bars` 追加足以覆盖该场景的按范围读回配额，并在验收登记注明该依赖。 | 按交易日顺序写入两源完整历史，确认两步均读回 1 月 8 日的两条记录，再在两个视口跑 `prices:split`。 | [可直接地基修补] |

结论（E1b 第三轮返修）：

- G3-c-01：已补：`2ecbc2f`（`rls.test.ts` 的 `*_scope_fixed` 精确比较只限在地基表上；新增一条查完整迁移库每张表都开着行级权限、带这条策略的都是业务表；另一条装一张照地基写法带策略的合成板块表和一张没开行级权限的表作对照：前者不再让检查变红，后者被查出来）
- G3-c-02：部分不是缺口：部署上的调试入口跑在 Vercel 函数里，起不了新进程，要"新进程执行"就得改调试入口与 runner 的分工、在部署上另起执行进程，第二轮已把这个边界记进决策文件；正确的 `notify` 实现在部署上照样通过（不受阻），"重启后计数不丢"由单元测试经 `runStepsWithRestart` 证明，只放内存的对照实现在那里失败。缺的是强制：原来只写"notify 交付时补"。已补：`27356af`（`scenarios-e1b3.test.ts` 的交付门禁：`delivered/notify.json` 为 `true` 时，`src/features/notify/` 下要有调用 `runStepsWithRestart`、点名 `notify-fallback` 和 `restart` 步的单元测试，否则 `verify` 变红；接线说明"任务名"一节和契约补充写明）。收尾核对后补：`3d2c054`（chk3：部署入口仍按普通步骤跑，门禁只查字符串。调试入口与 `/debug` 的运行按钮改经 `restart-isolation.ts#runScenarioRequest`，`restart: true` 起的那一段在新的 `node:worker_threads` 工作线程里跑（新的 V8 隔离区与模块实例，`restart-worker.ts` 由 Turbopack 单独打包），返回体的 `isolation` 写明线程号与 `calls`；`foundation:run-scenario`（场景 `foundation-restart`）与 `notify:fallback` 在部署上断言线程号大于 0、`calls` 为 1；字符串门禁换成 `e2e/support/notify-restart.test.ts`：`notify` 交付后在 `verify` 里真的跑 `notify-fallback` 五步，断言失败计数保留、成功投递后心跳恢复。上面"部署上换进程不是缺口"一句作废）
- G3-c-03：已补：`2ecbc2f`（`scripts/w05-compat.mjs --register` 把当前库与 schema 登记在 schema 注释里；`--drop` 的 SQL 在核对表标记之前先核对登记的库名、schema 与当前一致；没登记的共享目标里同样带标记的兼容表、登记对不上的库都拒绝，表和原行都在；没有标记的正式表照旧拒绝；生产 schema 登记本身也拒绝。第二轮两条原有用例在删之前先登记，断言不变），`27356af`（W-05 开跑前提的 E1c 一条写明）
- G3-c-04：已补：`2ecbc2f`（`run.ts#READ_BACK_LIMIT`：S-82 读回 `price_bars` 每个范围最多 2000 行，其余表仍 500 行；`e1b3-readback.test.ts` 在只装地基迁移的库里建合成 `price_bars`，两个来源按交易日顺序写满一年多的日线，读回全部行、含 2027-01-08 的两条，普通表照旧截在 500 行），`27356af`（S-82 一行写明）

## 返修记录

| 轮次 | 被审提交号 | 返修提交号范围 | 状态 |
|---|---|---|---|
| 第 1 轮 | f0fc172e77841ff193b1c8459291dd3107fd74a7 | `f0fc172..` 到收录本文件的提交：三条线 7d78af5 起（l1、l2、l3 各自的提交与报告，合并提交 d66b072、3bcabfc、00312b9），收尾 453e347 起（453e347、04a8e17、c34752f、42baed5、39a60a7、d87412b 与本文件、报告所在的提交） | 58 条全部有结论：[可直接地基修补] 49 条已补（其中 G-g1-05、G-g1-07、G-g2-01、G-g2-02、G-g6-10、G-g7-02、G-g7-06 是地基一侧已补、还要上游板块交付或 E1c、E2 实跑记录），[需要你决定] 9 条按答复已补；E1c 新增 7 条已补。`corepack pnpm verify` 全绿，`contract-matrix` gaps=0。还开着的事项见 `docs/stage0-report.md`"E1b 契约缺口审计与返修" |
| 第 2 轮 | dab7e93b8a011fc1a4fca4636384a4d614139e0f | `dab7e93..` 到收录本节的提交：三条线（l1 `d7b216d` 起、l2 `98b245c` 起、l3 `173ba23` 起，各自的报告与合并提交 `a562761`、`6e847e0`、`99cd932`），收尾 `bc2b7f5` 起（`bc2b7f5`、`3595cd9`、`f63701b`、`8556bfb`、`85b09ce`、`f518a6c`、`6828b83`、`ba0efe7`、`c567be6`、`a92aaa7` 与本节、报告、决策文件所在的提交） | 45 条全部有结论：[可直接地基修补] 31 条已补（其中 G2-g1-05、G2-g1-06 是地基一侧已补、等上游板块交付，G2-g7-03 的双视口实跑等 E2），[需要你决定] 14 条照推荐已补（G2-g6-04 的原子预留与并发单测归 `facts`，交付时补）；E1c 新增 G-e1c-08 到 G-e1c-15 共 8 条已补。`corepack pnpm verify` 全绿，`contract-matrix` gaps=0。还开着的事项见 `docs/stage0-report.md`"E1b 契约缺口审计与返修 / 第二轮" |
| 第 3 轮 | 09ba67e6541fb68317b4d6eccab463a7defdc97e | `09ba67e..` 到收录本节的提交：`53d7f30`（第二轮收尾的限速补修，不在这轮被审范围），第三轮 `2ecbc2f`（代码出口与测试设施）、`27356af`（场景、锁定用例改正、登记与接线说明）、`686ef0e`（完整 verify 第 1 次红：任务名一节漏了 `trading.reconcile`）与本节、报告、决策文件所在的提交 | 17 条全部有结论：[可直接地基修补] 14 条已补（G3-a-06 的 `routes` 一半、G3-c-02 的"部署上换进程"一半不是缺口，理由见上），[需要你决定] 3 条照推荐已补；`corepack pnpm verify` 全绿，`contract-matrix` gaps=0、todo=0 |

E1b 到此结束，之后的测试强度类问题交 E1c 的刻意写错实现检验，其余交合并前的最终审查。
