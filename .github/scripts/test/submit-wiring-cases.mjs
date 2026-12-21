// 提交服务的启动与接线（2.5）：v1 台账先留原件、配置性错误退出码 78（systemd 不再重启）、其他错误退出码 1。
// 用真实的 submit-modules.mjs 当子进程跑，HOME 指向夹具；不碰网络（启动阶段在读 Cezar 之前就会停下）。
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { makeFixtureDir, removeFixtureDir } from "./helpers/fixture-root.mjs";
import { T0, at, makeLedger, sha } from "./helpers/m6a-ledger.mjs";

const dirs = [];
after(() => dirs.forEach(removeFixtureDir));
const bin = join(import.meta.dirname, "..", "..", "..", ".ai");
const script = join(bin, "bin", "submit-modules.mjs");

// tier 为 null 时 origin/main 上没有 docs/tier.md（档位读不出）。仓库自己当自己的 origin。
function setup(name, ledger, { tier = "standard" } = {}) {
  const dir = makeFixtureDir("m6a-wiring-" + name);
  dirs.push(dir);
  const home = join(dir, "home");
  const state = join(home, "cezar-state", "p");
  fs.mkdirSync(state, { recursive: true });
  fs.mkdirSync(join(home, "cezar-bin"), { recursive: true });
  fs.writeFileSync(join(home, "cezar-bin", "notify.sh"), "cat > \"$(dirname \"$0\")/last-notice.txt\"\nprintf '%s' \"$2\" > \"$(dirname \"$0\")/last-event.txt\"\n");
  fs.writeFileSync(join(state, "b.json"), JSON.stringify(ledger, null, 2) + "\n");
  const repo = join(dir, "repo");
  fs.mkdirSync(repo);
  const git = (...args) => execFileSync("git", ["-C", repo, "-c", "user.name=test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", ...args], { stdio: "pipe" });
  git("init", "-q", "-b", "main");
  fs.writeFileSync(join(repo, "README.md"), "x\n");
  if (tier !== null) {
    fs.mkdirSync(join(repo, "docs"), { recursive: true });
    fs.writeFileSync(join(repo, "docs", "tier.md"), "tier: " + tier + "\n");
  }
  git("add", "-A");
  git("commit", "-q", "-m", "main");
  git("remote", "add", "origin", repo);
  return { dir, home, state, repo };
}

function start({ home, repo }) {
  return spawnSync("node", [script, "b"], {
    encoding: "utf8", timeout: 60000,
    env: { ...process.env, HOME: home, USERPROFILE: home, CEZAR_PROJECT_NAME: "p", CEZAR_PROJECT_ROOT: repo, GIT_TERMINAL_PROMPT: "0" },
  });
}

const v1 = () => ({
  version: 1, project: "p", batch: "b", planSha: sha("a"), startedAt: T0, deadlineAt: at(720),
  modules: [{ id: "shop", dependsOn: ["foundation"], writablePaths: ["src/shop"], key: "Cezar batch p/b module shop", expectedBranch: "module/shop", status: "pending", runId: null, prNumber: null }],
});

describe("提交服务启动", () => {
  test("v1 台账启动后目录里有 .v1- 原件（逐字节相同），主文件已是 v2；启动在别处失败时退出码是 1", () => {
    const world = setup("v1", v1());
    const original = fs.readFileSync(join(world.state, "b.json"));
    const result = start(world);
    assert.equal(result.status, 1, result.stderr);
    const copies = fs.readdirSync(world.state).filter((name) => name.includes(".v1-"));
    assert.equal(copies.length, 1);
    assert.deepEqual(fs.readFileSync(join(world.state, copies[0])), original);
    assert.equal(JSON.parse(fs.readFileSync(join(world.state, "b.json"), "utf8")).version, 2);
    assert.equal(start(world).status, 1);
    assert.equal(fs.readdirSync(world.state).filter((name) => name.includes(".v1-")).length, 1, "再启动不再生成原件");
  });

  test("配置性错误（台账属于别的批次）：退出码 78，并尽力发一条 blocked 通知", () => {
    const other = makeLedger();
    other.batch = "other";
    const world = setup("config", other);
    const result = start(world);
    assert.equal(result.status, 78, result.stderr);
    assert.match(result.stderr, /belongs to a different batch/);
    const event = join(world.home, "cezar-bin", "last-event.txt");
    if (fs.existsSync(event)) {
      assert.equal(fs.readFileSync(event, "utf8"), "blocked");
      assert.match(fs.readFileSync(join(world.home, "cezar-bin", "last-notice.txt"), "utf8"), /提交服务拒绝启动/);
    }
  });

  test("已完成的批次直接退出 0；台账读不懂时退出码是 1（不是 78）", () => {
    const done = makeLedger();
    done.completedAt = T0;
    assert.equal(start(setup("done", done)).status, 0);
    const world = setup("broken", { version: 7 });
    assert.equal(start(world).status, 1);
  });

  test("接线：提交服务交给循环的 services 带着每一项（commonDir 给报告快照、事件文件三项给集成红灯与收尾）", () => {
    const text = fs.readFileSync(script, "utf8");
    const block = text.slice(text.indexOf("const services = {"), text.indexOf("const invocation"));
    for (const name of ["cezar", "forge", "save", "notify", "summaryPath", "commonDir", "board", "claimCap", "infraSummary", "classifyIntegrationRed", "recordInfraEvent", "archiveInfraEvents", "launch"]) {
      assert.match(block, new RegExp("\\b" + name + "\\b"), name);
    }
  });

  test("服务单元：Restart=on-failure 之后有 RestartPreventExitStatus=78", () => {
    const text = fs.readFileSync(join(bin, "systemd", "submit-modules.service"), "utf8");
    const lines = text.split("\n");
    assert.equal(lines.filter((line) => line === "RestartPreventExitStatus=78").length, 1);
    assert.equal(lines.indexOf("RestartPreventExitStatus=78"), lines.indexOf("Restart=on-failure") + 1);
  });
});
