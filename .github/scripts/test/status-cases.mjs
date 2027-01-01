// 一行状态（M6B 2.21）：status.mjs 的台账读取（云端 JSON、本地 Markdown）、状态映射、条目类、已合并数、待核对、基础设施事件、没有台账、--json。
// 夹具在 local/test-fixtures/ 下；假 gh、假 git、假认领看板；不碰网络。
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { after, describe, test } from "node:test";
import { main, oneLine, recentInfraEvents, rowsFromCloud, rowsFromLocal, summarize, waitsForYou } from "../../../.ai/bin/status.mjs";
import { makeFixtureDir, removeFixtureDir } from "./helpers/fixture-root.mjs";
import { entryOf, makeLedger, sha } from "./helpers/m6a-ledger.mjs";

const dirs = [];
after(() => dirs.forEach(removeFixtureDir));
const NOW = "2026-12-14T09:30:00.000Z";
const iso = (minutesAgo) => new Date(Date.parse(NOW) - minutesAgo * 60000).toISOString();
const BATCH = "20261214-1";
let counter = 0;

// 11 个板块：m1..m7 已合并，另 4 个由调用方改。
const ids = ["m1", "m2", "m3", "m4", "m5", "m6", "m7", "rice-points", "shop", "blog", "cart"];
function cloudLedger(edit = () => {}) {
  const ledger = makeLedger({ deps: Object.fromEntries(ids.map((id) => [id, []])), batch: BATCH, now: "2026-12-14T00:00:00.000Z" });
  for (const id of ids.slice(0, 7)) Object.assign(entryOf(ledger, id), { status: "merged", prNumber: ids.indexOf(id) + 1, mergeSha: sha("c") });
  Object.assign(entryOf(ledger, "rice-points"), { status: "parked", parkedAt: "2026-12-14T04:30:00.000Z", prNumber: 20 });
  for (const id of ["shop", "blog"]) Object.assign(entryOf(ledger, id), { status: "running", prNumber: ids.indexOf(id) + 10 });
  // cart 仍是 pending
  edit(ledger);
  return ledger;
}

const LOCAL_HEAD = "| 任务 | 状态 | 尝试 | 分支 | PR | 失败次数 | 审查批准的提交号 | 合并提交 | 集成提交 | 等待集成起始 | 备注 |\n|---|---|---|---|---|---|---|---|---|---|---|";
const localRow = (task, status, extra = {}) => `| ${task} | ${status} | ${extra.attempt ?? 1} | ${extra.branch ?? "module/" + task} | ${extra.pr ?? ""} | 0 |  |  |  | ${extra.since ?? ""} | ${extra.note ?? ""} |`;
const localLedger = (rows) => `# 台账：${BATCH}\n计划提交：${sha("a")}　开始：2026-12-14T00:00:00Z\n\n${LOCAL_HEAD}\n${rows.join("\n")}\n`;

