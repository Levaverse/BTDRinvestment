# E1b 返修 l3：调试入口、服务端契约与行情前提

分支 `stage0-e1b/l3`，从 `stage-0` 头 `f0fc172` 开出，只追加提交，没有推送。清单来源：`/home/agent/cezar-archive/btdrinvestment/e1b/contract-gaps.md`（Codex 契约缺口审计，被审提交 `f0fc172`）里分给本线的 17 条。

范围：`src/app/api/debug/**`、`src/lib/debug/**`、`src/lib/testing/**`、`src/lib/runner/**`、`src/runner/**`、`src/features/foundation/**`、`scripts/**`、`e2e/support/required-tests.json`，以及 `docs/wiring.md` 的"服务端契约""任务名"两节和"跨板块接线"里的 W-05 行。改了的 W-05 行只在"消费者用例"一格末尾追加；W-05 的说明是接线表之后新加的一段。别的 W 行一个字没改。

## 怎么证明的

- 每条先写一条在 `f0fc172` 上失败的用例（或写明静态核对的依据），再改，改后同一条用例通过。新用例在改前的结果：
  - `server-contract.test.ts`：10 条里 8 条失败（缺 S 行、缺 9 条用例的 GET 登记、S-02 没写 followerB）。
  - `w05-premise.test.ts`：3 条里 2 条失败（16 条用例 × 两边互指 = 32 处缺口，说明段落没有）。
  - `run.test.ts` 的 G-g4-02：2 条都失败（读回给出 `2027-01-05T00:00:00.000Z`，不是 `2027-01-05`）。G-g1-07：2 条都失败（抛出没有分类的 `Error`，而且是在灌完种子之后）。
  - `samples.test.ts` 的 G-g7-04：2 条都失败（派生范围或本运行范围里留下行）。
  - `identity.test.ts`、`placeholder-drill.test.ts`、`e1c-preseeded.test.ts`、`w05-compat.test.ts`、`job-names.test.ts`：针对已接通的行为或新文件，改前就是绿的，或者要测的文件本身是新加的；它们是这次补的接线和兼容表的证明，不是复现。
- 改后跑过：`corepack pnpm vitest run src/lib/debug src/lib/testing src/lib/runner src/runner src/app/api/debug src/features/foundation scripts --maxWorkers=1`，29 个文件、751 条全过。另外跑过 `e2e/support/delivered-gate.test.ts`、`src/lib/debug/fixture-allocations.test.ts`、`scripts/real-chain-adapter.test.ts`（这几份读接线表或登记），都过。
- 跑过两个只读文件、不连库的检查：`node .ai/bin/required-tests.mjs check` 输出 `REQUIRED-TESTS ok cases=134 unverified=134`；`node .ai/bin/contract-matrix.mjs` 输出 `gaps=0 todo=0 unresolved=0`。
- **没跑**：完整的 `pnpm verify`、`typecheck`、`lint`、`build`、任何 e2e 或 Playwright，也没连数据库（按任务卡留给收尾）。新用例的类型我逐个人工看过，但没经 `tsc` 验证。锁定验收在两个视口的实际结果也**没有验证**。
- 锁定 spec（`e2e/acceptance/*.spec.ts`）和场景（`e2e/fixtures/scenarios/*.json`）一个字没改。验收登记只做了两类追加：给 routes 加 GET 条目、给 contracts 加 W-05。没删任何断言，也没放松任何期望值。

## 逐条结论

