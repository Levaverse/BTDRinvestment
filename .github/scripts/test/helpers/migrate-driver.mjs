// migrate() 的驱动：在子进程里（已通过 fake-pg-register.mjs 把 pg 换成假的）跑一次 migrate，把结果与假客户端的调用记录以一行 JSON 打到标准输出。
// 输入从标准输入读 JSON：
//   { mode: "collect", releases }  先用 collectBatches（在当前目录的 Git 仓库里）得到批次，再 migrate；
//   { mode: "batches", batches }   直接给批次（文件自带 bootstrap 字段，用来验证 migrate 只认布尔 true）。
// 可选字段：applied（整数）——前 applied 个批次的文件已在假库的账本里、发布位置也已记录（假库的类型就是空库生成的那份）；maxNewFiles——传给 migrate 的预授权文件数；
// backup——假库里备份 schema 与表的状态（见 fake-pg.mjs 的 backupState）；output——migrate 的清单输出路径（相对当前目录，写 <output> 与 <output>.manifest.json）；
// ledgerNames——这些文件名已在假库的账本里（不论批次；摘要用文件自己的 digest）。结果里的 returned 是 migrate 的返回值。
import { readFileSync } from "node:fs";
import { collectBatches, migrate } from "../../migrate-schema.mjs";
import { schemaTypes } from "../../schema-types.mjs";
import { log, state } from "./fake-pg.mjs";

process.env.LOCAL_DATABASE_URL = "postgres://localhost:5432/rehearsal";
const input = JSON.parse(readFileSync(0, "utf8"));
let result;
try {
  const batches = input.mode === "collect" ? collectBatches(input.releases) : input.batches;
  if (input.applied !== undefined) {
    const types = await schemaTypes({ query: async () => ({ rows: [] }) }, "business_test");
    const done = batches.slice(0, input.applied);
    state.ledger = done.flatMap((batch) => batch.files.map(({ name, digest }) => ({ name, digest })));
    state.releases = done.map(({ sha }) => ({ sha, types }));
  }
  if (input.backup !== undefined) state.backup = input.backup;
  if (input.ledgerNames !== undefined) {
    const applied = new Set(input.ledgerNames);
    state.ledger = [...(state.ledger ?? []), ...batches.flatMap((batch) => batch.files).filter((file) => applied.has(file.name)).map(({ name, digest }) => ({ name, digest }))];
  }
  const returned = await migrate({
    target: "local", batches, ...(input.maxNewFiles === undefined ? {} : { maxNewFiles: input.maxNewFiles }), ...(input.output === undefined ? {} : { output: input.output }),
  });
  result = { ok: true, returned };
} catch (error) {
  result = { ok: false, message: error.message };
}
process.stdout.write(JSON.stringify({ ...result, log }) + "\n");
