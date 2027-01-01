# facts 决策记录

板块：`facts`（plan 4.3，取数与读条款）。任务：`facts.extract`（`src/features/facts/jobs.ts`）。不建表、不加迁移，只写地基已建的 `facts`、`model_calls`，经 W-07 写取数凭据、经 W-04 写通知。

## AI 代决（都可撤回、只影响测试环境与取数口径，不涉及资金、生产或"必须你"清单）

1. **排程**：交易日美东 08:00、12:00、16:30、20:00（plan 1.4），同一轮里排在扫描之后。一轮开始读新披露最多 10 分钟，剩下的下一轮接着读，不让积压占住 runner。
2. **先 Codex 后 Claude**：Codex 不按量计费，它读不成就不花 Claude 的额度。Claude 额度不够一次调用时两家都不发，免得白用掉 Codex 的 3 次。
3. **读哪些**：只读 550 天内发布的（最远要用一年前同期的股数，加回看 31 天和发布滞后）；股东与内部人申报（3、4、5、144、13D/G）和程序性往来（CORRESP、UPLOAD、EFFECT、CERT）不含公司事实。这两类直接记"取完数"，不送模型。撤回：`extract.ts` 的 `READ_WITHIN_DAYS`、`NO_FACT_FORMS`。
4. **状态口径**（返修 r2 改）：两家的值不同、或只有一家说有，记 `pending`；值相同但引文完整性过不了（引用找不到、只有数字和单位、数值不在引用里、日期晚于发布日、同一家给了两个值），记 `void`；值相同、引文完整，但白名单（第 22 条）任何一条不满足，记 `pending`；用满 3 次没读成，原文里提到的键记 `pending`（算取完数，凭据 `done = true`）。分项与合计对不上记 `void`，和表格同名行不符记 `pending`。`pending`、`void` 都不存值和引用，只存原因代码。两家不一致不重读：重读只给"没读成"的。
5. **两家都没提到的键不写**，规则按"缺项"不满足。模型可以整条省略没提到的键（输出上限 2000 token，全列会截断）；每条记录的六个字段仍必填、允许 `null`。
6. **长文**：提示词上限 20000（按字节估，地基常量）。放不下时只送提到相关键的段落，表格行带表头。有相关段落放不下时：这些键已确认的 `false` 一律降为 `pending`（`text-too-long`），有引文支持的 `true` 保留；没读出结论的否决键（`large_low_offering`、`financing_terms_changed`、`other_offering`、`atm_new_or_expanded`）记 `pending`，不当作"没有"。后两个是返修 r1 加的（R3 的"其他增发"、R4 的"新申报、扩大随市增发额度"同样是"没有才安全"）；整份没读成时这四个键也都记 `pending`。撤回：`keys.ts` 的 `VETO_KEYS`。
7. **另存的原始事实键**：推算 plan 2.3 的条件需要接线表没登记的输入，也写进 `facts`，带引用和编号：`revenue_usd`、`gross_profit_usd`、`ai_cloud_gross_profit_usd`、`unrestricted_cash_usd`、`capex_usd`、`digital_asset_proceeds_usd`、`tydal_rent_income_usd`、`tydal_rent_received`、`tydal_rent_receivable_increase_usd`。`rules` 不读它们。
8. **连续两季环比**：每一次环比只用同一份业绩稿里的两列；上一次环比用上一季那份稿子自己的两列。不拿旧稿的数和新稿的数直接比（CR-007 的准则变更）。
9. **"经营现金流转正"用原始经营现金流**，不剔除客户预付款：plan 2.3 只对"实质改善"写了剔除。
10. **取位往不利方向**：流动比率向下、股本同比向上，各留 4 位，不把 0.99996 写成 1、把 15.00001% 写成 15%。
11. **利率凑不齐就不给**：给了发行价、费用或净额却缺本金或到期日的，作废，不拿"票面加 1"顶替（会算低）。发行日没有单独的键，用披露发布日起算期数。浮动利率只写了基准加点、没写出总利率的，作废。公司债与项目融资按每条引文分（第 16 条），不再按全文有没有提到 Tydal 判断。
12. **48 小时通知**：按披露各一次（`facts.overdue:<编号>`），`pending` 持续期间首次出现时刻不变。额度用完每月一次（`facts.budget:<月>`）。Codex 用满 3 次没读成每天最多提醒一次，因为它额度用尽的样子还没见过（OA-07 待验）。
13. **费用结算**：服务端明确拒收（限频、额度、请求错误、过载）按 0 结算；超时、断网、拒答、截断、格式不符费用不明，预留不释放。
14. **验收开关**：按 `prices`、`disclosures` 的先例把 `e2e/acceptance/delivered/facts.json` 改为 `true`（任务卡的可写路径没列它，`AGENTS.md` 第 4 节要求改）。

返修 r1（审查回执 F1–F8，按类别统一）：

15. **一套核对规则，所有确认都过**（返修 r2 起由第 22 条的白名单取代，`claims.ts` 已删；下面第 15–18 条留作 r1 的记录，口径都并进了白名单表）：引文逐字在原文（空白折叠后比）、看得出日期或行名、数值在引文里，之后按键核对主体、期次、肯否、有符号金额。两家模型一样也先各自过这一套，任一家过不了就 `void`。规则按键的种类分，写在 `keys.ts` 的 `about`、`phase`、`yes`、`no`、`sign`、`neg` 上：
    - **是非键（事件）**：`true` 要有这个键的肯定说法（交付：delivered、accepted、commenced 等；信用证：effective、issued；增发：见第 18 条），不能有否定词（not、no、never、n't、yet to 等，原因 `negated`），不能是计划、预期、将来时、条件句（will、expected、scheduled、if、subject to、on track、substantially complete 等，`not-yet`）；`false` 要有否定词或这个键认的否定说法（`financing_terms_changed` 认 unchanged），同样不能是计划或将来时（`not-denied`、`not-yet`）。日期先去掉再看字眼，五月（May 1）不当"may"。
    - **条款数字**（利率、本金、到期日、天数）：否定词不行；拟议、意向、条件句、预期不行（proposed、indicative、non-binding、may、if、expected 等，`not-final`）。约定好的条款常写成将来时（"will mature""will bear interest"），将来时本身不算问题；"estimated net proceeds"是定价公告的写法（plan 2.3 的例子），也不算。
    - **报表数字**（季度发生额、期末余额）：预期、指引、目标不是实际数（`not-actual`）。
    - 撤回：`claims.ts` 的几个字眼表。字眼表只会让确认更少，不会让本来不确认的变成确认。
