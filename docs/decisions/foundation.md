# 板块 foundation 的决策记录

## 需要地基变更：`.ai/bin/review-run.mjs` 可信自检误把注释当依赖（2026-12-28）

- 现象：`node .ai/bin/review-run.mjs review --local-commit --author anthropic` 退出码 20，`review-run: trusted-missing .ai/bin/x 不在固定的 main 提交上，无法确认审查脚本可信`（`origin/main` = `a2f09db`）。
- 原因：`main` 上第 236 行注释举例写了 `import "./x"`，`localImports()` 的正则不跳过注释，`dependencyClosure()` 去 `main` 上找 `.ai/bin/x` 找不到。缺陷从 `c104f34`（安装模板）起就在。
- 为什么不在本分支修：自检读的是 `main` 上的文本；`.ai/` 是受保护路径。设 `REVIEW_RUN_TRUSTED` 跳过自检等于绕过守卫，没做。
- 最小补丁（只改注释，不改行为）与重跑步骤：见 `docs/stage0-report.md` 第 8.4、8.5 节。
- 状态：搁置，等维护者把补丁合进 `main`。

## 第一轮审查返修里的小决定（2026-12-29，可撤回）

- 授权到期日当天起算失效（生效日期 ≤ 今天 < 到期日，美东日期）。撤回：改 `src/runner/gates.ts#activeAuthorizations`。
- shadow 交易日的"正常运行"证据：`prices.daily`、`rules.decide`、`trading.reconcile` 当天各至少一次 ok（`src/runner/evidence.ts#SHADOW_DAY_JOBS`）。撤回：改这个列表。
- 隔离恢复改认数据库标记 `btdr.restore_target = 'isolated'`，不比主机名（运行手册第 5 节）。
- 赎回卖出在持仓里按各档股数比例摊（`readPositions`）。
- 指令执行时被拒：`exec_status = failed`、`reason` 非空（`docs/wiring.md`"场景约定"）。
- manual-test 上 Privy 登录的发起人在 `/debug` 只读看真实链路记录（`src/lib/debug/access.ts`）。
- 权限测试可以连本机的 PostgreSQL 服务端（`TEST_POSTGRES_URL`，只许 localhost），CI 的容器步骤暂存在 `stage0/github/workflows/ci.yml`。
- need_decision：R2-F18 状态页那一半、转账查询的区块窗口，见 `docs/stage0-report.md`"第一轮审查返修"。
- 上一节的 `review-run.mjs` 卡点：两次审查都已经跑完，不再挡路。

## 第二次审查返修里的小决定（2026-12-29，可撤回）

- 公链转账按区块范围查：插值查找，每两步夹一步二分，最多探 64 次；Mock 公链没写块的，按"最终确认块就是现在，往前每块 15 分钟"推时间线（`src/lib/adapters/transport.ts`）。
- `windowFinalized`：窗口已结束、最终确认块 ≥ `toBlock`、窗口里的候选都已确认。
- `cycleHealthy`：推迟不算做完，跳过算做完（plan 1.4）。撤回：改 `src/lib/runner/job-runs.ts`。
- `permissions()` 默认核对交易密钥；V-2 传 `"read"`。
- F3 用追加迁移里的限制性策略收紧，不改已有迁移。
- 写入前预检的后台角色也接受网页角色（预览没设 `WORKER_DATABASE_URL` 时会回落）。（作废：a4 F13 起预检只认计划第 6 节的成对角色；第 8 轮 F2 起连共享测试库的预览也不再回落，见下面"第 8 轮审查返修"。）
- F13 等发起人决定；分支没有 `switch -C`（会丢掉 9 个没推送的本地提交）。

## 第三次审查返修里的小决定（2026-12-29，可撤回）

- 授权行的内容规则（runner、交易密钥、BTDR、金额、各行的操作关键词与 30 的上限）：`src/runner/gates.ts#PLAN_ROWS`，写法见运行手册第 3 节。
- 卖出按平均成本减剩余成本；scout-1、scout-2 都看 scout 档的条件。
- 分服务请求数只给 live 落库（`foundation.request-counts`，expected 为假）；e2e 只进报告。
- 注册上限用事务级咨询锁串行（`admitAccountTx`）。
- 页面时刻一律按美东时间 `YYYY-MM-DD HH:mm`（接线表"场景约定"）。
- `notify:daily-budget` 改为 26 件（见报告），计划 4.7 待同步。
- CR-008 已落实到 `console:status`、`notify:heartbeat-body`、`required-tests.json`、接线表 W-04。


## 分块通查七线返修与收尾的小决定（2026-12-29，可撤回）

七线各自的报告（`docs/stage0-fixes/a1.md`–`a7.md`）里请协调者登记的小决定，以及收尾这一轮统一做法时定的，都记在这里。逐条理由见各报告和 `docs/stage0-fixes/closeout.md`。

**取代前几轮的决定**
- "赎回卖出在持仓里按各档股数比例摊"（第一轮）改为：按这笔成交的 `follow_allocations` 认出赎回人，只扣他本人在各档的股数（a3 F12）。
- "写入前预检的后台角色也接受网页角色"（第二次）改为：按 plan 第 6 节成对核对，PR 预览 `preview_web`/`preview_web`，`integration`、`manual-test`、本机 `test_web`/`test_worker`，其余中止（a4 F13、收尾）。
- "Mock 公链没写块的按最终确认块就是现在推时间线"（第二次）补充：可以用只写 `number` 的 `latest` 声明更高的链头（收尾，a6 F24）。

**runner 与运维（a1）**
- 恢复指令也认网页记下的 `payload.pauseSeenAt`，但只认等于当时某条暂停原因时刻的值（a1 F20、收尾）。撤回：改 `src/lib/contracts/command.ts#pauseSeenAtOf`。
- `deploy.sh` 启动后最多等 75 分钟（`HEARTBEAT_WAIT_MINUTES`）runner 自己发出的成功心跳，超时停 runner、拒绝。
- 漏跑时刻（含 `cycle-overlap`）都算 shadow 日的异常，偏严。撤回：改 `cleanShadowDays` 那条查询。
- 本机设 `ADAPTER_MODE=sandbox`、`AUTH_ADAPTER=privy` 只提醒，不拒绝；CI 与普通预览拒绝。
- `/api/health` 在生产不报项目编号。
- 备份和恢复照旧用 `WORKER_LOCK_DATABASE_URL`（pg_dump 要直连，runner 上只有这一条），与 plan 第 9 节"只用来取锁"的字面不一致；要收紧就得另配一条只读直连串，属于新密钥，见 `docs/stage0-report.md`"分块通查与七线返修"的"需要你决定"。
- 限速冷却跨轮统一用状态文件（a2 F8，`RATE_LIMIT_STATE_FILE`，生产 runner 默认 `/var/lib/btdr-runner/rate-limits.json`），不另写 `job_runs` 的 `foundation.rate-limits` 行（a1 F25 的提议）。最小间隔按真正发出的时刻算。

**适配器（a2）**
- 中间价不提前舍入，写法至少两位小数；价差除不尽向上进位。
- 币安只读请求的优先级档：权限、规则、余额、公司行动、下单、查单、撤单、成交算"下单前检查"，充值设置和记录算"充值核对"，报价算"行情"；下单前检查与卖出用 `withPriority("pre-order")`、`withPriority("sell")`。
- 页面 CSP 按请求 nonce（`src/proxy.ts`），页面因此一律动态渲染；`style-src` 仍带 `'unsafe-inline'`。

**钱与账本（a3）**
- 收款配置里同一链编号写两条，整份配置拒绝。
- 了结待核实款复用流水类型 `credit`、`move_to_payable`（检查约束只许 7 种，本轮不加迁移），只能整笔了结。
- 没关联轮次的决策只按有效期判断（`trading-guards#half-day-afternoon` 预置的决策没有轮次）；关联轮次 `filled` 也算无效。
- 只对 `sell`、`manual-sell` 强制要求有效期。
- 金额写法 `plain`：至少两位小数，原值更长按原值。

**权限与登录（a4）**
- Privy 范围：生产固定 `live`，其余（manual-test、本机设 Privy）都是 `e2e-manual-test`。
- ~~付款凭证核对没通过时付款单回到 `pending`；`mismatch` 只表示少付，它的交易编号算已核销（`payouts_tx_applied_once`）。~~ 第六轮审查 F1 作废，照计划 4.8 改，见文末"第六轮审查返修"。
- 场景种子的 `id` 只许写 `"@名字"`，按范围推导；主键含不含 scope 见"需要你决定"。
- 非 Mock 的场景适配器只放行计划批准的 EDGAR 样板，且部署要同时是预览、开了真实链路、`ADAPTER_MODE=sandbox`。

**测试支撑（a5）**
- Playwright `trace` 关闭，口令和动态码用 `fillSecret` 填。与手册附录 B.4"trace 只在失败时保留"不一致，按 plan 3.1"口令不进网址和日志"、4.6"测试报告里只出现状态，不出现码"走。撤回：改 `playwright.config.ts` 并恢复 `fill`。
- 本机跑 Playwright 也要有 `EXPECTED_DATABASE_HOST`；远程目标、CI、自报 preview 时要有 `DEPLOYMENT_SHA`。

**场景（a6、a7、收尾）**
- 场景余额的约定：卖出所得次一个交易日到账，当天不进余额接口的 `free`；一步里的余额 Mock 反映这一步运行之前的状态。
- `allocation-pool` 那张 99 股的单改记在确认仓（先锋仓的钱放不下）；`trading-pool` 核过放得下（限价 1.50 × 99 + 0.50 = 149.00 ≤ 150），不改。
- `trading:trial-gate`：不动锁定用例，场景追加四个只含一档步骤的变体。`trading:pool-allocation`：卖出步移进基础步骤。
- 跟投截止由 `rules.decide` 在决策事务里调 `closeLockOnFirstMet`，不写新版本；场景 `follow-lock` 的 `close` 步只跑 `rules.decide`。
- 场景步骤可以写 `transitions` 真的切换模式（操作者 `foundation.scenario`），状态事件记场景时刻。
- 状态页三档条件按 `data-tier` 容器逐档放；邮件带事件键 `MailMessage.events`，只给调试读回。

## 发起人决定后的返修（2026-12-29，发起人对报告"分块通查与七线返修 / 需要你决定"13 条与第四轮审查 7 条必修回复"全部照推荐"）

**已定、照做**
- 规则修订号（报告第 1 条，a3 F19）：不动锁定用例；`src/lib/policy/rules.ts#ruleRevision` 派生修订号，`loadRules()` 带 `revision`；`rules` 写决策时在 `results` 每一条写附加字段 `ruleRevision`，`activeDecision` 第四个参数改为修订号并按它比对。没写修订号的旧行按 `rule_version` 算。撤回：`activeDecision` 改回比对 `rule_version`。
- 地基表主键不含 scope（报告第 2 条，a4 F5）：维持现状，不改迁移。
- `follow:moved-in` 的 `used` 变体（报告第 5 条，a6 F23）：改正锁定用例——核对登记 `@claim-a` 变为 `pending_review`、原有 `dep_0101` 入账行（别人的登记、`fixture` 写的、100.000000）不变、没有入账流水、`follow.commands` 写了一条通知；`follow_deposits` 的唯一键不动。
- `follow:claim` 与 `follow-*` 的公链时间线（报告第 6 条，a6 F25、a7 #14 后半）：`e2e-` 范围的登记时间取场景时钟（`claimRegisteredAt`，场景时钟记在 `e2e_runs.refs` 的 `"~clock"`，不加列、不改迁移）；`follow-claim` 时钟改为 2027-02-03T15:00:00Z（周三美东 10:00，常规时段），锁定用例用这一刻算 `expectedEta`，并追加核对登记时间。Mock 公链加"固定时间线"（`"mock timeline"` 键，块 n = 创世 + n × 15 分钟，按请求块范围回应，核对转账时间），没写这个键的场景行为不变。`follow-claim` 的时间线（创世 03:45Z）：0x2b 14:30（窗口前 e101、指定归属用的 e1aa）、0x2d 15:00（e1f1）、0x2e 15:15（非原生 e103、e1f2）、0x2f 15:30（别的地址 e104）、0x30 15:45（正确的 e1ff）、0x32 16:15（窗口后 e102）；认领窗口 14:40–16:00。步骤：`seen` 15:55（链头 0x30、确认到 0x2e）、`final` 16:32（链头 0x33、确认到 0x31）；`none` 的 `after-window` 16:35、`after-window-2` 16:45、`assigned` 17:00、`assigned-again` 17:05；`two` 的 `after-window` 16:35。原来 `final` 在 +62m、`after-window` 在 +70m，确认块追不上窗口结束（Base 最终确认约 30 分钟），按真实节奏往后挪到窗口结束 30 分钟以后。`follow-claim-once`（创世 01:00Z，e201 移到 0x3d 16:15）、`follow-payout-verify`（创世 00:00Z，-1h 的在 0x3c，-3h 的 f005 在 0x34）同样改成固定时间线。撤回：去掉 `"mock timeline"` 键即回到随步骤时钟的合成时间线。（`follow-claim` 的块时间与步骤时钟已由第五轮审查 F3 改为 5 分钟一块，见下文"第五轮审查返修"；`follow-claim-once`、`follow-payout-verify` 不变。）
- `trading:cap` 的 `unsettled` 变体（报告第 7 条、审查 F6）：锁定的 16 股不动，变体改成发起人只入金 350（CR-010：入金可少于授权上限，不算账实不符）。时钟 2027-01-08T16:00:00Z（美东 11:00）；确认仓这一轮 01-07 已买 98 股 × 3.05 + 手续费 1.10 = 300.00（`partial_canceled`），01-08 15:10Z 主动卖出 98 股 × 3.07 − 0.86 = 300.00，当天未到账。账本 350.00 = 交易所可用 50.00 + 未到账 300.00。本笔剩余 100、授权剩余 700、可用现金 50 → 16 股；把未到账算进去会买 32 股。这一单是确认仓的第 2 次（`confirm-2-`）。
- 暂停级别的显示名（报告第 8 条，a5 F20 的一部分，CR-010）：冻结副本 `e2e/support/labels.md` 按计划第 14 节补 `status.pauseNone`"正常"、`status.pauseBuy`"停买"、`status.pauseAll`"全停"，`node .ai/bin/gen-labels.mjs` 重新生成 `labels.ts`（92 行，计划与冻结副本不再有差异）。`console:status` 追加：`console-status`（停买）运行模式那一块显示停买、不显示正常和全停；`console-base`（没有暂停）显示正常。`required-tests.json` 里 `console:status` 已引用 W-03（读暂停状态），登记内容不用改，`check` 通过。
- `notify:fallback` 的状态一行（报告第 9 条，a7 #13）：改正锁定用例为 `failed` 只有 e4、`given_up` 是 e1、e2、e3；接线表"场景约定"新增"送达状态"一条，写明"同一事件用满 2 次记 `given_up`"。按投递记录逐轮核对的部分不动。
- 取数的最坏预留（报告第 10 条，a5 F27）：接线表"契约补充·W-17 的最坏预留"定下算法：单次最坏费用 =（提示词 token 上限 20000 × 输入标价 + `max_tokens` 2000 × 输出标价）= 0.15 美元；提示词按 UTF-8 字节数加 1000 估上界，超过上限不发（`prompt-too-long`）。标价常量（输入 5、输出 25 美元每百万 token）**没有核对过**，D1/F2 按控制台价目表核对，变了就改 `parse.ts` 并照 `llm.test.ts` 重算场景前提。`facts-budget-concurrent` 预置花费 9.40 改为 9.84：剩 0.16，在一次（0.15）到两次（0.30）之间；先发的那份结算后（实际 0.0275）剩 0.1325，也不够第二次预留，所以两份同时跑、先后跑都恰好一份能发。`facts-budget`、`facts-budget-timeout` 剩 0.01，照旧一次都发不出。撤回：改回固定金额预留。
- 三份初始迁移（审查 F1）：`migrate.yml` 从没运行过（GitHub 上没有运行记录），三份迁移没在任何库上应用过，所以把 `20261229070000_foundation_secrets_delete.sql`（live 动态码只有 `prod_worker` 能删）、`20261229082335_foundation_scope_fixed_payout_tx.sql`（每张表的范围不变限制性策略、少付也算已核销的唯一索引）并进 `20261228170000_foundation_schema.sql`，删掉这两份。并入时：动态码删除直接写进原来那条后台删除策略（`(scope = 'live' and current_user = 'prod_worker') or e2e- 测试角色`，与"放行 + 限制"两条同时满足等价）；`payouts_tx_once` 换成 `payouts_tx_applied_once`（前者是后者的子集）；38 条范围不变策略原样放在文件末尾。列没有变，`src/lib/database.types.ts` 不用改。`rls.test.ts` 的"地基之后追加的迁移"改为"只有一份引导迁移"并核对并进来的三样都在。
- 生产角色的表级删除授权（审查 F7）：照计划第 18 节第 8 条维持现状——生产角色的限制写在行级权限的角色判断里，授权语句不去掉，因为迁移对各环境是同一份；不改迁移。证明见接线表 S-04 与 `src/lib/db/rls.test.ts`（`prod_web` 什么都删不了、`prod_worker` 只能删 `command_secrets`）。

**已定、延后（只记下来，地基这次不改）**
- `trading:follow-chain` 经真实入口（报告第 4 条、审查 F5）：**已在地基完成**（发起人 2026-12-29 改定"现在就改，不再延后"，第五轮审查 F2）。原来定的是"`console`、`follow` 交付后、`trading` 开工前开一次锁定测试勘误"；现在地基在接线表追加 W-35（`POST /api/follow/claims`）、W-36（`POST /api/commands`）、W-37（`POST /api/follow/redemptions`）三行契约和返回 501 的占位路由，锁定用例改为经这三个入口提交，场景 `trading-follow-chain` 删掉了起点里的跟投登记和中途预置的指令、动态码、赎回、一次性编号。详见下文"第五轮审查返修"。
- 备份用的只读连接（报告第 11 条，a1 #5）：给 runner 另配一条只读直连串，只给 `scripts/runner/backup.sh` 用，守住 plan 第 9 节"取锁那条只用来取锁"。这是新密钥，上线前由发起人配置；地基现在不改，备份照旧用 `WORKER_LOCK_DATABASE_URL`。
- 移进 `.github/` 时的配套（报告第 12 条、审查 F3）：E2 时发起人把 `stage0/github/workflows/e2e.yml` 移进 `.github/`，同时更新 `.github/scripts/test/workflow-shape-cases.mjs` 里 e2e.yml 新步骤（槽位步骤、等待循环、作业输出）的断言。（第 11 轮审查 F1 起作废：暂存工作流不再动 `deploy` 作业，可信断言不用改，见文末"第 11 轮"。）`.ai/bin/real-chain.mjs` 不改，保持"只限 EDGAR、只限两个样板、只限开了真实链路的 sandbox 预览"的收窄。
- 证明门禁时点（报告第 3 条、审查 F2）：协调者正在 `main` 上改 `.ai/bin/required-tests.mjs`，地基合并只核对提供者是 `foundation` 的接线证明、服务端契约表与 `foundation:` 用例；业务板块提供的证明在该板块交付时核对。已由 `main` 上的护栏改动处理，这里不改。
- E1b 契约缺口清单（审查 F4，`docs/contract-gaps.md`）：E1b 是下一步，由另一家模型只读审计后交给地基返修；这里不做。

