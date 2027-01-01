# facts 决策记录

板块：`facts`（plan 4.3，取数与读条款）。任务：`facts.extract`（`src/features/facts/jobs.ts`）。不建表、不加迁移，只写地基已建的 `facts`、`model_calls`，经 W-07 写取数凭据、经 W-04 写通知。

## AI 代决（都可撤回、只影响测试环境与取数口径，不涉及资金、生产或"必须你"清单）

1. **排程**：交易日美东 08:00、12:00、16:30、20:00（plan 1.4），同一轮里排在扫描之后。一轮开始读新披露最多 10 分钟，剩下的下一轮接着读，不让积压占住 runner。
2. **先 Codex 后 Claude**：Codex 不按量计费，它读不成就不花 Claude 的额度。Claude 额度不够一次调用时两家都不发，免得白用掉 Codex 的 3 次。
3. **读哪些**：只读 550 天内发布的（最远要用一年前同期的股数，加回看 31 天和发布滞后）；股东与内部人申报（3、4、5、144、13D/G）和程序性往来（CORRESP、UPLOAD、EFFECT、CERT）不含公司事实。这两类直接记"取完数"，不送模型。撤回：`extract.ts` 的 `READ_WITHIN_DAYS`、`NO_FACT_FORMS`。
4. **状态口径**：两家的值不同、或只有一家说有，记 `pending`；值相同但引用找不到、只有数字和单位、期间或数值（连符号）对不上、主体期次肯否过不了（第 15–17 条），记 `void`；用满 3 次没读成，原文里提到的键记 `pending`（算取完数，凭据 `done = true`）。分项与合计对不上记 `void`，和表格同名行不符记 `pending`。`pending`、`void` 都不存值和引用，只存原因代码。两家不一致不重读：重读只给"没读成"的。
5. **两家都没提到的键不写**，规则按"缺项"不满足。模型可以整条省略没提到的键（输出上限 2000 token，全列会截断）；每条记录的六个字段仍必填、允许 `null`。
6. **长文**：提示词上限 20000（按字节估，地基常量）。放不下时只送提到相关键的段落，表格行带表头。有相关段落放不下时：这些键已确认的 `false` 一律降为 `pending`（`text-too-long`），有引文支持的 `true` 保留；没读出结论的否决键（`large_low_offering`、`financing_terms_changed`、`other_offering`、`atm_new_or_expanded`）记 `pending`，不当作"没有"。后两个是返修 r1 加的（R3 的"其他增发"、R4 的"新申报、扩大随市增发额度"同样是"没有才安全"）；整份没读成时这四个键也都记 `pending`。撤回：`keys.ts` 的 `VETO_KEYS`。
7. **另存的原始事实键**：推算 plan 2.3 的条件需要接线表没登记的输入，也写进 `facts`，带引用和编号：`revenue_usd`、`gross_profit_usd`、`ai_cloud_gross_profit_usd`、`unrestricted_cash_usd`、`capex_usd`、`digital_asset_proceeds_usd`、`tydal_rent_income_usd`、`tydal_rent_received`、`tydal_rent_receivable_increase_usd`。`rules` 不读它们。
8. **连续两季环比**：每一次环比只用同一份业绩稿里的两列；上一次环比用上一季那份稿子自己的两列。不拿旧稿的数和新稿的数直接比（CR-007 的准则变更）。
9. **"经营现金流转正"用原始经营现金流**，不剔除客户预付款：plan 2.3 只对"实质改善"写了剔除。
10. **取位往不利方向**：流动比率向下、股本同比向上，各留 4 位，不把 0.99996 写成 1、把 15.00001% 写成 15%。
11. **利率凑不齐就不给**：给了发行价、费用或净额却缺本金或到期日的，作废，不拿"票面加 1"顶替（会算低）。发行日没有单独的键，用披露发布日起算期数。浮动利率只写了基准加点、没写出总利率的，作废。公司债与项目融资按每条引文分（第 16 条），不再按全文有没有提到 Tydal 判断。
12. **48 小时通知**：按披露各一次（`facts.overdue:<编号>`），`pending` 持续期间首次出现时刻不变。额度用完每月一次（`facts.budget:<月>`）。Codex 用满 3 次没读成每天最多提醒一次，因为它额度用尽的样子还没见过（OA-07 待验）。
13. **费用结算**：服务端明确拒收（限频、额度、请求错误、过载）按 0 结算；超时、断网、拒答、截断、格式不符费用不明，预留不释放。
14. **验收开关**：按 `prices`、`disclosures` 的先例把 `e2e/acceptance/delivered/facts.json` 改为 `true`（任务卡的可写路径没列它，`AGENTS.md` 第 4 节要求改）。