| 编号 | 结论 | 改了哪些文件 | 新增或改动的用例 | 提交 |
|---|---|---|---|---|
| G-g1-08 | 已补 | `docs/wiring.md`（新增 S-81） | `src/lib/debug/server-contract.test.ts`："GET /api/debug/run?op=identity"、"身份探测一行写明返回的四个字段、两种 404 和预检中止条件"；`src/app/api/debug/run/identity.test.ts`："G-g1-08 令牌对：200，只有……四项" | `0afae91`、`72a6fe2` |
| G-g3-06 | 已补，并顺带补了同类 | `docs/wiring.md`（新增 S-82）、`e2e/support/required-tests.json`（console:status 补 GET，同类再补 8 条，见下） | `server-contract.test.ts`："每条用 run 夹具的锁定用例，routes 里都有 POST、GET、DELETE /api/debug/run"、"按范围读回一行写明未登记 400、缺令牌 404 和脱敏" | `0afae91` |
| G-g4-12 | 已补 | 同 G-g1-08、G-g3-06（S-81、S-82） | `identity.test.ts`："G-g4-12 范围不是 e2e-……400"、"G-g4-12 e2e- 但没登记：400 run-not-registered" | `0afae91` |
| G-g5-07 | 已补 | 同 G-g1-08（S-81 写明凭据来源：暂存工作流的 `DEBUG_TOKEN`、`EXPECTED_DATABASE_HOST`，Vercel Preview 变量，本机 `.env.local`） | `server-contract.test.ts`："暂存的 e2e 工作流在跑 Playwright 那一步给 DEBUG_TOKEN……"；`identity.test.ts`："G-g5-07 没带令牌 / 令牌不对：404，不碰数据库" | `0afae91`、`72a6fe2` |
| G-g7-01 | 已补 | `docs/wiring.md`（S-81 到 S-84：身份探测、按范围读回、`live` 计数、`POST /debug` 页动作的会话授权） | `server-contract.test.ts`："POST /debug"、"GET /api/debug/run?op=live-counts"；`identity.test.ts`："G-g7-01 生产环境令牌正确也是 404（三种 GET 都是）"、"G-g7-01 只回四张表的 live 行数" | `0afae91` |
| G-g2-08 | 已补（登记与服务端一侧；B 在两个视口上能登录要等 follow 交付后由 CI 跑） | `required-tests.json`（5 条 follow 用例补 GET）、`docs/wiring.md`（S-02 的入口一格补记 `followerB`） | `server-contract.test.ts`："G-g2-08 S-02 点名调试接口的第四种 Mock 身份 followerB"；`identity.test.ts`："G-g2-08 followerB 拿到签名 Cookie；不认识的身份 400" | `0afae91` |
| G-g4-02 | 已补 | `src/lib/debug/run.ts`（`readBack` 按列类型生成列清单，`date` 和 `date[]` 在 SQL 里转成 `YYYY-MM-DD`） | `src/lib/debug/run.test.ts`："G-g4-02 进程时区 UTC / Europe/Berlin：decision_date、valid_until、opened_on、expires_on 读回都是写入的那一天" | `7d78af5` |
| G-g7-04 | 已补，并顺带补了同类 | `src/features/foundation/samples.ts`（往返不合格就抛 `RoundtripFailed`，事务回滚后再记结果） | `src/features/foundation/samples.test.ts`："G-g7-04 e2e_runs 读回不符……派生范围没有残留登记；复跑合格的行成功"、"G-g7-04 举一反三：别的表读回不符也不留行" | `c853515` |
| G-g7-02 | 已补（E2 的逐行记录是运行时产物，由 E2 照这份用例抄） | `src/lib/testing/placeholder-drill.test.ts`（新增）、`price-readings-compat.sql`、`price-readings-compat.ts` | `placeholder-drill.test.ts`："W-05 到 W-11 占位演练：预置、读取、拒绝、隔离、清理"（W-05…W-11 每行一条） | `50f989c` |
| G-g6-10 | 已补（`prices` 交付后用它自己的迁移跑 `prices:readings` 的双视口验收，归 `prices`） | 同 G-g7-02 | `placeholder-drill.test.ts`："G-g6-10 不可用的读数返回无法判断；网页角色读得到……；别的运行的不返回"、"G-g6-10 没装兼容表……price-readings-missing（对照）" | `50f989c`、`72a6fe2` |
| G-g4-01 | 已补（照推荐：兼容表只进一次性测试库，不进 `db/migrations`） | `src/lib/testing/price-readings-compat.sql`、`price-readings-compat.ts`、`scripts/w05-compat.mjs`（新增，只打印 SQL，不连库）、`docs/wiring.md`（W-05 说明） | `placeholder-drill.test.ts`："G-g4-01 测试角色对 e2e- 行可读写可删……"、"G-g4-01 已有 price_readings……拒绝再装"、"G-g4-01 预置了 price_readings 的场景……都灌得进兼容表"（60 多个组合）；`scripts/w05-compat.test.ts` 4 条 | `50f989c` |
| G-g1-01 | 已补 | `docs/wiring.md`（W-05 说明：`trading:guards` 走 W-02、W-15，日线输入经 W-08） | `src/lib/debug/w05-premise.test.ts`："trading:guards 全部变体都没有预置 price_readings；每个变体都有带防追高上限的买入决策……"；W-05 读回由 `placeholder-drill.test.ts` 证明 | `f246ee4` |
| G-g2-01 | 已补（建表迁移归 `prices`，见"需要别的线配合"） | `docs/wiring.md`（W-05 消费者用例追加 13 条 follow，加说明段）、`required-tests.json`（这 13 条的 contracts 加 W-05） | `w05-premise.test.ts`："G-g2-01、G-g4-05、G-g1-05 每条这样的用例……"、"W-05 的说明写明开跑前提……" | `f246ee4` |
| G-g4-05 | 部分补 | W-05 一半：`docs/wiring.md`、`required-tests.json`（rules:red-flags、rules:red-flag-ack 加 W-05）。W-14 一半不在本线范围 | 同 G-g2-01 | `f246ee4` |
| G-g1-05 | 部分补 | W-05 一半（trading:follow-chain 加 W-05）；`src/lib/debug/run.ts`（点名了还没交付的任务时先拒绝，不灌种子）；`docs/wiring.md`"任务名"一节写明开跑前提。W-16、W-20 两行和上游实现不在本线范围 | `run.test.ts`："G-g1-07 400 jobs-not-delivered……"、"G-g1-07 错误类型是 DebugRequestError……"；`src/lib/runner/job-names.test.ts` 两条；`w05-premise.test.ts` | `ceecde1`、`f246ee4` |
| G-g1-07 | 部分补（地基一侧已补；上游任务归各业务板块交付） | 同 G-g1-05（任务名一节写明 trading:full-chain 依赖哪些真实上游任务、哪条扫描回执、哪次通知投递） | `job-names.test.ts`："G-g1-07 每个任务要么已登记，要么在任务名表里且板块一致"、"G-g1-07 两条链路场景点名的上游任务……逐个写明"；`run.test.ts` 同上 | `ceecde1`、`f246ee4` |
| G-g7-06 | 部分补 + 需要别的线配合 | `src/lib/testing/e1c-preseeded.test.ts`（新增） | "G-g7-06 绑定的锁定断言就是 rules:scout-buy 经 decisionOn 核对的 produced_by"、"G-g7-06 反例：预置的买入决策读回是 fixture……"、"G-g7-06 场景不能把预置行的 produced_by 写成任务名"、"G-g7-06 正例对照……" | `593bc14` |