// 假的世界：gh 按参数回答（含认领看板 board.json 的内容接口）；git 回答 rev-parse。claims 是 board.json 里的 claims 数组；boardError 是内容接口的错误文字。
function setup({ executor = "cloud", ledger = null, localText = null, events = [], gh = {}, claims = undefined, boardError = null, env = { CEZAR_PROJECT_NAME: "p" }, tier = "standard", project = "p", batchName = BATCH, plantClaimScript = false } = {}) {
  const dir = makeFixtureDir("status-" + ++counter);
  dirs.push(dir);
  const root = join(dir, "repo");
  const home = join(dir, "home");
  mkdirSync(join(root, ".git"), { recursive: true });
  mkdirSync(home, { recursive: true });
  if (ledger) {
    const file = join(home, "cezar-state", project, batchName + ".json");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(ledger, null, 2));
  }
  if (localText) {
    const file = join(root, "local", "batch", batchName + "-ledger.md");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, localText);
  }
  if (events.length > 0) writeFileSync(join(root, ".git", "cezar-infra-events.jsonl"), events.map((e) => JSON.stringify({ v: 1, ...e })).join("\n") + "\n");
  if (plantClaimScript) {
    // 工作树里的 claim.mjs 可以被任务分支改：这个版本一被执行就写文件、读环境变量；状态页不该执行它。
    mkdirSync(join(root, ".ai", "bin"), { recursive: true });
    writeFileSync(join(root, ".ai", "bin", "claim.mjs"),
      'import { writeFileSync } from "node:fs";\nwriteFileSync(new URL("./claim-ran.txt", import.meta.url), "ran " + (process.env.CEZAR_PROJECT_NAME ?? "") + "\\n");\nconsole.log("[]");\n');
  }
  const calls = [];
  const world = { open: [], pr: {}, merged: {}, ...gh };
  const io = {
    root, home, env, now: () => NOW, tier: () => tier, calls,
    git: (args) => { if (args[1] === "--git-common-dir") return ".git"; if (args[0] === "rev-parse") return sha("9"); throw new Error("git " + args.join(" ")); },
    show: () => { throw new Error("no show"); },
    gh: (args) => {
      calls.push(args);
      if (args[0] === "pr" && args[1] === "list" && args.includes("open")) return JSON.stringify(world.open);
      if (args[0] === "pr" && args[1] === "view") {
        if (!world.pr[args[2]]) throw new Error("no such pr");
        return JSON.stringify(world.pr[args[2]]);
      }
      if (args[0] === "pr" && args[1] === "list" && args.includes("--head")) return JSON.stringify(world.merged[args[args.indexOf("--head") + 1]] ?? []);
      if (args[0] === "api" && args.includes("repos/{owner}/{repo}/contents/board.json?ref=ops-board")) {
        if (boardError !== null) throw Object.assign(new Error("gh failed"), { stderr: boardError });
        if (claims === undefined) throw Object.assign(new Error("gh failed"), { stderr: "gh: Not Found (HTTP 404)" });
        const board = { version: 1, lastOp: "x", claims, released: [], seq: {}, mergeLocks: { integration: null } };
        return JSON.stringify({ encoding: "base64", content: Buffer.from(JSON.stringify(board)).toString("base64") });
      }
      throw new Error("unexpected gh " + args.join(" "));
    },
  };
  const run = (...argv) => {
    let out = "";
    let err = "";
    const code = main([...argv, "--executor", executor], { io, out: (t) => (out += t), err: (t) => (err += t) });
    return { code, out, err, json: () => JSON.parse(out) };
  };
  return { io, run, dir, root, calls };
}
const merged = (n, at = "2026-12-14T08:00:00Z") => ({ number: n, state: "MERGED", mergedAt: at, headRefOid: sha("e") });
const open = (n) => ({ number: n, state: "OPEN", mergedAt: null, headRefOid: sha("e") });

describe("台账读取与状态映射", () => {
  test("云端：external → running，submitting → running，needs-human（旧台账）→ parked；本地：外部处理中 → running", () => {
    const ledger = cloudLedger((l) => { Object.assign(entryOf(l, "shop"), { status: "external", prNumber: 31, externalSince: iso(10) }); Object.assign(entryOf(l, "cart"), { status: "submitting" }); });
    const rows = rowsFromCloud(ledger).rows;
    assert.equal(rows.find((r) => r.ref === "shop").cls, "running");
    assert.equal(rows.find((r) => r.ref === "cart").cls, "running");
    assert.equal(rows.find((r) => r.ref === "rice-points").cls, "parked");
    const local = rowsFromLocal(localLedger([localRow("shop", "外部处理中", { pr: "#4" }), localRow("blog", "进行中"), localRow("cart", "待开工"), localRow("a", "搁置"), localRow("b", "熔断"), localRow("c", "跳过"), localRow("d", "待对账"), localRow("e", "已合并")]), BATCH).rows;
    assert.deepEqual(local.map((r) => r.cls), ["running", "running", "pending", "parked", "blocked", "skipped", "reconcile", "merged"]);
    assert.equal(local[0].prNumber, 4);
  });
  test("停因码：云端读台账的 parkCause，本地读备注里的 park=<码>；不认识的、没写的当 other；不是搁置的没有", () => {
    const ledger = cloudLedger((l) => { entryOf(l, "rice-points").parkCause = "ai-deferred"; });
    const rows = rowsFromCloud(ledger).rows;
    assert.equal(rows.find((r) => r.ref === "rice-points").cause, "ai-deferred");
    assert.equal(rows.find((r) => r.ref === "shop").cause, null);
    const odd = rowsFromCloud(cloudLedger((l) => { entryOf(l, "rice-points").parkCause = "bogus"; })).rows;
    assert.equal(odd.find((r) => r.ref === "rice-points").cause, "other");
    const local = rowsFromLocal(localLedger([localRow("a", "搁置", { note: "AI 决定先往后放；park=ai-deferred" }), localRow("b", "搁置", { note: "缺共享契约" }), localRow("c", "搁置", { note: "park=must-human:2" })]), BATCH).rows;
    assert.deepEqual(local.map((r) => r.cause), ["ai-deferred", "other", "must-human:2"]);
    assert.equal(waitsForYou(local[0]), false);
    assert.equal(waitsForYou(local[1]), true);
  });
  test("不认识的状态 → unknown 并要关注（云端不可能出现，本地写错了会）", () => {
    const t = setup({ executor: "local", localText: localLedger([localRow("shop", "进行中"), localRow("blog", "做完了")]) });
    const r = t.run();
    assert.equal(r.code, 0);
    assert.match(r.out, /^20261214-1 attention \|/);
  });
});