返修 r1（审查回执 F1–F8，按类别统一）：

15. **一套核对规则，所有确认都过**（`claims.ts`，`check.ts#checkEntry` 调用）：引文逐字在原文（空白折叠后比）、看得出日期或行名、数值在引文里，之后按键核对主体、期次、肯否、有符号金额。两家模型一样也先各自过这一套，任一家过不了就 `void`。规则按键的种类分，写在 `keys.ts` 的 `about`、`phase`、`yes`、`no`、`sign`、`neg` 上：
    - **是非键（事件）**：`true` 要有这个键的肯定说法（交付：delivered、accepted、commenced 等；信用证：effective、issued；增发：见第 18 条），不能有否定词（not、no、never、n't、yet to 等，原因 `negated`），不能是计划、预期、将来时、条件句（will、expected、scheduled、if、subject to、on track、substantially complete 等，`not-yet`）；`false` 要有否定词或这个键认的否定说法（`financing_terms_changed` 认 unchanged），同样不能是计划或将来时（`not-denied`、`not-yet`）。日期先去掉再看字眼，五月（May 1）不当"may"。
    - **条款数字**（利率、本金、到期日、天数）：否定词不行；拟议、意向、条件句、预期不行（proposed、indicative、non-binding、may、if、expected 等，`not-final`）。约定好的条款常写成将来时（"will mature""will bear interest"），将来时本身不算问题；"estimated net proceeds"是定价公告的写法（plan 2.3 的例子），也不算。
    - **报表数字**（季度发生额、期末余额）：预期、指引、目标不是实际数（`not-actual`）。
    - 撤回：`claims.ts` 的几个字眼表。字眼表只会让确认更少，不会让本来不确认的变成确认。
16. **主体**：Tydal 的键（交付、推迟、信用证、租金几项）引文里要写出 Tydal 或挪威，一期、二期的键还要写出是哪一期（`subject-unclear`、`phase-mismatch`）。`financing_*` 是 Tydal 项目融资：引文自己写明可转债、可交换债、公司优先票据的，`not-project-financing`；写明 Tydal 或项目融资的算；两样都没写的（"the notes"），只有整份披露没提公司债时才算，否则说不清是哪一笔，`debt-unclear`。实际利率由同一份披露里都已确认的条款算，任何一项待核实或作废，利率就不给（`derive.ts#rate`）。随市增发的键要写出 at-the-market 或 ATM，增发的键要写出增发、私募、可转债、招股书之类。锁定场景 `facts-rates` 的引文是"Notes A: ..."，全文没有公司债，照旧确认。
17. **有符号金额**：引文里的数先解析成有符号数再比。括号、负号一律是负数；`sign: "signed"` 的键（经营现金流、递延收入变动、毛利、AI 云毛利、Tydal 应收增加额）再看这个键的负数字眼（现金 used in、outflow；毛利 loss；变动 decrease），和流入字眼（provided by、generated、inflow）同时出现的说不清方向，不认；`magnitude` 的键（费用、资本开支、利息、维护支出）只比大小；其余的只认写出来的括号和负号。大小对、符号不对记 `sign-mismatch`。表格里的数本来就带符号，照旧。
18. **增发分类**：`large_low_offering` 只在两种情况下是"有"：一季随市增发净筹确认超过 1 亿美元；或引文写明公开增发、包销增发、登记直接发行（registered direct offering）或可转债。`other_offering`（R3 的其他增发）单独判断、单独记；它只在自己已确认的引文写明上面这几类时才顺带算"有"，普通股私募不升级。登记直接发行按公开增发算：它是按证券法登记、从储架上发的，可撤回（`keys.ts` 的 `LARGE_OFFERING`）。
19. **重算一致性**：每次写事实（含一轮结束时的那次），同一个事务、同一把写锁里核对本任务（`produced_by = facts.extract`）写过的全部推算行，不只这一份披露的：这次没再算出来的作废（`input-gone`），W-07 不再送出旧值。场景预置的行不动。
20. **复用读成的输出**：一家读成、另一家这一轮没读成时，读成的输出连同原文哈希记在那一次调用的 `model_calls.usage` 里（键 `reuse`，用量数字照旧放在顶层）；下一轮同一哈希直接复用（重新按格式校验、重新对当前原文核对），不再花这一家的次数，也不会因次数用满把读成的一方当作"没读成"。原文换了一版不复用。地基的 `model_calls` 没有存输出的列、`db/` 是受保护路径，所以先借 `usage`；见"需要地基变更"。
21. **失败调用的已知用量**（F8）：地基 W-17 的失败结果不带用量，截断、格式不符这类其实已计费的调用，费用按不明处理，最坏预留（0.15 美元）不释放，照样占本月额度，可能比实际早停读。这是保守的一边，板块内不放宽；见"需要地基变更"。