**前几节还开着的两条，已定**
- 计划第 6 节 S-05 起的措辞：CR-009 第 4 条核对后，计划原文没有"靠行级权限"的说法，不改计划；接线表已按实际机制写（别的运行范围靠查询条件 `scope = 运行编号` 隔开）。
- F17 跳过算不算做完：CR-009 第 2 条，维持计划 1.4，跳过算做完（`src/lib/runner/job-runs.ts#cycleHealthy` 不变）。

## 第五轮审查返修（2026-12-29，可撤回）

- **F3 `follow-claim` 的固定时间线**：15 分钟一块时，计划 4.8 与 CR-005 锁定的"登记前 25 分钟、登记后 50 分钟、登记后 2 小时"三个时刻相差 75、145 分钟，落不到同一条时间线上；所以 Mock 公链的固定时间线加可选的 `"blockMinutes"`（1 到 60 的整数，没写仍是 15 分钟，`src/lib/adapters/transport.ts`），`follow-claim` 用 5 分钟一块。时间线（创世 06:40Z，块 n = 06:40Z + 5n 分钟，0x64 = 15:00 = 登记时刻）：0x5f 14:35（登记前 25 分钟的 e101，以及 `none` 变体里指定归属用的 e1aa）、0x64 15:00（`two` 的 e1f1）、0x67 15:15（非原生 e103、`two` 的 e1f2）、0x6a 15:30（别的地址 e104）、0x6e 15:50（登记后 50 分钟、正确的 e1ff）、0x7c 17:00（登记后 2 小时的 e102）；认领窗口 14:40–16:00 = 0x60–0x70。步骤：`seen` 15:55（链头 0x6f、确认到 0x69，e1ff 已看到未确认）、`final` 17:35（链头 0x83、确认到 0x7d）；`none` 的 `after-window` 17:35、`after-window-2` 17:45、`assigned` 18:00（指令 17:55 提交、17:56 核验）、`assigned-again` 18:05；`two` 的 `after-window` 17:35。做判断的步骤都挪到 e102 已出块且已最终确认之后，它只能靠窗口排除，不能靠"还没出块"。锁定用例的期望不变（照计划：只有登记后 50 分钟的 e1ff 算）。撤回：去掉 `blockMinutes`、改回原来的块号与步骤时钟。
- **F1 付款凭证核对没通过**（第六轮审查 F1 作废：协调者按"计划为准"定，改回计划 4.8，见文末"第六轮审查返修"）：错链、错地址、早于付款单（以及金额、时间读不出）的凭证不核销、付款单回到 `pending`，`mismatch` 只留给少付，照接线表 W-29 与迁移里的 `payouts_tx_applied_once`。`src/lib/adapters/chain/parse.ts#judgePayout` 对这些情况改为返回 `rejected`（原来是 `mismatch`），并可核对链和币种（两边都给时必须相同，只给一边算对不上）；锁定用例 `follow:payout-verify` 改正为断言 `@wrong-address`、`@wrong-chain`、`@before-sheet` 是 `pending`、没记上各自的交易编号，`mismatch` 只有 `@short`。场景 `follow-payout-verify` 只是输入（付款单和凭证），没有写状态，不用改。**与计划原文不一致，要发起人补一张变更单**：计划 4.8 `follow:payout-verify` 写的是"收款地址或链不对、时间早于付款单生成，变'金额不符'"，而计划 2.9 只说"少付：显示'金额不符'"；这次按发起人的指示与接线契约改，`docs/plan.md`、`docs/changes.md` 本线不能改。撤回：`judgePayout` 改回返回 `mismatch`，锁定用例改回原断言。
- **F2 `trading:follow-chain` 经业务入口**：见上一节改过的那一条。提交时刻：跟投登记照旧取场景时钟（`claimRegisteredAt`）；指令和赎回按新加的 `src/lib/contracts/web-clock.ts#webSubmittedAt`——固定时钟的场景取最近跑完那一步的时钟（`src/lib/debug/run.ts` 每步写 `e2e_runs.refs` 的 `"~step-clock"`），时钟写 `"now"` 的场景不写、并清掉旧的，由数据库 `now()` 写，所以 `console`、`follow` 现有锁定用例的动态码仍按真实时间核验。场景加了两步不跑任务的 `start`（场景时钟 16:00，用例在这一步之后提交登记）和 `redeem-open`（2027-03-01 15:00:30，赎回的提交时刻）；"已转入子账户"在 `claim` 步（16:30）之后提交，动态码按 16:30 算，`moved-in` 步（17:05）核验和执行。三条占位路由（`src/app/api/follow/claims/route.ts`、`src/app/api/commands/route.ts`、`src/app/api/follow/redemptions/route.ts`）照跟投页占位页的做法放在提供者板块的可写路径里，一律返回 501，由 `follow`、`console` 按契约实现。撤回：恢复场景里的预置、锁定用例改回整条场景一次跑完，删掉 W-35 到 W-37 与占位路由。
- **F4 写入前预检**：槽位模式（非 `integration`）的 PR 预览，健康探针的 `sharedDatabaseVars` 报了任何名称、或者没报这一项，`e2e/support/preflight.ts#healthProblems` 都中止（附录 B.4：槽位模式不带共享库凭据）；`integration` 照旧放行。`preflight.test.ts` 原有槽位样例补上探针必报的 `sharedDatabaseVars: []`，期望值不变。撤回：去掉这两条检查。

## 第六轮审查返修（2026-12-29，可撤回）

- **F1 付款凭证核对以计划 4.8 为准**（协调者定，推翻上一节的 F1）：收款地址或链不对、转账早于付款单生成，付款单变"金额不符"（`mismatch`），不生成补付单；只有少付按差额生成补付单；这几种的交易编号不算核销。
  - 小决定：用一列 `payouts.mismatch_reason`（`short`、`wrong-address`、`wrong-chain`、`wrong-token`、`before-sheet`、`unreadable`）区分"少付"和"核对没通过"，没有另加状态值。这样计划 2.9 的三种显示（已付、金额不符、多付）不变，`console` 照旧按 `status` 显示，原因作为附加信息。迁移里的检查：`mismatch` 必须带原因、其余为 null；原因不是 `short` 时 `tx_hash` 为 null，所以唯一索引 `payouts_tx_applied_once` 不用改。凭证里的交易编号留在那条付款凭证指令的 `payload`。补付单 `kind = 'topup'`，三个来源编号同原付款单。
  - 改在引导迁移里：照发起人 2026-12-29 定的"只有一份引导迁移"（`rls.test.ts` 有一条用例核对），这份迁移还没在任何库上应用过；类型文件与可信生成脚本在内存库上的输出逐字节一致。
  - 判定函数：`judgePayout` 改回只返回 `paid`、`mismatch`、`overpaid`（第五轮加的 `rejected` 去掉），新增 `judgePayoutDetail` 给出 `reason`、`applies`、`topup`。检查顺序跟原来一样：地址、链、币种、时间读不读得出、是否早于付款单、金额格式、金额。
  - 锁定用例 `follow:payout-verify`：标题改回计划原文"地址不对、链不对或早于付款单：金额不符"；三张都断言 `mismatch` 和各自的原因；原有的"没记上各自的交易编号"保留；"`mismatch` 只有 `@short`"改正为这四张；追加 `@short` 的原因是 `short`、记上了 f002，补付单只有一张且属于 `@short`。场景 `follow-payout-verify` 只是输入，不用改；`console-payouts` 预置的少付付款单补上 `mismatch_reason: "short"`（新检查要求），期望不变。
  - 撤回：去掉 `mismatch_reason` 列和两条检查，`judgePayout` 改回第五轮的样子，锁定用例改回第五轮的断言。上一节"要发起人补一张变更单"那一条不用再做了。
- **F2 卖出指令只能确认一次**（plan 2.6 第 4 项、2.7 第 1 步）：`createProposal` 写 `confirmed` 时，指令还要 `exec_status = 'pending'`，也不能已被别的建议引用（`sell_proposals.command_id`）；并发的后一个由新加的唯一索引 `sell_proposals_command_once`（`scope`、`command_id`，`command_id` 非空时）挡下，同样报 `not-confirmed`。小决定：不新加拒绝码，沿用 `not-confirmed`（审查复现命令也按这个码断言），只改拒绝说明为"没有经动态码核验、还没用过的卖出指令"。~~指令有效期（`payload.expiresAt`）不在这里查：`createProposal` 没有当前时刻参数，有效期照旧由 `verifiedCommands` 和下单前检查第 4 项管。~~（第七轮审查 F1 作废：`createProposal` 加了 `now` 参数，有效期和授权内容都在这里查，见文末"第七轮审查返修"。）撤回：去掉两条查询和索引。
- **F3 脱敏失败时不上传**：脱敏那一步加 `id: redact`；出错时逐个删报告目录（不再忽略删除错误），删完不管成不成都 `sys.exit(1)`，整个作业失败；绑定记录和上传两步的条件改为 `always() && steps.redact.outcome == 'success'`。小决定：脱敏失败时连绑定记录也不写（没有可证明的报告，写了也对不上）。（第 11 轮审查 F1 撤回这一半：绑定记录那一步回到模板的 `always()`，上传仍只在脱敏成功时运行。）模板的 `workflow-shape-cases.mjs` 只读模拟过，失败的仍是原来"e2e.yml 的新步骤"那三条，没有新的失败。撤回：去掉 `id`、`sys.exit(1)`，两步条件改回 `always()`。

## 第七轮审查返修（2026-12-29，可撤回）

- **F1 `createProposal` 的已确认建议**（W-21，plan 2.5、2.6、2.7、4.6）：条件逐条写在接线表"契约补充·W-21"①～⑦。小决定：
  - 加第三个参数 `now`（默认当前时间），和 `verifiedCommands`、`openProposal` 一致；没有改用数据库时间，因为场景用假时钟，审查给的复现也是不带数据库时钟的模拟库。撤回：去掉参数和有效期检查。
  - 新加两个拒绝码：`expired`（建议的有效期不晚于 now，不论来源）和 `blocked`（模式不是 `live` 或实际生效的暂停是全停）。指令本身的问题（过期、档位股数价格不符、种类不对）仍报 `not-confirmed`（审查复现按这个码断言）。撤回：两个码并回 `not-confirmed`。
  - 只认 `manual-sell`，不再认 `sell`：`sell` 指令的 `payload.proposalId` 指向它确认的那一条建议，console:bound 写明"确认只对那一条建议有效"，拿它新建另一条就是一次确认用两回。地基没有别的调用方（只有样板和单测）。撤回：种类条件改回 `in ('sell', 'manual-sell')`。
  - 确认时价格：输入加可选的 `confirmedPrice`，已确认的建议必填、和指令 `payload.confirmedPrice` 相等，写进已有的列 `sell_proposals.confirmed_price`（迁移本来就有这一列，不改迁移）。理由：plan 2.6"参考价低于确认时价格的 98%，这次确认作废"、2.7 第 8 项"价格下限 = 确认时价格 × 0.98"——没有它 `trading` 做不了卖出的价格检查。`SellProposal` 的读出形状没有加这一项（`trading` 直接读这一列），以免改动 W-11 的读出契约。撤回：去掉这一项和对应检查。
  - 价格下限是否等于确认时价格 × 0.98 不在这里算：计划没定舍入方式（2.7 只定了限价向上舍入到分），只要求和指令里发起人确认过的值一致、且为正。
  - 同一档已确认、还没用掉的卖出要占持仓（条件 ⑥）：不然两条主动卖出各自不超过持仓、合起来超过，`trading` 会卖第二次时才失败。只算没过期的（过期的确认不会再执行）。撤回：去掉那句求和。
  - 模式与暂停（条件 ⑦）照 plan 2.6 第 1、2 项"确认过的卖出"一列：要 `live`，只有全停拦；暂停读法与下单入口相同（`effectivePause`：还没处理的暂停指令也算全停，没有状态行按全停）。下单前 `trading` 仍要再查一次，这里只是不写出一条执行不了的确认。撤回：去掉这两句查询。
  - 整股（2.7 第 2 项）不在这里查：属于下单前检查第 9 项"股数符合交易规则"，由 `trading` 在发单前查；这里加了会和 `console:manual-sell` 的页面提示（只定了"超过持仓"）对不上。
- **F2 `judgePayoutDetail` 缺字段**（plan 2.9 Q8）：收款地址、链编号、USDC 合约、金额、时间任何一项缺或读不出，记 `unreadable`。小决定：计划没有"核实不了"这一种显示，沿用第六轮定的 `mismatch` + `unreadable`（"金额不符"、不核销、不生成补付单、交易编号不记在付款单上），不新加付款单状态，不改迁移。原来"两边都不给链编号和合约算相同"、"只一边给算 `wrong-chain`/`wrong-token`"都改为 `unreadable`；`PayoutSide` 的 `chainId`、`usdc` 由可选改为必填。撤回：恢复可选与原来的比较。
  - 举一反三：同一文件的 `checkReceipt`，候选那条日志缺合约地址、`topics` 或 `data`（或读不出）原来判 `mismatch`（这一笔跳过、查询照常成功），改为 `unverifiable`（整次不可用），和"回执本身读不清"一致；不然可能藏掉一笔同额候选。撤回：去掉那条 `readable` 检查。
- **F3 `console:totp-late` 的明确拒绝**：核验状态认 `failed` 或 `expired` 两种（plan 4.6 只写"无效"，没定是哪一个）。页面一侧：计划第 14 节名称表没有"核验没通过"或"动态码无效"这样的名称，锁定用例只能断言过期那条不再显示"已提交，等待核验"、也不显示"已核验"，有效那条显示"已核验"。
  - **需要地基变更（由发起人定）**：要页面给出明确的拒绝文字，需要在计划第 14 节加一个名称（建议 `sell.rejected` | 卖出确认页 | text | 动态码无效，请重新输入），再按附录 B.4 生成冻结副本，锁定用例追加一句 `await expect(ui(main, "sell.rejected")).toBeVisible()`。`docs/plan.md` 本线不能改，先搁置。
- **F4 地基 spec 的交付开关**：`skipUnlessDelivered("foundation")` 放在 `foundation.spec.ts` 顶层；首页健康的例外名单写死在 `e2e/support/delivered-gate.ts`（只有 `foundation: ["foundation:home-health"]`），地基开关关着时其余地基用例在 `beforeEach` 里跳过、首页健康照跑；业务板块照旧在文件这一层整份跳过。不另开一份首页健康的 spec：锁定 spec 只能是 `e2e/acceptance/<板块ID>.spec.ts`，`e2e/features/foundation/` 只在地基自己的 PR 里跑。附录 B.4 写的是"每份非地基的 spec 顶部只调用一次"，更严清单 S3 写的是"每份锁定 spec"；照更严的做，`required-tests.mjs` 对地基不查这一条，不冲突。撤回：删掉那一行调用，`delivered.ts` 改回只有 `test.skip`。


## 第 8 轮审查返修（2026-12-29，可撤回）

- **F1 工作流单测读哪一份**：`src/lib/testing/stage0-workflows.test.ts` 先看 `stage0/github/workflows/e2e.yml` 在不在，在就读它，不在就读 `.github/workflows/e2e.yml`。没有改成"只读 `.github/`"：E2 之前那里是模板原样，没有地基加的步骤，测试会变红。撤回：改回写死的暂存路径（E2 之后会让 `pnpm verify` 变红）。
- **F2 共享测试库预览的后台连接**：`workerConnectionUrl` 在 `VERCEL_ENV=preview` 且没进槽位（`stage-0` 启用槽位之前、`PREVIEW_SCHEMA_MODE` 不设或 `shared`，以及原来就有的 `integration`、`manual-test`）时，必须有 `WORKER_DATABASE_URL`，缺了就报错，不回落到网页连接。依据：计划 3.1 连接表（`stage-0` 启用槽位之前走共享测试库）与第 6 节角色表（共享测试库的 `test_web` 配 `test_worker`）；预检本来就不接受 `test_web` 当后台。本机照旧回落（本机复验库靠 `LOCAL_DATABASE_ROLE` 切到 `test_worker`），槽位模式的 PR 预览照旧用槽位连接。`/api/health` 的 `workerProject` 这时报 `null`，预检按"后台连接项目不符"中止，不会先写一半。撤回：去掉 `src/lib/db/admin.ts` 条件里的 `|| !slotsActive(env)`，同时把交接报告第 3.1 节改回（不建议：会让写入型验收整轮中止）。
- **F3 漏读提醒认哪一封**：新增场景约定"漏读提醒"（`docs/wiring.md`）：`disclosures.inbox` 的 `disclosure-missed` 提醒在 `params.messageId` 记 IR 邮件的 `Message-ID` 原样。选 `Message-ID` 而不是标题：它不是原文内容，且唯一；事件键的字符集（小写、数字、`:._-`）放不下 `<`、`@`，所以放在 `params`。场景 `disclosures-ir-first` 原来就分 `early`、`main` 两步，没改。撤回：删这条约定和用例里按 `messageId` 的两句（只剩"只有一条"，会放过提醒错一封的实现）。
  - 举一反三：`follow-move-in-reminder` 原来没有 24 小时之前的一步，追加 `early`（时钟 −3h：到账 22 小时、登记 23 小时，两种读法都不满 24 小时），整份跑时它排在最前、不影响原来两步。
- **F4 确认卖出的成交价**：用例按"挂在这张卖单上的成交"核对，只认交易所回的 `exec-sell` 一笔、32 股、2.98，且不低于下限 2.94。没有顺带断言卖后现金：计划没写卖出所得怎样记进账本（`trading:buy` 只定了买入一侧"成交明细加手续费"），写死 997.42 等于替 `trading` 定规则。

## 第 9 轮审查返修（2026-12-29，可撤回）

- **F1 分段板块怎样认"这一段"**：开关为 `false` 时，`trading`、`follow`、`console` 三份 spec 只要运行器命令行显式给了非空的 `--grep`（或 `-g`）就照跑被选中的用例；选哪几条交给 Playwright 的 `--grep` 过滤，门禁不按段核对编号。没做成"只认恰好一整段"：计划第 7 节只写"用 `--grep <这一段的编号>`"，没规定正则的写法，按段硬卡会让合法的写法（只跑本段其中几条重跑失败的）也被跳过。段表 `SEGMENTS` 照计划 4.5、4.6 与 console 节抄写，单测核对它与登记一一对应；`segmentGrep(<板块>, <段号>)` 给出本段的正则，供分段 PR 直接用。读 `--grep` 用 Playwright 公开的 `testInfo.config.argv`（运行器进程的 `process.argv`，worker 里也有），判定写成不带夹具的回调式 `test.skip`，排在 spec 的 `beforeAll` 之前。其余业务板块不分段，没有这个例外；地基的首页健康例外不变。撤回：`delivered.ts` 删掉 `segmentsOf` 那一段，`delivered-gate.ts` 删掉 `SEGMENTS`、`segmentGrep`、`hasExplicitGrep` 和 `shouldSkip` 的 `argv` 参数。
  - 顺带：板块名查表改用 `Object.hasOwn`（`alwaysRunOf`、`segmentsOf`）。板块 ID 的格式 `^[a-z][a-z0-9-]*$` 放得进 `constructor`，原来 `ALWAYS_RUN[moduleId]` 会把原型上的函数当成名单。
  - 本机没在浏览器里真跑（不起开发服务器、全量 e2e 只由 CI 跑）；用 `playwright test --list --grep <本段正则>` 核对过八段各自列出的条数等于计划条数 × 两个视口。
