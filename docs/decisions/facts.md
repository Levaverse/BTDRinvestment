# facts 决策记录

板块：`facts`（plan 4.3，取数与读条款）。任务：`facts.extract`（`src/features/facts/jobs.ts`）。不建表、不加迁移，只写地基已建的 `facts`、`model_calls`，经 W-07 写取数凭据、经 W-04 写通知。

## AI 代决（都可撤回、只影响测试环境与取数口径，不涉及资金、生产或"必须你"清单）

1. **排程**：交易日美东 08:00、12:00、16:30、20:00（plan 1.4），同一轮里排在扫描之后。一轮开始读新披露最多 10 分钟，剩下的下一轮接着读，不让积压占住 runner。
2. **先 Codex 后 Claude**：Codex 不按量计费，它读不成就不花 Claude 的额度。Claude 额度不够一次调用时两家都不发，免得白用掉 Codex 的 3 次。
3. **读哪些**：只读 550 天内发布的（最远要用一年前同期的股数，加回看 31 天和发布滞后）；股东与内部人申报（3、4、5、144、13D/G）和程序性往来（CORRESP、UPLOAD、EFFECT、CERT）不含公司事实。这两类直接记"取完数"，不送模型。撤回：`extract.ts` 的 `READ_WITHIN_DAYS`、`NO_FACT_FORMS`。
4. **状态口径**：两家的值不同、或只有一家说有，记 `pending`；值相同但引用找不到、只有数字和单位、期间或数值对不上，记 `void`；用满 3 次没读成，原文里提到的键记 `pending`（算取完数，凭据 `done = true`）。分项与合计对不上记 `void`，和表格同名行不符记 `pending`。`pending`、`void` 都不存值和引用，只存原因代码。两家不一致不重读：重读只给"没读成"的。
5. **两家都没提到的键不写**，规则按"缺项"不满足。模型可以整条省略没提到的键（输出上限 2000 token，全列会截断）；每条记录的六个字段仍必填、允许 `null`。
6. **长文**：提示词上限 20000（按字节估，地基常量）。放不下时只送提到相关键的段落，表格行带表头。有相关段落放不下、又没读出结论时，`large_low_offering`、`financing_terms_changed` 记 `pending`，不当作"没有"。
7. **另存的原始事实键**：推算 plan 2.3 的条件需要接线表没登记的输入，也写进 `facts`，带引用和编号：`revenue_usd`、`gross_profit_usd`、`ai_cloud_gross_profit_usd`、`unrestricted_cash_usd`、`capex_usd`、`digital_asset_proceeds_usd`、`tydal_rent_income_usd`、`tydal_rent_received`、`tydal_rent_receivable_increase_usd`。`rules` 不读它们。
8. **连续两季环比**：每一次环比只用同一份业绩稿里的两列；上一次环比用上一季那份稿子自己的两列。不拿旧稿的数和新稿的数直接比（CR-007 的准则变更）。
9. **"经营现金流转正"用原始经营现金流**，不剔除客户预付款：plan 2.3 只对"实质改善"写了剔除。
10. **取位往不利方向**：流动比率向下、股本同比向上，各留 4 位，不把 0.99996 写成 1、把 15.00001% 写成 15%。
11. **利率凑不齐就不给**：给了发行价、费用或净额却缺本金或到期日的，作废，不拿"票面加 1"顶替（会算低）。发行日没有单独的键，用披露发布日起算期数。浮动利率只写了基准加点、没写出总利率的，作废。全文没提 Tydal、挪威或项目融资的可转债，条款不算项目融资利率。
12. **48 小时通知**：按披露各一次（`facts.overdue:<编号>`），`pending` 持续期间首次出现时刻不变。额度用完每月一次（`facts.budget:<月>`）。Codex 用满 3 次没读成每天最多提醒一次，因为它额度用尽的样子还没见过（OA-07 待验）。
13. **费用结算**：服务端明确拒收（限频、额度、请求错误、过载）按 0 结算；超时、断网、拒答、截断、格式不符费用不明，预留不释放。
14. **验收开关**：按 `prices`、`disclosures` 的先例把 `e2e/acceptance/delivered/facts.json` 改为 `true`（任务卡的可写路径没列它，`AGENTS.md` 第 4 节要求改）。

## 需要地基变更

- **必须项，挡住 `pnpm verify`**：`.github/workflows/ci.yml`"权限测试与双连接并发测试"那一步的 `vitest run` 要点名 `src/features/facts/budget.test.ts`。
  - 原因：`docs/wiring.md` G2-g6-04 要求 `facts` 交付时带两条连接的并发单测（`TEST_POSTGRES_URL`）；`src/lib/db/run-gate-concurrency.test.ts` 的 r13-F2 又要求每个这样的测试文件都在 `ci.yml` 点名。两条都对，但 `ci.yml` 在 `.github/` 下，是受保护路径，本板块不能改。
  - 最小补丁（只加一个文件名）：在该步命令的 `src/lib/testing/command-thread.test.ts` 后面、`--no-file-parallelism` 前面加 ` src/features/facts/budget.test.ts`。`.github/` 只能先改 `main`（类别 `main-maintenance`，手册 F2“要改护栏”一行），再经 `main` 同步带进 `integration`；之后本分支要同步（`overlap.mjs` 会因受保护文件变动报 `sync-needed`），重跑 `verify`，并确认 CI 的 PostgreSQL 步骤里并发与无锁对照两条都实际执行且通过。
  - 没有采用的做法：删掉并发单测，或改写环境变量的取法让守卫认不出来。前者少了契约要求的证明，后者是绕过守卫。
