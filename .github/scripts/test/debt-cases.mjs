// 审查遗留台账（M6B 2.23）：debt.mjs 的 render、check、list，台账的读写与指纹、关闭的三道核对、两道门的阻断。
// 假仓库用真的 git（fast-import 造提交），GitHub 与回执读取经 io 换成假的；不碰网络。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, describe, test } from "node:test";
import {
  SECTION_TITLE, blockingRows, cell, closuresFrom, fingerprint, isStale, main, mergeLedger, missingRow, parseLedger, renderLedger, renderRow, rowsFromReceipt,
} from "../../../.ai/bin/debt.mjs";
import { createRepo } from "./helpers/fake-repo.mjs";

const repos = [];
after(() => repos.forEach((repo) => repo.dispose()));
let counter = 0;
const NOW = "2026-12-14T09:30:00Z";
const hex = (n) => String(n).padStart(40, "0").replace(/[^0-9a-f]/g, "a").slice(-40);

const finding = (id, over = {}) => ({ id, kind: "suggest", severity: "P2", risk: "normal", path: "src/a.ts", summary: "有个问题 " + id, repro: "", gate: "none", disposition: "deferred", ...over });
const approve = (findings = [], closesDebt = []) => ({ ok: true, reason: "ok", runId: 900, data: { verdict: "approve", findings, closesDebt } });
const changesRecord = (findings) => ({ ok: false, reason: "changes", runId: 901, data: { verdict: "changes", findings, closesDebt: [] } });
const missing = (reason = "missing") => ({ ok: false, reason, runId: null, data: null });

// tier：standard（交付分支 integration）、minimal（交付分支 main）。
function makeWorld({ tier = "standard", extraBase = {} } = {}) {
  const repo = createRepo("debt-" + ++counter);
  repos.push(repo);
  const delivery = tier === "minimal" ? "main" : "integration";
  const base = repo.commit({
    "docs/tier.md": `tier: ${tier}\n`, "docs/decisions/payments.md": "# payments\n", "docs/decisions/shop.md": "# shop\n",
    "e2e/acceptance/delivered/shop.json": '{"delivered": false}\n', "README.md": "x\n", ...extraBase,
  }, "base", "main");
  repo.setRemote("main", base);
  if (delivery === "integration") {
    repo.branch("integration", base);
    repo.setRemote("integration", base);
  }
  const world = { repo, delivery, tier, prs: {}, records: {}, changes: {}, calls: [], lines: [], errs: [] };
  world.io = {
    now: () => NOW,
    git: (args) => {
      if (args[0] === "fetch") return "";
      return repo.git(...args);
    },
    gh: () => { world.calls.push("gh"); throw new Error("gh must not be called directly"); },
    pullsOf: (commit) => { world.calls.push("pullsOf"); return world.prs[commit] ?? []; },
    pull: (number) => { world.calls.push("pull"); return Object.values(world.prs).flat().find((pr) => pr.number === number) ?? null; },
    changesOf: (number) => { world.calls.push("changesOf"); return world.changes[number] ?? []; },
    readRecord: (number, sha) => { world.calls.push("readRecord"); world.last = [number, sha]; return world.records[number] ?? missing(); },
    print: (line) => world.lines.push(line),
    err: (text) => world.errs.push(text),
  };
  // 在交付分支上合入一个 PR：files 是这次提交改的文件；record 是读回执的结果。返回合并提交号。
  world.merge = ({ number, head = "module/payments", files = {}, record = approve(), changes, base: baseRef = delivery, parents = null }) => {
    const touched = { "src/x.ts": "// " + number + "\n", ...files };
    const sha = parents ? repo.mergeCommit(delivery, parents, "PR #" + number, touched) : repo.commit(touched, "PR #" + number, delivery);
    repo.setRemote(delivery, sha);
    world.prs[sha] = [{ number, baseRef, headRef: head, headSha: hex(number) }];
    world.records[number] = record;
    world.changes[number] = changes ?? Object.keys(touched).map((path) => ({ path, status: "M" }));
    return sha;
  };
  world.run = (...argv) => {
    world.lines.length = 0;
    world.errs.length = 0;
    const code = main(argv, world.io);
    return { code, text: world.lines.join("\n"), err: world.errs.join("\n") };
  };
  // 渲染一次并把输出作为总报告 PR（report/ 分支，会被扫描跳过）合进交付分支。
  world.report = (text, number = 900) => {
    const sha = repo.commit({ "docs/run-report.md": "# 总报告\n\n" + text + "\n" }, "report #" + number, delivery);
    repo.setRemote(delivery, sha);
    world.prs[sha] = [{ number, baseRef: delivery, headRef: "report/2026-12-14", headSha: hex(number) }];
    world.records[number] = missing();
    return sha;
  };
  world.head = () => repo.rev(delivery);
  // 只改 docs/run-report.md 的提交（在已有内容后面补一句）：不让台账过期。
  world.touchReport = () => {
    const sha = repo.commit({ "docs/run-report.md": repo.git("show", delivery + ":docs/run-report.md") + "\n补一句。\n" }, "touch report", delivery);
    repo.setRemote(delivery, sha);
    return sha;
  };
  return world;
}
const rowsOf = (text) => parseLedger(text).rows;
const brief = (rows) => rows.map((row) => `${row.id}:${row.status}:${row.gate}`);

