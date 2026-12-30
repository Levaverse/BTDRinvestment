# E1b 返修（l2）：夹具、场景与锁定用例

- 分支：`stage0-e1b/l2`，从 `stage-0` 的头 `f0fc172` 开出，只往上追加提交
- 依据：E1b 契约缺口审计 `contract-gaps.md`（Codex，被审提交 `f0fc172`）；标准是 `docs/plan.md`，CR 已并回
- 范围：`e2e/fixtures/**`、`e2e/acceptance/**`、`e2e/support/**`（`required-tests.json` 没动）、`docs/wiring.md` 的"场景约定"一节（只在末尾追加 14 条），以及对应的单元测试。场景单测按这个仓库的惯例放在 `src/lib/debug/`，新开了一个文件 `src/lib/debug/scenarios-e1b-l2.test.ts`，没改已有的测试文件
- 检查：只跑了与范围有关的单元测试，命令是 `corepack pnpm vitest run src/lib/debug/ e2e/support/ --maxWorkers=1`，22 个文件、546 条全部通过。另跑了 `node .ai/bin/required-tests.mjs check`（134 条用例，ok）和 `node .ai/bin/spec-lint.mjs`（35 个文件，0 处问题）。没跑 typecheck、lint、build、Playwright，也没连数据库（PGlite 是进程内的测试库）
- 先确认缺口：在 Git 忽略的 `local/` 下用 `f0fc172` 开了一个临时工作树，把两个新测试文件放进去跑。每条"补好之后"的检查在那里都失败（16 条失败）；"原场景证明不了"那几条对照检查在那里照样通过。跑完已删掉临时工作树

## 逐条

| 编号 | 结论 | 改了哪些文件 | 新增或改动的用例 | 提交号 |
|---|---|---|---|---|
| G-g1-04 | 已补（发起人批准的最小勘误） | `e2e/acceptance/trading.spec.ts`、`docs/wiring.md` | 改动：`trading:pool-allocation`、`trading:follow-chain`；单测"G-g1-04 卖出分摊的符号" | 833c1bd、9461376 |
| G-g1-06 | 已补 | `e2e/fixtures/scenarios/trading-follow-chain.json`、`docs/wiring.md` | 单测"G-g1-06 跟投全链路起点的披露经 W-06 读得回完整正文" | 833c1bd、9461376 |
| G-g2-09 | 已补 | `e2e/fixtures/scenarios/follow-showcase.json`、`e2e/acceptance/follow.spec.ts`、`docs/wiring.md` | 追加：`follow:public-view`（子运行 `expired-buy`）；单测"G-g2-09" | 88b2123、9461376 |
| G-g3-04 | 部分补（只做专用场景与锁定用例那一半，另一半要别的线配合） | 新增 `e2e/fixtures/scenarios/console-follower-approve.json`；`e2e/acceptance/console.spec.ts`、`docs/wiring.md` | 改动：`console:follower-approve`；单测"G-g3-04" | 88b2123、9461376 |
| G-g4-06 | 已补 | `e2e/fixtures/scenarios/rules-scout.json`、`docs/wiring.md` | 单测"G-g4-06" | 0df044a、9461376 |
| G-g4-07 | 已补（改法与审计员建议不同，理由见下） | 23 个 `e2e/fixtures/scenarios/rules-*.json`、`docs/wiring.md` | 单测"G-g4-07"（覆盖全部场景和变体） | 0df044a、9461376 |
| G-g4-08 | 已补（改法与审计员建议不同，理由见下） | `e2e/fixtures/scenarios/rules-current.json`、`e2e/acceptance/rules.spec.ts`、`docs/wiring.md` | 追加：`rules:current-no-buy`；单测"G-g4-08" | 0df044a、9461376 |
| G-g4-09 | 已补 | 新增 `e2e/fixtures/scenarios/rules-red-flag-ack-resume.json`；`e2e/acceptance/rules.spec.ts`、`docs/wiring.md` | 追加：`rules:red-flag-ack`（子运行 `resume`、`resume-new-basis`）；单测"G-g4-09" | 0df044a、9461376 |
| G-g4-10 | 已补 | `e2e/fixtures/scenarios/rules-red-flags.json`（追加变体 `R3-only`）、`e2e/acceptance/rules.spec.ts`、`docs/wiring.md` | 追加：`rules:red-flags`（子运行 `r3-only`）；单测"G-g4-10" | 0df044a、9461376 |
| G-g4-11 | 已补（发起人批准的追加） | 新增 `e2e/fixtures/scenarios/rules-replay-late-trend.json`；`e2e/acceptance/rules.spec.ts`、`docs/wiring.md` | 追加：`rules:replay`；单测"G-g4-11" | 0df044a、9461376 |
| G-g5-04 | 已补 | `e2e/fixtures/scenarios/notify-once.json`，顺带改了 `delivery-sample.json`、`outbox-sample-notes.json`；`docs/wiring.md` | 单测"G-g5-04"（覆盖全部固定时钟的场景） | bcd01e9、9461376 |
| G-g5-05 | 已补 | `e2e/fixtures/scenarios/notify-fallback.json`、`e2e/acceptance/notify.spec.ts`、`docs/wiring.md` | 追加：`notify:fallback`；单测"G-g5-05" | bcd01e9、9461376 |
| G-g5-06 | 已补（发起人定：保留计划 4.7，没照推荐做） | `e2e/acceptance/notify.spec.ts`、`docs/wiring.md`（场景本来就符合 4.7，没改） | 改动：`notify:waiting-owner`；单测"G-g5-06" | bcd01e9、9461376 |
| G-g7-05 | 已补（发起人批准的追加） | `e2e/acceptance/foundation.spec.ts`，新增 `e2e/support/acceptance-runs.test.ts`；`docs/wiring.md` | 追加：`foundation:cleanup`（一行）；单测 `acceptance-runs.test.ts` | 2a90ea7、9461376 |