16. **主体**：Tydal 的键（交付、推迟、信用证、租金几项）引文里要写出 Tydal 或挪威，一期、二期的键还要写出是哪一期（`subject-unclear`、`phase-mismatch`）。`financing_*` 是 Tydal 项目融资：引文自己写明可转债、可交换债、公司优先票据的，`not-project-financing`；写明 Tydal 或项目融资的算；两样都没写的（"the notes"），只有整份披露没提公司债时才算，否则说不清是哪一笔，`debt-unclear`。实际利率由同一份披露里都已确认的条款算，任何一项待核实或作废，利率就不给（`derive.ts#rate`）。随市增发的键要写出 at-the-market 或 ATM，增发的键要写出增发、私募、可转债、招股书之类。锁定场景 `facts-rates` 的引文是"Notes A: ..."，全文没有公司债，照旧确认。
17. **有符号金额**：引文里的数先解析成有符号数再比。括号、负号一律是负数；`sign: "signed"` 的键（经营现金流、递延收入变动、毛利、AI 云毛利、Tydal 应收增加额）再看这个键的负数字眼（现金 used in、outflow；毛利 loss；变动 decrease），和流入字眼（provided by、generated、inflow）同时出现的说不清方向，不认；`magnitude` 的键（费用、资本开支、利息、维护支出）只比大小；其余的只认写出来的括号和负号。大小对、符号不对记 `sign-mismatch`。表格里的数本来就带符号，照旧。
18. **增发分类**：`large_low_offering` 只在两种情况下是"有"：一季随市增发净筹确认超过 1 亿美元；或引文写明公开增发、包销增发、登记直接发行（registered direct offering）或可转债。`other_offering`（R3 的其他增发）单独判断、单独记；它只在自己已确认的引文写明上面这几类时才顺带算"有"，普通股私募不升级。登记直接发行按公开增发算：它是按证券法登记、从储架上发的，可撤回（`keys.ts` 的 `LARGE_OFFERING`）。
19. **重算一致性**：每次写事实（含一轮结束时的那次），同一个事务、同一把写锁里核对本任务（`produced_by = facts.extract`）写过的全部推算行，不只这一份披露的：这次没再算出来的作废（`input-gone`），W-07 不再送出旧值。场景预置的行不动。
20. **不复用读成的输出**（返修 r2 F11 改，撤回 r1 F7 的做法）：`model_calls` 网页的数据库角色读得到，`usage` 里原来存的 `reuse`（模型字段和没核对过的引文）扩大了原始输出的可见范围。现在 `usage` 只写用量数字（`calls.ts#usageOnly`，只留数字项；用量不明的读成记 `{}`），读成的输出不跨轮保存。代价是 r1 F7 的情形又回来了：一家读成、另一家这一轮没读成，下一轮两家都重读，次数照算；读成的一方已用满 3 次的，按"没读成"记待核实、条件按不满足（保守的一边，PGlite 用例"F7/r2-F11 不复用"）。等地基给出只限后台角色读的存储再恢复复用，见"需要地基变更"。
21. **失败调用的已知用量**（r1 F8、r2 F10）：地基 W-17 的失败结果不带用量，截断、格式不符这类其实已计费的调用，费用按不明处理，最坏预留（0.15 美元）不释放，照样占本月额度，可能比实际早停读。这是保守的一边，板块内不放宽；见"需要地基变更"。

返修 r2（审查回执 F1–F11、F13，改成白名单）：

22. **确认条件的白名单**（`src/features/facts/confirm.ts` 的 `CONFIRM` 表，单一数据源；`check.ts#checkEntry` 调用）。r1 的核对是"排除不该确认的情况"，r2 审查仍在同类里找到新变体，所以改成"写明要有什么"：每个事实键必须同时满足表里的几条，任何一条不满足就 `pending`，两家一样也不能越过。依据计划 2.2–2.4、4.3 和 `docs/wiring.md`"事实键"。每一行的字段：
    - **主体绑定**（`subject`、`phase`），按分句核对：先按句号、分号分句，再在", and"", but"", while"这类带逗号的连接处切开。
      - `tydal`：分句里写 Tydal 或挪威；或同一句写了、且这一句没提别的项目。一期、二期的键还要在同一分句里写出是哪一期。
      - `project-debt`（`financing_*`）：数所在的那一句写明可转债、公司优先票据的，是公司债（`not-project-financing`）；写了别的项目（首字母大写的名字加 project、site、data center，或得州、俄亥俄等已知场地）的，是别的项目（`other-project`）；写明 Tydal 的算。没写 Tydal 的，整份披露不能提到别的项目。写明"项目融资"的算（它不会是公司可转债）。只写了债项（"Notes A""the notes"）的，整份披露还不能提到公司债、不能有两笔以上带编号的债，否则 `debt-unclear`。最后这条不要求全文写出 Tydal，见第 24 条。
      - `atm`：分句里写 at-the-market 或 ATM。`company`：不另核。
    - **事件用语**（`yes`、`object`、`except`、`announcement`，是非键为 true）：要有一个分句同时有主体、期次、事件说法和对象，且没有否定词、不是计划或将来时。
      - 交付只认已交付、已验收（要有助动词：was accepted、has been delivered and accepted）、已起租、投入运营（placed in service、commenced operations）；机械完工、基本完工、验收测试、临时验收、准备交付、调试不算（r2 F1）。
      - 增发要有公告、定价、完成这类事件词和发行类别。large_low_offering 只认公开增发、包销、登记直接发行、可转债；other_offering 另认普通股私募、PIPE。分句里有随市增发字眼时，先去掉它再找类别，所以"随市增发里卖股"不算其他增发（r2 F3）。增发的公告常写"公告拟议的增发"，"拟议"不排除。
    - **否定的适用范围**（`deny`，是非键为 false）：只认直接否定事件本身的句式。通用的有"no … was/were announced""did not announce …""there were no …"，各键另有自己的（not been delivered、remain unchanged、has not been received）。
      - 被否定的对象要覆盖这个键的类别：large_low_offering 要泛指的增发，或同时点名公开增发和可转债；other_offering 要泛指的增发，或公开、可转债、私募都点名。
      - 引文里另有肯定这件事的分句的，不算（`contradicted`）。所以"没有给已公告的公开增发定价"不能确认为"没有增发"（r2 F2）。
    - **数值形态**（`form`、`says`、`notSays`）：数要和这个键的说法落在同一个分句里。
      - 美元金额在正文里要写美元符号，有符号的按键的 `sign`、`neg` 定方向（第 17 条）；百分数要写成百分数。
      - 票面只认总利率：前面紧挨着 plus、spread、margin 的是加点；浮动利率要有 currently、all-in、initial 这类总利率说法，否则 `floating-rate`（r2 F5）。写着 effective 的是实际利率，不当票面。
      - 股数要写 shares 和 outstanding。
    - **来源位置**（`place`，以及表格引文的覆盖范围）：
      - 表格引文只用引文实际覆盖的数值格子，只有行名的不覆盖任何数，作废（r2 F6；`text.ts` 给每一行记下各数在哪一格）。
      - `deferred_revenue_change_usd` 要在现金流量表（表头或表前一段写 cash flows，或表里有经营活动的行）投资、筹资部分之前的同名行、三个月那一列里找得到这个数，找不到记 `no-cash-flow-row`。正文引文还要写变动字眼，写着 balance 的不算（r2 F8，plan 2.3）。
      - `shares_outstanding` 要在同一分句写明 Class A 和 Class V（两类合计），只有一类的记 `not-total-shares`（r2 F9）。
    - **期间长度**（`span`）：`three-months` 的键（季度发生额）在正文里要写三个月或季度，写着六个月、九个月、全年的不算；表格按列核对，`text.ts#monthsOf` 从表头读出各列的期间长度，只认三个月的列，认不出的不认（r2 F7）。代码解析表格的复核（`check.ts#sheetProblem`）也只和三个月的列比。`as-of` 要看得出日期，`terms` 不看期间。
    - 表里的字眼只会让确认更少。撤回或放宽：改 `CONFIRM` 表的那一行；放宽要另经审查，并在 `confirm.test.ts` 补正例。
