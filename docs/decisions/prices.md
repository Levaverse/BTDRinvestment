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
- CI（PR #49，头 36ed50e）：`verify`、`guard`、`secrets` 绿；`browser`（预览 e2e，运行 52935251892）红——六条 prices 锁定验收在桌面、手机都读不到任何 `price_readings` 行（`expected length 1, received 0`、`received undefined`），本地 PGlite 上同样的六个场景全绿。
- 卡点：PR 头 `36ed50e` 的 `preview slots request` 被跳过，预览 e2e 的 `slot` 作业也跳过全部槽位步骤。`EXPECTED_PREVIEW_SLOT`、`EXPECTED_PREVIEW_GENERATION` 为空，浏览器在共享库模式下进入验收。共享库未应用本板块迁移是目前的判断，尚未直接查验远端表目录。计划 3.2 和第 7 节要求派发 prices 前由发起人开启并验证预览槽位。
- 下一步：发起人按手册附录 B.6 开启并验证预览槽位，再为 PR #49 触发新的预览验收。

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

## 人工单

- 类别：C 基础设施（发起人配置，手册 3.1c）。要做的是改 GitHub 仓库变量、Vercel 和预览测试库，本会话没有这些权限。授权清单不允许开发会话改仓库设置，计划 3.2 也把建库和开关交给发起人。不涉及花钱、生产或资金。
- 待决定事项：现在为预览开启独立的测试库槽位（`PREVIEW_SCHEMA_MODE=slots`），让 PR #49 的预览应用本板块迁移后重跑锁定验收？还是暂缓行情板块的交付？
- 推荐：★ 按手册附录 B.6 开启预览槽位。先核对角色隔离和 Vercel 侧隔离，再设 GitHub Actions 变量 `PREVIEW_SCHEMA_MODE=slots`，用一个受控 PR 验证。然后给 PR #49 触发新的槽位申请和预览部署，`preview slots apply` 会在槽位里应用 `20261231070000_prices_tables.sql`，之后跑锁定验收。代码不用改。
- 证据：PR #49 头 `36ed50e` 上，`verify`、`guard`、`secrets` 都是绿的。运行 52935208901 的 `request` 作业被跳过，运行 52935251892（e2e/browser）的 `slot` 作业也跳过了全部槽位步骤，`EXPECTED_PREVIEW_SLOT`、`EXPECTED_PREVIEW_GENERATION` 为空。六条锁定用例在桌面和手机各跑一遍，12 次都在读回 `price_readings` 时失败（`expected length 1, received 0`）。同样六个场景在本地 PGlite 上全部通过。`classify-failure.mjs --show 49 36ed50e…` 给出的分类是 `content`（`no-match`），不属于 infra-。读仓库变量时 GitHub 返回 HTTP 403，所以变量的当前值没有核实；共享库没有本板块的表是推断，没有直接查远端表目录。`local/judge/prices/` 下没有 stop.md。
- 最迟决定时间：2027-01-01 09:00 UTC（搁置满 24 小时，到 PR 老化提醒）。过了这个时间仍没有决定，就按暂缓处理，本板块挪到下一批。
- 暂缓时继续项：PR #49 和分支 `module/prices` 原样保留，代码和审查第 1 轮的修复（F1–F5）都已提交。依赖行情数据的板块按计划等待，不跳过。不依赖行情的板块照常交付。本会话不再改代码。
- 恢复条件：同一个 PR 头上有成功的 `preview-schema` 状态；预览 `/api/health` 报的槽位和代际与这个状态一致，`sharedDatabaseVars` 为 `[]`；六条锁定用例在桌面和手机共 12 次全部通过。之后对同一提交做独立审查，再完成其余交付检查，用 `ledger.sh` 续做（手册 3.5.3）。
- 撤销办法：按手册附录 B.6 的「关掉」步骤，把 GitHub 变量 `PREVIEW_SCHEMA_MODE` 删掉或改回原值，并撤掉 Vercel 侧的槽位配置。本板块的代码和迁移不受影响。