报告本身在最后一个提交里，就是收录这份文件的那个提交。

## 各条说明

### G-g1-04 卖出分摊的符号

- 缺口确认：W-28 `holderAllocation`（`src/lib/contracts/follow.ts:217`）把卖出成交的数量乘以 −1 后与分摊合计比较；`fills.quantity` 有约束 `check (quantity > 0)`；`docs/wiring.md`"赎回卖出"写明"股数为负"。锁定断言 `trading.spec.ts` 原来要求确认卖出的分摊为正，赎回卖出的分摊合计等于正的成交数量，照契约实现的代码过不了。单测在 PGlite 里写入一笔卖出：分摊为正时 `holderAllocation` 抛 `AllocationMismatchError`，为负时读回成功。
- 先核对了计划对符号的写法：`docs/plan.md` 2.9、4.5 只写"按份额分摊、合计等于这笔成交"，没规定符号；接线表"场景约定"写的是卖出为负。两者不冲突，所以按负股数改正。
- 改正内容：`trading:pool-allocation` 里两人的卖出分摊改为 `0 - 最大余数法结果`，合计改为 `0 - sold`，并追加"成交数量为正"；`trading:follow-chain` 的赎回卖出分摊合计改为 `0 - 成交数量`，并追加"每条分摊为负""成交数量为正""发起人账本股数等于他的买入分摊（赎回不碰发起人的份额）"。手续费、成交数量、持仓扣减的断言都没动。

### G-g1-06 跟投全链路起点的正文

- 缺口确认：W-06 `readComplete` 遇到没有 `disclosure_documents` 的披露就跳过。在 `f0fc172` 上灌入起点后，`readComplete` 返回空列表。
- 改法：在起点追加同编号的一行正文（`complete`，`sha256`、`bytes` 按正文的 UTF-8 字节算），三条预置事实的 `quote` 逐字放在正文里。举一反三：EDGAR Mock 追加这个编号的 `GET /index.json:<编号>` 和 `GET /document/<编号>/synthetic6k.htm`，返回同一份正文，这样 `buy` 步的 `disclosures.scan` 重读时得到同样的哈希。原有的披露行和 `source_hash` 没改。

### G-g2-09 展示页的过期买入决策

- 缺口确认：原场景最近一条是 `no-buy`。只把"过期的买入决策"滤掉的实现，在原场景上和正确实现读到的日期一样（单测里有这条对照）。
- 改法：追加变体 `expired-buy`，内容是一条 2027-01-20 的买入决策，`valid_until` 为 2027-01-27，有一条已过期的轮次，还带合成的追高上限 3.4567 和依据里的 2468 股。锁定用例另开一个运行，核对页面显示 2027-01-20，也不出现 3.4567、2468 和原有的敏感值。结论文字在名称表（计划第 14 节冻结）里没有对应条目，计划 379 行也只要求展示"条件状态和结论日期"，所以页面上只按日期核对；结论 `buy` 在单测里经 W-32 `showcase` 读回核对。