23. **白名单写成测试**（`src/features/facts/confirm.test.ts`）：先核对表覆盖全部 35 个模型键、期间口径和 `keys.ts` 的取法一致。每个键至少一条正例，是非键另有 false 的正例，共 43 条，都确认。审查 r1 F1–F5 与 r2 F1–F9 的复现输入原样各一条，外加同类近邻写法，共 24 条，都是待核实或作废，原因代码逐条核对。r2 F10、F11 的记账另有两条：usage 只有用量数字；截断的 Claude 响应预留不释放。r1 F6（跨披露重算作废）、F7 的 PGlite 用例在 `facts.test.ts`。本地跑过审查回执 r2 的复现命令：F1–F9、F11 通过；F10 仍失败，要等地基，见下一节。
24. **锁定场景与"主体不明不得确认"**：r2 F4 建议主体不明的债项一律不确认。锁定场景 `facts-rates`（plan 4.3 `facts:rate`）的 8 份披露只写"Notes A: …"，全文没有 Tydal，计划要求它们得出预期利率。所以 `project-debt` 保留第 22 条的最后一档："整份披露只有这一笔债、没提公司债、没提别的项目"。得州项目、公司可转债、同一份里两笔债都不确认。这一档可撤回：锁定场景改成写明 Tydal 后，删掉 `confirm.ts#debtProblem` 的第 4 步即可。不改锁定文件。
25. **"已验收"算不算交付**（need_decision，先按计划做）：返修任务卡举例说"机械完工、验收不算"。计划 2.3"一期正式交付"写的是"已交付、已验收或已起租"，`docs/wiring.md` 的用处写"一期交付并验收"。按计划保留"已验收"，但只认正式验收的写法（was accepted、has been delivered and accepted、final/customer acceptance was achieved）；验收测试、临时验收、为测试而接收不算。要改成"验收一律不算"，删掉 `confirm.ts` 里 `DELIVERED` 的 accepted 一支即可。这属于推翻计划答案，需要你定。
26. **总股本的"两类各自核实后代码合计"没有做**：白名单只认在同一分句写明 A 类与 V 类合计的引文，单列一类的一律待核实。分两类合计要新增事实键（A 类、V 类各一个）和提示词，改动面大，本轮没做。提示词已要求引文写两类合计。结果是：只分类披露的股数，股本同比按不满足（保守）。

返修 r3（审查回执 F1–F8、F10，把"确认"门槛收到极窄，宁可多出待核实）：

27. **只看完整单元**（`src/features/facts/unit.ts#locateSentence`，`check.ts#checkEntry` 调用）。正文引文要在原文的某一段里定位到它所在的那一句，白名单核对的是这一句，不是引文片段；表格引文的单元是整行加表头。引文本身只再用来核对两条引文完整性：逐字在原文里、数在引文里（这两条仍是 `void`，锁定场景 `facts:quote-missing` 要求作废）。定位不了的待核实：
    - `multi-sentence`：跨了两句，或跨了段落；
    - `unit-ambiguous`：同样的片段落在几个不同的句子里；
    - `unit-not-found`：在正文段落里找不到（例如只在表格的数据行之间）。
    - 句子按句末标点加空格再加大写字母或数字切开；Inc.、Ltd.、U.S.、单个大写字母加句号（Notes A.）不当句末。切少了只会让单元更大、更容易待核实，不会把否定语境切掉。分号不切句，留在同一个单元里。
    - 撤回：`checkEntry` 里改回对引文核对（把 `unit` 换成 `quote`）。
28. **单义**（`confirm.ts#unitProblem`，数值另有 `check.ts#multipleValues`）。一个被用来确认的单元，出现下面任何一种就待核实：
    - `respectively`，或拿不准的说法（不实、不准确、传言、据报道、否认、是否、更正，以及"the statement / report / claim that"这类转述），原因 `hedged`。r3 F1 的"The statement that Tydal Phase 1 was delivered is incorrect"由此挡住。
    - 两个以上的日期，或落在不同季度的日期与季度，或两种期间长度（三个月与九个月），原因 `multiple-periods`。r3 F4 的两个季度日期由此挡住。季度数和余额的单元里看不出期间的，不再拿模型说的期间顶替（`quote-no-date`）。
    - Tydal 的键提到两个以上的期次（`multiple-phases`，r3 F1 的"二期已验收、一期仍在建"）；项目融资的键点名两笔以上的债（`multiple-debts`）。
    - 发行类别超出这个键的：large_low_offering 只许公开增发、可转债；other_offering、offering_announced_on 再加私募；随市增发的键只许随市增发（`mixed-categories`）。是非键为 false 时不看这一条，否定的对象按第 29 条核。
    - 租金实收：收款动词要直接落在租金上（"rent … was received""received the rent"）；同一句里有开票、押金、应收、预收的，说不清（`mixed-events`）。r3 F7 由此挡住。
    - 数值键在这一句里按自己的数值形态写出两个以上不同的数（美元金额、百分数、股数、天数；期次编号、债项编号、Class A 不算数），原因 `values-in-unit`。r3 F5 的 A 类、V 类各自股数，以及一句里的比较期数字由此挡住。浮动利率"SOFR plus 1%, currently 5%"也因此不再确认（第 22 条原来认 currently 后面的总利率）；只写一个总利率的句子照样确认。
    - 表格：一行有几列、表头却对不上各列日期的（`column-unclear`），表头写了几个日期而对不上列的（`multiple-periods`）。
    - 总股本的合计口径不变（第 26 条）：只认同一句写明 A 类与 V 类合计的一个数；代码分别核实两类再加总没有做。
