> 用在 B1+：模板已经带好 docs/template-inventory.md，项目里一般不用跑；维护模板的人改了模板文件后用它重新生成（只属于一版的条目按两版加执行器标记），模板是旧版、没带这个文件时也用它现场写。使用者：维护模板的人（或干活 agent）。来源：本手册 B1+，逐字抽取。

盘点这个仓库里模板已经带来的东西，写成 docs/template-inventory.md。只按仓库里的实际文件写（先运行 git ls-files 和 cat .ai/executor），不要凭手册的描述推断；手册和实际文件不一致的，两边都写出来。
1. 执行器：.ai/executor 的内容（cloud 或 local）。
2. 文件：按 .ai/、.github/、docs/、prompts/ 和根目录分组，每个文件一行写用途（.github/scripts/test/ 整个目录只写一行：模板自测，给维护模板的人用，不运行）；.ai/bin/ 下每个脚本单列，写明做什么、谁调用它。D3 以后只核对和实例化这些文件，不从零重写。
3. 约定（每条写出处文件）：
   - docs/modules.json：现有校验器（node .ai/bin/check-modules.mjs docs/modules.json，和 GitHub 守卫用同一个函数）检查的字段是 id、dependsOn、writablePaths，要求有 id 为 foundation 且 dependsOn 为空的一项、没有循环依赖、每项 writablePaths 非空；每个业务板块的 writablePaths 还要含它的 docs/decisions/<板块ID>.md（守卫只放行列出的路径，板块会写这个决策文件）。别的字段校验器不看（`estimate` 除外：每个业务板块要有，`lockedTests`、`files` 都是整数，不超过 30 个用例和 60 个文件，超限要写 `oversizeReason`；`check-modules.mjs` 读它核对，见 C3），计划要加字段时写明谁读它。
   - 数据库迁移：读 .github/scripts/ 下的守卫和变更类别表（有 change-classes.mjs 时以它为准），写出迁移目录和迁移文件名规则。
   - 默认数据库栈：读 .github/workflows/ 和 .github/scripts/ 实际用到的数据库命令行与变量名，写出模板默认用哪一家；计划若选别家，列出要改的模板文件（只列，不改）。
   - 交付开关目录、受保护路径清单（.github/protected-paths.txt）、允许的分支类别（同样以守卫和变更类别表为准）。
4. 校验器：模板自带、能在本机直接运行的检查命令（.ai/bin/ 和 .github/scripts/ 里能用 node 或 python3 直接跑的），每条写命令、检查什么、在哪一步跑。只列不跑：盘点时不运行任何校验器和测试，.github/scripts/test/ 下的模板自测更不要运行（模板发布前已跑过，在用户电脑上重跑只会占满 CPU）。
5. 计划写作约束：根据第 2 到 4 项，写出 C2、C3 写计划和 D3 实例化时必须沿用的东西（字段、目录、文件名规则、已有脚本），每条一句。
6. 盘点发现归档：手册和实际文件不一致的地方，这类给维护者看的发现，写进 docs/field-notes.md 的"六、盘点发现（B1+，给维护者看）"一节（没有这一节就在文件末尾加），每条写日期、类型、内容、出处文件；不要在对话里展开。
不要改任何其他文件（docs/template-inventory.md 和 docs/field-notes.md 的上述一节除外）。写完在对话里只说"盘点完成"；只有直接影响我下一步的发现（比如缺了我必须补的文件、某个检查没过要我处理）才单独说，并按选择题或"要你做的事"（最多 3 条）给出。
回复按 docs/reply-style.md。
