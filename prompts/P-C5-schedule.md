> 用在 C5（动作 1；E 结束、F1 第一轮之后重跑也用）；使用者：干活 agent（主会话）。来源：本手册 C5 第 ⑦ 块，逐字抽取，`[...]` 为要你自己换的占位。

读 docs/plan.md、docs/modules.json、docs/intake-checklist.json、docs/tier.md（有的话）和 docs/workflow-manual.md 的 3.6 节与 C5，做配置排程。极简档不排程，只告诉我这一点就停。
1. 先运行 python3 -I .ai/bin/validate_intake.py docs/intake-checklist.json，不通过先改清单。
2. 核对每项的两栏：consumers 里写清哪些板块在 F1、F2 用它，缺了它是 Mock 路径跑不起来（mock）还是只推迟真实验证（real），依据是工作流必需的设置、docs/plan.md 里各板块的验收与跨板块依赖；batch 按 3.6 的三批填，标准档只用第 1、2 批。依据不清的写进汇报让我确认。只改 docs/intake-checklist.json 的这两栏，改完运行 python3 -I .ai/bin/intake_md.py docs/intake-checklist.json 重新生成 md。
3. 运行 node .ai/bin/config-schedule.mjs --at [c5 / e-end / f1-round1]；E 结束和 F1 第一轮之后重跑时，E3 带迁移的真实链路已跑通才加 --e3 passed:<那次链路的 integration 提交号>；我决定接受某些板块本批会卡住时加 --accept <板块,…>。
4. 把输出原样贴进 docs/plan.md 末尾的"配置排程"一节（新开一小节，标明检查点和日期，不删旧的），再用几句话说明：输出里"请确认（按 real 处理）"那一行逐个说你为什么判 real；哪些板块跑不起来、三种处理（补配置、接受、暂停这一批）各要做什么；哪些验收用例要留到第几批；哪些清单项建议提前一批。板块不拆、编号不动。
5. 不改 docs/modules.json、.ai/bin 下的脚本和 schema；要改板块或依赖，列出建议，由我决定。
6. 提醒我：这个脚本只预判配置断点，地基自身的缺口要靠 E3 用带迁移的真实板块走完整条链路才能发现。
"请确认"一行只是请我拍板，不是叫我去配置。本阶段不叫用户做 D 阶段的事，前置事项记进接入清单，见 docs/reply-style.md 阶段边界。回复按 docs/reply-style.md。