### G-g3-04 批准与撤销专用场景

- 缺口确认：`docs/plan.md` 2.9（253 行）写"还没登记跟投的人，发起人可以撤销批准"。原场景里 B 已有三条 `follow_claims`，其中一条已确认到账，锁定用例却要求 B 有撤销按钮。单测按 2.9 的门槛算，原场景里没有一个人可以撤销。
- 改法（发起人按推荐答复）：新增 `console-follower-approve`，继承 `console-followers`，追加从未登记的 C（签名钱包 `0x…f3`）。`console:follower-approve` 改用这个场景，撤销的整套断言（按钮可见、没填码不能提交、填码提交得到 `revoke-follower` 指令、核验后为已核验）由 B 换到 C。B 留作"已登记但没计入本金"的对照：名单里有 B，但没有撤销按钮；直接 `POST /api/commands` 撤销 B 得到 409，`commands`、`command_secrets` 的行数都不变。用例标题没改。
- 另一半（读"已计入本金、是否登记过"的导出，以及 W-36 的 409 拒绝）不在我的范围，写在下面"需要别的线配合"。

### G-g4-06 rules-scout 的 V-13

- 缺口确认：`run.ts` 用 `loadRules({...规则文件, ...rulesOverride})` 合并规则。基准场景没写覆盖值，规则文件正式录入 V-13 以后，基准场景就会跟着变成"有记录"。单测模拟规则文件已有 V-13：在 `f0fc172` 上，基准场景读到的是那条记录。
- 改法：基准场景写 `data.rulesOverride.v13: null`。`with-v13` 变体经 `deepMerge` 仍能拿到它自己的合成记录（单测核对了这一点）。没有别的场景继承 `rules-scout`。

### G-g4-07 事实单位

- 缺口确认：23 个 `rules-*` 场景里有 153 行事实的 `unit` 写的是 `n/a`。单测从 `docs/wiring.md`"事实键"表解析出单位，逐行对照全部场景和变体，在 `f0fc172` 上有 153 处不符。
- 改法与审计员建议不同：审计员建议"灌种时按事实键映射补单位"，那要改 `src/lib/debug/seed.ts`，不在我的范围，而且灌种时偷偷改写场景里写的值，读场景的人看不出来。我直接把夹具里的单位改正为契约单位（bool、usd、ratio、pct、date、quarters），只改 `unit`，不改值。改之前核对过，这 153 行的值都符合各自单位的写法。

### G-g4-08 2026-12 真实读数

- 缺口确认：`docs/changes.md` CR-007 第 5 条登记的 V-6 实测值是流动比率 0.8165、总股本同比 +24.56%；场景里写的是 0.85、21.00。
- 改法与审计员建议不同：审计员建议再追加一条"带 CR-007 来源的更正事实"，让任务按披露时间读到更正值。那样同一个键、同一期间会有两条确认事实，要靠 G-g4-04 还没交付的"按披露时间读取"契约去挑一条，结果反而不稳。我直接把这两条值改正为 CR-007 的值；改正后照样不满足条件（0.8165 < 1，24.56 > 15）。锁定用例追加两组断言：读回的三个值与 CR-007 一致；先锋仓、确认仓、升级仓各有一条按自己原因不满足的条件，依据非空。

### G-g4-09 从停买经已核验的恢复指令开始

- 缺口确认：原场景直接预置了恢复后的 `system_state` 和已知晓的红线，没有 `commands`，所以从"已核验的恢复指令"到"规则任务"这一段没有被同一个场景证明过。
- 由谁执行指令：计划 W-10 把 `rules` 列为 `rules:red-flag-ack` 的消费者，无上游时"场景预置已核验指令"。所以新场景只预置停买状态和一条已核验、未执行的 `resume` 指令（带 `pauseSeenAt`），步骤只跑 `rules.decide`：它经 `verifiedCommands` 读到指令，再经 W-03 `transition` 执行。这样不依赖 `console.commands`（E1c 只有地基和 `rules` 参考实现时也能跑）；`transition` 对同一条指令只执行一次，所以 `console.commands` 先执行了也没关系。这条约定写进了"场景约定"。
- 锁定用例追加两个运行：恢复指令变为 `done`，`pause_level` 变为 `none`，`acknowledged_flags` 里有 R4/…022，有一条带这个 `command_id` 的恢复事件，没有非预置的停买事件和红线；`new-basis` 运行里由 `rules.decide` 写一条停买事件和 …031 的红线。单测在 PGlite 里实际调用 `verifiedCommands` 和 `transition`，证明这份夹具走得通，同一条指令不能执行第二次。

