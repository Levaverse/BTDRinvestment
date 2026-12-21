// 独立审查的"启动"接线（M6B 2.7b-4）：不只测对象，而是真的把入口跑起来。
//  一、提交服务的实际入口 .ai/bin/submit-modules.mjs（进程当前目录不是仓库，像 systemd 那样）：高保障档的 integration 规则集必须含 independent-review，
//     标准档不要求，极简档只看 main 的规则集；读不出档位是单独的报错（退出码 78）。gh 不放进 PATH，用 --import 预加载 helpers/fake-gh-table-preload.mjs 换掉
//     execFileSync 里的 gh 调用（git 照真的跑），每次调用写进日志，用来断言"读了哪个规则集"和"在哪个目录里运行"。
//  二、合并入口 merge-pr.sh 里"审查核对"的异常分流：核对退出码 0 通过、3 没有回执（后台启动审查，等）、2 核对自己出错（读不到，等，不启动审查）、
//     1 与其他（拒绝）。门禁路径（极简档目标 main）与普通路径（automerge.sh）对同一退出码给同一个分流。
// 提交服务只在云端定型件里有：另一边整组 skip（不算通过）。
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { after, describe, test } from "node:test";
import { openForge } from "../../../.ai/bin/batch-io.mjs";
import { makeFixtureDir, removeFixtureDir } from "./helpers/fixture-root.mjs";
import { makeLedger } from "./helpers/m6a-ledger.mjs";
import { bashReason, cleanupWorlds, world } from "./helpers/m6a-merge-world.mjs";

const dirs = [];
after(() => {
  dirs.splice(0).forEach(removeFixtureDir);
  cleanupWorlds();
});

const aiDir = join(import.meta.dirname, "..", "..", "..", ".ai");
const script = join(aiDir, "bin", "submit-modules.mjs");
const preload = pathToFileURL(join(import.meta.dirname, "helpers", "fake-gh-table-preload.mjs")).href;
const cloudOnly = fs.existsSync(script) ? false : "提交服务（.ai/bin/submit-modules.mjs）只在云端定型件里有";

const FIXED = ["verify", "guard", "e2e", "Vercel"];
// gh api repos/{owner}/{repo}/rules/branches/<分支> 的应答：三类规则加一个必过检查列表（来源 integration_id 为正整数）。
const rules = (checks, { id = 15368 } = {}) => [
  { type: "pull_request" }, { type: "non_fast_forward" }, { type: "deletion" },
  { type: "required_status_checks", parameters: { required_status_checks: checks.map((context) => ({ context, integration_id: id })) } },
];

// 仓库自己当自己的 origin；origin/main 上的 docs/tier.md 按 tier 写；台账已存在（所以不读计划、不查集成测试证据），deliveryBase 与档位一致。
function setup(name, { tier, table }) {
  const dir = makeFixtureDir("startup-" + name);
  dirs.push(dir);
  const home = join(dir, "home");
  const state = join(home, "cezar-state", "p");
  fs.mkdirSync(state, { recursive: true });
  fs.mkdirSync(join(home, "cezar-bin"), { recursive: true });
  fs.writeFileSync(join(home, "cezar-bin", "notify.sh"), "cat > \"$(dirname \"$0\")/last-notice.txt\"\n");
  const base = tier === "minimal" ? "main" : "integration";
  fs.writeFileSync(join(state, "b.json"), JSON.stringify(makeLedger({ deliveryBase: base }), null, 2) + "\n");
  const repo = join(dir, "clone");
  fs.mkdirSync(repo);
  const git = (...args) => execFileSync("git", ["-C", repo, "-c", "user.name=test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", ...args], { stdio: "pipe" });
  git("init", "-q", "-b", "main");
  fs.mkdirSync(join(repo, "docs"), { recursive: true });
  fs.writeFileSync(join(repo, "docs", "tier.md"), "tier: " + tier + "\n");
  fs.writeFileSync(join(repo, "README.md"), "x\n");
  git("add", "-A");
  git("commit", "-q", "-m", "main");
  git("remote", "add", "origin", repo);
  const svcCwd = join(dir, "svc-cwd");
  fs.mkdirSync(svcCwd);
  const tablePath = join(dir, "gh-table.json");
  const logPath = join(dir, "gh-log.jsonl");
  fs.writeFileSync(tablePath, JSON.stringify(table));
  return { dir, home, repo, svcCwd, tablePath, logPath };
}

