// 预审摘要与批量决定（M6B 2.24b）：approvals.mjs 的人工单解析、排序、取数（决定项、合并项、待验收）、decide 的前置与逐项结果、read-decision、窗口提醒，
// 以及 delivery.sh、两张图、目标文件、提交服务的接线文字。假 gh、假可信副本里的 merge-gate、假 merge-pr.sh、假终端；不碰网络。
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { after, describe, test } from "node:test";
import {
  CLASS_LETTER, GATE_UNAVAILABLE_REASONS, TICKET_FIELDS, UNWRITTEN, digestId, letterFor, listPending, main, mainCopyOf, maybeNotifyDigest, openApprovalsIo, parseTicket, readDecision, renderDigest, sortItems, ticketVersion,
} from "../../../.ai/bin/approvals.mjs";
import { GATE_DEBT_FULL_TIMEOUT_MS, GATE_END_TO_END_TIMEOUT_MS, GATE_MERGE_ENTRY_TIMEOUT_MS, GATE_OUTER_MARGIN_MS } from "../tier.mjs";
import { makeFixtureDir, removeFixtureDir } from "./helpers/fixture-root.mjs";
import { makeLedger, entryOf } from "./helpers/m6a-ledger.mjs";

const dirs = [];
after(() => dirs.forEach(removeFixtureDir));
let counter = 0;
const NOW = "2026-12-14T09:30:00.000Z";
const hex = (c) => c.repeat(40);
const MAIN = hex("a");
const TARGET = hex("b");
const aiRoot = new URL("../../../", import.meta.url);
const read = (relative) => readFileSync(new URL(relative, aiRoot), "utf8");

const FULL_TICKET = [
  "## 人工单", "- 类别：B（要更严清单的）", "- 待决定事项：放不放行真实测试网收款", "- 推荐：先放行", "- 证据：PR #12、运行 987", "- 最迟决定时间：2026-12-14 12:00 UTC",
  "- 暂缓时继续项：其余板块继续，payments 停在合并前", "- 恢复条件：决定后从合并接着做；先重核 docs/plan.md", "- 撤销办法：回滚合并提交",
].join("\n");

// ───────── 假世界 ─────────

// prs：gh pr list 的返回；gates：{ <pr>: { def: {输出, status}, maintainer: {输出, status} } }（输出是 JSON 对象，没写的 status 按 decision 推）。
function makeWorld({ prs = [], gates = {}, ledger = null, perms = {}, comments = {}, planDiff = "", tty = true, code = "auto", mergePr = "ok", notes = {} } = {}) {
  const dir = makeFixtureDir("approvals-" + ++counter);
  dirs.push(dir);
  const w = { dir, prs, gates, comments, perms, planDiff, mergePr, gateLog: [], mergeLog: [], ghLog: [], posted: [], out: [], errs: [], heads: {}, bodies: {}, askedPrompts: [], tty, code, notes, mergeStatus: 0 };
  const ok = (value) => ({ status: 0, stdout: JSON.stringify(value), stderr: "" });
  const statusOf = (decision) => (decision === "allow" ? 0 : decision === "wait" ? 3 : 1);
  w.io = {
    root: dir, home: join(dir, "home"), env: {}, now: () => NOW, tmpDir: dir,
    git(args) {
      if (args[0] === "fetch") return "";
      if (args[0] === "rev-parse" && args.includes("origin/main")) return MAIN + "\n";
      if (args[0] === "rev-parse" && args[1] === "--show-toplevel") return dir + "\n";
      if (args[0] === "worktree") return "worktree " + dir + "\nHEAD " + MAIN + "\n";
      if (args[0] === "diff") return w.planDiff;
      if (args[0] === "show") {
        const text = w.notes[args[1]];
        if (text === undefined) throw new Error("no such blob");
        return text;
      }
      throw new Error("unexpected git " + args.join(" "));
    },
    gh(args) {
      w.ghLog.push(args);
      if (args[0] === "pr" && args[1] === "list") {
        if (w.listFails) return { status: 1, stdout: "", stderr: "boom" };
        return ok(w.prs);
      }
      if (args[0] === "pr" && args[1] === "view") {
        const number = Number(args[2]);
        const pr = w.prs.find((item) => item.number === number);
        return ok({ headRefOid: w.heads[number] ?? pr?.headRefOid, state: "OPEN", body: w.bodies[number] ?? pr?.body ?? "" });
      }
      if (args[0] === "repo") return { status: 0, stdout: "o/r\n", stderr: "" };
      if (args[0] === "pr" && args[1] === "comment") {
        w.posted.push({ pr: Number(args[2]), body: readFileSync(args[args.indexOf("--body-file") + 1], "utf8") });
        return ok({});
      }
      if (args[0] === "api") {
        let match;
        if ((match = /^repos\/o\/r\/issues\/(\d+)\/comments\?per_page=100&page=(\d+)$/.exec(args[1]))) return ok(match[2] === "1" ? w.comments[match[1]] ?? [] : []);
        if ((match = /^repos\/o\/r\/collaborators\/([^/]+)\/permission$/.exec(args[1]))) return ok({ permission: w.perms[decodeURIComponent(match[1])] ?? "read" });
      }
      throw new Error("unexpected gh " + args.join(" "));
    },
    runGate(args) {
      w.gateLog.push(args);
      const pr = Number(args[args.indexOf("--pr") + 1]);
      const entry = w.gates[pr];
      if (!entry) return { status: 1, stdout: JSON.stringify({ decision: "deny", reason: "ordinary-path", handoff: null }), stderr: "" };
      const mode = args.includes("--as") ? "maintainer" : "def";
      const answer = typeof entry[mode] === "function" ? entry[mode](args) : entry[mode];
      if (answer instanceof Error) throw answer;
      if (answer && answer.timedOut) return { status: 1, stdout: "", stderr: "", timedOut: true };
      if (answer && answer.noJson) return { status: answer.status, stdout: "", stderr: "usage" };
      return { status: answer.status ?? statusOf(answer.decision), stdout: JSON.stringify(answer) + "\n", stderr: "" };
    },
    mergePrExists: () => w.mergePr !== "missing",
    runMergePr(args) {
      w.mergeLog.push(args);
      const done = typeof w.mergePr === "object" ? w.mergePr : { status: 0, stdout: "" };
      return done;
    },
    isTTY: () => w.tty,
    ask: async (prompt) => {
      w.askedPrompts.push(prompt);
      return w.code === "auto" ? w.lastId.slice(0, 6) : w.code;
    },
    print: (line) => w.out.push(line),
    err: (line) => w.errs.push(line),
    close() {},
  };
  w.ledger = ledger;
  w.digest = async (extra = []) => {
    w.out.length = 0;
    const code = await main(["digest", "--json", ...extra], w.io);
    const value = code === 0 ? JSON.parse(w.out.join("\n")) : null;
    if (value) w.lastId = value.id;
    return { code, value };
  };
  w.digestFile = (value) => {
    const file = join(dir, "digest-input.json");
    writeFileSync(file, JSON.stringify(value));
    w.lastId = value.id;
    return file;
  };
  w.decide = async (value, ...flags) => {
    w.out.length = 0;
    w.errs.length = 0;
    const code = await main(["decide", w.digestFile(value), ...flags], w.io);
    return { code, text: w.out.join("\n"), err: w.errs.join("\n") };
  };
  w.decided = () => {
    const directory = join(dir, "local", "approvals");
    const name = readdirSync(directory).filter((file) => file.startsWith("decided-")).sort().pop();
    return JSON.parse(readFileSync(join(directory, name), "utf8"));
  };
  return w;
}

const pr = (number, over = {}) => ({
  number, title: "PR " + number, body: "", headRefName: "maint/x", headRefOid: hex(String(number % 10)), baseRefName: "main", isDraft: false, isCrossRepository: false,
  files: [{ path: ".github/workflows/ci.yml" }], ...over,
});
const gateDeny = (reason, over = {}) => ({ decision: "deny", reason, classId: "main-maintenance", tier: "high", head: hex("1"), target: TARGET, handoff: "maintainer", checks: {}, ...over });
const gateAllow = (over = {}) => ({ decision: "allow", reason: "ok", classId: "main-maintenance", head: hex("1"), target: TARGET, handoff: null, checks: {}, ...over });
// 一个"要你合"的 PR：默认判定 deny maintainer-required、handoff maintainer；--as maintainer 给 allow。
const handoffGate = (head, over = {}, maintainer = gateAllow({ head })) => ({ def: gateDeny("maintainer-required", { head, ...over }), maintainer });

// ───────── 人工单、排序、编号（纯函数） ─────────

