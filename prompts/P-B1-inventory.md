> 用在 B1+（动作 1）；使用者：干活 agent（主会话）。来源：本手册 B1+，逐字抽取。

盘点这个仓库里模板已经带来的东西，写成 docs/template-inventory.md。只按仓库里的实际文件写（先运行 git ls-files 和 cat .ai/executor），不要凭手册的描述推断；手册和实际文件不一致的，两边都写出来。
1. 执行器：.ai/executor 的内容（cloud 或 local）。
2. 文件：按 .ai/、.github/、docs/、prompts/ 和根目录分组，每个文件一行写用途；.ai/bin/ 下每个脚本单列，写明做什么、谁调用它。D3 以后只核对和实例化这些文件，不从零重写。
3. 约定（每条写出处文件）：
   - docs/modules.json：现有校验器（node .ai/bin/check-modules.mjs docs/modules.json，和 GitHub 守卫用同一个函数）检查的字段是 id、dependsOn、writablePaths，要求有 id 为 foundation 且 dependsOn 为空的一项、没有循环依赖、每项 writablePaths 非空；每个业务板块的 writablePaths 还要含它的 docs/decisions/<板块ID>.md（守卫只放行列出的路径，板块会写这个决策文件）。别的字段校验器不看（`estimate` 除外：`check-modules.mjs` 读它核对规模上限，见 C3），计划要加字段时写明谁读它。
   - 数据库迁移：读 .github/scripts/ 下的守卫和变更类别表（有 change-classes.mjs 时以它为准），写出迁移目录和迁移文件名规则。
   - 默认数据库栈：读 .github/workflows/ 和 .github/scripts/ 实际用到的数据库命令行与变量名，写出模板默认用哪一家；计划若选别家，列出要改的模板文件（只列，不改）。
   - 交付开关目录、受保护路径清单（.github/protected-paths.txt）、允许的分支类别（同样以守卫和变更类别表为准）。
4. 校验器：模板自带、能在本机直接运行的检查命令（.ai/bin/ 和 .github/scripts/ 里能用 node 或 python3 直接跑的），每条写命令、检查什么、在哪一步跑。
5. 计划写作约束：根据第 2 到 4 项，写出 C2、C3 写计划和 D3 实例化时必须沿用的东西（字段、目录、文件名规则、已有脚本），每条一句。
不要改任何其他文件。写完只告诉我：文件路径，第 5 项有几条，手册和实际文件不一致的有几处。