- `docs/wiring.md`"事实键"补登记第 7 条的键。

## 交付判定

- **结论**：`needs-human`，B 类（手册 3.1c）。代码和测试已写完，唯一的红是 `verify` 里的 r13-F2；修它要改受保护的 `.github/workflows/ci.yml`。本项目是高保障档（`docs/tier.md`），这类 PR 审查通过后由维护者合并；授权文件里没有例外。
- **已试过**：`fix` 步骤核对后没有改代码；`decide` 步骤单独重跑 r13-F2，同样报 `src/features/facts/budget.test.ts: expected false to be true`，不是偶发。本分支还没有 PR，也没有 `local/judge/*/stop.md`；不是额度、槽位或网络问题。
- **要维护者定的**：同不同意在自动检查的清单里加一个测试文件名。它只多跑一个测试，不放松任何检查。
  - ★ 同意：另开一个只改这一行的 PR，由另一模型家族按严格清单审查，维护者合并，再同步进 `integration`，`facts` 接着验收。
  - 推迟 `facts` 到下一批：代码留在 `module/facts`。`rules` 不依赖 `facts`，照常做；`follow` 也不直接依赖它。`trading` 要等 `facts`，`watch` 进生产也要等（plan 1.3 的上线条件含 `facts`）。
- **合并后还可能红**：两条连接的并发用例从没实跑过（本机没设 `TEST_POSTGRES_URL`），第一次实跑就在 CI。若失败，按 `facts` 自己的代码问题修，不撤这一行。
- **续做的注意点**：`ledger.sh redo facts` 会从新分支重新开始，并把旧提交归档成标签 `archive/f1b2/facts/attempt-1`；新的一次要从这个标签取回现有代码，不要重写。

## 其他风险

- **披露缺证时先锋仓条件按不满足**。问卷 Q7 的已定答案和计划 1.1、4.3 已规定：确认须有原文引文，拿不准时不买。沿用当前处理，只有披露明确支持时才记录 `false`。如果长期没有足够引文，先锋仓条件可能一直不满足。把“60 个交易日的披露读完且未见增发”视作确认属于另行修改计划的事项，本轮无需就现有规则征询。
- 找一年前股数依赖 `disclosures` 取回旧文件；它现在只看 EDGAR 的 `recent` 清单（disclosures 决策 12），更早的要到 F2。
- 长财报的引用较多，2000 token 的输出上限可能不够；F2 用真实披露核对，不够就改 `parse.ts` 的常量。

## 进度

- 第 1 阶段（已完成）：任务、取数、核对、推算和额度；`facts.test.ts` 在 PGlite 上重放 9 条锁定场景，另有限频、跳过、重读、`trading-full-chain` 取数一步。
- 第 2 阶段（已完成）：边界单测 `units.test.ts`、额度单测 `budget.test.ts`；验收开关。
- 已通过：`typecheck`、`acceptance`、`build`、facts 全部单测，以及 `src/lib/debug`、`runner`、`testing`、`contracts`、`src/runner`、`e2e/support` 的单测；`lint` 和密钥扫描只跑了本板块的文件。
- 第 3 阶段（搁置，等地基变更）：全量 `verify` 1832 条通过、1 条失败，就是上面必须项的 r13-F2；没有改测试、守卫或代码。
- 之后：工作流跑全量 `verify`；锁定 e2e 由 CI 在桌面、手机两个视口跑，本地没有跑。
- 没有实跑：`budget.test.ts` 里两条连接的并发与对照（本机没有 PostgreSQL，已跳过）。

## 人工单

- 类别：B（改护栏，`main-maintenance`）；高保障档，审查通过后由你合并
- 待决定事项：同不同意在自动检查的清单（`.github/workflows/ci.yml`）里加一个测试文件名，让“两份披露同时读，也不会一起超出每月 10 美元”这条测试真正跑起来？选项：★ 同意，本批修好接着验收；或推迟 `facts` 到下一批，先做别的
- 推荐：★ 同意。只加 `src/features/facts/budget.test.ts` 一个文件名，不放松任何检查；另开 PR 合进 `main`，再同步进 `integration`
- 证据：`local/logs/verify.log` 第 501–517 行：1832 条通过、1 条失败（r13-F2，报的就是这个文件没被点名），单独重跑结果相同。并发用例本身还没实跑过，要等 CI 第一次跑
- 最迟决定时间：2027-01-01 18:00 UTC
- 暂缓时继续项：`rules` 照常做，它不依赖 `facts`；`facts` 的代码留在 `module/facts`。`trading` 和 `watch` 进生产要等 `facts`
- 恢复条件：这一行已合进 `main` 并同步进 `integration`；停提交服务后运行 `bash .ai/bin/ledger.sh redo facts --reason "ci.yml 已点名"`（过了最迟时间再加 `--extend-hours`），从归档标签取回现有代码，`verify` 与 CI 的并发用例全绿
- 撤销办法：合并前关掉那个 PR 即可；合并后另开 PR 删掉这个文件名，但要先有别的经审查的并发测试接线，否则 r13-F2 会再变红
