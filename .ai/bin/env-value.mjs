#!/usr/bin/env node
// 把 .env.local 里一个名字的值交给下一条命令（只能接管道，不在屏幕上打印）。同步测试密钥到 Vercel、GitHub 时用它取值，多行的值（私钥、证书）
// 也整段取到（规则同 dotenv，见 dotenv.mjs），不要用 grep、cut 按行取：
//   node .ai/bin/env-value.mjs <名字> [--file <路径>] | gh secret set <名字>
//   node .ai/bin/env-value.mjs <名字> | vercel env add <名字> preview
//   node .ai/bin/env-value.mjs --check <名字> … [--file <路径>]     只说每个名字有没有值、几行，不给值（读回核对用）
// --file 缺省是当前目录的 .env.local。值原样输出，结尾不加换行。
// 退出码：0 成功；2 用法错误或标准输出是终端（会把值打在屏幕上）；3 文件里没有这个名字或值是空的（--check：有一个没有值）。
// 导入本文件没有副作用；为测试导出 run()。
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { readDotenv } from "./dotenv.mjs";

const NAME = /^[A-Za-z_][A-Za-z0-9_.-]*$/;
const USAGE = "用法：node .ai/bin/env-value.mjs <名字> [--file <路径>] | <接收的命令>，或 node .ai/bin/env-value.mjs --check <名字> … [--file <路径>]";

export function run(argv, { cwd = process.cwd(), isTTY = process.stdout.isTTY, out = (text) => process.stdout.write(text), err = (text) => process.stderr.write(text) } = {}) {
  const args = [...argv];
  let file = ".env.local";
  const at = args.indexOf("--file");
  if (at >= 0) {
    if (!args[at + 1]) return err(USAGE + "\n"), 2;
    file = args[at + 1];
    args.splice(at, 2);
  }
  const check = args[0] === "--check";
  const names = check ? args.slice(1) : args;
  if (names.length === 0 || (!check && names.length !== 1) || names.some((name) => !NAME.test(name))) return err(USAGE + "\n"), 2;
  const values = readDotenv(resolve(cwd, file));
  if (check) {
    let missing = false;
    for (const name of names) {
      const value = values.get(name) ?? "";
      if (value === "") missing = true;
      out(name + "：" + (value === "" ? "没有值" : "有值，" + value.split("\n").length + " 行") + "\n");
    }
    return missing ? 3 : 0;
  }
  if (isTTY) return err("不在屏幕上打印值：把它接到下一条命令，例如 node .ai/bin/env-value.mjs " + names[0] + " | gh secret set " + names[0] + "\n"), 2;
  const value = values.get(names[0]) ?? "";
  if (value === "") return err(file + " 里没有 " + names[0] + " 的值\n"), 3;
  out(value);
  return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) process.exitCode = run(process.argv.slice(2));