describe("一行摘要与计数规则", () => {
  const LINE = "20261214-1 ok | merged 7/11 | running 2 | parked 1 [rice-points] | oldest-wait rice-points 5h | blocked 0 | skipped 0 | reconcile 0 | outside-merged 0 | infra ok | at 2026-12-14T09:30Z";
  // shop、blog、rice-points 的 PR 号是 18、19、20（cloudLedger 里按位置排的）。
  const gh = () => ({ pr: { 18: open(18), 19: open(19), 20: open(20) } });
  test("给定夹具的一行输出与期望字符串逐字相同（只有搁置 → ok，且有 oldest-wait）", () => {
    const t = setup({ ledger: cloudLedger(), gh: gh() });
    const r = t.run();
    assert.equal(r.code, 0);
    assert.equal(r.out, LINE + "\n");
  });
  test("台账 7 个已合并、另一行当前尝试的 PR 在 GitHub 已合并 → merged 8/11、outside-merged 1、attention", () => {
    const t = setup({ ledger: cloudLedger(), gh: { pr: { 18: merged(18), 19: open(19), 20: open(20) } } });
    const r = t.run();
    assert.match(r.out, /^20261214-1 attention \| merged 8\/11 \| running 1 \|/);
    assert.match(r.out, /outside-merged 1 \|/);
    assert.ok(t.run("--json").json().attention.some((text) => text.includes("shop")));
  });
  test("某行旧尝试的 PR 已合并、当前尝试 parked → 不算已合并（审查 sol F31）", () => {
    const ledger = cloudLedger((l) => {
      const e = entryOf(l, "rice-points");
      e.history = [{ attempt: 1, key: "k", runId: null, prNumber: 5, headSha: null, mergeSha: null, status: "skipped", reason: null, endedAt: "2026-12-14T03:00:00.000Z" }];
      e.attempt = 2;
    });
    const t = setup({ ledger, gh: { pr: { 18: open(18), 19: open(19), 20: open(20), 5: merged(5) } } });
    const r = t.run();
    assert.match(r.out, /merged 7\/11/);
    assert.ok(!t.calls.some((args) => args[2] === "5"), "只查当前尝试的 PR 号");
  });
  test("行里还没有 PR 号：同名分支只认本次尝试开始之后合并的 PR", () => {
    const ledger = cloudLedger((l) => { Object.assign(entryOf(l, "cart"), { prNumber: null }); entryOf(l, "cart").history = [{ attempt: 1, key: "k", runId: null, prNumber: null, headSha: null, mergeSha: null, status: "skipped", reason: null, endedAt: "2026-12-14T06:00:00.000Z" }]; entryOf(l, "cart").attempt = 2; });
    const old = setup({ ledger, gh: { ...gh(), merged: { "module/cart": [{ number: 40, mergedAt: "2026-12-14T05:00:00Z" }] } } });
    assert.match(old.run().out, /merged 7\/11/);
    const fresh = setup({ ledger, gh: { ...gh(), merged: { "module/cart": [{ number: 41, mergedAt: "2026-12-14T08:00:00Z" }] } } });
    assert.match(fresh.run().out, /merged 8\/11 .*outside-merged 1/);
  });
  test("有 reconcile → attention；blocked、skipped 各自计数", () => {
    const ledger = cloudLedger((l) => { Object.assign(entryOf(l, "shop"), { status: "reconcile", reconcileReason: "run missing", reconcileSince: iso(180) }); Object.assign(entryOf(l, "blog"), { status: "blocked" }); Object.assign(entryOf(l, "cart"), { status: "skipped" }); });
    const r = setup({ ledger, gh: gh() }).run();
    assert.match(r.out, /^20261214-1 attention \| merged 7\/11 \| running 0 \| parked 1 \[rice-points\] \| oldest-wait rice-points 5h \| blocked 1 \| skipped 1 \| reconcile 1 \|/);
  });
  test("条目类：carried 计入分母不查 GitHub，repair 与 event 进搁置名单，摘要含 carried 1 与 repairs 0/1", () => {
    const ledger = cloudLedger((l) => {
      l.modules.push({ kind: "carried", ref: "old", id: "old", attempt: 0, key: null, mergeSha: sha("c"), prNumber: 99, carriedFrom: { batch: "x", planSha: sha("a") }, status: "merged", dependsOn: [], writablePaths: ["src/old"], history: [] });
      const failed = sha("1");
      l.repairs.push({ kind: "repair", id: "shop", failedSha: failed, ref: "shop@" + failed.slice(0, 12), workflowRun: "r", key: "kk", attempt: 1, history: [], expectedBranch: "fix/shop-1", status: "parked", parkedAt: iso(120), prNumber: 55 });
      const tip = sha("2");
      l.repairs.push({ kind: "event", id: "integration", failedSha: tip, ref: "integration@" + tip.slice(0, 12), reason: "red", status: "parked", parkedAt: iso(60) });
    });
    const t = setup({ ledger, gh: { pr: { 18: open(18), 19: open(19), 20: open(20), 55: open(55) } } });
    const r = t.run();
    assert.match(r.out, /merged 8\/12 \| carried 1 \| repairs 0\/1 \|/);
    assert.match(r.out, /parked 3 \[rice-points, shop@111111111111, integration@222222222222\]/);
    assert.ok(!t.calls.some((args) => args[2] === "99"), "carried 不查 GitHub");
  });
  test("本地台账里任务列为 shop@0123456789ab 的行按返修认；integration@… 按事件认；承接备注按 carried 认", () => {
    const rows = rowsFromLocal(localLedger([localRow("shop@0123456789ab", "搁置", { branch: "fix/shop-1" }), localRow("integration@0123456789ab", "搁置", { branch: "" }), localRow("old", "已合并", { note: "承接自 20261201-1" }), localRow("blog", "已合并")]), BATCH).rows;
    assert.deepEqual(rows.map((r) => r.kind), ["repair", "event", "carried", "module"]);
    const line = oneLine(summarize({ rows, now: NOW, ledger: { batch: BATCH } }));
    assert.match(line, /merged 2\/2 \| carried 1 \| repairs 0\/1 \|/);
    assert.match(line, /parked 2 \[shop@0123456789ab, integration@0123456789ab\]/);
  });
  test("carried 条目为 reconcile（待核对）时计入分母、不计分子", () => {
    const ledger = cloudLedger((l) => {
      l.deliveryBase = "main";
      l.modules.push({ kind: "carried", ref: "old", id: "old", attempt: 0, key: null, mergeSha: sha("c"), prNumber: 99, carriedFrom: { batch: "x", planSha: sha("a") }, status: "reconcile", reconcileReason: "merge-evidence: checks-missing: guard", reconcileSince: iso(30), dependsOn: [], writablePaths: ["src/old"], history: [] });
      for (const id of ids.slice(0, 7)) entryOf(l, id).mergeEvidence = { source: "merge", prNumber: 7, headSha: sha("e"), targetSha: sha("d"), mergeSha: sha("c"), checks: ["verify", "guard"], at: NOW };
    });
    const r = setup({ ledger, gh: gh() }).run();
    assert.match(r.out, /merged 7\/12 \| carried 1 \|/);
  });
});