- **F2 E3 命令**：报告第 4 节那一行照适配器声明补 `--allow-secret DEBUG_TOKEN`，并写明运行前要备好的值和状态。没有改 `.ai/bin/real-chain.mjs` 的默认允许列表（模板受保护，而且"适配器自己说了不算、由运行者点名"是它的设计）；模板手册 `docs/workflow-manual.md` E3 动作 3 那条通用命令没改，它是各项目通用写法，附录 B.2 的运行器一行已写明"别的用 `--allow-secret <名>`"。撤回：报告那一行改回原样（不建议，按原样运行会被拒）。

## 第 10 轮审查返修（2026-12-29，可撤回）

- **F1 同一条用例里几条要核验通过的指令怎样取码**：加 `e2e/support/totp.ts#totpSequence`，只发"现在"或"下一个"周期的码，周期严格递增，两个都用过时等到下一个周期开始。没选"往前取上一个周期"：取码到提交之间跨过边界时，上一个周期会落到容许范围外。没选"每次都等到新周期"：最多多等 30 秒，用例总时限 60 秒。周期严格递增，所以按"不接受不晚于上次的周期"实现的核验也能通过。`console:payout-mark` 里历史交易编号那一次由页面直接拒绝、不落指令，照旧用 `code()`，免得三次取码时要等一个周期。守卫用例只数不带偏移的 `code()`：`code(-120)` 是故意过期的码，不占现在的周期。撤回：两条锁定用例改回 `code()`、删掉 `totpSequence` 和守卫用例（不建议，照 plan 4.6 实现的核验会拒掉第二条）。
- **F2 什么算"请求了不存在的文件"的证据**：只认适配器的 `http-404`（`EDGAR_MISSING_FILE_REASON`）。没把 410 一起算进来，因为计划没提，SEC 对缺文件答 404。真实联调时 SEC 要是答了别的状态，E3 会明确报错，不会悄悄通过；到时候要放宽，改 `samples.ts` 与 `scripts/real-chain-adapter.mjs` 里同名的常量就行。这个编号的旧记录改成在请求之前删：请求抛错时任务直接失败，旧记录也不会留下来当证据。撤回：`edgarFailure` 去掉原因判断，删除挪回"请求竟然成功"那一支；适配器去掉两处原因核对。

## 第 11 轮审查返修（2026-12-29，可撤回）

- **F1 槽位与代际在哪里取**：暂存 `e2e.yml` 的 `deploy` 作业改回与模板逐字相同（可信形状用例要它只多那一步、输出只有四项），取值挪到新加的只读作业 `slot`（`contents`、`statuses`、`actions` 只读，没有密钥，三步都带开关和非 integration 两个条件），`browser` 改为 `needs: [deploy, slot]`、权限不变。没把取值放进 `browser`：那个作业跑 PR 的代码，不给它读状态和运行的令牌。小决定：提交上没有任何 `preview-schema` 状态时当作这次没等槽位，输出留空、作业成功（`slot` 作业看不到 deploy 的 `slot` 输出）；槽位模式的 PR 预览拿不到预期值时由 `e2e/support/preflight.ts` 中止，安全性不变。撤回：删掉 `slot` 作业，`browser` 的 `needs` 和两个 env 改回取 `deploy` 的输出（那样就要你改可信断言）。
- **F1 绑定记录那一步的条件**：回到模板的 `always()`（可信用例 RT-38 要它测试失败时也写记录），撤回第 6 轮"脱敏失败时连绑定记录也不写"那一半。上传那一步仍只在脱敏成功时运行，记录只有哈希、不上传，报告不会被传出去。撤回：条件改回 `always() && steps.redact.outcome == 'success'`（那样装进 `.github/` 后 RT-38 会红）。
- **F1 怎样证明装进去之后可信用例照样全过**：`src/lib/testing/stage0-workflows.test.ts` 在读文件处把 `.github/workflows/{e2e,ci}.yml` 换成暂存的那一份，实跑 `workflow-shape-cases.mjs`、`required-tests-cases.mjs` 的 RT-38、`failure-comment-cases.mjs`。这几组是 `.github/scripts/test/` 里直接读这两份工作流的全部用例。`stage0/` 移走后直接跑 `.github/` 里的。
- **F2 等待期的那一步放在几分钟**：`wait` 放在 `~clock+9m`，离第一次查不到（+5m）和离写意向（+0）都不满 10 分钟。计划"等 10 分钟再查一次"从哪一刻算起没写死，两种算法下这一步都还在等待期，所以不替计划选。settle（+16m）离两者都满 10 分钟。第 1 号作废后的状态名计划没定，用例只要求它到了终态、不是成交、没有成交行。撤回：删掉 `wait` 一步和对应断言。
- **F2 举一反三：restart 一步的报价**：四个变体 restart 一步的报价原来都是过期的，"重启不再发单"可能只是被过期报价挡住。现在每个 restart 一步都补了一份新鲜报价（离那一步 30 秒），扫描、决策本来就放行。撤回：删掉各 restart 一步的 `market` Mock。
- **F3 联调分支的触发凭据**：不新增变量名，也不改代码，交接改为 `manual-test` 用分支级变量把 `DEBUG_TOKEN` 覆盖成另一个值，CI 拿不到。适配器不能用 `REAL_CHAIN_TOKEN`：运行器 `.ai/bin/real-chain.mjs` 的 `NEVER_SECRET` 禁止 `REAL_CHAIN_` 开头的名字，`x-real-chain-token` 也是适配器的禁用请求头。这个值要你生成和保管，所以同时列进报告"需要你决定"。撤回：删掉第 4 步里那一句，`manual-test` 继承全部预览的值。
- **F4 怎样清理**：用现有的 `DELETE /api/debug/run?scope=…`（S-03），对 `e2e-<运行编号>` 和 `e2e-<运行编号>-f` 各清一次，用 `GET` 读回、用 `/api/debug/real-chain?op=lookup` 复核。`manual-test` 用 Privy 登录，`/debug` 是只读的，没有"清理本次数据"按钮可点，所以写成本机 `curl`，凭据用 `read -rs` 从终端读入。

## 第 12 轮审查返修（2026-12-30，可撤回）

- **F1 什么时间算读得出**：带时区的完整 ISO 时刻（zod `datetime({ offset: true })`），而且年月日真实存在，返回毫秒；`src/lib/contracts/common.ts#isoInstant` 共用。付款核对、公链候选的区块时间、认领窗口、行情报价时间、指令有效期都用它。不在读的时候替调用方纠正日期（例如把 2 月 29 日改成 28 日）：读不出就按 plan 2.9 Q8 判"核实不了"，不核销。撤回：`parse.ts` 的 `validTime` 和"早于付款单"比较改回 `new Date()`，其余几处同样改回（不建议，会重新放行不存在的日子）。
- **F2 "最近一次对账"怎样排**：按最后一次状态变化的时间，即 `greatest(created_at, coalesce(finished_at, created_at))`，相同时先算没成功的那条。没用 `started_at`，因为没完成的那次也可能还没开始（每轮开始时到点的任务先登记成 pending）。除 `ok` 以外的状态（`pending`、`crashed`、`deferred`、`skipped`、`failed`）都判不一致：这样只会让 `set-mode.sh live` 拒绝，等下一次对账成功后再切就行。成功之后漏跑的对账时刻按"没成功"算，汇总行（漏跑超过 7 天）也算。撤回：查询改回 `finished_at is not null order by finished_at desc`，删掉漏跑那一段。
- **F2 举一反三：心跳为绿**：最近那次成功之后有 `failed` 或 `crashed` 的心跳任务就不算绿；`pending` 不算失败，免得 `deploy.sh` 轮询时碰上正在跑的那一轮而来回跳。撤回：`heartbeatSince` 改回只数 since 之后成功的记录。
- **F3 10 分钟从哪一刻算起**：从第一次查不到算起。plan 2.7 第 6 项写的是"停在预留且交易所查不到的，等 10 分钟再查一次"，先查不到、再等；第 11 轮按"两种算法都还在等待期"放 `wait`，没替计划选，审查指出这样会漏掉"从写预留起算"的实现，这一轮按计划原文定下来。原来那一步改名 `wait-early`，没有删：两种算法下它都在等待期里，留着不减少覆盖。撤回：删掉新加的 `wait`（+12 分钟）一步，`wait-early` 改回 `wait`，同时撤掉 spec 与场景单测里的对应改动（不建议，会重新放过从写预留起算、提前换号的实现）。

## E1b 契约缺口审计返修与收尾（2026-12-30，可撤回）

三条线（l1 共享契约与适配器、l2 夹具场景与锁定用例、l3 调试入口服务端契约与行情前提）各自报告里的小决定照旧有效，原文见 `docs/stage0-fixes/e1b-l1.md`、`e1b-l2.md`、`e1b-l3.md`"小决定"一节；l3 请收尾代记的几条和收尾自己的决定记在这里。

- **l3 代记：调试读回的 `date` 列**写成 `YYYY-MM-DD`，在 SQL 里转，不经驱动按进程时区换算（G-g4-02）。撤回：`src/lib/debug/run.ts` 的 `readColumns` 改回 `select *`。
- **l3 代记：场景点名了还没交付的任务**时，调试入口先回 400 `jobs-not-delivered:<任务名>`，不灌种子；`runCycle` 自己照旧拒绝（G-g1-05、G-g1-07）。撤回：删掉 `runScenario` 里那段核对。
- **l3 代记：表读写样板往返不合格**时整笔回滚，再记失败结果（G-g7-04）。撤回：`src/features/foundation/samples.ts` 不抛 `RoundtripFailed`，改回提交后记结果。
- **l3 代记：W-05 兼容表只打印 SQL、不连库**（G-g4-01），由维护者装进一次性库；SQL 遇到已有同名表或在 prod schema 时自己拒绝。撤回：删 `scripts/w05-compat.mjs`，改由测试库初始化脚本装表（要先解决一次性库与共享测试库 schema 同名的问题）。
- **新出口登在哪里：一律挂在所属的 W 行**，接线表只在"消费者""消费者用例"两格末尾追加，验收登记的 `contracts` 同一提交引用（统一 l1"只写契约补充"和 l3"W-05 行追加"两种做法；l1 小决定第 1 条由此改为"已登记"）。不另开 W-38 起的新行：新出口读写的是原行的同一张表、提供者和证明用例都不变，新开行还得另找证明用例。撤回：给这些出口各开一行 W 编号，把追加的消费者用例从原行挪过去，登记的 `contracts` 同步改，两边要在同一个提交里。
- **"使用方用例列全"按什么算**：W-22（判暂停）按"跑 `trading.buy`、`trading.sell`、`trading.redeem-sell`、`trading.trial` 的用例"全列（plan 2.6 第 2 项每次下单前判暂停，`placeOrder` 也再判一次），23 条；W-04（通知）按 plan 4.7 立即发信的几类（成交、卖出建议、自动暂停、试单结果）列会写这些通知的 trading 用例，追加 13 条；W-26 只追加 E1c 报的三条；W-33 追加 E1c 报的三条（`pool-allocation` 原来就有）和锁定断言核对持有人账本的 `timeout-filled`、`sell-confirmed`，以及 `follow:settlement`（`shareProfit`）；W-20 追加 l3 要的 `trading:follow-chain`，和会走到 plan 2.6 第 5 项（扫描）的 `pool-allocation`、`lock-wait`、`permissions`（权限是第 11 项，排在扫描之后）；`trial-gate` 没加（试单门禁属第 4 项，在读扫描回执之前就被拦下）。撤回：从接线表的消费者用例和登记的 `contracts` 两边同时删掉对应编号。
- **确认报价挂在 W-02**（参考价），不挂 W-05（发起人对 G-g3-03 的答复不用 `price_readings`），也不挂 W-19（虽然数据放在 `job_runs`，但它是 runner 读到的参考价）。撤回：把 `console`、`console:manual-sell` 从 W-02 挪到 W-19，登记同步改。
- **console-sell 的合成确认报价**采集时刻写 `~clock`（这个场景的时钟是 `now`，等于灌种那一刻），沿用 l1 的 120 秒新鲜度（plan 2.6 第 8 项"报价不超过 2 分钟"）。风险：CI 上从灌种到页面打开超过 120 秒，"提交"按钮会是灰的、用例失败。撤回或缓解：这时在 `console:manual-sell` 打开页面之前追加一次只灌种的步骤，不放宽 120 秒。
- **`answerProposal` 的"同意卖出"不重复 `createProposal` 的⑥⑦**（同档已确认股数不超过持仓、模式与暂停）：这两项由 `trading.sell` 卖出前照计划再核对；这里只核对指令与建议绑定、确认价、价格下限和股数。撤回：在 `answerProposal` 的 confirm 分支里照 `createProposal` 加上这两项。
- **`markProposalUsed`、`answerProposal` 认"担保"的口径**：建议记着指令编号时只认那条；没记的（场景预置的旧行）认指令的 `target` 或 `payload.proposalId` 指向这条建议。撤回：要求 `sell_proposals.command_id` 必填，并给 `trading-sell-confirmed`、`trading-paused`、`trading-expiry` 的预置建议补 `command_id`。
- **`jobIssues` 的"久未结束"门槛 30 分钟**（可传 `stuckMinutes`）：短于一轮的正在跑的任务不报。撤回：调用方传别的值，或去掉 `stuck` 这一类。
- **W-36 撤销批准被拒的原因写 `follower-has-claims`**，409 与跟投登记被拒一致（l2 定了状态码，收尾补原因和判定口径：`followerFunding.revocable`）。撤回：只改契约补充那一条和 `console` 的实现，锁定用例只核对 409。
- **G-g2-02 记"已补"而不是"不是缺口"**：没分给任何一条线；地基缺的只是开跑前提的说明（任务名一节），`closeLockOnFirstMet` 早已交付，`rules.decide` 的实现归 `rules`。撤回：把结论改成"不是缺口"，删任务名一节的 `follow:lock` 一条和对应用例。
- **分成不加新的变动种类**（l1 小决定第 2 条）这一轮仍不加迁移；以后要加 `profit_share` 种类时另写一条只追加的迁移。
- **提交说明的笔误**：`42baed5` 的说明写"54 处 contracts"，实际是 57 处（1+13+2+2+1+1+1+3+1+23+3+6）；之后又给 `trading:permissions` 补了 W-20，共 58 处。已有提交不改写，以这里和报告为准。

## E1b 第二轮返修与收尾（2026-12-30，可撤回）

三条线（`stage0-e1b2/l1`、`l2`、`l3`）不能写这份文件，它们报告里的小决定由收尾抄在这里（原文见 `docs/stage0-fixes/e1b2-l1.md`"小决定"、`e1b2-l2.md`"小决定"、`e1b2-l3.md`"几处取舍"），后面是收尾自己的。

**l1 代记**
- **结算记录放在 `holder_ledger_moves`**：一条 `kind = 'settle'`、`ref = redemption-settlement:<赎回编号>`、金额与股数为 0 的流水，`reason` 写 `settlement.v1 …` 明细；已有读 `settle` 的三处（`closeReservation`、`reservationsFor`、`shareProfit`）都不会把它当成预留结算或分成。撤回：另写只追加的迁移建 `redemption_settlements` 表或给 `redemptions` 加列，`redemptionSettlement` 改读那里。
- **卖出扣股记 `settle`（`sale:<executionId>`），所得入账记 `credit`（`sale-proceeds:<executionId>`）**：检查约束只认 7 种变动，不另加种类。撤回：迁移加 `sale`、`proceeds` 两种。
- **付款核销过账 = min(付款单金额, 实际转账) + 提现费快照**：多付多出的部分不进账本（不是从应付里出的，由发起人线下追回、人工结清）；少付只记实际核销的部分，差额由补付单核销时另记。撤回：改 `payOutForPayout` 的金额算法和 `follow:payout-verify` 追加的 620 / 619.99 / 620 三个数。
- **网页门禁放行没登记的 `e2e-` 范围和 `live`**（只有 `e2e-manual-test`），与 `admitAccountTx` 一致；已登记的不是 `active` 一律拒绝。撤回：`assertRunWritable` 对没登记的 `e2e-` 也抛 `RunClosedError`（manual-test 要先登记运行）。
- **指定归属"没最终确认"可重试**：指令留到下一轮，不判失败。撤回：`judgeAssignedTransfer` 去掉 `retryable`，按失败记。

**l2 代记**
- G2-g4-01：直接改正三个场景里错误的条件键，没有另加正确的键。撤回：还原 `c15f385` 里这三个 JSON 的键名，按审计的办法追加。
- G2-g4-06：直接改正 `rules-current`，没有另开对照场景。撤回：还原 `c15f385` 里 `rules-current.json` 的改动，另建场景放第三季度读数。
- G2-g3-05：`clickAndAwaitCommand` 默认核对 202。撤回或改：只改 `e2e/support/web-submit.ts` 的默认参数。
- G2-g6-06：l2 当时只核对 `price_readings`；收尾补了 `price_bars` 的最少列和断言（见下）。

**l3 代记**
- **G2-g1-07 健康探针只报布尔值 `mockLogin`**（同登录页的 `mockLoginAvailable`，生产固定 `false`，不报密钥长度与变量名）。撤回：删这个字段，并删收尾在 `preflight.ts` 里加的那条判断。
- **G2-g6-01、G2-g6-02 引导迁移按文件名 `<14 位时间戳>_foundation_schema.sql` 认**，与 `release-preview.mjs`、`migrate-schema.mjs` 的第 0 批一致，不另立清单。撤回：改回 `createTestDb`。
- **G2-g7-07 删兼容表前两层核对**：不是生产 schema、不是生产角色；表注释带 `btdr:w05-compat` 标记（关键一层，正式表没有标记，在哪个库都不会被删）。撤回：`scripts/w05-compat.mjs --drop` 去掉标记核对。
- **G2-g5-03 重启用 `vi.resetModules` 模拟**，不加依赖、不起子进程；对照用的模块变量放在普通模块 `restart-memory.ts`。撤回：删 `src/lib/testing/restart.ts`，改用子进程。
- **G2-g5-03 的证明边界**（要发起人知道）：部署上的调试入口跑在 Vercel 函数里，换不了进程，同一个热实例的模块变量可能沿用；`notify:fallback` 在部署上只能证明"每个请求重建适配器、时钟、规则和引用"，"换进程后计数不丢"由 notify 自己的单元测试经 `runStepsWithRestart(…, ["s1","s2","restart"])` 证明，只放内存的对照实现在那里失败。收尾按 l3 的建议定为单元测试这一层够用，不改锁定用例。撤回：另让 runner 进程跑 `restart` 步（要改调试入口与 runner 的分工，另立条目）。

