# review-risks.md：评审预警的风险登记

> C2 方向评审（`docs/direction-review.md`）和 C3 细节评审（`docs/plan-review.md`）提前指出的风险，逐条登记在这里，直到有一条演练或验收证明它关上了。"已读""已采纳""计划已改"都不算关闭。
> 本仓库默认公开：不写密钥、令牌、账号、域名、服务器地址和用户隐私。

## 规则

1. **登记什么。** 评审里严重程度为"高"的条目全部登记。"中"的条目，凡是要到运行时才能证明修好的（跨板块接线、测试夹具与清理、权限、路由与路径解释、同板块并发、重试与恢复、命名冲突、部署与 PR 的时序），也登记。不采纳的照样登记，"采纳"写"不采纳：理由"，状态写"不采纳"。
2. **关到哪里。** "演练或验收"一栏必须是能运行或能核对的东西之一：锁定验收用例编号（`<板块ID>:<短名>`）、手册 3.5.5 的行名、E3 的动作编号、契约缺口审计（`docs/contract-gaps.md`）或契约矩阵的条目、一条写明命令的检查。只写"计划第 X 节已改"不算。C2 时还说不清的先写"待 C3 定"，C3 采纳时必须换成具体的。
3. **最迟关闭。** 写一个阶段：D3、E2、E3、F1 首批、F2。到那个阶段的完成标准（手册各阶段都有对应的一条）时，这一行要么"已关闭"并写证据，要么豁免：`docs/waivers.md` 里有一行，"被豁免的门项"写明这条风险编号（`RK-xxx`），状态是"生效"、还没到期，且这个门项不在那份文件规则 3 列出的不可豁免项里；状态是"待批准"的豁免不算。极简档没有 E3：写 E3 的行改在 F1 首批开跑前关闭（F1"离开前确认"里核对）。
4. **证据。** 写能回查的东西：提交号、运行编号、用例编号加视口、`docs/field-notes.md` 的行名。
5. **谁来改。** C2、C3 由干活的 AI 登记；之后由做那一步的人或 AI 改状态。这个文件和 `docs/field-notes.md` 一样在 `main` 上维护，`main` 锁住以后随下一个进 `main` 的 PR 一起提交，不为改一行去绕过规则集。
6. **写法。** 编号 `RK-001` 起；"来源"写 `direction-review #<n>` 或 `plan-review #<n>`；"采纳"只写"已改计划""你决定后改""不采纳：理由"；"负责"写 `foundation`、板块 ID 或"你"；"状态"只写"未关闭""已关闭""豁免 W-<三位编号>"（豁免编号是三位数，如 `W-001`，与计划里 `W-01` 起的跨板块依赖编号不是一回事）、"不采纳"。
7. **不采纳怎么结案。** "采纳"一栏写"不采纳：理由"，"证据"一栏写谁认可：另一模型家族审查回执的编号，或你的确认；状态写"不采纳"即算关闭。不采纳会推翻你在问卷或计划里答过的内容的，先登变更单（M4B-D10）。

## 登记表

