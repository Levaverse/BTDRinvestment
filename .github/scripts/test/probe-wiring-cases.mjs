// wait-checks.sh 与 health-probe.mjs 的接线（M6A 2.22a）：判红后只在 e2e 红时取探针结果，经 --probe 交给 classify-failure.mjs；
// 保留 timeout 90s 与 --slot-exhausted；探针只影响分类，不改变 wait-checks.sh 的退出码与结果文件。PW-1 起。
// 夹具：把真的 wait-checks.sh、delivery-base.mjs、classify-failure.mjs 复制到夹具里，
// classify-failure.mjs 前面套一层只记参数的外壳（真的在旁边，名字是 classify-real.mjs）；gh 一律是假的（helpers/m7a-gh.mjs）。
// 探针从 origin/main 的可信副本运行（M6A 批 3 审查修复）：每个世界的 main 上提交一份真的 trusted-export.mjs 和一个按环境变量输出的假 health-probe.mjs；
// 夹具里（"任务工作树"这一侧）放的 health-probe.mjs 是诱饵，被运行就记进 DECOY_LOG，PW-9 要求它从不被运行。
// bash、jq、timeout 齐全才跑；找不到时整组 skip 并打印原因，skip 不算通过。
import assert from "node:assert/strict";
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { bashSkipReason, cleanupWorlds, shellWorld, templateRoot } from "./helpers/m7a-shell.mjs";
import { makeFixtureDir, removeFixtureDir } from "./helpers/fixture-root.mjs";

const bashSkip = bashSkipReason();
if (bashSkip) console.log("# 跳过 probe-wiring-cases：" + bashSkip);