29. **否定只在对象完全一致时成立**（`confirm.ts#deniedCats`、`coversKey`，r3 F3）。被否定的对象按逗号、or、nor、and 拆成并列的各项，每一项只能由发行用语组成（不能带金额、别的限定词），而且只能是一个发行类别，或者泛指的增发（"offering""offering of securities""equity offering"）。各项合起来要覆盖这个键的每一个类别：large_low_offering 要公开增发和可转债，或者泛指；other_offering 要公开、可转债、私募，或者泛指；atm_new_or_expanded 要"新设或扩大的随市增发"。所以"No private offering of securities"不覆盖公开增发（`not-denied`）；"public offering of convertible notes"一项里有两类，也不算。多否定了别的类别不影响（full-chain 的"no public offering, convertible notes or at-the-market program expansion"照样确认）。再看全文：
    - 别的句子肯定了这件事的，`contradicted`；
    - 否决键（第 6 条的四个）在别的句子里被提到（哪怕只是风险提示里"将来的公开增发可能摊薄"），`doc-mentions`。长披露里没送读的段落提到增发时，由此就已待核实（PGlite 用例 r1 F3 的原因从 `text-too-long` 变成 `doc-mentions`）。
30. **债项归集**（`confirm.ts#debtIds`、`debtProblem`，`check.ts#debtGroup`，r3 F2）。债项按编号（Notes A、Tranche B、Facility 2）和限定词（term loan、bridge loan、second tranche）区分。一句里点名两笔的，`multiple-debts`。整份披露点名两笔以上时，每一句都要写明是哪一笔，写了 Tydal 也一样，否则 `debt-unclear`。同一份披露里已确认的融资条款，所在的句子点名了不同的债项的（A 期的票面配 B 期的发行价），这份披露的融资条款全部降为待核实（`debt-mixed`），实际利率随之待核实，不跨债项混算。只有一笔债的（锁定场景 `facts-rates` 的 Notes A…H、full-chain 的 project financing）不受影响。
31. **原文换版撤回旧确认**（`store.ts#persist` 的 `revoke`，`extract.ts#runExtract`，r3 F6）。每一轮开读之前，现在这一版原文还没取完数的披露（含没有可用哈希、已确认却不在"读全"清单里的），在同一把写锁、同一个事务里再核一次：现在的原文哈希没有 `done` 凭据的，本任务写的已确认原始事实撤成待核实（`source-changed`），推算值（含别的披露上依赖它的，如一年前股数、实际利率）随之重算。之后不论这一轮读成、因额度延后、限频还是没读成，W-07 都拿不到旧版上的确认。新版读成后按新版重写。场景预置的行（`produced_by = fixture`）不动。撤回：去掉 `runExtract` 开头那次 `persist(ctx, null, stale)`。
32. **锁定正例照过，其余保守**：`e2e/acceptance/facts.spec.ts` 与夹具要求确认的写法逐条对过——样例财报的流动资产、流动负债、两类合计股数、经营现金流、递延收入变动（各一句、一个日期、一个数），`facts-rates` 八份披露各自只有一笔 Notes，`facts-injection` 干净与夹带两份结果一致，`trading-full-chain` 的交付、利率、没有增发。`facts.test.ts` 在 PGlite 上重放这些场景，全部照旧确认。其余写法一律按本节从严。
33. **回归**：`confirm.test.ts` 的反例表在 r1、r2 的 24 条之后加了 r3 的 22 条（每个 r3 反例原样一条，外加近邻写法），另有"债项归集"三条（混算待核实、同一笔照样算、没写是哪一笔待核实）；`facts.test.ts` 加了 r3-F6 的 PGlite 用例（旧版确认、换版、额度不够延后、撤回、下个月按新版重读）。r1 F6、F7 与 r2 F10、F11 的用例保留。提示词要求模型引整句、只用单义的句子（`prompt.ts`）。

返修 r4（审查回执 F1–F7 必修；F8 属地基 W-17，见"需要地基变更"；硬期限：`trading` 进入真钱试单之前。沿用"完整语句定位 + 单义 + 白名单表"，每条都只让确认更少）：

34. **F1 事件落在项目本身**（`confirm.ts` 的 `itself`、`EVENT_FORMS`、`ITSELF`）。交付、验收、起租、投入运营只认这几种句式：`X has been delivered / accepted / handed over`、`X was placed into service`、`delivery (handover、final acceptance) of X was completed`、`the lease for X commenced`、`X commenced operations`。X 是事件前面到上一个逗号为止的名词短语（加上 of、for 后面的），只能由项目与期次的字眼组成（the、our、Tydal、Norway、project、data center、site、Phase 1、first phase、of、in、at 等），而且要写出这个键的期次。"The equipment for Tydal Phase 1 was delivered"、"construction materials were delivered and accepted"、"the equipment lease for Tydal Phase 1 commenced"都是 `not-the-project`；另把"delivered to the (construction) site / location / yard / port / warehouse"加进排除的说法（`not-explicit`）。false 的否定句同样要否定项目本身（"The transformers for Tydal Phase 1 have not been delivered"是 `not-denied`），免得设备没到被当成"一期没交付"去触发 R1。`not-the-project` 排在单义（第 28 条）之后报，r3 的"二期验收归一期""截掉否定语境"仍报 `multiple-phases`、`hedged`。主动句（"We delivered Phase 1 to the customer"）不认，待核实；要放宽就在 `EVENT_FORMS` 加一种句式并补正例。
35. **F2 浮动利率含不含基准**（`confirm.ts#percentProblem`、`benchmarkOf`，`check.ts#floatingDraft`；plan 2.3"浮动利率按公布时的基准利率"）。票面和实际利率（`financing_disclosed_rate_pct`，原来不核）都按同一套核：
    - 写成总利率的（没有浮动字眼，或有 currently、all-in 这类总利率说法）照旧；
    - 前面紧挨着 plus、spread、margin 的是加点：这一句只有这一个百分数、点名了是哪一个基准（SOFR、EURIBOR、NIBOR……）时，记 `floating-spread`，这一句别的白名单仍要全过；两家都报同一个加点，再去全文找"披露时点的基准利率"：另一句写明同一个基准（写了期限的要同期限）、只有一个百分数、只有一个日期且在披露日前 7 天之内（含当天）、不带加点、不是否定、预期或转述，这样的句子说的是同一个数。找到了，总利率 = 基准 + 加点，`method = code+models`，引文两行（加点那一句、基准那一句）；找不到 `benchmark-missing`，几个数或期限对不上 `benchmark-unclear`，都待核实，实际利率随之待核实。
    - 只写"浮动利率""基准利率"、没点名是哪一个的，或者一句里还有别的百分数的，`floating-rate`。表格里的利率行写着浮动、基准的，也是 `floating-rate`。
    - "披露时点"取前 7 天是 AI 代决（可撤回：`confirm.ts` 的 `BENCHMARK_DAYS`）。基准只从这份披露本身找，不接外部行情（不加依赖、不调外部接口）。提示词改成：只有加点时报加点、引那一句，不要自己加基准。r2 F5 的"SOFR plus 3.50%"近邻原因由 `floating-rate` 变为 `benchmark-missing`（一样待核实）。
