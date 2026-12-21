// 看门狗（2.19b）：只提醒、不停止。W-1 到 W-12 为计划用例，其后是接线与边界的补充反例。仅云端（cloud_only）。
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { deliverModules } from "../../../.ai/bin/batch-cycle.mjs";
import { notifyOnce } from "../../../.ai/bin/batch-finish.mjs";
import { openForge } from "../../../.ai/bin/batch-io.mjs";
import {
  firstAlertMin, repeatAlertMin, tokenAlertFrom, watchEnabled, watchRound, watchRuns,
} from "../../../.ai/bin/batch-watch.mjs";
import { makeFixtureDir, removeFixtureDir } from "./helpers/fixture-root.mjs";
import { fakeCezar, fakeForge, services, T0, at, entryOf, makeLedger } from "./helpers/m6a-ledger.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const binDir = join(here, "..", "..", "..", ".ai", "bin");

// 一个在跑的板块（shop）：提交时间是 T0，运行编号 r1。
function runningLedger({ deliveryBase = "integration" } = {}) {
  const ledger = makeLedger({ deliveryBase });
  const shop = entryOf(ledger, "shop");
  shop.status = "running";
  shop.runId = "r1";
  shop.submittedAt = T0;
  return { ledger, shop };
}
const run = (extra = {}) => ({ id: "r1", status: "running", steps: [{ id: "implement", status: "running" }], ...extra });
const text = (notices) => notices.map((notice) => notice.text).join("\n");

