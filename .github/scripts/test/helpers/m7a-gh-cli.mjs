// bash 里的假 gh 转到这里：node m7a-gh-cli.mjs <gh 的参数…>。状态目录由环境变量 M7A_GH_STATE 给出（见 m7a-gh.mjs）。
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { handle } from "./m7a-gh.mjs";

const dir = process.env.M7A_GH_STATE;
const args = process.argv.slice(2);
appendFileSync(join(dir, "calls.log"), args.join(" ") + "\n");
const result = handle(args, JSON.parse(readFileSync(join(dir, "state.json"), "utf8")));
process.stdout.write(result.stdout);
process.stderr.write(result.stderr);
process.exitCode = result.code;
