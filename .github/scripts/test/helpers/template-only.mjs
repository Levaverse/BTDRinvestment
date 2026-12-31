// 只在模板仓库里成立的用例用它跳过。这些用例查的是定型前的模板原件：云端、本地两版的标记段都在，
// .ai/variants/ 下的整文件变体、执行器清单 .ai/executor.json、START.md 都在，还能把模板复制一份再定型一次。
// 装进项目、运行 set-executor.mjs 定型之后，另一版的文字和这些文件都删掉了，这些用例跳过，不算失败。
// 判断依据：执行器清单还在不在（定型时删掉它，模板仓库里一直在）。
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const TEMPLATE_ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
export const isTemplateRepo = existsSync(join(TEMPLATE_ROOT, ".ai", "executor.json"));
// 给 test()、describe() 的 skip 用：模板仓库里是 false（照常跑），定型后的项目里是跳过的理由。
export const templateOnly = isTemplateRepo ? false : "只在模板仓库里跑：这个项目已经定型，另一版的文字和定型前的文件都已删掉";
