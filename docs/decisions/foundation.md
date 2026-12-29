# 板块 foundation 的决策记录

## 需要地基变更：`.ai/bin/review-run.mjs` 可信自检误把注释当依赖（2026-12-28）

- 现象：`node .ai/bin/review-run.mjs review --local-commit --author anthropic` 退出码 20，`review-run: trusted-missing .ai/bin/x 不在固定的 main 提交上，无法确认审查脚本可信`（`origin/main` = `a2f09db`）。
- 原因：`main` 上第 236 行注释举例写了 `import "./x"`，`localImports()` 的正则不跳过注释，`dependencyClosure()` 去 `main` 上找 `.ai/bin/x` 找不到。缺陷从 `c104f34`（安装模板）起就在。
- 为什么不在本分支修：自检读的是 `main` 上的文本；`.ai/` 是受保护路径。设 `REVIEW_RUN_TRUSTED` 跳过自检等于绕过守卫，没做。
- 最小补丁（只改注释，不改行为）与重跑步骤：见 `docs/stage0-report.md` 第 8.4、8.5 节。
- 状态：搁置，等维护者把补丁合进 `main`。

## 第一轮审查返修里的小决定（2026-12-29，可撤回）

- 授权到期日当天起算失效（生效日期 ≤ 今天 < 到期日，美东日期）。撤回：改 `src/runner/gates.ts#activeAuthorizations`。
- shadow 交易日的"正常运行"证据：`prices.daily`、`rules.decide`、`trading.reconcile` 当天各至少一次 ok（`src/runner/evidence.ts#SHADOW_DAY_JOBS`）。撤回：改这个列表。
- 隔离恢复改认数据库标记 `btdr.restore_target = 'isolated'`，不比主机名（运行手册第 5 节）。
- 赎回卖出在持仓里按各档股数比例摊（`readPositions`）。
- 指令执行时被拒：`exec_status = failed`、`reason` 非空（`docs/wiring.md`"场景约定"）。
- manual-test 上 Privy 登录的发起人在 `/debug` 只读看真实链路记录（`src/lib/debug/access.ts`）。
- 权限测试可以连本机的 PostgreSQL 服务端（`TEST_POSTGRES_URL`，只许 localhost），CI 的容器步骤暂存在 `stage0/github/workflows/ci.yml`。
- need_decision：R2-F18 状态页那一半、转账查询的区块窗口，见 `docs/stage0-report.md`"第一轮审查返修"。
- 上一节的 `review-run.mjs` 卡点：两次审查都已经跑完，不再挡路。

## 第二次审查返修里的小决定（2026-12-29，可撤回）

- 公链转账按区块范围查：插值查找，每两步夹一步二分，最多探 64 次；Mock 公链没写块的，按"最终确认块就是现在，往前每块 15 分钟"推时间线（`src/lib/adapters/transport.ts`）。
- `windowFinalized`：窗口已结束、最终确认块 ≥ `toBlock`、窗口里的候选都已确认。
- `cycleHealthy`：推迟不算做完，跳过算做完（plan 1.4）。撤回：改 `src/lib/runner/job-runs.ts`。
- `permissions()` 默认核对交易密钥；V-2 传 `"read"`。
- F3 用追加迁移里的限制性策略收紧，不改已有迁移。
- 写入前预检的后台角色也接受网页角色（预览没设 `WORKER_DATABASE_URL` 时会回落）。
- F13 等发起人决定；分支没有 `switch -C`（会丢掉 9 个没推送的本地提交）。

## 第三次审查返修里的小决定（2026-12-29，可撤回）

- 授权行的内容规则（runner、交易密钥、BTDR、金额、各行的操作关键词与 30 的上限）：`src/runner/gates.ts#PLAN_ROWS`，写法见运行手册第 3 节。
- 卖出按平均成本减剩余成本；scout-1、scout-2 都看 scout 档的条件。
- 分服务请求数只给 live 落库（`foundation.request-counts`，expected 为假）；e2e 只进报告。
- 注册上限用事务级咨询锁串行（`admitAccountTx`）。
- 页面时刻一律按美东时间 `YYYY-MM-DD HH:mm`（接线表"场景约定"）。
- `notify:daily-budget` 改为 26 件（见报告），计划 4.7 待同步。
- CR-008 已落实到 `console:status`、`notify:heartbeat-body`、`required-tests.json`、接线表 W-04。