// 进程当前目录是空目录 svc-cwd（不是仓库）；Cezar 地址连不上，所以只有越过规则核对之后才会因它失败。
function start(world) {
  const result = spawnSync("node", [script, "b"], {
    cwd: world.svcCwd, encoding: "utf8", timeout: 90000,
    env: {
      ...process.env, HOME: world.home, USERPROFILE: world.home, CEZAR_PROJECT_NAME: "p", CEZAR_PROJECT_ROOT: world.repo,
      CEZAR_API_URL: "http://127.0.0.1:9", GIT_TERMINAL_PROMPT: "0", NODE_OPTIONS: "--import=" + preload,
      FAKE_GH_TABLE: world.tablePath, FAKE_GH_LOG: world.logPath,
    },
  });
  return { ...result, log: fs.existsSync(world.logPath) ? fs.readFileSync(world.logPath, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [] };
}
const ghEndpoints = (log) => log.filter((entry) => entry.file === "gh").map((entry) => entry.args.find((item, at) => at > 0 && !item.startsWith("-")).replace(/^repos\/[^/]+\/[^/]+\//, ""));
const GENERIC = /The batch service could not safely start\./;

describe("提交服务的实际入口：规则集登记 independent-review（7b-11）", { skip: cloudOnly }, () => {
  test("1 高保障档，integration 规则集只有 verify、guard、e2e、Vercel：退出码 78，标准错误含 Required integration rules are missing，没有走到 Cezar", () => {
    const w = setup("high-missing", { tier: "high", table: { "rules/branches/integration": rules(FIXED) } });
    const result = start(w);
    assert.equal(result.status, 78, result.stderr);
    assert.match(result.stderr, /Required integration rules are missing/);
    assert.doesNotMatch(result.stderr, GENERIC);
  });

  test("1b 高保障档，规则集里有 independent-review 但来源不是应用（integration_id 为 0）：同样退出码 78", () => {
    const checks = rules(FIXED).map((rule) => rule.type === "required_status_checks"
      ? { ...rule, parameters: { required_status_checks: [...FIXED.map((context) => ({ context, integration_id: 15368 })), { context: "independent-review", integration_id: 0 }] } } : rule);
    const w = setup("high-unowned", { tier: "high", table: { "rules/branches/integration": checks } });
    const result = start(w);
    assert.equal(result.status, 78, result.stderr);
    assert.match(result.stderr, /Required integration rules are missing/);
  });

  test("2 高保障档，规则集另含 independent-review：越过规则核对，失败在后面的 Cezar 连接（通用句、退出码 1），日志里读过 rules/branches/integration", () => {
    const w = setup("high-ok", { tier: "high", table: { "rules/branches/integration": rules([...FIXED, "independent-review"]) } });
    const result = start(w);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, GENERIC);
    assert.deepEqual(ghEndpoints(result.log), ["rules/branches/integration"]);
  });

  test("3 标准档，规则集只有四项：不要求 independent-review，同第 2 例", () => {
    const w = setup("standard", { tier: "standard", table: { "rules/branches/integration": rules(FIXED) } });
    const result = start(w);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, GENERIC);
    assert.deepEqual(ghEndpoints(result.log), ["rules/branches/integration"]);
  });

  test("4 极简档：只读 rules/branches/main，不读 integration；main 的必过检查里没有 independent-review 照样越过", () => {
    const w = setup("minimal", { tier: "minimal", table: { "rules/branches/main": rules(["verify", "guard"]) } });
    const result = start(w);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, GENERIC);
    assert.deepEqual(ghEndpoints(result.log), ["rules/branches/main"]);
  });

  test("5 日志里每一次 gh、git 调用的运行目录都是克隆目录，不是进程当前目录 svc-cwd（git show 在 svc-cwd 里读不到档位）", () => {
    const w = setup("cwd", { tier: "high", table: { "rules/branches/integration": rules([...FIXED, "independent-review"]) } });
    const result = start(w);
    assert.equal(result.status, 1, result.stderr);
    assert.ok(result.log.some((entry) => entry.file === "gh"));
    assert.ok(result.log.some((entry) => entry.file === "git" && entry.args.includes("show")), "读档位的 git show 在日志里");
    const real = (path) => fs.realpathSync.native(path);
    for (const entry of result.log) assert.equal(real(entry.cwd), real(w.repo), entry.file + " " + entry.args.join(" "));
    assert.notEqual(real(w.svcCwd), real(w.repo));
  });

  test("5b origin/main 上没有 docs/tier.md（规则集读得出）：入口在读交付分支那一步就停，退出码 78（The development tier could not be read from main），不是 Required integration rules are missing，也没有读规则集", () => {
    const w = setup("no-tier", { tier: "high", table: { "rules/branches/integration": rules(FIXED) } });
    const git = (...args) => execFileSync("git", ["-C", w.repo, "-c", "user.name=test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", ...args], { stdio: "pipe" });
    git("rm", "-q", "docs/tier.md");
    git("commit", "-q", "-m", "drop the tier file");
    const result = start(w);
    assert.equal(result.status, 78, result.stderr);
    assert.match(result.stderr, /The development tier could not be read from main/);
    assert.doesNotMatch(result.stderr, /Required integration rules are missing/);
    assert.deepEqual(ghEndpoints(result.log), []);
  });
});

