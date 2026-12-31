# 地基返修收尾：七线的"需要别的线配合"与"部分修"

分支 `stage-0`，从七线合并后的头 `5feeec3` 起只追加提交，没有改写已有提交。这一轮能改地基范围内的任何文件，但没碰 `package.json`、`pnpm-lock.yaml`、`docs/plan.md`、`docs/changes.md`、`.ai/`、`.github/`（`git diff 5feeec3..HEAD` 在这些路径上为空）。

## 怎么做的

1. 逐份读 `a1.md`–`a7.md` 的"需要别的线配合"和标了"部分修"的条目，按文件归成六组，几条线提到同一处的先定一种做法：
   - 限速跨轮：a1 F25 要 http.ts 导出状态、写 `job_runs`，a2 F8 已经落到状态文件。统一用状态文件，不另写 `job_runs`。
   - `trading:trial-gate`：a5 的锁定用例循环六个变体，a6 的场景改成三步。不动锁定用例，场景追加四个变体。
   - `trading:pool-allocation`：a5 的用例分 `buy`、`sell` 两步跑，a6 把卖出放进变体。卖出步移进基础步骤。
   - `follow:lock`：a5 的用例要求 `close` 步只跑 `rules.decide`，a6 的场景还跑 `follow.lock`。按 plan 2.9 第 2 项补"在决策事务里截止"的契约，场景只跑 `rules.decide`。
   - `facts:budget` 并发：a5 并行跑整份场景（会抢着灌种子），a7 把场景拆成 `seed`、`a`、`b`。用例改为先 `seed` 再同时跑 `a`、`b`。
   - `console:status`：a5 按旧场景写了"每种状态恰好一条"，a7 把场景列全了 12 条条件。改为按场景精确计数，再按 `data-tier` 逐档核对。
   - 项目编号：a1 F28 和 a4 F7 各写了一份取主机的办法，统一成 `src/lib/db/core.ts#connectionProject`。
   - Codex 限时：a2 #2 要的内层 `timeout` 和 `exec sudo`，a1 F18 已经做了，不重复改。
   - trace：a4 #8 建议 CI 少录，a5 F2 已经关掉，只补决策记录。
2. 六组分给六个并行的子会话，文件各自独占；共用的文档（接线表、决策文件、报告、本文件）和全部提交由协调会话做。每条照旧先确认、再修、补用例。
3. 跑 `corepack pnpm install --frozen-lockfile && corepack pnpm verify`，修掉合并后出现的问题，直到全绿。

## 七线合并后出现的问题

| 问题 | 原因 | 修法 | 提交 |
|---|---|---|---|
| typecheck 红 1 处 | a7 的 `scenario-premises.test.ts` 对 `Record<string, never>` 取值直接断言类型 | 先转 `unknown` | `b0512e9` |
| 7 条下单用例按全停拦下 | a1 F19 把暂停级别和未处理的暂停指令合成一条语句读，a2 的测试复核（`test-gate.ts`）还按两次查询应答 | 测试复核在同一行里给 `pause_level`、`pending_pause` | `b0512e9` |
| `http.test.ts` 间隔 465ms < 490ms | 最小间隔从放行时刻算，放行到发出之间要读冷却文件；不是负载噪声，第一下慢时两次发出确实挨得比间隔近 | 拿到发送时刻的请求发出或决定不发之后才放下一个，间隔从发出那一刻算 | `b0512e9` |
| `pnpm secrets` 红 2 处 | a1 为 `pg-env.mjs` 写的用例用了像真主机、像真口令的假连接串 | 改成 `.invalid` 主机、`pw-fixture` 一类写法，断言不变 | `7177fc5` |

lint、acceptance、契约矩阵在合并后本来就是绿的。

## 逐份处理

"收尾"一栏写这一轮的结论；"已有"表示别的线在各自的提交里已经做了，这一轮只核对。

### a1（runner、部署与定时任务）