36. **F3 表格行名的方向**（`check.ts#signedCell`，`keys.ts` 的 `pos`）。有符号的键（经营现金流、递延收入变动、毛利、AI 云毛利、租金应收增加额），表格行名只有流出、亏损、减少字眼的（Net cash used in、Gross loss），单元格写 50 还是 (50) 都按 −50 取值；只有流入、盈利、增加字眼的（provided by、Gross profit），单元格却是负数的，说不清（`sign-unclear`）；两样都有（provided by (used in)、profit (loss)）或都没有的（Change in deferred revenue），按单元格的符号。模型说成正数的 `sign-mismatch`。代码复核（`sheetProblem`）和现金流量表核对（`cashFlowProblem`）按同样的方向比。"Gross profit (3)"因此待核实，毛利率条件按不满足（保守）。
37. **F4 表格的币种**（`text.ts#currencyIn` 与 `Table.currency`、`TableRow.usd`，`check.ts#currencyProblem`）。表头（caption 和数据行之前的各行；表头没写单位、单位取自前一段的，币种也取前一段）写了别的币种（EUR、NOK、€、S$ 等）的 `not-usd`；美元和别的都写了的 `currency-unclear`；表头没写币种的，取用的格子都要自己带 $，否则 `currency-unknown`；行名写了别的币种的也是 `not-usd`。代码复核跳过别的币种的表（不比、不加总），没写币种的表只有带 $ 的格子才算对上。美元事实只来自美元表或写了美元符号的正文，不会和欧元数混算流动比率。
38. **F5 否定句的覆盖期**（`confirm.ts#coverageOf`、`coverageProblem`、`deny.covers`）。是非键为 false 时，读出否定句说的是哪一段时间：`in 2025`、`during the three months ended <日期>`、`quarter / year ended <日期>`、`third quarter of 2026`、`since <日期>`、`as of / through <日期>`、`on <日期>`、`to date`、`year to date`。按规则看的时段核对，覆盖到披露日、并且起点不晚于规则要的起点才算：
    - `large_low_offering`、`atm_new_or_expanded`：披露日前 60 个交易日（plan 2.3、2.4 R4；交易日历用 `src/lib/calendar#addTradingDays`）；
    - `other_offering`：上一个完整季度的第一天起（R3 的"该季"，比 60 个交易日更早）；
    - 交付、信用证、租金实收、融资条款没改：到披露日为止的状态，只要求覆盖到披露日。
    - 覆盖不足 `coverage-short`（"No offering of securities was announced in 2025"在 2026-11-02 的披露里；"as of September 30, 2026 … has not been delivered"在 11 月的披露里）；有认不出的时间说法（in the quarter、recently、prior、during 后面不是日期）或不止一处 `coverage-unknown`。
    - 没有任何时间说法的否定句（"No public offering, convertible notes or at-the-market program expansion was announced."）按"截至披露日、不限起点"算：锁定场景 `trading-full-chain` 要求它确认 `false`，计划也没有要求否定句自带日期。这一条可撤回（改 `coverageOf` 最后一行），撤回后这个锁定场景会红，所以要先改锁定场景，属于"必须你"。
39. **F6 公司合并口径**（`confirm.ts#isConsolidated`、`QUALIFIED`，`derive.ts#basisOf`）。`revenue_usd`、`gross_profit_usd` 在正文里，指标前面（到上一个逗号为止）只许有合计、合并、公司本身和期间说法（Total revenue、Revenue、the company's gross profit），前面带业务名的（Bitcoin mining revenues、Net revenue）、后面跟"from / of / attributable to 某业务"的都是 `not-consolidated`；整句或表头写着 segment、adjusted、restated、pro forma、non-GAAP、continuing operations、excluding、constant currency 的也是。表格照旧只认 `Total revenue(s)`、`Gross profit` 这类行名，表头是分部表的 `not-consolidated`。推算"营收或盈利继续改善"时，同比、环比比较的各期引文口径字眼（net、adjusted、restated、IFRS、GAAP、segment……）要一样，不一样的 `basis-mismatch` 待核实（`risesSame`）；每一次比较仍只用同一份业绩稿（第 8 条）。AI 云毛利本来就是分部数，不受这一条限制。
40. **F7 付息频率按同一笔债归集**（`check.ts#frequencyDraft`，`derive.ts#rate`）。这份披露的票面已确认时，代码扫全文每一句写了利息按什么频率付的（semi-annually、quarterly、monthly、annually……，"per annum"不算频率），先按第 30 条核是不是这笔项目融资：写明公司债、别的项目的不算它的；点名了别的债项的不算；说不清是哪笔的（整份有两笔以上、已确认的条款没点名）待核实。再看单义：一句只有一种频率，没有否定、拟议、转述。核得到且只有一种频率时，写一行已确认的 `financing_payments_per_year`（unit `per_year`，method `code`，引文是那几句原文），推算利率时用它，它的引文也进实际利率的依据；两种对不上 `frequency-conflict`、说不清 `frequency-unclear`，这一行待核实，利率随之待核实；一句都没有的不写，按票面那一句的写法，还没有就按每半年（plan 2.3）。审查的复现（票面 9.3%、另一句"Notes A: Interest is payable annually."）现在得 9.30%，不是 9.52%。这是第 7 条之外新的原始事实键，`docs/wiring.md` 待登记（见"需要地基变更"）。
41. **回归**：`confirm.test.ts` 反例表加 r4 的 25 条（F1–F6 复现原样各一条，外加近邻：设备已交付、材料交付验收、设备租赁起租、变压器没交付、基准过早、两个基准对不上、没点名基准、实际利率写浮动、流入行配括号、毛利行配括号、表头没写币种、表头两种币种、只覆盖到上季末、其他增发只覆盖本季、说不清的期间、状态截至更早、来自某业务的营收、调整后毛利、分部表）；"返修 r4：该确认的照样确认"一组 9 条正例，外加 F2 总利率（票面、实际利率、期限不对）、F7（按年 9.30%、没写 9.52%、两种频率、拟议的频率、公司可转债的频率不算）、F6 口径不一致三组。`facts.test.ts` 在 PGlite 上经 `facts.extract` 各跑一条 F1–F7（两家 Mock 同样输出）：设备送抵工地、设备已交付不确认而一期本身确认；EURIBOR 加点缺基准待核实、有基准得 5.10%；净流出写正数待核实、现金流转正不成立，写负数确认；欧元资产待核实、流动比率不确认；只覆盖 2025 待核实、覆盖到 60 个交易日的确认；业务线营收三期都待核实、营收改善不成立，公司合计营收照样确认；按年付息得 9.30%、没写的得 9.52%。锁定场景（样例财报、`facts-rates` 八份、注入、全链路）照旧确认，`facts-rates` 的七份另多一行已确认的付息频率（每年 2 次，引文是票面那一句）。

