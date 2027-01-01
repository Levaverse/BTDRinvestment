> 用在 C4（动作 3）；使用者：干活 agent（主会话）。来源：本手册 C4，逐字抽取。

读 docs/provider-variants.md、docs/plan.md 和 docs/intake-checklist.json。为每一行补离线合成样例，写在该服务一节的末尾，标题"合成样例"。
1. 按"期望"一栏写：接受的写正例，拒绝的写反例，降级的写降级例；每一行至少一个样例。
2. 每个"文档写的其他取值"至少有一个样例是"只按主形状写的旧解析会失败"的那种（例如只收字符串的解析遇到整数），注明修正后它应得到什么结果。
3. 样例是手写的合成数据：JSON 放在代码块里，账号、ID、金额、订单号、令牌一律用明显的假值（例如 "user_0001"、"example.com"），不复制任何真实响应、真实凭据或真实用户数据。
4. 每个样例给一个用例名（小写英文加短横线，例如 login-sub-integer），写明属于哪一行（编号）、期望结果、由哪个板块的哪类离线测试使用（适配器解析、Mock 响应、回调验签）。
5. 最晚真实核对时点为 D1、E3、F2 的行：在 docs/intake-checklist.json 里该服务对应项的 contract_smoke 写上（when 取那个时点；how 写要核对哪些编号和怎么核对；sample 写"docs/provider-variants.md 的<服务>一节"；evidence 写 null）；一个服务有几个时点就按最早的那个写，how 里列全编号。写完运行 python3 -I .ai/bin/validate_intake.py docs/intake-checklist.json 和 python3 -I .ai/bin/intake_md.py docs/intake-checklist.json。
6. 自动测试和 CI 只用这些合成样例和 Mock；真实调用只在表里写的真实核对时点、在获准的测试范围里做。
写完只告诉我：样例总数、其中反例和降级例各几个、写进 contract_smoke 的有几项、哪些行还没有样例及原因。
本阶段不叫用户做 D 阶段的事，前置事项记进接入清单，见 docs/reply-style.md 阶段边界。回复按 docs/reply-style.md。
