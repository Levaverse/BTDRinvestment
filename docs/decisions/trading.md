# trading 决策记录

板块：`trading`（plan 4.5、2.6 到 2.9）。任务：`trading.recover`、`trading.trial`、`trading.buy`、`trading.sell`、`trading.redeem-sell`、`trading.reconcile`，每一轮按这个顺序跑。

## 进度

- 已做：三段（账本与买入、异常与对账、试单与卖出与跟投）的任务代码和模块测试。没有迁移、没有界面改动。
- 通过的测试：`src/features/trading/scenarios.test.ts` 把锁定验收 `e2e/acceptance/trading.spec.ts` 原样放进 PGlite 跑，28 条里 27 条通过（`follow-chain` 靠测试里一处时间补正，见下），`full-chain` 跳过；另有一条分步跑的全链路用例通过。合计 28 过、1 跳过。
- `corepack pnpm verify` 全绿（2027-01-02）。
- 没做：`pnpm build`；真实浏览器 e2e（桌面、手机两个视口）没有跑成；`e2e/acceptance/delivered/trading.json` 仍是 `false`。
- 下一步：上游修复合入后，在登记的测试环境跑 `pnpm e2e e2e/acceptance/trading.spec.ts`，桌面和手机均通过后再改交付开关。

## 需要地基变更

两条锁定用例卡在上游，本板块的可写路径改不到。现有 W-05 行情读取与 W-36 网页提交契约已具备，缺的是一处场景行情输入和控制台的一处时钟写法。

1. **`trading:full-chain`**。计划 §2.2 用事件前收盘价算防追高上限。`rules` 查的是 2027-02-01 的行情读数。两家 Mock 行情源都有这天的日线，但场景只在 `decide` 步运行 `prices.daily`，生成的是 2027-02-02 的读数，`rules.decide` 因此给出 `no-buy`（`scout-1:chase-cap`）。建议在受保护的 `e2e/fixtures/scenarios/trading-full-chain.json` 开头加一步：时钟 `2027-02-02T01:30:00Z`（美东 2027-02-01 20:30），只跑 `prices.daily`。锁定用例不带步名运行全部步骤，spec 不用改。加步骤不属于锁定用例勘误，按地基修订（手册 3.1c B 类 `foundation-repair`）办。替代方案是让 `rules`、`prices` 排查能否在正常运行中补齐历史读数，再按原场景验收。撤回办法是删掉新增步骤，撤回后全链路要重新验证。本分支只验证过手工补入读数后的交易分段，新增步骤本身没跑过。
2. **`trading:follow-chain`**。网页用 `webSubmittedAt` 写 `commands.submitted_at`，而 `command_secrets.created_at` 用数据库 `now()`。`console.commands` 按场景的 2027-02-01 时钟清理存了超过 2 小时的动态码，`moved-in` 记为 `code-cleaned-up`，冻结本金只有 1000，验收要求 1500。建议另派 `console` 返修 `src/features/console/submit.ts#insertCommand`：两张表写同一时刻，场景时钟为空时仍由数据库取当前时间。表级插入授权已覆盖该列，不需要迁移。替代方案是只改本地夹具来诊断交易段，当前模块测试用的就是这个办法。返修经锁定验收验证后，移除 `scenarios.test.ts` 里的时间补正。该返修可单独撤回。

## AI 代决（可撤回，撤回办法都是改 `src/features/trading/` 里对应一处）

1. **期初余额**（`reconcile.ts#openingBalance`）：账本里还没有发起人这一行、从来没有订单、也没有已确认的跟投认领时，把子账户可用 USDC 减去别人账上的钱记为发起人可用。只做一次。之后发起人再往子账户加钱会在对账时判为账实不符并全停，目前没有登记追加入金的入口。
2. **对账容差与例外**（`account.ts#accountProblem`）：容差为每张有成交的订单 0.02 USDC（至少一份）。交易所比账本多出的部分只允许是未入账的卖出所得和已确认、还没计入的跟投款；少的部分只允许是最近一条账户快照记的未到账。
3. **这一轮记为买完**：只有档的金额或授权剩余不够最小一单时才记 `filled`；只是现金没到账的不记，等钱到了再买。
4. **确认卖出的分摊权重**：按卖之前账本里各人的股数，最大余数法；赎回卖出全部记给赎回人。
5. **跌破确认价 98% 后重提的建议**：有效期取规则里的决策有效交易日数。
6. **试单限价**：参考价 × 1.02，不套防追高上限（plan 2.6 第 6 项只对买入决策）。
7. **订单手续费**：记在这张单第一笔成交的分摊行上。
8. **模块测试直接导入锁定 spec**：只换夹具，断言不改。锁定 spec 或 `e2e/support/run.ts` 改了写法时这份测试要跟着改。

## 已知限制

- 成交查询接口不带订单号，靠"同一时间只有一张未了结订单"和订单成交股数对齐来归属成交；对不上时这一轮不记，超过 10 分钟全停。
- `rules.replay`、网页展示不在本板块。

## 人工单

- **类别**：手册 §3.1c B 类（`foundation-repair`，改受保护的场景夹具），属"必须你"⑥；另附一个 `console` 板块返修（本板块做不了）。停因码 `other`。
- **待决定事项**：是否安排两项独立返修：① `trading-full-chain.json` 开头加一步盘后 `prices.daily`（地基修订，本项目高保障档，审查通过后由你点合并）；② `console` 让动态码与指令写同一提交时刻。回复"照推荐"或"推迟到下一批"即可。
- **推荐**：★两项都安排。改动小，可单独撤回，锁定断言一字不改。
- **证据**：提交 `c34e3b9`；`src/features/trading/scenarios.test.ts` 28 过、1 跳过（`full-chain` 跳过，`follow-chain` 靠测试内时间补正才过），`corepack pnpm verify` 全绿（2027-01-02）；原因见上面"需要地基变更"。真实浏览器 e2e 在预检中止（本机 `.env.local` 没有 `EXPECTED_DATABASE_HOST`），`pnpm build` 没跑；本分支还没有 PR 和审查记录。
- **最迟决定时间**：没有日历期限；交易交付恢复前决定。任何真实入金或启用交易之前，另须确认：发起人在期初建账后追加款目前会判为账实不符并全停，要不要支持（计划 §2.1、§2.8）。
- **暂缓时继续项**：交易交付留到下一批，`delivered/trading.json` 保持 `false`，本分支提交原样保留；已交付板块的监测照常，其余不依赖 `trading` 的工作照常。不会有任何下单。
- **恢复条件**：两项返修合入 `integration` 后，本分支同步，删掉测试里的时间补正和 `full-chain` 跳过，用登记的测试库跑桌面和手机两个视口的锁定验收（本机跑需维护者提供 `EXPECTED_DATABASE_HOST`，否则交 CI），全部通过且构建通过后才把交付开关改为 `true`。
- **撤销办法**：① 撤回地基修订的合并提交（删掉新增步骤）；② 撤回 `console` 返修的合并提交；两项都不改表结构、不动数据。决定推迟的，之后随时可改为安排。

## 维护者处理（2027-01-02，按人工单推荐）

两项上游返修都已合入 `integration`：场景补行情步（地基修订 12，#112）、console 动态码与指令写同一时刻（#114）。按上面的恢复条件做：同步后删掉 `scenarios.test.ts` 里的时间补正和 `full-chain` 跳过，验收通过后才把交付开关改为 `true`。

