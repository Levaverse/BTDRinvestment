// 首批放量（M6A 2.22a）：CEZAR_BATCH_ONLY 与承接此前批次已合并的板块。只导入 batch-state.mjs、batch-io.mjs（加纯函数 dependencyGate）。BO-1 起。
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { dependencyGate } from "../../../.ai/bin/batch-evidence.mjs";
import { listProjectLedgers, verifyCarried } from "../../../.ai/bin/batch-io.mjs";
import { assertSameIdentity, carryOver, ledgerIdentity, newLedger, readLedger, saveLedger, validateLedger } from "../../../.ai/bin/batch-state.mjs";
import { makeFixtureDir, removeFixtureDir } from "./helpers/fixture-root.mjs";
import { T0, at, fakeForge, makeLedger, mergeEvidence, sha } from "./helpers/m6a-ledger.mjs";

const bin = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", ".ai", "bin");
const dirs = [];
after(() => dirs.forEach(removeFixtureDir));
const fixture = (name) => { const dir = makeFixtureDir("m6a-only-" + name); dirs.push(dir); return dir; };

// defs: { id: { deps: [...], paths: [...] } }
const planOf = (defs = { shop: {}, cart: { deps: ["shop"] }, blog: {} }) => ({
  sha: sha("a"),
  modules: [{ id: "foundation", dependsOn: [], writablePaths: ["src/core"] }].concat(Object.entries(defs).map(([id, { deps = [], paths }]) => ({
    id, dependsOn: ["foundation", ...deps], writablePaths: paths ?? ["src/" + id],
  }))),
});
const base = (extra = {}) => ({ project: "p", batch: "second", plan: planOf(), now: T0, deliveryBase: "integration", ...extra });
const carriedShop = (extra = {}) => ({ id: "shop", mergeSha: sha("c"), prNumber: 7, fromBatch: "first", fromPlanSha: sha("1"), evidence: null, ...extra });
const find = (ledger, id) => ledger.modules.find((entry) => entry.id === id);

// 一个旧批次的台账：shop 已合并（可改字段）
function oldLedger({ batch = "first", base: deliveryBase = "integration", startedAt = T0, plan = planOf(), patch = (entry) => entry } = {}) {
  const ledger = makeLedger({ deps: { shop: [], cart: ["shop"], blog: [] }, deliveryBase, now: startedAt, batch });
  ledger.planSha = plan.sha;
  for (const entry of ledger.modules) {
    const planned = plan.modules.find((module) => module.id === entry.id);
    if (planned) Object.assign(entry, { dependsOn: planned.dependsOn, writablePaths: planned.writablePaths });
  }
  const shop = find(ledger, "shop");
  Object.assign(shop, { status: "merged", attempt: 1, runId: "r1", submittedAt: startedAt, prNumber: 7, mergeSha: sha("c") });
  if (deliveryBase === "main") shop.mergeEvidence = mergeEvidence();
  patch(shop, ledger);
  return ledger;
}