### 顺带补的

- **GET 读回登记（G-g3-06、G-g2-08）**：审计点名了 console:status 和 5 条 follow 用例。我按"test 回调解构了 `run` 夹具"把全部 134 条扫了一遍，又找出 3 条 foundation 用例漏登 GET：`foundation:home-health`、`foundation:login-owner`、`foundation:debug-guard`。9 条一起补上。`server-contract.test.ts` 以后会拦住同样的遗漏。
- **调试接口 GET 的其余入口（G-g7-01）**：`?op=live-counts`（S-83）和 `/debug` 页的服务端动作（S-84）与身份探测、按范围读回一起登记了。
- **往返样板的回滚（G-g7-04）**：除了 `e2e_runs`，别的表往返不合格时原来也会把行提交进本运行范围（靠清理收回），现在一并回滚。
- **读回的日期（G-g4-02）**：审计点名 `decision_date`、`valid_until`、`opened_on`。修法作用于读回里的所有 `date` 和 `date[]` 列，也覆盖 `facts.as_of`（facts.spec.ts 用 `day()` 取它）、`expires_on`、`detected_on`、`effective_on`、`started_on`，以及以后板块迁移追加的 `price_readings.trading_day`。时刻列格式不变。我核对过：spec 里取这些列的地方都用 `day()` 取前 10 位，或者取的是 `timestamptz` 列（例如 `sell_proposals.valid_until`），不受影响。
- **场景点名了没交付的任务（G-g1-07、G-g1-05）**：这不只影响两条链路用例。场景里点名的 23 个业务任务现在都还没交付，凡是用到它们的场景都会改成先回 400 `jobs-not-delivered:<任务名>`，不再先灌种子、再回 500 `internal`。我核对过，地基自己的场景都只点名地基的样板任务，不受影响。

### 照计划判断、和审计建议不同的地方

