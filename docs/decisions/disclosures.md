# disclosures 决策记录

板块：`disclosures`（plan 4.2，披露监测）。任务：`disclosures.scan`、`disclosures.inbox`（`src/features/disclosures/jobs.ts`）。不建表、不加迁移，只写地基已建的 `disclosures`、`disclosure_documents`、`scan_receipts`，经 W-03 写停买、经 W-04 写通知。

## AI 代决（都可撤回、只影响测试环境与监测口径，不涉及资金、生产或"必须你"清单）

1. **排程**：`disclosures.scan` 在交易日美东 08:00、12:00、16:30、20:00（plan 1.4），另外交易日 09:30 到 15:30 每 15 分钟扫一次。plan 1.4 写的是"有待执行的买入时 09:30 起先扫一遍"，下单前要有 30 分钟内的完整回执（plan 2.6 第 5 项），报价类原因每 15 分钟重试到 15:30；`due()` 是同步的、读不了数据库，不知道有没有待执行的买入，所以这段时间一律扫。没有新披露时一次扫描只发一个清单请求，不会碰到每秒 2 次的上限（限速在 `src/lib/adapters/http.ts`）。撤回：改 `scan.ts#isDue`。`disclosures.inbox` 每天（含周末）在那四个时刻各收一次信。
2. **去重与重读**：清单按文件编号去重（同一份出现两次只记一条）。已经读全的披露不再请求；没读全的每一轮重读，只请求目录和还没读全的附件，已读全的附件留着上一轮的正文，不被这一轮的失败覆盖（`disclosures:resume` 重跑只多请求缺的那一个附件）。EDGAR 的文件不改，所以读全的不再核对。
3. **原文哈希**：附件哈希是正文 UTF-8 字节的 SHA-256；整份的 `source_hash` 是各附件按文件名排序后 `文件名:附件哈希` 逐行拼起来再算一次 SHA-256。没读全的 `source_hash` 为空。
4. **读不了的附件**：目录里不是 htm 的文件（pdf、图片……，`planDocuments` 判）也写一行附件，`complete = false`、没有正文；被拦的网页、404、超时、长度不符同样只记"没读全"，不存正文、不解析。
5. **发布时间 `filed_at`**：受理时间带时区照写；不带时区按美东（SEC-05 站长 FAQ）；没有受理时间用提交日期的美东零点。只用于排序、展示和 W-20 的"回执之后有没有新披露"。
6. **没见过的类型**（SEC-06）：照样读全，`unknown_form = true`，并写一条 `generic` 一般事项通知（`digest`，事件键 `disclosures.unknown-form:<编号>`，只带编号和类型），同一份只提醒一次。
7. **扫描回执**：每次扫描写一条：`scanned_at` 是本轮时刻；`complete` = 清单读到、没有被打断、清单里每一份都读全；`latest_accession` 是清单里发布时间最新的那份（不论读没读全）；`unread_accessions` 列出没读全的编号。清单读不到时 `complete = false`、`latest_accession` 为空。
8. **"都已判断"（`all_judged`，审查 F1 已否决原判断）**：当前实现把完整且没有新读全披露的扫描记为 `true`。只运行两轮扫描就能让 W-20 返回可用，即使从未取数或检查红线。`disclosures.test.ts` 的 `scan-receipt` 用例记录了这个行为。计划 2.6 第 5 项要求每份披露读全、取数并完成红线判断，排程（计划 1.4）无法证明这些步骤成功。交付前必须落实下面的地基修订。
9. **连续 3 个交易日读不到就停买**（plan 1.5、`disclosures:unread-pause`）：按回执数——一个交易日里一次完整的扫描都没有，这一天算"读不到"（清单读不到，或有一份一直没读全，都算；后者本来也让回执不可用、不下单）。从今天（不是交易日就从上一个交易日）往回数，没有回执的那天算断开，非交易日的回执不算。满 3 天经 `transition` 停买（`actor: auto`，flag `disclosures-unreadable`，basis 是这一段的第一天），同一事务里经 `enqueueAt` 写一条 `data-unavailable` 即时通知（事件键 `disclosures.pause:<第一天>`）。同一段只停一次、只通知一次；发起人恢复时这段被记为已知晓，之后有新的一段才再停。写法照 `prices` 的三日停买。
10. **任务状态**：回执完整记 `ok`；被限频推迟（适配器抛 `Deferred`）记 `deferred`；其余（清单读不到、断网、有没读全的）记 `failed`，原因只写简短代码（`list-http-403`、`http-404`、`timeout`、`blocked-page`、`not-htm`……），不带原文。
11. **漏读提醒**（`disclosures:ir-missing`，`docs/wiring.md`"漏读提醒"）：只看 IR 提醒类邮件（`classifyMessage`，退信不算），读最近 7 天的信，按 Message-ID 去重；到达满 24 小时、且 [到达, 到达 + 24 小时] 里没有一份披露发布，就写 `disclosure-missed`（`digest` 一般事项，收件人 `owner`，事件键 `disclosures.missed:<Message-ID 的 SHA-256 前 32 位>`，参数只有 `messageId` 原样和到达时间）。"EDGAR 上有没有"看库里已记的披露加这一次的 EDGAR 清单——收信可能排在本轮扫描前面；清单读不到就只看库里的（多提醒一次无妨，不影响买卖）。收信不写披露、不改系统状态、不动回执。
12. **较早的清单（SEC-04 `files`）**：监测只看 `recent`（SEC-04"监测只看新披露"）。为"一年前股数"往回读较早清单是 F2 的事（SEC-04 阶段写 F2，消费者 `facts`），这一步没做。
13. **退信**：收信只把退信排除在漏读提醒之外，不改通知状态（GM-04"退信改记失败"属于投递结果，`notify` 的事；这里不越界）。
14. **验收开关**：按手册第 10 步与 `prices` 的先例，交付时只把 `e2e/acceptance/delivered/disclosures.json` 改为 `true`（任务卡的可写路径没列它；守卫按 `flag-flip` 放行）。锁定的 7 条 e2e 只由 CI 跑，本地用 PGlite 照同一批场景重放（`src/features/disclosures/disclosures.test.ts`）。