## 需要地基变更

- **（r4 F8，即 W-17 修订，必修，要你批准）**：审查 r4 再次把它列为必修，结论与下一条相同：Claude 截断响应（HTTP 200、`stop_reason: max_tokens`、输入 4000、输出 300）经 `src/lib/adapters/llm/parse.ts#parseClaudeMessage` 交给 `calls.ts#readWith` 后，`cost_usd` 与 `usage` 都为空，仍占 0.150000 美元，按已知用量应结算 0.027500 美元。修法只能在地基：`LlmResult` 的失败分支带 `usage: Usage | null`（只在 HTTP 200 且读得出用量时有值），之后本板块的 `calls.ts#settlement` 对有用量的失败按 `claudeCostUsd(usage)` 结算，用量不明的照旧保留最坏预留。返修 r4 没有改 `src/lib/**`，也没有在板块里放宽（`confirm.test.ts`"F10"用例守住"不按 0 结算"）。这是保守的一边：额度可能比实际早用完、早停读，不会多花钱。
- **（r4 F7）`docs/wiring.md`"事实键"登记 `financing_payments_per_year`**：代码核出的付息频率（unit `per_year`，每年几次，method `code`，引文是原文里写频率的那几句），`rules` 不读它，只给 `facts` 自己推算实际利率用（第 40 条）。
- **（r1 F8、r2 F10、r3 F8）W-17 的失败结果保留已知用量**：`src/lib/adapters/llm/parse.ts#parseClaudeMessage` 在 `stop_reason` 不是 `end_turn`、拒答、格式不符时，响应里其实有 `usage`，但 `LlmResult` 的失败分支不带它。请地基给失败分支加 `usage: Usage | null`（只在 HTTP 200 且能读出用量时有值）。之后 `facts` 的 `calls.ts#settlement` 对有用量的失败按 `claudeCostUsd(usage)` 结算，用量不明的照旧保留最坏预留。例：HTTP 200、`stop_reason: max_tokens`、输入 4000、输出 300，应结算 0.027500 美元；现在 `cost_usd` 为空，占着 0.150000 美元。审查回执 r2 F10、r3 F8 的复现在本提交上仍失败，原因就是这一条。返修 r3 照旧：用量未知就保留预留，板块内不改 `src/lib/**`，`confirm.test.ts` 有一条用例守住"不按 0 结算"。需要你批准单独修订 W-17 后，地基改 `parse.ts`，本板块再按已知用量结算。
- **（r1 F7、r2 F11）只限后台角色读的输出存储**：请地基加一张按原文哈希存读成输出的表（或给 `model_calls` 加 `source_hash text`、`output jsonb`，再把 `output` 对网页的数据库角色收回读权限），开行级权限，策略看 `scope` 与 `current_user`，只让 runner 角色读写。之后 `facts` 在那里恢复第 20 条撤回的跨轮复用：同一哈希复用、重新核对。`usage` 仍只记用量。迁移在 `db/`，是受保护路径，本板块不加。
- `docs/wiring.md`"事实键"补登记第 7 条的键，并注明确认口径以 `src/features/facts/confirm.ts` 的 `CONFIRM` 表为准（第 22 条）。
- 已解决（不再是卡点）：r13-F2 要求的 `ci.yml` 点名 `src/features/facts/budget.test.ts`，已由 `main` 的 8af160a 加上，经 #81（31fbc21）同步进 `integration`，本分支在 42a8787 同步。

## 交付判定

- **r13-F2 已解决**：`ci.yml` 的点名已经从 `main` 同步进来（见上节"已解决"），不再需要维护者决定，也不要按旧的恢复条件去跑 `ledger.sh redo`。
- **并发用例的实跑记录**：PR #78 头提交 42a8787 上 CI 的 `verify` 作业为 SUCCESS（审查材料第 2 节，运行 53102893606、作业 164439612141）。这个作业里"权限测试与双连接并发测试（PostgreSQL 服务容器）"一步设了 `TEST_POSTGRES_URL` 并点名 `budget.test.ts`；它的 `describe.skipIf(!URL)` 在设了地址时不跳过，"第二个等第一个提交、随后被拒"与"去掉锁两个都预留成功"两条都得通过，作业才绿。本机 `gh` 没有登录，没有逐条读那一步的日志；本机没有 PostgreSQL，这两条照旧跳过。
- **返修 r1、r2、r3 之后**：这三轮只改 `src/features/facts/**` 和本文件；新提交的 CI 结果以 PR 上的检查为准。
- **（r3 F10）双连接用例的逐条实跑记录**：审查要求归档当前头提交 `verify` 作业里那两条的逐条结果。本机 `gh` 没有登录（读不了 Actions 日志），本机也没有 PostgreSQL，所以本会话没有归档，写在 PR 描述的"卡点"里；推送后由工作流或你从新头提交的 `verify` 作业日志里取"权限测试与双连接并发测试"那一步的两条结果。
- **结论交你决定的只剩地基那两条**（上节 r2 F10、F11，审查 r2 的结论就是因为 F10 交你决定）。另有第 25 条"已验收算不算交付"一条 need_decision。预算并发的 CI 点名（r13-F2）已经解决，不再是待决定事项（r2 F13）。

## 返修 r1、r2、r3：按类别检查过的确认路径

"确认"只有下面几条路能写出 `status = confirmed`。r1 逐条对过第 15–21 条，r2 改成第 22 条的白名单后又对了一遍（结论列里标"r2"的是这一轮的改动）。r3 在 `checkEntry` 前面加了完整单元与单义（第 27、28 条），所有路径都先经过它；另加了否定的对象核对（第 29 条）、债项归集（第 30 条）、换版撤回（第 31 条）：