**收尾自己的**
- **新开 W-38 一行（`GET /api/health`）**：验收登记给 134 条用例都补了这条路由（`global-setup.ts` 每轮先调一次），契约矩阵要求地基路由由某一行 W 的入口提供，所以开新行，116 条业务用例引用它，地基 18 条不引用。和 E1b 收尾"不另开 W-38 起的新行"不冲突：那条说的是挂在已有出口下的新函数。撤回：删 W-38 行、删各用例的 W-38 与 `/api/health` 路由（备份在 `local/e1b2-wrap/rt.bak` 的写法），`scenarios-e1b2-wrap.test.ts` 的对应两条一起删。
- **场景值 `"~ref:<前缀>@<名字>"`** 显式写前缀才拼接，原有 `"R4:@proposal-1"` 之类照旧是字面值（场景里已有这种写法，自动识别会改变它们的含义）。撤回：删 `scenario.ts` 的 `PREFIXED_REF` 分支，`follow-payout-verify` 的结算记录改由别的办法写关联单号。
- **付款核对的提现费快照统一用 l1 的结算记录，不加列、不写迁移**（l2 报告写的"`payouts` 加提现费快照列"不做）：一处真相，`follow.payouts` 已要先读 `redemptionSettlement`。退款单、补付单的提现费仍待发起人定（报告"需要你决定"）。撤回：另写只追加的迁移给 `payouts` 加 `withdraw_fee`，`payOutForPayout` 的 `withdrawFee` 改从付款单取。
- **`follow:payout-verify` 追加的账本断言把金额钉死**：精确 620.00、少付 619.99、多付 620.00，已付出 1859.99，应付余 2581.01（= 4441 − 1859.99），不核销与冻结的都没有 `pay_out`，重跑不重复。依据是 plan 2.8 与上面 l1 的"min + 提现费"。撤回：只留"有/没有 `pay_out`"的断言，去掉金额。
- **登记齐全的普查用例和 29 条例外**：`scenarios-e1b2-wrap.test.ts` 按"预置或读写的上游表 → W 行"核对 134 条用例；`EXEMPT` 里每条写理由（plan 2.6 第 5 项只对买入、`trading` 读自己的 `follow_allocations`、子场景继承的预置等），理由过期也失败。撤回：删这个 `describe`；例外有争议时把那条从 `EXEMPT` 移进登记。
- **W-03 给 14 条 `rules` 和 18 条下单类 `trading` 用例补登**（E1c 两份参考实现都直接读了 `system_state`）：后台读状态归 W-03（`loadState`、`acknowledged`），网页读状态才是 `readSystemState`。撤回：删这 32 条的 W-03 与接线表里对应的消费者用例。
- **确认报价改由 `trading` 每一轮都跑的任务写**（参考实现是 `trading.recover` 每轮都跑），`trading.reconcile` 照写；120 秒有效期不变，和 5 分钟一轮的冲突列进报告"需要你决定"。撤回：契约补充两处改回"由 `trading.reconcile` 每轮写"。
- **G2-g6-04 不在调试入口加跨请求的同步点**：预览上两份披露的请求可能落在不同函数实例，进程内的同步点不可靠；确定的竞争由 `facts` 的两连接单测手动控制两个事务证明（契约补充写了 `pg_advisory_xact_lock` 的口径和对照要求），锁定用例的 `Promise.all` 照旧核对结果。撤回：在 `src/lib/debug/run.ts` 加一个按运行编号、存在库里的同步点（步骤可写 `barrier`），`facts` 在预留前调用。
- **G2-g6-06 `price_bars` 的最少列由地基写进契约**（`scope`、`produced_by`、`trading_day`、`source`、`adj_close`，按 `(scope, source, trading_day)` 唯一），这样锁定断言写得出，不猜列名；其余列由 `prices` 自定。撤回：`prices` 迁移定了别的列名时，只改 `price-reading.ts` 开头的注释、契约补充一条和 `prices:split` 的 `price_bars` 断言。
- **地基单测不依赖板块交付状态**（G-e1c-11）：`run.test.ts` 用合成任务名 `synthetic.undelivered-*`（并核对它不在任务登记里）；`contracts.test.ts` "行情表还没建"另开只装地基迁移的库；`evidence.test.ts` 按交付文件的实际值判断；`delivered-gate.test.ts` 在测试里替换读文件的结果，`true` 的情况另加一条。撤回：各自改回原写法（板块交付后会失败）。
- **G2-g3-03、G2-g7-06 的两连接并发证明放在 `src/lib/db/run-gate-concurrency.test.ts`**，只在有 `TEST_POSTGRES_URL` 的地方（CI）跑；本机跳过（PGlite 只有一条连接）。撤回：删这个文件，并删契约补充里那一条。
- **`rules-expiry-ready` 追加 `phase2_delivered`、`lc_effective` 两条已确认事实**（E1c `rules` spec-suspect 第 1 条）：不追加它们，R1 的期限早过了，证明不了"只因到期而不买"。撤回：删这两条事实和 `rules:expiry` 追加的"没有红线"断言。
- **统一限速的发送时刻改为 fetch 调用返回之后才记、才放下一个**（收尾 verify 里 EDGAR 第 2、3 个请求只隔 436 毫秒）：原来在调 fetch 之前记，负载下两者之间卡一下，下一个就离真正发出不到间隔；`MIN_INTERVAL_MS` 不变（EDGAR 500 毫秒，plan 第 494 行每秒最多 2 次）。撤回：`request()` 里把 `releaseSlot` 挪回调 fetch 之前，同时删掉 `http.test.ts` 的"卡了一下"用例（它会变红）。
- **依赖计时器的单测改走假时钟**（只换 `setTimeout`、`clearTimeout`、`Date`）：`http.test.ts` 的 F7 两条，期望从 490 收紧到 `MIN_INTERVAL_MS.edgar`；`llm.test.ts` 的 Codex 到时用例改成先用真实时间等外层包装把 trap 装好，再推假时钟到时、宽限。等子进程退出的固定 600 毫秒改为最多轮询 10 秒：要求的仍然是"整组退出"，另外加了一条"SIGKILL 之前整组还在"，证明返回没有等 close。撤回：两处改回真实时钟写法。

## E1b 第三轮返修（2026-12-30，可撤回）

条目见 `docs/contract-gaps.md`"第三轮（被审 09ba67e，只复核第二轮改动）"；[需要你决定] 的 G3-a-01、G3-b-02、G3-b-04 发起人答复照推荐，推翻已有答案：否。

- **G3-a-01 `trading-follow-chain` 的 `settle`、`rerun` 两步加 `trading.reconcile`**，排在 `follow.redemptions` 之前，不另加 Mock（`settle` 步原有的资金余额 1448.18 就是交割后的余额）。撤回：两步的任务表里删掉 `trading.reconcile`，删契约补充"W-33 赎回卖出的交割交接"一条。`trading` 交付时若对账还要别的 Mock，按 spec_suspect 报，不在地基里猜。
- **G3-a-04 新开 `payOutForPayoutOnChain`，不改 `payOutForPayout`**：链编号从 `payouts.chain_id` 读，同交易编号的另一张单读不到时保守拒绝。撤回：删这个导出和契约补充那一条，`follow.payouts` 回到 `payOutForPayout`（异链同编号会被拒，不会重复过账）。
- **G3-a-08 `notificationTime` 自带日历回算，不直接调 `isoInstant`**：`isoInstant` 要求有秒，会拒绝 `enqueueAt` 原来接受的省略秒写法。撤回：删 `realCalendarTime` 一段。
- **G3-a-02、G3-a-03、G3-a-07 提供者自己的用例也双向登记**（W-31、W-29 加 `follow`，W-05 加 `prices`），照 W-35 到 W-37 的先例；W-31 加 `follow` 后 18 条读自己名单的 `follow` 用例写进普查例外表。撤回：从三行的两格里删掉追加的板块与用例、登记的 `contracts` 删对应编号、删那 18 条例外。
- **G3-a-06 不往 `trading:follow-chain` 的 `routes` 补三条 POST**：用例里是字面地址，契约矩阵直接识别，`extra` 只给经辅助函数发的请求。撤回：照 G3-a-06 的原建议加三条 `extra`（矩阵会多数 3 次访问，结论不变）。
- **G3-b-02 第二轮 `skipped` 的原因要写出当天日期**（`2027-01-05`），而不是规定固定的原因码。撤回：锁定用例回到两轮都 `ranOk`，契约补充删那一条。
- **G3-b-04 用 `fillIfEnabled`（`count()` 为 0 或没启用就不填）**，没加等待：前一步已等到按钮出现，同一行的输入框随它一起渲染。撤回：锁定用例回到直接 `fillSecret` 填错码。
- **G3-c-01 地基策略比较只限地基表，另查所有表都开着行级权限**；对照用合成表名，不用 `price_readings`（`prices` 交付后照样能装）。撤回：恢复精确相等（`prices` 交付迁移时会红）。
- **G3-c-02 不在部署上另起进程**，改为交付门禁：`notify` 交付时 `src/features/notify/` 下要有经 `runStepsWithRestart` 跑 `notify-fallback` `restart` 步的单测。撤回：删 `scenarios-e1b3.test.ts` 里的门禁一组；要真换进程，另立条目改调试入口与 runner 的分工。
- **G3-c-03 一次性库登记写在当前 schema 的注释里**（`btdr:w05-disposable db=<库名> schema=<schema>`），装表不要求登记，只有删表核对。撤回：删 `--register` 和删表 SQL 里的登记核对（回到只看生产 schema、角色与表标记）。
- **G3-c-04 只给 `price_bars` 放宽读回到 2000 行**，其余表仍 500，不加排序。撤回：`READ_BACK_LIMIT` 改回空对象。

## 地基返修（答复落地，2026-12-30，可撤回）

发起人 2026-12-30 对 `docs/stage0-report.md`"E1b 第二轮返修 / 需要你决定"第 1、2 条的答复：**照推荐，都不推翻计划**（推翻已有答案：否）。计划、`docs/changes.md` 都不改；契约补充见 `docs/wiring.md`"地基返修（答复落地，2026-12-30）"。

- **答复 1：确认报价的有效期保留 120 秒，不改 runner 的轮次**（plan 2.6 第 8 项）。`CONFIRM_QUOTE_MAX_AGE_SECONDS`、`latestConfirmQuote` 都不动；契约补充写明 `trading` 每轮经现有出口（`job_runs.details.confirmQuote`）写一条带采集时刻的报价，网页按点确认那一刻的服务端时间判新鲜，超过 120 秒不收，页面提示"报价超过 2 分钟，请稍后再试"这一类意思。
  - 小决定：这句提示文案归 `console`，地基不往 `e2e/support/labels.md` 加项、不改锁定用例；要锁成名称表的一项，在报告里写成建议的 CR（见报告"答复落地"一节）。撤回：删契约补充"确认报价的有效期"一条，回到报告的"需要你决定"；要改成 360 秒，另开 CR 改 plan 2.6 第 8 项后只改那一个常量。
- **答复 2：退款付款单由发起人承担提现费；补付单不再收第二次**（plan 2.8、2.9 没写，属补充口径）。新开导出 `payOutForPayoutSheet` 与口径表 `PAYOUT_FEE_BEARER`，`payOutForPayout`、`payOutForPayoutOnChain` 签名、行为都不变；`holder-ledger-fee.test.ts` 证明三种单的过账结果。
  - 小决定一：付款单种类、金额、赎回编号从 `payouts` 这一行读，不信调用方传入；赎回单的提现费取 `redemptionSettlement` 快照，读不出或结算记录不属于这位持有人就 `payout-mismatch`。撤回：改回由调用方传 `withdrawFee`（即直接用 `payOutForPayoutOnChain`）。
  - 小决定二：发起人承担的提现费从发起人的**可用**转进**已付出**（`holder = owner`、`kind = pay_out`、`ref = payout-fee:<付款单编号>:<交易编号>`），不加流水种类、不加迁移：plan 2.8 CR-002 的"已付出（付款和退款，含提现费）"要含这笔钱，子账户合计才对得上。发起人可用不够时整笔拒绝 `insufficient`、跟投人一侧也不写，`follow` 记失败、下一轮再核。撤回：删发起人一侧那一段（提现费不进账本，对账时由发起人手工说明差额）。
  - 小决定三：**补付这次提现实际收的提现费也记在发起人名下**。答复只定了"跟投人不再收第二次"，但交易所对补付那次提现照收手续费，已付出要含它，跟投人一侧又不能扣，只能是发起人；少付本来也是发起人付款时造成的。撤回：`PAYOUT_FEE_BEARER.topup` 不变（跟投人一侧仍为 0），对 `topup` 跳过发起人一侧的过账。
  - 小决定四：实际提现费 `actualWithdrawFee` 由调用方传（登记凭证时那条链的 W-15 `NetworkConfig.withdrawFee`），为 0 时不写发起人流水；赎回单不用它（以结算快照为准，网络费在结算后变了也不追补跟投人）。撤回：改为另读交易所的提现记录里的实际手续费（要新的适配器出口，属地基变更）。

## E1b 收尾补修（2026-12-30，可撤回）

E1b 收尾核对（另一家族、只读）认定第三轮 17 条里 G3-a-04、G3-b-02、G3-c-02 三条没补好；逐条补修的结论在 `docs/contract-gaps.md`"第三轮"一节这三条之后的"收尾核对后补"。

- **G3-a-04 核对付款单归属，`follower_id` 为空也拒绝**：`payOutForPayoutOnChain`（连带 `payOutForPayoutSheet`）要求 `payouts.follower_id` 等于 `holder`（不分大小写），同一组（单、交易）已记给另一位持有人时拒绝 `payout-mismatch`；`payOutForPayout` 不读付款单，只补"同一组换持有人"的拒绝。锁定场景里的付款单都带 `follower_id`；地基单测的付款单 fixture 补上 `follower_id`（改正 fixture，期望不变）。撤回：删 `sheetOf` 的归属判断和两处"另一位持有人"判断（会重新允许换持有人重复过账）。
- **G3-b-02 规定固定的原因码，并用 `details.decisionId` 与库时钟核对**：取代第三轮"只写出当天日期"的小决定。第二轮 `skipped` 的 `reason` 恰好是 `decision-exists:<YYYY-MM-DD>`，`details.decisionId` 指向当天那一条决策，那条决策的 `created_at` 在第一轮与第二轮的 `job_runs.created_at` 之间（三者都是数据库 `now()`；runner 在单独事务里先登记应跑任务，任务写的行一定更晚）。核对写成 `e2e/support/rules-once.ts#onceADayAgainProblems`，单测各种不该通过的跳过。`rules` 还没交付，不影响已交付的板块。撤回：锁定用例回到 `includes("2027-01-05")`，删 `rules-once.ts` 与契约补充的收尾一句。
- **G3-c-02 部署上用 `node:worker_threads` 新线程跑 `restart` 起的那一段**，取代第三轮"不在部署上另起进程、改交付门禁"的小决定。工作线程有自己的 V8 隔离区与模块实例，等价于换进程（同一个函数实例里，不要求 runner 参与，不改调试入口与 runner 的分工）；没用子进程：Vercel 函数包里没有可以单独起的源码入口，Turbopack 认 `new Worker(new URL(...))` 并把工作线程入口连同依赖单独打包（本地 `corepack pnpm build` 产物里有 `[worker thread]-src_lib_debug_restart-worker_ts_*` 入口块，`server-only` 的抛错版没有进任何服务端块）。返回体加 `instance`、`isolation` 两项（只加字段，原有字段不变）；分段时先核对整个请求再写数据。单元测试里 `isolated` 换成 `freshModuleIsolation`（`vi.resetModules`），消息协议另用一个真的工作线程核对；第三轮的字符串门禁换成 `e2e/support/notify-restart.test.ts`（`notify` 交付后在 `verify` 里真的跑五步）。新增地基场景 `foundation-restart`，追加在 `foundation:run-scenario` 里核对部署上的真实路径（不新开用例编号）。撤回：路由与 `/debug` 动作改回直接调 `runScenario`，删 `restart-isolation.ts`、`restart-worker.ts`、`foundation-restart.json` 与两份锁定用例里追加的 `isolation` 断言。
  - 风险（要发起人知道）：工作线程在 Vercel 上能否正常起，本地只能证明到"构建产物里有这个入口、入口块能在 Node 的工作线程里加载并回错误分类"；部署上的实跑由 CI 的 `foundation:run-scenario` 在两个视口证明。若 CI 红在这一处，属于这一条的问题，不是 `notify` 的。

## E1c 实跑与审查预跑的返修（2026-12-30，可撤回）

起因：E1c 第 6 步在一次性测试库上实跑 rules 参考实现，7 条多子运行的锁定用例撞 60 秒时限（分诊在主副本 `local/ref/rules/foundation-asks.md`）；合并前全量审查预跑（3.2b r13，被审 `249ec61`）给了 3 条必修。结论与提交号见报告"E1c 实跑与审查预跑的返修"一节。

- **种子按表批量写**（`src/lib/debug/seed.ts`）：一张表一条多行 VALUES；各行给的列不同时取并集，某行没给的列写 `DEFAULT`（与逐行写入时省略那一列相同，取默认值而不是 null）；绑定参数超过 30000 个就分成几条，行的先后不变。核对与报错的先后与逐行相同：前面合格的行先写（数据库的拒绝先报），遇到第一处不合格（自带 `scope`、没有的列）才报；不合格的表名留到轮到它时回 400 `bad-table`。列信息只在一次请求里缓存（不跨请求、不跨进程：测试会在同一进程里换库）。撤回：把 `seed.ts`、`run.ts` 里 `insertSeed` 的两处换回逐行 `insertRow`（`insertRow` 签名没变）。
- **读回共用一次列清单，并可按表读**（`src/lib/debug/run.ts#readBack`、`GET /api/debug/run?scope=…&table=…`、`e2e/support/run.ts#Run.rows`）：表清单与列信息一条查询拿回；给了 `table` 只读那一张，返回形状不变（`tables` 里只有它；不是带 `scope` 的基表或是 `e2e_runs` 时为空对象，与整读后取不到一样）。`rows()`、`job()`、`jobIn()` 改走按表读；`read()` 与 `cleanupAll` 的清理后核对仍整读。撤回：`Run.rows()` 改回 `(await this.read()).tables[table] ?? []`，路由不传 `table`。
- **清理一个事务删完**（`cleanupRun`）：先单独提交 `cleaning`（拿行锁、等写事务，与原来相同），再在一个事务里删每一张表（含已记完成的表，即原来最后那遍"再扫一遍"）、把还没记的表追加进 `cleanup_progress`、标 `cleaned`。`failAfter=n` 删还没清的前 n 张（一个事务，进度一起记）后报中断，`n` 不是整数时向上取整（与原来逐张计数的结果相同）。代价：这个事务中途失败会整笔回滚（状态留在 `cleaning`、进度不变），下次调用从头删一遍，结果相同。撤回：恢复 `249ec61` 的逐表事务写法。
- **不加 `test.setTimeout`**：同一段子运行（`src/lib/debug/roundtrips.test.ts`）实测 871 → 196 次往返。按分诊里桌面端 7 个子运行约 60 秒反推每次往返约 9 到 10 毫秒，最重的 `rules:upgrade-each-missing`（10 个子运行）改后约 2200 次往返，约 20 到 25 秒，离 60 秒有一倍以上余量，所以锁定用例一条没动。撤回或加码：F1 的 CI 上哪条仍超时，就在那条锁定用例里只追加 `test.setTimeout(180_000)`，写进报告。
- **重复核销回第一次记下的金额**（`payOutForPayoutSheet`，r13 F1）：跟投人一侧回 duplicate 时两边都不写，`posted`、`ownerFee` 取已记的流水（发起人一侧没写过按 0），不按这次的入参重算；跟投人一侧这次才写、发起人一侧却已有这组提现费流水时，按账本不一致整笔拒绝 `payout-mismatch`。撤回：删掉 `if (!result.applied)` 那一段与随后的 `owner.applied` 判断（会重新露出 F1）。
- **双连接并发测试与权限测试放在同一步**（`.github/workflows/ci.yml`，r13 F2）：同一个服务容器、同样 `--no-file-parallelism`，不另开步骤。`run-gate-concurrency.test.ts` 的 r13-F2 静态用例要求：凡"没有 `TEST_POSTGRES_URL` 就跳过"的测试文件，都要在设了它的步骤里点名执行。撤回：把文件名从那一步的命令里去掉（静态用例会变红，要一起删）。
- **slot 作业按部署分支判断免领槽位**（`.github/workflows/e2e.yml`，r13 F3）：deploy 作业要与模板逐字相同、不能多导出 `slot`，所以 slot 作业三步都加"`github.event.deployment.ref` 不是 `stage-0`（或 `refs/heads/stage-0`）"。依据：deploy 只认头分支就是部署分支的 PR，`stage-0` 只有"目标 main"一类（`change-classes.mjs` 的 bootstrap 行），`requiresSlot` 为假。判断错了（例如有人开 `stage-0` → `integration`）时，开跑前核对见到槽位模式却没有预期值会中止，不会假绿。审查给的复现要求 deploy 导出 `slot`，与"deploy 逐字相同"冲突，按用意改、没有照字面。撤回：三步的 `if` 去掉后两个条件。