## 需要地基变更

- **（F8）W-17 的失败结果保留已知用量**：`src/lib/adapters/llm/parse.ts#parseClaudeMessage` 在 `stop_reason` 不是 `end_turn`、拒答、格式不符时，响应里其实有 `usage`，但 `LlmResult` 的失败分支不带它。请地基给失败分支加 `usage: Usage | null`（只在 HTTP 200 且能读出用量时有值）。之后 `facts` 的 `calls.ts#settlement` 对有用量的失败按 `claudeCostUsd(usage)` 结算，用量不明的照旧保留最坏预留。例：HTTP 200、`stop_reason: max_tokens`、输入 4000、输出 300，应结算 0.027500 美元，现在 `cost_usd` 为空，占着 0.150000 美元。在这之前 `facts` 照第 21 条保守处理。
- **（F7）`model_calls` 加存输出的列**：请地基加 `source_hash text` 与 `output jsonb`（或单独一张按原文哈希存读成输出的表），`facts` 把第 20 条的 `usage.reuse` 挪过去；`usage` 回到只记用量。迁移在 `db/`，是受保护路径，本板块不加。
- `docs/wiring.md`"事实键"补登记第 7 条的键，以及第 15–18 条的核对口径（主体、期次、肯否、符号、增发分类）。
- 已解决（不再是卡点）：r13-F2 要求的 `ci.yml` 点名 `src/features/facts/budget.test.ts`，已由 `main` 的 8af160a 加上，经 #81（31fbc21）同步进 `integration`，本分支在 42a8787 同步。

## 交付判定

- **r13-F2 已解决**：`ci.yml` 的点名已经从 `main` 同步进来（见上节"已解决"），不再需要维护者决定，也不要按旧的恢复条件去跑 `ledger.sh redo`。
- **并发用例的实跑记录**：PR #78 头提交 42a8787 上 CI 的 `verify` 作业为 SUCCESS（审查材料第 2 节，运行 53102893606、作业 164439612141）。这个作业里"权限测试与双连接并发测试（PostgreSQL 服务容器）"一步设了 `TEST_POSTGRES_URL` 并点名 `budget.test.ts`；它的 `describe.skipIf(!URL)` 在设了地址时不跳过，"第二个等第一个提交、随后被拒"与"去掉锁两个都预留成功"两条都得通过，作业才绿。本机 `gh` 没有登录，没有逐条读那一步的日志；本机没有 PostgreSQL，这两条照旧跳过。
- **返修 r1 之后**：本轮只改 `src/features/facts/**` 和本文件；新提交的 CI 结果以 PR 上的检查为准。

## 返修 r1：按类别检查过的确认路径

"确认"只有下面几条路能写出 `status = confirmed`，逐条对过第 15–21 条：

| 路径 | 写出的键 | 核对 | 结论 |
|---|---|---|---|
| `check.ts#reconcile` → 两家一致 | 全部模型键 | 两家各自过 `checkEntry`（引文、期间、有符号数值、`claimProblem` 的主体期次肯否、浮动利率），任一家有问题就 `void`；一致后财务行再和表格核对 | 已改：F1 肯否期次、F2 符号、F4 主体都在这里挡住；PGlite 回归 F1、F2、F4 |
| `check.ts#reconcile` → 证据不足 | 放不下的段落提到的键 | 已确认的 `false` 降为 `pending`；`true` 保留；没结论的否决键记 `pending` | 已改（F3）：原来已有的 `false` 会盖过裁剪标记；PGlite 回归 F3 |
| `check.ts#offeringRule` | `large_low_offering` | 只认已确认的季度随市增发净筹超过 1 亿美元，或已确认、引文写明公开增发或可转债的 `other_offering`；其他增发或随市增发净筹没确认时，"没有"降为待核实 | 已改（F5）：普通股私募不再升级；PGlite 回归 F5 |
| `check.ts#unreadFacts` | 提到的键与四个否决键 | 只写 `pending` | 不会确认；否决键扩到四个 |
| `derive.ts`（流动比率、剔除预付款、现金流改善、现金够一年、营收或毛利率、AI 云两季、租金实收、股本同比、一年前股数、实际利率） | 推算键 | 输入都得是已确认的行；有一个待核实就待核实、有一个作废就作废、缺就不写；利率只用同一份披露里都已确认、都过了项目融资主体核对的条款 | 规则不变；输入已经过第 15–18 条，所以推算不会用到错主体、错符号的数 |
| `store.ts#persist` | 推算键 | 同一事务、同一把写锁里重算，本任务写过、这次没再算出的推算行作废 | 已改（F6）：原来只作废这份披露自己的行；PGlite 回归 F6 |
| `calls.ts#readWith` 复用 | 不直接写事实 | 复用的输出照样进 `reconcile`，对当前原文重新核对；只认同一原文哈希 | 已改（F7）；PGlite 回归 F7 |
| `calls.ts#settlement` | 不写事实，管额度 | 失败时用量不明，保留最坏预留 | 保守，不改（F8），地基变更见上 |