| 路径 | 写出的键 | 核对 | 结论 |
|---|---|---|---|
| `check.ts#reconcile` → 两家一致 | 全部模型键 | 两家各自过 `checkEntry`：引文完整性过不了的 `void`；再过 `confirm.ts` 的白名单（主体、事件、数值形态、来源位置、期间长度、否定范围），任何一条不满足就 `pending`；一致后财务行再和代码解析的表格核对（季度数只比三个月的列） | r2：r2 F1–F9 都在白名单里挡住，`confirm.test.ts` 逐键正例加全部反例；r1 的 PGlite 回归 F1、F2、F4 改为 `pending` |
| `check.ts#reconcile` → 证据不足 | 放不下的段落提到的键 | 已确认的 `false` 降为 `pending`；`true` 保留；没结论的否决键记 `pending` | 已改（F3）：原来已有的 `false` 会盖过裁剪标记；PGlite 回归 F3 |
| `check.ts#offeringRule` | `large_low_offering` | 只认已确认的季度随市增发净筹超过 1 亿美元，或已确认、引文也过得了 `large_low_offering` 白名单（公告了公开增发或可转债）的 `other_offering`；其他增发或随市增发净筹没确认时，"没有"降为待核实 | r1 F5：普通股私募不再升级。r2：升级的判断改用白名单本身（`affirmsLargeOffering`），不再单看类别字眼 |
| `check.ts#unreadFacts` | 提到的键与四个否决键 | 只写 `pending` | 不会确认；否决键扩到四个 |
| `derive.ts`（流动比率、剔除预付款、现金流改善、现金够一年、营收或毛利率、AI 云两季、租金实收、股本同比、一年前股数、实际利率） | 推算键 | 输入都得是已确认的行；有一个待核实就待核实、有一个作废就作废、缺就不写；利率只用同一份披露里都已确认、都过了项目融资主体核对的条款 | 规则不变；输入已经过第 15–18 条，所以推算不会用到错主体、错符号的数 |
| `check.ts#debtGroup` | 融资条款 | 已确认的条款点名了不同债项时全部降为待核实 | r3 F2 新增 |
| `store.ts#persist` | 推算键 | 同一事务、同一把写锁里重算，本任务写过、这次没再算出的推算行作废；原文换了版的，旧版上的确认撤成待核实再重算 | 已改（r1 F6）：原来只作废这份披露自己的行；r3 F6：换版撤回；PGlite 回归各一条 |
| `calls.ts#readWith` | 不直接写事实 | 每次都重新读，读成的输出只进这一轮的 `reconcile` | r2 F11：复用撤掉，`usage` 只写用量（第 20 条）；PGlite 用例"F7/r2-F11 不复用" |
| `calls.ts#settlement` | 不写事实，管额度 | 失败时用量不明，保留最坏预留 | 保守，不改（r1 F8、r2 F10），地基变更见上 |

纯函数回归：r1 的在 `units.test.ts`"确认事实的统一核对"，r2 的在 `confirm.test.ts`（第 23 条）。

## 其他风险

- **披露缺证时先锋仓条件按不满足**。问卷 Q7 的已定答案和计划 1.1、4.3 已规定：确认须有原文引文，拿不准时不买。沿用当前处理，只有披露明确支持时才记录 `false`。如果长期没有足够引文，先锋仓条件可能一直不满足。把“60 个交易日的披露读完且未见增发”视作确认属于另行修改计划的事项，本轮无需就现有规则征询。
- 找一年前股数依赖 `disclosures` 取回旧文件；它现在只看 EDGAR 的 `recent` 清单（disclosures 决策 12），更早的要到 F2。
- 长财报的引用较多，2000 token 的输出上限可能不够；F2 用真实披露核对，不够就改 `parse.ts` 的常量。
- 白名单（第 22 条）只会让确认更少，真实披露的写法比表里多。下面这些情形里，本该确认的事实会待核实，条件按不满足：引文没在同一句写 Tydal；利率写成"bearing interest of"这类表里没有的说法；股数分两类写；现金流量表没有标题，也没有经营活动的行；季度表头把期间长度写在两行里，读不出来。F2 用真实披露看待核实的原因分布；放宽只改 `CONFIRM` 表的那一行，要另经审查，并补正例。提示词已要求引文写出主体、两类合计、三个月的数、保留负号。
- 待核实比以前多（r1 的很多 `void` 现在是 `pending`），48 小时没解决的每份披露通知你一次（第 12 条）。
- 返修 r3 之后更多：真实业绩稿常在一句里写本期和比较期（"US$X million, compared with US$Y million"）、在风险提示里提到将来的增发、把浮动利率写成"SOFR plus x%, currently y%"，这些都会待核实，相关条件按不满足——"没有大额低价增发"在有风险提示的披露里基本确认不了，先锋仓和升级仓会更难满足。这是本轮的取向（宁可多出待核实）。F2 用真实披露看原因分布；放宽要改 `unitProblem` 或 `deniedCats`，另经审查并补正例。原文换版时旧确认立即撤回，新版没读成之前相关条件按不满足。
- 返修 r4 之后更多：只写加点、没在同一份披露里写当时基准的浮动利率（真实披露常见），利率待核实；表头没写币种、格子也不带 $ 的表，金额待核实；带期间的否定句（"during the quarter"）、只覆盖上一季的否定句，"没有增发"待核实；分部写法的营收、毛利，以及"Gross profit (3)"，待核实。都是条件按不满足的一边。F2 用真实披露看原因分布；放宽改 `CONFIRM` 表或第 34–40 条对应的函数，另经审查并补正例。
- 单份披露每家最多 3 次是按编号算的，不按原文版本：原文换版时如果这一家已用满 3 次，新版本读不成，按"没读成"记待核实。这是 plan 4.3 的上限本身，本轮不改。撤回复用以后（第 20 条），一家读成、另一家限频的情形更容易用满次数。

## 进度