## 审查欠账一轮（2026-12-30，可撤回）

起因：发起人 2026-12-30 定新审查规则（只有 P1、钱权限密钥、误导后面板块或让已交付板块退步、更严清单不满足的才挡住合并，其余 P2、P3 记成欠账，F2 之前关闭）。规则文字还在没合并的 `origin/e2/review-debt-rule`，`main` 上没有，这一轮按会话里的规则做。

- **R2-F19 举一反三按六位小数规范化、非规范写法明确拒绝**（`src/lib/adapters/chain/parse.ts#usdcAmount`）：`checkReceipt` 判 `unverifiable`，`receiptConfirms` 判 `false`，`judgePayoutDetail` 的应付金额超过六位小数判 `unreadable`。撤回办法：`checkReceipt`、`receiptConfirms` 改回直接比 `expected.value`，`PAYOUT_AMOUNT` 改回 `^\d+(\.\d+)?$`。
- **R1-F20 要求 read committed，不另建计数表**（`src/lib/auth/session.ts#admitAccountTx`）：取锁后核对隔离级别，不是 read committed 就抛 `AdmissionIsolationError`，计数和新增合成一条带条件的插入。另建计数表要新迁移、新的行级策略和清理同步，范围大，撤回也难，所以没选。撤回办法：删掉隔离级别核对，改回先数再插。
- **两连接用例单独成文件**（`src/lib/auth/admit-concurrency.test.ts`），在 `ci.yml` 服务容器那一步点名跑；没有放进 `run-gate-concurrency.test.ts`（那个文件讲的是写入与清理）。撤回办法：把两条用例挪进那个文件，从 `ci.yml` 删掉点名。
- **6 条转欠账的登记写法照发起人给的**（`docs/review-risks.md` RK-037 到 RK-042），偏离规则 6 的取值。撤回办法见 `docs/stage0-report.md`"AI 代你决定"。

## 合并前最终审查 r14 的返修（2026-12-30，可撤回）

- **F1 slot 作业自己定要不要槽位，不改 deploy 作业**（`.github/workflows/e2e.yml` 的 `need` 一步）：deploy 作业要与模板逐字相同、不能多导出 `slot`，所以照 deploy 认 PR 的同一套筛选在 slot 作业里重算（分支名不联网，提交号时读一次这个提交的 PR），后三步只在 `required == 'true'` 时跑。撤回办法：删掉 `need` 一步和 `required` 输出，三步的条件改回按 `github.event.deployment.ref` 判 stage-0。
- **F1 browser 只在"定下要槽位之后失败"时不跑**：slot 作业在定之前失败（读 PR 失败）时 browser 照跑，预期值为空，槽位模式的预览由开跑前核对中止（`e2e/support/preflight.ts`），不会假绿。撤回办法：删掉 browser 的 `if`，恢复"slot 作业失败就不跑"。
- **F2 份额按"分子 / 分母"断言**（`follow:approved-view` 追加的正则，小数位、全角斜杠、千分位不限）：计划 2.9 份额存分子分母，夹具给 500 与 1800；百分数写法（参考实现的 `27.77%`）不再通过。撤回办法：正则另加百分数写法 `27\.7[78]\s*%`，或删掉这一条追加的断言。
- **F5 第一批的最小用例放在一个文件**（`src/lib/testing/first-batch-shared.test.ts`），共用一个测试库；板块自己的那一段（disclosures 写表、console 核验指令）用一句 SQL 代替。撤回办法：拆成按板块的三份，`ci.yml` 那一步跟着改点名。

## 合并前最终审查 r15 的返修（2026-12-31，可撤回）

- **F1 need 一步读不到 PR 时不失败、不写 required**（`.github/workflows/e2e.yml`）：读 PR 最多三次（间隔 5 秒，`NEED_RETRY_MS` 只给单测改成 0），还读不到、或读到的认不出恰好一条时，打一条 `::warning::`、退出 0、不写 `required`；后三步不运行、预期值为空，browser 照跑。真要槽位的预览由开跑前核对见到槽位模式却没有预期值而中止（`e2e/support/preflight.ts`），不会假绿。没有改 deploy 作业（要与模板逐字相同），也没有改上传的证据文件。撤回办法：把 `if (required === undefined)` 分支改回抛错，`r14-F1/r15-F1` 用例改回期望退出码 1。
- **F3 份额断言认几种写法**（`follow:approved-view`）：分子 / 分母（可约成 5/18），百分数至少一位小数（四舍五入或截断：27.8%、27.78%、27.7%、27.77%……），小数至少三位（0.278、0.2778……）；只写到整数的 28%、两位小数的 0.28 不算，因为分不清相邻的份额。撤回办法：正则里去掉百分数、小数两支，回到 r14 的分子分母写法。
- **F4 核验、执行用测试里的替身任务**（`src/lib/testing/command-thread.ts`）：console、follow 都还没交付，地基不写它们的实现；替身只用地基的共享契约，按 plan 4.6 的核验步骤和 4.8 的批准写法，经 `runCycle` 跑，只给测试导入。单连接的一份放在不设跳过的 `command-thread.test.ts`，本机 verify 在 PGlite 上跑，CI 服务容器那一步也点名跑；runner 锁与两连接的一份仍在 `first-batch-shared.test.ts`。撤回办法：删掉这两个新文件，`first-batch-shared.test.ts` 的 console 用例回到 `8af8998` 的写法。
- **r15 的 suggest 逐条登记**（`docs/review-risks.md`）：已有行（RK-038 到 RK-042）在"来源"一栏补上 r15 的编号，没另起新行；其余 10 条新登记为 RK-043 到 RK-052。之前已经修过的写"已修待核对"并附提交号。撤回办法：删掉新行和补上的来源文字。

## 合并前最终审查 r16 的返修（2026-12-31，可撤回）

- **F3 空内容不算保存**（`disclosures:dedupe`）：附件正文要 `[redacted:<正整数>]`；附件 `sha256` 和披露 `source_hash` 都排除空串的 SHA-256。原有的正则就地收紧，没有删断言。撤回办法：把三条正则改回 `^\[redacted:\d+\]$`、`^[0-9a-f]{64}$`。
- **F4 份额按数值比较**（`follow:approved-view`）：先等页面出现份额样子的数，再从页面文字解析出百分数（至少一位小数）、`0.` 开头的小数、分数，和 500 ÷ 1800 的差不超过 0.0008 就算对。三种写法用同一个容差。这一条取代 r15 的"F3 份额断言认几种写法"。撤回办法：`git revert 75aad74`。
- **F2 slot 作业读取统一可重试**（`.github/workflows/e2e.yml`）：`need`、`slot` 两步里逐字相同的 `read`，调用失败、读回的不是 JSON 都退出 3，由同一个 90×20 秒的循环重读，超时才失败；只有槽位失败状态（2）、来源不对、数据不合法（1）才不重试。这一条取代 r15 的"F1 need 一步读不到 PR 时不失败、不写 required"中读不到的那一半（认不出恰好一条时仍不失败、不写 `required`）。回执复现要的退出 0 没照做，理由见报告"G"节。撤回办法：`git revert 5b2ff64`。
- **r16 的 suggest**（`docs/review-risks.md`）：15 条都已有行，只在"来源"一栏补上 r16 的编号，没有新开行，状态没改。撤回办法：删掉补上的"；3.2b 审查 r16 的 …"。

## 地基修订：F1 首批卡点（2026-12-31，可撤回）

起因：`docs/decisions/disclosures.md`"需要地基变更"（审查 F1：W-20 只信回执里的 `all_judged`，证明不了指定编号、指定原文版本已经取数、判断红线）；`origin/module/console` 的 `docs/decisions/console.md` C7、C12（`console:payout-mark` 只填动态码就等 202，迫使板块预填结清原因）。分支 `fix/foundation-4`（从 `origin/integration` 切出），PR 目标 `integration`。两件事各一行：

- **一、取数与红线判断的完成凭据**：新增 `src/lib/contracts/completion.ts`（W-07 取数、W-08 判断各一张凭据，按范围、披露编号、原文哈希匹配），W-20 `latestScanCovering` 下单前逐份核对，缺凭据、未完成、对应旧原文、写入者不对、判断早于取数时都不可用；PGlite 回归 `src/lib/contracts/completion.test.ts`（只扫两轮仍拒、只覆盖部分披露仍拒、哈希不符仍拒、全部齐了才可用）。
- **二、`console:payout-mark` 勘误与名称表**：`e2e/support/labels.md` 补 `payouts.settleReason`（付款单页、textbox、"结清原因"，计划第 14 节没有这一行，按计划 2.9"写明原因"取名），重新生成 `labels.ts`；锁定用例改为先填动态码、断言结清原因空白（值为空、提交按钮不可用），再填合成原因提交，保留 202、付款单绑定和动态码核验断言，另核对指令 `payload` 保存了所填原因。

### 契约说明（W-07、W-08、W-20；`docs/wiring.md` 待 `main` 同步补写）

`docs/wiring.md` 属于只能先改 `main` 的文档，这次不改；W-07、W-08、W-20 三行的接线不变，下面这段等 `main` 同步时补进"契约补充"。

- **凭据**（`src/lib/contracts/completion.ts`）：`CompletionStage = "extract" | "judge"`；写入者固定 `COMPLETION_WRITERS`：`extract` 只由 `facts.extract` 写，`judge` 只由 `rules.decide` 写（e2e- 范围另认场景预置的 `fixture`）。一张凭据是 `{ scope, stage, accession, sourceHash, done, at, producedBy, reason, factsHash }`；`sourceHash` 就是 `disclosures.source_hash`（disclosures 决策 3 的整份原文哈希）；`factsHash` 只在判断凭据上，是判断所依据的事实版本（`factsVersion(db, scope, accession)`：本范围这份披露全部 `facts` 行的内容按键、期间排序后的 SHA-256，返修第 2 轮 F1）。
- **写**：`recordCompletion(db, { scope, stage, accession, sourceHash, done, at, producedBy, reason? })`，在写入者自己的事务里和这一阶段的产物（`facts` 行、`decisions` 行）一起提交。披露不在本范围、没读全、传入哈希不是现在的 `source_hash` 时不写，返回 `{ recorded: false, reason: "no-disclosure" | "disclosure-unread" | "hash-mismatch" }`；阶段与写入者对不上、哈希写法不对、`done = false` 却没写原因时抛错。每份每阶段只留一张，重写覆盖。
  - `facts.extract`：对一份读全的披露（W-06 `readComplete` 给出 `sourceHash`）取完数——每个键都写成 `confirmed`、`pending` 或 `void`（重读用完记"待核实"也算完成）——写 `extract`、`done = true`；还在重读、被限额挡住、没读成的写 `done = false` 和简短原因。
  - `rules.decide`：判断红线（plan 2.4）时把看过的每份披露写 `judge`、`done = true`；只在这份披露的 `extract` 已完成、哈希相同时写。读事实时在同一事务里取 `factsVersion`，写判断凭据时作为 `factsHash` 传入（`done = true` 时必填）；写入时事实版本已经变了就不写，返回 `{ recorded: false, reason: "facts-mismatch" }`。
  - 结论没变的重跑不必再写：重写会把时刻往后挪，判断凭据早于取数凭据就按没判断（只会少买，不会多买）。
- **读回**：`readCompletions(db, scope, accessions?)`，不论完成与否，按编号、阶段排序。
- **核对**：`checkCompletion(db, scope, accessions, asOf)` 逐份给 `{ accession, sourceHash, extract, judge, ok }`，状态取 `done`、`missing`、`incomplete`、`stale-hash`、`untrusted`、`after-check`（凭据时刻晚于核对时点 `asOf`；等于算在之前）、`before-extract`（只有 judge）、`stale-facts`（只有 judge：判断凭据的 `factsHash` 没写或不是这份披露现在的事实版本）、`no-source`（披露不在、没读全或没有原文哈希）；`ok` 只在两个阶段都是 `done` 时为真。`asOf` 必填，不是有效时刻时抛错（返修第 1 轮 F2）。
- **回执**（W-20 写入方 `disclosures`）：写 `scan_receipts.all_judged` 时用 `allJudged(db, scope, 本轮清单里的编号, 扫描时刻)`；缺凭据、未完成、对应旧原文或晚于扫描时刻时回执保持 `all_judged = false`（空清单为 true）。
- **下单前**（W-20 读取方 `trading`）：只用 `latestScanCovering`。原有判断之后：回执点名的最新一份（`latest_accession`）必须在本范围的 `disclosures` 里，否则报 `disclosure-missing`（返修第 1 轮 F1，live 与 e2e- 一样）；回执覆盖的每一份披露（扫描之前发布的、发布时间不明而正是回执最新那一份的）都要以下单检查的 `now` 为核对时点 `checkCompletion` 为 `ok`，否则不可用，原因 `disclosure-not-extracted`（取数凭据不齐）、`disclosure-not-judged`（取数齐、判断凭据不齐）。先后：`new-disclosure` > `disclosure-undated` > `disclosure-missing` > `disclosure-unread` > `disclosure-not-extracted` > `disclosure-not-judged`。
- **场景预置**：预置了事实、不跑 `facts.extract` 的场景同时预置取数凭据（`job_runs` 一行，见下面"存放"）；`trading-follow-chain` 起点已补，`rules.decide` 在 `decide` 步写判断凭据后，`buy` 步的 W-20 才可用。`trading:full-chain` 由 `facts.extract`、`rules.decide` 自己写。只放回执、不跑扫描的场景（`scan-fresh` 与 25 个 `trading-*`）起点同时预置回执点名的那一份披露（读全、带原文哈希）和取数、判断两张凭据，时刻都在最早决策日的前一天（返修第 1 轮 F1）。

### 这次的小决定（可撤回）

- **借 `job_runs` 存凭据，不新建表**：这次可写范围不含 `db/migrations`。每份每阶段一行：`cycle_id = "completion:<编号>"`、`job = "completion:<阶段>"`、`expected = false`，完成记 `ok`、未完成记 `deferred`（不进 `jobIssues`、漏跑、shadow 天数的失败计数，也不落在任何真实任务名上）；`details` 只有 `{ completion: 1, stage, accession, sourceHash }`，不放原文和入参。调用方只经 `completion.ts` 的函数读写，以后改成专用表只改这一个文件和预置这一行的夹具。撤回办法：新建专用表的迁移（另行批准）后改 `completion.ts` 的三条查询。
- **`latestScan` 不变，只收紧 `latestScanCovering`**：`latestScan` 仍只看回执这一行；`trading` 下单前按 `docs/wiring.md`"契约补充"本来就用 `latestScanCovering`。收紧 `latestScan` 会让 `src/features/disclosures/disclosures.test.ts` 里记录现状的那条用例变红（业务板块文件，本任务不能改）；`disclosures` 返修 F1 时改掉那条用例后，可以再把核对挪进 `latestScan`。撤回办法：删掉 `latestScanCovering` 里调用 `checkCompletion` 的那一段。
- ~~**回执点名、表里没有的编号不核对**~~（返修第 1 轮 F1 已撤回，见下面"返修第 1 轮"）：现在回执点名的一份不在表里就报 `disclosure-missing`，只放回执的场景补了披露行和凭据。
- **写入者按任务名核对**：凭据行的 `produced_by` 不是这一阶段的任务（e2e- 范围另认 `fixture`）就不算；`details` 与行的键对不上的按哈希不符。撤回办法：删掉 `trustedWriter` 的判断。
- **判断要晚于取数**：取数在判断之后又改过结论（例如 48 小时升级后重读），旧判断不算，等下一次 `rules.decide`（plan 2.6 第 5 项"有一份新披露还没判断，当天跳过，20:30 重新决策"）。撤回办法：删掉 `before-extract` 那一段。
- **已有用例跟着补凭据**：`src/lib/contracts/e1b-l1.test.ts` 的 G-g1-02 原来在没有凭据时断言 `latestScanCovering` 可用；现在先断言没凭据时报 `disclosure-not-extracted`，写齐两张凭据后原断言照旧（"之后出现新披露"那几步没动）。撤回办法：随本节一起 `git revert`。
- **对后面板块的影响**：`disclosures` 返修 F1 时用 `allJudged(db, scope, 清单, ctx.now)` 写回执，并改掉 `disclosures.test.ts` 第 150–160 行记录现状的断言；`facts`、`rules` 交付时按上面"写"一节调用 `recordCompletion`，否则 `trading:full-chain`、`trading:follow-chain` 的买入会被 W-20 拒绝（这是预期的"缺凭据即拒绝"）。`trading:stale-evidence` 三个变体的原因不变（新披露优先、过期、不完整都先于凭据核对）。

### `console:payout-mark` 勘误证据（地基修订入口，意图未变）

