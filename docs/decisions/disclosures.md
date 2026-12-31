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
8. **"都已判断"（`all_judged`）**：契约 `ScanReceipt` 由 `disclosures` 提供"是否都已判断"，但计划没写 `disclosures` 怎么知道取数和红线判断做完了，读 `facts`、`decisions` 又不在接线表里。这里取：回执完整、并且这一次扫描没有新读全的披露，才记 `true`——读全的每一份都早于这一轮，已经过了之前轮次的取数与判断（plan 1.4 同一轮里先扫描、再取数、再判断）。所以发现新披露的那一轮回执是 `false`，下一轮（下单前的 09:30 那次）没有新东西才放行；`trading-full-chain`、`trading-follow-chain` 的 `buy` 步都是这个形状。撤回：改 `scan.ts` 里 `allJudged` 那一行；要更严（核对每份都有判断记录）需要地基加一个读判断结果的契约，见"需要地基变更"。
9. **连续 3 个交易日读不到就停买**（plan 1.5、`disclosures:unread-pause`）：按回执数——一个交易日里一次完整的扫描都没有，这一天算"读不到"（清单读不到，或有一份一直没读全，都算；后者本来也让回执不可用、不下单）。从今天（不是交易日就从上一个交易日）往回数，没有回执的那天算断开，非交易日的回执不算。满 3 天经 `transition` 停买（`actor: auto`，flag `disclosures-unreadable`，basis 是这一段的第一天），同一事务里经 `enqueueAt` 写一条 `data-unavailable` 即时通知（事件键 `disclosures.pause:<第一天>`）。同一段只停一次、只通知一次；发起人恢复时这段被记为已知晓，之后有新的一段才再停。写法照 `prices` 的三日停买。
10. **任务状态**：回执完整记 `ok`；被限频推迟（适配器抛 `Deferred`）记 `deferred`；其余（清单读不到、断网、有没读全的）记 `failed`，原因只写简短代码（`list-http-403`、`http-404`、`timeout`、`blocked-page`、`not-htm`……），不带原文。
11. **漏读提醒**（`disclosures:ir-missing`，`docs/wiring.md`"漏读提醒"）：只看 IR 提醒类邮件（`classifyMessage`，退信不算），读最近 7 天的信，按 Message-ID 去重；到达满 24 小时、且 [到达, 到达 + 24 小时] 里没有一份披露发布，就写 `disclosure-missed`（`digest` 一般事项，收件人 `owner`，事件键 `disclosures.missed:<Message-ID 的 SHA-256 前 32 位>`，参数只有 `messageId` 原样和到达时间）。"EDGAR 上有没有"看库里已记的披露加这一次的 EDGAR 清单——收信可能排在本轮扫描前面；清单读不到就只看库里的（多提醒一次无妨，不影响买卖）。收信不写披露、不改系统状态、不动回执。
12. **较早的清单（SEC-04 `files`）**：监测只看 `recent`（SEC-04"监测只看新披露"）。为"一年前股数"往回读较早清单是 F2 的事（SEC-04 阶段写 F2，消费者 `facts`），这一步没做。
13. **退信**：收信只把退信排除在漏读提醒之外，不改通知状态（GM-04"退信改记失败"属于投递结果，`notify` 的事；这里不越界）。
14. **验收开关**：按手册第 10 步与 `prices` 的先例，交付时只把 `e2e/acceptance/delivered/disclosures.json` 改为 `true`（任务卡的可写路径没列它；守卫按 `flag-flip` 放行）。锁定的 7 条 e2e 只由 CI 跑，本地用 PGlite 照同一批场景重放（`src/features/disclosures/disclosures.test.ts`）。

## 需要地基变更

无必须项。可选：若要让 `all_judged` 核对"每一份都已取数并判断"（而不是第 8 条的"这一轮没有新读全的"），需要地基在接线表加一个 `disclosures` 读取判断结果（`facts` 或 `decisions`）的契约。

## 进度

- 第 1 阶段（已完成）：`scan.ts`、`inbox.ts`、`shared.ts`、`jobs.ts`；PGlite 单元测试 `disclosures.test.ts` 12 条通过（7 条锁定场景各重放一遍，另有排程、去重、发布时间、哈希、漏读判定、未知类型、限频推迟、收信排在扫描前）。`typecheck`、`lint` 通过；相关的 `src/lib/runner`、`src/runner`、`src/lib/contracts`、`src/lib/debug/run.test.ts`、`src/lib/testing/first-batch-shared.test.ts`、`src/lib/testing/disclosures-dedupe-content.test.ts`、`scenarios-a6-trading-ledger` 测试通过。
- 第 2 阶段（已完成）：`e2e/acceptance/delivered/disclosures.json` 改为 `true`（第 14 条）；`pnpm acceptance`、`pnpm secrets` 通过；读开关的 `src/runner/evidence.test.ts`、`e2e/support/delivered-gate.test.ts`、`e2e/support/notify-restart.test.ts` 通过。
- 下一步：全量 `pnpm verify` 由工作流跑；7 条锁定 e2e（桌面、手机两个视口）只由 CI 跑，本地没跑过浏览器。
