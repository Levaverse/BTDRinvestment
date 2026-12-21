// 云端报告版本（2.18）：每次静止与收尾各一版，不可变快照，每轮对账，报告分支按交报告当天的日期，被占就等到第二天。RV-1 到 RV-6 及补充。
// 注入假 Cezar、假 forge、假时钟；快照与摘要写在夹具目录里。
import assert from "node:assert/strict";
import fs from "node:fs";
import { dirname, join } from "node:path";
import { after, describe, test } from "node:test";
import { finishBatch } from "../../../.ai/bin/batch-finish.mjs";
import { makeFixtureDir, removeFixtureDir } from "./helpers/fixture-root.mjs";
import { fakeCezar, fakeForge, services, T0, at, entryOf, makeLedger, sha } from "./helpers/m6a-ledger.mjs";

const dirs = [];
after(() => dirs.forEach(removeFixtureDir));
const DAY = 24 * 60;

// 静止台账：admin 搁置，cart 依赖它，shop 已合并。
function quietLedger(over = {}) {
  const ledger = makeLedger({ deps: { admin: [], cart: ["admin"], shop: [] }, ...over });
  Object.assign(entryOf(ledger, "shop"), { status: "merged", mergeSha: sha("c"), prNumber: 7 });
  Object.assign(entryOf(ledger, "admin"), { status: "parked", parkedAt: T0, reason: "需要决定" });
  entryOf(ledger, "cart").waitReason = "upstream:admin";
  return ledger;
}

function world(name, { ledger = quietLedger(), forge = fakeForge(), cezar = new CountingCezar() } = {}) {
  const dir = makeFixtureDir("m6a-version-" + name);
  dirs.push(dir);
  const svc = services({ forge, cezar, extra: { summaryPath: join(dir, "b-summary.md"), commonDir: join(dir, "git"), readLedgers: () => [], archiveInfraEvents: () => { svc.archived = (svc.archived ?? 0) + 1; } } });
  const round = (minutes) => { svc.now = at(minutes); return finishBatch(ledger, svc); };
  const facts = (version) => join(dir, "b-facts-v" + version + ".md");
  return { dir, ledger, svc, round, facts, cezar, forge };
}

class CountingCezar {
  constructor(options = {}) {
    this.runs = [];
    this.submitted = [];
    this.lists = 0;
    this.options = options;
  }

  async listRuns() { this.lists++; return this.runs; }

  async submit(workflow, task) {
    const run = { id: "rep-" + (this.submitted.length + 1), workflow, task, status: "running" };
    this.submitted.push({ workflow, task });
    if (this.options.loseResponse) {
      this.runs.push(run);
      this.options.loseResponse = false;
      throw new Error("timeout");
    }
    this.runs.push(run);
    return run;
  }
}

const reportPr = (ledger) => ({ number: 30, state: "OPEN", isDraft: true, isCrossRepository: false, baseRefName: ledger.deliveryBase, headRefName: ledger.report.expectedBranch });
const finishRun = (w, status = "done") => Object.assign(w.cezar.runs.at(-1), { status, prRef: { number: 30 } });
const withPr = (w) => { w.svc.forge = fakeForge({ readPr: () => reportPr(w.ledger) }); };