纯函数回归（`units.test.ts`"确认事实的统一核对"）逐条跑审查回执 F1–F5 的复现输入。这些新用例在改之前的代码上都失败，改之后都通过。

## 其他风险

- **披露缺证时先锋仓条件按不满足**。问卷 Q7 的已定答案和计划 1.1、4.3 已规定：确认须有原文引文，拿不准时不买。沿用当前处理，只有披露明确支持时才记录 `false`。如果长期没有足够引文，先锋仓条件可能一直不满足。把“60 个交易日的披露读完且未见增发”视作确认属于另行修改计划的事项，本轮无需就现有规则征询。
- 找一年前股数依赖 `disclosures` 取回旧文件；它现在只看 EDGAR 的 `recent` 清单（disclosures 决策 12），更早的要到 F2。
- 长财报的引用较多，2000 token 的输出上限可能不够；F2 用真实披露核对，不够就改 `parse.ts` 的常量。
- 第 15–17 条的字眼表只会让确认更少：真实披露里引文没写 Tydal、写了"not including"这类词、或同一份里提到可转债时，本该确认的事实会作废，条件按不满足。F2 用真实披露看作废的原因分布，需要时放宽字眼表（放宽要另经审查）。提示词已要求引文写出主体、保留负号。
- 单份披露每家最多 3 次是按编号算的，不按原文版本：原文换版时如果这一家已用满 3 次，新版本读不成，按"没读成"记待核实（PGlite 回归 F7 的最后一段）。这是 plan 4.3 的上限本身，本轮不改。

## 进度

- 返修 r1（2027-01-01）：F1–F8 按类别改完，F10 更新；F9 是测试报告的建议，不在本板块可写范围。

- 第 1 阶段（已完成）：任务、取数、核对、推算和额度；`facts.test.ts` 在 PGlite 上重放 9 条锁定场景，另有限频、跳过、重读、`trading-full-chain` 取数一步。
- 第 2 阶段（已完成）：边界单测 `units.test.ts`、额度单测 `budget.test.ts`；验收开关。
- 已通过：`typecheck`、`acceptance`、`build`、facts 全部单测，以及 `src/lib/debug`、`runner`、`testing`、`contracts`、`src/runner`、`e2e/support` 的单测；`lint` 和密钥扫描只跑了本板块的文件。
- 第 3 阶段（搁置，等地基变更）：全量 `verify` 1832 条通过、1 条失败，就是上面必须项的 r13-F2；没有改测试、守卫或代码。
- 之后：工作流跑全量 `verify`；锁定 e2e 由 CI 在桌面、手机两个视口跑，本地没有跑。
- 没有实跑：`budget.test.ts` 里两条连接的并发与对照（本机没有 PostgreSQL，已跳过）。

## 人工单（已结：r13-F2 的点名已同步进来，以下留作记录）

- 类别：B（改护栏，`main-maintenance`）；高保障档，审查通过后由你合并
- 待决定事项：同不同意在自动检查的清单（`.github/workflows/ci.yml`）里加一个测试文件名，让“两份披露同时读，也不会一起超出每月 10 美元”这条测试真正跑起来？选项：★ 同意，本批修好接着验收；或推迟 `facts` 到下一批，先做别的
- 推荐：★ 同意。只加 `src/features/facts/budget.test.ts` 一个文件名，不放松任何检查；另开 PR 合进 `main`，再同步进 `integration`
- 证据：`local/logs/verify.log` 第 501–517 行：1832 条通过、1 条失败（r13-F2，报的就是这个文件没被点名），单独重跑结果相同。并发用例本身还没实跑过，要等 CI 第一次跑
- 最迟决定时间：2027-01-01 18:00 UTC
- 暂缓时继续项：`rules` 照常做，它不依赖 `facts`；`facts` 的代码留在 `module/facts`。`trading` 和 `watch` 进生产要等 `facts`
- 恢复条件：这一行已合进 `main` 并同步进 `integration`；停提交服务后运行 `bash .ai/bin/ledger.sh redo facts --reason "ci.yml 已点名"`（过了最迟时间再加 `--extend-hours`），从归档标签取回现有代码，`verify` 与 CI 的并发用例全绿
- 撤销办法：合并前关掉那个 PR 即可；合并后另开 PR 删掉这个文件名，但要先有别的经审查的并发测试接线，否则 r13-F2 会再变红
