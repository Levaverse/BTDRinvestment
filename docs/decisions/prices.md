# prices 决策记录

板块：`prices`（plan 4.1，行情与指标，带迁移的试点）。

## AI 代决（都可撤回、只影响算法口径，不涉及资金、生产或"必须你"清单）

1. **读数日与排程**：`prices.daily` 在交易日美东 20:30 之后到点（plan 1.4）；读数日是美东当天（已过收盘时刻，半日市按 13:00）否则上一个交易日。任务可重复运行，同一交易日只改写那一条。
2. **取数范围**：两源各取读数日往前 450 个日历日（够 10 个月末与突破周之前 13 周），只留读数日及以前的日线。
3. **用哪个价**：两源都用复权收盘价（Tiingo `adjClose`、Alpaca `adjustment=all` 的 `c`）；`close_primary`、`close_secondary` 存复权价，`price_bars.close` 另存原始收盘价。指标只按主源（Tiingo）算。
4. **两源不一致**：`|主 − 次| / 主 > 0.5%` 判"无法判断"，原因 `source-mismatch`。
5. **周、月**：周按 ISO 周分组，周收盘是这周最后一个有数的交易日；月同理。13 周高点不含本周；10 周、10 个月均线含本周、本月（与 `prices:indicators` 的手算口径一致）。
6. **信号按"最近走完的一周（一个月）"判断**：读数日是本周最后一个交易日（按交易日历）时就是本周，否则是上一周；周中不拿没走完的一周去确认。月线同理。突破点：周线取被突破的 13 周高点，月线取当时的 10 个月均线，两个都有时取较低的，都没有时为空。
7. **"无法判断"的读数**：不算指标、不带信号（指标列为空），写明原因（`primary-…`、`secondary-…`、`primary-missing-day`、`secondary-missing-day`、`source-mismatch`）；有的收盘价照实记，缺的为空，不用旧数据顶替。
8. **拆合股**：每次运行把这段日线按来源、交易日改写成这次的复权口径；只要库里已有的某天复权价和这次不同，就把这段里已有读数的交易日按新口径整体重算（同一天仍只有一条）。
9. **连续 3 个交易日停买**：从读数日往前数连续"无法判断"的读数（没有读数的那天算断开），满 3 天经 `transition` 停买（`actor: auto`，flag `prices-unavailable`，basis 是这一段的第一天），并经 `enqueueAt` 发一封 `auto-pause` 即时通知（事件键 `prices.pause:<第一天>`）。同一段只停一次；发起人恢复时这段被记为已知晓，之后同一段不再停，出现新的一段才再停。
10. **验收开关**：做完时按手册第 10 步只把 `e2e/acceptance/delivered/prices.json` 改为 `true`（任务卡的可写路径没列它，手册与 AGENTS.md 第 4 节要求由板块开启）。

## 需要地基变更

无。

## 进度

- 阶段 1（完成）：迁移 `db/migrations/20261231120000_prices_tables.sql`（`price_bars`、`price_readings`，行级权限照地基写法，过 `safeMigration` 追加式白名单）；`db-types.ts`（zod 行类型）、`indicators.ts`（纯函数）、`daily.ts`（任务）、`jobs.ts`（登记 `prices.daily`）。
- 阶段 2（完成）：`e2e/acceptance/delivered/prices.json` 改为 `true`。
- 已通过：`src/features/prices/daily.test.ts`（PGlite 照 6 个锁定场景，11 条）；typecheck、lint、`pnpm acceptance`；受迁移影响的地基测试（`src/lib/testing`、`debug`、`contracts`、`runner`、`db`、`src/runner`、`e2e/support`）全过。
- 下一步：工作流跑全量 `pnpm verify`；锁定验收（桌面、手机两个视口）由 CI 在预览上跑。