describe("render：从回执生成台账", () => {
  test("#12 有一条 P1 high F2-testnet 建议项和一条已仲裁驳回项、#13 有一条 P3 none → 三行，状态依次 open、dismissed、open", () => {
    const world = makeWorld();
    world.merge({ number: 12, head: "module/payments", record: approve([finding("F3", { severity: "P1", risk: "high", gate: "F2-testnet", summary: "未匹配的转账可能分给错误买家", repro: "pnpm vitest run a.test.ts" }), finding("R1-F1", { disposition: "dismissed" })]) });
    world.merge({ number: 13, head: "module/shop", record: approve([finding("F1", { severity: "P3" })]) });
    const result = world.run("render");
    assert.equal(result.code, 0, result.err);
    const parsed = parseLedger(result.text);
    assert.equal(parsed.invalid, 0);
    assert.deepEqual(brief(parsed.rows), ["D-12-F3:open:F2-testnet", "D-12-R1-F1:dismissed:none", "D-13-F1:open:none"]);
    assert.equal(parsed.rows[0].owner, "payments");
    assert.equal(parsed.rows[0].repro, "`pnpm vitest run a.test.ts`");
    assert.equal(parsed.rows[0].source, "PR #12 @" + hex(12).slice(0, 7) + " run 900");
    assert.equal(parsed.snapshot, world.head());
    assert.equal(parsed.declared, fingerprint(parsed.rows));
  });
  test("#14 读不到回执 → D-14-R0、门 F2-testnet；下一次 render 时回执可读了 → R0 行换成回执的行；上一份的行原样保留、不重复", () => {
    const world = makeWorld();
    world.merge({ number: 12, head: "module/payments", record: approve([finding("F3", { gate: "F2-testnet" })]) });
    world.merge({ number: 14, head: "module/shop", record: missing("artifact") });
    const first = world.run("render");
    assert.deepEqual(brief(rowsOf(first.text)), ["D-12-F3:open:F2-testnet", "D-14-R0:open:F2-testnet"]);
    assert.match(first.text, /未能读到回执的 PR：#14/);
    assert.match(rowsOf(first.text)[1].summary, /PR #14 没有可读的审查回执（artifact）/);
    world.report(first.text);
    world.records[14] = approve([finding("F1", { severity: "P3" })]);
    const calls = world.calls.length;
    const second = world.run("render");
    assert.deepEqual(brief(rowsOf(second.text)), ["D-12-F3:open:F2-testnet", "D-14-F1:open:none"]);
    assert.ok(!second.text.includes("未能读到回执"));
    assert.ok(world.calls.length > calls);
    world.report(second.text, 901);
    assert.deepEqual(brief(rowsOf(world.run("render").text)), ["D-12-F3:open:F2-testnet", "D-14-F1:open:none"], "再跑一次结果不变，没有重复");
  });
  test("#16 状态为 changes 却被合并（越过审查）、有一条 open 的必修项 → 一行 open、门 F2-testnet（必修项自己写的门不算数）", () => {
    const world = makeWorld();
    world.merge({ number: 16, head: "module/payments", record: changesRecord([finding("F1", { kind: "must", disposition: "open", severity: "P1", risk: "high", gate: "none", repro: "node --test a" }), finding("F2")]) });
    const rows = rowsOf(world.run("render").text);
    assert.deepEqual(brief(rows), ["D-16-F1:open:F2-testnet", "D-16-F2:open:none"]);
  });
  test("总报告、批准记录 PR 被跳过，也不生成 -R0；极简档的 D1 清单被跳过", () => {
    const world = makeWorld();
    world.merge({ number: 30, head: "report/2026-12-13", record: missing(), files: { "docs/run-report.md": "# r\n" } });
    world.merge({ number: 31, head: "approval/pr-5", base: "main", record: missing(), files: { ".github/release-approvals.json": "{}\n" } });
    assert.equal(rowsOf(world.run("render").text).length, 0);
    assert.ok(!world.calls.includes("readRecord"));
    const minimal = makeWorld({ tier: "minimal" });
    minimal.merge({ number: 32, head: "d1/intake", record: missing(), files: { "docs/intake-checklist.json": "{}\n" } });
    assert.equal(rowsOf(minimal.run("render").text).length, 0);
    assert.ok(!minimal.calls.includes("readRecord"));
  });
  test("极简档首次生成（没有上一份、head 为 origin/main）扫到全部要审的板块 PR，不为空；不要审的普通板块不生成行", () => {
    const world = makeWorld({ tier: "minimal" });
    world.merge({ number: 21, head: "module/shop", files: { "e2e/acceptance/shop.spec.ts": "// t\n" }, record: approve([finding("F1", { gate: "G2-prod" })]) });
    world.merge({ number: 22, head: "module/payments", files: { "src/p.ts": "// p\n" }, record: missing() });
    const rows = rowsOf(world.run("render").text);
    assert.deepEqual(brief(rows), ["D-21-F1:open:G2-prod"]);
    assert.equal(world.run("render", "--head", "origin/main").code, 0);
  });
  test("极简档里只改自己的 src 文件加本板块 false→true 开关翻转的正常交付，没有回执 → 不生成任何行（尤其没有 -R0）；反向翻转仍没有回执 → -R0", () => {
    const world = makeWorld({ tier: "minimal" });
    world.merge({ number: 40, head: "module/shop", files: { "src/shop/a.ts": "// a\n", "e2e/acceptance/delivered/shop.json": '{"delivered": true}\n' }, record: missing() });
    assert.equal(rowsOf(world.run("render").text).length, 0, "正向翻转不要审查");
    world.merge({ number: 41, head: "module/shop", files: { "src/shop/b.ts": "// b\n", "e2e/acceptance/delivered/shop.json": '{"delivered": false}\n' }, record: missing() });
    assert.deepEqual(brief(rowsOf(world.run("render").text)), ["D-41-R0:open:F2-testnet"]);
  });
  test("合并提交（两个父提交）里的业务改动被扫到", () => {
    const world = makeWorld();
    world.repo.branch("feature", world.repo.commit({ "src/f.ts": "// f\n" }, "feature work", "feature"));
    world.merge({ number: 50, head: "module/shop", parents: "feature", record: approve([finding("F1")]) });
    assert.deepEqual(brief(rowsOf(world.run("render").text)), ["D-50-F1:open:none"]);
  });
  test("--base 优先；上一份的截至提交不是 head 的祖先时扫全部", () => {
    const world = makeWorld();
    world.merge({ number: 12, record: approve([finding("F1")]) });
    const mid = world.head();
    world.merge({ number: 13, head: "module/shop", record: approve([finding("F2")]) });
    assert.deepEqual(brief(rowsOf(world.run("render", "--base", mid).text)), ["D-13-F2:open:none"]);
    assert.deepEqual(brief(rowsOf(world.run("render").text)), ["D-12-F1:open:none", "D-13-F2:open:none"]);
  });
  test("上一份台账里有读不出的行 → 退出 2，不静悄悄丢掉；出错（git 不认识的引用）→ 退出 2", () => {
    const world = makeWorld();
    world.merge({ number: 12, record: approve([finding("F1")]) });
    const text = world.run("render").text.replace("| D-12-F1 |", "| D-12-F1 | 多了一格 |");
    world.report(text);
    assert.equal(world.run("render").code, 2);
    assert.equal(world.run("render", "--head", "nope/branch").code, 2);
  });
});

describe("render 沿用上一份台账之前先核对它：不替手改过的状态重新盖指纹", () => {
  const withReport = () => {
    const world = makeWorld();
    world.merge({ number: 12, head: "module/payments", record: approve([finding("F1", { severity: "P1", risk: "high", gate: "F2-testnet" }), finding("F2")]) });
    const text = world.run("render").text;
    world.report(text);
    world.merge({ number: 13, head: "module/shop", record: approve([finding("F1", { severity: "P3" })]) });
    return { world, text, rows: parseLedger(text).rows, snapshot: parseLedger(text).snapshot };
  };
  const republish = (world, rows, snapshot, number = 901) => world.report(renderLedger({ snapshot, rows, now: NOW }), number);
  test("对照：上一份台账与来源一致 → render 成功，只增量加上 #13 的行，已有行原样保留", () => {
    const { world } = withReport();
    const result = world.run("render");
    assert.equal(result.code, 0, result.err);
    assert.deepEqual(brief(rowsOf(result.text)), ["D-12-F1:open:F2-testnet", "D-12-F2:open:none", "D-13-F1:open:none"]);
  });
  test("上一份台账被手改状态（open → closed）并重算了指纹 → render 退出 4、不输出新台账（不会替手改的状态盖新指纹）", () => {
    const { world, rows, snapshot } = withReport();
    republish(world, rows.map((row) => (row.id === "D-12-F1" ? { ...row, status: "closed", closeEvidence: "PR #99 手改" } : row)), snapshot);
    const result = world.run("render");
    assert.equal(result.code, 4, result.text + result.err);
    assert.equal(result.text, "");
    assert.match(result.err, /上一份台账与来源不符/);
    assert.match(result.err, /D-12-F1/);
  });
  test("上一份台账被删了一行、门被改成 none，指纹都重算了 → render 退出 4", () => {
    const { world, rows, snapshot } = withReport();
    republish(world, rows.filter((row) => row.id !== "D-12-F1"), snapshot);
    assert.equal(world.run("render").code, 4);
    republish(world, rows.map((row) => (row.id === "D-12-F1" ? { ...row, gate: "none" } : row)), snapshot, 902);
    assert.equal(world.run("render").code, 4);
  });
  test("上一份台账改了状态但没有重算指纹 → render 退出 4（指纹对不上）", () => {
    const { world, text } = withReport();
    world.report(text.replace("| open | 有个问题 F1 |", "| closed | 有个问题 F1 |"), 901);
    const result = world.run("render");
    assert.equal(result.code, 4);
    assert.match(result.err, /指纹对不上/);
  });
  test("上一份台账缺'截至提交'的行 → render 退出 4", () => {
    const { world, text } = withReport();
    world.report(text.replace(/截至提交：[0-9a-f]{40}/, "截至提交：（无）"), 901);
    assert.equal(world.run("render").code, 4);
  });
  test("回执后来读不到了（过期）：该 PR 的行不参与比较，render 仍成功并保留上一份的行", () => {
    const { world } = withReport();
    world.records[12] = missing("artifact");
    const result = world.run("render");
    assert.equal(result.code, 0, result.err);
    assert.deepEqual(brief(rowsOf(result.text)), ["D-12-F1:open:F2-testnet", "D-12-F2:open:none", "D-13-F1:open:none"]);
  });
});

describe("关闭：决策文件里的关闭行，加关闭 PR 的审查回执确认", () => {
  const withDebt = () => {
    const world = makeWorld();
    world.merge({ number: 12, head: "module/payments", record: approve([finding("F1", { gate: "F2-testnet" }), finding("F2", { gate: "F2-testnet" })]) });
    world.report(world.run("render").text);
    return world;
  };
  const close = (world, { number, head = "module/payments", file = "docs/decisions/payments.md", id = "D-12-F1", closes = [id], record } = {}) => {
    world.merge({ number, head, files: { [file]: "# d\n- 债务关闭 " + id + "：修好了，用 a.test.ts 验证\n" }, record: record ?? approve([], closes) });
    return world.run("render");
  };
  test("payments 的 #20 在 docs/decisions/payments.md 写关闭行且回执 closesDebt 含 D-12-F1 → 该行 closed，其他行不变", () => {
    const world = withDebt();
    const result = close(world, { number: 20 });
    const rows = rowsOf(result.text);
    assert.deepEqual(brief(rows), ["D-12-F1:closed:F2-testnet", "D-12-F2:open:F2-testnet"]);
    assert.match(rows[0].closeEvidence, /^PR #20 修好了，用 a\.test\.ts 验证$/);
    assert.ok(!result.text.includes("未生效的关闭"));
  });
  test("同一行写在 docs/decisions/shop.md → 不关闭，未生效的关闭列出 wrong-owner", () => {
    const world = withDebt();
    const result = close(world, { number: 20, head: "module/shop", file: "docs/decisions/shop.md" });
    assert.deepEqual(brief(rowsOf(result.text)), ["D-12-F1:open:F2-testnet", "D-12-F2:open:F2-testnet"]);
    assert.match(result.text, /未生效的关闭：D-12-F1（wrong-owner）/);
  });
  test("回执 closesDebt 为空 → not-confirmed；关闭 PR 没有回执 → not-reviewed（它自己还生成一行 -R0）", () => {
    const empty = close(withDebt(), { number: 20, closes: [] });
    assert.deepEqual(brief(rowsOf(empty.text)), ["D-12-F1:open:F2-testnet", "D-12-F2:open:F2-testnet"]);
    assert.match(empty.text, /D-12-F1（not-confirmed）/);
    const unreviewed = close(withDebt(), { number: 20, record: missing() });
    assert.match(unreviewed.text, /D-12-F1（not-reviewed）/);
    assert.ok(brief(rowsOf(unreviewed.text)).includes("D-20-R0:open:F2-testnet"));
  });
  test("回执为 changes（越过审查合并）的 PR 写的关闭行不生效", () => {
    const world = withDebt();
    const result = close(world, { number: 20, record: { ...changesRecord([]), data: { verdict: "changes", findings: [], closesDebt: ["D-12-F1"] } } });
    assert.match(result.text, /D-12-F1（not-reviewed）/);
  });
  test("一个关闭行关不掉另一个编号：D-12-F 不是 D-12-F1，D-12-F1 不关 D-12-F2", () => {
    const world = withDebt();
    close(world, { number: 20, id: "D-12-F", closes: ["D-12-F"] });
    const result = world.run("render");
    assert.deepEqual(brief(rowsOf(result.text)), ["D-12-F1:open:F2-testnet", "D-12-F2:open:F2-testnet"]);
  });
  test("合并先后：关闭 PR 合并得不比来源 PR 晚（同一个 PR 关自己的债）→ 不生效", () => {
    const world = makeWorld();
    world.merge({ number: 7, head: "module/payments", files: { "docs/decisions/payments.md": "- 债务关闭 D-7-F1：自己关自己\n" }, record: approve([finding("F1", { gate: "F2-testnet" })], ["D-7-F1"]) });
    const result = world.run("render");
    assert.deepEqual(brief(rowsOf(result.text)), ["D-7-F1:open:F2-testnet"]);
    assert.match(result.text, /D-7-F1（not-confirmed）/);
  });
  test("closuresFrom、mergeLedger：已关闭的行不再被关闭、不存在的编号被忽略、只关 open", () => {
    const row = (id, status = "open") => ({ id, module: "payments", owner: "payments", severity: "P1", risk: "high", gate: "F2-testnet", status, summary: "s", repro: "—", source: "PR #1", closeEvidence: "—" });
    const closures = closuresFrom({ prs: [{ number: 9, index: 5, reviewed: true, closes: ["D-1-F1", "D-1-F2"], closingLines: [
      { file: "docs/decisions/payments.md", id: "D-1-F1", text: "ok" }, { file: "docs/decisions/payments.md", id: "D-1-F2", text: "ok" }, { file: "docs/decisions/payments.md", id: "D-1-F9", text: "ok" }] }] });
    const { rows, rejected } = mergeLedger([row("D-1-F1"), row("D-1-F2", "dismissed")], [], closures, () => 1);
    assert.deepEqual(rows.map((r) => r.status), ["closed", "dismissed"]);
    assert.deepEqual(rejected, []);
  });
});

describe("check：两道门", () => {
  const rowOf = (id, gate, status = "open", owner = "payments") => ({ id, module: owner, owner, severity: "P1", risk: "high", gate, status, summary: "摘要 " + id, repro: "—", source: "PR #1 @aaaaaaa run 9", closeEvidence: "—" });
  // 把给定的行写成台账、作为总报告合进交付分支。
  const publish = (world, rows, { snapshot = world.head() } = {}) => {
    const text = renderLedger({ snapshot, rows, now: NOW });
    return world.report(text);
  };
  const gate = (world, name, ...more) => world.run("check", "--gate", name, ...more).code;
  test("只有 F2-testnet 的 open 行：--gate F2 退出 1、关掉它后退出 0；--gate G2 也退出 1", () => {
    const world = makeWorld();
    publish(world, [rowOf("D-1-F1", "F2-testnet")]);
    assert.equal(gate(world, "F2"), 1);
    assert.equal(gate(world, "G2"), 1);
    const open = world.run("check", "--gate", "F2");
    assert.match(open.text, /^D-1-F1\tF2-testnet\t摘要 D-1-F1$/);
    publish(world, [rowOf("D-1-F1", "F2-testnet", "closed")]);
    assert.equal(gate(world, "F2"), 0);
    assert.match(world.run("check", "--gate", "F2").text, /^debt gate F2 ok: open 0, blocking 0$/);
  });
  test("只有 G2-prod 的 open 行：--gate F2 退出 0、--gate G2 退出 1", () => {
    const world = makeWorld();
    publish(world, [rowOf("D-1-F1", "G2-prod")]);
    assert.equal(gate(world, "F2"), 0);
    assert.equal(gate(world, "G2"), 1);
  });
  test("none 的 open 行两道门都不阻断；-R0 行（门 F2-testnet）两道门都阻断；dismissed 与 closed 不阻断", () => {
    const world = makeWorld();
    publish(world, [rowOf("D-1-F1", "none"), rowOf("D-2-F1", "F2-testnet", "dismissed")]);
    assert.deepEqual([gate(world, "F2"), gate(world, "G2")], [0, 0]);
    publish(world, [rowOf("D-1-F1", "none"), missingRow({ pr: 3, headSha: hex(3), owner: "shop" })]);
    assert.deepEqual([gate(world, "F2"), gate(world, "G2")], [1, 1]);
  });
  test("台账之后有一个改了 src/a.ts 的提交 → 退出 3；之后只有改 docs/run-report.md 的提交 → 不算过期", () => {
    const world = makeWorld();
    publish(world, [rowOf("D-1-F1", "none")]);
    world.touchReport();
    assert.equal(gate(world, "F2"), 0);
    world.merge({ number: 60, files: { "src/a.ts": "// a\n" }, record: approve() });
    assert.equal(gate(world, "F2"), 3);
    assert.match(world.run("check", "--gate", "F2").err, /又合入了 1 个提交/);
  });
  test("台账之后有一个合并提交、它相对第一父改了 src/a.ts → 退出 3（只看第一父，合并提交里的业务改动也看得到）", () => {
    const world = makeWorld();
    publish(world, [rowOf("D-1-F1", "none")]);
    world.repo.branch("feature", world.repo.commit({ "src/f.ts": "// f\n" }, "feature", "feature"));
    world.merge({ number: 61, parents: "feature", files: { "src/a.ts": "// a\n" }, record: approve() });
    assert.equal(gate(world, "F2"), 3);
  });
  test("截至提交不是 ref 的祖先 → 退出 3", () => {
    const world = makeWorld();
    const stray = world.repo.commit({ "x.txt": "x\n" }, "stray", "stray");
    publish(world, [rowOf("D-1-F1", "none")], { snapshot: stray });
    assert.equal(gate(world, "F2"), 3);
  });
  test("在表里删掉一行、不改指纹 → 退出 4；改状态不改指纹 → 退出 4；格数不对 → 退出 4", () => {
    const world = makeWorld();
    const rows = [rowOf("D-1-F1", "F2-testnet"), rowOf("D-2-F1", "none")];
    const text = renderLedger({ snapshot: world.head(), rows, now: NOW });
    const lines = text.split("\n");
    const dropped = lines.filter((line) => !line.startsWith("| D-1-F1 |")).join("\n");
    world.report(dropped);
    assert.equal(gate(world, "F2"), 4);
    world.report(text.replace("| open |", "| closed |"), 901);
    assert.equal(gate(world, "F2"), 4);
    world.report(text.replace("| D-2-F1 |", "| D-2-F1 | 多 |"), 902);
    assert.equal(gate(world, "F2"), 4);
  });
  test("没有台账一节 → 退出 2；list 在没有台账时打印没有台账、退出 0", () => {
    const world = makeWorld();
    world.report("# 没有这一节\n");
    assert.equal(gate(world, "F2"), 2);
    const listed = world.run("list");
    assert.deepEqual([listed.code, listed.text], [0, "没有台账"]);
    assert.equal(makeWorld().run("check", "--gate", "F2").code, 2, "连总报告文件都没有");
  });
  test("--full：来源里多一条 open 而台账没有 → 退出 4；台账与来源一致 → 按门判；不带 --full 时一个外部调用也没有", () => {
    const world = makeWorld();
    world.merge({ number: 12, record: approve([finding("F1", { gate: "F2-testnet" }), finding("F2")]) });
    publish(world, [rowOf("D-12-F1", "F2-testnet")]);
    world.calls.length = 0;
    assert.equal(gate(world, "F2"), 1);
    assert.deepEqual(world.calls, [], "不带 --full 不调用 gh、不读回执");
    const full = world.run("check", "--gate", "F2", "--full");
    assert.equal(full.code, 4);
    assert.match(full.text, /D-12-F2\t台账里没有/);
    world.report(world.run("render", "--base", world.repo.rev("main")).text, 901);
    const fresh = world.run("check", "--gate", "F2", "--full");
    assert.notEqual(fresh.code, 4, fresh.text + fresh.err);
  });
  test("--full：台账里删了一行或改了状态（指纹同步重算）、来源还是 open → 退出 4", () => {
    const world = makeWorld();
    world.merge({ number: 12, record: approve([finding("F1", { gate: "F2-testnet" })]) });
    publish(world, [rowOf("D-12-F1", "F2-testnet", "closed")]);
    assert.equal(gate(world, "F2"), 0, "快速门只能看到指纹一致");
    assert.equal(gate(world, "F2", "--full"), 4, "--full 从来源重算，发现状态不符");
    publish(world, []);
    assert.equal(gate(world, "F2", "--full"), 4);
  });
  test("用法错误：缺 --gate、gate 不认识、参数不认识 → 退出 2", () => {
    const world = makeWorld();
    assert.equal(world.run("check").code, 2);
    assert.equal(world.run("check", "--gate", "X1").code, 2);
    assert.equal(world.run("render", "--nope").code, 2);
    assert.equal(world.run("explode").code, 2);
  });
  test("list --open 只列 open 的", () => {
    const world = makeWorld();
    publish(world, [rowOf("D-1-F1", "none"), rowOf("D-2-F1", "none", "closed")]);
    assert.deepEqual(world.run("list").text.split("\n").map((line) => line.split("\t")[0]), ["D-1-F1", "D-2-F1"]);
    assert.deepEqual(world.run("list", "--open").text.split("\n").map((line) => line.split("\t")[0]), ["D-1-F1"]);
  });
});

describe("纯函数与单元格", () => {
  test("摘要含 | 与换行时，渲染后同一行格数不变；反引号换成单引号；超长截到 200", () => {
    const rows = rowsFromReceipt({ findings: [finding("F1", { summary: "a | b\nc\u0007d", repro: "echo `x` | cat", disposition: "deferred" })] }, { pr: 5, headSha: hex(5), owner: "shop", runId: 1 });
    const line = renderRow(rows[0]);
    assert.equal(line.split(" | ").length, 11);
    assert.ok(line.includes("a / b c d") && line.includes("`echo 'x' / cat`"));
    assert.ok(cell("x".repeat(500)).length <= 200);
    assert.equal(cell("   "), "—");
    const parsed = parseLedger(renderLedger({ snapshot: hex(1), rows, now: NOW }));
    assert.equal(parsed.invalid, 0);
    assert.equal(parsed.rows.length, 1);
  });
  test("fingerprint 与顺序无关、对 [编号, 状态, 门] 敏感；blockingRows 两道门的口径", () => {
    const a = { id: "D-1-A", status: "open", gate: "none" };
    const b = { id: "D-1-B", status: "open", gate: "F2-testnet" };
    assert.equal(fingerprint([a, b]), fingerprint([b, a]));
    assert.notEqual(fingerprint([a, b]), fingerprint([a, { ...b, status: "closed" }]));
    assert.notEqual(fingerprint([a, b]), fingerprint([a, { ...b, gate: "G2-prod" }]));
    assert.match(fingerprint([a]), /^[0-9a-f]{16}$/);
    assert.deepEqual(blockingRows([a, b, { id: "D-1-C", status: "open", gate: "G2-prod" }], "F2").map((r) => r.id), ["D-1-B"]);
    assert.deepEqual(blockingRows([a, b, { id: "D-1-C", status: "open", gate: "G2-prod" }], "G2").map((r) => r.id), ["D-1-B", "D-1-C"]);
  });
  test("isStale：只有改 docs/run-report.md 的提交不算", () => {
    assert.deepEqual(isStale([{ sha: "a", files: ["docs/run-report.md"] }, { sha: "b", files: ["docs/run-report.md", "src/a.ts"] }]).map((c) => c.sha), ["b"]);
    assert.deepEqual(isStale([]), []);
  });
  test("parseLedger：没有这一节返回 null；节到下一个二级标题为止", () => {
    assert.equal(parseLedger("# 报告\n"), null);
    const text = renderLedger({ snapshot: hex(1), rows: [], now: NOW });
    assert.equal(parseLedger("# r\n\n" + text + "\n\n## 别的节\n\n| a |\n").rows.length, 0);
    assert.ok(text.startsWith(SECTION_TITLE));
  });
  test("取不到回执的行：编号 D-<PR>-R0，门 F2-testnet，原因码只留字母数字连字符", () => {
    const row = missingRow({ pr: 14, headSha: hex(14), owner: "shop", reason: "mismatch; rm -rf" });
    assert.equal(row.id, "D-14-R0");
    assert.equal(row.gate, "F2-testnet");
    assert.match(row.summary, /（mismatchrm-rf）/);
  });
});

describe("默认的 GitHub 读取与静态检查", () => {
  test("不换 pullsOf、changesOf 时经 gh 读：commits/<提交>/pulls 只认 merge_commit_sha 等于该提交的已合并 PR，改动列表走 pulls/<n>/files", () => {
    const world = makeWorld();
    const sha = world.merge({ number: 12, record: approve([finding("F1")]) });
    const asked = [];
    const io = {
      ...world.io, pullsOf: undefined, changesOf: undefined,
      env: {},
      gh: (args) => {
        const endpoint = args.find((arg) => arg.startsWith("repos/")) ?? "";
        asked.push(endpoint);
        if (endpoint.includes("/commits/" + sha + "/pulls")) {
          return { status: 0, stderr: "", stdout: JSON.stringify([
            { number: 99, merged_at: NOW, merge_commit_sha: hex(1), base: { ref: "integration" }, head: { ref: "module/shop", sha: hex(99) } },
            { number: 12, merged_at: NOW, merge_commit_sha: sha, base: { ref: "integration" }, head: { ref: "module/payments", sha: hex(12) } },
            { number: 98, merged_at: null, merge_commit_sha: sha, base: { ref: "integration" }, head: { ref: "module/shop", sha: hex(98) } },
          ]) };
        }
        if (endpoint.includes("/pulls/12/files")) return { status: 0, stderr: "", stdout: JSON.stringify([[{ filename: "src/x.ts", status: "modified" }]]) };
        return { status: 0, stderr: "", stdout: "[]" };
      },
    };
    delete io.pullsOf;
    delete io.changesOf;
    const lines = [];
    io.print = (line) => lines.push(line);
    assert.equal(main(["render"], io), 0);
    assert.deepEqual(brief(rowsOf(lines.join("\n"))), ["D-12-F1:open:none"]);
    assert.ok(asked.some((text) => text.includes("/pulls/12/files")));
  });
  test("debt.mjs 的 import 只指向 ../../.github/scripts/ 下的文件与 node: 模块（merge-gate 从可信副本里运行它）", () => {
    const text = readFileSync(new URL("../../../.ai/bin/debt.mjs", import.meta.url), "utf8");
    const specs = [...text.matchAll(/^import [^;]*? from "([^"]+)";/gm)].map((match) => match[1]);
    assert.ok(specs.length >= 5);
    for (const spec of specs) assert.ok(spec.startsWith("node:") || spec.startsWith("../../.github/scripts/"), spec);
    assert.ok(!/\bimport\(/.test(text), "不用动态导入");
  });
});