describe("newLedger：only 与 carried", () => {
  test("BO-1 only 为 [cart]、cart 依赖 shop、shop 不在 carried → 抛 must include its dependencies", () => {
    assert.throws(() => newLedger(base({ only: ["cart"] })), /The first batch must include its dependencies/);
    assert.throws(() => newLedger(base({ only: ["cart"], carried: [carriedShop({ id: "blog" })] })), /must include its dependencies/);
  });

  test("BO-2 同上但 carried 有 shop → 台账两条，shop 是 carried（已合并、不派发），cart 待开工", () => {
    const ledger = newLedger(base({ only: ["cart"], carried: [carriedShop()] }));
    validateLedger(ledger);
    assert.deepEqual(ledger.modules.map((entry) => [entry.id, entry.kind, entry.status]), [["shop", "carried", "merged"], ["cart", "module", "pending"]]);
    const shop = find(ledger, "shop");
    assert.deepEqual([shop.attempt, shop.key, shop.mergeSha, shop.prNumber, shop.carriedFrom], [0, null, sha("c"), 7, { batch: "first", planSha: sha("1") }]);
    assert.match(shop.reason, /此前批次已合并（first）/);
    assert.equal(dependencyGate(find(ledger, "cart"), new Map(ledger.modules.map((entry) => [entry.id, entry])), null).state, "wait-integration");
  });

  test("BO-4 不设 only、carried 有 shop → shop 不派发，其余照常待开工，次序是计划里的次序", () => {
    const ledger = newLedger(base({ carried: [carriedShop()] }));
    assert.deepEqual(ledger.modules.map((entry) => [entry.id, entry.kind, entry.status]), [["shop", "carried", "merged"], ["cart", "module", "pending"], ["blog", "module", "pending"]]);
    // 不设 only 也不设 carried：同以前（三个待开工）
    const plain = newLedger(base());
    assert.deepEqual(plain.modules.map((entry) => entry.kind + ":" + entry.status), ["module:pending", "module:pending", "module:pending"]);
  });

  test("BO-5 only 为 [nope]、[]、[foundation]、混着不认识的、不是数组 → 抛 unknown modules", () => {
    for (const only of [["nope"], [], ["foundation"], ["shop", "nope"], ["shop", ""], "shop"]) {
      assert.throws(() => newLedger(base({ only })), /CEZAR_BATCH_ONLY lists unknown modules/, JSON.stringify(only));
    }
    const ledger = newLedger(base({ only: ["shop", "blog", "shop"] }));
    assert.deepEqual(ledger.modules.map((entry) => entry.id), ["shop", "blog"]);
  });

  test("BO-8 极简台账：evidence 为 ok → merged 带 mergeEvidence（来源 carried）；checks-missing → reconcile、不派发，依赖它的 cart 等上游", () => {
    const good = newLedger(base({ deliveryBase: "main", carried: [carriedShop({ evidence: { ok: true, evidence: { prNumber: 7, headSha: sha("e"), targetSha: sha("d"), mergeSha: sha("c"), checks: ["verify", "guard"], at: T0 } } })] }));
    validateLedger(good);
    assert.equal(find(good, "shop").status, "merged");
    assert.equal(find(good, "shop").mergeEvidence.source, "carried");
    const gate = (ledger) => dependencyGate(find(ledger, "cart"), new Map(ledger.modules.map((entry) => [entry.id, entry])), null, { serial: true });
    assert.equal(gate(good).state, "ready");

    const missing = newLedger(base({ deliveryBase: "main", carried: [carriedShop({ evidence: { ok: false, why: "checks-missing", missing: ["guard"] } })] }));
    validateLedger(missing);
    const shop = find(missing, "shop");
    assert.equal(shop.status, "reconcile");
    assert.match(shop.reconcileReason, /^merge-evidence: checks-missing: guard/);
    assert.equal(shop.mergeEvidence, undefined);
    assert.equal(gate(missing).state, "wait-upstream");
    assert.equal(find(missing, "cart").status, "pending");

    // integration 台账不带 evidence 也直接 merged
    assert.equal(find(newLedger(base({ carried: [carriedShop()] })), "shop").status, "merged");
    // 极简档读不到凭据：不建台账
    for (const evidence of [null, undefined, { ok: false, why: "unreadable" }]) {
      assert.throws(() => newLedger(base({ deliveryBase: "main", carried: [carriedShop({ evidence })] })), /could not be read/);
    }
  });

  test("BO-10 carried 不合格（未知板块、重复、不是完整提交号、没有 PR 号、没有来源批次）→ 抛 Invalid carried modules；carried 与 only 同时列出同一个板块时以 carried 为准", () => {
    for (const bad of [
      [carriedShop({ id: "nope" })], [carriedShop(), carriedShop()], [carriedShop({ mergeSha: "abc" })], [carriedShop({ prNumber: 0 })],
      [carriedShop({ fromBatch: "" })], [carriedShop({ fromPlanSha: "x" })], [null],
    ]) {
      assert.throws(() => newLedger(base({ carried: bad })), /Invalid carried modules/, JSON.stringify(bad));
    }
    assert.throws(() => newLedger(base({ carried: "shop" })), /Invalid carried modules/);
    const both = newLedger(base({ only: ["shop", "cart"], carried: [carriedShop()] }));
    assert.deepEqual(both.modules.map((entry) => [entry.id, entry.kind]), [["shop", "carried"], ["cart", "module"]]);
  });
});