describe("watchRuns：90 分钟起提醒，之后每 60 分钟一次", () => {
  test("W-1 运行 89 分钟：没有提醒", () => {
    const { ledger } = runningLedger();
    assert.deepEqual(watchRuns(ledger, [run()], at(89)).notices, []);
    assert.equal(firstAlertMin, 90);
    assert.equal(repeatAlertMin, 60);
  });

  test("W-2 91 分钟一条提醒；经 notifyOnce 同一分钟再调用不重复发", () => {
    const { ledger } = runningLedger();
    const svc = services({ now: at(91) });
    svc.lastRuns = [run()];
    assert.equal(watchRound(ledger, svc, { env: {}, notifyOnce }), 1);
    assert.equal(svc.notices.length, 1);
    assert.equal(svc.notices[0].event, "watch");
    assert.match(svc.notices[0].text, /shop 自提交起 1 小时 31 分/);
    assert.equal(watchRound(ledger, svc, { env: {}, notifyOnce }), 1); // 提醒算出来了，但 notifyOnce 不再发
    assert.equal(svc.notices.length, 1);
  });

  test("W-3 151 分钟：第二条提醒，key 末尾 -1；其间不重复同一个编号", () => {
    const { ledger, shop } = runningLedger();
    const first = watchRuns(ledger, [run()], at(91)).notices;
    const second = watchRuns(ledger, [run()], at(151)).notices;
    assert.equal(first[0].key, "watch-" + shop.key + "-0");
    assert.equal(second[0].key, "watch-" + shop.key + "-1");
    assert.equal(watchRuns(ledger, [run()], at(149)).notices[0].key, "watch-" + shop.key + "-0");
    assert.equal(watchRuns(ledger, [run()], at(150)).notices[0].key, "watch-" + shop.key + "-1");
    assert.match(second[0].text, /自提交起 2 小时 31 分/);
  });

  test("W-4 运行对象没有 tokensUsed：正文含 未知（Cezar 没有报告）；有就写数字", () => {
    const { ledger } = runningLedger();
    assert.match(text(watchRuns(ledger, [run()], at(91)).notices), /用量 未知（Cezar 没有报告）/);
    assert.match(text(watchRuns(ledger, [run({ tokensUsed: 4200000 })], at(91)).notices), /用量 4200000，/);
    assert.match(text(watchRuns(ledger, [run({ tokensUsed: "4200000" })], at(91)).notices), /用量 未知/);
  });

  test("W-5 tokenAlert 1000000、用量 2100000：有 key 末尾 -2 的用量提醒", () => {
    const { ledger, shop } = runningLedger();
    const { notices } = watchRuns(ledger, [run({ tokensUsed: 2100000 })], at(10), { tokenAlert: 1000000 });
    assert.equal(notices.length, 1);
    assert.equal(notices[0].key, "tokens-" + shop.key + "-2");
    assert.match(notices[0].text, /用量 2100000/);
  });

  test("W-6 看门狗不调用 Cezar 的任何接口：假 Cezar 的每个方法一调用就记下", () => {
    const { ledger } = runningLedger();
    const called = [];
    const cezar = new Proxy({}, { get: (_, name) => () => { called.push(String(name)); throw new Error("must not be called"); } });
    const svc = { ...services({ now: at(200) }), cezar, lastRuns: [run({ tokensUsed: 5 })] };
    assert.equal(watchRound(ledger, svc, { env: { CEZ_MODULE_TOKEN_ALERT: "1" }, notifyOnce }) > 0, true);
    assert.deepEqual(called, []);
    const source = readFileSync(join(binDir, "batch-watch.mjs"), "utf8");
    assert.doesNotMatch(source, /cancel|abort|kill|submit\(/i);
  });

  test("W-7 第 100 分钟步骤从 implement 变 verify：第 160 分钟写已停留 60 分钟", () => {
    const { ledger } = runningLedger();
    const round = (minutes, step) => {
      const svc = services({ now: at(minutes) });
      svc.lastRuns = [run({ steps: [{ id: step, status: "running" }] })];
      watchRound(ledger, svc, { env: {}, notifyOnce });
      return svc;
    };
    round(95, "implement");
    assert.equal(entryOf(ledger, "shop").watch.stepSince, at(95));
    round(100, "verify");
    assert.deepEqual(entryOf(ledger, "shop").watch, { runId: "r1", step: "verify", stepSince: at(100) });
    const last = round(160, "verify");
    assert.match(last.notices.at(-1).text, /当前步骤 verify（已停留 60 分钟）/);
  });

  test("W-8 运行列表里没有这个 runId、steps 是字符串：不抛错；前者写 Cezar 列表里没有这次运行，后者取 currentStep", () => {
    const { ledger } = runningLedger();
    const missing = watchRuns(ledger, [{ id: "other" }], at(91)).notices;
    assert.match(text(missing), /当前步骤 未知（Cezar 列表里没有这次运行）/);
    assert.match(text(missing), /用量 未知（Cezar 没有报告）/);
    assert.match(text(watchRuns(ledger, null, at(91)).notices), /Cezar 列表里没有这次运行/);
    const string = watchRuns(ledger, [{ id: "r1", steps: "implement,verify", currentStep: "review" }], at(91)).notices;
    assert.match(text(string), /当前步骤 review（/);
    const bare = watchRuns(ledger, [{ id: "r1" }], at(91)).notices;
    assert.match(text(bare), /当前步骤 未知（已停留/);
  });

  test("W-9 tokenAlert 1000000、用量 400000：没有用量提醒", () => {
    const { ledger } = runningLedger();
    assert.deepEqual(watchRuns(ledger, [run({ tokensUsed: 400000 })], at(10), { tokenAlert: 1000000 }).notices, []);
    // 恰在阈值上算跨过，编号 1
    assert.equal(watchRuns(ledger, [run({ tokensUsed: 1000000 })], at(10), { tokenAlert: 1000000 }).notices[0].key.endsWith("-1"), true);
  });

  test("W-10 台账里 watch.stepSince 是 40 分钟前、步骤相同（模拟重启）：写已停留 40 分钟，不是 0", () => {
    const { ledger, shop } = runningLedger();
    shop.watch = { runId: "r1", step: "implement", stepSince: at(51) };
    const { notices, watch } = watchRuns(ledger, [run()], at(91));
    assert.match(text(notices), /当前步骤 implement（已停留 40 分钟）/);
    assert.equal(watch.shop.stepSince, at(51));
  });

  test("W-11 checkpoints 给了 wip: 提交就写前 12 位与时间；没给写还没有检查点", () => {
    const { ledger } = runningLedger();
    const sha = "abc" + "d".repeat(37);
    const given = watchRuns(ledger, [run()], at(91), { checkpoints: { shop: { sha, at: at(80) } } }).notices;
    assert.match(text(given), /最近检查点 abcddddddddd /);
    assert.doesNotMatch(text(given), /abcdddddddddd{2}/);
    assert.match(text(given), new RegExp(at(80).replace(/\./g, "\\.")));
    assert.match(text(watchRuns(ledger, [run()], at(91)).notices), /最近检查点 还没有检查点/);
    assert.match(text(watchRuns(ledger, [run()], at(91), { checkpoints: { shop: { sha: 5 } } }).notices), /还没有检查点/);
  });

  test("W-12 watchRuns 前后台账与运行列表都没有被改（冻结后调用也不抛）", () => {
    const { ledger } = runningLedger();
    const runs = [run({ tokensUsed: 3000000 })];
    const before = JSON.stringify([ledger, runs]);
    const deepFreeze = (value) => { if (value && typeof value === "object") { Object.values(value).forEach(deepFreeze); Object.freeze(value); } return value; };
    deepFreeze(ledger);
    deepFreeze(runs);
    const { notices } = watchRuns(ledger, runs, at(200), { tokenAlert: 1000000, checkpoints: Object.freeze({}) });
    assert.equal(notices.length, 2);
    assert.equal(JSON.stringify([ledger, runs]), before);
  });
});

describe("watchRuns：边界", () => {
  test("W-13 只看 running 且有 runId 的条目（含返修）；返修第 2 次尝试带次数，第 1 次省略", () => {
    const { ledger } = runningLedger();
    entryOf(ledger, "cart").status = "pending";
    ledger.repairs.push({
      kind: "repair", id: "shop", ref: "shop@aaaaaaaaaaaa", key: "Cezar batch p/b repair " + "a".repeat(40), attempt: 2,
      status: "running", runId: "r2", submittedAt: T0, expectedBranch: "fix/shop-1",
    }, {
      kind: "repair", id: "blog", ref: "blog@bbbbbbbbbbbb", key: "Cezar batch p/b repair " + "b".repeat(40), attempt: 1,
      status: "running", runId: null, submittedAt: T0,
    });
    const { notices, watch } = watchRuns(ledger, [run(), run({ id: "r2" })], at(100));
    assert.equal(notices.length, 2);
    assert.deepEqual(Object.keys(watch).sort(), ["shop", "shop@aaaaaaaaaaaa"]);
    assert.match(notices.find((n) => n.text.startsWith("shop@")).text, /^shop@aaaaaaaaaaaa（第 2 次尝试）自提交起/);
    assert.match(notices.find((n) => n.text.startsWith("shop ")).text, /^shop 自提交起/);
  });

  test("W-14 提交时间读不出的条目不计时（不抛错、不提醒），但步骤仍记录", () => {
    const { ledger, shop } = runningLedger();
    shop.submittedAt = "not a time";
    const { notices, watch } = watchRuns(ledger, [run()], at(500));
    assert.deepEqual(notices, []);
    assert.equal(watch.shop.step, "implement");
  });

  test("W-15 同一个步骤但换了运行（新尝试）：停留时间重新算，不沿用旧运行的 stepSince", () => {
    const { ledger, shop } = runningLedger();
    shop.watch = { runId: "old-run", step: "implement", stepSince: at(0) };
    const { watch } = watchRuns(ledger, [run()], at(91));
    assert.equal(watch.shop.stepSince, at(91));
    assert.equal(watch.shop.runId, "r1");
  });

  test("W-16 steps 数组取最后一个 running 的步骤；没有 running 的就退到 currentStep", () => {
    const { ledger } = runningLedger();
    const steps = [{ id: "implement", status: "done" }, { id: "verify", status: "running" }, { id: "sync", status: "pending" }];
    assert.equal(watchRuns(ledger, [run({ steps })], at(1)).watch.shop.step, "verify");
    assert.equal(watchRuns(ledger, [run({ steps: [{ id: "x", status: "done" }], currentStep: "ci" })], at(1)).watch.shop.step, "ci");
  });

  test("W-17 run.startedAt 是合法时间时多写其中实际运行；不合法就省略", () => {
    const { ledger } = runningLedger();
    assert.match(text(watchRuns(ledger, [run({ startedAt: at(31) })], at(91)).notices), /1 小时 31 分，其中实际运行 60 分钟，当前步骤/);
    assert.doesNotMatch(text(watchRuns(ledger, [run({ startedAt: "soon" })], at(91)).notices), /其中实际运行/);
  });

  test("W-18 tokenAlert 不是正整数时忽略（0、负数、小数、字符串）", () => {
    const { ledger } = runningLedger();
    for (const bad of [0, -5, 1.5, "1000", NaN]) {
      assert.deepEqual(watchRuns(ledger, [run({ tokensUsed: 9e9 })], at(5), { tokenAlert: bad }).notices, [], String(bad));
    }
  });
});

describe("watchRound 与开关", () => {
  test("W-19 CEZ_WATCH：没设时极简档关、其余开；0 关、1 开", () => {
    for (const [base, env, expected] of [
      ["main", {}, false], ["integration", {}, true], ["main", { CEZ_WATCH: "1" }, true],
      ["integration", { CEZ_WATCH: "0" }, false], ["main", { CEZ_WATCH: "yes" }, false], ["integration", { CEZ_WATCH: "" }, true],
    ]) {
      assert.equal(watchEnabled({ deliveryBase: base }, env), expected, base + JSON.stringify(env));
      const { ledger } = runningLedger({ deliveryBase: base });
      const svc = services({ now: at(95) });
      svc.lastRuns = [run()];
      assert.equal(watchRound(ledger, svc, { env, notifyOnce }), expected ? 1 : 0, base + JSON.stringify(env));
      assert.equal(svc.notices.length, expected ? 1 : 0);
    }
  });

  test("W-20 services.lastRuns 是 null（这一轮 listRuns 出错）或不是数组：什么都不做，不存台账", () => {
    for (const lastRuns of [null, undefined, "r1", { id: "r1" }]) {
      const { ledger } = runningLedger();
      const svc = services({ now: at(300) });
      svc.lastRuns = lastRuns;
      assert.equal(watchRound(ledger, svc, { env: {}, notifyOnce }), 0);
      assert.equal(svc.saves.length, 0);
      assert.equal(svc.notices.length, 0);
      assert.equal(entryOf(ledger, "shop").watch, undefined);
    }
  });

  test("W-21 watch 写回条目并存台账；没变就不重复存", () => {
    const { ledger } = runningLedger();
    const svc = services({ now: at(10) });
    svc.lastRuns = [run()];
    watchRound(ledger, svc, { env: {}, notifyOnce });
    assert.equal(svc.saves.length, 1);
    assert.deepEqual(entryOf(ledger, "shop").watch, { runId: "r1", step: "implement", stepSince: at(10) });
    watchRound(ledger, svc, { env: {}, notifyOnce });
    assert.equal(svc.saves.length, 1);
  });

  test("W-22 检查点来自 forge.lastCheckpoint（只对 running 且有分支的条目取）；读检查点出错只是少一行", () => {
    const { ledger } = runningLedger();
    const asked = [];
    const sha = "1".repeat(40);
    const forge = fakeForge({ lastCheckpoint: (branch) => { asked.push(branch); return { sha, at: at(70) }; } });
    const svc = services({ now: at(91), forge });
    svc.lastRuns = [run()];
    watchRound(ledger, svc, { env: {}, notifyOnce });
    assert.deepEqual(asked, ["module/shop"]);
    assert.match(svc.notices[0].text, /最近检查点 111111111111 /);

    const broken = runningLedger();
    const svc2 = services({ now: at(91), forge: fakeForge({ lastCheckpoint: () => { throw new Error("git failed"); } }) });
    svc2.lastRuns = [run()];
    assert.equal(watchRound(broken.ledger, svc2, { env: {}, notifyOnce }), 1);
    assert.match(svc2.notices[0].text, /还没有检查点/);
  });

  test("W-23 CEZ_MODULE_TOKEN_ALERT 只认正整数", () => {
    assert.equal(tokenAlertFrom({ CEZ_MODULE_TOKEN_ALERT: "3000000" }), 3000000);
    for (const bad of ["0", "-5", "1.5", "abc", "", " 5", "05", "9007199254740993", undefined]) {
      assert.equal(tokenAlertFrom({ CEZ_MODULE_TOKEN_ALERT: bad }), null, String(bad));
    }
    assert.equal(tokenAlertFrom(), null);
    const { ledger } = runningLedger();
    const svc = services({ now: at(10) });
    svc.lastRuns = [run({ tokensUsed: 3100000 })];
    assert.equal(watchRound(ledger, svc, { env: { CEZ_MODULE_TOKEN_ALERT: "3000000" }, notifyOnce }), 1);
    assert.equal(watchRound(ledger, { ...svc, lastRuns: [run({ tokensUsed: 3100000 })] }, { env: { CEZ_MODULE_TOKEN_ALERT: "abc" }, notifyOnce }), 0);
  });
});

describe("接线", () => {
  test("W-24 deliverModules：成功读到运行列表后挂到 services.lastRuns；listRuns 出错时是 null，不留上一轮的", async () => {
    const ledger = makeLedger();
    const runs = [];
    const ok = services({ cezar: fakeCezar({ runs }), now: at(1) });
    await deliverModules(ledger, ok);
    assert.equal(ok.lastRuns, runs);

    const failing = services({ cezar: { async listRuns() { throw new Error("down"); } }, now: at(2) });
    failing.lastRuns = [run()];
    await assert.rejects(deliverModules(ledger, failing), /down/);
    assert.equal(failing.lastRuns, null);
  });

  test("W-25 submit-modules 在 deliverModules 之后调用 watchRound，只在 lastRuns 不是 null 时；不碰 cezar", () => {
    const source = readFileSync(join(binDir, "submit-modules.mjs"), "utf8");
    assert.match(source, /import \{ watchRound \} from '\.\/batch-watch\.mjs'/);
    const deliver = source.indexOf("await deliverModules(ledger, services)");
    const watch = source.indexOf("watchRound(ledger, services");
    const finish = source.indexOf("await finishBatch(ledger, services)");
    assert.ok(deliver > 0 && watch > deliver && finish > watch);
    assert.match(source.slice(watch - 120, watch), /services\.lastRuns !== null/);
    assert.match(source.slice(watch, watch + 120), /env: process\.env, notifyOnce/);
  });
});

describe("forge.lastCheckpoint（真实 Git 仓库）", () => {
  const flags = ["-c", "user.name=test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false"];
  const git = (cwd, ...args) => execFileSync("git", [...flags, ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  let dir;
  let work;
  const shas = {};
  before(() => {
    dir = makeFixtureDir("m6a-watch");
    work = join(dir, "work");
    git(dir, "init", "-b", "main", work);
    const commit = (name, message) => {
      writeFileSync(join(work, name), name + "\n");
      git(work, "add", name);
      git(work, "commit", "-m", message);
      return git(work, "rev-parse", "HEAD");
    };
    commit("a.txt", "main commit");
    git(work, "checkout", "-b", "module/plain");
    commit("b.txt", "feat: no checkpoint here");
    git(work, "checkout", "-b", "module/shop", "main");
    commit("c.txt", "wip: first phase");
    shas.second = commit("d.txt", "wip: second phase");
    commit("e.txt", "feat: later non-checkpoint commit");
    git(work, "checkout", "main");
  });
  after(() => removeFixtureDir(dir));

  test("W-26 取分支上最近一个 wip: 提交（不是最新提交）；没有检查点或没有这个分支是 null；分支名不合法就抛错", () => {
    const forge = openForge(work);
    const found = forge.lastCheckpoint("module/shop");
    assert.equal(found.sha, shas.second);
    assert.ok(Number.isFinite(Date.parse(found.at)), found.at);
    assert.equal(forge.lastCheckpoint("module/plain"), null);
    assert.equal(forge.lastCheckpoint("module/missing"), null);
    assert.throws(() => forge.lastCheckpoint("main; rm -rf"), /Invalid task branch/);
    assert.throws(() => forge.lastCheckpoint("../etc"), /Invalid task branch/);
  });

  test("W-27 lastCheckpoint 只读：用 git log，不写任何引用", () => {
    const before = git(work, "for-each-ref");
    openForge(work).lastCheckpoint("module/shop");
    assert.equal(git(work, "for-each-ref"), before);
    const source = readFileSync(join(binDir, "batch-io.mjs"), "utf8");
    const start = source.indexOf("lastCheckpoint(branch)");
    const body = source.slice(start, source.indexOf("localBranchHead(branch)"));
    assert.match(body, /git\('log', '-1'/);
    assert.doesNotMatch(body, /push|update-ref|fetch|branch -[dD]|reset/);
  });
});