- 返修 r4（2027-01-01，分支 `fix/facts-1`，从 `integration` 切出，只追加提交）：F1–F7 按第 34–41 条改完，每条有 PGlite + Mock 回归；F8 属地基 W-17，只写进"需要地基变更"。F9、F10 是审查归档的建议（截图与 axe 明细、PR 描述与 CI 逐条记录），不在本板块可写范围，PR 描述的更新稿见文末。
- 返修 r4 的本地检查（2027-01-01，本提交）：`corepack pnpm install --frozen-lockfile` 通过；`corepack pnpm verify` 全绿，其中 typecheck、lint、acceptance 通过，测试 1945 条通过、10 条跳过，记录在 `local/logs/verify.log`；`corepack pnpm secrets` 通过。跳过的仍包括 `budget.test.ts` 的两条 PostgreSQL 并发用例（本机没有 PostgreSQL，CI 会跑）。锁定 e2e 由 CI 在桌面、手机两个视口跑，本地没有跑；验收开关 `e2e/acceptance/delivered/facts.json` 已是 `true`，本轮不动。
- 返修 r1（2027-01-01）：F1–F8 按类别改完，F10 更新；F9 是测试报告的建议，不在本板块可写范围。
- 返修 r3（2027-01-01）：确认门槛收到完整单元与单义（第 27–33 条）。F1（截掉否定语境、二期归一期）、F3、F4、F5、F7 在单元核对里挡住；F2 由债项归集挡住；F6 由换版撤回做到；F8 仍属地基，照旧保留预留（"需要地基变更"）；F10 更新了本文件的 PR 描述一节，CI 逐条记录写进卡点。F9 是审查归档的建议（截图与 axe 明细），不在本板块可写范围。
- 返修 r2（2027-01-01）：改成白名单（第 22–26 条）。F1–F9 在白名单里挡住；F11 在板块内做到（`usage` 只写用量），存储部分写进"需要地基变更"；F10 板块内不放宽，地基部分写进"需要地基变更"；F13 见"交付判定"。F12 是审查归档的建议（本地预览归档的绑定文件），不在本板块可写范围。

- 第 1 阶段（已完成）：任务、取数、核对、推算和额度；`facts.test.ts` 在 PGlite 上重放 9 条锁定场景，另有限频、跳过、重读、`trading-full-chain` 取数一步。
- 第 2 阶段（已完成）：边界单测 `units.test.ts`、额度单测 `budget.test.ts`；验收开关。
- 已通过：`typecheck`、`acceptance`、`build`、facts 全部单测，以及 `src/lib/debug`、`runner`、`testing`、`contracts`、`src/runner`、`e2e/support` 的单测；`lint` 和密钥扫描只跑了本板块的文件。
- 第 3 阶段：r13-F2 已经解决（见"交付判定"）。
- 返修 r3 的本地检查（2027-01-01，本提交）：`corepack pnpm install --frozen-lockfile` 通过；`corepack pnpm verify` 全绿，其中 typecheck、lint、acceptance 通过，测试 1900 条通过、10 条跳过，记录在 `local/logs/verify.log`；`corepack pnpm secrets` 通过。跳过的仍包括 `budget.test.ts` 的两条 PostgreSQL 并发用例（本机没有 PostgreSQL，CI 会跑）。锁定 e2e 由 CI 在桌面、手机两个视口跑，本地没有跑。
- 返修 r2 的本地检查（2027-01-01，8eaff4c）：`corepack pnpm install --frozen-lockfile` 通过；`corepack pnpm verify` 全绿，其中 typecheck、lint、acceptance 通过，测试 1875 条通过、10 条跳过，记录在 `local/logs/verify.log`；`corepack pnpm secrets` 通过。跳过的包括 `budget.test.ts` 的两条 PostgreSQL 并发用例（本机没有 PostgreSQL，CI 会跑）。
- 之后：工作流跑全量 `verify`；锁定 e2e 由 CI 在桌面、手机两个视口跑，本地没有跑。
- 没有实跑：`budget.test.ts` 里两条连接的并发与对照（本机没有 PostgreSQL，已跳过）。

## 人工单

没有未结的人工单。r13-F2 那一张（把 `budget.test.ts` 点名进 `ci.yml`）已由 `main` 的 8af160a 解决并同步进来，原文在 Git 历史里（889ade4 及更早的本文件）。它的恢复条件（`ledger.sh redo facts`）已经不适用，不要再跑。

## 返修 r4 PR 描述（`fix/facts-1` → `integration`；本会话不推送、不开 PR，供之后开 PR 用）

- **完成内容**：facts 欠账返修，修审查 r4 的必修 F1–F7（期限：`trading` 进入真钱试单之前）。交付、验收、起租要落在 Tydal 一期本身；浮动利率的票面和实际利率都核是否含基准，只有加点时用披露里前 7 天内的同一基准算，缺基准待核实；表格按行名的流入流出方向统一符号，冲突待核实；表格按表头币种核对，非美元、币种不明的待核实；否定句按覆盖期核对规则窗口，覆盖不足待核实；营收、毛利只认公司合并口径，同比环比各期口径一致；付息频率按同一笔债归集成一行有引文的事实，只在没披露时按每半年。每条有 PGlite + Mock 回归与近邻反例，锁定验收的正例照旧确认。
- **决策**：`docs/decisions/facts.md` 第 34–41 条。AI 代决：基准取披露日前 7 天内；没有时间说法的否定句按"截至披露日"（锁定全链路场景要求）；`other_offering` 的窗口从上一个完整季度起；主动句的交付不认；毛利行配括号数待核实；新原始事实键 `financing_payments_per_year`。
- **需要地基变更**：W-17 失败结果保留已知用量（r4 F8，要你批准，板块内照旧保留预留）；`docs/wiring.md` 登记 `financing_payments_per_year`；以及原有的只限后台角色读的输出存储。
- **卡点**：F8 要等你批准 W-17 修订，在那之前审查 r4 F8 的复现照旧失败（保守一边）。第 25 条"已验收算不算交付"仍待你定。F9、F10 属审查归档，不在本板块可写范围。

## PR #78 描述（r2 F13、r3 F10：供更新 PR 描述用，本会话不写 GitHub）

- **完成内容**：facts 板块返修 r3。确认门槛收到极窄：白名单只核对引文在原文里所在的完整句子（表格是整行加表头），定位不到一句之内的待核实；这一句还要单义（一个期次、一个债项、一个发行类别、一个期间、一个数，没有转述、更正、respectively）。否定只在对象与键的对象完全一致、全文没有相反证据时成立；融资条款按同一笔债归集；原文换版时撤回旧版上的确认并重算推算值。锁定验收要求确认的正例照旧确认。r1、r2、r3 审查的每个反例各有一条回归。本地 `verify` 结果见"进度"。
- **决策**：本文件第 20、22–33 条。
- **需要地基变更**：W-17 失败结果保留已知用量（r1 F8、r2 F10、r3 F8，本轮照旧保留预留）；只限后台角色读的输出存储（r2 F11）；`docs/wiring.md` 登记。见"需要地基变更"。预算并发测试的 CI 接线（r13-F2）已由 `main` 的 8af160a 解决并同步进来，不再是待决定事项，也不要再按旧的恢复条件跑 `ledger.sh redo`。
- **卡点**：第 25 条"已验收算不算交付"待你定（现在按计划 2.3 保留正式验收）。地基 W-17 批准之前，r3 F8 的复现照旧失败。双连接并发用例的逐条实跑记录本机取不到（`gh` 未登录、没有 PostgreSQL），要从推送后新头提交的 `verify` 作业日志里取（r3 F10）。