describe("carryOver：只承接最新一次尝试已合并、计划没变的板块", () => {
  const plan = planOf();

  test("BO-3 同一板块在两个批次（较早 merged、较晚第 2 次尝试 blocked）→ 取较晚的，不承接", () => {
    const first = oldLedger({ batch: "first" });
    const later = oldLedger({ batch: "later", startedAt: at(600), patch: (shop) => Object.assign(shop, { attempt: 2, status: "blocked", mergeSha: null, prNumber: null }) });
    assert.deepEqual(carryOver([first, later], plan), { carried: [], skipped: [], resumable: [] });
    assert.deepEqual(carryOver([later, first], plan), { carried: [], skipped: [], resumable: [] });
    // 只有较早的：承接，来源批次与计划提交取它自己的
    assert.deepEqual(carryOver([first], plan).carried, [{ id: "shop", mergeSha: sha("c"), prNumber: 7, fromBatch: "first", fromPlanSha: sha("a") }]);
  });

  test("BO-3b 较晚批次里这个板块没人动过（待开工、没提交过）不算最新一次，较早的合并仍然承接；动过的算", () => {
    const first = oldLedger({ batch: "first" });
    const later = oldLedger({ batch: "later", startedAt: at(600), patch: (shop) => Object.assign(shop, { status: "pending", attempt: 1, runId: null, submittedAt: undefined, prNumber: null, mergeSha: undefined }) });
    assert.equal(carryOver([first, later], plan).carried.length, 1);
    const touched = oldLedger({ batch: "later", startedAt: at(600), patch: (shop) => Object.assign(shop, { status: "running", attempt: 1, runId: "r9", mergeSha: undefined, prNumber: null }) });
    assert.equal(carryOver([first, touched], plan).carried.length, 0);
  });

  test("BO-6 旧台账里 shop 已合并，但旧计划里它的 writablePaths 不同（或依赖不同）→ 不承接，skipped 里 why 是 plan-changed", () => {
    const old = oldLedger({ plan: planOf({ shop: { paths: ["src/shop", "src/extra"] }, cart: { deps: ["shop"] }, blog: {} }) });
    assert.deepEqual(carryOver([old], plan), { carried: [], skipped: [{ id: "shop", why: "plan-changed" }], resumable: [] });
    const deps = oldLedger({ plan: planOf({ shop: { deps: ["blog"] }, cart: { deps: ["shop"] }, blog: {} }) });
    assert.deepEqual(carryOver([deps], plan).skipped, [{ id: "shop", why: "plan-changed" }]);
    // 次序不同、内容相同：照样承接
    const reordered = oldLedger({ plan: planOf({ shop: { paths: ["src/b", "src/a"] }, cart: { deps: ["shop"] }, blog: {} }) });
    assert.equal(carryOver([reordered], planOf({ shop: { paths: ["src/a", "src/b"] }, cart: { deps: ["shop"] }, blog: {} })).carried.length, 1);
  });

  test("BO-11 没合并、合并提交不是完整的 40 位、没有 PR 号、板块已不在计划里：都不承接，也不算 plan-changed", () => {
    for (const patch of [
      (shop) => { shop.status = "parked"; },
      (shop) => { shop.mergeSha = "abc123"; },
      (shop) => { shop.prNumber = null; },
    ]) {
      assert.deepEqual(carryOver([oldLedger({ patch })], plan), { carried: [], skipped: [], resumable: [] });
    }
    assert.deepEqual(carryOver([oldLedger()], planOf({ cart: {}, blog: {} })), { carried: [], skipped: [], resumable: [] });
    assert.deepEqual(carryOver([], plan), { carried: [], skipped: [], resumable: [] });
    assert.deepEqual(carryOver(undefined, plan), { carried: [], skipped: [], resumable: [] });
  });

  test("BO-12 承接过来的条目（carried）可以再承接下去，来源取它原来的批次与计划提交；同一板块以更晚的台账为准", () => {
    const first = oldLedger({ batch: "first" });
    const second = newLedger(base({ batch: "second", now: at(300), carried: carryOver([first], plan).carried }));
    assert.equal(find(second, "shop").kind, "carried");
    const result = carryOver([first, second], plan).carried;
    assert.deepEqual(result, [{ id: "shop", mergeSha: sha("c"), prNumber: 7, fromBatch: "first", fromPlanSha: sha("a") }]);
  });

  test("BO-13 v1 台账（读成 v2 之后）也能承接；极简档台账里的已合并板块同样", () => {
    const dir = fixture("v1");
    const v1 = {
      version: 1, project: "p", batch: "legacy", planSha: sha("a"), startedAt: T0, deadlineAt: at(720),
      modules: [{ id: "shop", dependsOn: ["foundation"], writablePaths: ["src/shop"], key: "Cezar batch p/legacy module shop", expectedBranch: "module/shop", status: "merged", runId: "r1", prNumber: 7, mergeSha: sha("c"), submittedAt: T0 }],
      repairs: [],
    };
    writeFileSync(join(dir, "legacy.json"), JSON.stringify(v1));
    const { ledgers } = listProjectLedgers(dir, "next");
    assert.equal(ledgers[0].version, 2);
    assert.deepEqual(carryOver(ledgers, plan).carried.map((item) => [item.id, item.fromBatch]), [["shop", "legacy"]]);
    assert.equal(carryOver([oldLedger({ base: "main" })], plan).carried.length, 1);
  });
});