## 需要地基变更

**必须项（F1，手册 3.1c 的 B 类地基修订）**。W-07 提供事实，W-08 提供决策，现有接口无法证明指定编号和原文版本已经完成取数和红线判断。W-20 核对回执的新鲜度和覆盖情况，并信任其中的 `all_judged`。缺少的凭据跨越 `disclosures`、`facts` 和 `rules`，涉及本任务范围外的共享契约。本轮决定搁置 PR #60，请维护者在驾驶舱发起单独的地基返修任务，由另一模型家族按更严清单审查并按高保障档放行。计划 2.6 第 5 项和问卷 Q7 已规定证据不足就不买，无需重新选择买入规则。

- **推荐**：给取数与红线判断定义可核对的完成凭据，按运行范围、披露编号和原文哈希匹配。凭据缺失、未完成或对应旧原文时，回执保持 `all_judged = false`。用 Mock 回归覆盖只扫两轮仍被 W-20 拒绝、凭据只覆盖部分披露、哈希不符，以及所有凭据齐全后才可用。
- **备选与撤销**：可推迟地基返修，先继续不依赖该凭据的板块，PR #60 保持待处理。返修任务启动后可在合入前撤回方案并继续搁置。若合入后需要撤销，通过另行审查的修订维持缺凭据即拒绝的行为，再重新交付。

**板块内待返修**：地基契约就绪后，同一轮板块返修还要处理 F2 和 F3。F2 在扫描外呼前持久化本轮不完整回执，完成时更新同一条回执，并用响应体读取抛错的 Mock 验证 W-20 拒绝沿用上一条有效回执。F3 按接线表原样保存合法的长 Message-ID，用具有相同长前缀的两个合成标识核对参数与去重。W-04 已支持长度至 2000 的字符串。

## 进度

