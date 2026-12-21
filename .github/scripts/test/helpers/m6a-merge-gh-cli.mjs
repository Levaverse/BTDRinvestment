// bash 里的假 gh 转到这里：node m6a-merge-gh-cli.mjs <gh 的参数…>。状态目录由环境变量 MP_STATE 给出（见 m6a-merge-gh.mjs）。
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { handle } from "./m6a-merge-gh.mjs";

const dir = process.env.MP_STATE;
const args = process.argv.slice(2);
appendFileSync(join(dir, "calls.log"), args.join(" ") + "\n");
const file = join(dir, "gh-state.json");
// 并发的用例（几份入口同时启动）会同时调用假 gh：读不到完整的 JSON 就稍等重读；只在状态真的变了才写回（只读调用不写，别的进程就不会读到写了一半的文件）。
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const load = () => {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return JSON.parse(readFileSync(file, "utf8"));
    } catch (error) {
      if (attempt >= 20) throw error;
      sleep(25);
    }
  }
};
const state = load();
const before = JSON.stringify(state, null, 2);
const git = (...rest) => execFileSync("git", ["-C", state.origin, "-c", "user.name=test", "-c", "user.email=test@example.invalid", ...rest], {
  encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
}).trim();
const result = handle(args, state, { git });
const after = JSON.stringify(state, null, 2);
if (after !== before) writeFileSync(file, after);
process.stdout.write(result.stdout);
process.stderr.write(result.stderr);
process.exitCode = result.code;