describe("人工单解析、排序与摘要编号", () => {
  test("八行齐 → 八个字段都有值；字段名与计划一致", () => {
    const ticket = parseTicket("# 板块\n\n正文\n\n" + FULL_TICKET + "\n");
    assert.deepEqual(Object.keys(ticket), [...TICKET_FIELDS]);
    assert.equal(ticket["类别"], "B（要更严清单的）");
    assert.equal(ticket["撤销办法"], "回滚合并提交");
    assert.ok(Object.values(ticket).every((value) => value !== UNWRITTEN));
  });
  test("缺两行 → 那两个字段是（未写）；多余的空行、别的二级节之后的同名行都不影响", () => {
    const text = FULL_TICKET.split("\n").filter((line) => !line.startsWith("- 证据") && !line.startsWith("- 恢复条件")).join("\n").replace("## 人工单\n", "## 人工单\n\n") + "\n\n## 别的\n- 证据：不该读到\n";
    const ticket = parseTicket(text);
    assert.equal(ticket["证据"], UNWRITTEN);
    assert.equal(ticket["恢复条件"], UNWRITTEN);
    assert.equal(ticket["推荐"], "先放行");
    assert.equal(parseTicket("没有这一节")["推荐"], UNWRITTEN);
    assert.equal(parseTicket(null)["类别"], UNWRITTEN);
  });
  const item = (id, letter, over = {}) => ({ id, type: "decision", letter, decidable: null, ticket: Object.fromEntries(TICKET_FIELDS.map((name) => [name, UNWRITTEN])), ...over });
  const withDeadline = (value) => Object.fromEntries(TICKET_FIELDS.map((name) => [name, name === "最迟决定时间" ? value : UNWRITTEN]));
  test("排序：已过最迟决定时间的在前；M 先于 A；同类别里可决定的在前；待验收在最后", () => {
    const sorted = sortItems([
      item("accept", "B", { type: "acceptance", decidable: false }), item("a1", "A"), item("m1", "M"), item("b-blocked", "B", { type: "merge", decidable: false }), item("b-ok", "B", { type: "merge", decidable: true }),
      item("late-a", "A", { ticket: withDeadline("2026-12-14 08:00 UTC") }), item("c1", "C"), item("r1", "R"),
    ], NOW);
    assert.deepEqual(sorted.map((x) => x.id), ["late-a", "m1", "r1", "b-ok", "b-blocked", "c1", "a1", "accept"]);
  });
  test("同一类别按最迟决定时间；摘要编号对同一输入稳定、顺序或内容变了就变", () => {
    const x = item("x", "B", { ticket: withDeadline("2026-12-15 08:00 UTC") });
    const y = item("y", "B", { ticket: withDeadline("2026-12-14 20:00 UTC") });
    assert.deepEqual(sortItems([x, y], NOW).map((i) => i.id), ["y", "x"]);
    const id = digestId([x, y]);
    assert.match(id, /^[0-9a-f]{12}$/);
    assert.equal(id, digestId(JSON.parse(JSON.stringify([x, y]))));
    assert.notEqual(id, digestId([y, x]));
    assert.notEqual(id, digestId([x, { ...y, letter: "A" }]));
  });
  test("letterFor：改动含 docs/tier.md 或授权文件 → M（先判）；classId 按 CLASS_LETTER；认不出 → B；docs/waivers.md 不是 M", () => {
    assert.equal(letterFor({ classId: "type-sync", files: ["docs/tier.md"] }), "M");
    assert.equal(letterFor({ classId: "module", files: ["docs/ops/authorizations.md", "src/a.ts"] }), "M");
    assert.equal(letterFor({ classId: "skin", files: ["DESIGN.md"] }), "A");
    assert.equal(letterFor({ classId: "release", files: [] }), "B");
    assert.equal(letterFor({ classId: "main-maintenance", files: ["docs/waivers.md"] }), "B");
    assert.equal(letterFor({ classId: "something-new", files: [] }), "B");
    assert.equal(letterFor({}), "B");
  });
  test("CLASS_LETTER 的键集合与手册 3.1c 的 classId 相同，字母与 A、B 两行一致（与 2.24a 的测试共用一份期望）", () => {
    const manual = read("docs/workflow-manual.md");
    const at = manual.indexOf("### 3.1c 人工介入分类");
    const section = manual.slice(at, manual.indexOf("\n### 3.2 ", at));
    const rows = section.split("\n").filter((line) => line.startsWith("|")).slice(2);
    const idsIn = (name) => [...rows.find((row) => row.slice(1).trim().startsWith(name)).split("|")[2].matchAll(/（`([a-z][a-z0-9-]*)`[）：]/g)].map((m) => m[1]);
    assert.deepEqual(Object.keys(CLASS_LETTER).sort(), [...idsIn("A "), ...idsIn("B ")].sort());
    for (const id of idsIn("A ")) assert.equal(CLASS_LETTER[id], "A", id);
    for (const id of idsIn("B ")) assert.equal(CLASS_LETTER[id], "B", id);
  });
});

// ───────── digest：取数与收集 ─────────

