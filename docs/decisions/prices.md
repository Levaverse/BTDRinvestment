# prices 决策记录

## 进度

- 已完成：
  - 迁移 `db/migrations/20261231070000_prices_tables.sql`：`price_bars`、`price_readings`，列不少于 `src/lib/contracts/price-reading.ts` 开头列的最少集合；唯一键 `(scope, source, trading_day)`、`(scope, trading_day)`；开行级权限，策略写法同地基（看 `scope` 与 `current_user`，带 `<表>_scope_fixed`）。
  - 行类型 `src/features/prices/db-types.ts`（zod），写入前校验。
  - 指标与信号 `src/features/prices/indicators.ts`（纯函数）；任务 `prices.daily`（`src/features/prices/daily.ts`，登记在 `jobs.ts`）。
  - 单测：`src/features/prices/indicators.test.ts`；`src/features/prices/daily.test.ts` 用调试入口的 `runScenario` 在 PGlite 上实跑六个锁定场景（含全部变体与多步），断言与 `e2e/acceptance/prices.spec.ts` 逐条对应。
- 通过：`vitest run src/features/prices src/lib/db src/lib/testing src/lib/debug src/lib/contracts src/lib/runner`（863 通过）、`pnpm typecheck`、`eslint src/features/prices`、`pnpm acceptance`。
- 下一步：等地基修好 `stage0-workflows.test.ts` 与 e2e.yml 的不一致（见"需要地基变更"）后重跑 `pnpm verify`；预览上双视口实跑锁定验收。prices 自己的用例在合并后仍全部通过（verify 只红这一条）。
- 卡点：`e2e/acceptance/delivered/prices.json` 在受保护路径 `e2e/acceptance/**`，不在本板块的可写路径里，这次没改（仍为 `false`）；按 AGENTS.md 第 4 节，验收在预览通过后由有权限的一方改为 `true`。

## 需要地基变更

- **合入 `origin/integration`（503b3cc）后 `pnpm verify` 红，与 prices 无关**：`979926d`（#46）把 `.github/workflows/e2e.yml` 的 SLOT_CHECK 改成"提交上没有 `preview-schema` 状态就退出 1"（r17-F2），但 `src/lib/testing/stage0-workflows.test.ts:337-341`（"F1 提交上没有 preview-schema 状态…：成功，不写预期值"）仍断言退出 0。合并前 verify 全绿；这个用例单独跑在本分支（= integration 的这两份文件，无差异）上同样失败。两份文件都是受保护路径、不在本板块可写范围，不改。
  - 建议的最小补丁（由地基或维护者在 `integration`/`main` 上改）：把该用例改成断言 `{ status: 1, out: "" }`（没有状态时失败、不写预期值），与 r17-F2 的新行为一致；别人发的 `preview-schema` 状态那一行同理。
  - 本板块搁置在这一处，等地基修好后重跑 verify。

## 决定（AI 代决，均可撤回，只影响计算口径）

1. **读数日**：美东今天是交易日且已过收盘时刻就是今天，否则是上一个交易日。排程 `due()` 为交易日美东 20:30 之后（plan 1.4）；同一交易日重跑按 `(scope, trading_day)` upsert，结果一样。
2. **价格口径**：两源都用复权收盘（Tiingo `adjClose`、Alpaca `adjustment=all` 的 `c`）；`close_primary`、`close_secondary` 写复权价，`price_bars.close` 另存 Tiingo 的原价备查。指标只用主源 Tiingo 的复权历史算。
3. **两源不一致**：`|主 − 备| / 主 × 100 > rules.thresholds.pricesMismatchMaxPct`（0.5）即不可用，原因 `sources-mismatch-<百分比>pct`。
4. **不可用**：任一源读取失败、当天缺数或收盘价不大于 0（适配器已滤掉）、两源不一致——标 `usable = false`、写原因、指标与信号为空或假，收盘价只写当天真的拿到的值，不用旧数据顶替。有一源读取失败时任务记 `failed`（原因写来源和简短原因），读数照样写下。
5. **历史不够**：某个指标算不出来时为空、依赖它的信号为假，读数本身仍可用（`prices-weekly-breakout` 只有 2026-06 起的历史，没有 10 个月均线，周线信号照算）。
6. **指标**（plan 2.3）：13 周高点 = 此前 13 周（不含本周）周收盘最高；10 周均线 = 含本周的最近 10 个周收盘平均；10 个月均线 = 含本月的最近 10 个月末收盘平均（本周、本月按截至读数日的收盘）。周按周一归周。
7. **信号只看已收完的周期**：周线信号 = 最近一个收完的周 W 收在 W 的 10 周均线之上，且 W 的前一周收盘高于它之前 13 周的最高；在 W 收完之后直到下一周收完前保持。月线信号 = 最近一个收完的月末收盘高于当时的 10 个月均线。是否收完由交易日历判断（下一个交易日在不在同一周、同一月）。突破点：周线取那个 13 周高点，月线取当时的均线，两者都有取较低的，都没有为空。
8. **拆合股**：本次取回的复权价与库里同一来源同一天的不一致，就按新口径 upsert 全部 `price_bars`，并按新口径重算这段时间里已有的每条读数（只 upsert，不删行，`prod_worker` 本来也不能删）。
9. **连续缺数停买**：读数日往前数，连续不可用的读数（没有读数的那天算断开）达到 `rules.thresholds.missingDataPauseTradingDays`（3）个交易日，经 `transition` 停买（只升级不降级）；原因 `prices-unusable-3d:<这一段第一天>`，同一段只停一次，重跑不再记第二条。两源不一致也算不可用（"读不到关键数据"按保守口径）。
10. **取数范围**：读数日往前 450 个自然日，够 13 周高点和 10 个月均线。