| 条目 | 收尾 | 改了什么、用例 | 提交 |
|---|---|---|---|
| #1 F25 429 跨轮 | 已修（统一用 a2 的状态文件） | runner 单元显式设 `RATE_LIMIT_STATE_FILE`，`.env.example` 登记；`http.test.ts` 补"Retry-After 7200 秒，新进程 10 分钟后仍不发，过了截止才发"；`runner-scripts.test.ts` 核对路径在状态目录、在 `ReadWritePaths`、和 http.ts 默认值相同 | `ee822d9` |
| #2 运行手册 | 已修 | 备份目录、每次部署的核对与心跳等待、迁移证据、恢复（不回显输入、两个单元都 inactive、核对目标身份、同一事务锁定）、root 和 runner 的 PATH 里要有 `node`；逐句对照脚本。顺带改正一处：授权清单只认 `origin/main` | `ee822d9` |
| #3 恢复指令 `pauseSeenAt` | 已修 | `command.ts#pauseSeenAtOf`：只认完整 ISO 时刻、且等于当时某条暂停原因的 `at`，伪造的、未来的值当作没写；`system-state.ts` 用它。新增 `command-resume.test.ts`（3 条），`state.test.ts` 追加 1 条；接线表补一条 | `ee822d9` |
| #4 预检用 `/api/health` 的项目编号 | 已修 | 见 a4 #3 | `ee822d9` |
| #5 `WORKER_LOCK_DATABASE_URL` 也用于备份恢复 | 已登记；要不要另配直连串留给你 | `docs/decisions/foundation.md` | 本文件所在提交 |

### a2（各家服务的适配器）

| 条目 | 收尾 | 改了什么、用例 | 提交 |
|---|---|---|---|
| F24 部分修 / #1 严格 CSP | 已修 | 新增 `src/proxy.ts`（每个页面请求生成 nonce，同一份策略写进请求头和响应头）；`csp.ts` 去掉不带 nonce 的 `'unsafe-inline'`；`next.config.ts` 页面不再挂静态 CSP，接口挂不带 nonce 的严格策略；根布局调 `connection()`。`csp.test.ts` 追加 1 条，新增 `proxy.test.ts` 5 条；`corepack pnpm build` 通过，全部路由动态。审计 repro 现在通过 | `2d3a3bb` |
| F22 部分修 / #2 Codex 一定退出 | 已有（a1 F18） | `codex-inner.sh` 已用 `timeout --signal=TERM --kill-after=10 270`，`codex-exec.sh` 已是 `exec sudo -n`，`runner-scripts.test.ts` 已有断言 | `63d5e8c` |
| F8 / #3 冷却文件 | 已修 | 同 a1 #1；运行手册写明删掉文件就清空全部冷却 | `ee822d9` |
| F26 / #4 Mock 回执也按严格规则核 | 已修 | `checkReceipt` 不再分模式；五份场景的 46 条合成回执补 `transactionHash`、`blockNumber`、`logIndex`（只追加字段）；`provider-variants.md` §13 样例补 `logIndex`；新增常驻用例逐份核对场景回执。原来"Mock 缺字段就不核"的那条用例按新规则改为"缺了就不可用"，另加"只有一条日志缺 `logIndex`"一条 | `9b5a009` |
| F6 / #5 充值样例补地址 | 已修 | §12 `bd-history-source` 补地址，BD-03 期望写明缺地址记待核实；BD-04 直接用原样例，原有断言都保留，另加 2 条 | `9b5a009` |
| #6 给以后的板块 | 已修 | 接线表"契约补充"W-15、W-25 | `8f62c87` |

### a3（钱、持仓与跟投的计算）

| 条目 | 收尾 | 提交 |
|---|---|---|
| F19 / #1 规则版本区分 V-13 前后 | 需要你决定（改锁定用例还是另记修订号） | — |
| #2 接线表 | 已修：W-09（`lastBoughtOn`、赎回卖出要写分摊）、W-10（卖出确认缺有效期不返回）、W-21（`not-confirmed`）、W-29（`refundClaimId`）、W-33（新接口与拒绝原因）；"场景约定·赎回卖出"补一句 | `8f62c87` |
| #3 `manual-sell` 要写 `expiresAt` | 已修：写进接线表 W-10，`console` 实现时照做 | `8f62c87` |
| #4 签名变化 | 已修：写进接线表 W-15、W-33 | `8f62c87` |