1. 用例与级别：`console:payout-mark`（`e2e/acceptance/console.spec.ts`），L1（加断言与步骤）。`origin/main` 导出副本的 `required-tests.mjs diff f8896a3 c835a5a --trusted-ref origin/main`（8c246c3）退出码 10，末行 `SPEC-DIFF level=L1 weakening=0 expect=161->164`；逐项：`console.spec.ts` L1 structure-changed、matcher-changed，`labels.md` L1 labels-structure，`labels.ts` L1 follows-labels.md，`trading-follow-chain.json` L2 fixture-data（只加一行取数凭据，买入结果不变：没有它 W-20 会以 `disclosure-not-extracted` 拒绝）。审查者用材料里固定的 diffBase 与头提交号重跑。
2. 原意：计划 2.9"多付……再在控制台点'人工结清'（要动态码），写明原因"，计划 4.6 `console:payout-mark`"多付的付款单有'人工结清'，要动态码"。
3. 原测试如何误判：去掉 `SettleForm` 的默认原因（console 审查 C7、C12）后，原用例只填动态码就等 W-36 的 202，按钮因原因为空不可用，等待超时；保留默认原因才能过，等于替发起人声称"多付部分已由跟投人线下退回"。
4. 修后正确实现通过：console 未交付（`delivered/console.json` 为 `false`），本机不跑浏览器（全量 e2e 只由 CI 跑）；console 返修去掉默认值后，在同一待交付提交上用 Mock 跑桌面、手机两个视口，运行编号记进 `docs/decisions/console.md`。
5. 刻意错误的行为仍失败：预填原因的实现在 `toHaveValue("")` 失败；原因空白也能提交的实现在第二个 `toBeDisabled()` 失败；不保存原因的实现在 `payload` 包含合成原因那一句失败。原有 202、付款单绑定、核验后 `verified` 的断言都没动。
6. 意图有没有变：未变（计划 2.9、4.6）。名称"结清原因"在计划第 14 节没有，按计划 2.9 的用语登记；计划这一节待 `main` 并回（`pnpm acceptance` 只打提示）。审查者的模型家族与回执编号由严格审查填写。

### 返修第 1 轮（PR #63 严格审查 r1，2026-12-31，可撤回）

审查回执 `local/review/foundation-fix-4/r1/`（不入库）。三条必修都先在当时的代码（b2fa29c）上按 repro 写 PGlite 回归、确认失败，再改；F4 是建议，补在上面"勘误证据"的补记里。

- **F1 回执点名的披露不在表里仍放行**：复现——live 范围写一条新鲜、完整、`all_judged = true`、`latest_accession` 指向不存在披露的回执，`latestScanCovering` 返回了回执（期望 `disclosure-missing`）。修法：`scan-receipt.ts` 在核对前先看 `latest_accession` 是否在本范围的 `disclosures` 里，不在就报 `disclosure-missing`（live 与 e2e- 同一口径，不给占位场景留例外）。连带：只放回执的 26 个场景（`scan-fresh` 与 `trading-*`，`tables-roundtrip` 只是表数据、不算）起点补了点名那一份的披露行（读全、原文哈希 `1…1`/`2…2`）和取数、判断两张凭据（`produced_by = fixture`，e2e- 范围才认），时刻放在最早决策日的前一天，不晚于任何一步的时钟、也不晚于决策；这些场景只跑 `trading.*`，不读这几行之外的东西。回归：`completion.test.ts`"回执点名的披露不在表里"（live 与 e2e- 各一遍；另有一份齐全的旧披露也不行；补上点名那一份后先报没取数、凭据齐了才可用），以及"只放回执的场景补齐披露行与凭据后"逐场景、逐变体、逐个分步回执在各自时点核对 W-20 都可用，只有 `trading-stale-evidence` 三个变体报本来的 `new-disclosure`、`scan-stale`、`scan-incomplete`；撤回场景改动时这一条报 `disclosure-missing` 变红（已实跑）。接线核对 `e2e/support/scenarios-e1b2-wrap.test.ts`（G2-g2-06：预置了上游表就要引用对应的 W 行）因此把 17 条没登记 W-06 的 trading 用例写进例外表，理由是这些披露行只给 W-20 核对回执用、不经 W-06 `readComplete` 读；登记表与接线表不动。
- **F2 判断凭据晚于下单检查时点仍被接受**：复现——已读全披露、14:55 回执、14:30 取数、15:01 判断，15:00 调 `latestScanCovering` 返回了回执（期望 `disclosure-not-judged`）。修法：`checkCompletion`、`allJudged` 加必填的核对时点 `asOf`，凭据时刻晚于它记 `after-check`（等于算在之前）；`latestScanCovering` 传下单检查的 `now`。回归：`completion.test.ts`"取数或判断凭据晚于检查时点"（判断晚报没判断、取数也晚报没取数、时点到了可用、改写成恰好等于检查时点可用）。
- **F3 共享测试固定了 disclosures 自己写的 `all_judged`**：复现——在"只扫两轮"用例里把第二条回执改成按本契约应写出的 `all_judged = false`，用例在 `[[true,false],[true,true]]` 那一句失败（已实跑，复现改动未提交）。修法：用例不再断言两条回执各自的 `all_judged`，只断言两轮都扫全、按本契约算出的 `allJudged(…, 扫描时刻)` 为 false，再把最新一条回执改成自称 `all_judged = true` 复现"回执自称判断过"，后面的拒绝与放行断言不变。`disclosures` 改成调用 `allJudged` 后这条用例照样成立。
- **F4 付款勘误证据**：见下面补记。

#### `console:payout-mark` 勘误证据补记（F4）

- **旧用例在新期望下的失败方式**（按代码推断，未实跑）：旧用例只填动态码就调 `clickAndAwaitCommand`（`e2e/support/web-submit.ts`），里面的 `target.click()` 会等按钮可用；去掉默认原因的实现里原因为空、按钮一直不可用，点不下去，W-36 也就没有请求，用例停在这一步直到单条用例 60 秒超时（`playwright.config.ts` 的 `timeout`），报错是 `locator.click` 等待元素可用超时。保留默认原因的实现能过，所以旧用例分不出"替发起人写了原因"的错误实现。
- **Mock 下桌面（`desktop`，1440×900）与手机（`mobile`，390×844）两套的运行结果：待 CI。** 本机有 Playwright 浏览器，但跑不出有意义的结果：付款单页（`src/app/payouts/**`）属于 console 板块，这个分支上没有，只在 `origin/module/console`；锁定用例要连测试环境的预览与数据库（`e2e/support/global-setup.ts` 预检），开发会话不在本机起这套；全量 e2e 只由 CI 跑（`AGENTS.md` 第 4 节）。console 返修去掉默认原因后，在它的待交付提交上由 CI 用 Mock 跑两个视口，运行编号记进 `docs/decisions/console.md`。
- **故意引入错误行为后的实跑结果：待 CI。** 同上，本机没有可跑的付款单页。按代码推断的失败位置见上面第 5 条（预填原因→`toHaveValue("")`；空原因可提交→第二个 `toBeDisabled()`；不保存原因→`payload` 包含合成原因那一句）。

### 返修第 2 轮（PR #63 严格审查 r2，2026-12-31，可撤回）

审查回执 `local/review/foundation-fix-4/r2/`（不入库）。两条必修、一条建议；这是最后一轮。

- **F1 判断凭据没绑定事实版本**：复现——同一原文哈希、同一时刻 T 依次写取数和判断凭据，再以同一个 T 改写事实、重写取数凭据，旧判断凭据仍在，`checkCompletion` 返回 `ok: true`（只比原文哈希和时刻，"判断不早于取数"在时刻相等时成立）。修法（`completion.ts`）：新增 `factsVersion`（这份披露全部 `facts` 行的内容——键、期间、值、单位、日期、状态、摘录、方法、原因——按键、期间在 JS 里排序后的 SHA-256；不含 id、写入者、写入时刻，同样的事实重写一遍版本不变）；判断凭据 `done = true` 时必须带 `factsHash`，写入时和现在的版本不同就不写（`facts-mismatch`）；核对时判断凭据的 `factsHash` 没写或不是现在的版本记 `stale-facts`，W-20 报 `disclosure-not-judged`。取数凭据不带 `factsHash`（带了抛错）。连带：只放回执的 26 个场景的判断凭据补 `factsHash`（这些场景没有事实行，值是空事实的版本 `4f53cda1…b945`，即 `sha256("[]")`），场景结果不变（"只放回执的场景"那条逐场景回归照旧通过）；`trading-follow-chain` 只预置取数凭据，不用改，`rules.decide` 交付时按上面"写"一节传 `factsHash`。回归：`completion.test.ts`"同一披露同一时刻重取并改变事实"（按审查复现：旧判断报 `stale-facts`、W-20 报没判断、`allJudged` 为 false；按旧版本补写被拒；按新事实同一时刻重新判断后可用；同样的事实原样重写不多拒；事实变了但没重写取数凭据也不算；判断行没写 `factsHash` 也不算）。删掉核对里 `stale-facts` 那一行后这条用例在第 276 行（重取后的 `checkCompletion`）失败，已实跑、已恢复。撤回办法：`git revert` 本轮的代码提交（夹具一起回退）。
- **F2 `console:payout-mark` 动态码必填失去独立断言**：上一轮把"没填码不能提交"和"原因空白不能提交"都放在原因为空的时候断言，只看原因决定按钮的错误实现分不出来。修法（`e2e/acceptance/console.spec.ts`）：初始不可用之后，先断言原因不预填，只填合成原因、不填动态码，断言不可用（动态码必填）；再清空原因、填动态码，断言原因为空、不可用（原因必填）；两样都填才提交，后面 202、付款单绑定、`payload` 保存原因、核验后 `verified` 的断言不变。这一条取代上面"二、"和"勘误证据"第 5 条里的步骤顺序：只填原因就能提交的实现在填原因后那一个 `toBeDisabled()` 失败；原因空白也能提交的实现在填码后那一个 `toBeDisabled()` 失败；预填原因的实现在第一个 `toHaveValue("")` 失败；不保存原因的实现在 `payload` 那一句失败（按代码推断，未实跑，理由见下一条）。
- **F3 付款勘误证据如实补记**：审查要的三样，这一轮仍拿不出实跑结果，如实写明：
  - 旧用例报错原文：**没有**。旧用例从没在去掉默认原因的实现上跑过——这个分支没有付款单页（`src/app/payouts/**` 属于 console，只在 `origin/module/console`），本机也不起锁定用例要的测试环境预览与数据库（`e2e/support/global-setup.ts` 预检）。上面"补记（F4）"里写的 `locator.click` 等按钮可用直到 60 秒超时，是按 `clickAndAwaitCommand` 与 `playwright.config.ts` 推断的，不是原文。
  - 修订后 Mock 桌面、手机两个视口的运行编号：**没有**。全量 e2e 只由 CI 跑（`AGENTS.md` 第 4 节），这个分支上 console 未交付，CI 不会跑出 `console:payout-mark` 的有效结果；要等 console 返修去掉默认原因、在它的待交付提交上由 CI 跑，运行编号记进 `docs/decisions/console.md`。
  - 刻意改坏实现后的实跑：**没有**，原因同上；预期失败位置见上一条 F2，都是按代码推断。
  - 这一轮能拿出的机械证据：可信 `required-tests.mjs diff`（`origin/main` 的导出副本、`--trusted-ref origin/main`）结果记在下面一条补记里。F1 的证据（PGlite 回归与删掉核对后实跑失败）是实跑的。

#### 返修第 2 轮的 `required-tests diff` 补记

`origin/main`（8c246c35b7e0）导出副本的 `required-tests.mjs diff`，`--trusted-ref origin/main`，代码提交 61f3cc5c40ab：

- 只看本轮（`diff 8d2ba93 61f3cc5`）：退出码 10，`e2e/acceptance/console.spec.ts L1 structure-changed,matcher-changed`，另有 26 个场景 `L2 fixture-data`（只在判断凭据的 `details` 里加 `factsHash`，场景结果不变，见上面 F1），末行 `SPEC-DIFF level=L1 weakening=0 expect=164->166`（多出的两个是 F2 加的"只填原因不可用"与"填码后原因为空"）。
- 整个修订（`diff f8896a3 61f3cc5`）：退出码 10，L1 为 `labels.md`、`console.spec.ts`、`labels.ts`、`scenarios-e1b2-wrap.test.ts`，27 个场景 L2 fixture-data，末行 `SPEC-DIFF level=L1 weakening=0 expect=161->166`。
- 退出码 10 只说明动了 L1、没命中放松检查，不代表断言没被改弱；审查者按 S3 逐处核对。

## 地基修订 5：恢复指令的暂停快照统一由 W-03 核对（console 审查 r1 F1，P1，2026-12-31，可撤回）

- W-03 `transition` 的 `resume` 分支在锁住系统状态行和这条指令之后，先照旧比时刻（`resume-older-than-pause`），再把 `payload.pauseSnapshot` 和按当前状态重算的快照比（`src/lib/contracts/pause-snapshot.ts`：暂停级别加每条原因的级别、文字、时刻、红线、依据，SHA-256，格式第 1 版，与 console 原有写法逐字节一致）；缺快照或写法认不出（包括没有快照的旧指令；plan 1.5、问卷 Q11、S3 都没另作规定）拒绝为 `resume-needs-pause-snapshot`，不一致拒绝为 `pause-changed`，两种都维持暂停，原因、已知晓记录、指令状态都不动。场景 `state`、`rules-red-flag-ack-resume` 预置的恢复指令补上按预置状态算好的快照，场景结果不变；回归见 `src/lib/state/state.test.ts` 的两条"直接调用 W-03"（撤掉核对后第一条实跑失败，已恢复）。console 的 `execute.ts` 不改，板块以后可删掉重复核对；`docs/wiring.md`"已核验的恢复指令"与"恢复指令的 `payload.pauseSeenAt`"两条要补写 `pauseSnapshot` 为必填，不在本次可写范围，待 `main` 同步时补。撤回：`git revert` 本次提交。

## 地基修订 8：follow 审查 r1 的 F9、F11、F12（钱与权限，2027-01-01，可撤回）

依据：`local/review/follow/r1/result.md`（PR #90 第 1 轮）的 F9、F11、F12，以及 `origin/module/follow` 的 `docs/decisions/follow.md`"需要地基变更"表。计划条目：2.9"赎回""算账与付款"（F9）、1.2 与 2.9"赎回"（F11）、2.9"谁能做什么""锁定与份额"与 Q9（F12）。

- **F9 零头折现**：`src/lib/ledger/holder-ledger.ts#settleOddLot`（读回 `oddLotSettlement`）。一个保存点里两边一起记，关联单号 `odd-lot:<赎回编号>`：发起人可用 − 金额、股数 + 零头；跟投人股数 − 零头，金额经 credit、move_to_payable 直接进赎回应付。金额 = 零头 × 收盘价，向下取到 6 位。重跑返回第一次的明细，只过账一次；发起人现金不够、零头不等于跟投人剩下的全部股数、赎回不属于他都整笔回滚；还有所得没到账的卖出拒绝 `proceeds-pending`。**follow 调用**：`follow.redemptions` 等卖单全到终态、所得都经 `creditSaleProceeds` 到账后，按 W-05 当天读数的收盘价调 `settleOddLot`，再调 `settleRedemptionLedger`，所得里算上 `settlement.amount`。回归：`src/lib/ledger/holder-ledger-oddlot.test.ts`。
- **F11 本次操作认证**：`src/lib/auth/step-up.ts`，配新表 `action_auth_challenges`（迁移 `db/migrations/20270101130000_foundation_action_auth.sql`）。**follow 调用**三步：
  1. 新开一个发挑战的入口，调 `beginActionAuth(跟投人, "follow-claim" | "follow-redeem", {method, relyingParty})`，把 `options`（Mock 下另有 `mockProof`）交给页面。
  2. W-35、W-37 先照旧核对正文；W-37 还要先核对签名专用钱包的签名（W-30 不变）。然后调 `verifyActionAuth(跟投人, 操作, 正文.actionAuth)`。
  3. 在写登记（`withFollowClaimGate` 的回调里）或赎回（`withSessionWrite` 的回调里）的同一事务里先调 `consumeActionAuth(db, 跟投人, 已核验, 操作)`。
  拒绝抛 `ActionAuthRejected`，带 `reason` 和 `status`（服务端核验不了是 503，其余 403）。方式只收 passkey、totp；sms、email、只登录了邮箱（没带认证）都拒。挑战绑定账号、会话摘要和操作，5 分钟有效，只能用一次；同一份凭证不认第二次。Mock 适配器 `mockStepUp`：开通了哪些方式按 `MOCK_STEP_UP_METHODS`，认证器由服务端代做（同 Mock 登录的赎回代签）。Privy 适配器 `privyStepUp`：走 Privy 的 `mfa/passkey/verification/{init,verify}`、`mfa/totp/verification/verify`，路径与请求头取自锁定的 `@privy-io/node` 0.43.0 类型，**还没对真实接口核对过**。回归：`src/lib/auth/step-up.test.ts`（Mock 流程、Privy 脚本化接口、live 行级权限）。
- **F12 登记与关闭的事务门禁**：`src/lib/contracts/follow-gate.ts` 的事务级咨询锁 `follow-gate:<范围>`（照 `admitAccountTx` 的写法：生产网页角色锁不住 live 状态行），两侧都要 read committed。登记一侧：`src/lib/auth/session.ts#withFollowClaimGate(跟投人, fn)`。它先以 system 身份取共享锁，经 `checkFollowGateTx` 判断批准、开关与当前锁定，再把身份改绑为跟投人、执行 fn。gate 只带开关、版本、测试账号标记。关闭一侧在改状态之前取排他锁：`transition`（follow-switch）、`closeLockOnFirstMet`、`revocationCheck({forUpdate: true})` 已接上。**follow 调用**：W-35 的写入整个放进 `withFollowClaimGate`，`FollowGateClosed.reason` 回 409，取代原来单独的只读判断；"结束跟投"改锁定为 ended 之前先调 `lockFollowGate(db, scope)`。回归：`src/lib/auth/follow-gate.test.ts`（单连接顺序、隔离级别）；`src/lib/db/run-gate-concurrency.test.ts` 新增 4 条两连接用例（关开关、截止、撤销先拿锁时登记等待后被拒；登记先拿锁时撤销等待后判为不能撤销，且跟投人读不到锁定份额）。这个文件已在 CI 的 PostgreSQL 步骤里点名，不用改 `ci.yml`。

### 这次的小决定（可撤回）

- 零头折现金额向下取到 6 位（和账本其他"向下取"的口径一致，差额小于 0.000001 USDC）；收盘价由 follow 传入，账本只原样记进明细。撤回：改 `settleOddLot` 的取整一行。
- 没有当前锁定时门禁拒绝 `lock-missing`（照 follow 决策 F3"登记要求已有开放锁"）；原来网页把缺锁当开放。撤回：`checkFollowGateTx` 改回放行。
- ~~验证器动态码的重放按"同一位跟投人的同一个码只认一次"（唯一索引 `action_auth_proof_once`）。~~ 返修第 1 轮 F4 改为只在 5 分钟内去重，见下面"返修第 1 轮"。
- `src/lib/database.types.ts` 不手改，由可信迁移运行生成后另行同步（同 #75 的做法）。

### 需要地基变更