describe("单元层：verifyDeliveryRules 的档位读取（7b-11 第 6 例）", () => {
  const answer = (log, { tierFails = false, tier = "high" } = {}) => (file, args) => {
    log.push([file, ...args]);
    if (file === "gh") return JSON.stringify(rules(FIXED));
    if (file === "git" && args[0] === "show") {
      if (tierFails) throw Object.assign(new Error("fatal: path 'docs/tier.md' does not exist in 'origin/main'"), { status: 128 });
      return "tier: " + tier + "\n";
    }
    throw new Error("unexpected " + file + " " + args.join(" "));
  };

  test("6 git show origin/main:docs/tier.md 抛错 → verifyDeliveryRules('integration') 抛 Cannot read docs/tier.md from origin/main（不是 Required integration rules are missing）", () => {
    const log = [];
    const forge = openForge("/nowhere", answer(log, { tierFails: true }));
    assert.throws(() => forge.verifyDeliveryRules("integration"), (error) => error.message === "Cannot read docs/tier.md from origin/main");
    assert.ok(log.some((call) => call[0] === "git" && call[1] === "show" && call[2] === "origin/main:docs/tier.md"));
  });

  test("6b 读得出档位时：高保障要求 independent-review（缺则抛 Required integration rules are missing），标准档不要求", () => {
    assert.throws(() => openForge("/nowhere", answer([], { tier: "high" })).verifyDeliveryRules("integration"), /Required integration rules are missing/);
    assert.doesNotThrow(() => openForge("/nowhere", answer([], { tier: "standard" })).verifyDeliveryRules("integration"));
  });

  test("6c verifyDeliveryRules('main') 不读档位：没有任何 git show 调用，档位读不出也照样通过", () => {
    const log = [];
    const forge = openForge("/nowhere", answer(log, { tierFails: true }));
    assert.doesNotThrow(() => forge.verifyDeliveryRules("main"));
    assert.ok(!log.some((call) => call[0] === "git"), "极简档（main）不读档位");
  });
});