### a4（数据库权限、登录与页面）

| 条目 | 收尾 | 改了什么、用例 | 提交 |
|---|---|---|---|
| F14 部分修 / #1 `/api/debug/real-chain` 的 `op=lookup` | 已修 | 查询挪进 `real-chain.ts#realChainLookup`，按 `realChainScope(id)` 绑定范围、只认真实记录；`real-chain.test.ts` 追加 2 条 | `ee822d9` |
| F7 部分修 / #2 `/api/health` 报项目编号 | 已修 | `health.ts` 用 `connectionProject`，报 `databaseProject`、`workerProject`，生产不报；`health.test.ts` 追加 4 条（含 `?host=` 覆盖） | `ee822d9` |
| F13 部分修 / #3 预检的后台角色 | 已修 | 按 plan 第 6 节成对核对，其余中止，并和 `/api/health` 的项目编号比对。原来"`test_web` 作后台也放行"的用例期望改为中止，因为那正是要修的问题 | `ee822d9` |
| #4 `.env.example` 的 `WORKER_DATABASE_URL` | 已修 | 改为"本机与 PR 预览回落到网页连接；integration、manual-test 报错；runner 拒绝启动" | `ee822d9` |
| #5 付款凭证没通过回 `pending` | 已修 | 接线表 W-29 | `8f62c87` |
| #6 模板的工作流形状用例 | 需要地基变更（`.github/`，你在 E2 移动工作流时改） | — | — |
| F5 部分修 / #7 主键含 scope | 需要你决定 | — | — |
| F8 部分修 真实链路令牌门槛 | 需要地基变更（`.ai/bin/real-chain.mjs` 把令牌列进禁止发送的请求头） | — | — |
| #8 CI 少录 trace | 已有（a5 F2 关了 trace） | 决策文件登记 | 本文件所在提交 |
| #9 `shortReason` | 已有（a1 F21） | — | `3221f9d` |

### a5（测试支撑与锁定用例）