- **`PRIVY_APP_SECRET` 的落点（已由发起人 2027-01-01 决定，见下面"返修第 1 轮"F1；以下为当时原文）**：Privy 的多重验证接口要应用密钥，计划第 9 节把它放在"只在 runner"。网页（Vercel Production、manual-test）没有它，真实 Privy 登录下 `privyStepUp` 一律回 `step-up-unavailable`（503）。这是失败即拒，跟投登记和赎回在真实登录下暂时做不成。要放开，需要维护者在第 9 节给网页加这个密钥（或另配一个权限更窄的凭据），并把 V-9a 扩到这几个接口的真实核对。在此之前 Mock 登录的流程完整可用。
- `docs/wiring.md` 的 W-35、W-37 契约要补写：正文的 `actionAuth` 一段、新的 403/503 原因、发挑战的入口，以及 W-35 的 409 原因 `lock-missing`、`not-approved`。文件不在本次可写范围，待 `main` 同步。

### 验证

- 本机在 `local/` 下解出 Ubuntu 的 PostgreSQL 16 服务端（不进仓库），按 CI 那一步的文件清单跑 `TEST_POSTGRES_URL` 用例：6 个文件、46 条全过。新的三份测试在 PostgreSQL 上也跑过：20 条全过。
- 故意去掉 `transition` 里的排他锁后，"关开关先拿到门禁"一条实跑失败（登记没有等待），恢复后通过。

### 返修第 1 轮（PR #92 第 1 轮审查，2027-01-02，可撤回）

依据：PR #92 第 1 轮审查的 F1 到 F5；发起人 2027-01-01 在 PR #90 人工单上单选"同意"：网页服务端也拿 Privy 应用密钥核验二次认证。计划第 9 节"密钥落点"那一行的改动另开 `main` PR（本会话不改 `docs/plan.md`）。先合了 `origin/integration`（只有本文件冲突，修订 8、9 两节都保留）。

- **F1（P1）真实 Privy 用户完成不了二次认证**：原来生产网页的 `ADAPTER_MODE` 不设，`effectiveMode("privy")` 落到 Mock，Mock 传输没有响应脚本、外呼闸也挡住真实请求；manual-test 走真实适配器却没有应用密钥。修法：
  - `src/lib/adapters/mode.ts#effectiveMode`：Privy 在 Vercel Production（`VERCEL_ENV=production`）一律真实，不看 `ADAPTER_MODE`（生产没有 Mock 登录，也就不该有 Mock 的 Privy）；manual-test 预览（`VERCEL_ENV=preview`、`VERCEL_GIT_COMMIT_REF=manual-test`）除非显式 `ADAPTER_MODE=mock` 也是真实；其余（CI、普通预览、本机、自动测试）照旧按 `ADAPTER_MODE`。只动 Privy，别的适配器不变。外呼闸（`http.ts#assertEgressAllowed`）读的是同一个函数，所以生产网页真的能发出这几个请求。
  - `src/lib/auth/step-up.ts#stepUpAdapterFor`：真实 Privy 缺 `NEXT_PUBLIC_PRIVY_APP_ID` 或 `PRIVY_APP_SECRET` 返回 null，调用方拒绝为 `step-up-unavailable`（503）：失败即拒，不回落成 Mock。
  - 启动校验（`src/lib/env/validate.ts`、`spec.ts` 新字段 `alsoOnWeb`）：`PRIVY_APP_SECRET` 仍标 runner 专用，但 Vercel Production 与 manual-test 预览可以有；别的预览、CI 照旧拒绝启动；带 `NEXT_PUBLIC_` 前缀照旧拒绝。`alsoOnWeb` 不写进 `.env.example` 的注释（那个文件不在本次可写范围，见下面"需要地基变更"）。
  - **变量与落点**：`PRIVY_APP_SECRET`，只给服务端（不以 `NEXT_PUBLIC_` 开头）。manual-test（Vercel Preview，只给 `manual-test` 分支）放 Privy **测试应用**的值；Vercel Production 放 Privy **生产应用**的值，发布前由发起人自己配置；runner 照旧（生产应用）。CI 与自动测试不放，只用 Mock（`ADAPTER_MODE=mock`）。本机照计划第 9 节"测试应用的值，按需"，但 `scripts/check-stage0.mjs` 照旧不许它进工作树。
  - 回归（`src/lib/auth/step-up.test.ts`"按部署选 Privy 适配器"三条、`src/lib/env/spec.test.ts` 一条）：各部署的 Privy 模式；缺密钥或应用编号没有适配器、回 503；照 Vercel Production 设进程环境、替换 `fetch` 后真的请求 `api.privy.io` 的 `mfa/totp/verification/verify`，带 Basic 应用凭据和用户令牌，Privy 通过才认、401 不认。删掉 `mode.ts` 里那一行后三条都实跑失败；删掉缺密钥判断后第二条失败。已恢复。
- **F2 零头折现拒收超过 6 位小数的收盘价**：W-05 的 `close_primary` 是不限精度的 `numeric`。计划 2.9 Q12"账本按 USDC 的原始 6 位小数记"——6 位是入账金额的精度，不是收盘价的。修法（`holder-ledger.ts#settleOddLot`）：收盘价收最多 12 位整数、30 位小数的正十进制字符串（科学计数法、0、负数照旧 `bad-amount`）；明细里按原值记（6 位以内照旧补到 6 位，原来的写法不变，读回的格式同步放宽）；金额 = 零头股数 × 收盘价，用 80 位有效数字精确乘出，再**向下**取到 6 位。回归：`holder-ledger-oddlot.test.ts` 三条（3.0123456789 照收、读回一致、重跑只过账一次；0.5 × 5.999999999999999999999 得 2.999999，按默认 20 位有效数字会先进位成 3.000000，换回默认精度后实跑失败；写法不对照旧拒绝）。
- **F3 消费挑战按事务开始时间判断过期**：`consumeActionAuth` 改为按这条语句执行时的数据库时间（`clock_timestamp()`，在 `from` 子查询里只算一次，判断和 `used_at` 用同一刻）；`verifyActionAuth` 的读也一样。迁移里 live 的消费策略同步改：`USING` 看 `expires_at > clock_timestamp()`，`WITH CHECK` 要求 `used_at` 在事务开始与此刻之间、早于到期（原来是 `used_at = now()`）。发挑战仍按 `now()`（`issued_at = now()` 的策略不变，事务很短，且只会让到期更早）。回归：Mock 流程里"事务开始时没过期、等 1.2 秒过了期才消费"拒 `challenge-expired`；live 行级权限里同样的情形记不成已用，另加"`used_at` 写成将来的时刻"被拒。把两处分别改回 `now()` 后各自那一条实跑失败。
- **F4 验证器动态码永久去重**：唯一索引 `action_auth_proof_once` 拆成 `action_auth_passkey_once`（只管通行密钥，仍永久：签名绑定一次性挑战，不会合法地再出现）和普通索引 `action_auth_totp_recent`。验证器动态码在 `consumeActionAuth` 里先取这位跟投人、这份码的事务级咨询锁，再查 `TOTP_REPLAY_WINDOW_SECONDS`（300 秒）之内有没有用过，用过拒 `proof-reused`（要 read committed）。回归：窗口内再用拒；上一次挪到 290 秒前仍拒、310 秒前照收；通行密钥签名两天前用过也拒。把窗口改成极大后"310 秒照收"那一句实跑失败。
  - **直接改迁移的依据**：`20270101130000_foundation_action_auth.sql` 不在 `origin/integration`、`origin/main` 上（只在 `origin/fix/foundation-8`）；共享测试库和生产库只从 `integration`、`main` 上迁移。它可能被装进过本 PR 的预览槽位，但槽位每次按提交从头重建，只拒绝相对基线被改过的旧迁移（`preview-slots-entry.mjs` 的 `history-changed`），对本 PR 新增的文件照常。追加迁移又只许建表、建索引、建策略和授权（`.github/scripts/migration-sql.mjs`），删不掉旧索引、改不了旧策略，所以没有另加迁移。
- **F5 截止的排他锁在决策写入之后才取**：`src/lib/contracts/follow.ts` 新增 `beginFollowCutoff(tx, scope, now)`：先取门禁排他锁（read committed），拿到锁之后才调 `now()` 定截止时间，并用事务本地设置 `app.follow_cutoff` 记下范围和时刻；`rules.decide` 用返回的 `at` 作决策的 `created_at`。`closeLockOnFirstMet` 最先取门禁锁；真要从开放改为已截止时，同一事务里没调过 `beginFollowCutoff`、或决策 `created_at` 不等于它给的时刻，抛 `LockCloseRejected("cutoff-not-held")`；已按同一决策截止的重跑不要求。锁定用例 `follow:lock` 要的"截止时间 = 决策写入时间 = 场景时钟"不变（`now` 传任务时钟）。回归：`contracts.test.ts`（没取截止时间、时刻对不上都拒，锁不动）；`run-gate-concurrency.test.ts` 新增一条两连接用例：登记先拿到共享锁时，截止一侧在等、还没取时钟，登记提交后才定截止时间，登记时间早于截止时间、截止时间等于决策写入时间。去掉 `beginFollowCutoff` 里的取锁后这一条实跑失败；去掉 `cutoff-not-held` 判断后 `contracts.test.ts` 那一条失败。已恢复。

#### 这一轮的小决定（可撤回）

- 零头折现金额**向下**取到 6 位（朝零，金额都是正数）：跟投人拿到不超过精确值的部分，舍去的不到 0.000001 USDC 留在发起人可用里，和账本其他"向下取"的口径一致（plan 2.9 Q12）。撤回：改 `settleOddLot` 的取整一行。
- 收盘价上限 12 位整数、30 位小数：明细文字长度有界，远超任何行情源的精度。撤回：改 `PRICE` 与 `ODD_LOT_FORMAT`。
- 动态码去重窗口 300 秒：动态码 30 秒一步，各家核验最多容忍前后几步（Privy 没公开），一份码能被接受的时长远短于 5 分钟；窗口内合法地碰上同一个码的概率约为 10 步 × 百万分之一。撤回：改 `TOTP_REPLAY_WINDOW_SECONDS`。
- Vercel Production 的 Privy 不看 `ADAPTER_MODE`（哪怕设了 mock 也真实）；manual-test 显式 `ADAPTER_MODE=mock` 时是 Mock（这时真实 Privy 登录的二次认证回 503，失败即拒）。撤回：改 `mode.ts#privyWebReal`。
- `closeLockOnFirstMet` 对没先取截止时间的调用直接拒绝，而不是悄悄补锁：补锁也改不了已经写下的决策时间。`rules` 在 `origin/module/rules` 上现在的写法（先按 `ctx.now` 写决策、再调 `closeLockOnFirstMet`）同步本次地基后会在 `follow:lock` 的 `close` 步被拒，要改成先调 `beginFollowCutoff`（见下）。撤回：删掉那段判断。

#### 需要地基变更（这一轮）

- **计划第 9 节**：`PRIVY_APP_SECRET` 一行改为"本机：测试应用的值，按需；Vercel Preview：只给 `manual-test`（测试应用）；生产：Vercel Production（生产应用）与 runner"。由发起人另开 `main` PR。
- **`.env.example` 与 `src/lib/env/spec.ts` 的注释文字**：`PRIVY_APP_SECRET` 的"谁用、环境、缺了怎样"要补上网页（本次操作认证、Vercel Production 与 manual-test、缺了跟投登记和赎回回 503）。`.env.example` 要和 `spec.ts` 逐字一致（`spec.test.ts`），本次不在可写范围，所以这一轮只加了不渲染的 `alsoOnWeb` 字段；等上面那个 `main` PR 一起改 `who`、`where`、`missing` 并重新生成。
- **`rules` 板块**：`rules.decide` 写先锋仓第一笔买入决策前先调 `beginFollowCutoff(db, ctx.scope, () => 任务时钟)`，用返回的 `at` 作 `created_at`，再调 `closeLockOnFirstMet`（`docs/wiring.md`"跟投截止"已改）。不改就会在 `close` 步被拒 `cutoff-not-held`。

#### 验证

- `corepack pnpm install --frozen-lockfile && corepack pnpm verify` 全绿（119 个测试文件通过、2 个跳过；1931 条通过、15 条跳过——跳过的是只在设了 `TEST_POSTGRES_URL` 时跑的 PostgreSQL 用例，见下一句）。本机 `local/` 下的 PostgreSQL 16（不进仓库）上按 CI 那一步的文件清单、加上本轮改过的四个测试文件跑 `TEST_POSTGRES_URL`：10 个文件、119 条全过，没有跳过。
- 上面每条"实跑失败"都是临时改回旧写法后跑的，跑完已恢复。

### 返修第 2 轮（PR #92 第 2 轮审查，2027-01-02，可撤回）

依据：PR #92 第 2 轮审查（被审 `50d1205`）的 F1 到 F6；F1 的放行规则由调度会话 2027-01-02 决定（可撤回）。先合了 `origin/integration`（带进 CR-012：网页服务端也拿 Privy 应用密钥，没有冲突），只追加提交。

- **F1（P1）锁定用例 `trading:follow-chain` 不带 `actionAuth`**：锁定用例用 Mock 会话直接调 W-35、W-37，不带 `actionAuth`，要求 201；锁定用例不改。调度会话决定：Privy 适配器是 Mock（`effectiveMode("privy")` 为 `mock`）、且 `VERCEL_ENV` 不是 `production` 时，请求没带 `actionAuth` 视为这个 Mock 会话已完成本次认证。修法（`src/lib/auth/step-up.ts#verifyActionAuth`、`#implicitMockActionAuthAllowed`）：
  - 没带时先判：`VERCEL_ENV=production` 或 Privy 是真实的（manual-test、sandbox、Vercel Production）直接 403 `step-up-required`。会话或适配器缺了也是 403，不变成 503。
  - 再要求 Mock 登录可用、会话是 Mock 会话、认证适配器是 `mockStepUp`。满足时照常发一条挑战（先通行密钥，账号没开通再试验证器），由 Mock 认证器代做，再走和带了 `actionAuth` 一样的完整核验。挑战照旧要在写入事务里经 `consumeActionAuth` 消费，只能用一次。
  - 账号没开通通行密钥或验证器，`beginActionAuth` 拒 `no-strong-mfa`（403），不写挑战。带了 `actionAuth` 的请求完全照旧，伪造、过期、复用仍拒。
  - `docs/wiring.md` 的 W-35、W-37 写明 `actionAuth` 字段、403/503 和这条放行规则（上一轮"需要地基变更"里那一条就此完成）。`ActionAuthDeps` 多了可选的 `env`（默认 `process.env`），测试用。
  - 回归（`step-up.test.ts` 四条）：① Mock 不带认证通过，挑战在写入事务里消费、重放拒；只开通验证器的账号走验证器；同一环境里带了认证照常拒伪造、过期、复用。② 没开通的 Mock 账号拒 `no-strong-mfa`，挑战数不变。③ manual-test、sandbox、Vercel Production 的真实适配器和 Privy 会话不带认证，一律 403，没有适配器也是 403，挑战数不变。④ `VERCEL_ENV=production` 没有任何放行路径：GitHub CI 里显式 mock、注入 Mock 会话与 Mock 适配器也不行。
- **F2（P2）CI 模拟 Vercel Production 时 Privy 被切到真实**：`src/lib/adapters/mode.ts#githubCiMock`。只有 `CI=true`、`GITHUB_ACTIONS=true` 都成立、`VERCEL` 不是 `1`、且显式 `ADAPTER_MODE=mock` 时，模拟的 Vercel Production 才按 Mock；其余 Vercel Production 仍一律真实。审查的复现命令只设了 `CI`，没设 `GITHUB_ACTIONS`，照调度会话的规定那种写法仍是真实的（回归里单独断言了这一点）。回归：`step-up.test.ts`"返修第 2 轮 F2"，覆盖各组合，以及 CI 模拟生产时全部适配器都是 Mock。
- **F3（P1）消费挑战在等行锁之前取时间**：`consumeActionAuth` 第一条语句先 `select … for update` 锁住这条挑战。锁到手之后，验证器的去重查询与 `update` 才取 `clock_timestamp()`；live 上行级策略滤掉的（已用、已过期）按原因分辨。验证器的咨询锁挪到行锁之后；两种先后都不会互相等成死锁。回归：
  - `step-up.test.ts` 两条：第一条语句就是 `for update`，之前没有语句取时间；锁到手时已过期（用延时代替等锁）拒 `challenge-expired`，挑战仍未用。
  - `run-gate-concurrency.test.ts` 一条两连接用例：先持锁的一笔在第二条连接上消费，挑战到期后回滚；等着的一笔拿到锁时已过期，拒 `challenge-expired`，挑战仍未用。
- **F4（P2）Privy 超时与 5xx 回 403**：`src/lib/adapters/privy/index.ts` 的 `mfaPost` 遇到超时（`timedOut`、状态 0）或 5xx，一律回 `unavailable`；`privyStepUp` 把它报成 `step-up-unavailable`（503）。4xx 照旧：发挑战是 `no-strong-mfa`，核验是 `proof-invalid`。回归：`step-up.test.ts`"返修第 2 轮 F4"（超时、500、502、503、504 在三条路径上都是 503，400、401、403、404 照旧）；Vercel Production 经真实 `fetch` 那一条加了 503。
- **F5（P2）动态码去重摘要能被后台和调试读回拿到**：迁移 `20270101130000_foundation_action_auth.sql` 给后台角色的 `select` 改为列授权，不含 `proof_digest`（insert、delete 不变；网页角色不变，去重要用）。调试读回（`src/lib/debug/run.ts#READ_BACK_OMIT`）整列不选 `proof_digest`。不选是必须的：后台角色没有这一列的读权限，选了会整张读回失败。回归：`step-up.test.ts` 一条（后台角色读 `proof_digest` 或 `select *` 都被拒，其余列可读）；`debug/run.test.ts` 一条（整读与只读这张表都不带这一列，读回里找不到摘要原文，清理照常）。直接改本 PR 新增迁移的依据同返修第 1 轮 F4。
- **F6（P2）登记与截止用两个时钟**：`src/lib/contracts/follow.ts#beginFollowCutoff` 拿到门禁排他锁之后先看 `claimRegisteredAt`。
  - 为 null（`live`，或 `e2e-` 还没跑过场景）：登记时间是数据库 `now()`，截止也取数据库时间（`clock_timestamp()` 向上取到毫秒，决策 `created_at` 要和返回的 `Date` 逐毫秒相等），不调传入的任务时钟。先收下的登记都在锁之前提交，登记时间早于这一刻，进程时钟偏差不影响。
  - 运行记了场景时钟：照旧调传入的任务时钟。锁定用例 `follow:lock` 要的 01:30 是步骤时钟，不是 `~clock` 的 01:31，所以不能改用 `~clock`。
  - 回归：`contracts.test.ts` 一条（任务时钟落后一小时、没被调用，`registered_at < closed_at`、`closed_at = created_at`）；原有一条补了场景时钟的运行登记。`run-gate-concurrency.test.ts` 一条两连接用例（登记先拿到共享锁、任务时钟落后一小时：截止等登记提交后取数据库时间，断言 `registered_at < closed_at`，原来那条只比 `created_at`）。

#### 这一轮的小决定（可撤回）

