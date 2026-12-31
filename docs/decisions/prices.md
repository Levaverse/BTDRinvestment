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
  - 最小补丁放在独立的地基修订 PR。更新第 337 行用例标题和前面的说明，明确它覆盖已判定需要槽位的预览。保留两条断言，分别验证缺少 `preview-schema` 和状态来源不可信时均返回 `{ status: 1, out: "" }`。已有 `required=false` 用例继续覆盖免领槽位的预览。
  - 本步骤用 Mock 联跑地基测试和 prices 单测，结果为 49 通过、1 跳过、1 失败。第 339 行复现预期 0、实际 1；prices 的两个测试文件均通过。与当前远端 `integration` 的对应两份文件一致。本工作树无独立审查回执。

### 本轮判定

- 判定 `must_human`，手册 §3.1c 的 B 类地基修订。维护者可以直接按推荐安排修复。当前为高保障档，需要维护者安排独立 PR，并在另一模型家族按严格清单审查通过后放行。修正检查的预期值需要改受保护的共享测试，超出 prices 的授权。
- 推荐维护者按计划 §7 安排地基维护。修订进入 `integration` 且可信基线恢复后，重提 prices，跑 `pnpm verify` 和预览桌面、手机锁定验收。
- 若暂缓维护，保留本分支与现有检查结果，推迟依赖 prices 的交付。维护 PR 放行前可撤回。若合入后发现问题，按同一维护流程修订或撤回测试补丁，并在可信基线重新通过后恢复板块交付。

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

## 人工单

- 类别：B（要更严清单的地基修订，`foundation-repair` / `main-maintenance`，手册 §3.1c；高保障档，审查通过后由维护者放行）
- 待决定事项：是否另开地基维护 PR，修正 `src/lib/testing/stage0-workflows.test.ts:337-341` 的 F1 用例，使它和 `979926d`（#46，r17-F2）改过的 `.github/workflows/e2e.yml` 一致：提交上没有 `preview-schema` 状态时，预期从"退出 0"改为 `{ status: 1, out: "" }`。两份文件都是受保护路径，prices 无权修改。
- 推荐：★ 批准另开独立地基维护 PR，按上文"需要地基变更"的最小补丁修改（只改这条用例的标题、说明和预期值，保留两条断言，`required=false` 用例不动）。由另一模型家族按 `.ai/prompts/strict-review.md` 审查，通过后维护者点合并进 `main` 和 `integration`，然后重提 prices。不推荐回退 #46 的 e2e.yml，因为回退会重新放行写入型验收误连共享测试库。
- 证据：本分支与 `origin/integration`（17d68b6）里这两份文件没有差异。Mock 联跑地基测试和 prices 单测：49 通过、1 跳过、1 失败，失败的是第 339 行，预期 0、实际 1。合并 integration（503b3cc）之前 `pnpm verify` 全绿。prices 自己的用例（863 通过）、typecheck、lint、acceptance、secrets 都是绿的。`classify-failure.mjs --show 43 <HEAD>` 输出 `none`，说明不是基础设施红。没有 judge 的 stop.md。
- 最迟决定时间：2027-01-02 00:00 UTC（本批收尾前）。过时未决定，就按"暂缓"处理，prices 推到下一批。
- 暂缓时继续项：保留 `module/prices` 分支、工作树和现有检查结果，代码不再改动。与 prices 无依赖的板块照常进行，依赖 prices 读数的板块等待，不跳过。
- 恢复条件：修订已合进 `integration`，并且 `stage0-workflows.test.ts` 在可信基线上为绿。之后用 `ledger.sh` 续做 prices：同步 integration，跑 `pnpm verify` 全绿，在预览上用桌面、手机两个视口实跑 prices 锁定验收，再由有权限的一方把 `e2e/acceptance/delivered/prices.json` 改为 `true`。
- 撤销办法：维护 PR 合并前关闭即可撤回，什么也没改。合并后发现问题，就按同一 B 类维护流程另开 PR 改回或修订这条用例，在可信基线重新通过后再恢复板块交付。prices 分支本身不需要回滚。