describe("listProjectLedgers", () => {
  test("BO-7 忽略 .bak-、.v1-、-summary、-facts 文件和正在建的批次，坏 JSON 进 unreadable", () => {
    const dir = fixture("list");
    const good = oldLedger({ batch: "first" });
    saveLedger(join(dir, "first.json"), good);
    saveLedger(join(dir, "second.json"), oldLedger({ batch: "second" }));
    writeFileSync(join(dir, "first.json.bak-20261201000000"), "{ not json");
    writeFileSync(join(dir, "first.json.v1-20261201000000"), "{ not json");
    writeFileSync(join(dir, "first-summary.json"), "{ not json");
    writeFileSync(join(dir, "first-facts.json"), "{ not json");
    writeFileSync(join(dir, "first-facts-v2.md"), "x");
    writeFileSync(join(dir, "broken.json"), "{ not json");
    writeFileSync(join(dir, "foreign.json"), JSON.stringify({ version: 2, hello: "world" }));
    writeFileSync(join(dir, "notes.txt"), "x");
    const { ledgers, unreadable } = listProjectLedgers(dir, "second");
    assert.deepEqual(ledgers.map((ledger) => ledger.batch), ["first"]);
    assert.deepEqual(unreadable, ["broken.json", "foreign.json"]);
    assert.equal(readLedger(join(dir, "first.json")).batch, "first");
  });

  test("BO-7b 目录不存在：返回空，不抛错", () => {
    assert.deepEqual(listProjectLedgers(join(fixture("none"), "missing"), "x"), { ledgers: [], unreadable: [] });
  });
});

