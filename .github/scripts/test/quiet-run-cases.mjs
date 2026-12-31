// quiet-run.sh：检查命令的完整输出写进日志文件，屏幕上只留短的一段（AI 会话每一轮都会重读屏幕上的输出）。
// 用 bash 运行真实脚本（Windows 上是 Git Bash），在 local/test-fixtures/ 下的临时仓库里跑；缺 bash 时整组 skip。
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { makeFixtureDir, removeFixtureDir } from "./helpers/fixture-root.mjs";

const script = fileURLToPath(new URL("../../../.ai/bin/quiet-run.sh", import.meta.url)).replace(/\\/g, "/");
const probe = spawnSync("bash", ["-c", "command -v git >/dev/null && command -v sed >/dev/null && echo ok"], { encoding: "utf8" });
const skip = probe.error || probe.stdout.trim() !== "ok" ? "没有 bash、git 或 sed" : false;
if (skip) console.log("# 跳过 quiet-run-cases：" + skip);

const dirs = [];
after(() => dirs.forEach(removeFixtureDir));
let counter = 0;
function repo() {
  const dir = makeFixtureDir("quiet-run-" + process.pid + "-" + counter++);
  dirs.push(dir);
  execFileSync("git", ["init", "-q", dir]);
  return dir;
}
const run = (dir, args) => {
  const r = spawnSync("bash", [script, ...args], { cwd: dir, encoding: "utf8", timeout: 60000 });
  return { code: r.status, out: r.stdout, err: r.stderr, lines: r.stdout.split("\n").filter(Boolean) };
};

describe("quiet-run.sh", { skip }, () => {
  test("QR-01 通过：屏幕上只有一行，完整输出在日志里", () => {
    const dir = repo();
    const r = run(dir, ["local/logs/verify.log", "bash", "-c", "for i in $(seq 1 500); do echo ok $i; done"]);
    assert.equal(r.code, 0, r.err);
    assert.equal(r.lines.length, 1);
    assert.match(r.lines[0], /^通过：.*local\/logs\/verify\.log，共 500 行/);
    assert.equal(readFileSync(join(dir, "local", "logs", "verify.log"), "utf8").split("\n").filter(Boolean).length, 500);
  });
  test("QR-02 没通过：退出码原样；像失败的行最多 40 行（带行号），再加最后 40 行；颜色码去掉；日志是全文", () => {
    const dir = repo();
    const cmd = "for i in $(seq 1 300); do echo line $i; if [ $((i % 5)) -eq 0 ]; then printf '\\033[31mFAIL\\033[0m case %s\\n' $i; fi; done; echo 'Error: boom' >&2; exit 3";
    const r = run(dir, ["local/logs/test.log", "bash", "-c", cmd]);
    assert.equal(r.code, 3);
    assert.match(r.lines[0], /^没通过（退出码 3）/);
    const failing = r.out.split("--- 最后 40 行 ---")[0].split("\n").filter((l) => /^\d+:/.test(l));
    assert.equal(failing.length, 40, "像失败的行只留 40 行");
    assert.ok(failing.every((l) => !l.includes("\u001b")), "去掉颜色码");
    const tail = r.out.split("--- 最后 40 行 ---\n")[1].split("\n").filter(Boolean);
    assert.equal(tail.length, 40);
    assert.equal(tail.at(-1), "Error: boom");
    assert.ok(r.lines.length < 90, "屏幕上总共不到 90 行");
    assert.equal(readFileSync(join(dir, "local", "logs", "test.log"), "utf8").split("\n").filter(Boolean).length, 361);
  });
  test("QR-03 用法不对退出 2；不在仓库根目录退出 1", () => {
    const dir = repo();
    assert.equal(run(dir, ["local/logs/x.log"]).code, 2);
    assert.equal(run(dir, []).code, 2);
    const inner = join(dir, "sub");
    execFileSync("bash", ["-c", "mkdir -p \"$1\"", "_", inner.replace(/\\/g, "/")]);
    assert.equal(run(inner, ["x.log", "true"]).code, 1);
  });
});