const root = templateRoot();
const URL_VERIFY = "https://github.com/acme/shop/actions/runs/11/job/5";
const URL_E2E = "https://github.com/acme/shop/actions/runs/22";
const iso = (offsetSeconds) => new Date(Date.now() + offsetSeconds * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
let ids = 3000;

const DECOY_PROBE = `import { appendFileSync } from "node:fs";
appendFileSync(process.env.DECOY_LOG ?? "decoy.log", "worktree probe ran\\n");
console.log("db_quota");
`;
const FAKE_PROBE = `import { appendFileSync } from "node:fs";
appendFileSync(process.env.PROBE_LOG, process.argv.slice(2).join(" ") + "\\n");
if (process.env.FAKE_PROBE_SLEEP) await new Promise((resolve) => setTimeout(resolve, Number(process.env.FAKE_PROBE_SLEEP)));
if (process.env.FAKE_PROBE_CRASH) process.exit(3);
console.log(process.env.FAKE_PROBE ?? "unavailable");
`;
const CLASSIFY_SHELL = `import { spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
appendFileSync(process.env.ARGS_LOG, process.argv.slice(2).join(" ") + "\\n");
const real = join(dirname(fileURLToPath(import.meta.url)), "classify-real.mjs");
process.exitCode = spawnSync(process.execPath, [real, ...process.argv.slice(2)], { stdio: "inherit" }).status ?? 1;
`;

let copy;
let waitScript;
before(() => {
  if (bashSkip) return;
  copy = makeFixtureDir("pw-copy");
  const bin = join(copy, ".ai", "bin");
  const scripts = join(copy, ".github", "scripts");
  mkdirSync(bin, { recursive: true });
  mkdirSync(scripts, { recursive: true });
  for (const name of ["wait-checks.sh", "delivery-base.mjs"]) cpSync(join(root, ".ai", "bin", name), join(bin, name));
  cpSync(join(root, ".ai", "bin", "classify-failure.mjs"), join(bin, "classify-real.mjs"));
  writeFileSync(join(bin, "classify-failure.mjs"), CLASSIFY_SHELL);
  writeFileSync(join(bin, "health-probe.mjs"), DECOY_PROBE);
  for (const name of ["tier.mjs", "change-classes.mjs", "migration-sql.mjs", "path-pattern.mjs"]) {
    cpSync(join(root, ".github", "scripts", name), join(scripts, name));
  }
  // shellWorld.run 把脚本名接在 template/.ai/bin 后面，所以给相对路径。
  waitScript = relative(join(root, ".ai", "bin"), join(bin, "wait-checks.sh")).split("\\").join("/");
});
after(() => {
  cleanupWorlds();
  if (copy) removeFixtureDir(copy);
});

const facts = (head, overrides = {}) => ({ path: ".github/workflows/ci.yml@refs/pull/7/merge", head_sha: head, event: "pull_request", repository: { full_name: "acme/shop" }, ...overrides });
const run = (w, name, conclusion) => ({ id: ++ids, name, head_sha: w.head, status: "completed", conclusion, completed_at: iso(-600), details_url: name === "e2e" ? URL_E2E : URL_VERIFY, app: { slug: "github-actions" } });
const vercel = () => ({ id: ++ids, context: "Vercel", state: "success", creator: { login: "vercel[bot]" }, target_url: "https://vercel.example/d/1" });
const slotStatus = (description) => ({ id: ++ids, context: "preview-schema", state: "pending", description, creator: { login: "github-actions[bot]" } });

// red: 红的检查名；logs: 运行编号 11（verify）与 33（e2e）的失败日志
function world(name, { red, logs = {}, statuses = [] }) {
  const w = shellWorld(name);
  w.setState({
    runs: { 11: facts(w.head), 33: facts(w.head, { path: ".github/workflows/e2e.yml", event: "deployment_status" }) },
    runList: [{ databaseId: 33, conclusion: "failure", event: "deployment_status" }],
    logs: { 11: logs.verify ?? "✘ shop renders the price", 33: logs.e2e ?? "500 Internal Server Error" },
    checkRuns: ["verify", "guard", "e2e"].map((check) => run(w, check, red.includes(check) ? "failure" : "success")),
    statuses: [vercel(), ...statuses],
  });
  w.argsLog = join(w.stateDir, "args.log");
  w.probeLog = join(w.stateDir, "probe.log");
  w.decoyLog = join(w.stateDir, "decoy.log");
  seedMain(w, FAKE_PROBE);
  return w;
}

// origin/main 上的可信代码：真的 trusted-export.mjs 加给定的 health-probe.mjs（和它需要的文件）。
function seedMain(w, probeSource, extra = {}) {
  w.repo.commit({
    ".ai/bin/trusted-export.mjs": readFileSync(join(root, ".ai", "bin", "trusted-export.mjs"), "utf8"),
    ".ai/bin/health-probe.mjs": probeSource,
    ...extra,
  }, "trusted probe", "main");
}
const go = (w, env = {}) => {
  const started = Date.now();
  const got = w.run(waitScript, [String(w.pr), "0"], { env: { ARGS_LOG: w.argsLog, PROBE_LOG: w.probeLog, DECOY_LOG: w.decoyLog, ...env }, timeoutMs: 170000 });
  return { ...got, ms: Date.now() - started };
};
const lines = (file) => (existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : []);

describe("PW wait-checks.sh 与健康探针", { skip: bashSkip }, () => {
  test("PW-1 只有 e2e 红、日志 500、探针 db_quota：退出 1，结果 red，类别 infra-quota，参数带 --probe db_quota", () => {
    const w = world("pw-1", { red: ["e2e"] });
    const got = go(w, { FAKE_PROBE: "db_quota" });
    assert.equal(got.code, 1, got.err);
    assert.equal(w.read("cezar-ci-result"), "red 7 " + w.head + "\n");
    assert.equal(w.read("cezar-ci-class").split(" ")[0], "infra-quota");
    assert.equal(w.read("cezar-ci-class"), "infra-quota 7 " + w.head + " probe-db-quota\n");
    assert.deepEqual(lines(w.argsLog), ["7 " + w.head + " --probe db_quota"]);
    assert.deepEqual(lines(w.probeLog), ["7 " + w.head]);
  });

  test("PW-2 探针 unavailable：类别 content；classify-failure 的参数里没有 --probe（读不懂的词、探针崩溃也一样）", () => {
    for (const env of [{ FAKE_PROBE: "unavailable" }, { FAKE_PROBE: "garbage; rm -rf" }, { FAKE_PROBE: "", FAKE_PROBE_CRASH: "1" }]) {
      const w = world("pw-2", { red: ["e2e"] });
      const got = go(w, env);
      assert.equal(got.code, 1, got.err);
      assert.equal(w.read("cezar-ci-result"), "red 7 " + w.head + "\n", JSON.stringify(env));
      assert.equal(w.read("cezar-ci-class"), "content 7 " + w.head + " no-match\n", JSON.stringify(env));
      assert.deepEqual(lines(w.argsLog), ["7 " + w.head], JSON.stringify(env));
    }
  });

  test("PW-3 只有 e2e 红、preview-schema 写着 No free preview schema slot、探针 ok：类别 infra-slot，--slot-exhausted 仍传", () => {
    const w = world("pw-3", { red: ["e2e"], statuses: [slotStatus("No free preview schema slot")] });
    const got = go(w, { FAKE_PROBE: "ok" });
    assert.equal(got.code, 1, got.err);
    assert.equal(w.read("cezar-ci-class").split(" ")[0], "infra-slot");
    assert.deepEqual(lines(w.argsLog), ["7 " + w.head + " --slot-exhausted --probe ok"]);
  });

  test("PW-4 verify 内容红加 e2e 红、探针 db_quota：类别 content（混合红灯按内容红），探针结果仍交给分类器", () => {
    const w = world("pw-4", { red: ["verify", "e2e"] });
    const got = go(w, { FAKE_PROBE: "db_quota" });
    assert.equal(got.code, 1, got.err);
    assert.equal(w.read("cezar-ci-class").split(" ")[0], "content");
    assert.deepEqual(lines(w.argsLog), ["7 " + w.head + " --probe db_quota"]);
  });

  test("PW-5 只有 verify 红（或只有 guard 红）：探针没有被调用", () => {
    for (const red of [["verify"], ["guard"]]) {
      const w = world("pw-5", { red });
      const got = go(w, { FAKE_PROBE: "db_quota" });
      assert.equal(got.code, 1, got.err);
      assert.equal(lines(w.probeLog).length, 0, red.join());
      assert.equal(lines(w.argsLog).some((line) => line.includes("--probe")), false, red.join());
      assert.equal(w.read("cezar-ci-result"), "red 7 " + w.head + "\n");
    }
  });

  test("PW-6 假探针睡 40 秒：30 秒后按 unavailable 继续，总时长不超过 130 秒，结果仍是 red", () => {
    const w = world("pw-6", { red: ["e2e"] });
    const got = go(w, { FAKE_PROBE: "db_quota", FAKE_PROBE_SLEEP: "40000" });
    assert.equal(got.code, 1, got.err);
    assert.ok(got.ms < 130000, "耗时 " + got.ms + " ms");
    assert.ok(got.ms >= 29000, "探针应当被等满 30 秒：" + got.ms + " ms");
    assert.equal(w.read("cezar-ci-result"), "red 7 " + w.head + "\n");
    assert.equal(w.read("cezar-ci-class").split(" ")[0], "content");
    assert.equal(lines(w.argsLog).some((line) => line.includes("--probe")), false);
  });

  test("PW-7 全绿：不调用探针，不调用分类器，退出 0；探针只在已经判红之后运行，永远不会把红变绿", () => {
    const w = world("pw-7", { red: [] });
    const got = go(w, { FAKE_PROBE: "ok" });
    assert.equal(got.code, 0, got.err);
    assert.equal(w.read("cezar-ci-result"), "green 7\n");
    assert.equal(lines(w.probeLog).length, 0);
    assert.equal(lines(w.argsLog).length, 0);
    // 红灯加探针 ok：照样红
    const red = world("pw-7b", { red: ["e2e"] });
    assert.equal(go(red, { FAKE_PROBE: "ok" }).code, 1);
    assert.equal(red.read("cezar-ci-result"), "red 7 " + red.head + "\n");
    assert.equal(red.exists("cezar-ci-head"), false);
  });

  test("PW-9 探针从 origin/main 的可信副本运行：工作树这一侧的同名探针（诱饵）从不被运行", () => {
    const w = world("pw-9", { red: ["e2e"] });
    const got = go(w, { FAKE_PROBE: "db_quota" });
    assert.equal(got.code, 1, got.err);
    assert.deepEqual(lines(w.probeLog), ["7 " + w.head], "main 上的探针被运行了一次");
    assert.equal(existsSync(w.decoyLog), false, "工作树里的探针不应被运行");
    assert.deepEqual(lines(w.argsLog), ["7 " + w.head + " --probe db_quota"]);
  });

  test("PW-10 密钥隔离：任务进程环境、gh 子进程环境和运行日志里都找不到放行密钥；探针进程自己也只读文件、不读环境变量", () => {
    const SECRET = "PROBE-SECRET-INVALID-xyz";
    const w = world("pw-10", { red: ["e2e"] });
    // main 上换成真的探针和它导入的文件
    const scripts = join(root, ".github", "scripts");
    seedMain(w, readFileSync(join(root, ".ai", "bin", "health-probe.mjs"), "utf8"), Object.fromEntries(
      ["preview-evidence.mjs", "change-classes.mjs", "tier.mjs", "migration-sql.mjs", "path-pattern.mjs"].map((name) => [".github/scripts/" + name, readFileSync(join(scripts, name), "utf8")])));
    const secretFile = join(w.stateDir, "probe-secret");
    writeFileSync(secretFile, SECRET + "\n");
    chmodSync(secretFile, 0o600);
    // bash 一侧的 gh（wait-checks.sh 自己的 gh 调用）：先把进程环境倒进文件
    const ghShim = join(w.bin, "gh");
    const envDump = join(w.stateDir, "bash-gh-env.txt");
    writeFileSync(ghShim, readFileSync(ghShim, "utf8").replace("\n", '\nenv >> "$ENV_DUMP"\n'));
    const processLog = join(w.stateDir, "node-processes.log");
    const ghLog = join(w.stateDir, "node-gh-env.log");
    const helperUrl = (name) => pathToFileURL(fileURLToPath(new URL("./helpers/" + name, import.meta.url))).href;
    const got = go(w, {
      // 旧版手册让人 export 的做法：环境里有密钥。wait-checks.sh 必须把它清掉。
      VERCEL_AUTOMATION_BYPASS_SECRET: SECRET,
      CEZ_PROBE_SECRET_FILE: secretFile, PROBE_ENV_VALUE_FILE: secretFile,
      CEZ_PREVIEW_PROJECT_ID: "prj_abc123", CEZ_PREVIEW_ENV: "Preview", CEZ_PREVIEW_ACTOR_ID: "12345", CEZ_PREVIEW_SLUG: "shop", CEZ_PREVIEW_SUFFIX: "acme-team.vercel.app",
      ENV_DUMP: envDump, PROBE_ENV_PROCESS_LOG: processLog, PROBE_ENV_GH_LOG: ghLog,
      NODE_OPTIONS: "--import=" + helperUrl("m7a-gh-preload.mjs") + " --import=" + helperUrl("probe-env-preload.mjs"),
    });
    assert.equal(got.code, 1, got.err);
    assert.equal(w.read("cezar-ci-result"), "red 7 " + w.head + "\n");
    // 正对照：探针确实运行了，gh 确实被调用了（否则下面的"找不到"什么也证明不了）
    const processes = lines(processLog);
    assert.ok(processes.includes("health-probe.mjs secret=no"), "探针进程应当运行过：" + processes.join(" | "));
    const ghCalls = lines(ghLog).map((line) => JSON.parse(line));
    const probeCalls = ghCalls.filter((call) => call.by === "health-probe.mjs");
    assert.ok(probeCalls.length >= 1, "探针应当调用过 gh");
    assert.ok(readFileSync(envDump, "utf8").includes("CEZ_BRANCH="), "wait-checks.sh 自己的 gh 也应当被调用过");
    // 任务进程树：wait-checks.sh 的 gh、所有 node 进程（含探针）的环境里没有密钥
    assert.equal(processes.some((line) => line.endsWith("secret=yes")), false, processes.join(" | "));
    assert.equal(/VERCEL_AUTOMATION_BYPASS_SECRET|PROBE-SECRET-INVALID/.test(readFileSync(envDump, "utf8")), false, "bash 一侧的 gh 环境里有密钥");
    // 探针启动的 gh 子进程：显式传了环境，里面没有密钥，也没有密钥文件路径；非密钥配置照常传
    assert.equal(ghCalls.some((call) => call.secret), false, "任何 node 进程启动的 gh 都不带密钥");
    for (const call of probeCalls) {
      assert.equal(call.explicitEnv, true);
      assert.equal(call.secret, false);
      assert.equal(call.names.includes("CEZ_PROBE_SECRET_FILE"), false);
      assert.equal(call.names.includes("VERCEL_AUTOMATION_BYPASS_SECRET"), false);
      assert.ok(call.names.includes("CEZ_PREVIEW_PROJECT_ID"));
    }
    // 运行日志与结果文件：找不到密钥值；提示只写变量名
    assert.equal((got.out + got.err).includes(SECRET), false);
    assert.match(got.err, /VERCEL_AUTOMATION_BYPASS_SECRET was set in this environment; it was removed/);
    for (const file of readdirSync(join(w.dir, ".git")).filter((name) => name.startsWith("cezar-ci-"))) {
      assert.equal(readFileSync(w.gitFile(file), "utf8").includes(SECRET), false, file);
    }
    assert.equal(lines(w.argsLog).some((line) => line.includes(SECRET)), false);
  });

  test("PW-11 origin/main 上没有探针（或导出失败）：按 unavailable 继续，红灯照常记录、分类，退出 1，工作树里的探针仍不被运行", () => {
    const w = world("pw-11", { red: ["e2e"] });
    w.repo.commit({ ".ai/bin/health-probe.mjs": null }, "drop probe", "main");
    const got = go(w, { FAKE_PROBE: "db_quota" });
    assert.equal(got.code, 1, got.err);
    assert.equal(w.read("cezar-ci-result"), "red 7 " + w.head + "\n");
    assert.equal(w.read("cezar-ci-class").split(" ")[0], "content");
    assert.deepEqual(lines(w.argsLog), ["7 " + w.head]);
    assert.equal(existsSync(w.decoyLog), false);
    assert.equal(lines(w.probeLog).length, 0);
  });
});

describe("PW-8 wait-checks.sh 的文字（静态）", () => {
  const text = () => readFileSync(join(root, ".ai", "bin", "wait-checks.sh"), "utf8");
  test("保留 timeout 90s 与 slot_flag，探针只在 e2e 红时从可信副本取，用 timeout 30s，结果词只认三个", () => {
    const source = text();
    assert.equal(source.split('timeout 90s node "$here/classify-failure.mjs"').length - 1, 1);
    assert.equal(source.split("slot_flag $probe_flag").length - 1, 1);
    assert.match(source, /if grep -q '\^e2e ' "\$red_file"/);
    assert.match(source, /probe=\$\(trusted_probe\) \|\| probe=unavailable/);
    assert.match(source, /timeout 30s env -u VERCEL_AUTOMATION_BYPASS_SECRET node "\$trusted\/\.ai\/bin\/health-probe\.mjs" "\$pr" "\$sha"/);
    assert.equal(source.includes('$here/health-probe.mjs'), false, "探针不从工作树加载");
    assert.match(source, /git show "\$main_sha:\.ai\/bin\/trusted-export\.mjs"/);
    assert.match(source, /git rev-parse --verify 'origin\/main\^\{commit\}'/);
    assert.match(source, /^  unset VERCEL_AUTOMATION_BYPASS_SECRET$/m);
    assert.ok(source.indexOf("unset VERCEL_AUTOMATION_BYPASS_SECRET") < source.indexOf("delivery=$(node"), "清除放在第一个子进程之前");
    assert.match(source, /case "\$probe" in ok\|db_quota\|db_unreachable\) probe_flag="--probe \$probe" ;; esac/);
    assert.equal(source.split("printf 'green").length - 1, 1, "探针不新增变绿的路径");
    assert.match(source, /^# When e2e is red it first asks the verified test preview's \/api\/health\?deep=1 \(health-probe\.mjs\); an unavailable probe is ignored\.$/m);
  });
});