| 编号 | 来源 | 风险（一句话） | 采纳 | 演练或验收 | 负责 | 最迟关闭 | 状态 | 证据 |
|---|---|---|---|---|---|---|---|---|
| RK-001 | direction-review #1 | 免费行情取不到可用的实时参考价，交易长期停在 shadow | 已改计划 | plan V-7 的取样记录 | 你 | E2 | 未关闭 | |
| RK-002 | direction-review #3 | 数据库免费额度用完停机，或模型被反复调用 | 已改计划 | `facts:budget`；生产 CU-小时到 70 的告警演练记录 | foundation | F2 | 未关闭 | |
| RK-003 | direction-review #4 | prices 带新表，没有预览槽位就过不了验收 | 已改计划 | E3 动作 2（带迁移的试点） | foundation | E3 | 已关闭 | 2026-12-31 预览槽位已开（10 个），prices 迁移在 PR #54 的槽位里执行，6 条锁定用例桌面、手机通过，合并提交 c2932ca 的 integration-schema 与集成 e2e 绿 |
| RK-004 | direction-review #5 | 批次与验收互相等待 | 已改计划 | `node .ai/bin/check-modules.mjs docs/modules.json`；契约矩阵 W-05 到 W-11 的占位跑通；`src/lib/testing/placeholder-drill.test.ts`（W-05 到 W-11 逐行：预置、经登记的入口读回、拒绝的一半含已存在的不合格行、两个运行互不可见、清理后为空；E1b 第二轮收尾追加月报与提醒种子的读取）；E2 的逐行记录写在 `docs/stage0-report.md` 的 E2 一节 | foundation | E2 | 未关闭 | |
| RK-005 | direction-review #6 | 币安账号、地区（含服务器 IP）或权限不满足 | 已改计划 | plan V-1、V-2、V-3 的核实记录 | 你 | F2 | 未关闭 | V-1 已核实（接入清单 `binance-access`：服务器访问币安返回 200，子账户能看到并买入 BTDR）；V-2 按计划在 runner 装好、派发 `trading` 之前做；V-3 发起人 2026-12-23 定推迟到试单前。发起人 2026-12-28 同意把最迟关闭从 D3 改到 F2，V-2 仍须在派发 `trading` 之前完成 |
| RK-006 | direction-review #7 | D 阶段人工配置漏项，开跑后卡住 | 已改计划 | plan 第 10 节末尾"操作顺序"逐项核对记录 | 你 | E3 | 已关闭 | 2026-12-28 逐项核对：清理提交记录与问卷、建公开仓库并首次推送（D2）；机器账号、`main-lock`、`db-admin`、`prod-db-admin`（D2、D3）；关联 Vercel、Neon 测试项目、Privy 测试应用（D1）都已完成。生产 Neon 项目和 Privy 生产应用排到上正式版之前（花费上限、新账号要发起人定）；`integration` 规则集、预览槽位和完整的预览验收按原文在地基之后。发起人 2026-12-28 同意把最迟关闭从 D3 改到 E3；2026-12-31 E 结束：integration 规则集、预览槽位、db-admin 迁移串、Vercel 预览范围都已配好并实测；config-schedule --at e-end 硬断点 0 个。生产 Neon 与 Privy 生产应用仍按原文排在上正式版之前 |
| RK-007 | direction-review #8 | 试单与 live 互为前置 | 已改计划 | `trading:trial`、`trading:trial-gate` | trading | F2 | 未关闭 | |
| RK-008 | direction-review #9 | 交易所一侧挡不住其他标的；密钥误开杠杆、合约或划转权限 | 已改计划 | `trading:permissions`、`trading:token-found`、`foundation:exchange-contract` | trading | F2 | 未关闭 | |
| RK-009 | direction-review #10 | 暂停、恢复、卖出确认的权限边界有缺口 | 已改计划 | `foundation:web-role-limits`、`console:totp-replay`、`console:bound`、`trading:sell-denied` | foundation | F2 | 未关闭 | |
| RK-010 | direction-review #11 | 同机的 agent 用户能碰到交易密钥 | 已改计划 | `bash scripts/runner/check-isolation.sh` 退出码 0 | 你 | F2 | 未关闭 | |
| RK-011 | direction-review #12 | 账本恢复后与交易所对不上仍继续交易 | 已改计划 | `trading:restore`；plan 第 11 节恢复演练记录 | trading | F2 | 未关闭 | |
| RK-012 | direction-review #13 | 先锋仓第二笔到期前永远买不了 | 已改计划 | `rules:scout-second` | rules | F2 | 未关闭 | |
| RK-013 | direction-review #14 | SEC 正文取不到决定买入所需的字段 | 已改计划 | plan V-6 的抽取记录 | disclosures | D3 | 已关闭 | V-6 于 2026-12-27 做完：33 个字段两种读法 28 个一致，读不到的 5 个（可转债实际利率、发行价、费用，增发募集总额、费用）按 CR-007 定了取值规则并回计划（`docs/changes.md` CR-007，提交 904690f）；接入清单 `sec-edgar` 已验证 |
| RK-014 | direction-review #15 | 心跳告警没有送达，或进程活着却漏跑任务 | 已改计划 | `notify:heartbeat`、`notify:heartbeat-body`；上线前断心跳演练记录 | notify | F2 | 未关闭 | |
| RK-015 | plan-review #1 | 试单没有明确授权条件，或重复试单 | 你决定后改 | `trading:trial`、`trading:trial-partial` | trading | F2 | 未关闭 | |
| RK-016 | plan-review #2 | 落账到终态之间中断，造成重复成交 | 已改计划 | `trading:crash-restart`、`trading:timeout-filled` | trading | F2 | 未关闭 | |
| RK-017 | plan-review #3 | 累计上限在成交后才发现超出 | 已改计划 | `trading:cap` | trading | F2 | 未关闭 | |
| RK-018 | plan-review #4 | 人工买入与系统账本冲突 | 你决定后改 | `trading:mismatch`（子账户出现系统没下过的成交即全停） | trading | F2 | 未关闭 | |
| RK-019 | plan-review #5 | 买入前出现的新披露没有判断 | 已改计划 | `trading:stale-evidence`、`disclosures:scan-receipt` | trading | F2 | 未关闭 | |
| RK-020 | plan-review #6 | 买、卖、试单的门禁互相矛盾 | 你决定后改 | `trading:expiry`、`trading:sell-denied` | trading | F2 | 未关闭 | |
| RK-021 | plan-review #7 | 动态码重复使用或残留 | 已改计划 | `console:totp-replay`、`console:totp-lock` | console | F2 | 未关闭 | |
| RK-022 | plan-review #8 | 生产网页角色能写或删账本 | 已改计划 | `foundation:web-role-limits`；`pnpm test` 里 `prod_web`、`prod_worker` 的权限测试 | foundation | E2 | 未关闭 | |
| RK-023 | plan-review #9 | 写入型测试打到正式站 | 已改计划 | `pnpm test` 里生产环境下调试入口 404 的测试；`prod-readonly.yml` 的 `/debug` 404 | foundation | E2 | 未关闭 | |
| RK-024 | plan-review #10 | `DEBUG_TOKEN` 泄露后被滥用 | 你决定后改 | `foundation:run-scope-denied`、`foundation:debug-guard` | foundation | E2 | 未关闭 | |
| RK-025 | plan-review #11 | 预览连错数据库，或槽位没就绪时回落 | 已改计划 | E3 动作 2；逐个部署的 `/api/health` 记录 | foundation | E3 | 已关闭 | 2026-12-31 /api/health：PR 预览（module/prices）previewSchemaMode=slots、sharedDatabaseVars=[]；integration 预览 sharedDatabaseVars 含 DATABASE_URL、WORKER_DATABASE_URL；共享测试库旧凭据已轮换、旧会话已断 |
| RK-026 | plan-review #12 | 生产迁移、网页、runner 版本不一致 | 已改计划 | plan 第 11 节六步的发布记录 | 你 | F2 | 未关闭 | |
| RK-027 | plan-review #13 | 接线表格式不合，或缺入口 | 已改计划 | `node .ai/bin/required-tests.mjs check`；`node .ai/bin/contract-matrix.mjs` 输出 `gaps=0 todo=0` | foundation | E2 | 未关闭 | |
| RK-028 | plan-review #14 | 消费者需要的数据没有登记接线 | 已改计划 | `docs/contract-gaps.md` 的 E1b 审计 | foundation | E2 | 未关闭 | |
| RK-029 | plan-review #15 | 行情表的类型没同步，下游编译不过 | 已改计划 | E3 动作 2 加类型同步 PR 的合并记录 | foundation | E3 | 未关闭 | |
| RK-030 | plan-review #16 | 结果是预置的却亮绿灯 | 已改计划 | E1c 三种反例都为红的记录 | foundation | E2 | 未关闭 | |
| RK-031 | plan-review #17 | 正确的 PR 排队一直合不进去 | 已改计划 | 3.5.5"两个好改动排队" | 你 | E3 | 未关闭 | |
| RK-032 | plan-review #18 | 模型费用超限，或 CI 发出真实请求 | 已改计划 | `facts:budget`、`foundation:no-egress` | foundation | F2 | 未关闭 | |
| RK-033 | plan-review #20 | 漏跑的任务没被发现 | 已改计划 | `notify:heartbeat` | notify | F2 | 未关闭 | |
| RK-034 | plan-review #21 | 并行测试互删数据 | 已改计划 | `foundation:cleanup` | foundation | E2 | 未关闭 | |
| RK-035 | plan-review #22 | 真实联调没有可判定的完成条件 | 已改计划 | E3 动作 3（`real-chain.mjs` 退出码 0）；plan V-7 的取样记录 | foundation | E3 | 已关闭 | 2026-12-31 real-chain.mjs 在 manual-test（受测提交 c2932ca）退出码 0：endpoint、failure-lookup、external-roundtrip 通过，其余按计划不适用 |
| RK-036 | plan-review #23 | 发信结果不明时重复轰炸或漏发 | 已改计划 | `notify:once`、`notify:fallback` | notify | F2 | 未关闭 | |
| RK-037 | 3.2b 审查 r13（被审 249ec61）的 r13-F3 | 槽位模式下免领槽位的 stage-0 预览仍运行 slot 查询，查询失败会挡住 browser、让 E2 用的验收证据变红 | F1 开跑时的地基欠账 PR 修 | `corepack pnpm vitest run src/lib/testing/stage0-workflows.test.ts -t "r13-F3"`；下一次 3.2b 审查确认 | foundation | F2 之前 | 已修待核对 | b7e0614（下次审查确认后改"已关闭"） |
| RK-038 | 3.2b 审查 r13（被审 249ec61）的 R1-F21；3.2b 审查 r15 的 R1-F21；3.2b 审查 r16 的 R1-F21 | 备份用后台角色导出整库，没限定业务表、没排除迁移账本，导出与恢复范围没按正式角色验证过 | F1 开跑时的地基欠账 PR 修 | 隔离演练：按正式后台角色跑 `bash scripts/runner/backup.sh`，导出、恢复到隔离库后读回业务表并核对迁移账本的处理，记录运行编号 | foundation | F2 之前 | 未关闭 | |
| RK-039 | 3.2b 审查 r13（被审 249ec61）的 R1-F23；3.2b 审查 r15 的 R1-F23；3.2b 审查 r16 的 R1-F23 | 限速等待和每轮请求计数只在进程内（`src/lib/adapters/http.ts`），定时器每轮起新进程，长于一轮的限速提示不能延续 | F1 开跑时的地基欠账 PR 修 | 按 plan 3.1 补跨轮验证：两次独立进程之间限速等待延续、每轮按服务记下实际请求数的用例（写明 `vitest run` 命令） | foundation | F2 之前 | 未关闭 | |
| RK-040 | 3.2b 审查 r13（被审 249ec61）的 R1-F22；3.2b 审查 r15 的 R1-F22；3.2b 审查 r16 的 R1-F22 | 交接报告让人从深度健康探针核对数据库角色，但该路由只返回状态；第一批 disclosures、console、notify 实际调用的共享接口清单没列 | F1 开跑时的地基欠账 PR 修 | `docs/stage0-report.md` 写明实际的身份核对入口，并逐板块列出共享接口、最小输入、持久化与拒绝结果；`node .ai/bin/contract-matrix.mjs` gaps=0 | foundation | F2 之前 | 已修待核对 | 最终审查 r14 F5、F6：交接第 3.1 节改用 S-81 身份探针；报告"审查欠账与这一轮的返修"一节 E 列出三个板块的共享接口表（8af8998、本节文档提交；下次审查确认后改"已关闭"） |
| RK-041 | 3.2b 审查 r13（被审 249ec61）的 R11-F5；3.2b 审查 r15 的 R11-F5；3.2b 审查 r16 的 R11-F5 | 第一批各一条最小用例（W-16 披露读取、W-13 身份检查、W-04 发件箱去重）和 console 审批后队列与凭证中断恢复没有实跑证据 | F1 开跑时的地基欠账 PR 修 | W-16、W-13、W-04 各一条最小用例的实跑记录（测试身份的输入输出、持久化、拒绝结果，含运行编号）；console 审批后队列与凭证中断恢复的实跑记录 | foundation | F2 之前（实跑证据第一批合并前补齐） | 已修待核对 | 最终审查 r14 F5：`src/lib/testing/first-batch-shared.test.ts` 四条，`.github/workflows/ci.yml` 服务容器那一步点名跑；实跑证据见推送后 CI 的 verify 作业（8af8998；核对 CI 运行编号后改"已关闭"）。最终审查 r15 F4：console 同一条合成指令改由 `src/lib/testing/command-thread.test.ts`（本机 verify 在 PGlite 上跑，CI 服务容器上再跑）与 `first-batch-shared.test.ts` 的 console 用例经 runCycle 贯穿提交、核验、中断、恢复、生效（9eb91d7） |
| RK-042 | 3.2b 审查 r13（被审 249ec61）的 R3-F17；3.2b 审查 r15 的 R3-F17；3.2b 审查 r16 的 R3-F17 | 交接报告前部仍说暂存 e2e 工作流只加两项变量，实际还加了槽位、代际传递和状态解析步骤（P3） | F1 开跑时的地基欠账 PR 修 | 按当前 `.github/workflows/e2e.yml` 逐项核对 `docs/stage0-report.md` 前部的说法 | foundation | F2 之前 | 未关闭 | |
| RK-043 | 3.2b 审查 r15 的 F5；3.2b 审查 r16 的 R15-F5 | 交接报告第 5 节仍把 116 条业务用例全部列为未验证，没按已核对的登记更新为 54 条、没把三条 skip 并入（P3） | F1 开跑时的地基欠账 PR 修 | 按 `node .ai/bin/required-tests.mjs check` 的 `unverified` 数与 `docs/stage0-report.md`"E1c / skip 的理由"逐条核对第 5 节 | foundation | F2 之前 | 未关闭 |  |
| RK-044 | 3.2b 审查 r15 的 R1-F20；3.2b 审查 r16 的 R1-F20 | admitAccount 的计数与插入缺跨请求串行化，399 个账号时两个新账号并发登录可能都获准 | F1 开跑时的地基欠账 PR 修 | `corepack pnpm vitest run src/lib/auth/admit.test.ts`；CI 服务容器上 `src/lib/auth/admit-concurrency.test.ts` 两条的运行编号 | foundation | F2 之前 | 已修待核对 | caa85dd（核对 CI 运行编号、下次审查确认后改"已关闭"） |
| RK-045 | 3.2b 审查 r15 的 R2-F19；3.2b 审查 r16 的 R2-F19 | 公链适配器金额按字符串全等比较，500.00 与 500.000000 得到不同结果 | F1 开跑时的地基欠账 PR 修 | `corepack pnpm vitest run src/lib/adapters/chain/chain.test.ts -t "R2-F19"`；审查回执的复现命令 | foundation | F2 之前 | 已修待核对 | 245f302、123ac8a（下次审查确认后改"已关闭"） |
| RK-046 | 3.2b 审查 r15 的 R3-F16；3.2b 审查 r16 的 R3-F16 | 材料里看不到 E1b 契约缺口审计、修补对应关系和需决定事项的答复 | F1 开跑时的地基欠账 PR 修 | `docs/contract-gaps.md` 的审计与逐条返修记录；`node .ai/bin/contract-matrix.mjs` gaps=0 | foundation | F2 之前 | 已修待核对 | df2cd29 及之后第二、三轮返修记录（下次审查确认后改"已关闭"） |
| RK-047 | 3.2b 审查 r15 的 R4-F8；3.2b 审查 r16 的 R4-F8 | 登记里业务用例都是 unverified，缺本提交的双视口报告与 E1c 参考实现证据 | F1 开跑时的地基欠账 PR 修 | E2 动作 8a、8b、8d：`required-tests.mjs status` 对着 E1c `result.json` 核对；推送后 CI 在地基 PR 最后提交上的双视口报告 | foundation | F2 之前 | 未关闭 | 5412522（门一只核地基证明）；E1c 登记 6206d8e；双视口报告要等推送后的 CI |
| RK-048 | 3.2b 审查 r15 的 R5-F5；3.2b 审查 r16 的 R5-F5 | 只读模拟 E2 安装暂存工作流时可信形状测试三条失败 | F1 开跑时的地基欠账 PR 修 | `node --test .github/scripts/test/workflow-shape-cases.mjs` 对着 `.github/workflows/e2e.yml` 全过 | foundation | F2 之前 | 已修待核对 | 5055bec（暂存副本已移进 `.github/`、删掉 `stage0/`；下次审查确认后改"已关闭"） |
| RK-049 | 3.2b 审查 r15 的 R7-F5；3.2b 审查 r16 的 R7-F5 | 交接步骤没写启用槽位时只给 manual-test 设 PREVIEW_SCHEMA_MODE=shared、共享测试库凭据收窄到 integration 和 manual-test | F1 开跑时的地基欠账 PR 修 | 按 `docs/stage0-report.md` 第 3.1 节逐项核对 Vercel 的分支级变量 | foundation | F2 之前 | 已修待核对 | 5acc8a8（下次审查确认后改"已关闭"） |
| RK-050 | 3.2b 审查 r15 的 R7-F6；3.2b 审查 r16 的 R7-F6 | 真实读取披露的联调步骤没写读回后按两个运行编号清理并确认无残留 | F1 开跑时的地基欠账 PR 修 | E3 动作 3 按 `docs/acceptance-script.md`"真实读取披露"实跑一次，记下运行编号与清理读回 | foundation | F2 之前 | 已关闭 | fa1ea17（文档已补；E3 实跑后改"已关闭"）；2026-12-31 E3 实跑 run=rc202612311420301c0a：两个范围清理与读回都是 cleaned、各表为空 |
| RK-051 | 3.2b 审查 r15 的 R10-F3；3.2b 审查 r16 的 R10-F3 | E3 交接步骤没写人工读回后按运行编号清理成功与故意失败两组样板记录（P3） | F1 开跑时的地基欠账 PR 修 | E3 动作 3 实跑：读回 `cleaned`、各表为空、`lookup` 两次 `found:false` | foundation | F2 之前 | 已关闭 | fa1ea17（文档已补；E3 实跑后改"已关闭"）；2026-12-31 E3 实跑：读回 cleaned、各表为空，lookup external 与 failure 两次都是 found:false |
| RK-052 | 3.2b 审查 r15 的 R14-F6；3.2b 审查 r16 的 R14-F6 | 交接第 3.1 节仍要求移动已清掉的 stage0/github 工作流副本、从只返回状态的深度健康探针核对数据库角色（P3） | F1 开跑时的地基欠账 PR 修 | 按当前 `.github/workflows/` 与 S-81 身份探针 `GET /api/debug/run?op=identity` 逐项核对第 3.1 节 | foundation | F2 之前 | 已修待核对 | 6e9d566（下次审查确认后改"已关闭"） |
| RK-053 | PR #45 审查 r3 的 F1 | 份额断言按标签读数值时可能读到隐藏或相邻的数字 | 你决定后改 | 地基修订（带批准记录）重做 #45 时补测：隐藏元素与相邻数字各一条 | foundation | F2 | 未关闭 | 发起人 A 规则记欠账（P2 不挡合并），2026-12-31；2026-12-31 integration 重建后 #45 没带进来，随地基修订一起重做；最迟在 F2-testnet 之前 |
| RK-054 | PR #45 审查 r3 的 F2 | 份额格式要求会把"份额：0.2778"这种写法判错 | 你决定后改 | 同上；follow 板块若被误拒走 locked-test-erratum | foundation | F2 | 未关闭 | 发起人 A 规则记欠账（P2 不挡合并），2026-12-31；最迟在 F2-testnet 之前 |
| RK-055 | PR #45 审查 r3 的 F3 | 披露去重断言让全零 sourceHash 也能通过 | 你决定后改 | 同上，补一条全零哈希被拒的用例 | foundation | F2 | 未关闭 | 发起人 A 规则记欠账（P2 不挡合并），2026-12-31；最迟在 F2-testnet 之前 |
| RK-056 | prices 审查 r4 的 F1 | 漏跑的交易日不计入连续缺数，停买判断会晚 | 你决定后改 | fix/prices-1：5 日失败、6 日漏跑、7 日失败，到 7 日应停买 | prices | F2 | 未关闭 | 发起人 A 规则记欠账（P2 不挡合并），2026-12-31；最迟在 F2-testnet 之前 |
| RK-057 | prices 审查 r4 的 F2 | 复权变化后只回当天的响应会让当天恢复可用，库里留着旧口径日线 | 你决定后改 | fix/prices-1：记"待重算"，补齐历史后才清，期间当天读数为无法判断 | prices | F2 | 未关闭 | 发起人 A 规则记欠账（P2 不挡合并），2026-12-31；最迟在 F2-testnet 之前 |
| RK-058 | prices 审查 r4 的 F3 | 周线、月线描述性指标（均线、13 周高点）跨过日历缺口取窗口 | 你决定后改 | fix/prices-1：按相邻日历周、月取窗口，缺周期写空 | prices | F2 | 未关闭 | 发起人 A 规则记欠账（P2 不挡合并），2026-12-31；最迟在 F2-testnet 之前 |
| RK-059 | prices 审查 r4 的 F4 | 读响应体超时与 AbortError 没被认作网络错误 | 你决定后改 | fix/prices-1：TimeoutError、AbortError 归入 fetch-network，补连续三天用例；地基 http.ts 响应体超时另记建议 | prices | F2 | 未关闭 | 发起人 A 规则记欠账（P2 不挡合并），2026-12-31；最迟在 F2-testnet 之前 |
| RK-060 | PR #46（r17-F2） | e2e.yml 读槽位状态失败时没有退出 1 | 你决定后改 | 随 #45 地基修订一起重做，经 main 同步带进 integration | foundation | F2 | 未关闭 | 发起人 A 规则记欠账（P2 不挡合并），2026-12-31；2026-12-31 撤回原因：配套用例改 src，不能经 main 同步；最迟在 F2-testnet 之前 |
| RK-061 | PR #80 审查 r11 F1 | 公司宣布二期工程延期超过 90 天时当天不停买，要过了工期才停（取数端只记一期延期天数）；真钱试单前必须关闭 | 你决定后改 | 地基修订补二期延期天数：二期宣布延期 120 天当天停买、90 天不触发 | foundation | F2 | 未关闭 | rules 现版本合入（PR #80）时记，2027-01-02 |
| RK-062 | PR #80 审查 r11 F2 | 增发事实被后来一条待核实的披露盖掉，R3、R4 可能漏触发；真钱试单前必须关闭 | 你决定后改 | fix/rules-1：待核实不覆盖已确认的增发，补回归 | rules | F2 | 未关闭 | rules 现版本合入（PR #80）时记，2027-01-02 |
| RK-063 | PR #80 审查 r11 F3 | 历史回放漏查日内红线，回放结果偏乐观；真钱试单前必须关闭 | 你决定后改 | fix/rules-1：回放按披露时刻查红线，补回归 | rules | F2 | 未关闭 | rules 现版本合入（PR #80）时记，2027-01-02 |
| RK-064 | PR #80 审查 r10 甲方案 | 说不清归哪一季的增发（跨季发布又没写日期）只提醒、不停买；真钱试单前必须关闭 | 你决定后改 | 取数端经 W-07 给出增发事件日期或报告期，归属明确时停买 | foundation | F2 | 未关闭 | docs/decisions/rules.md 维护者决定，rules 现版本合入（PR #80）时记，2027-01-02 |
| RK-065 | PR #92 审查 r5 F2 | 网页密钥的例外没排除 CI：模拟生产或 manual-test 的 CI 会接受 `PRIVY_APP_SECRET`，超出计划第 9 节的落点 | 你决定后改 | `checkEnv` 在 CI 下拒绝网页环境里的 `PRIVY_APP_SECRET`，补回归 | foundation | F2 | 未关闭 | PR #92 合入时记，2027-01-02 |
| RK-066 | PR #90 审查 r4 F1 | 结束跟投后，已转进子账户但还没提交或核验指令的款仍可能按登记原额开退款单，随后正确的入账指令又被拒；打开跟投开关、动真钱之前必须关闭 | 你决定后改 | 返修 follow-1：开单事务里先确认资金位置，保留待核实款的入账路径 | follow | F2 | 未关闭 | PR #90 合入时记，2027-01-02 |
| RK-067 | PR #90 审查 r4 F2 | 结束跟投后，旧的待核实充值记录挡住同一登记后来核实成功的退款，指令却已记完成；打开跟投开关、动真钱之前必须关闭 | 你决定后改 | 返修 follow-1：结清被更正的旧记录，入账后有可重试的退款或赎回路径 | follow | F2 | 未关闭 | PR #90 合入时记，2027-01-02 |
| RK-068 | PR #90 审查 r4 F3 | 核实属于跟投、但没有登记的来款只发通知，没有发起人确认后开退款单的入口（计划 2.9 原路退回多一步人工）；打开跟投开关、动真钱之前必须关闭 | 你决定后改 | 补带认证的确认入口、链上来源复核、与认领互斥的退款去重 | follow | F2 | 未关闭 | PR #90 合入时记，2027-01-02 |
| RK-069 | PR #90 审查 r4 F4 | 冻结任务晚跑时拿实际冻结时刻当入围上限，超过一交易日才转进子账户的款被计入本金；打开跟投开关、动真钱之前必须关闭 | 你决定后改 | 返修 follow-1：按固定等待截止时间和实际到账时刻划分本金与退款 | follow | F2 | 未关闭 | PR #90 合入时记，2027-01-02 |
| RK-070 | PR #90 审查 r4 F5 | 格式正确但链上查不到的付款凭证让付款单一直等待，无法更正；打开跟投开关、动真钱之前必须关闭 | 你决定后改 | 补带动态码的更正入口（控制台与指令契约），保留旧凭证与核销去重 | follow | F2 | 未关闭 | PR #90 合入时记，2027-01-02 |
| RK-071 | PR #90 审查 r4 F6 | 没有当前锁时首个买入决策与截止不在同一事务（现做法时刻一致、无锁期间登记被拒）；打开跟投开关、动真钱之前必须关闭 | 你决定后改 | 地基修订：决策事务里幂等建立已截止首锁 | follow | F2 | 未关闭 | PR #90 合入时记，2027-01-02 |
| RK-072 | PR #90 审查 r4 F7 | 赎回结算和出付款单分别选付款链和地址，两步之间有新入账时付款单沿用旧链的费用精度却写新链；打开跟投开关、动真钱之前必须关闭 | 你决定后改 | 返修 follow-1：持久化结算时定下的付款目标，出单复用 | follow | F2 | 未关闭 | PR #90 合入时记，2027-01-02 |
| RK-073 | PR #90 审查 r4 F8 | 付款单没有可用的冻结入口，跟投人要求换址时旧地址仍在待付单上、控制台拒绝换址；打开跟投开关、动真钱之前必须关闭 | 你决定后改 | 返修 follow-1：经认证、按当前版本执行的冻结指令，覆盖整条换址流程 | follow | F2 | 未关闭 | PR #90 合入时记，2027-01-02 |
