由 auto-dev-for-novice 自动生成，请勿直接修改

# 新项目模板
> 这份是模板的说明。C3 计划定稿后，AI 会把它整个换成你这个项目自己的介绍（第一行那句声明也一起删掉），之后跟着开发进度更新，正式上线前请你在批注页里看一遍。


这是 `auto-dev-for-novice` 的新项目模板。它由源仓库的 `template/` 目录自动同步而来，**只改源仓库里的 `template/`，不要直接改本仓库**。

## 里面有什么

| 位置 | 内容 |
|---|---|
| `.gitignore` | 忽略 `.env*`（保留 `.env.example`）、`*.local`、依赖、构建产物、本机工具状态；`/local/` 也忽略，参考资料放 `local/materials/`（不会提交） |
| `docs/workflow-manual.md` | 瘦身版手册：行动清单、阶段视图、正文 §0～§4、§7、附录 B、附录 C（实战教训索引） |
| `docs/design-references/` | 随模板提供 Apple 设计分析、Ant Design 官方规范和来源说明，按页面类型读取 |
| `docs/field-notes.md` | 实测记录：第一、二节已按手册 3.5.5 列好要验的项，每行都要写结果或到期点；手册里所有"记进 `docs/field-notes.md`"都指向它 |
| `docs/review-risks.md` | C2、C3 评审预警的风险登记：每条落到一条演练或验收，关闭要有证据 |
| `docs/tier.md` | 开发档位记录：C1 开头选档时填写，以后调档也记在这里 |
| `docs/reply-style.md` | AI 回复规范：结论先行、不暴露内部过程、只列要你做的事、决定做成选择题、自动推进；AI 开工第一件事读它 |
| `docs/explain/` | 选档位（`tier.md`）、定开发方式（`executor.md`）的技术细节，对话里只给前两层，你追问才给第三层 |
| `docs/requirements.md` | 粘贴你需求原话的地方（别写隐私） |
| `docs/intake-checklist.*` | 接入清单的格式说明、JSON Schema 和样例（`.sample.json` 及由它生成的 `.sample.md`）；项目里的清单只手写 `intake-checklist.json`，`.md` 由 `.ai/bin/intake_md.py` 生成 |
| `docs/fix-entry.md` | 验收后"说一句问题就返修"的入口说明（不是提示词） |
| `docs/waivers.md` | 豁免登记：被跳过或暂时放宽的门项、理由、到期和批准人（只由你批准；本版只是记录，不改变任何检查） |
| `docs/changes.md` | C3 定稿后的需求变更单：先登记、你批准，再并回 `docs/plan.md` |
| `docs/ops/authorizations.md` | 授权清单：允许什么、永远不允许什么、预授权、盯批次时可以不问就做的降级动作；只由你写，AI 每个会话开头读 |
| `prompts/` | 手册里的 22 条提示词，加 4 条自拟提示词，见 `prompts/README.md` |

## 只有模板，能走到哪一步

不需要源仓库，也不需要 `tools/` 下的本机工具：用 GitHub 的 Use this template（或 `gh repo create --template`）建项目，说出需求后从 C1 走到 C5（C2 末尾 AI 按方案推荐开发方式，你回"好"后定型），接入清单用模板自带的 `.ai/bin/validate_intake.py` 校验通过。

开始前（B1 就要）：GitHub 账号（走 `gh` 命令行建仓还要 `gh` 已登录）、Git、Node 20 以上（本地版要 24.13 以上的 24.x）、Python 3.10 以上、一款 AI 命令行。

从 D 阶段起要用你自己的账号和服务，模板给不了：

- Vercel、数据库服务的测试项目；私有仓库要 GitHub Pro（规则集才生效）；
- 一个机器账号：极简、标准档它会进规则集的越过名单，用只授权这个仓库、带到期日的细粒度令牌；高保障档它不能合 `main`；
- 一台云服务器，装好 Cezar（手册 A1、3.5.1）；一个通知渠道（如 Telegram bot）。

开跑前体检 `preflight --pre-run` 是源仓库 `tools/` 下的可选工具，要读你本机的 SSH 配置去查服务器；没有它就照手册 D1 门禁和 F1 离开前的清单逐条人工核对。

## 怎么用

用 GitHub 的模板功能建新项目（把尖括号里的内容换成你自己的）：

```
gh repo create <新项目名> --template <模板仓库所有者>/auto-dev-for-novice-template --private --clone
```

先读 `docs/workflow-manual.md` 的行动清单，再在对话里说出需求原话（AI 替你写进 `docs/requirements.md`），然后从 C1 开始（模板已经带好盘点 `docs/template-inventory.md`，不用现场盘点）。

## 哪些东西还没有实跑过

下面这些已经在模板里，但**本版没有在真实项目里跑过**。用之前按手册 A2、D3 核对，实跑结果记进项目的 `docs/field-notes.md`；各产物的实跑登记见手册 3.10"实跑状态"：

- `.ai/cezar/workflows/`：四张工作流图
- `.ai/bin/`：检查与提交脚本（含池位与环境准备脚本 `pool.sh`）
- `.ai/prompts/`：审查提示词、`must-human.md`
- `.github/workflows/` 和 `.github/protected-paths.txt`：受保护路径与 CI 工作流

## 不在这里的

本机工具不在模板里：开跑前体检 `preflight`、建项目工具 `new-project` 和模板发布工具在源仓库 `auto-dev-for-novice`（和模板仓库同一个所有者）的 `tools/` 下，都是可选的。没有它们也能走完全流程：建项目用 GitHub 的 Use this template，开发方式到 C2 末尾定（运行 `set-executor.mjs`），体检照手册 D1 门禁和 F1 离开前的清单逐条人工核对。接入清单的校验、生成和排程脚本例外，它们随模板放在 `.ai/bin/`。模板里不含任何令牌、登录态或个人信息。
