# 维护者类别的审查正文（地基修订、装潢、类型同步、追加式地基迁移、`main` 同步、改 `main` 的维护、发布、D1 清单）

先看 materials.md 第 4 节"预演"给出的类别，只按那一类的条目审；类别与改动对不上，直接给 changes。各检查的状态以 materials.md 第 2 节为准，守卫为红在这些类别里是预期的。

- 【装潢】只改主题变量、`DESIGN.md`、`src/app/globals.css`、`src/app/layout.tsx`、`src/app/page.tsx`；颜色、字号、间距用 `DESIGN.md` 里的语义化 token，没有写死的新颜色值；没有改任何板块的业务逻辑。
- 【类型同步】只改 `src/lib/database.types.ts`；改动能由当前迁移推出（没有手写迁移里不存在的表或列）。
- 【追加式地基迁移】只新增 `<时间戳>_foundation_<名>.sql`；不改、不删已有迁移；不含 `drop`、`truncate`；新表的权限与已有地基表一致。
- 【地基修订】改动路径恰是第 3 节的清单，没有夹带业务逻辑；每处改动都说明修的是哪个已知问题（PR 描述或决策文件）；能拆回板块返修的应拆回（不能拆的说明理由）。
- 【`main` 同步与改 `main` 的维护】只含 `main` 上允许的路径；对照更严清单 S1、S2、S4。
- 【发布】整批改动的范围与 `docs/plan.md` 的本批板块一致；materials.md 第 2 节里集成全量 e2e、`integration-schema` 在这个头上为绿；审查遗留里没有门为 `G2-prod` 或 `F2-testnet` 的未关闭项（`node .ai/bin/debt.mjs list --open` 的输出在第 6 节）；新增迁移逐个看过，破坏性的按更严清单 S7。
- 【D1 清单】按 `P-D1-config` 的清单核对：每一项都有出处和值或明确的"未定"；没有把密钥、令牌、真实地址写进仓库；materials.md 第 6 节附的 D1 校验器输出（`--d1-gate`）没有 MISSING。
