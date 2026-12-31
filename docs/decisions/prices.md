# prices 决策记录

## 进度

- 第 7 次尝试：沿用第 6 次（`archive/e3pilot/prices/attempt-6`）的板块代码。第 6 次搁置的原因——`stage0-workflows.test.ts` 与 #46 的 e2e.yml 不一致——已由地基修订 #45（599f30a）修好，本分支基于它，无需地基变更。
- 已完成：
  - 迁移 `db/migrations/20261231070000_prices_tables.sql`：`price_bars`、`price_readings`，列不少于 `src/lib/contracts/price-reading.ts` 开头列的最少集合；唯一键 `(scope, source, trading_day)`、`(scope, trading_day)`；开行级权限，策略写法同地基（看 `scope` 与 `current_user`，带 `<表>_scope_fixed`）。
  - 行类型 `src/features/prices/db-types.ts`（zod），写入前校验。
  - 指标与信号 `src/features/prices/indicators.ts`（纯函数）；任务 `prices.daily`（`src/features/prices/daily.ts`，登记在 `jobs.ts`）。
  - 单测：`indicators.test.ts`；`daily.test.ts` 用调试入口的 `runScenario` 在 PGlite 上实跑六个锁定场景（含全部变体与多步），断言与 `e2e/acceptance/prices.spec.ts` 逐条对应。
- 审查第 1 轮（dd13fdf，codex）F1–F5 已修：
  - F1：`e2e/acceptance/delivered/prices.json` 改为 `true`（守卫允许本板块把自己的开关从 false 改为 true，AGENTS.md 第 4 节）；双视口 12 次实跑由 CI 在新头上跑。
  - F2：周期收盘按交易日历认收盘日，缺数为空（决定 11）。F3：漏跑的交易日计入连续不可用（决定 12）。F4：单源修订历史、另一源失败时推迟改写与重算（决定 13）。F5：停买时入队 auto-pause（决定 14）。
  - 回归用例：`src/features/prices/daily-edges.test.ts`（F2–F5 各一条，另有"第一条读数之前不算缺数"）、`indicators.test.ts` 加一条。
- 通过：`vitest run src/features/prices`（含六个锁定场景）、`pnpm typecheck`、`eslint src/features/prices`；审查给的 F2–F5 四条复现命令均退出 0。
- 下一步：CI 在新头上跑 `pnpm verify` 和预览桌面、手机两个视口的 prices 锁定验收。
- 卡点：无。

## 需要地基变更

- 无。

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
11. **周期收盘按交易日历认**（审查 F2）：周、月的收盘取交易日历上这个周期最后一个交易日的收盘；那天缺数时这个周期的收盘为空，不拿前一天顶替，用到它的指标为空、信号按不满足。内置日历开始（2026-01-01）之前的日子按有数据的日子算。
12. **漏跑算不可用**（审查 F3）：连续不可用天数按交易日历逐日往回数，本范围第一条读数之后、没有读数的交易日也算不可用；第一条读数之前的日子不算（任务还没开始跑）。去重仍按这一段的第一天。
13. **单源修订历史时另一源失败**（审查 F4）：这次有一源没取到，就不改写复权价变了的历史日线（新日子照写），也不重算历史读数；两源都取到的那次，库里旧口径与新取回的不一致，照决定 8 改写并重算。
14. **停买通知**（审查 F5）：停买成功时在同一事务里经 W-04 `enqueueAt` 入队一封 `auto-pause`（立即，收件人发起人），事件键就是停买原因 `prices-unusable-3d:<第一天>`，参数只有原因、档、第一天、读数日、天数；重跑不重复入队。