describe("verifyCarried：对着 GitHub 与交付分支核验", () => {
  const item = { id: "shop", mergeSha: sha("c"), prNumber: 7, fromBatch: "first", fromPlanSha: sha("a") };
  const merged = (overrides = {}) => ({ number: 7, state: "MERGED", mergeCommit: { oid: sha("c") }, ...overrides });
  const forgeOf = (overrides = {}) => fakeForge({ readPr: () => merged(), isOnDelivery: () => true, ...overrides });

  test("PR 已合并、合并提交相同、在交付分支上 → 承接（integration 档 evidence 为 null）", async () => {
    const asked = [];
    const forge = forgeOf({ isOnDelivery: (commit, branch) => { asked.push([commit, branch]); return true; } });
    const { carried, rejected } = await verifyCarried([item], forge, "integration");
    assert.deepEqual(carried, [{ ...item, evidence: null }]);
    assert.deepEqual(rejected, []);
    assert.deepEqual(asked, [[sha("c"), "integration"]]);
  });

  test("结论性的不过（没合并、合并提交不同、不在交付分支）→ 记进 rejected，不抛错", async () => {
    for (const [forge, why] of [
      [forgeOf({ readPr: () => merged({ state: "OPEN", mergeCommit: null }) }), "pr-not-merged"],
      [forgeOf({ readPr: () => merged({ state: "CLOSED" }) }), "pr-not-merged"],
      [forgeOf({ readPr: () => merged({ mergeCommit: { oid: sha("d") } }) }), "merge-commit-differs"],
      [forgeOf({ readPr: () => merged({ mergeCommit: null }) }), "merge-commit-differs"],
      [forgeOf({ isOnDelivery: () => false }), "not-on-delivery-branch"],
    ]) {
      assert.deepEqual(await verifyCarried([item], forge, "integration"), { carried: [], rejected: [{ id: "shop", why }] }, why);
    }
  });

  test("BO-9 读不了（GitHub 报错、交付分支取不到、极简档凭据读取抛错或报 unreadable）→ 抛错，不当成没合并；这个错不在提交服务的配置错误清单里（退出码 1，不是 78）", async () => {
    await assert.rejects(verifyCarried([item], forgeOf({ readPr: () => { throw new Error("gh failed"); } }), "integration"), /gh failed/);
    await assert.rejects(verifyCarried([item], forgeOf({ isOnDelivery: () => { throw new Error("The delivery branch main is not on origin"); } }), "main"), /not on origin/);
    await assert.rejects(verifyCarried([item], forgeOf({ mergeEvidence: async () => { throw new Error("evidence read failed"); } }), "main"), /evidence read failed/);
    await assert.rejects(verifyCarried([item], forgeOf({ mergeEvidence: async () => ({ ok: false, why: "unreadable" }) }), "main"), /could not be read/);
    await assert.rejects(verifyCarried([item], forgeOf({ mergeEvidence: async () => null }), "main"), /could not be read/);
  });

  // submit-modules.mjs 只在云端执行器里（本地执行器没有它），上面的函数测试两边都跑，这一条只在文件在时跑。
  test("BO-9b submit-modules.mjs 的接线：两个新错误在配置错误清单里，读不了的错不在；核验在建台账与存台账之前", { skip: !existsSync(join(bin, "submit-modules.mjs")) }, () => {
    const source = readFileSync(join(bin, "submit-modules.mjs"), "utf8");
    const listed = source.slice(source.indexOf("const configurationErrors"), source.indexOf("]);", source.indexOf("const configurationErrors")));
    assert.match(listed, /'The first batch must include its dependencies'/);
    assert.match(listed, /'CEZAR_BATCH_ONLY lists unknown modules'/);
    assert.doesNotMatch(listed, /Merge evidence for a carried module/);
    // 核验在建台账与存台账之前：读不了就启动失败，台账没有写出
    const start = source.indexOf("const rawOnly = process.env.CEZAR_BATCH_ONLY");
    const verify = source.indexOf("await verifyCarried(", start);
    const build = source.indexOf("newLedger({", start);
    const store = source.indexOf("save(ledger);", build);
    assert.ok(start > 0 && verify > start && build > verify && store > build);
  });

  test("极简档：凭据齐、凭据缺都承接（缺的带 evidence，由 newLedger 建成待核对）", async () => {
    const full = { ok: true, evidence: { prNumber: 7, headSha: sha("e"), targetSha: sha("d"), mergeSha: sha("c"), checks: ["verify", "guard"], at: T0 } };
    const missing = { ok: false, why: "checks-missing", missing: ["guard"] };
    for (const result of [full, missing]) {
      const forge = forgeOf({ mergeEvidence: async (number, commit) => { assert.deepEqual([number, commit], [7, sha("c")]); return result; } });
      const { carried } = await verifyCarried([item], forge, "main");
      assert.equal(carried[0].evidence, result);
    }
  });
});