describe("合并入口里审查核对的异常分流（merge-pr.sh 真的跑起来）", { skip: bashReason() }, () => {
  const SHOP_TITLE = "[未通过] shop";
  const puts = (w) => w.puts();
  // 极简档：目标 main 的板块 PR 走门禁路径，门禁自己不查审查，merge-pr.sh 在取锁前核对。
  function gatePath(rc, label) {
    const w = world("rs-gate-" + label, { tier: "minimal" });
    w.addPr(50, { head: "module/shop", base: "main", title: SHOP_TITLE });
    w.gate("default", { decision: "allow", classId: "module", mergeMethod: "squash" }, { pr: 50 });
    w.write("review-rc", String(rc));
    const result = w.run([50]);
    return { w, result };
  }
  // 标准档：目标 integration 的板块 PR 走普通路径（可信副本里的 automerge.sh）。
  function ordinaryPath(rc, label) {
    const w = world("rs-ord-" + label);
    w.addPr(7, { head: "module/shop", title: SHOP_TITLE });
    w.gate("default", { decision: "deny", reason: "ordinary-path", classId: "module" }, { pr: 7 });
    w.taskOn("module/shop", 7);
    w.write("review-rc", String(rc));
    const result = w.run([7]);
    return { w, result };
  }

  test("门禁路径：3（没有回执）→ 后台启动审查、退出 5 review-pending；没有取锁、没有 PUT", () => {
    const { w, result } = gatePath(3, "3");
    assert.equal(result.code, 5, result.err);
    assert.deepEqual([result.json.result, result.json.reason], ["waiting", "review-pending"]);
    assert.deepEqual(w.log("review-run.log"), ["review 50 --detached --wait-minutes 0"]);
    assert.deepEqual(puts(w), []);
    assert.equal(w.log("claim.log").length, 0);
  });

  test("门禁路径：2（核对自己出错）→ 退出 5 review-pending、不启动审查（读不出不等于没有回执）、不是 review-invalid；没有取锁、没有 PUT", () => {
    const { w, result } = gatePath(2, "2");
    assert.equal(result.code, 5, result.err);
    assert.deepEqual([result.json.result, result.json.reason], ["waiting", "review-pending"]);
    assert.match(result.json.next, /没能读出结果/);
    assert.deepEqual(w.log("review-run.log"), []);
    assert.deepEqual(puts(w), []);
    assert.equal(w.log("claim.log").length, 0);
  });

  test("门禁路径：1（头变了、有未处理的意见、回执不合规）→ 退出 1 review-invalid；其他退出码（4、127）同样拒绝，不当成等待；都没有启动审查、没有 PUT", () => {
    for (const rc of [1, 4, 127]) {
      const { w, result } = gatePath(rc, "x" + rc);
      assert.equal(result.code, 1, "rc " + rc + "：" + result.err);
      assert.equal(result.json.reason, "review-invalid", "rc " + rc);
      assert.deepEqual(w.log("review-run.log"), [], "rc " + rc);
      assert.deepEqual(puts(w), [], "rc " + rc);
    }
  });

  test("门禁路径：0 → 合并（一次 PUT）；核对排在取锁之前（claim.log 里第一条是 lock-merge，review.log 里 verify 已经有了）", () => {
    const { w, result } = gatePath(0, "0");
    assert.equal(result.code, 0, result.err);
    assert.equal(puts(w).length, 1);
    assert.deepEqual(w.log("review.log").map((line) => line.split(" ")[0]), ["verify"]);
    assert.ok(w.log("claim.log")[0].startsWith("lock-merge"));
  });

  test("两条路径对同一核对退出码给同一分流：2 与 3 都是退出 5（等），1 是退出 1（拒绝）；等的时候都没有 PUT", () => {
    for (const [rc, want] of [[2, 5], [3, 5], [1, 1]]) {
      const gate = gatePath(rc, "same-g" + rc);
      const ordinary = ordinaryPath(rc, "same-o" + rc);
      assert.equal(gate.result.code, want, "门禁路径 rc " + rc + "：" + gate.result.err);
      assert.equal(ordinary.result.code, want, "普通路径 rc " + rc + "：" + ordinary.result.err);
      assert.deepEqual(puts(gate.w), [], "门禁路径 rc " + rc);
      assert.deepEqual(puts(ordinary.w), [], "普通路径 rc " + rc);
    }
  });
});