### G-g4-10 只触发 R3 的变体

- 缺口确认：原 R3 变体的随市增发净筹是 1.5 亿美元，同时满足 R4（最近一季超过 1 亿）。第二天更正现金流后 R3 不成立，但 R4 仍成立。单测按计划 2.4 的 R3、R4 条件分别算第一天和第二天的结果，原变体是 (R3, R4) = (真, 真) → (假, 真)。
- 改法：追加变体 `R3-only`：随市增发净筹 0.4 亿美元，`atm_new_or_expanded` 为 false，`other_offering` 为 true，算出来是 (真, 假) → (假, 假)。锁定用例追加：第一天由 `rules.decide` 写的红线只有 R3，状态为停买；第二天仍只有 R3，仍停买，没有恢复事件。原 R3 变体和原来的断言都没动。

### G-g4-11 回放

- 缺口确认：原用例只比较两轮的 `details.triggers`，第二轮失败、只预置任务结果、固定返回 2027-01-11 的实现都能通过。
- 改法（发起人批准的追加）：追加"第二轮 `status` 为 ok""两轮 `job_runs` 由 runner 写（`produced_by` 为 `foundation.run-cycle`）、有完成时间""没有预置的任务记录"。新增 `rules-replay-late-trend`，它与原场景只差 2027-01-11 到 01-15 五天的周线信号（改为 false，突破点为空），单测逐项核对过只差这五天。用例要求新场景两轮都成功、结果一致，触发日包含 2027-01-19、不含那五天，与原场景的结果不同。

### G-g5-04 通知的产生时间

- 缺口确认：`notify-once` 的通知没写 `created_at`，入库时取数据库的当前时间（2026 年底起已晚于场景的 2027-01-05），按"产生时间不晚于本轮时刻"筛投递候选的实现会漏掉它。
- 改法：写 `~clock-1m`。举一反三：单测扫了全部固定时钟的场景和变体，又找到两个同样没写的，`delivery-sample`、`outbox-sample-notes`，都是地基样板。一并补上，样板任务不读 `created_at`，不影响它们的锁定用例。

### G-g5-05 心跳那一轮的应跑任务

- 缺口确认：W-19 `cycleHealthy` 要求至少一个应跑任务。`restart`、`s5` 两步只跑 `notify.heartbeat`，排除心跳自身以后，应跑任务为零，`s5` 不可能恰好发一次心跳。单测扫了全部场景，只有这两步是这种情况。
- 改法：两步都在心跳之前加上 `foundation.self-check`。锁定用例追加两步自检为 ok 的断言，原有的心跳断言不变。

### G-g5-06 等你处理（保留计划 4.7）

- 发起人定的是：不照推荐（推荐会推翻 4.7"超过 48 小时没解决的问题立即发邮件"），保留 4.7。
- 推演：night（59 小时）照常投递一次，明确失败，记 `failed`。next-day（71 小时）是下一轮，重试一次又明确失败，"同一事件最多 2 次"用满，记 `given_up`（`docs/wiring.md`"送达状态"，发起人 2026-12-29 定）。原断言要求最终为 `failed`，只有把首次投递推迟到次日才成立，与 4.7 冲突。
- 改正：最终状态改为 `given_up`；追加 night 后有一条提醒、一次失败、状态为 `failed`，next-day 后两次失败。"47 小时不提醒""只再提醒一次""夜里 Mock 最多收到一封""处理已超期单独一条、状态级"这些断言都保留。
- 场景没改：三步各跑一次投递，Mock 总是失败，付款单的年龄是 47、59、71 小时，已经符合 4.7 和重试规则（单测核对了这几点）。这和交代里"把场景也改成与 4.7 一致"的说法不同，因为场景本身不需要动。

### G-g7-05 第二个运行交给公共夹具清理