| 条目 | 收尾 | 改了什么、用例 | 提交 |
|---|---|---|---|
| F1 / #1 证明门禁的时点 | 需要你决定（`.ai/` 与手册） | — | — |
| F7 / #2 样板调用接线承诺的入口 | 已修 | EDGAR 读正文、被拦截的网页、长度不符、要 JSON 来了网页、收信一次（W-16）；`depositHistory` 缺字段记待核实（W-25）；`details.pendingPause`（W-22）；新增 `proposalSample`（W-21）、`showcaseSample`（W-32）、`privySample`（W-34）。EDGAR `document` 新增按 `Content-Length` 核对长度（有压缩编码时不比），`edgar.test.ts` 追加 1 条。`foundation.spec.ts` 只追加：`state-transitions` 的整体比对加 `pendingPause` 一项（原五项不变，更严），`edgar-chain`、`receive-config`、`tables-roundtrip`、`login-owner`、`no-egress` 各追加核对；场景只追加 data、Mock 和 `sample` 步骤 | `226681a` |
| F8 部分修 / #3 S-05 起的拒绝一半 | 已修 | 新增 `foundation.tables-reject`：每张表试 `scope='prod'` 和不存在的列两种写入，都被拒、不留行，`details.rejections` 38 项全 `rejected`；`foundation:tables-roundtrip` 追加核对 | `226681a` |
| F11 / #4 `trading-follow-chain` 经真实入口提交 | 需要你决定 | — | — |
| F12 / #4 扫描回执 | 已有（a6 F1） | — | `3a2fbbe` |
| F13 部分修 | 已有（a6 F2、F3 的场景加 a5 的断言），收尾核对两边一致 | — | — |
| F14 部分修 / #4 trial-gate 四个变体 | 已修 | 场景追加 `failed-confirm` 等四个变体，每个只含那一档的步骤；`scenarios-a6-trading-gates.test.ts` 追加核对 | `8f62c87` |
| F15 部分修 / #4 `trading-pool` 的 `sell` 步 | 已修 | 变体 `confirmed-sell` 的两步移进基础步骤，去掉变体（它的 `buy` 步和基础步骤相同）；a6 的 F5 用例改指基础步骤，断言都保留 | `8f62c87` |
| F20 部分修 | 已修（暂停状态的显示名除外） | 按场景精确计数、`data-tier` 逐档核对，接线表"状态页的块"补逐档容器；显示名要改计划第 14 节，见"需要你决定" | `0099851`、`8f62c87` |
| F24 部分修 / #5 截止与决策同一事务 | 已修 | 新增 `follow.ts#closeLockOnFirstMet`（只认先锋仓第一笔买入，开放改为已截止，`closed_at` 取决策行的 `created_at`，不写新版本，重跑不变），PGlite 用例覆盖各分支；`follow-lock` 的 `close` 步只跑 `rules.decide`；接线表补"跟投截止" | `8f62c87` |
| #6 trace 与手册 B.4 的冲突 | 已登记 | 决策文件 | 本文件所在提交 |
| F27 部分修 / #7 facts 的场景与 Mock | 已修（最坏预留的算法除外） | Mock Codex 原样转出场景里的事件，`codex-error` 变体确能读成 `error-event`，`llm.test.ts` 追加 1 条；并发改为 `seed` 后同时跑 `a`、`b`，并核对两步都跑了取数；最坏预留的算法计划没定，见"需要你决定" | `0099851` |
| F28 部分修 | 已修 | 同上（`codex-error`） | `0099851` |
| F29 部分修 / #8 邮件读回带事件键 | 已修 | `MailMessage.events`（只给调试读回，真实发送不发出）；`mock_log` 的邮件条目带 `events`；`notify:merge-day`、`notify:daily-budget` 追加"汇总并了哪些事件"；接线表补"邮件带的事件键" | `0099851`、`8f62c87` |
| #9 暂停级别的显示名 | 需要你决定（改计划第 14 节） | — | — |

### a6（交易和跟投的测试场景）

| 条目 | 收尾 | 改了什么、用例 | 提交 |
|---|---|---|---|
| #1 F5 部分修 `trading:pool-allocation` | 已修 | 见 a5 F15；a6 要的"卖出分摊 A 33 股、0.17，发起人 66 股、0.33"由 a5 按最大余数法算出的断言覆盖 | `8f62c87` |
| #2 `trading:follow-chain` 先按业务对象分开 | 已有（a5 F10） | — | `9d47082` |
| #3 F6 经真实入口提交 | 需要你决定（同 a5 F11） | — | — |
| #4 F23 `follow:moved-in` 的 `used` 变体 | 需要你决定 | — | — |
| #5 F24 Mock 公链链头 | 已修 | `transport.ts` 认只写 `number` 的 `latest` 作链头；`follow-claim` 的 `seen` 步补链头 `0x34`；新增 `transport.test.ts` 4 条，`scenarios-a6-follow.test.ts` 追加核对；接线表"Mock 公链的区块时间"补一句 | `9b5a009` |
| #6 F25 `follow:claim` 的常规时段 | 需要你决定 | — | — |
| #7 F20 部分修 同一事务的契约 | 已修 | 见 a5 F24 | `8f62c87` |
| #8 F9 部分修 `trading:cap` 的 `below-min-notional` | 已修 | 锁定用例追加"不下单、写明原因"，写法同 `dust` | `8f62c87` |
| #9 F30 部分修 真切换模式 | 已修 | 场景步骤可以写 `transitions`，经 `system-state#transition` 以操作者 `foundation.scenario` 真的切换，状态事件记场景时刻，每步只做一次；`trading-trial` 的 `again` 前真的切出再切回，替换原来预置的两条事件（两样都留会多出两条没发生过的切换）；`run.test.ts` 新增 PGlite 用例 | `8f62c87` |
| `trading-cap` 的 `unsettled` 变体 | 需要你决定 | 收尾复核：a6 的分析成立；另外这个变体账实本身就不符（账本 1000，交易所 350），正确实现会因账实不符停下，而不是买 16 股 | — |

