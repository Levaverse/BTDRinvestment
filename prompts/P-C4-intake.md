> 用在 C4（动作 1）；使用者：干活 agent（主会话）。来源：本手册 C4 第 ⑦ 块（模板 v2 改写，完整版手册待同步），`[...]` 为要你自己换的占位。

读 docs/plan.md、docs/workflow-manual.md 第 3.6 节和附录 B.6、B.7、docs/intake-checklist.schema.md 和 docs/intake-checklist.sample.json，按 schema 写接入清单 docs/intake-checklist.json（这是清单唯一的手写源）。列出开跑前后要配置的所有外部依赖（账号、密钥、域名、服务、测试额度/测试币、权限）。
要求：
1. 每项写清：去哪个网址点什么（写完整网址，尽量直达要操作的那一页，网址只用服务商官方站点；里面的用户名、仓库名写成 <owner>、<repo>）、预算上限或告警、固定回调地址、落点（本机 .env.local / 服务器环境文件 / Vercel Preview / GitHub Secrets / GitHub 变量 / db-admin Environment，按附录 B.7，只写变量名）、凭据冒烟方式（只从 schema 的预定义类型里选）、在哪一步验、当前状态（未开始/已发起/已配置/已验证）。
2. 清单 items 里的每项再写两栏（manual_only 里的人工项不写这两栏）：谁在哪一步消耗它（consumers：步骤；消耗方用 docs/modules.json 里的板块 ID，或 ci、runner、maintainer；缺了它是跑不起来 mock，还是只推迟真实验证 real），属于第几批（batch，三批的口径见 3.6）；在哪一步验（verify_step）要和批次对得上：第 1 批写 D1、D3、E2 或 E3，第 2 批写 E3 或 F2，第 3 批只写 F2（R12）。为什么 CLI 做不到、要我手点的，写进 notes。
3. 需要等待的项（域名解析、账号审核、ICP 备案、充值）排最前面。有发起依据的（C2 已提交、已付款、已收到受理回执）才写已发起，并写明在等什么；还没提交的写未开始，在 notes 里写下一步要做什么。
4. 只列沙箱/测试/开发环境；生产和不可逆操作相关项只放 manual_only（"人工操作与预授权项"），不写落点。真实资金和生产操作的授权额度不写进清单，D1 再起草到授权文件里。
5. 把附录 B.6 的人工设置列进去：GitHub Pro 前提、main-lock、integration 规则集、Vercel 导入仓库与放行密钥、db-admin Environment，以及 e2e 的测试设置（样例里的 e2e-settings 一项照抄：密钥 E2E_SETTINGS_JSON，D1 不用配，地基交出后才写）。Vercel 套餐也列清楚：Hobby 的并发构建数和商用限制先核对（见样例的 vercel-project 一项）；CI 等待时间据实调整。
6. 绝不写密钥值；evidence 只写结论、时间和脱敏摘要；示例和占位用 example.com、<项目名>、<owner>、<repo>，不写真实域名、账号名、服务器地址。不是环境变量的凭据用 schema.md 约定的大写逻辑名（如 AGENT_CLI_LOGIN、MACHINE_ACCOUNT_TOKEN），机器账号令牌填 credential_scopes；材料里出现疑似真实密钥时不要抄，停下来告诉我。文件用 UTF-8（无 BOM）、LF、2 空格缩进。状态照实写，没验过的不写已验证。
7. 对照工作流：先运行 python3 -I .ai/bin/validate_intake.py --list-workflow-refs，把列出的每个名称按作用域交代清楚：写进对应落点（vars. 写 GitHub 变量，secrets. 写 GitHub Secrets 或 db-admin），或写进某一项的 covers（Environment 名；只在生产 Environment 用的名字放 manual_only）。必需的仓库变量（测试预览的 TEST_VERCEL_ 开头五个）必须写进卡 D1 的项的 GitHub 变量，只写进 covers 或 manual_only 不算（R14）。R15 只适用于实际覆盖了工作流需求的普通项（items 里，落点或 covers 对上了某条引用，按引用所在的作用域算）：这样的项 consumers 里加一条 ci、mock；manual_only 里的人工项没有 consumers，不适用。第一方测试基础设施（自己的测试库、签名密钥、适配器开关）和第三方 key 分成不同的项，落点按 3.6 的三条分别写，对第三方 key 的限制不要连带第一方测试基础设施。
8. 每项写 contract_smoke：外部服务写在 D1、E3 还是 F2 窗口做、核对哪些成功、拒绝、回调和响应形状，不需要的写 null；有回调地址、有板块要靠它做真实验证、或我要在 E3、F2 真实验证的必须写。同一服务要分几个窗口核对的拆成几项。C2 关键假设的编号先空着，C4 动作 3 再补。真实调用只用测试环境。
9. Vercel Preview 里只给联调分支的变量，落点照常只写变量名，在该项 notes 写明"Vercel Preview 的 X、Y 只给 manual-test 分支"（附录 B.7）。
10. 当前档位（docs/tier.md）是标准或高保障时，再按手册第 3.6 节的"容量预算表"生成 docs/capacity-budget.md：表头和资源代号照抄；用得到的行写额度与重置、单位消耗模型、预计本期消耗（板块数取 docs/plan.md，每个板块的推送次数按首次推送加修复上限估，没有依据的数字标"估算"）、告警阈值（一律写已用比例；标准档一个、高保障档两个）和超限后行为；"升级策略与负责人"一列写"待你决定"；用不到的资源整行写"不适用"。最后列出预计占额度 50% 以上的行。极简档不写这份文件。
写完后：运行 python3 -I .ai/bin/validate_intake.py docs/intake-checklist.json（python3 不可用时换成 python），有 FAIL 就改到通过；再运行 python3 -I .ai/bin/intake_md.py docs/intake-checklist.json 生成 docs/intake-checklist.md。不用请我审看：D1 会逐项带我做，那时我要改哪一项，你改 JSON 再重新校验、生成，不要手改 .md。不要改 schema、样例和 .ai/bin 下的脚本，也不要自己写校验脚本。
C4 只产出清单和验收脚本，我这一步什么都不用做：C 阶段记下的前置事项（草案第 6 项、计划里到 D1 才做的小节）一并写进清单，到 D1 才执行。本阶段不叫用户做 D 阶段的事，前置事项记进接入清单，见 docs/reply-style.md 阶段边界。写完不打开文件，不列文件表，不问我是否提交，按 docs/reply-style.md 的"阶段收尾"只说一句搞定了；只有变更单要我批准时才问。回复按 docs/reply-style.md。