// ───────── 修复轮：E3 豁免例外绑定的范围记在台账上，重读台账要核对身份 ─────────
describe("台账身份（BO-10）", () => {
  const limited = () => newLedger(base({ batch: "e3pilot", only: ["shop"] }));

  test("BO-10 newLedger 记 only（去重）与 plannedCount；完整计划 only 为 null；validateLedger 认这两个字段，旧台账没有它们也过", () => {
    const ledger = limited();
    assert.deepEqual([ledger.only, ledger.plannedCount], [["shop"], 3]);
    assert.deepEqual([newLedger(base()).only, newLedger(base()).plannedCount], [null, 3]);
    validateLedger(structuredClone(ledger));
    const legacy = structuredClone(ledger);
    delete legacy.only;
    delete legacy.plannedCount;
    validateLedger(legacy);
    for (const patch of [{ only: "shop" }, { only: [3] }, { only: ["Bad ID"] }, { plannedCount: 0 }, { plannedCount: "3" }]) {
      assert.throws(() => validateLedger({ ...structuredClone(ledger), ...patch }), /Invalid batch ledger/, JSON.stringify(patch));
    }
  });

  test("BO-10b assertSameIdentity：项目、批次、范围（顺序无关）、计划大小任一变了就抛 belongs to a different batch；别的字段变了不算", () => {
    const ledger = limited();
    const identity = ledgerIdentity(ledger);
    assertSameIdentity(structuredClone(ledger), identity);
    const moved = structuredClone(ledger);
    moved.updatedAt = at(5);
    moved.modules[0].status = "running";
    assertSameIdentity(moved, identity);
    const wide = newLedger(base({ batch: "e3pilot", only: ["shop", "blog"] }));
    assertSameIdentity(Object.assign(structuredClone(wide), { only: ["blog", "shop"] }), ledgerIdentity(wide));
    for (const patch of [{ batch: "e3other" }, { project: "q" }, { only: null }, { only: ["shop", "blog"] }, { only: ["cart"] }, { plannedCount: 2 }]) {
      assert.throws(() => assertSameIdentity({ ...structuredClone(ledger), ...patch }, identity), /belongs to a different batch/, JSON.stringify(patch));
    }
    const legacy = structuredClone(ledger);
    delete legacy.only;
    delete legacy.plannedCount;
    assert.throws(() => assertSameIdentity(legacy, identity), /different batch/, "范围记录被抹掉也算变了");
  });

  test("BO-10c submit-modules.mjs 的接线：启动时记身份，每次重读台账后核对，服务带着启动身份（launch）", { skip: !existsSync(join(bin, "submit-modules.mjs")) }, () => {
    const source = readFileSync(join(bin, "submit-modules.mjs"), "utf8");
    const reread = source.slice(source.indexOf("const reread = () => {"), source.indexOf("return true;", source.indexOf("const reread = () => {")));
    const read = reread.indexOf("ledger = readLedger(ledgerPath);");
    const check = reread.indexOf("assertSameIdentity(ledger, identity);");
    assert.ok(read > 0 && check > read, "重读之后立刻核对身份");
    assert.match(source, /const identity = ledgerIdentity\(ledger\);/);
    assert.match(source, /launch: \{ batch, only \}/);
    assert.ok(source.indexOf("const rawOnly") < source.indexOf("if (!ledger) {", source.indexOf("const rawOnly")), "启动参数在建台账之前读");
  });
});