describe("报告版本", () => {
  test("RV-1 静止：版本 1 提交，快照 -facts-v1.md 存在；此后每轮都对账，第 3 轮假 Cezar 报 done → 版本 1 done", async () => {
    const w = world("rv1");
    await w.round(10);
    assert.equal(w.ledger.report.version, 1);
    assert.equal(w.ledger.report.trigger, "quiet");
    assert.equal(w.ledger.report.status, "running");
    assert.ok(fs.existsSync(w.facts(1)));
    assert.match(fs.readFileSync(w.facts(1), "utf8"), /run-report:facts:start v1/);
    const first = w.cezar.submitted[0].task;
    assert.match(first, /Task branch: report\/2026-12-01/);
    assert.match(first, /Facts file: .*cezar-report.*2026-12-01\.md/);
    assert.ok(fs.existsSync(join(w.dir, "git", "cezar-report", "2026-12-01.md")), "快照复制到 git common dir 下");
    const lists = w.cezar.lists;
    await w.round(15);
    assert.ok(w.cezar.lists > lists, "每轮都对账");
    assert.equal(w.ledger.report.status, "running");
    finishRun(w);
    withPr(w);
    await w.round(20);
    assert.equal(w.ledger.report.status, "done");
    assert.equal(w.ledger.report.prNumber, 30);
    assert.equal(w.ledger.closedAt, undefined);
    assert.equal(w.ledger.completedAt, undefined);
    await w.round(25);
    assert.equal(w.cezar.submitted.length, 1, "同一个静止指纹不重复交报告");
  });

  test("RV-2 提交意图已存盘、响应丢失（submit 抛错）：下一轮按 key 找到它，变 running，不重复提交", async () => {
    const w = world("rv2", { cezar: new CountingCezar({ loseResponse: true }) });
    await w.round(10);
    assert.equal(w.ledger.report.status, "submitting");
    assert.equal(w.cezar.submitted.length, 1);
    await w.round(11);
    assert.equal(w.ledger.report.status, "running");
    assert.equal(w.ledger.report.runId, "rep-1");
    assert.equal(w.cezar.submitted.length, 1);
  });

  test("RV-3 接 RV-1：redo 后全部终态 → 版本 2（final）生成新快照，版本 1 进 reportHistory，v1 快照内容不变", async () => {
    const w = world("rv3");
    await w.round(10);
    finishRun(w);
    withPr(w);
    await w.round(20);
    const v1 = fs.readFileSync(w.facts(1), "utf8");
    Object.assign(entryOf(w.ledger, "admin"), { status: "merged", mergeSha: sha("d"), prNumber: 8 });
    Object.assign(entryOf(w.ledger, "cart"), { status: "merged", mergeSha: sha("e"), prNumber: 9 });
    delete w.ledger.quiescentAt;
    await w.round(30);
    assert.equal(w.ledger.report.version, 2);
    assert.equal(w.ledger.report.trigger, "final");
    assert.deepEqual(w.ledger.reportHistory.map((item) => item.version), [1]);
    assert.ok(fs.existsSync(w.facts(2)));
    assert.equal(fs.readFileSync(w.facts(1), "utf8"), v1, "旧快照不可变");
    assert.notEqual(fs.readFileSync(w.facts(2), "utf8"), v1);
    assert.ok(w.ledger.closedAt);
  });

  test("RV-4 版本 2 提交时 report/<今天> 已存在：waiting-branch，通知一次；时钟推到第二天用新日期提交", async () => {
    const forge = fakeForge({ remoteBranchHead: (branch) => (branch === "report/2026-12-01" ? sha("5") : null) });
    const w = world("rv4", { forge });
    await w.round(10);
    assert.equal(w.ledger.report.status, "waiting-branch");
    assert.equal(w.cezar.submitted.length, 0);
    await w.round(20);
    await w.round(30);
    const branchNotices = w.svc.notices.filter((item) => /report\/2026-12-01/.test(item.text));
    assert.equal(branchNotices.length, 1);
    assert.equal(branchNotices[0].event, "blocked");
    await w.round(DAY + 10);
    assert.equal(w.ledger.report.status, "running");
    assert.match(w.cezar.submitted[0].task, /Task branch: report\/2026-12-02/);
    assert.equal(w.ledger.report.expectedBranch, "report/2026-12-02");
  });

  test("RV-5 假 Cezar 报 failed：版本 failed；收尾版本 failed 时写 completedAt、事件文件归档", async () => {
    const w = world("rv5", { ledger: makeLedger({ deps: { shop: [] } }) });
    Object.assign(entryOf(w.ledger, "shop"), { status: "merged", mergeSha: sha("c"), prNumber: 7 });
    await w.round(10);
    assert.equal(w.ledger.report.trigger, "final");
    assert.equal(w.ledger.report.status, "running");
    finishRun(w, "failed");
    assert.equal(await w.round(20), true);
    assert.equal(w.ledger.report.status, "failed");
    assert.equal(w.ledger.completedAt, at(20));
    assert.equal(w.svc.archived, 1);
  });

  test("RV-6 同一天另一批的报告 PR 还开着：本批 waiting-branch", async () => {
    const forge = fakeForge({ listOpenPrs: () => [{ number: 99, state: "OPEN", isDraft: true }] });
    const w = world("rv6", { forge });
    await w.round(10);
    assert.equal(w.ledger.report.status, "waiting-branch");
    assert.equal(w.cezar.submitted.length, 0);
  });

  test("RV-7 快照：极简台账里 isOnDelivery 收到 main，shop 在交付分支上，blog 合并提交不在交付分支上进缺证据；integration 台账收到 integration", async () => {
    for (const deliveryBase of ["main", "integration"]) {
      const ledger = makeLedger({ deps: { shop: [], blog: [] }, deliveryBase });
      const evidence = { source: "merge", prNumber: 7, headSha: sha("e"), targetSha: sha("d"), mergeSha: sha("c"), checks: ["verify", "guard"], at: T0 };
      Object.assign(entryOf(ledger, "shop"), { status: "merged", mergeSha: sha("c"), prNumber: 7, ...(deliveryBase === "main" ? { mergeEvidence: evidence } : {}) });
      Object.assign(entryOf(ledger, "blog"), { status: "merged", mergeSha: sha("b"), prNumber: 8, ...(deliveryBase === "main" ? { mergeEvidence: { ...evidence, mergeSha: sha("b") } } : {}) });
      const seen = [];
      const forge = fakeForge({
        readPr: (number) => ({ state: "MERGED", mergeCommit: { oid: number === 7 ? sha("c") : sha("b") }, number }),
        isOnDelivery: (commit, base) => { seen.push(base); return commit === sha("c"); },
      });
      const w = world("rv7-" + deliveryBase, { ledger, forge });
      await w.round(10);
      assert.deepEqual([...new Set(seen)], [deliveryBase]);
      const text = fs.readFileSync(w.facts(1), "utf8");
      assert.match(text, /\| shop \| 已合并 \| PR #7 · 合并 `c{12}` · 在交付分支上/);
      assert.match(text, /- blog：合并提交不在交付分支上/);
    }
  });

  test("版本编号随 reportHistory 增长；同一静止指纹不新建，指纹变了才新建（reopen 之后从历史续号）", async () => {
    const w = world("fingerprint");
    await w.round(10);
    finishRun(w);
    withPr(w);
    await w.round(20);
    assert.equal(w.ledger.report.status, "done");
    Object.assign(entryOf(w.ledger, "shop"), { status: "parked", parkedAt: at(30) });
    await w.round(40);
    assert.equal(w.ledger.report.version, 2, "指纹变了：新一版");
    assert.equal(w.ledger.report.trigger, "quiet");
    assert.deepEqual(w.ledger.reportHistory.map((item) => item.version), [1]);
  });

  test("在途版本还没结束时又触发：不新建，等它结束；GitHub 读不了时快照写「全部条目（GitHub 读不了）」", async () => {
    const forge = fakeForge({ readPr: () => { throw new Error("5xx"); } });
    const w = world("unreadable", { forge });
    await w.round(10);
    assert.match(fs.readFileSync(w.facts(1), "utf8"), /- 全部条目：GitHub 读不了/);
    assert.equal(w.ledger.report.version, 1);
    Object.assign(entryOf(w.ledger, "shop"), { status: "parked", parkedAt: at(30) });
    await w.round(40);
    assert.equal(w.ledger.report.version, 1, "版本 1 还在跑，不开新版本");
    assert.equal(w.ledger.reportHistory?.length ?? 0, 0);
  });

  test("快照写不进目录之外：路径只在摘要同目录", () => {
    const w = world("path");
    assert.equal(dirname(w.facts(1)), dirname(w.svc.summaryPath));
  });
});