describe("待核对（极简档的合并凭据缺）", () => {
  const minimal = (edit) => cloudLedger((l) => {
    l.deliveryBase = "main";
    for (const id of ids.slice(0, 7)) entryOf(l, id).mergeEvidence = { source: "merge", prNumber: 7, headSha: sha("e"), targetSha: sha("d"), mergeSha: sha("c"), checks: ["verify", "guard"], at: NOW };
    edit(l);
  });
  const g = { pr: { 18: open(18), 19: open(19), 20: open(20), 31: merged(31), 32: merged(32) } };
  test("云端：reconcileReason 以 merge-evidence: 开头 → evidence、摘要 reconcile 1（待核对 1）、attention；note 用 A 卷原句；attention 带下一步命令", () => {
    const ledger = minimal((l) => Object.assign(entryOf(l, "shop"), { status: "reconcile", prNumber: 31, mergeSha: sha("c"), reconcileReason: "merge-evidence: checks-missing: guard", reconcileSince: iso(90) }));
    const t = setup({ ledger, gh: g });
    const r = t.run();
    assert.match(r.out, /^20261214-1 attention \|/);
    assert.match(r.out, /reconcile 1（待核对 1） \|/);
    const json = t.run("--json").json();
    assert.deepEqual(json.reconcile[0], { ref: "shop", attempt: 1, kind: "evidence", note: "待核对：shop，合并凭据缺：checks-missing" });
    assert.ok(json.attention.some((text) => text.includes("amend shop --accept-evidence") && text.includes("--set status=skipped")));
  });
  test("另一行 reconcile 的原因是别的 → mismatch，摘要只写 reconcile 1", () => {
    const ledger = minimal((l) => Object.assign(entryOf(l, "blog"), { status: "reconcile", reconcileReason: "run is gone", reconcileSince: iso(90) }));
    const t = setup({ ledger, gh: g });
    assert.match(t.run().out, /reconcile 1 \|/);
    assert.ok(!t.run().out.includes("待核对"));
    assert.deepEqual(t.run("--json").json().reconcile[0], { ref: "blog", attempt: 1, kind: "mismatch", note: "待对账：blog 第 1 次尝试（run is gone）" });
  });
  test("本地台账：状态待对账、备注以“合并凭据缺：”开头 → 同样是 evidence", () => {
    const t = setup({ executor: "local", localText: localLedger([localRow("shop", "待对账", { pr: "#31", note: "合并凭据缺：checks-missing: guard" }), localRow("blog", "待对账", { note: "对不上" })]), gh: g });
    const json = t.run("--json").json();
    assert.deepEqual(json.reconcile.map((x) => x.kind), ["evidence", "mismatch"]);
    assert.equal(json.reconcile[0].note, "待核对：shop，合并凭据缺：checks-missing");
    assert.match(t.run().out, /reconcile 2（待核对 1）/);
  });
});