- 第 1 阶段（已完成）：`scan.ts`、`inbox.ts`、`shared.ts`、`jobs.ts`；PGlite 单元测试 `disclosures.test.ts` 12 条通过（7 条锁定场景各重放一遍，另有排程、去重、发布时间、哈希、漏读判定、未知类型、限频推迟、收信排在扫描前）。`typecheck`、`lint` 通过；相关的 `src/lib/runner`、`src/runner`、`src/lib/contracts`、`src/lib/debug/run.test.ts`、`src/lib/testing/first-batch-shared.test.ts`、`src/lib/testing/disclosures-dedupe-content.test.ts`、`scenarios-a6-trading-ledger` 测试通过。
- 第 2 阶段（已完成）：`e2e/acceptance/delivered/disclosures.json` 改为 `true`（第 14 条）；`pnpm acceptance`、`pnpm secrets` 通过；读开关的 `src/runner/evidence.test.ts`、`e2e/support/delivered-gate.test.ts`、`e2e/support/notify-restart.test.ts` 通过。
- 第 3 阶段（审查决定）：PR #60 的 `11f61fd` 在 CI 通过 `verify`、`guard` 和浏览器验收（锁定用例桌面 7/7、手机 7/7）。独立审查第 1 轮为 `human`。本步只记录搁置原因及恢复条件，待独立地基返修放行后恢复板块返修并重新验证。
- 第 3 阶段补记（搁置，等你决定）：审查第 1 轮（被审提交 `11f61fdd4e01bac5ed6a06a8a705f42a00d9f97d`）结论 `human`，必修 F1（P1）、F2、F3（P2），建议 F4–F7。F1 缺的是跨 `disclosures`、`facts`、`rules` 的共享契约，属于"做不了"里的"缺共享契约"，按 needs-human 搁置。`classify-failure.mjs --show 60 11f61fd…` 输出 `none`（不是基础设施红）；没有 `local/judge/*/stop.md`。没有改代码，现场留在 `module/disclosures`。

## 人工单

- 类别：B（地基修订 `foundation-repair`，缺共享契约：取数与红线判断的完成凭据；不涉及资金、生产、新账号或推翻问卷答案）
- 待决定事项：要不要另开一个地基返修任务，给 W-07（取数）和 W-08（红线判断）补上按运行范围、披露编号和原文哈希核对的完成凭据，让 `disclosures` 只在凭据齐全时把回执记为 `all_judged = true`；还是先推迟，让 PR #60 保持待处理
- 推荐：★ 批准在驾驶舱另开地基返修任务（B 类，另一模型家族按 `.ai/prompts/strict-review.md` 审查，按档位放行），内容照上面"需要地基变更"的推荐；地基合入后对本板块续做一轮返修，一并修 F1–F3，每条配 PGlite Mock 回归（其他选项：推迟到下一批，PR #60 不合并；找人看 F1 的契约设计）
- 证据：`local/review/disclosures/r1/result.md`、`local/review/disclosures/latest.md`（被审提交 `11f61fdd4e01bac5ed6a06a8a705f42a00d9f97d`，结论 human）；F1 `src/features/disclosures/scan.ts` 第 196–199 行与 `disclosures.test.ts` 第 150–160 行；F2 `scan.ts` 第 153–159 行、`src/lib/adapters/http.ts` 的 `response.text()`；F3 `src/features/disclosures/inbox.ts` 第 57 行对照 `docs/wiring.md` 第 287 行；CI 的 `verify`、`guard`、e2e（桌面 7/7、手机 7/7）都通过；`classify-failure.mjs --show 60` 输出 `none`
- 最迟决定时间：没有外部截止时间；建议在 2027-01-04（下一个交易日）美东 20:30 之前决定，最晚在 F2 测试网开跑之前（F1–F3 的门都是 `F2-testnet`）
- 暂缓时继续项：不依赖 W-20 回执 `all_judged` 的板块照常进行；依赖 `disclosures` 的板块等待，不跳过；PR #60 保持草稿，不合并；F4–F7 作为建议项跟踪
- 恢复条件：地基返修 PR 合进 `main` 并给出凭据接口后，你在 PR #60 上用 `node .ai/bin/approvals.mjs decide` 留下决定评论（或写进任务说明），再用 `ledger.sh redo disclosures` 从 `fix` 续做，范围 F1–F3，之后重跑 verify、CI 与独立审查
- 撤销办法：地基返修合入前可直接取消该任务，本板块继续搁置；合入后要撤销，只能经另行审查的修订，并保持"缺凭据即拒绝"；本板块的返修只在 `module/disclosures` 上追加提交，合进 `integration` 前都不生效，不要的用 `git revert`（不改写历史）