- F1 放行规则（调度会话决定）。撤回：删掉 `verifyActionAuth` 开头转到 `implicitMockActionAuth` 的那一支，改回 `step-up-required`。锁定用例 `trading:follow-chain` 随之要带 `actionAuth`，那要改锁定文件，归使用者决定。
- F1 隐式认证先用通行密钥，账号没开通时才用验证器。验证器码 30 秒一步，同一位跟投人 5 分钟内两次隐式认证会撞上动态码去重。Mock 身份里开通了强认证的都有通行密钥。撤回：改 `implicitMockActionAuth` 的先后。
- F2 另加 `VERCEL` 不是 `1`：Vercel 的部署都带 `VERCEL=1`，这样即使哪天 Vercel 上也有 `GITHUB_ACTIONS`，生产也不会落到 Mock。撤回：删掉 `githubCiMock` 里那一项。
- ~~F5 只收紧后台角色与调试读回。网页以发起人或 system 身份能读 live 行的 `proof_digest`（策略 `action_auth_challenges_web_read`），没有动：审查没点这一处，网页的去重查询也要读这一列。要再收紧，得改成用带密钥的摘要，或者拆表。~~ 返修第 3 轮 F3 已收紧到只读本人的行，见下面"返修第 3 轮"。
- F6 截止时间向上取到毫秒：比数据库真实时刻最多晚不到 1 毫秒，保证严格晚于先提交的登记。撤回：改 `databaseCutoffClock`。

#### 需要地基变更（这一轮）

- 无。上一轮的"计划第 9 节 `PRIVY_APP_SECRET` 一行"已由 CR-012 并回（`origin/integration` 上）；`.env.example` 与 `spec.ts` 的注释文字那一条仍待 `main` PR。
- 提醒 `rules` 板块：live 上 `beginFollowCutoff` 返回的 `at` 改为数据库时间。`rules.decide` 照旧用返回的 `at` 作决策 `created_at` 就行，不用改。

#### 验证

- 本机 `local/` 下的 PostgreSQL 16（不进仓库，只听本机回环地址）跑 `TEST_POSTGRES_URL`：`run-gate-concurrency`、`step-up`、`contracts`、`debug/run`、`rls` 五个文件 118 条全过，没有跳过。
- 临时改回旧写法，新回归都实跑失败，跑完已恢复：去掉 `for update` 后 F3 三条失败（含两连接那条）；截止改回总调任务时钟后 F6 两条失败；去掉 `githubCiMock`、5xx 判断或后台列授权，F2、F4、F5 各自那几条失败。
- `corepack pnpm install --frozen-lockfile && corepack pnpm verify` 全绿（119 个测试文件通过、2 个跳过；1943 条通过、17 条跳过——跳过的是只在设了 `TEST_POSTGRES_URL` 时跑的用例）。本机 PostgreSQL 上另按 CI 那一步的文件清单加本轮改过的 `step-up`、`contracts`、`debug/run` 跑：9 个文件 131 条全过。

### 返修第 3 轮（PR #92 第 3 轮审查，2027-01-02，可撤回）

依据：PR #92 第 3 轮审查（被审 `3f7c7e0`）的 F1 到 F4。先合了 `origin/integration`（带进 console 交付 #70，没有冲突），只追加提交。计划条目：2.9"谁能做什么""锁定与份额"（F1）、2.9"赎回""算账与付款"（F2、F4）、1.2"动钱的操作还要通行密钥或验证器"（F3）。

- **F1（P1）W-35 的接线仍是"先只读判断、再写登记"**：`docs/wiring.md` 的 W-35 一条写明准入判断与写入都经 `withFollowClaimGate`（运行门禁 → 共享锁 → `checkFollowGateTx` → 改绑跟投人 → 回调里先 `consumeActionAuth`、再判链、再写），门禁不通过回 409 和 `FollowGateClosed.reason`，不要另开只读事务先判；新增"跟投登记门禁"一条，把两侧的锁、read committed 要求、关闭一侧各入口（开关、截止、撤销批准已在地基里取排他锁；"结束跟投"由 `follow.commands` 在改锁定为 `ended` 之前自己调 `lockFollowGate`）写在一处。只改文档。
- **F2（P1）W-33 赎回交接漏了零头折现**：`docs/wiring.md`"W-33 赎回卖出的交割交接"改为到账后先 `settleOddLot`（W-05 当天收盘价；没有零头返回 `zero`）、再 `settleRedemptionLedger`，`proceeds` 算上折现金额；新增"W-33 零头折现"一条（调用时机、记账、返回与拒绝原因、读回口径、`proceeds` 的组成，照 plan 2.9"所得 = 卖出所得 + 拨出的现金 + 零头折现"）。只改文档。
- **F3（P2）网页角色能以发起人或 system 身份跨人读动态码去重摘要**：迁移 `20270101130000_foundation_action_auth.sql` 的 `action_auth_challenges_web_read` 去掉 `app.viewer in ('owner', 'system')` 一支，live、`e2e-` 都只放行 `follower_id = app.follower_id`（`consumeActionAuth` 的去重只查本人的行，`verifyActionAuth`、`beginActionAuth` 也都以跟投人身份读写）。列授权没法按身份分，网页的去重查询要读 `proof_digest`，所以网页角色仍有这一列的 select，但只到本人的行。
  - 连带：PR 预览里后台连接也是 `preview_web`，调试入口以 system 身份 `delete … where scope = $1` 过不了读策略、删不掉这张表的行。`src/lib/debug/run.ts#cleanupRun` 对 `FOLLOWER_ONLY_TABLES`（只有这张表）先按范围里 `followers` 的每一位逐个绑定跟投人身份删本人的行，再改回 system 照常整范围删一遍（`test_worker` 走后台策略，那一遍就删全部）。表按名字排序，这张表排在 `followers` 之前，续清时名单还在。代价：PR 预览的按范围读回（S-82）看不到这张表的行；锁定验收和 `e2e/support` 都不读它（已搜过）。
  - 直接改本 PR 新增迁移的依据同返修第 1 轮 F4（文件仍只在 `fix/foundation-8` 上）。
  - 回归：`step-up.test.ts` 一条（`prod_web` 以发起人、system、不绑定、B、system + B 身份都读不到 A 的摘要，A 读得到）；`debug/run.test.ts` 两条（`test_web` 以发起人、system、不绑定读不到任何行，跟投人只读到自己的，按别人的摘要查也查不到；后台连接换成 `test_web` 时清理不留残留）。把策略改回原写法，三条里的两条读权限用例实跑失败；把清理改回整范围一遍删，清理那一条实跑失败。已恢复。
- **F4（P2）零头折现读回只数条数**：`src/lib/ledger/holder-ledger.ts` 新增 `checkOddLotRows`，读回 `oddLotSettlement` 与重跑 `settleOddLot` 用同一口径：同一关联号下正好四条，发起人 `settle`（金额 = 折现金额、股数 = +零头）、跟投人 `settle`（金额 0、股数 = −零头、明细可解析）、跟投人 `credit` 与 `move_to_payable`（金额 = 折现金额、股数 0）；跟投人（对手方）只有一位、就是这笔赎回的 `follower_id`；四条快照版本一致；明细金额等于股数 × 收盘价向下取到 6 位。都对才是 `settled`（重跑 `duplicate`），否则读回 `unreadable`、重跑 `review-mismatch`、不补记。回归：`holder-ledger-oddlot.test.ts` 十一条（照写法手写四条的对照读回 `settled`；审查复现"缺发起人 settle、第四条是别人的流水"，以及缺发起人 settle、缺应付分录、应付金额、发起人股数、跟投人股数、明细金额、快照版本各自对不上，对手方不是赎回的跟投人，赎回读不到）。换回旧的 `readOddLot` 后十条实跑失败（对照那一条照旧通过），已恢复。

#### 这一轮改了 `docs/wiring.md` 的哪些条目

逐处对照本 PR 的新契约（跟投登记、赎回、结算、截止、二次认证），接线表的格子不改（照"契约补充"开头的约定，改动写在契约补充里）：

1. "E1b 第二轮返修（l1）追加的消费者用例"的 W-03 一行：W-35 收不收登记不单独读开关，经 `withFollowClaimGate`。
2. 契约补充"跟投登记时间"：登记时间在 `withFollowClaimGate` 的回调里写。
3. W-35（F1）：准入判断与写入同一事务、409 原因、不另开只读事务。
4. W-37：签名、`verifyActionAuth`、在 `withSessionWrite` 回调里先消费再写的顺序。
5. W-33（持有人账本）：指向零头折现的两个出口。
6. "跟投截止"：末尾指向下一条。
7. 新增"跟投登记门禁"（F1）：两侧的锁与"结束跟投"先取排他锁。
8. "本次操作认证"：消费的位置（W-35、W-37 各在哪个回调里）；网页只读本人的挑战（F3）与清理的做法。
9. 新增"W-33 零头折现"（F2、F4）。
10. W-03 `readFollowSwitch`、`followOpenTo`：页面显示单独调，W-35 只经门禁。
11. W-31 `revocationCheck`：`forUpdate` 先取门禁排他锁，及两种先后的结果。
12. "W-36 撤销批准被拒"：执行时经 `revocationCheck(…, { forUpdate: true })`。
13. "W-33 卖出两步"：零头用 `settleOddLot`。
14. "W-33 赎回结算记录"（F2）：所得的组成、先 `settleOddLot` 再计进 `proceeds`。
15. "W-13、W-23 网页写入的运行门禁"：W-35 改用 `withFollowClaimGate`，W-36、W-37 仍用 `withSessionWrite`。
16. "W-33 赎回卖出的交割交接"（F2）：先折现再结算，重跑四步去重。

没改的：W-35、W-37 接线表行（格子照约定不改；"最小合成输入"不带 `actionAuth` 仍成立，见返修第 2 轮 F1）；`follow:lock`、"跟投截止"正文（返修第 1、2 轮已改成先取截止时间）；付款单、提现费各条（零头折现不影响它们的口径）。

#### 这一轮的小决定（可撤回）

- F3 连 `e2e-` 上的 system 身份也不放行（审查要求"发起人、system 身份也不能跨人读"），清理改成逐位绑定身份删。撤回：策略加回 `scope like 'e2e-%' and current_setting('app.viewer', true) = 'system'` 一支，删掉 `FOLLOWER_ONLY_TABLES` 的特别处理。
- F3 清理只按这个范围 `followers` 里的人删：网页写挑战时跟投人一定在名单里；只有迁移角色直接插入、且跟投人不在名单里的行，在 PR 预览上会留下（测试库、integration 的 `test_worker` 照常删全部）。撤回：同上。
- F4 读回多核对"明细金额 = 股数 × 收盘价向下取整"和"四条快照版本一致"：`settleOddLot` 自己写出来的账一定满足，只会挡住被改过的账。撤回：删 `checkOddLotRows` 里那两行。

#### 需要地基变更（这一轮）

- 无。

#### 验证

- 本机 `local/` 下的 PostgreSQL 16（不进仓库，只听本机回环地址）跑 `TEST_POSTGRES_URL`：CI 那一步的 6 个文件，加本轮与本 PR 相关的 `step-up`、`follow-gate`、`contracts`、`debug/run`、`holder-ledger-oddlot`，11 个文件 159 条全过，没有跳过。
- 上面每条"实跑失败"都是临时改回旧写法后跑的，跑完已恢复。
- `corepack pnpm install --frozen-lockfile && corepack pnpm verify` 全绿（145 个测试文件通过、2 个跳过；2165 条通过、17 条跳过——跳过的是只在设了 `TEST_POSTGRES_URL` 时跑的用例，已在上一句的 PostgreSQL 上跑过）。

### 返修第 4 轮（PR #92 第 4 轮审查，2027-01-02，可撤回）

依据：PR #92 第 4 轮审查（被审 `506354c`）的 F1 到 F3。`git merge origin/integration` 已是最新，只追加提交。计划条目：2.9"赎回""算账与付款"（F1）、1.2"动钱的操作还要通行密钥或验证器"（F2、F3）；接线 W-33 零头折现、W-35 到 W-37"拒绝时什么都不写"。

- **F1（P1）没有零头也要求当天收盘价**：`src/lib/ledger/holder-ledger.ts#settleOddLot` 原来一进来就校验收盘价与交易日，股数为零、当天没有行情的赎回（`follow:settlement` 的夹具）卡在结算之前。改为开头只校验股数写法；锁行、重跑判断、赎回归属（`odd-lot-mismatch`）、所得未到账（`proceeds-pending`）、开户照旧先判；名下股数与入参都是 0 直接返回 `zero`，不看行情；确有零头时收盘价或交易日缺（`null`）或写法不对才拒 `bad-amount`。入参类型放宽为 `closePrice: string | null`、`tradingDay: string | null`（原来传字符串的调用不受影响）。`docs/wiring.md`"W-33 零头折现"与"W-33 赎回卖出的交割交接"同步写明。
  - 回归：`holder-ledger-oddlot.test.ts` 一条：零头为零、收盘价与交易日为 `null`（或空串）返回 `zero`、不写；零头为零时赎回不属于他仍拒 `odd-lot-mismatch`、所得未到账仍拒 `proceeds-pending`；确有零头而缺收盘价或交易日拒 `bad-amount`、两边都不写。换回旧写法实跑失败，已恢复。
- **F2（P2）W-35 的 Mock 隐式认证拒绝时留下挑战**：原来 `implicitMockActionAuth` 经 `beginActionAuth` 在独立事务里提交挑战，随后门禁 409（开关关闭等）时挑战仍在库里。改为不落库：`src/lib/auth/step-up.ts#implicitMockActionAuth` 直接向 Mock 适配器要挑战、代做、经适配器完整核验，返回的核验结果（挑战编号由服务端生成）和挑战原文只记在模块内的 `PENDING_IMPLICIT`（`WeakMap`，键是这个核验结果对象）里；`consumeActionAuth` 见到它先在同一事务里以本人身份插入这条挑战（数据库时间、5 分钟有效，`on conflict do nothing`），再照常锁行、去重、记成已用。门禁 409、运行已清理、写入失败时随事务一起回滚，什么都不留。自己拼的核验结果不在 `PENDING_IMPLICIT` 里，不会替它插入，照旧拒 `challenge-not-found`。`VerifiedActionAuth` 的形状和三个入口的调用顺序都不变，`follow` 不用改。
  - 回归：`step-up.test.ts` 新增一条（登记、赎回两种操作：核验后不写；W-35 照写法经 `withFollowClaimGate`、开关缺行被拒 `FollowGateClosed` 后不写；消费后写入失败回滚不写；成功只留已用的一条；同一核验结果再用拒 `challenge-used`、不多插；拼出来的核验结果拒 `challenge-not-found`、不写），原有返修第 2 轮 F1 那条改为断言"消费前库里没有这条挑战"。换回旧写法两条实跑失败，已恢复。
  - 按类别顺了本 PR 新增的其他写入路径：`beginActionAuth`（显式发挑战，拒绝都在插入之前抛出，写入事务先过运行门禁）、`consumeActionAuth`（在调用方事务里）、`settleOddLot`（保存点，拒绝回滚到保存点）、`withFollowClaimGate`（门禁在写之前、同一事务）、`transition` 与 `beginFollowCutoff` 的门禁锁（只取锁）、调试清理 `deleteScopedRows`（清理本身）：拒绝时都不留写入，没有别的要改。
- **F3（P2）测试与预览网页角色能删别人的挑战**：迁移 `20270101130000_foundation_action_auth.sql` 的 `action_auth_challenges_web_delete` 加 `follower_id::text = current_setting('app.follower_id', true)`。不带 where 的 `delete` 不套读策略，所以删策略要自己限定本人。调试清理本来就逐位绑定跟投人身份删（返修第 3 轮 F3），不受影响。直接改本 PR 新增迁移的依据同返修第 1 轮 F4（文件仍只在 `fix/foundation-8` 上）。
  - 回归：`step-up.test.ts` 新增一条（`test_web` 以 B、发起人、system、不绑定身份，按不带 where、按范围、按 A 的编号删，都删不到 A 的挑战；A 只删得到自己的）。把策略改回原写法实跑失败，已恢复。
  - 按类别顺了这张表的其他策略：网页角色的读、新建、改、live 新建、live 消费都已限定本人；`scope_fixed` 是只管范围不变的限制性策略，叠在已限定本人的更新策略上。后台角色（`test_worker`、`preview_worker`、生产后台）的读、e2e- 新建、e2e- 删除不带跟投人身份，和其他表的后台策略同一口径（后台不以跟投人身份运行，清理要删整个范围），没改。

#### 这一轮的小决定（可撤回）

- F1 零头为零时连收盘价、交易日的写法也不看（传了写法不对的值照样 `zero`）：没有零头就不用行情，不因一个用不到的参数卡住结算。撤回：在 `zero` 分支前对非 `null` 的值照旧校验写法。
- F2 用模块内 `WeakMap` 认"这个核验结果是隐式认证给的"，不在 `VerifiedActionAuth` 上加字段：不改共享形状，拼出来的对象也冒充不了。代价：核验结果只在同一进程、同一请求里有效（本来就是事务外核验、随后同一请求消费）。撤回：`implicitMockActionAuth` 改回经 `beginActionAuth` 先落库。
- F3 后台角色的策略不加跟投人限定（见上）。撤回不适用；要收紧得先让清理改成逐位绑定身份。

#### 需要地基变更（这一轮）

- 无。

#### 验证

- 本机 `local/` 下的 PostgreSQL 16（不进仓库，只听本机回环地址）跑 `TEST_POSTGRES_URL`：CI 那一步的 6 个文件，加 `step-up`、`follow-gate`、`debug/run`、`holder-ledger-oddlot`、`contracts`，11 个文件 162 条全过，没有跳过。
- 上面每条"实跑失败"都是临时改回旧写法后跑的，跑完已恢复。
- `corepack pnpm install --frozen-lockfile && corepack pnpm verify` 全绿（145 个测试文件通过、2 个跳过；2168 条通过、17 条跳过——跳过的是只在设了 `TEST_POSTGRES_URL` 时跑的用例，已在上一句的 PostgreSQL 上跑过）。

## 地基修订 9：R3 锁定夹具补同季原始事实（rules 第 8 轮审查 F2，PR #80 人工单，照推荐"甲"，可撤回）

- `e2e/fixtures/scenarios/rules-red-flags.json` 的 `R3`、`R3-only` 各补四条事实（首日与 `day-2` 各两条 `operating_cash_flow_usd`、`deferred_revenue_change_usd`，差值等于原派生值）。原有派生事实和全部断言不动。
- 理由：计划 2.4 要求现金流量表缺递延收入变动时只通知、不触发；原夹具只给了派生值，迫使 rules 保留直接值退路。补上原始值后 rules 删掉该退路。
- 撤回：合并后另开 PR 用 `git revert`，不涉及数据库。

## 地基修订 12：trading-full-chain 场景补前一天的行情读取（trading 人工单，照推荐，可撤回）

- `e2e/fixtures/scenarios/trading-full-chain.json` 开头加一步盘后 `prices.daily`（时钟 2027-02-02T01:30:00Z，即美东 02-01 20:30）。锁定 spec 和断言一字不改。
- 理由：计划 2.2 用事件前收盘价算防追高上限，原场景只在 `decide` 步取行情（得到 02-02 的读数），`rules.decide` 因缺 02-01 读数给 `no-buy`（`scout-1:chase-cap`），锁定用例过不了。加步骤是给场景补输入，不属于锁定用例勘误，按地基修订走。
- 核对：把这一步套到 `module/trading` 上，`trading:full-chain` 通过。
- 撤回：回退本次提交。