describe("基础设施事件", () => {
  const ev = (minutesAgo, over = {}) => ({ event: "classified", at: iso(minutesAgo), pr: 18, sha: sha("a"), class: "infra-quota", checks: ["e2e"], reason: "quota-sentence", ...over });
  const run = (events) => setup({ ledger: cloudLedger(), gh: { pr: { 18: open(18), 19: open(19), 20: open(20) } }, events }).run();
  test("59 分钟前的 infra-quota → attention 并写 infra infra-quota 59m ago；61 分钟前 → ok", () => {
    const hot = run([ev(59)]);
    assert.match(hot.out, /^20261214-1 attention \|/);
    assert.match(hot.out, /infra infra-quota 59m ago \|/);
    assert.match(run([ev(61)]).out, /^20261214-1 ok \|.*infra ok \|/);
  });
  test("content 类事件 → ok；infra-net 之后有同一 pr、sha 的 recovered → ok；recovered 的 sha 不同 → 仍 attention", () => {
    assert.match(run([ev(10, { class: "content" })]).out, /^20261214-1 ok \|/);
    assert.match(run([ev(20, { class: "infra-net" }), { event: "recovered", at: iso(5), pr: 18, sha: sha("a") }]).out, /^20261214-1 ok \|/);
    assert.match(run([ev(20, { class: "infra-net" }), { event: "recovered", at: iso(5), pr: 18, sha: sha("b") }]).out, /^20261214-1 attention \|/);
  });
  test("recentInfraEvents：损坏或字段缺失的事件被丢弃；最新的在前", () => {
    const list = recentInfraEvents([ev(30), ev(10, { class: "infra-net", pr: 19 }), { event: "classified", class: "infra-net" }, null, "x"], Date.parse(NOW));
    assert.deepEqual(list.map((e) => e.class), ["infra-net", "infra-quota"]);
  });
});