- 缺口确认：`foundation:cleanup` 自己 `new Run(page, …-b)` 登记第二个运行，却没有加进 `run.children`。静态检查在 `f0fc172` 上报出了 `foundation.spec.ts`。
- 改法（发起人批准的追加）：登记成功后追加一行 `run.children.push(other)`。用例走完时 `other` 已经清理过，公共夹具再清一遍会返回 200（已清理的运行可以重复清理，用例第 158 行本身就靠这一点），读回仍是 cleaned、各表为空。用例原有的断言都没动。新增 `e2e/support/acceptance-runs.test.ts`，以后有锁定用例自己登记了运行却没交给夹具，会被这个测试找出来。

## 顺带补的

- G-g5-04：`delivery-sample.json`、`outbox-sample-notes.json` 的预置通知补了 `created_at`。
- G-g1-06：`trading-follow-chain` 的 EDGAR Mock 追加了同一编号的附件清单和正文。
- G-g4-07：单位检查覆盖全部场景，不只 `rules-*`。目前非 rules 场景都已符合。
- G-g5-05：心跳检查覆盖全部场景，目前只有 `notify-fallback` 的那两步有问题。
- 看过但没改的：`rules-*`、`follow-lock` 预置了"已读全"的披露头却没有正文行。这些任务只经 W-07 读事实，取披露发布时间那部分归 G-g4-04 的新契约，不经 W-06，所以不需要补正文行。`trading-stale-evidence` 的新披露故意没有正文，那正是 G-g1-02 要拦下的情况。

## 需要别的线配合

1. **G-g3-04 的另一半：跟投人"已计入本金、是否登记过"的读入口**
   - 要改：`src/lib/contracts/follow.ts`（或审计建议的那个新导出），以及 `docs/wiring.md` 的 W-31 补充行。
   - 改什么：追加一个导出，按运行范围和跟投人返回 `follow_deposits` 已计入的本金，以及 `follow_claims` 里是否有过登记（任何状态都算）。不改已有的 `approvedFollowers`、`openClaims` 的签名。
   - 为什么：`console` 只能经已列出的接线判断谁能撤销，现有的 `approvedFollowers` 不带这两项。
2. **G-g3-04：W-36 追加一种拒绝**
   - 要改：`docs/wiring.md` 的 W-36 行或 W-36 补充（"契约补充"一节）。
   - 改什么：写明 `kind: "revoke-follower"`（`target` 为跟投人编号，`payload.followerId` 同值，可另带 `payload.privyUserId`），对象已有任何 `follow_claims` 或已计入本金时返回 409，`commands`、`command_secrets` 都不写。
   - 为什么：改正后的 `console:follower-approve` 按 409 核对，现有 W-36 只登记了 401、403、400。如果那条线另定了状态码或正文格式，要同步改这条锁定断言（只有我改的那一行）。
3. **G-g4-09：任务名表里 `rules.decide` 的说明追加"执行已核验的恢复指令"**
   - 要改：`docs/wiring.md`"任务名"表，以及 W-10 补充行（如果那条线要登记）。
   - 改什么：`rules.decide` 在当日判断前，经 W-10 读到已核验、未执行的 `resume` 指令时，经 W-03 执行。我已经写在"场景约定·已核验的恢复指令"里，没碰任务名表。
   - 为什么：依据是计划 W-10 的消费者列表里有 `rules:red-flag-ack`，任务表的"做什么"一栏现在没写这一项。
4. **G-g5-04（说明，不阻塞）**：`src/lib/debug/seed.ts` 不需要改。如果有线打算"灌种时按场景时钟自动补 `created_at`"，要和这里在夹具里写明 `created_at` 的做法保持一致，二选一。

## 小决定（可撤回）

- G-g4-07、G-g4-08：直接改正夹具里的值，没有追加"灌种映射"或"更正事实"。撤回办法：还原这两个提交里的 JSON 改动，再按审计员的办法补。
- G-g4-09：由 `rules.decide` 执行恢复指令（依据是计划 W-10 的消费者列表）。撤回办法：如果改由 `console.commands` 执行，在 `rules-red-flag-ack-resume` 的步骤里，`rules.decide` 前面加上 `console.commands`，断言不用改。
- G-g3-04：撤销被拒的状态码定为 409，与跟投登记被拒的 409 一致。撤回办法：只改锁定用例里 `expect(denied.status()).toBe(409)` 那一行。
- 说明：提交 9461376 的说明里写了"追加 13 条"，实际追加的是 14 条，以本报告为准。