- **G-g1-05、G-g1-07、G-g2-01、G-g4-05 用什么登记 W-05**：审计建议"新增 W-05 补充行"。我改成在原 W-05 行的消费者用例一格末尾追加 16 条，再在接线表后面加一段说明。理由：编号只能写成 `W-\d{2}`，新开一行就得另起编号，入口还是同一个 `latestReading`；而 `required-tests.mjs` 的 contract-mismatch 要求消费者用例和登记里的 contracts 互指，只有挂在 W-05 上，契约矩阵才看得见这条前提。W-05 的提供者、入口、拒绝结果都没动。
- **G-g1-07 的"runner 拒绝"**：`runCycle` 照旧拒绝不存在的任务，我没改它。拒绝提前到调试入口 `runScenario`，放在灌种之前，和 a4 F11"先核对请求本身再写数据"是同一原则。理由：runner 是生产入口，对它来说"点名的任务不存在"本来就是编程错误。
- **G-g4-01 的装表方式**：我没写会连库的初始化脚本，只写了一个打印 SQL 的脚本，由维护者自己用 psql 装进一次性库。理由：任务卡不许本线连数据库，而且一次性库和共享测试库的 schema 同名，脚本分辨不出来；装错地方会让 `prices` 的迁移建不了表。为此 SQL 在表已存在、或在 prod schema 时会自己拒绝。
- **G-g7-02 的"E2 演练"**：用的是 PGlite 单测（`TEST_POSTGRES_URL` 指本机库时跑真正的 PostgreSQL），走的是调试入口同一条路（`registerRun`、`runScenario`、`readBack`、`cleanupRun`），只把后台事务换成测试库。这是演练的可重复版本，E2 照它逐行记录；预览上的实跑仍归 E2。

## 需要别的线配合

1. **`docs/wiring.md` W-14 行**（不在本线可写的行）：消费者用例要追加 `rules:red-flags`、`rules:red-flag-ack`，验收登记这两条的 contracts 同时加 `W-14`。理由：R4 的 60 个交易日窗口要经 `src/lib/calendar/index.ts#addTradingDays` 算边界（G-g4-05）。两边要在同一个提交里改，否则 `required-tests.mjs check` 报 contract-mismatch。
2. **`docs/wiring.md` W-20 行、W-16 行**：W-20 的消费者用例追加 `trading:follow-chain`，因为它的 `buy` 步跑 `trading.buy`，下单前要经 `latestScan` 读扫描回执（plan 2.6 第 5 项）。W-16 追加 `trading:follow-chain`，因为同一步跑 `disclosures.scan`，与 `trading:full-chain` 列在 W-16 的理由相同。验收登记里 `trading:follow-chain` 的 contracts 同时加 `W-16`、`W-20`（G-g1-05）。
3. **`docs/stage0-report.md` 的"E1c"一节**（地基报告，本线不许动）：E1c 实跑时追加第三种反例"任务没跑、结果已预置"的记录，写明提交号、用例编号（建议 `rules:scout-buy`，断言是 `decisionOn` 的 `expect(d.produced_by).toBe("rules.decide")`）、两个视口、正例通过、反例在这条断言上失败。变异补丁照 `src/lib/testing/e1c-preseeded.test.ts` 的 `e1c-preseeded` 场景：同一份预置加一条买入决策，步骤不点名任务（G-g7-06）。另外，E1c 用的测试库若没有 `price_readings`，先在**一次性**库里执行 `node scripts/w05-compat.mjs` 打印出的 SQL（G-g4-01）。
4. **`docs/decisions/foundation.md`**（本线不许动）：请收尾记下本线的几个小决定和撤回办法：
   - 调试读回的 `date` 列返回 `YYYY-MM-DD`。撤回：`readColumns` 改回 `select *`。
   - 场景点名了没交付的任务时，调试入口回 400 `jobs-not-delivered:<任务名>`。撤回：删掉 `runScenario` 里的那段核对。
   - 往返样板不合格时整笔回滚。
   - W-05 的开跑前提挂在 W-05 行上，没有另开一行。
   - 兼容表只打印、不连库。
5. **`prices` 板块**（交付时，不是本轮的线）：`price_readings`、`price_bars` 的迁移要满足 W-05 说明里写的权限口径：同时看 `scope` 与 `current_user`；测试角色对 `e2e-` 行可读写可删；按 `(scope, trading_day)` 唯一。之后 `prices:readings` 照常用自己的迁移跑双视口验收（G-g2-01、G-g6-10、G-g1-05、G-g1-07）。
6. **`trading:follow-chain`、`trading:full-chain` 依赖的上游实现**（`follow`、`console`、`rules`、`disclosures`、`facts`、`prices`、`notify` 的任务，以及 W-35 到 W-37 三个路由）：这些是各业务板块按计划第 7 节先交付的东西，不是地基缺口。地基一侧已经写明了开跑前提，并让未交付的情形清楚地报 400（G-g1-05、G-g1-07）。