### a7（其余板块的测试场景）

| 条目 | 收尾 | 提交 |
|---|---|---|
| #1 F4 部分修 `disclosures:incomplete` | 已修：`first` 后最新扫描回执 `complete` 为假，`retry` 后为真 | `0099851` |
| #2 F11 部分修 `codex-error` | 已修（见 a5 F28） | `0099851` |
| #3 F12 部分修 超时仍占额度 | 已修：另跑 `facts-budget-timeout-call`，Claude 的行 1–3 条、都是 `unknown`、`reserve_usd > 0`、没有费用 | `0099851` |
| #4 F13 部分修 并发两份 | 已修（见上"统一做法"） | `0099851` |
| #5 F15 部分修 `rules:expiry` | 已修：`rules-expiry-ready` 2030-01-02 不买，`before-expiry` 2029-12-28 买先锋仓 | `0099851` |
| #6 F20 部分修 `console:status` 按档 | 已修 | `0099851`、`8f62c87` |
| #7 F21 `console:bound` | 已有（a5 F21 按 `nextSessionEnd(submitted_at)` 精确比较） | `decb3ea` |
| #8 F22 部分修 核验途中中断 | 已修：追加 `crash-in-verify`，整个核验事务回滚（两条指令仍 `pending`、没有 `totp_uses`、两个码还在）；接线表中断点清单补 `console.commands.after-verify-writes` | `0099851`、`8f62c87` |
| #9 F25 部分修 平静的一个月 | 已修：两步合计恰好 1 封邮件，带月报的事件键 | `0099851` |
| #10 F26 部分修 等你处理 | 已修：`first` 后没有提醒和超期；`night` 那一步最多 1 封 | `0099851` |
| #11、#12 注释 | 已修 | `0099851` |
| #13 `notify:fallback` 的期望 | 已追加按投递尝试逐轮核对（plan 4.7 定得了的部分）；原有的状态一行按计划和现在的场景过不了正确实现，要不要改见"需要你决定" | `0099851` |
| #14 `trading-pool` 的先锋仓预算 | 核过不是问题：参考价是 IEX 中间价 1.48，限价 1.50，99 × 1.50 + 0.50 = 149.00 ≤ 150 | — |
| #14 `follow-*` 的公链 Mock | 问题属实，只修了挡住 a6 F24 的那一处；转账块号与时间对不上、Mock 不按范围回应，见"需要你决定" | `9b5a009` |

## 顺带发现、没改

- `src/lib/state/system-state.ts#record` 写 `state_events` 时用数据库的时间，不用请求里的 `now`。生产上两者相同；场景里的状态事件因此是真实时间（场景模式切换已经自己改写成场景时刻）。要统一就改 `record()` 取 `req.now`，会影响读 `state_events.at` 的证据代码，没有一条线报它，这一轮没动。

## 验证

- `corepack pnpm install --frozen-lockfile && corepack pnpm verify`：typecheck、lint 无错；`Test Files 62 passed`、`Tests 1133 passed`；`LABELS ok rows=89`、`REQUIRED-TESTS ok cases=134 unverified=134`、`SPEC-LINT files=31 findings=0`。
- `node .ai/bin/contract-matrix.mjs`：`gaps=0 todo=0 unresolved=0`；`corepack pnpm secrets` 通过；`node scripts/check-stage0.mjs`：`problems=0`；`corepack pnpm build` 通过（CSP 那一组跑的）。
- 没跑：开发服务器、e2e、Playwright。锁定验收里这一轮追加、改正的断言只核对了能编译、场景灌得进、登记和契约矩阵对得上；业务板块的 spec 按交付开关跳过，要等各板块交付后由 CI 实跑。也没有按 3.2b 重新跑审查。