describe("digest：取数契约", () => {
  test("没有台账 → partial: true、sources.ledger 为 null，首行是提示；Markdown 里有预审摘要行", async () => {
    const world = makeWorld({ prs: [pr(5, { title: "[需要你决定] payments", body: FULL_TICKET, headRefName: "module/payments" })] });
    const { code, value } = await world.digest();
    assert.equal(code, 0);
    assert.equal(value.partial, true);
    assert.equal(value.sources.ledger, null);
    assert.deepEqual(value.items.map((i) => i.id), ["pr-5-decision"]);
    const text = renderDigest({ id: value.id, generatedAt: value.generatedAt, items: value.items, partial: true });
    assert.match(text.split("\n")[0], /台账不在这台机器上，只列 GitHub 上的事项；没有 PR 的搁置项在服务器上运行 `node \.ai\/bin\/status\.mjs` 查看/);
    assert.match(text, /预审摘要 [0-9a-f]{12}（.+），共 1 项/);
    assert.match(text, /1\. \[B\] decision PR #5 @5555555 待决定：放不放行真实测试网收款｜推荐：先放行｜影响：其余板块继续，payments 停在合并前｜撤销：回滚合并提交｜最迟：2026-12-14 12:00 UTC/);
  });
  test("摘要文件写在主副本的 local/approvals/digest-<UTC>.json，内容与 --json 输出相同", async () => {
    const world = makeWorld({});
    const { value } = await world.digest();
    const dir = join(world.dir, "local", "approvals");
    const files = readdirSync(dir).filter((name) => name.startsWith("digest-"));
    assert.equal(files.length, 1);
    assert.match(files[0], /^digest-20261214T093000Z\.json$/);
    assert.deepEqual(JSON.parse(readFileSync(join(dir, files[0]), "utf8")), value);
    assert.deepEqual(Object.keys(value), ["id", "generatedAt", "mainSha", "partial", "sources", "items"]);
    assert.equal(value.mainSha, MAIN);
  });
  test("台账里 parked 且没有 PR 号的行 → 编号 ledger-<批次>-<板块>-a<尝试号>；有 PR 号的行进决定项；台账读得到时 partial 为假", async () => {
    const ledger = makeLedger({ deps: { shop: [], cart: [] }, batch: "20261214-1" });
    Object.assign(entryOf(ledger, "shop"), { status: "parked", parkedAt: NOW, prNumber: null, attempt: 2 });
    Object.assign(entryOf(ledger, "cart"), { status: "parked", parkedAt: NOW, prNumber: 9 });
    const world = makeWorld({ prs: [pr(9, { title: "[需要你决定] cart", headRefName: "module/cart" })], notes: { "origin/module/shop:docs/decisions/shop.md": FULL_TICKET } });
    const listed = await listPending({ executor: "cloud", ledger, io: world.io });
    assert.equal(listed.partial, false);
    assert.equal(listed.sources.ledger, "20261214-1");
    assert.deepEqual(listed.items.map((i) => i.id).sort(), ["ledger-20261214-1-shop-a2", "pr-9-decision"]);
    const noPr = listed.items.find((i) => i.id.startsWith("ledger-"));
    assert.equal(noPr.pr, null);
    assert.equal(noPr.ticket["推荐"], "先放行", "说明文件在分支上读得到时带出人工单");
  });
  test("搁置后开了子任务、子任务还在做的板块：它的 [需要你决定] 草稿 PR 先不算决定项；子任务结束后照算", async () => {
    const ledger = makeLedger({ deps: { cart: [] }, batch: "20261214-1" });
    Object.assign(entryOf(ledger, "cart"), { status: "parked", parkedAt: NOW, prNumber: 9, parkCause: "contract-missing", handling: "child:child-1" });
    ledger.repairs.push({ kind: "child", ref: "child-1", id: "foundation", childKind: "repair", cause: "contract-missing", parents: ["cart"], writablePaths: ["src/core/**"],
      key: "k", expectedBranch: "fix/foundation-1", attempt: 1, history: [], status: "running", runId: "r", prNumber: null, headSha: null });
    const world = makeWorld({ prs: [pr(9, { title: "[需要你决定] cart", headRefName: "module/cart" })] });
    assert.deepEqual((await listPending({ executor: "cloud", ledger, io: world.io })).items.map((i) => i.id), []);
    ledger.repairs[0].status = "blocked";
    assert.deepEqual((await listPending({ executor: "cloud", ledger, io: world.io })).items.map((i) => i.id), ["pr-9-decision"]);
  });
  test("同一个 PR 既是决定项又是合并项 → 两项 pr-<n>-decision 与 pr-<n>-merge，不合并", async () => {
    const head = hex("7");
    const world = makeWorld({
      prs: [pr(7, { title: "[需要你决定] 改护栏", body: FULL_TICKET, headRefOid: head })],
      gates: { 7: handoffGate(head) },
    });
    const { value } = await world.digest();
    assert.deepEqual(value.items.map((i) => i.id).sort(), ["pr-7-decision", "pr-7-merge"]);
  });
  test("某个 PR 取数失败 → 只这一项 error、decidable 为假，其余照出", async () => {
    const boom = new Error("gate crashed");
    const world = makeWorld({ prs: [pr(7), pr(8)], gates: { 7: { def: boom }, 8: handoffGate(hex("8"), { classId: "release" }) } });
    const { value } = await world.digest();
    const broken = value.items.find((i) => i.id === "pr-7-merge");
    assert.equal(broken.decidable, false);
    assert.match(broken.error, /gate crashed/);
    assert.equal(value.items.find((i) => i.id === "pr-8-merge").error, null);
  });
  test("GitHub 读不到 → 摘要里一项 error，退出 0（不中断）", async () => {
    const world = makeWorld({});
    world.listFails = true;
    const { code, value } = await world.digest();
    assert.equal(code, 0);
    assert.equal(value.items.length, 1);
    assert.match(value.items[0].error, /读不到 GitHub/);
  });
  test("待验收：头为 stage-0、草稿、标题以 [待验收] 开头 → 只读的 acceptance 项，排在最后", async () => {
    const world = makeWorld({ prs: [pr(3, { title: "[待验收] 地基", headRefName: "stage-0", isDraft: true }), pr(4, { title: "[需要你决定] x", headRefName: "module/x" })] });
    const { value } = await world.digest();
    assert.deepEqual(value.items.map((i) => i.type), ["decision", "acceptance"]);
    const text = renderDigest({ id: value.id, generatedAt: NOW, items: value.items, partial: true });
    assert.match(text, /2\. \[验收\] acceptance PR #3 @3333333 待验收：\[待验收\] 地基/);
  });
});

describe("digest：收集合并项（接口审查 F1、F27）", () => {
  const gateLogged = (world, number) => world.gateLog.filter((args) => args.includes(String(number)) && args[args.indexOf("--pr") + 1] === String(number));
  test("高保障档只改 docs/waivers.md 的 PR（deny maintainer-required、handoff maintainer、main-maintenance）进摘要、类别字母 B", async () => {
    const head = hex("4");
    const world = makeWorld({ prs: [pr(4, { files: [{ path: "docs/waivers.md" }], headRefOid: head })], gates: { 4: handoffGate(head) } });
    const { value } = await world.digest();
    assert.deepEqual(value.items.map((i) => [i.id, i.letter, i.decidable, i.reason, i.classId]), [["pr-4-merge", "B", true, "maintainer-required", "main-maintenance"]]);
  });
  test("极简或标准档的同一 PR（默认判定 allow、handoff 为 null）不进摘要，也不再跑 --as maintainer", async () => {
    const world = makeWorld({ prs: [pr(4, { files: [{ path: "docs/waivers.md" }] })], gates: { 4: { def: gateAllow(), maintainer: gateAllow() } } });
    const { value } = await world.digest();
    assert.equal(value.items.length, 0);
    assert.equal(world.gateLog.filter((args) => args.includes("--as")).length, 0);
  });
  test("仍是草稿的高保障档维护 PR 进摘要、draft: true；--as maintainer 给 wait evidence-pending 时 decidable 为假、摘要行含草稿和暂不能决定；检查全绿后给 allow → decidable 为真", async () => {
    const head = hex("5");
    const gates = { 5: handoffGate(head, {}, { decision: "wait", reason: "evidence-pending", head }) };
    const world = makeWorld({ prs: [pr(5, { isDraft: true, files: [{ path: ".github/workflows/ci.yml" }], headRefOid: head })], gates });
    const { value } = await world.digest();
    const item = value.items[0];
    assert.deepEqual([item.draft, item.decidable, item.notReady], [true, false, "evidence-pending"]);
    const line = renderDigest({ id: value.id, generatedAt: NOW, items: value.items, partial: true }).split("\n").pop();
    assert.match(line, /｜草稿/);
    assert.match(line, /｜暂不能决定：evidence-pending/);
    gates[5].maintainer = gateAllow({ head });
    const again = (await world.digest()).value.items[0];
    assert.deepEqual([again.draft, again.decidable, again.notReady], [true, true, null]);
    assert.match(renderDigest({ id: "x", generatedAt: NOW, items: [again], partial: false }), /｜可决定｜草稿/);
  });
  test("极简档分支 module/shop 只改 docs/ops/authorizations.md（kindOf 是 module，但碰了 POLICY_FILES）进摘要、类别字母 M、decidable 为真", async () => {
    const head = hex("6");
    const world = makeWorld({
      prs: [pr(6, { headRefName: "module/shop", files: [{ path: "docs/ops/authorizations.md" }], headRefOid: head })],
      gates: { 6: handoffGate(head, { classId: "maintainer-config", reason: "maintainer-required" }) },
    });
    const item = (await world.digest()).value.items[0];
    assert.deepEqual([item.id, item.letter, item.decidable, item.classId], ["pr-6-merge", "M", true, "maintainer-config"]);
  });
  test("标准档同样的分支（目标 integration），--as maintainer 给 deny maintainer-config-mixed → 进摘要、decidable 为假", async () => {
    const head = hex("6");
    const world = makeWorld({
      prs: [pr(6, { headRefName: "module/shop", baseRefName: "integration", files: [{ path: "docs/tier.md" }, { path: "src/a.ts" }], headRefOid: head })],
      gates: { 6: handoffGate(head, { classId: "maintainer-config" }, gateDeny("maintainer-config-mixed", { head })) },
    });
    const item = (await world.digest()).value.items[0];
    assert.deepEqual([item.letter, item.decidable, item.notReady], ["M", false, "maintainer-config-mixed"]);
  });
  test("module/shop 只改 src/features/shop/a.ts 的 PR 不是候选：merge-gate 的调用日志里没有它的编号；分支名只用来省调用", async () => {
    const world = makeWorld({ prs: [pr(8, { headRefName: "module/shop", files: [{ path: "src/features/shop/a.ts" }] }), pr(9, { headRefName: "report/2026-12-14", files: [{ path: "docs/run-report.md" }] })], gates: {} });
    await world.digest();
    assert.equal(gateLogged(world, 8).length, 0);
    assert.equal(gateLogged(world, 9).length, 0);
  });
  test("同一分支列出的改动文件达到 100 个（列表不完整）→ 照样调用一次默认判定；分叉来的 PR 不收", async () => {
    const files = Array.from({ length: 100 }, (_, i) => ({ path: "src/f" + i + ".ts" }));
    const world = makeWorld({ prs: [pr(8, { headRefName: "module/shop", files }), pr(10, { isCrossRepository: true })] });
    await world.digest();
    assert.equal(gateLogged(world, 8).length, 1);
    assert.equal(gateLogged(world, 10).length, 0);
  });
  test("打开的总报告 PR 不出现在 digest 里（默认判定 ordinary-path，没有 handoff）", async () => {
    const world = makeWorld({ prs: [pr(11, { headRefName: "report/2026-12-14", files: [{ path: "docs/run-report.md" }, ...Array.from({ length: 100 }, (_, i) => ({ path: "x" + i }))] })], gates: { 11: { def: { decision: "allow", reason: "ordinary-path", handoff: null } } } });
    assert.equal((await world.digest()).value.items.length, 0);
  });
  test("别的 deny（要修）、wait、handoff 为 null 的 deny（例如 bad-migration）都不收", async () => {
    const world = makeWorld({
      prs: [pr(12), pr(13), pr(14)],
      gates: { 12: { def: gateDeny("bad-migration", { handoff: null }) }, 13: { def: { decision: "wait", reason: "evidence-pending", handoff: null } }, 14: { def: gateDeny("review-invalid", { handoff: null }) } },
    });
    assert.equal((await world.digest()).value.items.length, 0);
  });
});

describe("从自动拒绝到人工完成（接口审查 F4）", () => {
  const releasePr = (head) => pr(7, { headRefName: "integration", files: [{ path: "db/migrations/20261214000000_shop_add.sql" }], headRefOid: head });
  const cap = (head) => handoffGate(head, { classId: "release", reason: "migration-cap", checks: { migrationCap: "fail" } }, gateAllow({ head, classId: "release", checks: { migrationCap: "maintainer" } }));
  test("标准档发布 PR #7：默认模式 deny migration-cap、handoff maintainer；--as maintainer allow → digest 收进（B、migration-cap、可决定、摘要行写明超出 prodMigrationMaxFiles）", async () => {
    const head = hex("7");
    const world = makeWorld({ prs: [releasePr(head)], gates: { 7: cap(head) } });
    const { value } = await world.digest();
    const item = value.items[0];
    assert.deepEqual([item.letter, item.reason, item.decidable, item.checks], ["B", "migration-cap", true, { migrationCap: "fail" }]);
    assert.match(renderDigest({ id: value.id, generatedAt: NOW, items: value.items, partial: true }), /｜原因：新增生产迁移超出 prodMigrationMaxFiles｜可决定/);
  });
  test("decide --approve 走完两次调用：merge-gate --as maintainer（带 --expect-head、--expect-target）、再 merge-pr.sh <n> --as-maintainer --sha <头>；decided 里 result: merged、reason: migration-cap；终端提示生产迁移由你触发", async () => {
    const head = hex("7");
    const world = makeWorld({ prs: [releasePr(head)], gates: { 7: cap(head) } });
    const { value } = await world.digest();
    world.gateLog.length = 0;
    const done = await world.decide(value, "--approve", "1");
    assert.equal(done.code, 0, done.err);
    assert.deepEqual(world.gateLog, [["--pr", "7", "--as", "maintainer", "--expect-head", head, "--expect-target", TARGET]]);
    assert.deepEqual(world.mergeLog, [["7", "--as-maintainer", "--sha", head]]);
    assert.ok(!world.ghLog.some((args) => args.join(" ").includes("pulls/7/merge")), "没有对合并接口的直接请求");
    const entry = world.decided().results[0];
    assert.deepEqual([entry.result, entry.reason], ["merged", "migration-cap"]);
    assert.match(done.text, /生产迁移不会自动执行.*由你触发/);
  });
  test("同一 PR 换成 --as maintainer 给 deny review-invalid → not-ready；默认模式给 deny bad-migration（handoff 为 null）的发布 PR 不进摘要", async () => {
    const head = hex("7");
    const world = makeWorld({ prs: [releasePr(head)], gates: { 7: handoffGate(head, { classId: "release", reason: "migration-cap" }, gateDeny("review-invalid", { head })) } });
    const { value } = await world.digest();
    assert.equal(value.items[0].decidable, false);
    const forced = { ...value, items: [{ ...value.items[0], decidable: true }] };
    forced.id = digestId(forced.items);
    world.mergeLog.length = 0;
    await world.decide(forced, "--approve", "1");
    assert.equal(world.decided().results[0].result, "not-ready");
    assert.equal(world.decided().results[0].reason, "review-invalid");
    assert.equal(world.mergeLog.length, 0);
    const other = makeWorld({ prs: [releasePr(head)], gates: { 7: { def: gateDeny("bad-migration", { handoff: null }) } } });
    assert.equal((await other.digest()).value.items.length, 0);
  });
});

// ───────── decide ─────────

describe("decide：终端、确认码、提交号、评论与合并前置", () => {
  const mergeWorld = (maintainer, over = {}) => {
    const head = hex("1");
    return makeWorld({ prs: [pr(21, { headRefOid: head })], gates: { 21: handoffGate(head, {}, maintainer) }, ...over });
  };
  const run = async (world, ...flags) => {
    const { value } = await world.digest();
    world.gateLog.length = 0;
    const result = await world.decide(value, ...flags);
    return { ...result, value };
  };
  test("在非交互终端退出 2、不读摘要、不发评论", async () => {
    const world = makeWorld({ prs: [pr(5, { title: "[需要你决定] x" })], tty: false });
    const { value } = await world.digest();
    const result = await world.decide(value, "--approve", "1");
    assert.equal(result.code, 2);
    assert.match(result.err, /请在你自己的终端运行/);
    assert.equal(world.posted.length, 0);
    assert.equal(world.askedPrompts.length, 0);
  });
  test("确认码不符退出 2，什么也不做；摘要文件被改过（编号对不上）退出 2", async () => {
    const world = makeWorld({ prs: [pr(5, { title: "[需要你决定] x" })], code: "zzzzzz" });
    const { value } = await world.digest();
    const wrong = await world.decide(value, "--approve", "1");
    assert.equal(wrong.code, 2);
    assert.equal(world.posted.length, 0);
    world.code = "auto";
    const tampered = { ...value, items: [{ ...value.items[0], head: hex("9") }] };
    const result = await world.decide(tampered, "--approve", "1");
    assert.equal(result.code, 2);
    assert.match(result.err, /对不上/);
  });
  test("选项错误（没有选项、同一项选两次、序号越界）退出 2", async () => {
    const world = makeWorld({ prs: [pr(5, { title: "[需要你决定] x" })] });
    const { value } = await world.digest();
    for (const flags of [[], ["--approve", "1", "--reject", "1"], ["--approve", "9"], ["--approve", "a"]]) assert.equal((await world.decide(value, ...flags)).code, 2, flags.join(" "));
  });
  test("头变了的项记 stale、不发评论；没变的照常发评论，第一行标记含 repo=、40 位 sha=、item=、kind=、plan=、ticket=（人工单版本），第二行决定，第三、四行是事项与推荐的快照", async () => {
    const body5 = FULL_TICKET.replace("先放行", "先放行五");
    const body6 = FULL_TICKET;
    const world = makeWorld({ prs: [pr(5, { title: "[需要你决定] a", headRefOid: hex("5"), body: body5 }), pr(6, { title: "[需要你决定] b", headRefOid: hex("6"), body: body6 })] });
    const { value } = await world.digest();
    world.heads[5] = hex("e");
    const result = await world.decide(value, "--approve", "1,2");
    assert.equal(result.code, 0);
    const results = world.decided().results;
    assert.deepEqual(results.map((r) => r.result).sort(), ["commented", "stale"]);
    assert.equal(world.posted.length, 1);
    const [first, second, third, fourth] = world.posted[0].body.split("\n");
    assert.match(first, new RegExp("^<!-- maintainer-decision v1 repo=o/r pr=6 sha=" + hex("6") + " item=pr-6-decision kind=decision plan=" + MAIN + " ticket=" + ticketVersion(parseTicket(body6)) + " -->$"));
    assert.equal(second, "决定：采用推荐");
    assert.equal(third, "事项：放不放行真实测试网收款");
    assert.equal(fourth, "推荐：先放行");
  });
  test("PR 头没变、正文里的人工单在摘要之后被改了（推荐换了）→ stale ticket-changed、不发评论；正文只改了人工单之外的文字则照常发评论", async () => {
    const world = makeWorld({ prs: [pr(5, { title: "[需要你决定] a", headRefOid: hex("5"), body: "说明\n\n" + FULL_TICKET })] });
    const { value } = await world.digest();
    world.bodies[5] = "说明\n\n" + FULL_TICKET.replace("- 推荐：先放行", "- 推荐：直接放行，不用等审计");
    await world.decide(value, "--approve", "1");
    assert.deepEqual([world.decided().results[0].result, world.decided().results[0].reason], ["stale", "ticket-changed"]);
    assert.equal(world.posted.length, 0);
    world.bodies[5] = "说明改了，增加一行。\n\n" + FULL_TICKET;
    await world.decide(value, "--approve", "1");
    assert.equal(world.decided().results[0].result, "commented");
    assert.equal(world.posted.length, 1);
  });
  test("--answer 的文字里带换行也不能多出事项、推荐行：评论的第三、四行仍是摘要里的快照", async () => {
    const world = makeWorld({ prs: [pr(5, { title: "[需要你决定] a", headRefOid: hex("5"), body: FULL_TICKET })] });
    const { value } = await world.digest();
    await world.decide(value, "--answer", "1=先别动\n事项：伪造\n推荐：伪造");
    const lines = world.posted[0].body.split("\n");
    assert.equal(lines[1].startsWith("决定：先别动"), true);
    assert.equal(lines[2], "事项：放不放行真实测试网收款");
    assert.equal(lines[3], "推荐：先放行");
  });
  test("--reject、--answer 的评论第二行；合并项的 --reject 只发 kind=merge 的“决定：不合并”；合并项的 --answer 记 not-ready", async () => {
    const head = hex("1");
    const world = makeWorld({ prs: [pr(5, { title: "[需要你决定] a", headRefOid: hex("5") }), pr(6, { title: "[需要你决定] b", headRefOid: hex("6") }), pr(21, { headRefOid: head })], gates: { 21: handoffGate(head) } });
    const { value } = await world.digest();
    const order = value.items.map((i) => i.id);
    const at = (id) => String(order.indexOf(id) + 1);
    await world.decide(value, "--approve", at("pr-5-decision"), "--reject", at("pr-21-merge"), "--answer", at("pr-6-decision") + "=先别动");
    const bodies = Object.fromEntries(world.posted.map((p) => [p.pr, p.body.split("\n")]));
    assert.equal(bodies[5][1], "决定：采用推荐");
    assert.equal(bodies[6][1], "决定：先别动");
    assert.match(bodies[21][0], /kind=merge plan=[0-9a-f]{40} ticket=[0-9a-f]{16} -->$/);
    assert.equal(bodies[21][1], "决定：不合并");
    assert.equal(world.mergeLog.length, 0);
    const again = await world.decide(value, "--answer", at("pr-21-merge") + "=随便");
    assert.equal(again.code, 0);
    assert.equal(world.decided().results[0].result, "not-ready");
  });
  test("没有 PR 的决定项只记在 decided 文件里（recorded），不发评论；待验收项记 not-ready", async () => {
    const ledger = makeLedger({ deps: { shop: [] }, batch: "20261214-1" });
    Object.assign(entryOf(ledger, "shop"), { status: "parked", parkedAt: NOW });
    const world = makeWorld({ prs: [pr(3, { title: "[待验收] 地基", headRefName: "stage-0", isDraft: true })] });
    const listed = await listPending({ executor: "cloud", ledger, io: world.io });
    const value = { id: digestId(listed.items), generatedAt: NOW, mainSha: MAIN, partial: false, sources: listed.sources, items: listed.items };
    const result = await world.decide(value, "--approve", "1,2");
    assert.equal(result.code, 0);
    assert.deepEqual(world.decided().results.map((r) => r.result).sort(), ["not-ready", "recorded"]);
    assert.equal(world.posted.length, 0);
  });
  test("合并项前置：恰好一次 merge-gate --pr <n> --as maintainer --expect-head <head> --expect-target <target>，再一次 merge-pr.sh <n> --as-maintainer --sha <头>；没有直接请求合并接口，也不调 review-record、release-preview、debt", async () => {
    const world = mergeWorld(gateAllow({ head: hex("1") }));
    const result = await run(world, "--approve", "1");
    assert.equal(result.code, 0);
    assert.deepEqual(world.gateLog, [["--pr", "21", "--as", "maintainer", "--expect-head", hex("1"), "--expect-target", TARGET]]);
    assert.deepEqual(world.mergeLog, [["21", "--as-maintainer", "--sha", hex("1")]]);
    assert.ok(!world.ghLog.some((args) => /pulls\/\d+\/merge|merge/.test(args.join(" ")) && args[0] === "api"));
    assert.equal(world.decided().results[0].result, "merged");
    const script = read(".ai/bin/approvals.mjs");
    assert.ok(!/review-record\.mjs\s+verify|debt\.mjs/.test(script.replace(/^\/\/.*$/gm, "")), "不再另算证据");
  });
  test("--as maintainer 给 deny head-changed 或 deny target-changed（目标在摘要之后前进了）→ stale，不调 merge-pr.sh", async () => {
    for (const reason of ["head-changed", "target-changed"]) {
      const world = mergeWorld(gateAllow({ head: hex("1") }));
      const fresh = (await world.digest()).value;
      world.gates[21].maintainer = gateDeny(reason);
      await world.decide(fresh, "--approve", "1");
      assert.equal(world.decided().results[0].result, "stale", reason);
      assert.equal(world.mergeLog.length, 0, reason);
    }
  });
  test("给 deny review-invalid、wait evidence-pending、deny debt-blocking → not-ready 且原因是它的 reason", async () => {
    for (const [answer, reason] of [[gateDeny("review-invalid"), "review-invalid"], [{ decision: "wait", reason: "evidence-pending" }, "evidence-pending"], [gateDeny("debt-blocking"), "debt-blocking"]]) {
      // 摘要时给 allow，decide 时变成别的：用同一个世界改答案。
      const world = mergeWorld(gateAllow({ head: hex("1") }));
      const fresh = (await world.digest()).value;
      world.gates[21].maintainer = answer;
      await world.decide(fresh, "--approve", "1");
      const entry = world.decided().results[0];
      assert.deepEqual([entry.result, entry.reason], ["not-ready", reason]);
      assert.equal(world.mergeLog.length, 0);
    }
  });
  test("给 deny approval-record-missing → not-ready 且打印生成记录的命令；deny maintainer-config-mixed → not-ready 且原因含“拆成”；deny approval-record-conflict → not-ready 且原因含“另开一个新 PR”", async () => {
    const world = mergeWorld(gateAllow({ head: hex("1") }));
    const fresh = (await world.digest()).value;
    world.gates[21].maintainer = gateDeny("approval-record-missing");
    const missing = await world.decide(fresh, "--approve", "1");
    assert.match(missing.text, /node \.github\/scripts\/release-preview\.mjs --pr 21 --print-approval/);
    assert.equal(world.decided().results[0].result, "not-ready");
    world.gates[21].maintainer = gateDeny("maintainer-config-mixed");
    await world.decide(fresh, "--approve", "1");
    assert.match(world.decided().results[0].reason, /拆成/);
    world.gates[21].maintainer = gateDeny("approval-record-conflict");
    await world.decide(fresh, "--approve", "1");
    assert.match(world.decided().results[0].reason, /另开一个新 PR/);
    assert.equal(world.mergeLog.length, 0);
  });
  test("只改 docs/tier.md 的 PR 得 allow（maintainer-config）→ 调用 merge-pr.sh", async () => {
    const head = hex("1");
    const world = makeWorld({
      prs: [pr(22, { headRefName: "chore/tier", baseRefName: "main", files: [{ path: "docs/tier.md" }], headRefOid: head })],
      gates: { 22: handoffGate(head, { classId: "maintainer-config" }, gateAllow({ head, classId: "maintainer-config" })) },
    });
    const { value } = await world.digest();
    assert.equal(value.items[0].letter, "M");
    await world.decide(value, "--approve", "1");
    assert.deepEqual(world.mergeLog, [["22", "--as-maintainer", "--sha", head]]);
  });
  test("可信副本里的脚本退出 2（太旧，不认识 --as）→ not-ready、不调 merge-pr.sh、提示去网页合并", async () => {
    const world = mergeWorld(gateAllow({ head: hex("1") }));
    const fresh = (await world.digest()).value;
    world.gates[21].maintainer = { noJson: true, status: 2 };
    const result = await world.decide(fresh, "--approve", "1");
    assert.equal(world.decided().results[0].result, "not-ready");
    assert.match(world.decided().results[0].reason, /太旧/);
    assert.match(result.text, /请在 GitHub 网页上核对后合并这个 PR/);
    assert.equal(world.mergeLog.length, 0);
  });
  test("merge-pr.sh 不存在（没有维护者模式）→ not-merged，提示去网页合并；退出 5 记 waiting 加原因；其余退出码记原样", async () => {
    const missing = mergeWorld(gateAllow({ head: hex("1") }), { mergePr: "missing" });
    const fresh = (await missing.digest()).value;
    const done = await missing.decide(fresh, "--approve", "1");
    assert.equal(missing.decided().results[0].result, "not-merged");
    assert.match(done.text, /请在 GitHub 网页上核对后合并这个 PR/);
    const waiting = mergeWorld(gateAllow({ head: hex("1") }), { mergePr: { status: 5, stdout: JSON.stringify({ reason: "lock-busy", next: "稍后重试" }) + "\n" } });
    await waiting.decide((await waiting.digest()).value, "--approve", "1");
    const w = waiting.decided().results[0];
    assert.deepEqual([w.result, w.reason, w.next], ["waiting", "lock-busy", "稍后重试"]);
    const failed = mergeWorld(gateAllow({ head: hex("1") }), { mergePr: { status: 6, stdout: JSON.stringify({ reason: "draft-not-ready", next: "先转就绪" }) + "\n" } });
    await failed.decide((await failed.digest()).value, "--approve", "1");
    const f = failed.decided().results[0];
    assert.deepEqual([f.result, f.reason, f.exit], ["failed", "draft-not-ready", 6]);
    const conflict = mergeWorld(gateAllow({ head: hex("1") }), { mergePr: { status: 1, stdout: JSON.stringify({ reason: "approval-record-conflict" }) + "\n" } });
    await conflict.decide((await conflict.digest()).value, "--approve", "1");
    assert.equal(conflict.decided().results[0].result, "not-ready");
  });
  test("摘要里 decidable: false 的项 → not-ready，一个子进程也不起（merge-gate、merge-pr 都没调）", async () => {
    const world = mergeWorld(gateDeny("evidence-pending", { head: hex("1") }));
    const { value } = await world.digest();
    assert.equal(value.items[0].decidable, false);
    world.gateLog.length = 0;
    await world.decide(value, "--approve", "1");
    const entry = world.decided().results[0];
    assert.deepEqual([entry.result, entry.reason], ["not-ready", "evidence-pending"]);
    assert.equal(world.gateLog.length, 0);
    assert.equal(world.mergeLog.length, 0);
  });
  test("第一项 not-ready、第二项照常合并（一项失败不影响其余）", async () => {
    const h1 = hex("1");
    const h2 = hex("2");
    const world = makeWorld({
      prs: [pr(21, { headRefOid: h1 }), pr(22, { headRefOid: h2 })],
      gates: { 21: handoffGate(h1, {}, { decision: "wait", reason: "evidence-pending", head: h1 }), 22: handoffGate(h2, {}, gateAllow({ head: h2 })) },
    });
    const { value } = await world.digest();
    await world.decide(value, "--approve", "1,2");
    const byId = Object.fromEntries(world.decided().results.map((r) => [r.id, r.result]));
    assert.deepEqual(byId, { "pr-22-merge": "merged", "pr-21-merge": "not-ready" });
    assert.deepEqual(world.mergeLog, [["22", "--as-maintainer", "--sha", h2]]);
  });
  test("下一步提示：云端写恢复用账本命令，本地写用同一个批次名续做", async () => {
    const world = makeWorld({ prs: [pr(5, { title: "[需要你决定] x" })] });
    const { value } = await world.digest();
    assert.match((await world.decide(value, "--approve", "1")).text, /用同一个批次名续做/);
    const cloud = makeWorld({ prs: [pr(5, { title: "[需要你决定] x" })] });
    mkdirIfMissing(join(cloud.dir, ".ai"));
    writeFileSync(join(cloud.dir, ".ai", "executor"), "cloud\n");
    const fresh = (await cloud.digest()).value;
    assert.match((await cloud.decide(fresh, "--approve", "1")).text, /ledger\.sh/);
  });
});

function mkdirIfMissing(path) {
  if (!existsSync(path)) execFileSync(process.execPath, ["-e", "require('node:fs').mkdirSync(process.argv[1], { recursive: true })", path]);
}

// ───────── read-decision ─────────

describe("read-decision", () => {
  const SHA = hex("5");
  const TICKET = ticketVersion(parseTicket(FULL_TICKET));
  const marker = (over = {}) => `<!-- maintainer-decision v1 repo=${over.repo ?? "o/r"} pr=${over.pr ?? 5} sha=${over.sha ?? SHA} item=pr-5-decision kind=decision plan=${over.plan ?? hex("d")}${over.noTicket ? "" : " ticket=" + (over.ticket ?? TICKET)} -->\n${over.line ?? "决定：采用推荐"}\n${over.snapshot ?? "事项：放不放行真实测试网收款\n推荐：先放行\n"}`;
  const comment = (login, body, at = "2026-12-14T08:00:00Z") => ({ user: { login }, body, created_at: at });
  const world = (comments, over = {}) => makeWorld({ prs: [pr(5, { headRefOid: SHA, body: FULL_TICKET })], comments: { 5: comments }, perms: { boss: "admin", bot: "write", ...over.perms }, ...over });
  const read = async (w) => {
    w.out.length = 0;
    const code = await main(["read-decision", "--pr", "5", "--json"], w.io);
    return { code, value: w.out.length ? JSON.parse(w.out.join("\n")) : null };
  };
  test("管理员作者、提交号相符、计划没变 → 退出 0、result adopted；字段齐", async () => {
    const result = await read(world([comment("boss", marker())]));
    assert.equal(result.code, 0);
    assert.deepEqual(result.value, { result: "adopted", decision: "采用推荐", item: "pr-5-decision", kind: "decision", decidedAt: "2026-12-14T08:00:00Z", sha: SHA, plan: hex("d"), planChanged: false, approved: { matter: "放不放行真实测试网收款", recommendation: "先放行", ticket: TICKET } });
  });
  test("不做 → rejected；自定文字 → answered；合并项的不合并 → rejected", async () => {
    assert.equal((await read(world([comment("boss", marker({ line: "决定：不做，按'暂缓时继续项'继续" }))]))).value.result, "rejected");
    assert.equal((await read(world([comment("boss", marker({ line: "决定：不合并" }))]))).value.result, "rejected");
    const answered = (await read(world([comment("boss", marker({ line: "决定：先观察两天" }))]))).value;
    assert.deepEqual([answered.result, answered.decision], ["answered", "先观察两天"]);
  });
  test("作者只有 Write → 退出 1、result none；管理员写的但标记里的 repo 不同或 pr 不同 → 退出 1；没有评论 → 退出 1", async () => {
    assert.deepEqual([(await read(world([comment("bot", marker())]))).code, (await read(world([comment("boss", marker({ repo: "evil/r" }))]))).code,
      (await read(world([comment("boss", marker({ pr: 6 }))]))).code, (await read(world([]))).code], [1, 1, 1, 1]);
    assert.equal((await read(world([comment("bot", marker())]))).value.result, "none");
  });
  test("非管理员伪造的更晚的评论盖不掉管理员更早的决定；最新的管理员决定优先", async () => {
    const result = await read(world([comment("boss", marker({ line: "决定：不做，按'暂缓时继续项'继续" }), "2026-12-14T07:00:00Z"), comment("bot", marker(), "2026-12-14T08:00:00Z")]));
    assert.equal(result.value.result, "rejected");
    const later = await read(world([comment("boss", marker({ line: "决定：不合并" }), "2026-12-14T07:00:00Z"), comment("boss", marker(), "2026-12-14T08:00:00Z")]));
    assert.equal(later.value.result, "adopted");
  });
  test("提交号不符（PR 在决定之后变了）→ 退出 3、result stale、staleReason head-changed", async () => {
    const w = world([comment("boss", marker())]);
    w.heads[5] = hex("e");
    const result = await read(w);
    assert.deepEqual([result.code, result.value.result, result.value.staleReason], [3, "stale", "head-changed"]);
  });
  test("PR 头不变、正文里的人工单变了（推荐被改成别的）→ 退出 3、result stale、staleReason ticket-changed，approved 仍是决定时的快照；正文只改了人工单之外的文字 → 仍退出 0", async () => {
    const w = world([comment("boss", marker())]);
    w.bodies[5] = FULL_TICKET.replace("- 推荐：先放行", "- 推荐：直接放行，不用等审计");
    const changed = await read(w);
    assert.deepEqual([changed.code, changed.value.result, changed.value.staleReason], [3, "stale", "ticket-changed"]);
    assert.equal(changed.value.approved.recommendation, "先放行");
    w.bodies[5] = "改了说明文字\n\n" + FULL_TICKET;
    assert.equal((await read(w)).code, 0);
  });
  test("决定评论里的快照与人工单版本：缺 ticket= 的标记、缺事项或推荐行的评论都不算可信的决定（退出 1）", async () => {
    assert.equal((await read(world([comment("boss", marker({ noTicket: true }))]))).code, 1);
    assert.equal((await read(world([comment("boss", marker({ snapshot: "" }))]))).code, 1);
    assert.equal((await read(world([comment("boss", marker({ snapshot: "事项：只有事项\n" }))]))).code, 1);
    assert.equal((await read(world([comment("boss", marker({ ticket: "xyz" }))]))).code, 1);
  });
  test("从 decide 发出的评论读回：返回值 approved 就是摘要里的事项与推荐；PR 正文之后被改，read-decision 不再放行", async () => {
    const w = makeWorld({ prs: [pr(5, { title: "[需要你决定] x", headRefOid: SHA, body: FULL_TICKET })], perms: { boss: "admin" } });
    const { value } = await w.digest();
    await w.decide(value, "--approve", "1");
    w.comments[5] = [comment("boss", w.posted[0].body)];
    const ok = await read(w);
    assert.deepEqual([ok.code, ok.value.result, ok.value.approved.matter, ok.value.approved.recommendation], [0, "adopted", "放不放行真实测试网收款", "先放行"]);
    w.bodies[5] = FULL_TICKET.replace("- 推荐：先放行", "- 推荐：把收款地址换成主网地址");
    const after = await read(w);
    assert.deepEqual([after.code, after.value.result, after.value.staleReason], [3, "stale", "ticket-changed"]);
  });
  test("plan 之后计划或配置改过（git diff 非空）→ 退出 4、planChanged: true，result 照填；git diff 出错也按改过算", async () => {
    const changed = await read(world([comment("boss", marker())], { planDiff: "docs/modules.json\n" }));
    assert.deepEqual([changed.code, changed.value.result, changed.value.planChanged], [4, "adopted", true]);
    const w = world([comment("boss", marker())]);
    const original = w.io.git;
    w.io.git = (args) => { if (args[0] === "diff") throw new Error("bad object"); return original(args); };
    assert.equal((await read(w)).code, 4);
  });
  test("diff 只问这五处：docs/plan.md、docs/modules.json、docs/tier.md、docs/ops/authorizations.md、e2e/acceptance/；以 plan 为起点、origin/main 为终点", async () => {
    const w = world([comment("boss", marker())]);
    const seen = [];
    const original = w.io.git;
    w.io.git = (args) => { if (args[0] === "diff") seen.push(args); return original(args); };
    await read(w);
    assert.deepEqual(seen[0], ["diff", "--name-only", hex("d"), "origin/main", "--", "docs/plan.md", "docs/modules.json", "docs/tier.md", "docs/ops/authorizations.md", "e2e/acceptance/"]);
    assert.equal(readDecision.length, 1);
  });
  test("不带 --json 打印决定文字；用法错误退出 2", async () => {
    const w = world([comment("boss", marker())]);
    assert.equal(await main(["read-decision", "--pr", "5"], w.io), 0);
    assert.match(w.out.join("\n"), /^采用推荐｜事项：放不放行真实测试网收款；采用的推荐：先放行（决定于 2026-12-14T08:00:00Z，计划提交 ddddddd，人工单版本 [0-9a-f]{8}）$/);
    w.bodies[5] = FULL_TICKET.replace("- 推荐：先放行", "- 推荐：改了");
    w.out.length = 0;
    assert.equal(await main(["read-decision", "--pr", "5"], w.io), 3);
    assert.match(w.out.join("\n"), /PR 正文里的人工单已改，决定作废/);
    w.bodies[5] = FULL_TICKET;
    assert.equal(await main(["read-decision"], w.io), 2);
    assert.equal(await main(["read-decision", "--pr", "x"], w.io), 2);
    assert.equal(await main(["nope"], w.io), 2);
  });
});

// ───────── 窗口提醒 ─────────

describe("maybeNotifyDigest", () => {
  const harness = (env, items = []) => {
    const calls = { list: 0, notify: [], save: 0 };
    const ledger = { notices: {} };
    const services = {
      env, now: "2026-12-14T05:10:00.000Z", save: () => { calls.save++; },
      notifyOnce: (l, key, event, text) => { calls.notify.push({ key, event, text }); l.notices[key] = { status: "sent" }; },
      listItems: async () => { calls.list++; return { items }; },
    };
    return { calls, ledger, services };
  };
  const item = (letter, ticket = {}) => ({ type: "decision", letter, ticket: { 最迟决定时间: "无", ...ticket } });
  test("没设窗口、窗口写错、当前小时不在窗口里 → 不调用 listItems", async () => {
    for (const env of [{}, { CEZ_APPROVAL_WINDOWS: "" }, { CEZ_APPROVAL_WINDOWS: "5,25" }, { CEZ_APPROVAL_WINDOWS: "01,12" }]) {
      const h = harness(env, [item("B")]);
      await maybeNotifyDigest(h.ledger, h.services);
      assert.equal(h.calls.list, 0, JSON.stringify(env));
    }
  });
  test("同一窗口只调一次（没有事项也记键 empty）；没有事项不发通知", async () => {
    const h = harness({ CEZ_APPROVAL_WINDOWS: "01,05,12" }, []);
    await maybeNotifyDigest(h.ledger, h.services);
    await maybeNotifyDigest(h.ledger, h.services);
    assert.equal(h.calls.list, 1);
    assert.equal(h.calls.notify.length, 0);
    assert.equal(h.ledger.notices["digest-2026-12-14-05"].status, "empty");
    assert.equal(h.calls.save, 1);
  });
  test("有事项 → 发一条 digest 通知：数量、类别分布、最早到期，至多 500 字；同一窗口不重发；待验收不计", async () => {
    const h = harness({ CEZ_APPROVAL_WINDOWS: "05" }, [item("M", { 最迟决定时间: "2026-12-14 12:00 UTC" }), item("B"), item("B", { 最迟决定时间: "2026-12-14 09:00 UTC" }), { type: "acceptance", letter: "B", ticket: { 最迟决定时间: "无" } }]);
    await maybeNotifyDigest(h.ledger, h.services);
    await maybeNotifyDigest(h.ledger, h.services);
    assert.equal(h.calls.notify.length, 1);
    const [sent] = h.calls.notify;
    assert.deepEqual([sent.key, sent.event], ["digest-2026-12-14-05", "digest"]);
    assert.match(sent.text, /^待你决定 3 项（M 1、R 0、B 2、C 0、D 0、A 0），最早到期 2026-12-14 09:00 UTC。在你的电脑上运行 node \.ai\/bin\/approvals\.mjs digest 查看并批量决定。$/);
    assert.ok(sent.text.length <= 500);
  });
});

// ───────── 可信副本 ─────────

describe("可信副本：判定脚本只从 origin/main 导出的副本里运行", () => {
  const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const stub = (from, marker) => [
    "import { writeFileSync } from 'node:fs';",
    marker ? `writeFileSync(${JSON.stringify(marker)}, 'ran');` : "",
    "if (process.argv.includes('--self-check')) { console.log('merge-gate self-check ok'); process.exit(0); }",
    `console.log(JSON.stringify({ decision: 'deny', reason: 'from-${from}', args: process.argv.slice(2) }));`,
  ].join("\n");
  test("工作树里放一个总是 allow 的假 merge-gate.mjs，断言没被调用；运行的是 origin/main 导出的那份，退出后临时目录删掉", () => {
    const origin = makeFixtureDir("approvals-origin-" + ++counter);
    const work = makeFixtureDir("approvals-work-" + ++counter);
    dirs.push(origin, work);
    git(origin, "init", "-q", "-b", "main");
    execFileSync(process.execPath, ["-e", "const fs=require('node:fs');fs.mkdirSync(process.argv[1]+'/.github/scripts',{recursive:true});fs.mkdirSync(process.argv[1]+'/.ai/bin',{recursive:true});fs.writeFileSync(process.argv[1]+'/.github/scripts/merge-gate.mjs',process.argv[2]);fs.writeFileSync(process.argv[1]+'/.ai/bin/x.mjs','//x\\n')", origin, stub("trusted", null)]);
    git(origin, "add", "-A");
    git(origin, "commit", "-q", "-m", "origin");
    execFileSync("git", ["clone", "-q", origin, work], { stdio: "ignore" });
    const marker = join(work, "WORKTREE-RAN");
    writeFileSync(join(work, ".github", "scripts", "merge-gate.mjs"), stub("worktree", marker));
    const io = openApprovalsIo(work);
    const result = io.runGate(["--pr", "1"]);
    const parsed = JSON.parse(result.stdout.trim());
    assert.equal(parsed.reason, "from-trusted");
    assert.deepEqual(parsed.args, ["--pr", "1"]);
    assert.ok(!existsSync(marker), "工作树里的版本没被运行");
    const dirsInGit = readdirSync(join(work, ".git")).filter((name) => name.startsWith("trusted-"));
    assert.equal(dirsInGit.length, 1);
    io.close();
    assert.equal(readdirSync(join(work, ".git")).filter((name) => name.startsWith("trusted-")).length, 0);
  });
  test("可信副本自检不过（origin/main 上没有 merge-gate.mjs 的自检）→ 抛错，临时目录删干净", () => {
    const origin = makeFixtureDir("approvals-origin-" + ++counter);
    const work = makeFixtureDir("approvals-work-" + ++counter);
    dirs.push(origin, work);
    git(origin, "init", "-q", "-b", "main");
    execFileSync(process.execPath, ["-e", "const fs=require('node:fs');fs.mkdirSync(process.argv[1]+'/.github/scripts',{recursive:true});fs.mkdirSync(process.argv[1]+'/.ai/bin',{recursive:true});fs.writeFileSync(process.argv[1]+'/.github/scripts/merge-gate.mjs','process.exit(1)\\n');fs.writeFileSync(process.argv[1]+'/.ai/bin/x.mjs','//x\\n')", origin]);
    git(origin, "add", "-A");
    git(origin, "commit", "-q", "-m", "origin");
    execFileSync("git", ["clone", "-q", origin, work], { stdio: "ignore" });
    const io = openApprovalsIo(work);
    assert.throws(() => io.runGate(["--pr", "1"]), /trusted-self-check/);
    assert.equal(readdirSync(join(work, ".git")).filter((name) => name.startsWith("trusted-")).length, 0);
  });
  test("主副本：toplevel 以 /local/run 结尾时去掉这一段；否则取 worktree list 的第一条", () => {
    const io = { git: (args) => (args[0] === "rev-parse" ? "/home/a/project/local/run\n" : "worktree /home/a/project\nHEAD abc\n\nworktree /home/a/project/local/run\n") };
    assert.equal(mainCopyOf(io), "/home/a/project");
    const other = { git: (args) => (args[0] === "rev-parse" ? "/work/x\n" : "worktree /main/copy\nHEAD abc\n\nworktree /work/x\n") };
    assert.equal(mainCopyOf(other), "/main/copy");
  });
});

// ───────── 端到端超时预算 ─────────

describe("合并判定的端到端超时：外层不小于内层全量核验加余量；超时不静默跳过", () => {
  const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  // 缩小倍数：真实预算 15 分钟 → 4.5 秒；旧的外层 120 秒 → 0.6 秒。
  const SCALE = 200;
  // 带"可信副本"的真实仓库：origin/main 上的 merge-gate.mjs 是一个睡 sleepMs 毫秒后才答复的替身；默认判定 deny/maintainer，--as maintainer 给 allow。
  function realWorld(sleepMs) {
    const origin = makeFixtureDir("approvals-origin-" + ++counter);
    const work = makeFixtureDir("approvals-work-" + ++counter);
    dirs.push(origin, work);
    git(origin, "init", "-q", "-b", "main");
    mkdirSync(join(origin, ".github", "scripts"), { recursive: true });
    mkdirSync(join(origin, ".ai", "bin"), { recursive: true });
    writeFileSync(join(origin, ".ai", "bin", "x.mjs"), "//x\n");
    writeFileSync(join(origin, ".github", "scripts", "merge-gate.mjs"), [
      "if (process.argv.includes('--self-check')) { console.log('merge-gate self-check ok'); process.exit(0); }",
      `const maintainer = process.argv.includes('--as');`,
      `setTimeout(() => console.log(JSON.stringify({ decision: maintainer ? 'allow' : 'deny', reason: maintainer ? 'ok' : 'maintainer-required', classId: 'main-maintenance', head: '${hex("1")}', target: '${TARGET}', handoff: maintainer ? null : 'maintainer' })), ${sleepMs});`,
    ].join("\n"));
    git(origin, "add", "-A");
    git(origin, "commit", "-q", "-m", "origin");
    execFileSync("git", ["clone", "-q", origin, work], { stdio: "ignore" });
    const out = [];
    const io = openApprovalsIo(work, {
      timeScale: SCALE, home: join(work, "home"), env: {}, now: () => NOW,
      gh: (args) => (args[0] === "pr" && args[1] === "list" ? { status: 0, stdout: JSON.stringify([pr(7, { headRefOid: hex("1"), files: [{ path: ".github/workflows/ci.yml" }] })]), stderr: "" } : { status: 1, stdout: "", stderr: "unexpected" }),
      print: (line) => out.push(line),
    });
    return { io, out };
  }
  test("外层限时 ≥ 内层全量核验 + 余量，且远大于旧的 120 秒；共享常量一处定义，merge-gate.mjs 与 approvals.mjs 都从它取", () => {
    const io = openApprovalsIo(makeFixtureDir("approvals-budget-" + ++counter));
    dirs.push(io.root);
    assert.ok(GATE_END_TO_END_TIMEOUT_MS >= GATE_DEBT_FULL_TIMEOUT_MS + GATE_OUTER_MARGIN_MS);
    assert.ok(GATE_OUTER_MARGIN_MS > 0);
    assert.equal(io.gateTimeoutMs, GATE_END_TO_END_TIMEOUT_MS);
    assert.ok(io.gateTimeoutMs >= GATE_DEBT_FULL_TIMEOUT_MS + GATE_OUTER_MARGIN_MS);
    assert.ok(io.gateTimeoutMs > 120000);
    assert.match(read(".ai/bin/approvals.mjs"), /timeout: io\.gateTimeoutMs/);
    assert.ok(!/timeout: 120000, maxBuffer: 64/.test(read(".ai/bin/approvals.mjs").split("export function openApprovalsIo")[1] ?? ""));
  });
  test("真实审批调用链：判定在旧外层限时（缩小后 0.6 秒）之后才返回，digest 仍拿到判定结果，合并项可决定", async () => {
    const { io, out } = realWorld(1500);
    try {
      assert.equal(io.gateTimeoutMs, Math.round(GATE_END_TO_END_TIMEOUT_MS / SCALE));
      assert.ok(io.gateTimeoutMs > 1500 + 600, "缩小后的外层限时容得下替身的睡眠");
      assert.ok(Math.round(120000 / SCALE) < 1500, "替身睡得比旧外层限时久");
      assert.equal(await main(["digest", "--json"], io), 0);
      const value = JSON.parse(out.join("\n"));
      assert.equal(value.items.length, 1);
      assert.deepEqual([value.items[0].pr, value.items[0].type, value.items[0].decidable, value.items[0].notReady], [7, "merge", true, null]);
    } finally {
      io.close();
    }
  });
  test("真实审批调用链：判定超过外层限时没返回 → digest 不跳过，列为“判定超时，暂不可决定”（含 PR 编号），不进可决定；decide 对它给 not-ready", async () => {
    const { io, out } = realWorld(60000);
    try {
      assert.equal(await main(["digest"], io), 0);
      const lines = out.join("\n").split("\n");
      const line = lines.find((text) => text.includes("判定超时"));
      assert.ok(line, "有“判定超时”的一行：\n" + lines.join("\n"));
      assert.match(line, /PR #7/);
      assert.match(line, /暂不可决定/);
      assert.ok(!line.includes("｜可决定"));
      assert.match(lines[1], /共 1 项/);
    } finally {
      io.close();
    }
  });
  test("假判定：默认判定超时 → 该 PR 进摘要且不可决定；--as maintainer 那一步超时 → 同样列为判定超时；decide 不合并", async () => {
    const head = hex("5");
    const timedFirst = makeWorld({ prs: [pr(5, { headRefOid: head })], gates: { 5: { def: { timedOut: true }, maintainer: gateAllow({ head }) } } });
    const first = (await timedFirst.digest()).value.items;
    assert.deepEqual(first.map((item) => [item.pr, item.type, item.decidable, item.notReady]), [[5, "merge", false, "gate-timeout"]]);
    assert.match(renderDigest({ id: "x", generatedAt: NOW, items: first, partial: false }), /PR #5.*判定超时，暂不可决定/);
    const timedSecond = makeWorld({ prs: [pr(6, { headRefOid: hex("6") })], gates: { 6: { def: gateDeny("maintainer-required", { head: hex("6") }), maintainer: { timedOut: true } } } });
    const second = (await timedSecond.digest()).value.items;
    assert.deepEqual(second.map((item) => [item.pr, item.decidable, item.notReady]), [[6, false, "gate-timeout"]]);
    assert.match(renderDigest({ id: "x", generatedAt: NOW, items: second, partial: false }), /判定超时，暂不可决定/);
    const decided = await timedFirst.decide({ ...(await timedFirst.digest()).value }, "--approve", "1");
    assert.equal(timedFirst.mergeLog.length, 0);
    assert.match(decided.text + decided.err, /判定超时|not-ready|未执行|暂不/);
  });
});

// ───────── 接线文字 ─────────

describe("接线：delivery.sh、两张图、目标文件、提交服务、静态约束", () => {
  test("delivery.sh 的 body) 分支含 ## 人工单 与 head -n 40，不含 head -c；只对 needs-human 追加", () => {
    const text = read(".ai/bin/delivery.sh");
    const at = text.indexOf("  body)");
    const branch = text.slice(at, text.indexOf("\n  log)", at));
    assert.ok(branch.includes("## 人工单"));
    assert.ok(branch.includes("head -n 40"));
    assert.ok(!text.includes("head -c"));
    assert.ok(branch.includes('"$value" == needs-human && -f "$note"'));
    assert.ok(branch.indexOf("head -n 40") < branch.indexOf("gh pr edit"), "先追加正文，再调用 gh pr edit");
  });
  test("云端两张图的 writeup 提示词、本地 common.md 第七节都要求末尾加“## 人工单”八行", { skip: !existsSync(new URL(".ai/cezar/workflows/module-delivery.yaml", aiRoot)) ? "本地定型件没有云端图" : false }, () => {
    for (const file of [".ai/cezar/workflows/module-delivery.yaml", ".ai/cezar/workflows/foundation-delivery.yaml"]) {
      const text = read(file);
      assert.equal(text.split("headed exactly '## 人工单'").length - 1, 1, file);
      assert.ok(text.includes("类别、待决定事项、推荐、证据、最迟决定时间、暂缓时继续项、恢复条件、撤销办法 (format in docs/workflow-manual.md 3.5.4)"), file);
    }
  });
  test("本地目标文件 common.md 第七节第 2 步加了人工单一句", { skip: !existsSync(new URL(".ai/goals/common.md", aiRoot)) ? "云端定型件没有本地目标文件" : false }, () => {
    assert.equal(read(".ai/goals/common.md").split('另在说明文件末尾加"## 人工单"一节，八行照手册 3.5.4 的格式写。').length - 1, 1);
  });
  test("提交服务：导入 approvals.mjs，在主循环通知之后调用 maybeNotifyDigest，listItems 经 openApprovalsIo(repo)，用完关闭", { skip: !existsSync(new URL(".ai/bin/submit-modules.mjs", aiRoot)) ? "本地定型件没有提交服务" : false }, () => {
    const text = read(".ai/bin/submit-modules.mjs");
    assert.ok(text.includes("import { maybeNotifyDigest, listPending, openApprovalsIo } from './approvals.mjs';"));
    assert.ok(text.indexOf("maybeNotifyDigest(ledger") > text.indexOf("集成红灯是基础设施类"));
    assert.ok(text.includes("openApprovalsIo(repo)") && text.includes("io.close()"));
    assert.ok(text.includes("}).catch(() => {});") || text.includes("} }).catch(() => {});"));
  });
  test("approvals.mjs 没有对合并接口的直接请求（pulls/<n>/merge、pulls/${）；导入无副作用", () => {
    const text = read(".ai/bin/approvals.mjs");
    assert.ok(!text.includes("pulls/<n>/merge") && !text.includes("pulls/${"));
    assert.ok(!/gh[^\n]*\bmerge\b/.test(text.split("\n").filter((line) => !line.trim().startsWith("//")).join("\n").replace(/merge-pr|merge-gate|merge 项|merge"/g, "")), "不调用 gh pr merge");
    assert.equal(typeof main, "function");
  });
  test("手册：3.5.4 两块各有人工单与预审摘要两条，云端另有审批窗口，旧的“双向与按钮”条被换掉；F2 动作 1 与 3.10 提到 approvals.mjs", () => {
    const manual = read("docs/workflow-manual.md");
    // 模板里云端、本地两块都在（每条两处）；定型后只剩所选的一块（每条一处）；审批窗口只在云端块。
    const unset = manual.includes("<!--@cloud-->");
    const executor = unset ? null : existsSync(new URL(".ai/executor", aiRoot)) ? read(".ai/executor").trim() : null;
    const per = unset ? 2 : 1;
    const both = (needle) => manual.split(needle).length - 1;
    assert.equal(both("- **人工单：**"), per);
    assert.equal(both("- **预审摘要与批量决定：**"), per);
    assert.equal(both("CEZ_APPROVAL_WINDOWS"), unset || executor === "cloud" ? 1 : 0);
    assert.equal(both("后续增强）双向与按钮"), 0);
    assert.equal(both("极简、标准档改豁免文件的 PR 不在其中"), per);
    assert.ok(both("approvals.mjs digest") >= 2);
    assert.ok(manual.includes("`review-run.mjs`、`status.mjs`、`debt.mjs`、`approvals.mjs`"));
    assert.equal(both("有搁置或要你合的 PR 时，先运行 `node .ai/bin/approvals.mjs digest` 看预审摘要，再按 3.5.4 批量决定。"), per);
  });
  test("strict-review.md 里没有“不再要你合”的旧说法", () => {
    assert.equal(read(".ai/prompts/strict-review.md").split("不再要你合").length - 1, 0);
  });
});

// ───────── 内层先超时、外层正常返回：判定不可用不能让 PR 从摘要里消失 ─────────

describe("判定核验不可用（债务门内层超时等）：外层正常返回 deny、handoff 为空，digest 仍列为暂不可决定", () => {
  const nullHandoff = (reason) => gateDeny(reason, { handoff: null, classId: "release" });
  test("债务门内层先超时：判定返回 deny debt-gate-unavailable、handoff 空 → digest 有这个 PR 的“判定核验不可用”一行，含编号、头、原因；不可决定；decide 不合并、不再调判定", async () => {
    const head = hex("7");
    const world = makeWorld({ prs: [pr(31, { headRefOid: head })], gates: { 31: { def: nullHandoff("debt-gate-unavailable"), maintainer: gateAllow({ head }) } } });
    const { value } = await world.digest();
    assert.deepEqual(value.items.map((item) => [item.pr, item.type, item.decidable, item.notReady, item.reason]), [[31, "merge", false, "gate-unavailable", "debt-gate-unavailable"]]);
    const line = renderDigest({ id: "x", generatedAt: NOW, items: value.items, partial: false }).split("\n").find((text) => text.includes("PR #31"));
    assert.ok(line, "有 PR #31 的一行");
    assert.match(line, new RegExp("@" + head.slice(0, 7)));
    assert.match(line, /判定核验不可用：debt-gate-unavailable，稍后重跑 digest/);
    assert.ok(!line.includes("｜可决定"));
    assert.equal(world.gateLog.length, 1, "只有默认判定那一次，没有再调 --as maintainer");
    world.gateLog.length = 0;
    await world.decide(value, "--approve", "1");
    assert.equal(world.mergeLog.length, 0);
    assert.equal(world.gateLog.length, 0);
    const entry = world.decided().results[0];
    assert.equal(entry.result, "not-ready");
    assert.match(entry.reason, /判定核验不可用.*debt-gate-unavailable/);
  });
  test("同类原因（必需检查读不到、档位读不到、判定内部出错）同样列出；清单与 merge-gate.mjs 里这几个原因一致", async () => {
    const gateSource = readFileSync(new URL("../merge-gate.mjs", import.meta.url), "utf8");
    for (const reason of GATE_UNAVAILABLE_REASONS) {
      assert.ok(gateSource.includes('"' + reason + '"'), reason + " 是 merge-gate.mjs 里真有的原因");
      const world = makeWorld({ prs: [pr(32, { headRefOid: hex("8") })], gates: { 32: { def: nullHandoff(reason), maintainer: gateAllow({ head: hex("8") }) } } });
      const { value } = await world.digest();
      assert.deepEqual(value.items.map((item) => [item.pr, item.notReady, item.reason]), [[32, "gate-unavailable", reason]], reason);
    }
    assert.deepEqual([...GATE_UNAVAILABLE_REASONS].sort(), ["debt-gate-unavailable", "gate-error", "required-checks-unavailable", "tier-unavailable"]);
  });
  test("对照：handoff 为空、本就该静默的明确结论（已关闭、头变了、要作者修、债务有阻断……）仍不进摘要", async () => {
    const silent = [
      "pr-not-open", "head-changed", "target-changed", "behind", "merge-conflict", "unclassified", "ordinary-path", "review-invalid", "evidence-missing", "bad-migration",
      "debt-blocking", "debt-ledger-missing", "debt-ledger-stale", "release-check", "maintainer-config-mixed", "approval-record-missing", "approval-record-conflict",
    ];
    for (const reason of silent) {
      const world = makeWorld({ prs: [pr(33, { headRefOid: hex("9") })], gates: { 33: { def: nullHandoff(reason), maintainer: gateAllow({ head: hex("9") }) } } });
      const { value } = await world.digest();
      assert.deepEqual(value.items, [], reason + " 静默过滤");
    }
    const waiting = makeWorld({ prs: [pr(34)], gates: { 34: { def: { decision: "wait", reason: "evidence-pending", handoff: null } } } });
    assert.deepEqual((await waiting.digest()).value.items, []);
  });
  test("真实审批调用链：可信副本里的 merge-gate 直接输出 deny debt-gate-unavailable（内层超时、外层正常返回）→ digest 含该 PR 的不可决定行", async () => {
    const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    const origin = makeFixtureDir("approvals-unavail-origin-" + ++counter);
    const work = makeFixtureDir("approvals-unavail-work-" + ++counter);
    dirs.push(origin, work);
    git(origin, "init", "-q", "-b", "main");
    mkdirSync(join(origin, ".github", "scripts"), { recursive: true });
    mkdirSync(join(origin, ".ai", "bin"), { recursive: true });
    writeFileSync(join(origin, ".ai", "bin", "x.mjs"), "//x\n");
    writeFileSync(join(origin, ".github", "scripts", "merge-gate.mjs"), [
      "if (process.argv.includes('--self-check')) { console.log('merge-gate self-check ok'); process.exit(0); }",
      `console.log(JSON.stringify({ decision: 'deny', reason: 'debt-gate-unavailable', classId: null, head: '${hex("1")}', target: '${TARGET}', handoff: null }));`,
      "process.exit(1);",
    ].join("\n"));
    git(origin, "add", "-A");
    git(origin, "commit", "-q", "-m", "origin");
    execFileSync("git", ["clone", "-q", origin, work], { stdio: "ignore" });
    const out = [];
    const io = openApprovalsIo(work, {
      home: join(work, "home"), env: {}, now: () => NOW,
      gh: (args) => (args[0] === "pr" && args[1] === "list" ? { status: 0, stdout: JSON.stringify([pr(7, { headRefOid: hex("1"), files: [{ path: ".github/workflows/ci.yml" }] })]), stderr: "" } : { status: 1, stdout: "", stderr: "unexpected" }),
      print: (line) => out.push(line),
    });
    try {
      assert.equal(await main(["digest"], io), 0);
      const lines = out.join("\n").split("\n");
      const line = lines.find((text) => text.includes("判定核验不可用"));
      assert.ok(line, "有“判定核验不可用”的一行：\n" + lines.join("\n"));
      assert.match(line, /PR #7/);
      assert.match(line, /debt-gate-unavailable/);
      assert.ok(!line.includes("｜可决定"));
      assert.match(lines[1], /共 1 项/);
    } finally {
      io.close();
    }
  });
});

// ───────── decide → 合并入口的交接 ─────────

describe("decide 把终端交给合并入口：不接管道、按共享预算限时、超时不当作已合并；终端检查不放松", () => {
  const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const approvalsUrl = pathToFileURL(new URL("../../../.ai/bin/approvals.mjs", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")).href;
  // 假合并入口：标准输入或输出是管道（旧写法接了管道）就拒绝；否则成功。FAKE_MODE=sleep 时睡着不返回。结果行同时写进 MERGE_PR_RESULT_FILE（与真实 merge-pr.sh 一致）。
  const FAKE = [
    "#!/usr/bin/env bash",
    'if [[ ${FAKE_MODE:-} == sleep ]]; then exec sleep 20; fi',
    "reason=ok rc=0",
    "if [[ -p /dev/stdin || -p /dev/stdout ]]; then reason=stdio-is-pipe rc=6; fi",
    `json="{\\"result\\":\\"merged\\",\\"reason\\":\\"$reason\\"}"`,
    'printf "%s\\n" "$json"',
    'if [[ -n ${MERGE_PR_RESULT_FILE:-} ]]; then printf "%s\\n" "$json" >> "$MERGE_PR_RESULT_FILE"; fi',
    'printf "%s\\n" "$*" > "$(dirname "$0")/argv.txt"',
    "exit $rc",
  ].join("\n") + "\n";
  // 在子进程里调 io.runMergePr：子进程的标准输入、输出是文件（不是管道），模拟维护者终端被原样继承；结果写进文件。
  function handoff({ mode = "", timeScale = 1 } = {}) {
    const work = makeFixtureDir("approvals-handoff-" + ++counter);
    dirs.push(work);
    git(work, "init", "-q", "-b", "main");
    mkdirSync(join(work, ".ai", "bin"), { recursive: true });
    writeFileSync(join(work, ".ai", "bin", "merge-pr.sh"), FAKE);
    const runner = join(work, "runner.mjs");
    writeFileSync(runner, [
      'import { writeFileSync } from "node:fs";',
      `import { openApprovalsIo } from ${JSON.stringify(approvalsUrl)};`,
      `const io = openApprovalsIo(${JSON.stringify(work)}, { timeScale: ${timeScale}, tmpDir: ${JSON.stringify(work)} });`,
      `const result = io.runMergePr(["21", "--as-maintainer", "--sha", ${JSON.stringify(hex("1"))}]);`,
      `writeFileSync(${JSON.stringify(join(work, "result.json"))}, JSON.stringify({ ...result, mergeTimeoutMs: io.mergeTimeoutMs }));`,
    ].join("\n"));
    const inFd = openSync(join(work, "stdin.txt"), "w+");
    const outFd = openSync(join(work, "stdout.txt"), "w+");
    try {
      const child = spawnSync(process.execPath, [runner], { cwd: work, stdio: [inFd, outFd, "inherit"], env: { ...process.env, ...(mode ? { FAKE_MODE: mode } : {}) }, timeout: 60000 });
      assert.equal(child.status, 0, String(child.error ?? ""));
    } finally {
      closeSync(inFd);
      closeSync(outFd);
    }
    return { result: JSON.parse(readFileSync(join(work, "result.json"), "utf8")), shown: readFileSync(join(work, "stdout.txt"), "utf8"), argv: existsSync(join(work, ".ai", "bin", "argv.txt")) ? readFileSync(join(work, ".ai", "bin", "argv.txt"), "utf8").trim() : null };
  }
  test("真实进程接线：合并入口的标准输入、输出收到的是继承来的终端（不是管道）；退出码 0，结果行经 MERGE_PR_RESULT_FILE 取回，参数原样", () => {
    const { result, shown, argv } = handoff();
    assert.equal(result.status, 0, JSON.stringify(result));
    assert.equal(result.timedOut, false);
    assert.equal(JSON.parse(result.stdout.trim().split("\n").pop()).reason, "ok");
    assert.match(shown, /"reason":"ok"/, "合并入口的输出直接到了继承来的标准输出（维护者看得到）");
    assert.equal(argv, "21 --as-maintainer --sha " + hex("1"));
  });
  test("合并入口超过外层限时 → timedOut 真，不是 status 0；预算 = 两次判定各一份加余量，缩小后也容不下 20 秒的睡眠", () => {
    const { result } = handoff({ mode: "sleep", timeScale: 1400 });
    assert.equal(result.timedOut, true);
    assert.notEqual(result.status, 0);
    assert.equal(result.mergeTimeoutMs, Math.round(GATE_MERGE_ENTRY_TIMEOUT_MS / 1400));
  });
  test("合并入口限时 ≥ 两次判定（默认判定 + 维护者判定，各带全量核验）+ 余量，用共享常量，不再是固定 600 秒", () => {
    const io = openApprovalsIo(makeFixtureDir("approvals-merge-budget-" + ++counter));
    dirs.push(io.root);
    assert.equal(GATE_MERGE_ENTRY_TIMEOUT_MS, 2 * GATE_END_TO_END_TIMEOUT_MS + GATE_OUTER_MARGIN_MS);
    assert.ok(GATE_MERGE_ENTRY_TIMEOUT_MS >= 2 * GATE_DEBT_FULL_TIMEOUT_MS + GATE_OUTER_MARGIN_MS);
    assert.equal(io.mergeTimeoutMs, GATE_MERGE_ENTRY_TIMEOUT_MS);
    assert.ok(io.mergeTimeoutMs > 600000);
    const code = read(".ai/bin/approvals.mjs").split("export function openApprovalsIo")[1];
    assert.match(code, /timeout: io\.mergeTimeoutMs/);
    assert.ok(!/timeout: 600000/.test(code));
    assert.match(code, /stdio: "inherit"/);
    assert.ok(!/stdio: \[[^\]]*"pipe"/.test(code.split("runMergePr")[1].split("isTTY")[0]), "合并入口不接管道");
  });
  test("decide 全链：合并入口超时 → 结果 not-merged（不是 merged），提示先看 PR 页面再重跑；假合并入口给 timedOut", async () => {
    const world = makeWorld({ prs: [pr(21, { headRefOid: hex("1") })], gates: { 21: handoffGate(hex("1"), {}, gateAllow({ head: hex("1") })) }, mergePr: { status: 1, stdout: "", timedOut: true } });
    const { value } = await world.digest();
    await world.decide(value, "--approve", "1");
    assert.deepEqual(world.mergeLog, [["21", "--as-maintainer", "--sha", hex("1")]]);
    const entry = world.decided().results[0];
    assert.equal(entry.result, "not-merged");
    assert.match(entry.reason, /没有返回.*未确认|未确认/);
    assert.match(entry.reason, /重跑/);
  });
  test("执行时复判超时（摘要时可决定，decide 时 --as maintainer 判定超时）→ not-ready，合并入口一次也没调", async () => {
    const world = makeWorld({ prs: [pr(21, { headRefOid: hex("1") })], gates: { 21: handoffGate(hex("1"), {}, gateAllow({ head: hex("1") })) } });
    const { value } = await world.digest();
    assert.equal(value.items[0].decidable, true);
    world.gates[21].maintainer = { timedOut: true };
    await world.decide(value, "--approve", "1");
    assert.equal(world.mergeLog.length, 0);
    const entry = world.decided().results[0];
    assert.equal(entry.result, "not-ready");
    assert.match(entry.reason, /判定超时/);
  });
  test("终端检查没被放松：merge-pr.sh 仍要求标准输入、输出都是终端，decide 交接只靠继承、不设 MERGE_PR_TEST_TERMINAL", () => {
    const script = read(".ai/bin/merge-pr.sh");
    assert.match(script, /is_terminal\(\) \{ \[\[ \( -t 0 && -t 1 \) \|\| \$\{MERGE_PR_TEST_TERMINAL:-\} == yes \]\]; \}/);
    assert.match(script, /is_terminal \|\| usage '--as-maintainer only works in an interactive terminal\.'/);
    assert.ok(!/MERGE_PR_TEST_TERMINAL/.test(read(".ai/bin/approvals.mjs")));
    assert.match(script, /MERGE_PR_RESULT_FILE/);
  });
});
