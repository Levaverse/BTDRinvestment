# trading 决策记录

板块：`trading`（plan 4.5、2.6 到 2.9）。任务：`trading.recover`、`trading.trial`、`trading.buy`、`trading.sell`、`trading.redeem-sell`、`trading.reconcile`，每一轮按这个顺序跑。

## 进度

- 已做：三段（账本与买入、异常与对账、试单与卖出与跟投）的任务代码和模块测试。没有迁移、没有界面改动。
- 通过的测试：`src/features/trading/scenarios.test.ts` 把锁定验收 `e2e/acceptance/trading.spec.ts` 原样放进 PGlite 跑，28 条里 27 条通过（`follow-chain` 靠测试里一处时间补正，见下），`full-chain` 跳过；另有一条分步跑的全链路用例通过。合计 28 过、1 跳过。
- `corepack pnpm verify` 全绿（2027-01-02）。
- 没做：`pnpm build`；真实浏览器 e2e（桌面、手机两个视口）没有跑成；`e2e/acceptance/delivered/trading.json` 仍是 `false`。
- 下一步：下面"需要地基变更""需要发起人决定"处理完后跑 `pnpm e2e e2e/acceptance/trading.spec.ts`，通过再改交付开关。

## 需要地基变更

两条锁定用例在本板块之外过不去，本板块不改：

1. **`trading:full-chain`**：`rules` 算防追高上限要"披露日前一个交易日"（2027-02-01）的收盘（`src/features/rules/engine.ts#eventClose`），这个场景里 `prices.daily` 只在决策那一步写 2027-02-02 一天的读数，于是 `rules.decide` 给出 `no-buy`（`scout-1:chase-cap`），到不了买入。建议：`rules` 在读数缺那一天时从已入库的日线取收盘；或 `prices.daily` 补写此前交易日的读数；或地基给场景预置这一天的读数。测试里补上这条读数后，`trading` 这一段正常。
2. **`trading:follow-chain`**（以及任何场景时钟在真实时间之后的指令用例）：`command_secrets.created_at` 取数据库 `now()`，`console.commands` 用任务时钟判断"动态码存了超过 2 小时"（`src/features/console/verify.ts`）。场景时钟是 2027-02-01、真实时间更早时，刚提交的码被当成过期清掉，`moved-in` 记 `code-cleaned-up`，跟投本金冻结成 1000 而不是 1500。建议：网页写 `command_secrets.created_at` 时和 `submitted_at` 一样用 `webSubmittedAt`。真实时间过了场景时间后这条会自己消失。

## 需要发起人决定

- 本机 `.env.local` 没有 `EXPECTED_DATABASE_HOST`，e2e 预检中止。这一项用来核对打的是登记的测试项目，本会话没有从连接串里抄一个填进去（那样等于没核对）。请补上，或让 CI 跑这份验收。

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