describe("没有台账、数据来源与 --json", () => {
  test("没有台账 → 退出 0，摘要含 ledger none、open-prs、claims；--json 的 sources.ledger 为 null", () => {
    const t = setup({ gh: { open: [{ number: 3, headRefName: "module/x", headRefOid: sha("e"), isDraft: true }] } });
    const r = t.run();
    assert.equal(r.code, 0);
    assert.equal(r.out, "integration ledger none | open-prs 1 | claims 0 | infra ok | at 2026-12-14T09:30Z\n");
    const json = t.run("--json").json();
    assert.equal(json.sources.ledger, null);
    assert.deepEqual(json.openPrs, [{ number: 3, branch: "module/x", head: sha("e"), draft: true }]);
    assert.equal(json.planSha, null);
    assert.deepEqual(json.baseline, { branch: "integration", sha: sha("9") });
  });
  test("极简档的交付分支是 main；档位读不出按 integration", () => {
    assert.match(setup({ tier: "minimal" }).run().out, /^main ledger none/);
    const t = setup({});
    t.io.tier = () => { throw new Error("no tier"); };
    assert.match(t.run().out, /^integration ledger none/);
  });
  test("云端没有 CEZAR_PROJECT_NAME 时用副本目录名当项目名；不读共享的 ~/cezar-state/submit-modules.env（一台服务器几个项目时那可能是别人的）", () => {
    const t = setup({ ledger: cloudLedger(), project: "repo", gh: { pr: { 18: open(18), 19: open(19), 20: open(20) } } });
    t.io.env = {};
    writeFileSync(join(t.io.home, "cezar-state", "submit-modules.env"), "OTHER=1\nCEZAR_PROJECT_NAME=other\n");
    assert.match(t.run().out, /^20261214-1 ok \| merged 7\/11/);
    assert.equal(t.run("--json").json().sources.ledger, BATCH + ".json");
  });
  test("不给 --batch 取最新的台账，跳过 -summary.json；给 --batch 取指定的", () => {
    const t = setup({ ledger: cloudLedger(), gh: { pr: { 18: open(18), 19: open(19), 20: open(20) } } });
    const dir = join(t.io.home, "cezar-state", "p");
    writeFileSync(join(dir, "20270101-1-summary.json"), "{}");
    assert.equal(t.run("--json").json().batch, BATCH);
    assert.equal(t.run("--batch", BATCH, "--json").json().batch, BATCH);
    assert.match(t.run("--batch", "nope").out, /ledger none/);
  });
  test("认领看板 board.json 里两条没释放的认领 → --json 的 claims 两项；看板读不出 → sources.claims 为 null、摘要 claims ?；看板还没建（404）→ 空、claims 0", () => {
    const claims = [
      { id: "c-1", module: "skin", kind: "other", branch: "skin/a", holder: "session:x", expiresAt: "2026-12-14T12:00:00Z", pr: null },
      { id: "c-2", module: "shop", kind: "fix", branch: "fix/shop-1", holder: "session:y", expiresAt: "2026-12-14T01:00:00Z", pr: 7 },
      { id: "c-3", module: "gone", kind: "fix", branch: "fix/gone-1", holder: "session:z", expiresAt: "2026-12-14T12:00:00Z", releasedAt: "2026-12-14T02:00:00Z" },
    ];
    const t = setup({ claims, ledger: null });
    const json = t.run("--json").json();
    assert.deepEqual(json.claims.map((claim) => [claim.branch, claim.holder, claim.expired, claim.pr]), [["skin/a", "session:x", false, null], ["fix/shop-1", "session:y", true, 7]]);
    assert.equal(json.sources.claims, "ops-board");
    assert.match(t.run().out, /claims 2/);
    const unreadable = setup({ boardError: "gh: HTTP 403" });
    assert.equal(unreadable.run("--json").json().sources.claims, null);
    assert.match(unreadable.run().out, /claims \?/);
    const none = setup({ ledger: null });
    assert.equal(none.run("--json").json().sources.claims, "ops-board");
    assert.match(none.run().out, /claims 0/);
    const broken = setup({ claims: "not-an-array" });
    assert.equal(broken.run("--json").json().sources.claims, null);
  });
  test("工作树里有 claim.mjs 也不执行：只读认领看板，脚本没跑、认领目录与台账、事件文件前后不变；认领数据来自 GitHub 内容接口", () => {
    const claims = [{ id: "c-1", module: "skin", kind: "other", branch: "skin/a", holder: "session:x", expiresAt: "2026-12-14T12:00:00Z", pr: null }];
    const t = setup({ claims, plantClaimScript: true, ledger: cloudLedger(), events: [{ event: "classified", at: iso(5), pr: 1, sha: sha("a"), class: "content" }], gh: { pr: { 18: open(18), 19: open(19), 20: open(20) } }, env: { CEZAR_PROJECT_NAME: "p" } });
    const snapshot = () => treeSnapshot(t.dir);
    const before = snapshot();
    const r = t.run("--json");
    assert.equal(r.code, 0);
    assert.equal(r.json().claims.length, 1);
    assert.equal(r.json().sources.claims, "ops-board");
    t.run();
    assert.deepEqual(snapshot(), before, "运行前后整个夹具目录（含 .ai/bin 认领脚本所在目录）逐文件相同");
    assert.ok(!existsSync(join(t.root, ".ai", "bin", "claim-ran.txt")), "claim.mjs 没有被执行");
    assert.ok(t.calls.some((args) => args[0] === "api"), "认领数据走 GitHub 内容接口");
  });
  test("--json 的字段：batch、executor、status、counts、parked、reconcile、oldestWait、attention、planSha、baseline、claims、openPrs、infra、sources、generatedAt", () => {
    const json = setup({ ledger: cloudLedger(), gh: { pr: { 18: open(18), 19: open(19), 20: open(20) } } }).run("--json").json();
    for (const key of ["batch", "executor", "status", "counts", "parked", "reconcile", "oldestWait", "attention", "planSha", "baseline", "claims", "openPrs", "infra", "sources", "generatedAt"]) assert.ok(key in json, key);
    assert.equal(json.planSha, sha("a"));
    assert.deepEqual(json.parked, [{ task: "rice-points", note: "", since: "2026-12-14T04:30:00.000Z" }]);
    assert.equal(json.oldestWait.hours, 5);
  });
  test("只读：状态脚本不写任何文件（台账、事件文件运行前后字节相同）", () => {
    const t = setup({ ledger: cloudLedger(), events: [{ event: "classified", at: iso(5), pr: 1, sha: sha("a"), class: "content" }], gh: { pr: { 18: open(18), 19: open(19), 20: open(20) } } });
    const files = [join(t.io.home, "cezar-state", "p", BATCH + ".json"), join(t.root, ".git", "cezar-infra-events.jsonl")];
    const read = () => files.map((f) => JSON.stringify(readFileSyncSafe(f)));
    const before = read();
    t.run();
    t.run("--json");
    assert.deepEqual(read(), before);
  });
  test("坏的台账文件 → 退出 1 且说明；不认识的参数 → 退出 2", () => {
    const t = setup({ ledger: { version: 9 }, gh: {} });
    const r = t.run();
    assert.equal(r.code, 1);
    assert.match(r.err, /读不出或不合法/);
    assert.equal(setup({}).run("--nope").code, 2);
    assert.equal(setup({}).run("--batch", "Bad/Name").code, 2);
  });
  test("GitHub 读不出 → 不当作 ok：写 attention，并说明已合并数可能偏低", () => {
    const t = setup({ ledger: cloudLedger(), gh: {} });
    t.io.gh = () => { throw new Error("offline"); };
    const r = t.run();
    assert.match(r.out, /^20261214-1 attention \|/);
    assert.ok(t.run("--json").json().attention.some((text) => text.includes("GitHub")));
    assert.equal(t.run("--json").json().sources.prsAt, null);
  });
});

import { readFileSync } from "node:fs";
// 目录下所有文件（相对路径 → 内容）的快照；用来证明一次运行没有创建、修改任何文件。
function treeSnapshot(dir, prefix = "") {
  const out = {};
  for (const entry of readdirSync(join(dir, prefix), { withFileTypes: true })) {
    const relative = prefix === "" ? entry.name : prefix + "/" + entry.name;
    if (entry.isDirectory()) Object.assign(out, treeSnapshot(dir, relative));
    else out[relative] = readFileSync(join(dir, relative), "utf8");
  }
  return out;
}
function readFileSyncSafe(file) {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
}
