// 按档位的合并入口 merge-gate.mjs（2.3a 阶段 4 第 21、24、26 项）：假仓库、假接口、假审查产物、假债务门，档位由假 main 上的 docs/tier.md 给出。
// 在进程内调真实的 run(argv, io)，逐条核对计划第 26 项的 ① 到 ⑰（编号写在各 describe 名里）。
// M3-B 1.9b 的 d1-intake 行已合入：① 注入的假表行（io.classTable）排在真行之后，被真行遮住，各例实际由真行判定。
// 同口径一例读 .ai/bin/delivery-base.mjs（M6A 2.6 阶段 2 已合入，不再 skip）。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { CLASS_TABLE, findApproval, requiresStrictReview, strictReviewTriggers } from "../change-classes.mjs";
import { assertFileSet } from "../guard.mjs";
import { candidateTree, changesBetween, checkRecordBinding, previewPr, printApproval, releaseGuardTarget } from "../release-preview.mjs";
import { requiredChecksFromRules } from "../tier.mjs";
import { manual, releasesThrough } from "../trusted-release.mjs";
import { fakeApi, fakeArtifacts, holdingOrigin } from "./helpers/fake-api.mjs";
import { run } from "../merge-gate.mjs";
import { MACHINE, MAINT, REPO, hex, mig, rulesFor } from "./helpers/chain-world.mjs";
import { SHOP_FILES, STRICT, gateWorld } from "./helpers/gate-world.mjs";

const worlds = [];
after(() => worlds.forEach((w) => w.dispose()));
// 一个新世界。需要改 main 或 integration 的测试各用自己的；只读的用 shared() 里的。
const world = (prefix, options) => {
  const w = gateWorld(prefix, options);
  worlds.push(w);
  return w;
};
const sharedWorlds = new Map();
const shared = (kind) => {
  if (!sharedWorlds.has(kind)) {
    const options = { standard: { tier: "standard" }, high: { tier: "high" }, minimal: { tier: "minimal" }, limited: { tier: "minimal", rules: ["verify", "guard", "e2e"] } }[kind];
    sharedWorlds.set(kind, world("gate-" + kind, options));
  }
  return sharedWorlds.get(kind);
};

const verdict = (result) => [result.out.decision, result.out.reason];
const CODE = { allow: 0, deny: 1, wait: 3 };
// 对每一个输出核对：退出码与 decision 一致、handoff 只出现在 maintainer-required 与 migration-cap 上、mergeMethod 只在 allow 时有值。
const seen = [];
function check(result) {
  seen.push(result);
  const { out, code } = result;
  assert.equal(code, CODE[out.decision], "退出码与 decision 一致");
  if (out.handoff !== null) assert.ok(["maintainer-required", "migration-cap"].includes(out.reason), "handoff 只在这两个原因上：" + out.reason);
  if (out.decision !== "allow") assert.equal(out.mergeMethod, null);
  return result;
}
const gate = (w, number, args, options) => check(w.gate(number, args, options));

const STORE = (name) => ({ ["src/features/storefront/" + name + ".ts"]: "export const " + name + " = 1;\n" });
const REPORT = (name = "r") => ({ "docs/run-report.md": "# " + name + "\n" });
const HELPER = (n) => ({ "src/lib/helper.ts": "export const helper = " + n + ";\n" });
const WAIVERS = (n = 2) => ({ "docs/waivers.md": "# waivers " + n + "\n" });
// 声明过的破坏性迁移文件（每个 n 一个不同的时间戳）。
const DECLARED = "-- destructive: v1\n-- destructive-object: table s\ndrop table s;\n";
const DESTRUCTIVE_FILES = (n) => ({ [mig("202601" + String(n).padStart(2, "0") + "000000_storefront_destructive_drop.sql")]: DECLARED });
// 档位文件的新内容：还是那一档，只多一行注释（内容必须与目标上的不同，PR 才真有改动）。
const TIER = (kind) => "tier: " + kind + "\n# touched\n";

describe("⑥ 普通路径：进 integration 的板块、报告不由本入口放行", () => {
  test("标准档 module/storefront → integration：deny ordinary-path，classId、head、target 照常，mergeMethod null，退出 1", () => {
    const w = shared("standard");
    const p = w.green(w.pr({ branch: "module/storefront", files: STORE("six1") }));
    const r = gate(w, p.number);
    assert.deepEqual(verdict(r), ["deny", "ordinary-path"]);
    assert.equal(r.out.classId, "module");
    assert.equal(r.out.head, p.head);
    assert.equal(r.out.target, p.target);
    assert.equal(r.out.tier, "standard");
    assert.equal(r.code, 1);
  });
  test("标准档 report → integration：同样 ordinary-path，classId report，不是 maintainer-required", () => {
    const w = shared("standard");
    const r = gate(w, w.green(w.pr({ branch: "report/2026-12-14", files: REPORT("six2") })).number);
    assert.deepEqual(verdict(r), ["deny", "ordinary-path"]);
    assert.equal(r.out.classId, "report");
    assert.equal(r.out.handoff, null);
  });
  test("高保障档的报告 PR 同样是 ordinary-path；加 --as maintainer 结果也一样", () => {
    const w = shared("high");
    const p = w.green(w.pr({ branch: "report/2026-12-15", files: REPORT("six3") }));
    assert.deepEqual(verdict(gate(w, p.number)), ["deny", "ordinary-path"]);
    const asMaintainer = gate(w, p.number, ["--as", "maintainer"]);
    assert.deepEqual(verdict(asMaintainer), ["deny", "ordinary-path"]);
    assert.equal(asMaintainer.out.as, "maintainer");
  });
  test("报告分支多改一个 src/a.ts：classify 不成立，deny unclassified", () => {
    const w = shared("standard");
    const r = gate(w, w.green(w.pr({ branch: "report/2026-12-16", files: { ...REPORT("six4"), "src/a.ts": "x\n" } })).number);
    assert.deepEqual(verdict(r), ["deny", "unclassified"]);
  });
  test("普通路径-入口不查审查：头上有同家族的审查状态与产物，仍是 ordinary-path，没有查任何审查（也没有下载产物）", () => {
    const w = shared("standard");
    const p = w.green(w.pr({ branch: "module/storefront", files: STORE("six5") }), { review: { review: { reviewerFamily: "claude", authorFamily: "claude" } } });
    const r = gate(w, p.number);
    assert.deepEqual(verdict(r), ["deny", "ordinary-path"]);
    assert.deepEqual(r.io.downloadArtifact.calls, []);
    assert.equal(r.io.api.calls.some(({ endpoint }) => endpoint.includes("/statuses") || endpoint.includes("actions/runs")), false);
  });
});

describe("⑦ 极简档一层：规则集决定名单，包含关系先核对", () => {
  test("module/storefront → main：两项可信且绿、H 包含 T：allow、squash、requiredChecks 与 upToDate 都是 pass", () => {
    const w = shared("minimal");
    const r = gate(w, w.green(w.pr({ branch: "module/storefront", files: STORE("seven1") })).number);
    assert.deepEqual(verdict(r), ["allow", "ok"]);
    assert.equal(r.out.mergeMethod, "squash");
    assert.equal(r.out.checks.requiredChecks, "pass");
    assert.equal(r.out.checks.upToDate, "pass");
    assert.equal(r.out.classId, "module");
    assert.equal(r.out.tier, "minimal");
    assert.equal(r.out.followUp, null);
  });
  test("report/2026-12-14 → main：同样 allow", () => {
    const w = shared("minimal");
    const r = gate(w, w.green(w.pr({ branch: "report/2026-12-14", files: REPORT("seven2") })).number);
    assert.deepEqual(verdict(r), ["allow", "ok"]);
    assert.equal(r.out.classId, "report");
  });
  test("规则集再加 e2e，H 上没有 e2e 状态：wait evidence-pending；verify 失败：deny evidence-missing", () => {
    const w = shared("limited");
    const noE2e = gate(w, w.green(w.pr({ branch: "module/storefront", files: STORE("seven3") }), { evidence: { e2e: { present: false } } }).number);
    assert.deepEqual(verdict(noE2e), ["wait", "evidence-pending"]);
    assert.equal(noE2e.out.checks.requiredChecks, "pending");
    const red = gate(w, w.green(w.pr({ branch: "module/storefront", files: STORE("seven4") }), { evidence: { verify: { conclusion: "failure" } } }).number);
    assert.deepEqual(verdict(red), ["deny", "evidence-missing"]);
    const green = gate(w, w.green(w.pr({ branch: "module/storefront", files: STORE("seven5") })).number);
    assert.deepEqual(verdict(green), ["allow", "ok"]);
  });
  test("名单不合格：规则集只有 verify、guard 的 integration_id 为 null、规则集接口出错：deny required-checks-unavailable", () => {
    for (const [name, rules] of [
      ["只有 verify", rulesFor(["verify"])],
      ["guard 没有集成号", [[{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "verify", integration_id: 15368 }, { context: "guard", integration_id: null }] } }]]],
    ]) {
      const w = world("gate-rules-" + name.length, { tier: "minimal" });
      w.routes["rules/branches/main"] = rules;
      const r = gate(w, w.green(w.pr({ branch: "module/storefront", files: STORE("seven6") })).number);
      assert.deepEqual(verdict(r), ["deny", "required-checks-unavailable"], name);
    }
    const broken = world("gate-rules-error", { tier: "minimal" });
    broken.routes["rules/branches/main"] = () => {
      throw new Error("HTTP 500");
    };
    assert.deepEqual(verdict(gate(broken, broken.green(broken.pr({ branch: "module/storefront", files: STORE("seven7") })).number)), ["deny", "required-checks-unavailable"]);
  });
  test("包含关系：main 前进一个提交、H 不包含新的 T：deny behind，upToDate 为 fail，没有查 H 上的状态", () => {
    const w = world("gate-behind", { tier: "minimal" });
    const p = w.green(w.pr({ branch: "module/storefront", files: STORE("seven8") }));
    w.advance("main", { "docs/other.md": "later\n" });
    const r = gate(w, p.number);
    assert.deepEqual(verdict(r), ["deny", "behind"]);
    assert.equal(r.out.checks.upToDate, "fail");
    assert.equal(r.io.api.calls.some(({ endpoint }) => endpoint === "commits/" + p.head + "/statuses?per_page=100"), false);
    assert.equal(r.out.target, w.repo.rev("main"));
  });
  test("包含关系对所有目标为 main 的类别都先做（地基迁移也一样）", () => {
    const w = world("gate-behind-migration", { tier: "minimal" });
    const p = w.green(w.pr({ branch: "fix/foundation-1", files: { [mig("20260105000000_foundation_more.sql")]: "create table f (id int);\n" } }), { review: true });
    w.advance("main", { "docs/other.md": "later\n" });
    assert.deepEqual(verdict(gate(w, p.number)), ["deny", "behind"]);
  });
  test("守卫为红的类别：fix/foundation-1 追加式地基迁移 → main，规则集只有 verify、guard，审查通过、verify 绿、没有 e2e：allow（收窄后的名单去掉 guard，也不要求 e2e）", () => {
    const w = shared("minimal");
    const p = w.green(w.pr({ branch: "fix/foundation-1", files: { [mig("20260105000000_foundation_more.sql")]: "create table f (id int);\n" } }), {
      review: true, evidence: { guard: { state: "failure" }, e2e: { present: false }, vercel: { present: false } },
    });
    const r = gate(w, p.number);
    assert.deepEqual(verdict(r), ["allow", "ok"]);
    assert.equal(r.out.classId, "foundation-migration");
    assert.equal(r.out.mergeMethod, "squash");
  });
  test("同口径：五组规则集样例上，tier.mjs 的 requiredChecksFromRules 与 .ai/bin/delivery-base.mjs 的 requiredChecks 结论（或抛出的文字）相同",
    async () => {
      const { requiredChecks } = await import(pathToFileURL(fileURLToPath(new URL("../../../.ai/bin/delivery-base.mjs", import.meta.url))).href);
      const rule = (...checks) => [{ type: "required_status_checks", parameters: { required_status_checks: checks.map(([context, integration_id]) => ({ context, integration_id })) } }];
      const samples = [
        rule(["verify", 1], ["guard", 1]), rule(["verify", 1], ["guard", 1], ["e2e", 1], ["Vercel", 1], ["lint", 1]), rule(["verify", 1]), rule(["verify", 1], ["guard", null]), [],
      ];
      for (const rules of samples) {
        const outcome = (fn) => {
          try {
            return { value: fn() };
          } catch (error) {
            return { error: error.message };
          }
        };
        assert.deepEqual(outcome(() => requiredChecksFromRules("main", rules)), outcome(() => requiredChecks("main", rules)));
      }
    });
  // 破坏性迁移类别已开放（阶段 5）：声明过的文件与装潢、勘误一样 allow squash（验收 ⑮ 第一条）；没有声明的 _destructive_ 文件不成立。
  test("⑮ 破坏性迁移（fix/storefront-5 只含声明过的 _destructive_ 迁移）：与装潢、勘误一样 allow squash（strict 审查、verify 绿、没有 guard 与 e2e）", () => {
    const w = shared("minimal");
    const p = w.green(w.pr({ branch: "fix/storefront-5", files: DESTRUCTIVE_FILES(6) }), { review: STRICT, evidence: { guard: { state: "failure" }, e2e: { present: false }, vercel: { present: false } } });
    const r = gate(w, p.number);
    assert.deepEqual(verdict(r), ["allow", "ok"]);
    assert.equal(r.out.classId, "destructive-migration");
    assert.equal(r.out.mergeMethod, "squash");
  });
  test("⑮ 破坏性迁移：文件名含 _destructive_ 却没有声明（drop table s;）：deny unclassified，不是别的类别", () => {
    const w = shared("minimal");
    const p = w.green(w.pr({ branch: "fix/storefront-5", files: { [mig("20260106100000_storefront_destructive_drop.sql")]: "drop table s;\n" } }), { review: STRICT, evidence: { guard: { state: "failure" } } });
    assert.deepEqual(verdict(gate(w, p.number)), ["deny", "unclassified"]);
  });
});

// 破坏性迁移（阶段 5 第 33 项）：合并入口对它与别的守卫为红的维护者类别同一口径——standard 清单 deny review-invalid，strict allow，高保障档交维护者。
describe("⑮ 破坏性迁移：按档位合并，审查要 strict", () => {
  const redGuard = { guard: { state: "failure" } };
  test("标准档：审查清单是 standard → deny review-invalid；strict → allow、squash、没有 maintainer-required；没有审查 → wait review-pending", () => {
    const w = shared("standard");
    const standard = gate(w, w.green(w.pr({ branch: "fix/storefront-5", files: DESTRUCTIVE_FILES(7) }), { review: { review: { checklist: "standard" } }, evidence: redGuard }).number);
    assert.deepEqual(verdict(standard), ["deny", "review-invalid"]);
    assert.equal(standard.out.classId, "destructive-migration");
    const strict = gate(w, w.green(w.pr({ branch: "fix/storefront-5", files: DESTRUCTIVE_FILES(8) }), { review: STRICT, evidence: redGuard }).number);
    assert.deepEqual(verdict(strict), ["allow", "ok"]);
    assert.equal(strict.out.classId, "destructive-migration");
    assert.equal(strict.out.mergeMethod, "squash");
    assert.equal(strict.out.handoff, null);
    assert.ok(!JSON.stringify(strict.out).includes("maintainer-required"));
    const none = gate(w, w.green(w.pr({ branch: "fix/storefront-5", files: DESTRUCTIVE_FILES(9) }), { evidence: redGuard }).number);
    assert.deepEqual(verdict(none), ["wait", "review-pending"]);
  });
  test("标准档：头上没有 verify 通过、或没有 e2e：不放行（破坏性迁移要头上的 verify、e2e、Vercel，只是免 guard）", () => {
    const w = shared("standard");
    const noVerify = gate(w, w.green(w.pr({ branch: "fix/storefront-5", files: DESTRUCTIVE_FILES(10) }), { review: STRICT, evidence: { ...redGuard, verify: { conclusion: "failure" } } }).number);
    assert.deepEqual(verdict(noVerify), ["deny", "evidence-missing"]);
    const noE2e = gate(w, w.green(w.pr({ branch: "fix/storefront-5", files: DESTRUCTIVE_FILES(11) }), { review: STRICT, evidence: { ...redGuard, e2e: { present: false } } }).number);
    assert.notEqual(noE2e.out.decision, "allow");
  });
  test("高保障档：默认模式 deny maintainer-required、handoff maintainer，没有 allow；--as maintainer 在 strict 审查后 allow", () => {
    const w = shared("high");
    const p = w.green(w.pr({ branch: "fix/storefront-5", files: DESTRUCTIVE_FILES(12) }), { review: STRICT, evidence: redGuard });
    const byDefault = gate(w, p.number);
    assert.deepEqual(verdict(byDefault), ["deny", "maintainer-required"]);
    assert.equal(byDefault.out.handoff, "maintainer");
    assert.equal(byDefault.out.classId, "destructive-migration");
    assert.deepEqual(verdict(gate(w, p.number, ["--as", "maintainer"])), ["allow", "ok"]);
  });
  test("夹带别的文件或别的板块的迁移：deny unclassified；PR 自己的迁移预检不过（声明与语句对不上）也不放行", () => {
    const w = shared("standard");
    const mixed = gate(w, w.green(w.pr({ branch: "fix/storefront-5", files: { ...DESTRUCTIVE_FILES(13), "src/features/storefront/a.ts": "export const a = 13;\n" } }), { review: STRICT, evidence: redGuard }).number);
    assert.deepEqual(verdict(mixed), ["deny", "unclassified"]);
    const mismatch = gate(w, w.green(w.pr({ branch: "fix/storefront-5", files: { [mig("20260106130000_storefront_destructive_drop.sql")]: "-- destructive: v1\n-- destructive-object: table s\n-- destructive-object: table x\ndrop table s;\n" } }), { review: STRICT, evidence: redGuard }).number);
    assert.notEqual(mismatch.out.decision, "allow");
    const stranger = gate(w, w.green(w.pr({ branch: "fix/storefront-5", files: { [mig("20260106140000_none_destructive_drop.sql")]: DECLARED } }), { review: STRICT, evidence: redGuard }).number);
    assert.deepEqual(verdict(stranger), ["deny", "unclassified"]);
  });
  test("普通板块 PR 夹带破坏性迁移文件借不到本类别：module 不成立，deny unclassified", () => {
    const w = shared("standard");
    const r = gate(w, w.green(w.pr({ branch: "module/storefront", files: DESTRUCTIVE_FILES(15) }), { review: STRICT, evidence: redGuard }).number);
    assert.deepEqual(verdict(r), ["deny", "unclassified"]);
  });
});

describe("⑮ 只有 main 的仓库：极简档守卫为红的类别按交付分支 main 判定", () => {
  const redGuard = { guard: { state: "failure" }, e2e: { present: false }, vercel: { present: false } };
  const only = () => shared("minimal");
  test("没有 refs/remotes/origin/integration，判定也不碰它", () => {
    const w = only();
    assert.equal(w.repo.git("show-ref").includes("origin/integration"), false);
    const p = w.green(w.pr({ branch: "skin/refresh", files: { "DESIGN.md": "# design v2\n" } }), { review: true, evidence: redGuard });
    const r = gate(w, p.number);
    assert.deepEqual(verdict(r), ["allow", "ok"]);
    assert.equal(r.io.api.calls.some(({ endpoint }) => endpoint.includes("integration")), false);
  });
  for (const [name, branch, files, classId] of [
    ["装潢（只改四个装潢文件）", "skin/refresh2", { "DESIGN.md": "# design v3\n" }, "skin"],
    ["类型同步（只改 database.types.ts）", "fix/foundation-2", { "src/lib/database.types.ts": "export type Json = string;\n" }, "type-sync"],
    ["锁定测试勘误（改一个 spec 的字面量）", "fix/foundation-3", { "e2e/acceptance/home.spec.ts": "// label v2\n" }, "locked-test-erratum"],
    ["地基修订（有审查，没有批准记录）", "fix/foundation-4", HELPER(11), "foundation-repair"],
  ]) {
    test("极简档 " + name + " → main：配对应的可信审查、verify 绿、guard 为失败、没有 e2e：allow squash", () => {
      const w = only();
      const r = gate(w, w.green(w.pr({ branch, files }), { review: STRICT, evidence: redGuard }).number);
      assert.deepEqual(verdict(r), ["allow", "ok"], name);
      assert.equal(r.out.classId, classId);
      assert.equal(r.out.mergeMethod, "squash");
    });
  }
  test("审查清单换成 standard：勘误与地基修订（按类别要 strict）deny review-invalid；装潢、类型同步仍 allow", () => {
    const w = only();
    const standard = { review: { checklist: "standard" } };
    for (const [branch, files, expected] of [
      ["fix/foundation-3", { "e2e/acceptance/home.spec.ts": "// label v3\n" }, ["deny", "review-invalid"]],
      ["fix/foundation-4", HELPER(12), ["deny", "review-invalid"]],
      ["skin/refresh3", { "DESIGN.md": "# design v4\n" }, ["allow", "ok"]],
      ["fix/foundation-2", { "src/lib/database.types.ts": "export type Json = number;\n" }, ["allow", "ok"]],
    ]) {
      assert.deepEqual(verdict(gate(w, w.green(w.pr({ branch, files }), { review: standard, evidence: redGuard }).number)), expected, branch);
    }
  });
  test("sync/main-1：极简档没有 main 同步，成了 main 上的维护类别（路径不在范围内）：deny unclassified", () => {
    const w = only();
    const r = gate(w, w.green(w.pr({ branch: "sync/main-1", base: "main", files: { "src/lib/x.ts": "x\n" } })).number);
    assert.deepEqual(verdict(r), ["deny", "unclassified"]);
  });
});

describe("⑧ 批准记录与审查", () => {
  const repair = (w, n = 1) => w.pr({ branch: "fix/foundation-" + (30 + n), files: HELPER(100 + n) });
  test("地基修订无记录，审查通过：deny approval-record-missing，checks.review 是 pass，没有 handoff", () => {
    const w = shared("standard");
    const r = gate(w, w.green(repair(w, 1), { review: STRICT }).number);
    assert.deepEqual(verdict(r), ["deny", "approval-record-missing"]);
    assert.equal(r.out.checks.review, "pass");
    assert.equal(r.out.checks.approval, "missing");
    assert.equal(r.out.handoff, null);
    assert.equal(r.out.classId, "foundation-repair");
  });
  test("同一夹具没有审查状态：wait review-pending；审查同家族：deny review-invalid；两例的输出里都没有 approval-record-missing", () => {
    const w = shared("standard");
    const none = gate(w, w.green(repair(w, 2)).number);
    assert.deepEqual(verdict(none), ["wait", "review-pending"]);
    const family = gate(w, w.green(repair(w, 3), { review: { review: { checklist: "strict", reviewerFamily: "claude", authorFamily: "claude" } } }).number);
    assert.deepEqual(verdict(family), ["deny", "review-invalid"]);
    for (const r of [none, family]) assert.ok(!JSON.stringify(r.out).includes("approval-record-missing"));
  });
  test("只有绑定旧 targetSha 的记录：同样 approval-record-missing（过期的记录不替代）；追加一条绑定当前目标的记录后：allow", () => {
    const w = world("gate-stale", { tier: "standard" });
    const p = w.green(repair(w, 4), { review: STRICT });
    const old = recordFor(w, p, { targetSha: hex(9), approvalId: "old" });
    w.advance("main", { ".github/release-approvals.json": JSON.stringify({ approvals: [old] }) + "\n" });
    const stale = gate(w, p.number);
    assert.deepEqual(verdict(stale), ["deny", "approval-record-missing"]);
    w.advance("main", { ".github/release-approvals.json": JSON.stringify({ approvals: [old, recordFor(w, p)] }) + "\n" });
    const ok = gate(w, p.number);
    assert.deepEqual(verdict(ok), ["allow", "ok"]);
    assert.equal(ok.out.classId, "foundation-repair");
    assert.equal(ok.out.checks.approval, "record");
    assert.equal(ok.out.mergeMethod, "squash");
  });
  test("同一 (pr, 目标) 已有绑定别的头的记录：deny approval-record-conflict，不是 approval-record-missing", () => {
    const w = world("gate-conflict", { tier: "standard" });
    const p = w.green(repair(w, 5), { review: STRICT });
    w.advance("main", { ".github/release-approvals.json": JSON.stringify({ approvals: [recordFor(w, p, { headSha: hex(8) })] }) + "\n" });
    const r = gate(w, p.number);
    assert.deepEqual(verdict(r), ["deny", "approval-record-conflict"]);
    assert.equal(r.out.checks.approval, "conflict");
    assert.equal(r.out.handoff, null);
  });
  // M2 验收第 13 条按名字数用例：本文件只有这一例的名字含"同家族-门禁路径-拒绝"。
  test("同家族-门禁路径-拒绝：标准档地基修订、极简档改豁免文件、高保障档 --as maintainer 的地基修订，只有产物里 reviewerFamily 与 authorFamily 相同，都 deny review-invalid", () => {
    const same = (checklist) => ({ review: { checklist, reviewerFamily: "claude", authorFamily: "claude" } });
    const different = (checklist) => ({ review: { checklist } });
    const fixtures = [
      ["标准档 fix/foundation-2", () => { const w = shared("standard"); return [w, w.pr({ branch: "fix/foundation-60", files: HELPER(160) }), []]; }, "approval-record-missing"],
      ["极简档 fix/docs-1 只改 docs/waivers.md", () => { const w = shared("minimal"); return [w, w.pr({ branch: "fix/docs-61", base: "main", files: WAIVERS(61) }), []]; }, "ok"],
      ["高保障档 fix/foundation-2 加 --as maintainer", () => { const w = shared("high"); return [w, w.pr({ branch: "fix/foundation-62", files: HELPER(162) }), ["--as", "maintainer"]]; }, "approval-record-missing"],
    ];
    for (const [name, build, after] of fixtures) {
      const [w, p, args] = build();
      w.green(p, { review: same("strict") });
      const bad = gate(w, p.number, args);
      assert.deepEqual(verdict(bad), ["deny", "review-invalid"], name);
      assert.ok(!JSON.stringify(bad.out).includes("approval-record-missing"), name);
      const [w2, p2, args2] = build();
      w2.green(p2, { review: different("strict") });
      assert.equal(gate(w2, p2.number, args2).out.reason, after, name + "（换成不同家族后）");
    }
  });
});

// 与 release-preview --print-approval 同一形状的记录：绑定 PR 当前的头与候选树。
function recordFor(w, p, overrides = {}) {
  const merged = candidateTree(p.target, p.head, { git: (...a) => w.repo.git(...a) });
  const changes = changesBetween(p.target, merged.tree, { git: (...a) => w.repo.git(...a) });
  return {
    approvalId: "pr" + p.number + "-" + p.target.slice(0, 12), kind: "foundation-repair", pr: p.number, targetSha: p.target, baseSha: w.repo.git("merge-base", p.target, p.head).trim(),
    headSha: p.head, mergedTree: merged.tree, allowedPaths: changes.map(({ path }) => path).sort(), migrationMode: "none", ...overrides,
  };
}

describe("⑨ 豁免文件：只改 docs/waivers.md 的 PR 归 main-maintenance，审查（strict）后按档位合并", () => {
  test("requiresStrictReview 对豁免文件为真、对 docs/plan.md 为假", () => {
    assert.equal(requiresStrictReview(["docs/waivers.md"]), true);
    assert.equal(requiresStrictReview(["docs/plan.md"]), false);
  });
  const only = (w, n, extra = {}) => w.pr({ branch: "fix/docs-" + n, base: "main", files: { ...WAIVERS(n), ...extra } });
  test("标准档：没有审查 wait review-pending；清单是 standard deny review-invalid；strict 且 verify 绿 allow、merge，没有 maintainer-required", () => {
    const w = shared("standard");
    const none = gate(w, w.green(only(w, 71)).number);
    assert.deepEqual(verdict(none), ["wait", "review-pending"]);
    assert.equal(none.out.classId, "main-maintenance");
    assert.deepEqual(verdict(gate(w, w.green(only(w, 72), { review: { review: { checklist: "standard" } } }).number)), ["deny", "review-invalid"]);
    const ok = gate(w, w.green(only(w, 73), { review: STRICT }).number);
    assert.deepEqual(verdict(ok), ["allow", "ok"]);
    assert.equal(ok.out.mergeMethod, "merge");
    assert.ok(!JSON.stringify(ok.out).includes("maintainer-required"));
  });
  test("极简档：strict 审查、verify 绿、H 包含 T：allow、squash", () => {
    const w = shared("minimal");
    const r = gate(w, w.green(only(w, 74), { review: STRICT }).number);
    assert.deepEqual(verdict(r), ["allow", "ok"]);
    assert.equal(r.out.mergeMethod, "squash");
    assert.equal(r.out.classId, "main-maintenance");
  });
  test("高保障档端到端：strict 审查加 verify 绿、只有 standard 审查、没有审查、verify 红四种状态，默认模式都是 deny maintainer-required、handoff maintainer，没有一个 allow；--as maintainer 依次 allow、review-invalid、review-pending、evidence-missing", () => {
    const w = shared("high");
    const states = [
      ["strict 审查加 verify 绿", { review: STRICT }, ["allow", "ok"]],
      ["只有 standard 审查", { review: { review: { checklist: "standard" } } }, ["deny", "review-invalid"]],
      ["没有审查", {}, ["wait", "review-pending"]],
      ["verify 红", { review: STRICT, evidence: { verify: { conclusion: "failure" } } }, ["deny", "evidence-missing"]],
    ];
    for (const [index, [name, green, expected]] of states.entries()) {
      const p = w.green(only(w, 75 + index), green);
      const byDefault = gate(w, p.number);
      assert.deepEqual(verdict(byDefault), ["deny", "maintainer-required"], name);
      assert.equal(byDefault.out.handoff, "maintainer", name);
      assert.equal(byDefault.out.mergeMethod, null, name);
      assert.equal(byDefault.code, 1, name);
      const asMaintainer = gate(w, p.number, ["--as", "maintainer"]);
      assert.deepEqual(verdict(asMaintainer), expected, name);
      if (expected[0] === "allow") {
        assert.equal(asMaintainer.out.classId, "main-maintenance");
        assert.equal(asMaintainer.out.mergeMethod, "merge");
        assert.equal(asMaintainer.out.handoff, null);
        assert.equal(asMaintainer.out.as, "maintainer");
      }
    }
  });
  test("三档并排：strict 审查加 verify 绿，标准档、极简档 allow，高保障档默认模式不 allow（只有高保障档不自动合并）", () => {
    const results = [["standard", "merge"], ["minimal", "squash"], ["high", null]].map(([kind, method]) => {
      const w = shared(kind);
      const r = gate(w, w.green(only(w, 80), { review: STRICT }).number);
      return [kind, r.out.decision, r.out.mergeMethod, method];
    });
    assert.deepEqual(results, [["standard", "allow", "merge", "merge"], ["minimal", "allow", "squash", "squash"], ["high", "deny", null, null]]);
  });
  test("板块 PR 夹带 docs/waivers.md：普通板块不成立，标准档（进 integration）与极简档（进 main）都 deny unclassified，标准档也不进 ordinary-path", () => {
    for (const kind of ["standard", "minimal"]) {
      const w = shared(kind);
      const r = gate(w, w.green(w.pr({ branch: "module/storefront", files: { ...STORE("nine" + kind.length), ...WAIVERS(90) } })).number);
      assert.deepEqual(verdict(r), ["deny", "unclassified"], kind);
      assert.ok(r.out.checks.codes.includes("waivers-in-module"), r.out.checks.codes.join());
    }
  });
  test("同一个夹带 PR，守卫（真实的受保护清单）也拒绝，消息提示撤回越界文件", () => {
    const w = shared("standard");
    const p = w.pr({ branch: "module/storefront", files: { ...STORE("nine-guard"), ...WAIVERS(91) } });
    const before = process.cwd();
    process.chdir(w.repo.dir);
    try {
      assert.throws(() => assertFileSet({
        base: p.target, head: p.head, baseBranch: "integration", headBranch: "module/storefront", list: fileURLToPath(new URL("../../protected-paths.txt", import.meta.url)),
      }), /撤回越界文件/);
    } finally {
      process.chdir(before);
    }
  });
  test("受保护清单登记了 docs/waivers.md（M1-B 已合入）", () => {
    assert.ok(readFileSync(new URL("../../protected-paths.txt", import.meta.url), "utf8").split(/\r?\n/).includes("^docs/waivers\\.md$"));
  });
  test("只改该文件 → main-maintenance；docs/waivers.md 加 docs/plan.md 仍是 main-maintenance", () => {
    const w = shared("standard");
    assert.equal(gate(w, w.green(only(w, 92), { review: STRICT }).number).out.classId, "main-maintenance");
    assert.equal(gate(w, w.green(only(w, 93, { "docs/plan.md": "# plan\n" }), { review: STRICT }).number).out.classId, "main-maintenance");
  });
  test("同时改 docs/waivers.md 与 docs/tier.md：三个档位都 deny maintainer-required（第一行仍按 docs/tier.md 命中）", () => {
    for (const kind of ["standard", "minimal", "high"]) {
      const w = shared(kind);
      const r = gate(w, w.green(only(w, 94, { "docs/tier.md": TIER(kind) })).number);
      assert.deepEqual(verdict(r), ["deny", "maintainer-required"], kind);
      assert.equal(r.out.handoff, "maintainer");
    }
  });
});

describe("⑩ --as maintainer：人工路径唯一的证据判定，只读", () => {
  const additive = (n) => ({ [mig("202601" + String(10 + n) + "000000_foundation_more.sql")]: "create table f" + n + " (id int);\n" });
  test("高保障档：fix/foundation-1 追加式地基迁移，审查通过、证据齐：allow，tier 仍是 high，as 是 maintainer，squash；没有审查：wait；地基修订缺记录：approval-record-missing", () => {
    const w = shared("high");
    const ok = gate(w, w.green(w.pr({ branch: "fix/foundation-101", files: additive(1) }), { review: true }).number, ["--as", "maintainer"]);
    assert.deepEqual(verdict(ok), ["allow", "ok"]);
    assert.deepEqual([ok.out.tier, ok.out.as, ok.out.mergeMethod, ok.out.handoff], ["high", "maintainer", "squash", null]);
    assert.deepEqual(verdict(gate(w, w.green(w.pr({ branch: "fix/foundation-102", files: additive(2) })).number, ["--as", "maintainer"])), ["wait", "review-pending"]);
    assert.deepEqual(verdict(gate(w, w.green(w.pr({ branch: "fix/foundation-103", files: HELPER(103) }), { review: STRICT }).number, ["--as", "maintainer"])), ["deny", "approval-record-missing"]);
  });
  test("高保障档的发布：假 debt.mjs 退出 1：deny debt-blocking；两份新迁移、上限 0：仍 allow，migrationCap 是 maintainer；新迁移含 drop table：deny bad-migration", () => {
    const two = { ...SHOP_FILES, [mig("20260103000000_storefront_more.sql")]: "create table m (id int);\n" };
    const debt = world("gate-high-release-debt", { tier: "high" });
    const pd = debt.release({ files: two });
    assert.deepEqual(verdict(gate(debt, pd.number, ["--as", "maintainer"], { debt: 1 })), ["deny", "debt-blocking"]);
    const cap = world("gate-high-release-cap", { tier: "high", cap: 0 });
    const pc = cap.release({ files: two });
    const allow = gate(cap, pc.number, ["--as", "maintainer"]);
    assert.deepEqual(verdict(allow), ["allow", "ok"]);
    assert.equal(allow.out.checks.migrationCap, "maintainer");
    assert.equal(allow.out.mergeMethod, "merge");
    const bad = world("gate-high-release-drop", { tier: "high", cap: 0 });
    const pb = bad.release({ files: { [mig("20260102000000_storefront_drop.sql")]: "drop table s;\n" } });
    assert.deepEqual(verdict(gate(bad, pb.number, ["--as", "maintainer"])), ["deny", "bad-migration"]);
  });
  test("配置文件 PR：只改 docs/tier.md 且目标 main：allow、classId maintainer-config，标准档 merge、极简档 squash；再加 src/a.ts：deny maintainer-config-mixed；同一 PR 默认模式：deny maintainer-required", () => {
    for (const [kind, method] of [["standard", "merge"], ["minimal", "squash"]]) {
      const w = shared(kind);
      const p = w.pr({ branch: "fix/docs-" + (110 + kind.length), base: "main", files: { "docs/tier.md": TIER(kind) } });
      const ok = gate(w, p.number, ["--as", "maintainer"]);
      assert.deepEqual(verdict(ok), ["allow", "ok"], kind);
      assert.deepEqual([ok.out.classId, ok.out.mergeMethod, ok.out.checks.scope], ["maintainer-config", method, "pass"], kind);
      assert.deepEqual(verdict(gate(w, p.number)), ["deny", "maintainer-required"], kind);
      const mixed = w.pr({ branch: "fix/docs-" + (120 + kind.length), base: "main", files: { "docs/tier.md": TIER(kind), "src/a.ts": "x\n" } });
      assert.deepEqual(verdict(gate(w, mixed.number, ["--as", "maintainer"])), ["deny", "maintainer-config-mixed"], kind);
    }
  });
  test("授权文件同样（任何档位默认模式都 maintainer-required，不论目标与审查）；目标是 integration 的配置 PR 在 --as maintainer 下也是 mixed", () => {
    for (const kind of ["standard", "minimal", "high"]) {
      const w = shared(kind);
      const p = w.green(w.pr({ branch: "fix/docs-130", base: "main", files: { "docs/ops/authorizations.md": "# 授权清单\n\n## 预授权\n\nprodMigrationMaxFiles: 3\n" } }), { review: STRICT });
      assert.deepEqual(verdict(gate(w, p.number)), ["deny", "maintainer-required"], kind);
    }
    const w = shared("standard");
    const onIntegration = w.pr({ branch: "fix/foundation-131", files: { "docs/tier.md": TIER("standard") } });
    assert.deepEqual(verdict(gate(w, onIntegration.number, ["--as", "maintainer"])), ["deny", "maintainer-config-mixed"]);
  });
  test("第十五轮：只改 docs/waivers.md 且目标 main 是 main-maintenance（不是 maintainer-config），高保障档 strict 审查通过时 allow；docs/tier.md 加 docs/waivers.md：deny maintainer-config-mixed", () => {
    const w = shared("high");
    const ok = gate(w, w.green(w.pr({ branch: "fix/docs-140", base: "main", files: WAIVERS(140) }), { review: STRICT }).number, ["--as", "maintainer"]);
    assert.deepEqual(verdict(ok), ["allow", "ok"]);
    assert.equal(ok.out.classId, "main-maintenance");
    const mixed = w.pr({ branch: "fix/docs-141", base: "main", files: { ...WAIVERS(141), "docs/tier.md": TIER("high") } });
    assert.deepEqual(verdict(gate(w, mixed.number, ["--as", "maintainer"])), ["deny", "maintainer-config-mixed"]);
  });
  test("--as reviewer：退出 2，标准输出为空；别的多余参数也是 2", () => {
    const w = shared("standard");
    const p = w.pr({ branch: "fix/docs-150", base: "main", files: WAIVERS(150) });
    for (const args of [["--as", "reviewer"], ["--as"], ["--bogus"], ["--as", "maintainer", "--as", "maintainer"]]) {
      const r = w.gate(p.number, args);
      assert.equal(r.code, 2, args.join(" "));
      assert.equal(r.out, null);
    }
  });
});

describe("⑪ 债务门与 ④ 可信副本", () => {
  const releaseWorld = () => {
    const w = world("gate-debt", { tier: "standard", cap: 1 });
    return [w, w.release()];
  };
  test("假 debt.mjs 退出 0：checks.debtG2 是 pass，allow；调用参数是 check --gate G2 --ref <发布头>", () => {
    const [w, p] = releaseWorld();
    const r = gate(w, p.number);
    assert.deepEqual(verdict(r), ["allow", "ok"]);
    assert.equal(r.out.checks.debtG2, "pass");
    assert.deepEqual(w.debtCalls, [["check", "--gate", "G2", "--ref", p.head, "--full"]]);
  });
  for (const [code, reason] of [[1, "debt-blocking"], [2, "debt-ledger-missing"], [3, "debt-ledger-stale"], ["missing", "debt-gate-unavailable"], [4, "debt-gate-unavailable"], [7, "debt-gate-unavailable"], ["failed", "debt-gate-unavailable"]]) {
    test("债务门退出 " + code + "：deny " + reason + "，没有 checks.debtG2", () => {
      const [w, p] = releaseWorld();
      const r = gate(w, p.number, [], { debt: code });
      assert.deepEqual(verdict(r), ["deny", reason]);
      assert.equal(r.out.checks.debtG2, undefined);
      assert.equal(r.out.handoff, null);
    });
  }
});

describe("⑤ 审查产物里多一个键：deny review-invalid", () => {
  test("把完整回执放进 review.json（多一个键）", () => {
    const w = shared("standard");
    const p = w.green(w.pr({ branch: "fix/foundation-160", files: HELPER(160 + 1000) }), { review: { review: { checklist: "strict", extra: { receipt: "full" } } } });
    assert.deepEqual(verdict(gate(w, p.number)), ["deny", "review-invalid"]);
  });
});

describe("⑫ 交付开关翻转：不触发严格审查（接口审查 F2）", () => {
  const FLAG = (name, value) => ({ ["e2e/acceptance/delivered/" + name + ".json"]: '{"delivered":' + value + "}\n" });
  test("极简档 module/storefront → main：改动是业务文件加 storefront 开关 false→true，两项都绿、H 包含 T、没有任何审查：allow squash，没有核验审查；strictReviewTriggers 返回 []", () => {
    const w = shared("minimal");
    const p = w.green(w.pr({ branch: "module/storefront", files: { ...STORE("twelve1"), ...FLAG("storefront", true) } }));
    const r = gate(w, p.number);
    assert.deepEqual(verdict(r), ["allow", "ok"]);
    assert.equal(r.out.mergeMethod, "squash");
    assert.equal(r.out.checks.review, undefined);
    assert.deepEqual(r.io.downloadArtifact.calls, []);
    const readBlob = (side, path) => w.repo.git("show", (side === "base" ? p.target : p.head) + ":" + path).trim();
    assert.deepEqual(strictReviewTriggers([{ path: "e2e/acceptance/delivered/storefront.json", status: "M", oldMode: "100644", newMode: "100644" }], { headBranch: "module/storefront", readBlob }), []);
  });
  test("readBlob 的 base 侧口径：读开关旧内容用的是 show <T 的 40 位提交号>:<路径>，读新内容才是 H", () => {
    const w = shared("minimal");
    const p = w.green(w.pr({ branch: "module/storefront", files: { ...STORE("twelve1b"), ...FLAG("storefront", true) } }));
    const shows = [];
    const io = {
      git: (...a) => {
        if (a[0] === "show") shows.push(a[1]);
        return w.repo.git(...a).trim();
      },
    };
    process.env.GITHUB_REPOSITORY = REPO;
    const fake = { ...io, api: fakeApi(w.routes), downloadArtifact: fakeArtifacts(w.artifacts), repository: () => REPO, runDebt: () => 0 };
    const out = JSON.parse(run(["--pr", String(p.number)], fake).stdout);
    assert.equal(out.decision, "allow");
    const path = "e2e/acceptance/delivered/storefront.json";
    assert.ok(shows.includes(p.target + ":" + path), "读旧内容用 T：" + shows.join());
    assert.ok(shows.includes(p.head + ":" + path), "读新内容用 H");
    assert.ok(!shows.some((spec) => /^[0-9a-f]{40}:/.test(spec) && spec.endsWith(path) && ![p.target, p.head].includes(spec.slice(0, 40))), "没有读过 T 与 H 以外的提交");
  });
  test("反向翻转（true→false）：守卫状态为失败时 deny evidence-missing；人为把守卫设绿（模拟守卫失灵），本入口复核挡住它：wait review-pending，补 strict 审查后才 allow", () => {
    const w = world("gate-flip-reverse", { tier: "minimal" });
    w.advance("main", FLAG("storefront", true));
    const real = w.green(w.pr({ branch: "module/storefront", files: { ...STORE("twelve2"), ...FLAG("storefront", false) } }), { evidence: { guard: { state: "failure" } } });
    assert.deepEqual(verdict(gate(w, real.number)), ["deny", "evidence-missing"]);
    const broken = w.green(w.pr({ branch: "module/storefront", files: { ...STORE("twelve3"), ...FLAG("storefront", false) } }));
    assert.deepEqual(verdict(gate(w, broken.number)), ["wait", "review-pending"]);
    w.chain.review(broken.head, broken.number, STRICT);
    assert.deepEqual(verdict(gate(w, broken.number)), ["allow", "ok"]);
  });
  test("别的板块的开关、新增开关文件：都不豁免（strictReviewTriggers 含该路径），module PR 在没有审查时 wait review-pending", () => {
    const w = shared("minimal");
    const other = w.green(w.pr({ branch: "module/storefront", files: { ...STORE("twelve4"), ...FLAG("none", true) } }));
    assert.deepEqual(verdict(gate(w, other.number)), ["wait", "review-pending"]);
    const added = w.green(w.pr({ branch: "module/storefront", files: { ...STORE("twelve5"), ...FLAG("brand-new", true) } }));
    assert.deepEqual(verdict(gate(w, added.number)), ["wait", "review-pending"]);
    const readBlob = () => '{"delivered":false}';
    for (const [headBranch, name] of [["module/storefront", "none"], ["fix/foundation-3", "storefront"]]) {
      assert.deepEqual(strictReviewTriggers([{ path: "e2e/acceptance/delivered/" + name + ".json", status: "M", oldMode: "100644", newMode: "100644" }], { headBranch, readBlob }),
        ["e2e/acceptance/delivered/" + name + ".json"], headBranch);
    }
  });
});

describe("⑬ 超出预授权的人工接手（接口审查 F4）", () => {
  const two = { ...SHOP_FILES, [mig("20260103000000_storefront_more.sql")]: "create table m (id int);\n" };
  const setup = (name, options = {}) => {
    const w = world("gate-cap-" + name, { tier: "standard", cap: 1 });
    return [w, w.release({ files: two, ...options })];
  };
  test("默认模式：deny migration-cap、handoff maintainer，review、evidence、debtG2 都是 pass，migrationCap 是 fail，mergeMethod null，退出 1", () => {
    const [w, p] = setup("default");
    const r = gate(w, p.number);
    assert.deepEqual(verdict(r), ["deny", "migration-cap"]);
    assert.equal(r.out.handoff, "maintainer");
    assert.deepEqual([r.out.checks.review, r.out.checks.evidence, r.out.checks.debtG2, r.out.checks.migrationCap], ["pass", "pass", "pass", "fail"]);
    assert.equal(r.out.mergeMethod, null);
    assert.equal(r.code, 1);
  });
  test("同一 PR 加 --as maintainer：allow，migrationCap 是 maintainer，handoff 为 null，as 是 maintainer", () => {
    const [w, p] = setup("maintainer");
    const r = gate(w, p.number, ["--as", "maintainer"]);
    assert.deepEqual(verdict(r), ["allow", "ok"]);
    assert.deepEqual([r.out.checks.migrationCap, r.out.handoff, r.out.as], ["maintainer", null, "maintainer"]);
  });
  test("上限够了（上限 2）：第三关通过，allow，migrationCap 是 pass", () => {
    const w = world("gate-cap-ok", { tier: "standard", cap: 2 });
    const r = gate(w, w.release({ files: two }).number);
    assert.deepEqual(verdict(r), ["allow", "ok"]);
    assert.equal(r.out.checks.migrationCap, "pass");
    assert.equal(r.out.mergeMethod, "merge");
    assert.equal(r.out.classId, "release");
  });
  test("维护者路径一关不少：去掉审查 wait review-pending；债务门退出 1 deny debt-blocking；迁移含 drop table deny bad-migration（handoff 为 null）；integration-schema 不可信 deny evidence-missing", () => {
    const noReview = setup("no-review", { review: false });
    assert.deepEqual(verdict(gate(noReview[0], noReview[1].number, ["--as", "maintainer"])), ["wait", "review-pending"]);
    const debt = setup("debt");
    assert.deepEqual(verdict(gate(debt[0], debt[1].number, ["--as", "maintainer"], { debt: 1 })), ["deny", "debt-blocking"]);
    const drop = world("gate-cap-drop", { tier: "standard", cap: 1 });
    const pd = drop.release({ files: { ...SHOP_FILES, [mig("20260103000000_storefront_drop.sql")]: "drop table s;\n" } });
    for (const args of [[], ["--as", "maintainer"]]) {
      const r = gate(drop, pd.number, args);
      assert.deepEqual(verdict(r), ["deny", "bad-migration"]);
      assert.equal(r.out.handoff, null);
    }
    const noSchema = setup("schema", { schema: false });
    noSchema[0].addStatus(noSchema[1].head, { context: "integration-schema", state: "success", creator: { login: "someone" }, target_url: "https://github.com/" + REPO + "/actions/runs/900" });
    noSchema[0].routes["actions/runs/900"] = { id: 900, repository: { full_name: REPO }, head_branch: "main", event: "workflow_run", path: ".github/workflows/migrate-integration.yml@refs/heads/main", conclusion: "success" };
    assert.deepEqual(verdict(gate(noSchema[0], noSchema[1].number, ["--as", "maintainer"])), ["deny", "evidence-missing"]);
  });
  test("发布的其他关：guard 状态绑的目标过期 deny release-check；guard 还没出结果 wait；缺 playwright 产物 deny evidence-missing；缺 e2e wait evidence-pending；integration-schema 还没出 wait", () => {
    const stale = world("gate-rel-stale", { tier: "standard", cap: 1 });
    const ps = stale.release({ guardTarget: hex(3) });
    const staleOut = gate(stale, ps.number);
    assert.deepEqual(verdict(staleOut), ["deny", "release-check"]);
    assert.equal(staleOut.out.checks.guardTarget, "stale");
    const noGuard = world("gate-rel-noguard", { tier: "standard", cap: 1 });
    const pg = noGuard.release({ evidence: { guard: { present: false } } });
    assert.deepEqual(verdict(gate(noGuard, pg.number)), ["wait", "evidence-pending"]);
    const noPw = world("gate-rel-pw", { tier: "standard", cap: 1 });
    assert.deepEqual(verdict(gate(noPw, noPw.release({ playwright: false }).number)), ["deny", "evidence-missing"]);
    const noE2e = world("gate-rel-e2e", { tier: "standard", cap: 1 });
    assert.deepEqual(verdict(gate(noE2e, noE2e.release({ e2e: false }).number)), ["wait", "evidence-pending"]);
    const noSchema = world("gate-rel-schema", { tier: "standard", cap: 1 });
    assert.deepEqual(verdict(gate(noSchema, noSchema.release({ schema: false }).number)), ["wait", "evidence-pending"]);
  });
  test("合并前 main 前进了：guard 状态描述里绑的目标过期，deny release-check（要让 guard 重跑）", () => {
    const w = world("gate-rel-github", { tier: "standard", cap: 1 });
    const p = w.release();
    w.advance("main", { ".github/workflows/ci.yml": "name: ci v2\n" });
    const r = gate(w, p.number);
    assert.deepEqual(verdict(r), ["deny", "release-check"]);
  });
  test("playwright 报告必须来自判定出可信 e2e 状态的那一次运行：同一提交上另一次成功的 e2e.yml 运行有报告也不行；证据文件缺运行号、提交号不符、运行失败、路径或事件不对都拒绝（审查发现 9）", () => {
    const w = world("gate-pw-bind", { tier: "standard", cap: 1 });
    const p = w.release();
    const key = (n) => n + "/e2e-" + p.head;
    const good = gate(w, p.number);
    assert.deepEqual(verdict(good), ["allow", "ok"]);
    // 同一提交上还有一次成功的 e2e.yml 运行（951），它有报告；被绑定的 950 没有。旧写法（找同一提交上任意一次成功运行）会放行。
    w.routes["actions/runs/950/artifacts?per_page=100"] = [{ artifacts: [] }];
    w.routes["actions/runs/951"] = { id: 951, head_sha: p.head, conclusion: "success", repository: { full_name: REPO }, path: ".github/workflows/e2e.yml@refs/heads/main", event: "deployment_status" };
    w.routes["actions/runs/951/artifacts?per_page=100"] = [{ artifacts: [{ name: "playwright-" + p.head }] }];
    const other = gate(w, p.number);
    assert.deepEqual(verdict(other), ["deny", "evidence-missing"]);
    assert.equal(other.out.checks.e2e, "no-playwright");
    w.routes["actions/runs/950/artifacts?per_page=100"] = [{ artifacts: [{ name: "playwright-" + p.head }] }];
    assert.deepEqual(verdict(gate(w, p.number)), ["allow", "ok"]);
    const original = structuredClone(w.artifacts[key(220)]);
    const bound = structuredClone(w.routes["actions/runs/950"]);
    const broken = [
      ["证据文件没有运行号（旧格式）", () => { delete w.artifacts[key(220)].e2eRunId; }],
      ["证据文件记的是 PR 预览的子集运行（integration: false），尽管那次运行也上传了 playwright 报告", () => { w.artifacts[key(220)].integration = false; }],
      ["证据文件没有记运行模式（旧格式）", () => { delete w.artifacts[key(220)].integration; }],
      ["运行模式不是布尔的 true", () => { w.artifacts[key(220)].integration = "true"; }],
      ["运行号不是正整数", () => { w.artifacts[key(220)].e2eRunId = "950"; }],
      ["证据文件里的提交号不是这个头", () => { w.artifacts[key(220)].sha = hex(7); }],
      ["证据文件读不出", () => { delete w.artifacts[key(220)]; }],
      ["被绑定的运行失败了", () => { w.routes["actions/runs/950"].conclusion = "failure"; }],
      ["被绑定的运行是另一个提交的", () => { w.routes["actions/runs/950"].head_sha = hex(7); }],
      ["被绑定的运行不是 e2e.yml", () => { w.routes["actions/runs/950"].path = ".github/workflows/other.yml@refs/heads/main"; }],
      ["被绑定的运行事件不对", () => { w.routes["actions/runs/950"].event = "push"; }],
      ["被绑定的运行不在本仓库", () => { w.routes["actions/runs/950"].repository = { full_name: "fork/shop" }; }],
    ];
    for (const [name, damage] of broken) {
      w.artifacts[key(220)] = structuredClone(original);
      w.routes["actions/runs/950"] = structuredClone(bound);
      damage();
      const r = gate(w, p.number);
      assert.deepEqual(verdict(r), ["deny", "evidence-missing"], name);
      assert.equal(r.out.checks.e2e, "no-playwright", name);
    }
  });
  // 第二轮审查中 8：同一个 e2e.yml 对 PR 预览跑子集、对 integration 部署跑全量，两条路径上传同名的 playwright 报告；发布门禁只认可信发布端记为 integration（全量）的那次。
  test("同一提交上成功的 PR 子集运行（带 playwright 报告）不能满足发布门禁：状态绑定的是子集运行时拒绝；绑定全量运行时放行", () => {
    const w = world("gate-pw-mode", { tier: "standard", cap: 1 });
    const p = w.release();
    const key = "220/e2e-" + p.head;
    assert.equal(w.artifacts[key].integration, true, "前提：夹具里的可信 e2e 判定的是 integration 全量运行");
    assert.deepEqual(verdict(gate(w, p.number)), ["allow", "ok"]);
    w.artifacts[key] = { ...w.artifacts[key], integration: false };
    assert.equal(w.routes["actions/runs/950/artifacts?per_page=100"][0].artifacts.some(({ name }) => name === "playwright-" + p.head), true, "子集运行也有同名报告");
    const got = gate(w, p.number);
    assert.deepEqual(verdict(got), ["deny", "evidence-missing"]);
    assert.equal(got.out.checks.e2e, "no-playwright");
    w.artifacts[key] = { ...w.artifacts[key], integration: true };
    assert.deepEqual(verdict(gate(w, p.number)), ["allow", "ok"]);
  });
  test("发布头缺审查 wait；审查清单不是 strict（发布改了交付开关）deny review-invalid；高保障档默认模式 maintainer-required；极简档没有发布行", () => {
    const w = world("gate-rel-review", { tier: "standard", cap: 1 });
    assert.deepEqual(verdict(gate(w, w.release({ review: false }).number)), ["wait", "review-pending"]);
    const flags = world("gate-rel-strict", { tier: "standard", cap: 1 });
    const p = flags.release({ files: { ...SHOP_FILES, "e2e/acceptance/delivered/storefront.json": '{"delivered":true}\n' }, review: { review: { checklist: "standard" } } });
    assert.deepEqual(verdict(gate(flags, p.number)), ["deny", "review-invalid"]);
    const high = world("gate-rel-high", { tier: "high", cap: 1 });
    const ph = high.release();
    assert.deepEqual(verdict(gate(high, ph.number)), ["deny", "maintainer-required"]);
    const minimal = world("gate-rel-minimal", { tier: "minimal", twoLayer: true });
    const pm = minimal.release();
    assert.deepEqual(verdict(gate(minimal, pm.number)), ["deny", "unclassified"]);
  });
});

describe("⑭ 终端直调与绑定（接口审查 F5）", () => {
  test("--expect-head 是旧头、PR 当前头已前进：deny head-changed，checks 为空，没有查头上的状态", () => {
    const w = world("gate-expect-head", { tier: "standard" });
    const p = w.green(w.pr({ branch: "fix/foundation-170", files: HELPER(170) }), { review: STRICT });
    const stale = p.head;
    const next = w.repo.squashOnto(p.target, HELPER(171), "pr head 2");
    w.repo.git("update-ref", "refs/pull/" + p.number + "/head", next);
    w.routes["pulls/" + p.number].head.sha = next;
    const r = gate(w, p.number, ["--expect-head", stale]);
    assert.deepEqual(verdict(r), ["deny", "head-changed"]);
    assert.deepEqual(r.out.checks, {});
    assert.equal(r.out.head, next, "输出的是这次实际判定的头");
    assert.equal(r.io.api.calls.some(({ endpoint }) => endpoint.includes("/statuses")), false);
  });
  test("--expect-target 是旧目标、目标已前进：deny target-changed，checks 为空", () => {
    const w = world("gate-expect-target", { tier: "standard" });
    const p = w.green(w.pr({ branch: "fix/foundation-172", files: HELPER(172) }));
    w.advance("integration", { "docs/other.md": "later\n" });
    const r = gate(w, p.number, ["--expect-target", p.target]);
    assert.deepEqual(verdict(r), ["deny", "target-changed"]);
    assert.deepEqual(r.out.checks, {});
    assert.equal(r.out.target, w.repo.rev("integration"));
  });
  test("参数不是 40 位小写十六进制：退出 2，标准输出为空", () => {
    const w = shared("standard");
    const p = w.pr({ branch: "fix/foundation-173", files: HELPER(173) });
    for (const args of [["--expect-head", "abc"], ["--expect-target", hex(1).toUpperCase()], ["--expect-head"]]) {
      const r = w.gate(p.number, args);
      assert.equal(r.code, 2, args.join(" "));
      assert.equal(r.out, null);
    }
  });
  test("--as maintainer --expect-head <当前头>：配置文件混改 PR deny maintainer-config-mixed；标准档地基修订缺记录 deny approval-record-missing；没有审查 wait；输出的 head、target 是实际判定的那一对", () => {
    const w = shared("standard");
    const mixed = w.pr({ branch: "fix/docs-174", base: "main", files: { "docs/tier.md": TIER("standard"), "src/a.ts": "x\n" } });
    assert.deepEqual(verdict(gate(w, mixed.number, ["--as", "maintainer", "--expect-head", mixed.head])), ["deny", "maintainer-config-mixed"]);
    const repair = w.green(w.pr({ branch: "fix/foundation-175", files: HELPER(175) }), { review: STRICT });
    const r = gate(w, repair.number, ["--as", "maintainer", "--expect-head", repair.head]);
    assert.deepEqual(verdict(r), ["deny", "approval-record-missing"]);
    assert.deepEqual([r.out.head, r.out.target], [repair.head, repair.target]);
    const bare = w.green(w.pr({ branch: "fix/foundation-176", files: HELPER(176) }));
    assert.deepEqual(verdict(gate(w, bare.number, ["--as", "maintainer", "--expect-head", bare.head])), ["wait", "review-pending"]);
  });
  test("默认模式下传同样的 --expect-head 结果与不传相同（只多一道比对）", () => {
    const w = shared("standard");
    const p = w.green(w.pr({ branch: "fix/foundation-177", files: HELPER(177) }), { review: STRICT });
    const plain = gate(w, p.number).out;
    const bound = gate(w, p.number, ["--expect-head", p.head, "--expect-target", p.target]).out;
    assert.deepEqual(bound, plain);
  });
});

describe("意外情形：失败即关", () => {
  test("档位读不出（main 上没有 docs/tier.md 或有两行）：deny tier-unavailable", () => {
    const missing = world("gate-no-tier", { tier: "standard" });
    const p = missing.pr({ branch: "fix/foundation-180", files: HELPER(180) });
    missing.advance("main", { "docs/tier.md": null });
    assert.deepEqual(verdict(gate(missing, p.number)), ["deny", "tier-unavailable"]);
    const twice = world("gate-two-tier", { tier: "standard" });
    const q = twice.pr({ branch: "fix/foundation-181", files: HELPER(181) });
    twice.advance("main", { "docs/tier.md": "tier: standard\ntier: high\n" });
    assert.deepEqual(verdict(gate(twice, q.number)), ["deny", "tier-unavailable"]);
  });
  test("PR 已关闭或已合并：deny pr-not-open；与目标冲突：deny merge-conflict；来自别的仓库：deny unclassified", () => {
    const w = world("gate-odd", { tier: "standard" });
    const closed = w.pr({ branch: "fix/foundation-182", files: HELPER(182), state: "closed" });
    assert.deepEqual(verdict(gate(w, closed.number)), ["deny", "pr-not-open"]);
    w.advance("integration", HELPER(183));
    const conflict = w.pr({ branch: "fix/foundation-183", files: HELPER(184), onto: w.boot });
    assert.deepEqual(verdict(gate(w, conflict.number)), ["deny", "merge-conflict"]);
    const fork = w.green(w.pr({ branch: "fix/foundation-185", files: HELPER(185), sameRepo: false }), { review: STRICT });
    assert.deepEqual(verdict(gate(w, fork.number)), ["deny", "unclassified"]);
  });
  test("接口出意外（PR 不存在）：deny gate-error，不放行，退出 1，错误写到标准错误", () => {
    const w = shared("standard");
    const r = w.gate(99999);
    assert.equal(r.code, 1);
    assert.equal(r.out.decision, "deny");
    assert.equal(r.out.reason, "gate-error");
    assert.match(r.stderr, /no route/);
  });
});

describe("D1 清单 PR（① M3-B 1.9b 的 d1-intake 行；注入的假行排在真行之后，被真行遮住）", () => {
  const d1Row = {
    id: "d1-intake", label: "D1 清单", base: "main", head: /^d1\//, enabled: true, disabledAt: null, sql: "不许改迁移", preview: "不预览", evidence: "head-checks", guardExempt: false,
    merge: "merge", owner: () => null,
    rule: (facts) => ((facts.changes ?? []).length > 0 && facts.changes.every(({ path }) => path.startsWith("docs/intake-checklist")) ? { ok: true } : { ok: false, code: "d1-paths", reason: "只许改清单文件" }),
  };
  const table = [...CLASS_TABLE, d1Row];
  const d1 = (w, name, green = {}) => {
    const p = w.green(w.pr({ branch: "d1/2026-01-31-" + name, base: "main", files: { "docs/intake-checklist.json": '{"n":' + name + "}\n" } }), green);
    return p;
  };
  // w.gate 的 io 里没有 classTable，这里直接构造带表的 io。
  function withTable(w, number, args = []) {
    process.env.GITHUB_REPOSITORY = REPO;
    const io = {
      git: (...a) => w.repo.git(...a).trim(), api: fakeApi(w.routes), downloadArtifact: fakeArtifacts(w.artifacts), repository: () => REPO, runDebt: () => 0, classTable: table,
    };
    const out = run(["--pr", String(number), ...args], io);
    return check({ code: out.code, out: JSON.parse(out.stdout), io });
  }
  test("极简档：allow、squash；verify 红、没有 e2e 时仍 allow（只要头上可信的 guard）", () => {
    const w = shared("minimal");
    const ok = withTable(w, d1(w, "1").number);
    assert.deepEqual(verdict(ok), ["allow", "ok"]);
    assert.equal(ok.out.mergeMethod, "squash");
    assert.equal(ok.out.classId, "d1-intake");
    const redVerify = withTable(w, d1(w, "2", { evidence: { verify: { conclusion: "failure" }, e2e: { present: false }, vercel: { present: false } } }).number);
    assert.deepEqual(verdict(redVerify), ["allow", "ok"]);
  });
  test("标准档：缺审查 wait；审查通过 allow、mergeMethod merge；高保障档：deny maintainer-required", () => {
    const w = shared("standard");
    assert.deepEqual(verdict(withTable(w, d1(w, "3").number)), ["wait", "review-pending"]);
    const ok = withTable(w, d1(w, "4", { review: true }).number);
    assert.deepEqual(verdict(ok), ["allow", "ok"]);
    assert.equal(ok.out.mergeMethod, "merge");
    const high = shared("high");
    assert.deepEqual(verdict(withTable(high, d1(high, "5", { review: true }).number)), ["deny", "maintainer-required"]);
  });
  test("守卫状态只在旧头 H0 上、当前头是 H1：wait（头变了旧证据不能替代）", () => {
    const w = world("gate-d1-head", { tier: "minimal" });
    const p = d1(w, "6");
    const h0 = p.head;
    const next = w.repo.squashOnto(p.target, { "docs/intake-checklist.json": '{"n":7}\n' }, "d1 head 2");
    w.repo.git("update-ref", "refs/pull/" + p.number + "/head", next);
    w.routes["pulls/" + p.number].head.sha = next;
    w.routes["commits/" + next + "/statuses?per_page=100"] = [[]];
    w.routes["commits/" + next + "/check-runs?filter=latest&per_page=100"] = [{ check_runs: [] }];
    assert.notEqual(h0, next);
    assert.deepEqual(verdict(withTable(w, p.number)), ["wait", "evidence-pending"]);
  });
  test("目标改成 integration：d1-intake 不成立（deny unclassified）", () => {
    const w = shared("standard");
    const p = w.green(w.pr({ branch: "d1/2026-01-31-8", base: "integration", files: { "docs/intake-checklist.json": '{"n":8}\n' } }), { review: true });
    assert.deepEqual(verdict(withTable(w, p.number)), ["deny", "unclassified"]);
  });
  test("规则集读不出（接口出错）：极简档 d1-intake 只要头上可信的 guard，照样 allow，不是 required-checks-unavailable（审查发现 7）", () => {
    const w = world("gate-d1-rules-down", { tier: "minimal" });
    w.routes["rules/branches/main"] = () => {
      throw new Error("HTTP 500");
    };
    const ok = withTable(w, d1(w, "10").number);
    assert.deepEqual(verdict(ok), ["allow", "ok"]);
    assert.equal(ok.out.checks.requiredChecks, "pass");
    const noGuard = withTable(w, d1(w, "11", { evidence: { guard: { present: false } } }).number);
    assert.deepEqual(verdict(noGuard), ["wait", "evidence-pending"]);
  });
});

describe("③ 每个 allow 都有 mergeMethod，值等于命中行的 merge（发布行为 merge）", () => {
  test("标准档发布 merge；极简档目标 main 一律 squash；标准档其余类别取行里的值", () => {
    const rel = world("gate-methods", { tier: "standard", cap: 1 });
    assert.equal(gate(rel, rel.release().number).out.mergeMethod, "merge");
    const w = shared("standard");
    const skin = gate(w, w.green(w.pr({ branch: "skin/glow", files: { "DESIGN.md": "# glow\n" } }), { review: true }).number);
    assert.deepEqual([skin.out.decision, skin.out.mergeMethod, skin.out.classId], ["allow", "squash", "skin"]);
    const main = gate(w, w.green(w.pr({ branch: "fix/docs-190", base: "main", files: { "docs/plan.md": "# p\n" } }), { review: STRICT }).number);
    assert.deepEqual([main.out.decision, main.out.mergeMethod, main.out.classId], ["allow", "merge", "main-maintenance"]);
  });
});

describe("main 同步：合并前重做预演的来源时效（2.15 修复 1 交接）", () => {
  test("来源没有过期：标准档 allow；main 之后又改了同一文件（来源过期）：deny unclassified，原因 sync-source-stale", () => {
    const w = world("gate-sync", { tier: "standard" });
    const source = w.advance("main", { "docs/plan.md": "# plan v2\n" });
    const head = w.repo.squashOnto(w.repo.rev("integration"), { "docs/plan.md": "# plan v2\n" }, "Sync main\n\nSync-Source: " + source);
    w.repo.git("update-ref", "refs/pull/60/head", head);
    w.routes["pulls/60"] = { number: 60, state: "open", base: { ref: "integration" }, head: { ref: "sync/main-1", sha: head, repo: { full_name: REPO } }, merged_at: null, merge_commit_sha: null };
    w.green({ number: 60, head });
    w.chain.review(head, 60, {});
    const fresh = gate(w, 60);
    assert.deepEqual(verdict(fresh), ["allow", "ok"]);
    assert.equal(fresh.out.classId, "main-sync");
    w.advance("main", { "docs/plan.md": "# plan v3\n" });
    const stale = gate(w, 60);
    assert.deepEqual(verdict(stale), ["deny", "unclassified"]);
    assert.equal(stale.out.checks.code, "sync-source-stale");
  });
});

describe("合并后核对第一父（--post-merge；2.15 修复 1 交接）", () => {
  test("合并提交的第一父等于判定时的目标：ok；目标在判定与合并之间前进了：target-moved，退出 1", () => {
    const w = world("gate-post", { tier: "standard" });
    const p = w.green(w.pr({ branch: "skin/glow", files: { "DESIGN.md": "# glow\n" } }), { review: true });
    const decided = gate(w, p.number).out;
    assert.equal(decided.decision, "allow");
    process.env.GITHUB_REPOSITORY = REPO;
    const io = () => ({ git: (...a) => w.repo.git(...a).trim(), api: fakeApi(w.routes), downloadArtifact: fakeArtifacts(w.artifacts), repository: () => REPO, runDebt: () => 0 });
    const squash = w.repo.squashOnto("integration", { "DESIGN.md": "# glow\n" }, "squash");
    w.routes["pulls/" + p.number] = { ...w.routes["pulls/" + p.number], state: "closed", merged_at: "2026-01-02T00:00:00Z", merge_commit_sha: squash };
    const good = run(["--post-merge", "--pr", String(p.number), "--expect-target", decided.target], io());
    assert.equal(good.code, 0);
    assert.deepEqual(JSON.parse(good.stdout), { ok: true, reason: "ok", mergeCommit: squash, firstParent: decided.target, expectedTarget: decided.target });
    const moved = run(["--post-merge", "--pr", String(p.number), "--expect-target", hex(5)], io());
    assert.equal(moved.code, 1);
    assert.equal(JSON.parse(moved.stdout).reason, "target-moved");
  });
  test("PR 还没合并：not-merged，退出 1；用法：缺 --expect-target、带 --as 都是 2", () => {
    const w = shared("standard");
    const p = w.pr({ branch: "fix/foundation-200", files: HELPER(200) });
    process.env.GITHUB_REPOSITORY = REPO;
    const io = { git: (...a) => w.repo.git(...a).trim(), api: fakeApi(w.routes), downloadArtifact: fakeArtifacts(w.artifacts), repository: () => REPO };
    const open = run(["--post-merge", "--pr", String(p.number), "--expect-target", hex(5)], io);
    assert.equal(open.code, 1);
    assert.equal(JSON.parse(open.stdout).reason, "not-merged");
    for (const args of [["--post-merge", "--pr", "5"], ["--post-merge", "--pr", "5", "--expect-target", hex(5), "--as", "maintainer"]]) assert.equal(run(args, io).code, 2, args.join(" "));
  });
});

describe("⑯ 极简档批准记录的签发顺序（接口审查 F22、F23，RD-29）：先合修订、后追加记录", () => {
  // 极简档 fix/foundation-4（PR 12）：先 squash 合并修订得 S（S^1 === T），再用 S 的第一父与树生成记录，追加到 approval/pr-12，合入得 R。
  function flow(name) {
    const w = world("gate-order-" + name, { tier: "minimal" });
    const p = w.green(w.pr({ number: 12, branch: "fix/foundation-4", files: HELPER(204) }), { review: STRICT });
    const T = p.target;
    const first = gate(w, 12);
    const S = w.repo.squashOnto("main", HELPER(204), "squash fix/foundation-4");
    w.repo.setRemote("main", S);
    return { w, p, T, first, S };
  }
  const gitIo = (w) => ({ git: (...a) => w.repo.git(...a).trim() });
  const printed = (w, S, p) => {
    const io = gitIo(w);
    const target = w.repo.git("rev-parse", S + "^").trim();
    const tree = w.repo.tree(S);
    return printApproval({
      pr: 12, targetSha: target, headSha: p.head, tree, changes: changesBetween(target, S, io), headBranch: "fix/foundation-4", baseBranch: "main", modules: [],
      existingTimestamps: new Set(["20260101000000"]), review: { headSha: p.head, runId: 712 },
    }, io);
  };

  test("第一次：allow、followUp approval-record、checks.approval post-merge，没有 approval-record-missing；记录绑定实际第一父与树，带 review", () => {
    const { first, T, S, w, p } = flow("first");
    assert.deepEqual(verdict(first), ["allow", "ok"]);
    assert.equal(first.out.followUp, "approval-record");
    assert.equal(first.out.checks.approval, "post-merge");
    assert.equal(first.out.mergeMethod, "squash");
    assert.ok(!JSON.stringify(first.out).includes("approval-record-missing"));
    assert.equal(w.repo.git("rev-parse", S + "^").trim(), T);
    const record = printed(w, S, p);
    assert.equal(record.code, 0, record.text);
    assert.deepEqual([record.record.targetSha, record.record.mergedTree, record.record.headSha], [T, w.repo.tree(S), p.head]);
    assert.deepEqual(record.record.review, { context: "independent-review", headSha: p.head, runId: 712 });
  });
  test("追加到 approval/pr-12 后 merge-gate 判该 PR allow（classId approval-record，PR 自己没有审查状态也没有审查产物）；模拟 squash 得 R，releasesThrough 认出 S 与 R", () => {
    const { w, p, S } = flow("record");
    const record = printed(w, S, p).record;
    const text = JSON.stringify({ approvals: [record] }, null, 2) + "\n";
    // 极简档：被审的 PR 已合并（路由里记合并提交 S）。
    w.routes["pulls/12"] = { ...w.routes["pulls/12"], state: "closed", merged_at: "2026-01-02T00:00:00Z", merge_commit_sha: S };
    const rp = w.pr({ number: 13, branch: "approval/pr-12", base: "main", files: { ".github/release-approvals.json": text } });
    const decided = gate(w, 13);
    assert.deepEqual(verdict(decided), ["allow", "ok"]);
    assert.equal(decided.out.classId, "approval-record");
    assert.equal(decided.out.mergeMethod, "squash");
    assert.equal(decided.out.checks.review, "pass");
    assert.equal(decided.io.api.calls.some(({ endpoint }) => endpoint === "commits/" + rp.head + "/statuses?per_page=100"), false, "记录 PR 自己没有任何检查要查");
    const R = w.repo.squashOnto("main", { ".github/release-approvals.json": text }, "squash approval/pr-12");
    w.repo.setRemote("main", R);
    // 链：B0 → S → R。S 是 PR 12 的 squash 合并（头 p.head，审查 strict 已登记），R 是记录 PR 13。
    const c = w.chain;
    c.setPulls(w.boot, [c.pr({ sha: w.boot, number: 1, base: "main", head: "stage-0", headSha: hex(1) })]);
    c.setPulls(S, [c.pr({ sha: S, number: 12, head: "fix/foundation-4", headSha: p.head, mergedBy: MACHINE })]);
    c.setPulls(R, [c.pr({ sha: R, number: 13, head: "approval/pr-12", headSha: rp.head, mergedBy: MACHINE })]);
    process.env.GITHUB_REPOSITORY = REPO;
    process.env.MAINTAINER_GITHUB_LOGIN = "maint-login";
    process.env.MACHINE_GITHUB_LOGIN = MACHINE;
    const io = { git: (...a) => w.repo.git(...a).trim(), api: fakeApi(w.routes), downloadArtifact: fakeArtifacts(w.artifacts) };
    const recognised = releasesThrough(R, true, io, { mode: "full", chainBranch: "main" });
    assert.deepEqual(recognised.map(({ sha }) => sha), [w.boot, S, R]);
    // 记录合入之前对 S 跑：认不出，原因是批准记录还没落地（预期的等记录落地状态）。
    w.repo.setRemote("main", S);
    assert.throws(() => releasesThrough(S, true, { ...io, api: fakeApi(w.routes) }, { mode: "full", chainBranch: "main" }), /approval-record-missing pr=12/);
    w.repo.setRemote("main", R);
  });
  test("第二次（同一 PR 重跑）：--print-approval --merged 对已落地的记录退出 5，不输出记录；main 上该文件的 approvals 恰好一条 (12, S^1)", () => {
    const { w, p, S } = flow("second");
    const record = printed(w, S, p).record;
    const R = w.repo.squashOnto("main", { ".github/release-approvals.json": JSON.stringify({ approvals: [record] }, null, 2) + "\n" }, "approval");
    w.repo.setRemote("main", R);
    const again = printed(w, S, p);
    assert.equal(again.code, 5);
    assert.equal(again.text, "approval-record-exists pr=12");
    const onMain = JSON.parse(w.repo.git("show", "origin/main:.github/release-approvals.json")).approvals;
    assert.equal(onMain.filter(({ pr, targetSha }) => pr === 12 && targetSha === record.targetSha).length, 1);
  });
  test("反例：旧顺序（先合记录、再合修订）走不通：按旧顺序生成的记录合入后 main 已前进，重算的候选树对不上，findApproval 为 null", () => {
    const w = world("gate-order-old", { tier: "minimal" });
    const p = w.green(w.pr({ number: 12, branch: "fix/foundation-4", files: HELPER(205) }), { review: STRICT });
    const old = recordFor(w, p);
    const merged = w.advance("main", { ".github/release-approvals.json": JSON.stringify({ approvals: [old] }, null, 2) + "\n" });
    const next = candidateTree(merged, p.head, { git: (...a) => w.repo.git(...a) });
    assert.equal(next.conflict, undefined);
    assert.notEqual(next.tree, old.mergedTree, "重算的候选树已不是记录里的");
    assert.notEqual(merged, old.targetSha, "main 的头已不是记录绑定的目标");
    assert.equal(findApproval([old], { pr: 12, targetSha: merged }), null, "按新目标找不到这条记录");
  });
  test("同键冲突（标准档）：(12, T) 的记录已在 main 上，PR 头变成 H2：--print-approval 退出 4，merge-gate 输出 deny approval-record-conflict，不是 approval-record-missing；sameApprovalBinding 对头不同的两条为假", () => {
    const w = world("gate-order-conflict", { tier: "standard" });
    const p = w.green(w.pr({ number: 12, branch: "fix/foundation-4", files: HELPER(206) }), { review: STRICT });
    const old = recordFor(w, p);
    w.advance("main", { ".github/release-approvals.json": JSON.stringify({ approvals: [old] }, null, 2) + "\n" });
    // PR 头前进：同一目标上的记录绑的是旧头。
    const next = w.repo.squashOnto(p.target, HELPER(207), "pr head 2");
    w.repo.git("update-ref", "refs/pull/12/head", next);
    w.routes["pulls/12"].head.sha = next;
    w.chain.evidence(next, 12);
    w.chain.review(next, 12, { ...STRICT, runId: 730 });
    const r = gate(w, 12);
    assert.deepEqual(verdict(r), ["deny", "approval-record-conflict"]);
    const io = { git: (...a) => w.repo.git(...a).trim() };
    const merged = candidateTree(p.target, next, io);
    const outcome = printApproval({
      pr: 12, targetSha: p.target, headSha: next, tree: merged.tree, changes: changesBetween(p.target, merged.tree, io), headBranch: "fix/foundation-4", baseBranch: "integration",
      modules: [], existingTimestamps: new Set(["20260101000000"]),
    }, io);
    assert.equal(outcome.code, 4);
    assert.equal(outcome.text, "approval-record-conflict pr=12");
  });
});

describe("批准记录 PR（标准档：未合并的修订，目标是当前 integration 头，树是候选树）", () => {
  const setup = (name, overrides = {}) => {
    const w = world("gate-record-" + name, { tier: "standard" });
    const p = w.green(w.pr({ number: 12, branch: "fix/foundation-5", files: HELPER(208) }), { review: STRICT });
    const record = { ...recordFor(w, p), review: { context: "independent-review", headSha: p.head, runId: 712 }, ...overrides };
    const rp = w.pr({ number: 13, branch: "approval/pr-12", base: "main", files: { ".github/release-approvals.json": JSON.stringify({ approvals: [record] }, null, 2) + "\n" } });
    return { w, p, rp, record };
  };
  test("记录与被审 PR 一致、审查 strict 且回指一致：allow、merge、approval record", () => {
    const { w, rp } = setup("ok");
    const r = gate(w, rp.number);
    assert.deepEqual(verdict(r), ["allow", "ok"]);
    assert.equal(r.out.classId, "approval-record");
    assert.equal(r.out.mergeMethod, "merge");
    assert.equal(r.out.checks.approval, "record");
  });
  for (const [name, overrides] of [
    ["目标不是当前 integration 头", { targetSha: hex(4) }],
    ["树不是候选树", { mergedTree: hex(4) }],
    ["头不是被审 PR 的当前头", { headSha: hex(4) }],
  ]) {
    test("反例：" + name + "：deny approval-record-conflict", () => {
      const { w, rp } = setup("bad-" + name.length, overrides);
      assert.deepEqual(verdict(gate(w, rp.number)), ["deny", "approval-record-conflict"]);
    });
  }
  test("记录没有 review 字段、或 review 的运行号对不上：deny review-invalid；被审头上没有审查：wait review-pending", () => {
    const noReview = setup("noreview");
    const bare = { ...noReview.record };
    delete bare.review;
    const w1 = world("gate-record-nr", { tier: "standard" });
    const p1 = w1.green(w1.pr({ number: 12, branch: "fix/foundation-5", files: HELPER(209) }), { review: STRICT });
    const rec1 = recordFor(w1, p1);
    const rp1 = w1.pr({ number: 13, branch: "approval/pr-12", base: "main", files: { ".github/release-approvals.json": JSON.stringify({ approvals: [rec1] }, null, 2) + "\n" } });
    assert.deepEqual(verdict(gate(w1, rp1.number)), ["deny", "review-invalid"]);
    const wrongRun = setup("run", { review: { context: "independent-review", headSha: noReview.p.head, runId: 999 } });
    assert.deepEqual(verdict(gate(wrongRun.w, wrongRun.rp.number)), ["deny", "review-invalid"]);
    const w2 = world("gate-record-pending", { tier: "standard" });
    const p2 = w2.green(w2.pr({ number: 12, branch: "fix/foundation-5", files: HELPER(210) }));
    const rec2 = { ...recordFor(w2, p2), review: { context: "independent-review", headSha: p2.head, runId: 712 } };
    const rp2 = w2.pr({ number: 13, branch: "approval/pr-12", base: "main", files: { ".github/release-approvals.json": JSON.stringify({ approvals: [rec2] }, null, 2) + "\n" } });
    assert.deepEqual(verdict(gate(w2, rp2.number)), ["wait", "review-pending"]);
  });
  test("高保障档默认模式：deny maintainer-required；极简档被审 PR 还没合并就来了记录：deny approval-record-conflict（顺序错了）", () => {
    const high = world("gate-record-high", { tier: "high" });
    const ph = high.green(high.pr({ number: 12, branch: "fix/foundation-5", files: HELPER(211) }), { review: STRICT });
    const rec = { ...recordFor(high, ph), review: { context: "independent-review", headSha: ph.head, runId: 712 } };
    const rph = high.pr({ number: 13, branch: "approval/pr-12", base: "main", files: { ".github/release-approvals.json": JSON.stringify({ approvals: [rec] }, null, 2) + "\n" } });
    assert.deepEqual(verdict(gate(high, rph.number)), ["deny", "maintainer-required"]);
    const minimal = world("gate-record-min", { tier: "minimal" });
    const pm = minimal.green(minimal.pr({ number: 12, branch: "fix/foundation-5", files: HELPER(212) }), { review: STRICT });
    const recM = { ...recordFor(minimal, pm), review: { context: "independent-review", headSha: pm.head, runId: 712 } };
    const rpm = minimal.pr({ number: 13, branch: "approval/pr-12", base: "main", files: { ".github/release-approvals.json": JSON.stringify({ approvals: [recM] }, null, 2) + "\n" } });
    assert.deepEqual(verdict(gate(minimal, rpm.number)), ["deny", "approval-record-conflict"]);
  });
});


// ───────── 2.3a 阶段 4 修复 1 与 2.15 修复 2 的补测 ─────────

const gateIo = (w) => ({
  git: (...a) => w.repo.git(...a).trim(), show: (spec) => w.repo.git("show", spec), api: fakeApi(w.routes), downloadArtifact: fakeArtifacts(w.artifacts), repository: () => REPO, runDebt: () => 0,
});
const statusKey = (head) => "commits/" + head + "/statuses?per_page=100";
// 改发布头上 guard 状态的描述（模拟 guard 重跑：同一个头，描述里换成新的目标）。
// guard 重跑会同时换掉该次运行上传的证据文件里的目标，所以一起改（artifact 的键是 "<运行号>/guard-<头>"）。
const setGuardDescription = (w, head, description) => {
  w.routes[statusKey(head)] = [w.routes[statusKey(head)][0].map((status) => (status.context === "guard" ? { ...status, description } : status))];
  const target = releaseGuardTarget(description);
  for (const key of Object.keys(w.artifacts)) if (key.endsWith("/guard-" + head) && target !== null) w.artifacts[key] = { ...w.artifacts[key], target };
};

describe("发布 PR 的 guard：来源与目标取自同一次读取（2.3a 阶段 4 审查发现 1）", () => {
  test("guard 的来源与目标取自同一条状态、同一次读取：第一次读到可信的 guard，之后读到的 guard 被换成别人发的，仍按第一次读到的判定（不会拿新目标配旧来源，也不会反过来）", () => {
    const releaseWorld = (name) => {
      const world1 = world("gate-oldgreen-" + name, { tier: "standard", cap: 1 });
      return [world1, world1.release()];
    };
    const [w, p] = releaseWorld("single-read");
    const key = statusKey(p.head);
    const good = w.routes[key];
    const forged = [good[0].map((status) => (status.context === "guard" ? { ...status, creator: { login: "someone-else" } } : status))];
    // 读取顺序：① 审查（verifyReview）；② guard 与 integration-schema（同一份快照）；之后的读取（schema 可信、e2e）看到换过的 guard。
    let reads = 0;
    w.routes[key] = () => (++reads <= 2 ? good : forged);
    const r = gate(w, p.number);
    assert.deepEqual(verdict(r), ["allow", "ok"]);
    assert.ok(reads >= 3, "后面确实又读过头上的状态：" + reads);
    // 反过来：第二次读取就已经是换过的：判定看到的 guard 不可信，deny evidence-missing（来源与目标是同一条状态，不可信就整条不可信）。
    const [w2, p2] = releaseWorld("single-read-forged");
    const key2 = statusKey(p2.head);
    const good2 = w2.routes[key2];
    const forged2 = [good2[0].map((status) => (status.context === "guard" ? { ...status, creator: { login: "someone-else" } } : status))];
    let reads2 = 0;
    w2.routes[key2] = () => (++reads2 <= 1 ? good2 : forged2);
    assert.deepEqual(verdict(gate(w2, p2.number)), ["deny", "evidence-missing"]);
  });
});

describe("发布 PR 的旧绿灯：同一 PR 头保留旧绿灯，main 前进后请求合并必须被拒（2.15 修复 2 的验收；2.3a 阶段 4 审查发现 1）", () => {
  const releaseWorld = (name, options = {}) => {
    const w = world("gate-oldgreen-" + name, { tier: "standard", cap: 1 });
    return [w, w.release(options)];
  };
  test("目标匹配：guard 描述绑的就是当前 main 头，带着 --expect-head 与 --expect-target 请求合并：allow，输出的 head、target 就是请求的那一对", () => {
    const [w, p] = releaseWorld("match");
    const r = gate(w, p.number, ["--expect-head", p.head, "--expect-target", p.target]);
    assert.deepEqual(verdict(r), ["allow", "ok"]);
    assert.deepEqual([r.out.head, r.out.target, r.out.mergeMethod], [p.head, p.target, "merge"]);
  });
  test("main 前进后：PR 头不变、旧绿灯还挂在头上，不带或带 --expect-head 请求都被拒（release-check，guardTarget stale）；带旧目标被拒（target-changed）；带新目标也被拒（旧绿灯绑的不是新目标）", () => {
    const [w, p] = releaseWorld("advanced");
    const T2 = w.advance("main", { "docs/plan.md": "# plan 2\n" });
    assert.equal(w.routes[statusKey(p.head)][0].find((status) => status.context === "guard").description, "release target=" + p.target, "前提：绿灯上写的还是旧目标");
    for (const args of [[], ["--expect-head", p.head]]) {
      const r = gate(w, p.number, args);
      assert.deepEqual(verdict(r), ["deny", "release-check"], args.join(" "));
      assert.equal(r.out.checks.guardTarget, "stale");
      assert.equal(r.out.target, T2);
    }
    const old = gate(w, p.number, ["--expect-target", p.target]);
    assert.deepEqual(verdict(old), ["deny", "target-changed"]);
    assert.deepEqual(old.out.checks, {});
    const current = gate(w, p.number, ["--expect-target", T2]);
    assert.deepEqual(verdict(current), ["deny", "release-check"], "请求方自己写对了新目标也不行：绿灯是对旧的 main 算的");
    assert.equal(current.out.checks.guardTarget, "stale");
    // guard 对新的 main 头重跑之后（同一个头，描述换成新目标）才放行。
    setGuardDescription(w, p.head, "release target=" + T2);
    const rerun = gate(w, p.number, ["--expect-head", p.head, "--expect-target", T2]);
    assert.deepEqual(verdict(rerun), ["allow", "ok"]);
    assert.equal(rerun.out.target, T2);
  });
  test("缺目标 SHA：guard 状态没有 release target= 描述（旧写法的绿灯）或描述不是它的格式：deny release-check，请求方传了目标也一样；--post-merge 缺 --expect-target 是用法错误（退出 2）", () => {
    const [w, p] = releaseWorld("no-target", { evidence: { guard: { description: "" } } });
    for (const args of [[], ["--expect-target", p.target]]) {
      const r = gate(w, p.number, args);
      assert.deepEqual(verdict(r), ["deny", "release-check"], args.join(" "));
      assert.equal(r.out.checks.guardTarget, "stale");
    }
    for (const description of ["release target=" + p.target.slice(0, 7), "release target=" + p.target.toUpperCase(), "preview unavailable", "release target=" + p.target + " "]) {
      setGuardDescription(w, p.head, description);
      assert.deepEqual(verdict(gate(w, p.number)), ["deny", "release-check"], description);
    }
    const noTarget = run(["--post-merge", "--pr", String(p.number)], gateIo(w));
    assert.equal(noTarget.code, 2);
    assert.equal(noTarget.stdout, "");
  });
  // 第三轮审查高 1：Actions 重跑沿用旧工作流文件，旧版 guard 的描述可以带着当前 SHA，上传的证据文件却没有 target（或是别的头、别的 PR、别的目标）。门禁读证据文件的内容核对。
  test("状态描述携带当前 SHA、产物却来自旧版工作流（证据文件没有 target）：拒绝；证据文件的 head、pullRequest、target 任一对不上、读不出、target 不是 40 位：都拒绝；四项都对：allow", () => {
    const [w, p] = releaseWorld("old-artifact");
    const key = (100 + p.number) + "/guard-" + p.head;
    const fresh = structuredClone(w.artifacts[key]);
    assert.deepEqual(Object.keys(fresh).sort(), ["base", "head", "pullRequest", "target"], "前提：证据文件有新版工作流写的四个字段");
    assert.equal(fresh.target, p.target);
    assert.equal(w.routes[statusKey(p.head)][0].find((status) => status.context === "guard").description, "release target=" + p.target, "前提：状态描述就是当前目标");
    assert.deepEqual(verdict(gate(w, p.number)), ["allow", "ok"]);
    const damage = [
      ["旧版证据：没有 target 字段", (e) => { delete e.target; }],
      ["target 为空", (e) => { e.target = ""; }],
      ["target 是别的 main 头", (e) => { e.target = hex(9); }],
      ["target 不是 40 位", (e) => { e.target = p.target.slice(0, 7); }],
      ["head 是别的提交", (e) => { e.head = hex(8); }],
      ["没有 head", (e) => { delete e.head; }],
      ["pullRequest 是别的 PR", (e) => { e.pullRequest = "21"; }],
      ["没有 pullRequest", (e) => { delete e.pullRequest; }],
    ];
    for (const [name, change] of damage) {
      w.artifacts[key] = structuredClone(fresh);
      change(w.artifacts[key]);
      const r = gate(w, p.number);
      assert.deepEqual(verdict(r), ["deny", "evidence-missing"], name);
      assert.equal(r.out.checks.guardTarget, "untrusted", name);
      assert.equal(r.out.mergeMethod, null, name);
    }
    delete w.artifacts[key];
    assert.deepEqual(verdict(gate(w, p.number)), ["deny", "evidence-missing"], "证据文件读不出");
    w.artifacts[key] = { ...fresh, pullRequest: Number(fresh.pullRequest) };
    assert.deepEqual(verdict(gate(w, p.number)), ["allow", "ok"], "pullRequest 写成数字也认（按数字比较）");
  });
  // 第三轮审查高 2：发布 PR 不能借 maintainer-config 分支绕过发布判定。
  test("发布 PR 的候选差异只有 docs/tier.md 与授权文件、调用方带 --as maintainer、guard 仍绑定旧目标：不 allow（拒绝，不进配置文件的放行）；默认模式、高保障档同样不 allow", () => {
    const FILES = { "docs/tier.md": "tier: standard\n# changed on integration\n", "docs/ops/authorizations.md": "# 授权清单\n\n## 预授权\n\nprodMigrationMaxFiles: 9\n\n## 降级动作\n" };
    for (const tier of ["standard", "high"]) {
      const w = world("gate-rel-config-" + tier, { tier, cap: 1 });
      const p = w.release({ files: FILES, guardTarget: hex(7) });
      const r = gate(w, p.number, ["--as", "maintainer"]);
      assert.deepEqual(verdict(r), ["deny", "maintainer-config-mixed"], tier);
      assert.equal(r.out.classId, "release");
      assert.equal(r.out.checks.code, "release-touches-config");
      assert.equal(r.out.mergeMethod, null);
      assert.notEqual(r.out.decision, "allow");
      assert.deepEqual(verdict(gate(w, p.number)), ["deny", "maintainer-config-mixed"], tier + " 默认模式");
    }
    // 只有一个配置文件，同样拒绝（不是"必须两个都改"）。
    const one = world("gate-rel-config-one", { tier: "standard", cap: 1 });
    const q = one.release({ files: { "docs/tier.md": FILES["docs/tier.md"] }, guardTarget: hex(7) });
    assert.deepEqual(verdict(gate(one, q.number, ["--as", "maintainer"])), ["deny", "maintainer-config-mixed"]);
  });
  test("判定完成后目标再前进：allow 之后 main 又前进、合并提交的第一父是新目标：--post-merge 报 target-moved、退出 1（告警）；目标没动：ok、退出 0", () => {
    const [w, p] = releaseWorld("post");
    const decided = gate(w, p.number, ["--expect-head", p.head, "--expect-target", p.target]).out;
    assert.equal(decided.decision, "allow");
    const T2 = w.advance("main", { "docs/plan.md": "# plan 3\n" });
    const merged = w.repo.mergeCommit("main", p.head, "Merge release");
    assert.equal(w.repo.git("rev-parse", merged + "^1").trim(), T2, "前提：合并提交的第一父是前进后的 main");
    w.routes["pulls/" + p.number] = { ...w.routes["pulls/" + p.number], state: "closed", merged_at: "2026-01-02T00:00:00Z", merge_commit_sha: merged };
    const moved = run(["--post-merge", "--pr", String(p.number), "--expect-target", decided.target], gateIo(w));
    assert.equal(moved.code, 1);
    assert.deepEqual(JSON.parse(moved.stdout), { ok: false, reason: "target-moved", mergeCommit: merged, firstParent: T2, expectedTarget: p.target });

    const [calm, q] = releaseWorld("post-calm");
    const first = gate(calm, q.number, ["--expect-target", q.target]).out;
    const mergedCalm = calm.repo.mergeCommit("main", q.head, "Merge release");
    calm.routes["pulls/" + q.number] = { ...calm.routes["pulls/" + q.number], state: "closed", merged_at: "2026-01-02T00:00:00Z", merge_commit_sha: mergedCalm };
    const fine = run(["--post-merge", "--pr", String(q.number), "--expect-target", first.target], gateIo(calm));
    assert.equal(fine.code, 0);
    assert.equal(JSON.parse(fine.stdout).ok, true);
  });
});

describe("--as maintainer 的配置文件 PR：同仓库与最新目标先于放行（审查发现 6）", () => {
  test("来自别的仓库的配置 PR：deny unclassified（not-same-repo），标准档、极简档都一样，不 allow", () => {
    for (const kind of ["standard", "minimal"]) {
      const w = shared(kind);
      const p = w.pr({ branch: "fix/docs-160", base: "main", files: { "docs/tier.md": TIER(kind) }, sameRepo: false });
      const r = gate(w, p.number, ["--as", "maintainer"]);
      assert.deepEqual(verdict(r), ["deny", "unclassified"], kind);
      assert.equal(r.out.checks.code, "not-same-repo");
      assert.equal(r.out.mergeMethod, null);
    }
  });
  test("极简档、头落后于 main 的最新头：deny behind（upToDate fail）；头包含最新的 main：allow，upToDate pass；标准档目标 main 不核对包含关系，落后也 allow", () => {
    const minimal = world("gate-config-behind", { tier: "minimal" });
    const stale = minimal.pr({ branch: "fix/docs-161", base: "main", files: { "docs/tier.md": TIER("minimal") } });
    minimal.advance("main", { "docs/other.md": "later\n" });
    const behind = gate(minimal, stale.number, ["--as", "maintainer"]);
    assert.deepEqual(verdict(behind), ["deny", "behind"]);
    assert.equal(behind.out.checks.upToDate, "fail");
    assert.equal(behind.out.classId, "maintainer-config");
    const fresh = minimal.pr({ branch: "fix/docs-162", base: "main", files: { "docs/tier.md": "tier: minimal\n# touched again\n" } });
    const ok = gate(minimal, fresh.number, ["--as", "maintainer"]);
    assert.deepEqual(verdict(ok), ["allow", "ok"]);
    assert.deepEqual([ok.out.checks.upToDate, ok.out.checks.scope, ok.out.mergeMethod], ["pass", "pass", "squash"]);
    const standard = world("gate-config-behind-standard", { tier: "standard" });
    const old = standard.pr({ branch: "fix/docs-163", base: "main", files: { "docs/tier.md": TIER("standard") } });
    standard.advance("main", { "docs/other.md": "later\n" });
    assert.deepEqual(verdict(gate(standard, old.number, ["--as", "maintainer"])), ["allow", "ok"]);
  });
});

describe("固定检查的类别不读规则集：规则集读不出时 d1-intake 只看 guard、main-maintenance 只看 verify（审查发现 7）", () => {
  const down = (w) => {
    w.routes["rules/branches/main"] = () => {
      throw new Error("HTTP 500");
    };
  };
  test("极简档 main-maintenance（只改 docs/waivers.md）：strict 审查、verify 绿：规则集读不出照样 allow；verify 红仍 deny evidence-missing；同一情形的 module 是 required-checks-unavailable", () => {
    const w = world("gate-fixed-mm", { tier: "minimal" });
    down(w);
    const ok = gate(w, w.green(w.pr({ branch: "fix/docs-170", base: "main", files: WAIVERS(170) }), { review: STRICT }).number);
    assert.deepEqual(verdict(ok), ["allow", "ok"]);
    assert.equal(ok.out.classId, "main-maintenance");
    assert.equal(ok.out.checks.requiredChecks, "pass");
    const red = gate(w, w.green(w.pr({ branch: "fix/docs-171", base: "main", files: WAIVERS(171) }), { review: STRICT, evidence: { verify: { conclusion: "failure" } } }).number);
    assert.deepEqual(verdict(red), ["deny", "evidence-missing"]);
    assert.equal(red.out.checks.requiredChecks, "fail");
    const module = gate(w, w.green(w.pr({ branch: "module/storefront", files: STORE("fixed1") })).number);
    assert.deepEqual(verdict(module), ["deny", "required-checks-unavailable"]);
  });
});

describe("档位文件的格式边界按原始 blob 判（审查发现 5）：首尾空白不会被 trim 掩盖", () => {
  test("行首空格、行尾空格、两行、值不认识、没有这一行、只剩空白：都是 tier-unavailable；CRLF 换行与首尾空行仍合格", () => {
    for (const [name, text] of [
      ["lead", " tier: standard\n"], ["trail", "tier: standard \n"], ["tab", "tier: standard\t\n"], ["two", "tier: standard\ntier: standard\n"], ["unknown", "tier: mostly\n"], ["none", "# nothing here\n"], ["blank", "\n \n"],
    ]) {
      const w = world("gate-tier-raw-" + name, { tier: "standard" });
      const p = w.pr({ branch: "fix/foundation-" + (190 + name.length), files: HELPER(190) });
      w.advance("main", { "docs/tier.md": text });
      assert.deepEqual(verdict(gate(w, p.number)), ["deny", "tier-unavailable"], name);
    }
    for (const [name, text] of [["crlf", "tier: standard\r\n"], ["blank-lines", "\n\ntier: standard\n\n"]]) {
      const w = world("gate-tier-raw-ok-" + name, { tier: "standard" });
      const p = w.green(w.pr({ branch: "skin/glow", files: { "DESIGN.md": "# glow " + name + "\n" } }), { review: true });
      w.advance("main", { "docs/tier.md": text });
      assert.notEqual(gate(w, p.number).out.reason, "tier-unavailable", name);
    }
  });
});

describe("批准记录 PR：追加之前在原 PR 上重算签发时的绑定（审查发现 8）", () => {
  const setup = (name, { overrides = {}, prOptions = {}, kind = "standard" } = {}) => {
    const w = world("gate-recbind-" + name, { tier: kind });
    const p = w.green(w.pr({ number: 12, branch: "fix/foundation-5", files: HELPER(230), ...prOptions }), { review: STRICT });
    const record = { ...recordFor(w, p), review: { context: "independent-review", headSha: p.head, runId: 712 }, ...overrides };
    const rp = w.pr({ number: 13, branch: "approval/pr-12", base: "main", files: { ".github/release-approvals.json": JSON.stringify({ approvals: [record] }, null, 2) + "\n" } });
    return { w, p, rp, record };
  };
  test("对照：与签发时重算出的记录逐字段相同：allow", () => {
    const { w, rp } = setup("ok");
    assert.deepEqual(verdict(gate(w, rp.number)), ["allow", "ok"]);
  });
  for (const [name, overrides] of [
    ["allowedPaths 与实际改动不符", { allowedPaths: ["src/lib/other.ts"] }],
    ["migrationMode 与改动不符（改动里没有迁移，记录却允许追加迁移）", { migrationMode: "foundation-append" }],
    ["baseSha 不是头与目标的合并基点", { baseSha: hex(4) }],
    ["approvalId 不是签发的写法", { approvalId: "made-up" }],
  ]) {
    test("反例：" + name + "：deny approval-record-conflict（目标、树、头都对得上，审查也通过，旧门禁会放行）", () => {
      const { w, rp } = setup("field-" + name.length, { overrides });
      assert.deepEqual(verdict(gate(w, rp.number)), ["deny", "approval-record-conflict"]);
    });
  }
  test("反例：原 PR 不是地基修订（头分支是板块分支）、原 PR 来自别的仓库：deny approval-record-conflict", () => {
    const module = setup("module", { prOptions: { branch: "module/storefront", files: STORE("rec1") } });
    assert.deepEqual(verdict(gate(module.w, module.rp.number)), ["deny", "approval-record-conflict"]);
    const fork = setup("fork", { prOptions: { sameRepo: false } });
    assert.deepEqual(verdict(gate(fork.w, fork.rp.number)), ["deny", "approval-record-conflict"]);
  });
  test("checkRecordBinding 直接测：目标分支不是这一档的交付分支、原 PR 来自别的仓库、记录字段有一项不同：不通过；都对：通过", () => {
    const { w, p, record } = setup("direct");
    const io = gateIo(w);
    const reviewed = w.routes["pulls/12"];
    const changes = changesBetween(p.target, record.mergedTree, io);
    const args = { added: record, reviewed, targetSha: p.target, tree: record.mergedTree, changes, deliveryBranch: "integration", repository: REPO };
    assert.deepEqual(checkRecordBinding(args, io), { ok: true });
    assert.deepEqual(checkRecordBinding({ ...args, deliveryBranch: "main" }, io), { ok: false, reason: "wrong-target" });
    assert.deepEqual(checkRecordBinding({ ...args, reviewed: { ...reviewed, base: { ref: "main" } } }, io), { ok: false, reason: "wrong-target" });
    assert.deepEqual(checkRecordBinding({ ...args, repository: "someone/else" }, io), { ok: false, reason: "not-same-repo" });
    assert.deepEqual(checkRecordBinding({ ...args, added: { ...record, mergedTree: hex(7) } }, io), { ok: false, reason: "fields-differ" });
  });
});

describe("O-11 同一夹具的两端：极简档规则集只有 verify、guard、H 上没有 e2e 与 Vercel——合并入口 allow，生产迁移 manual() 报缺 e2e；补上可信 e2e 与 Vercel 后 manual() 通过（审查发现 11）", () => {
  const keys = ["GITHUB_REPOSITORY", "MAINTAINER_GITHUB_LOGIN", "MACHINE_GITHUB_LOGIN", "GITHUB_REF", "GITHUB_ACTOR", "GITHUB_TRIGGERING_ACTOR", "REVIEWED_SHA"];
  const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  after(() => keys.forEach((key) => (saved[key] === undefined ? delete process.env[key] : (process.env[key] = saved[key]))));
  test("module/storefront → main：两项绿、没有 e2e 与 Vercel：merge-gate allow；同一 PR 合并后机器账号触发生产迁移：Missing trusted E2E or Vercel result；补上后通过", () => {
    const w = world("gate-o11", { tier: "minimal", cap: 1 });
    const p = w.green(w.pr({ branch: "module/storefront", files: STORE("o11") }), { evidence: { e2e: { present: false }, vercel: { present: false } } });
    const decided = gate(w, p.number);
    assert.deepEqual(verdict(decided), ["allow", "ok"]);
    assert.equal(decided.out.mergeMethod, "squash");
    // 合并（squash）并登记链上的 PR 与可信的测试库状态。
    const S = w.repo.squashOnto("main", STORE("o11"), "squash module/storefront");
    w.repo.setRemote("main", S);
    w.chain.setPulls(w.boot, [w.chain.pr({ sha: w.boot, number: 1, base: "main", head: "stage-0", headSha: hex(1) })]);
    w.chain.setPulls(S, [w.chain.pr({ sha: S, number: p.number, head: "module/storefront", headSha: p.head, mergedBy: MACHINE })]);
    w.chain.schemaStatus(S);
    w.routes["pulls/" + p.number] = { ...w.routes["pulls/" + p.number], state: "closed", merged_at: "2026-01-02T00:00:00Z", merge_commit_sha: S };
    Object.assign(process.env, {
      GITHUB_REPOSITORY: REPO, MAINTAINER_GITHUB_LOGIN: MAINT, MACHINE_GITHUB_LOGIN: MACHINE, GITHUB_REF: "refs/heads/main", GITHUB_ACTOR: MACHINE, GITHUB_TRIGGERING_ACTOR: MACHINE,
    });
    const event = { inputs: { mode: "production", ref: S, pull_request: String(p.number) } };
    assert.throws(() => manual(event, holdingOrigin(gateIo(w))), new Error("Missing trusted E2E or Vercel result on " + p.head));
    w.chain.evidence(p.head, p.number, {});
    const releases = manual(event, holdingOrigin(gateIo(w)));
    assert.equal(releases.at(-1).sha, S);
  });
});

describe("⑰ 共用判定的两个目录（接口审查 F32）：scripts/、src/app/api/debug/ 不在路径表，由类别要求 strict", () => {
  test("标准档 fix/foundation-4 只改 scripts/gen.mjs 或 src/app/api/debug/route.ts，有相符的批准记录：requiresStrictReview 为假，classify 为 foundation-repair，standard 审查 deny review-invalid，strict allow；对照 e2e/support/labels.ts（路径命中）也要 strict", () => {
    const w = world("gate-17", { tier: "standard" });
    const records = [];
    const sign = (p) => {
      records.push(recordFor(w, p));
      w.advance("main", { ".github/release-approvals.json": JSON.stringify({ approvals: records }, null, 2) + "\n" });
    };
    for (const [path, expected] of [["scripts/gen.mjs", false], ["src/app/api/debug/route.ts", false], ["e2e/support/labels.ts", true]]) {
      assert.equal(requiresStrictReview([path]), expected, path);
      for (const [checklist, outcome] of [["standard", ["deny", "review-invalid"]], ["strict", ["allow", "ok"]]]) {
        const p = w.green(w.pr({ branch: "fix/foundation-" + (300 + records.length), files: { [path]: "export const x = " + records.length + ";\n" } }), { review: { review: { checklist } } });
        sign(p);
        const r = gate(w, p.number);
        assert.deepEqual(verdict(r), outcome, path + " / " + checklist);
        if (outcome[0] === "allow") assert.equal(r.out.classId, "foundation-repair", path);
      }
    }
  });
});

describe("预演与合并入口看到同一棵候选树（collectPrFacts 共用）", () => {
  test("同一个 PR：release-preview 的 previewPr 与 merge-gate 对类别的结论一致", () => {
    const w = shared("standard");
    const p = w.green(w.pr({ branch: "skin/shared", files: { "DESIGN.md": "# shared\n" } }), { review: true });
    const preview = previewPr({ headSha: p.head, baseBranch: "integration", headBranch: "skin/shared", prNumber: p.number }, { git: (...a) => w.repo.git(...a) });
    assert.equal(preview.classId, gate(w, p.number).out.classId);
  });
});

describe("还地基欠账（手册 F1，授权清单 A12）：高保障档默认模式也照标准档走，别的地基修订照旧交维护者", () => {
  const DECISIONS = "docs/decisions/foundation.md";
  const debtFiles = (n, lines = ["- 债务关闭 D-1-a" + n + "：统一错误提示的写法"]) => ({ ...HELPER(300 + n), [DECISIONS]: "# foundation\n\n" + lines.join("\n") + "\n" });
  // 欠账编号 D-1-… 的来源：1 号 PR 是已合并的 stage-0 → main（地基 PR）；5 号是一个板块 PR。
  const sources = (w) => {
    w.routes["pulls/1"] = { number: 1, state: "closed", head: { ref: "stage-0", sha: hex(1), repo: { full_name: REPO } }, base: { ref: "main" }, merged_at: "2026-01-02T00:00:00Z" };
    w.routes["pulls/5"] = { number: 5, state: "closed", head: { ref: "module/storefront", sha: hex(5), repo: { full_name: REPO } }, base: { ref: "integration" }, merged_at: "2026-01-03T00:00:00Z" };
    return w;
  };
  const highWorld = (name) => sources(world(name, { tier: "high" }));
  test("新增了债务关闭行、审查通过、还没有记录：deny approval-record-missing，没有 handoff，checks.debtRepair 是 pass", () => {
    const w = highWorld("gate-debt-missing");
    const r = gate(w, w.green(w.pr({ branch: "fix/foundation-71", files: debtFiles(1) }), { review: STRICT }).number);
    assert.deepEqual(verdict(r), ["deny", "approval-record-missing"]);
    assert.equal(r.out.handoff, null);
    assert.equal(r.out.classId, "foundation-repair");
    assert.equal(r.out.checks.debtRepair, "pass");
  });
  test("记录合进 main 之后：allow，squash", () => {
    const w = highWorld("gate-debt-record");
    const p = w.green(w.pr({ branch: "fix/foundation-72", files: debtFiles(2) }), { review: STRICT });
    w.advance("main", { ".github/release-approvals.json": JSON.stringify({ approvals: [recordFor(w, p)] }) + "\n" });
    const r = gate(w, p.number);
    assert.deepEqual(verdict(r), ["allow", "ok"]);
    assert.equal(r.out.mergeMethod, "squash");
    assert.equal(r.out.checks.approval, "record");
  });
  test("替它签发的批准记录 PR：allow；被审的是不还欠账的修订：照旧 maintainer-required", () => {
    const w = highWorld("gate-debt-approval");
    const p = w.green(w.pr({ number: 12, branch: "fix/foundation-73", files: debtFiles(3) }), { review: STRICT });
    const rec = { ...recordFor(w, p), review: { context: "independent-review", headSha: p.head, runId: 712 } };
    const rp = w.pr({ number: 13, branch: "approval/pr-12", base: "main", files: { ".github/release-approvals.json": JSON.stringify({ approvals: [rec] }, null, 2) + "\n" } });
    const r = gate(w, rp.number);
    assert.deepEqual(verdict(r), ["allow", "ok"]);
    assert.equal(r.out.classId, "approval-record");
    assert.equal(r.out.checks.debtRepair, "pass");
    const plain = w.green(w.pr({ number: 14, branch: "fix/foundation-76", files: HELPER(376) }), { review: STRICT });
    const recPlain = { ...recordFor(w, plain), review: { context: "independent-review", headSha: plain.head, runId: 714 } };
    const rpPlain = w.pr({ number: 15, branch: "approval/pr-14", base: "main", files: { ".github/release-approvals.json": JSON.stringify({ approvals: [recPlain] }, null, 2) + "\n" } });
    assert.deepEqual(verdict(gate(w, rpPlain.number)), ["deny", "maintainer-required"]);
  });
  test("替欠账修订签发的记录过期了（integration 在签发之后前进）：deny approval-record-conflict，不报 maintainer-required", () => {
    const w = highWorld("gate-debt-stale");
    const p = w.green(w.pr({ number: 12, branch: "fix/foundation-77", files: debtFiles(7) }), { review: STRICT });
    const rec = { ...recordFor(w, p), review: { context: "independent-review", headSha: p.head, runId: 712 } };
    w.advance("integration", { "src/features/storefront/late.ts": "export const late = 1;\n" });
    const rp = w.pr({ number: 13, branch: "approval/pr-12", base: "main", files: { ".github/release-approvals.json": JSON.stringify({ approvals: [rec] }, null, 2) + "\n" } });
    assert.deepEqual(verdict(gate(w, rp.number)), ["deny", "approval-record-conflict"]);
  });
  test("新增的欠账编号来自板块的 PR（不是地基 PR）：maintainer-required", () => {
    const w = highWorld("gate-debt-module-id");
    const r = gate(w, w.green(w.pr({ branch: "fix/foundation-78", files: debtFiles(8, ["- 债务关闭 D-5-F1：顺手修了板块的遗留"]) }), { review: STRICT }).number);
    assert.deepEqual(verdict(r), ["deny", "maintainer-required"]);
  });
  test("夹带了 e2e/ 的改动：maintainer-required（锁定的验收在高保障档仍要你）", () => {
    const w = highWorld("gate-debt-e2e");
    const files = { ...debtFiles(9), "e2e/support/helper.ts": "export const h = 1;\n" };
    const r = gate(w, w.green(w.pr({ branch: "fix/foundation-79", files }), { review: STRICT }).number);
    assert.equal(r.out.decision === "allow" || r.out.checks.debtRepair === "pass", false);
  });
  test("只改了旧关闭行的文字（编号目标上早就有）：maintainer-required", () => {
    const w = highWorld("gate-debt-reword");
    w.advance("integration", { [DECISIONS]: "# foundation\n\n- 债务关闭 D-1-a10：统一错误提示的写法\n" });
    const r = gate(w, w.green(w.pr({ branch: "fix/foundation-80", files: debtFiles(10, ["- 债务关闭 D-1-a10：统一错误提示的写法（补了一句）"]) }), { review: STRICT }).number);
    assert.deepEqual(verdict(r), ["deny", "maintainer-required"]);
  });
  test("改了决策文件但没有债务关闭行：maintainer-required", () => {
    const w = highWorld("gate-debt-noline");
    const r = gate(w, w.green(w.pr({ branch: "fix/foundation-74", files: debtFiles(4, ["- 决策：改了错误提示"]) }), { review: STRICT }).number);
    assert.deepEqual(verdict(r), ["deny", "maintainer-required"]);
  });
  test("债务关闭行目标上早就有了（不是这次新增的）：maintainer-required", () => {
    const w = highWorld("gate-debt-old");
    const files = debtFiles(5);
    w.advance("integration", { [DECISIONS]: files[DECISIONS] });
    const r = gate(w, w.green(w.pr({ branch: "fix/foundation-75", files: { ...files, [DECISIONS]: files[DECISIONS] + "- 决策：顺手记一句\n" } }), { review: STRICT }).number);
    assert.deepEqual(verdict(r), ["deny", "maintainer-required"]);
  });
});

describe("不变式：对本文件全部高保障档夹具跑默认模式，allow 的个数为 0；handoff 只有 maintainer-required 与 migration-cap", () => {
  test("高保障档默认模式没有一个 allow（初次地基、还地基欠账的修订和它的批准记录除外，各有自己的一组）", () => {
    const highs = seen.filter(({ out, io }) => out.tier === "high" && out.as === "default" && io !== undefined);
    assert.ok(highs.length >= 8, "高保障档的默认模式夹具不少于 8 个：" + highs.length);
    const exempt = ({ out }) => out.classId === "bootstrap" || out.checks.debtRepair === "pass";
    assert.equal(highs.filter((r) => r.out.decision === "allow" && !exempt(r)).length, 0);
  });
  test("handoff 全局断言：不为 null 的恰好是 maintainer-required，以及 ⑬ 的 migration-cap", () => {
    const withHandoff = seen.filter(({ out }) => out.handoff !== null);
    assert.ok(withHandoff.length > 0);
    for (const { out } of withHandoff) assert.ok(["maintainer-required", "migration-cap"].includes(out.reason), out.reason);
    for (const { out } of seen.filter(({ out: o }) => ["maintainer-required", "migration-cap"].includes(o.reason))) assert.equal(out.handoff, "maintainer");
    for (const { out } of seen.filter(({ out: o }) => ["allow", "wait"].includes(o.decision))) assert.equal(out.handoff, null);
  });
  test("每个 allow 都带 mergeMethod，且只取 squash 或 merge", () => {
    for (const { out } of seen.filter(({ out: o }) => o.decision === "allow")) assert.ok(["squash", "merge"].includes(out.mergeMethod), out.reason);
  });
});

describe("初次地基（stage-0 → main）：三个档位都由机器账号经本入口合（手册 E2 动作 9）", () => {
  // main 停在交接之前（地基开关是 false），PR 头把它翻成 true 并带一个地基文件。
  const bootstrapPr = (tier) => {
    const w = world("gate-boot-" + tier, { tier });
    w.advance("main", { "e2e/acceptance/delivered/foundation.json": '{"delivered":false}\n' }, "before delivery");
    const pr = w.pr({ branch: "stage-0", base: "main", files: { "e2e/acceptance/delivered/foundation.json": '{"delivered":true}\n', "src/lib/boot.ts": "export const boot = 1;\n" } });
    return { w, pr };
  };
  test("地基里没有恰好一份能执行的 foundation_schema 迁移 → 拒绝，不看检查", () => {
    const w = world("gate-boot-mig", { tier: "standard" });
    w.advance("main", { "e2e/acceptance/delivered/foundation.json": '{"delivered":false}\n' }, "before delivery");
    const pr = w.green(w.pr({ branch: "stage-0", base: "main", files: {
      "e2e/acceptance/delivered/foundation.json": '{"delivered":true}\n', [mig("20260103000000_foundation_extra.sql")]: "create table x (id int);\n",
    } }), { review: true });
    assert.deepEqual(verdict(gate(w, pr.number)), ["deny", "bad-migration"]);
  });
  for (const tier of ["minimal", "standard", "high"]) {
    test(tier + "：四项检查全绿、审查通过 → 放行，merge commit", () => {
      const { w, pr } = bootstrapPr(tier);
      w.green(pr, { review: true });
      const { out } = gate(w, pr.number);
      assert.deepEqual(verdict({ out }), ["allow", "ok"]);
      assert.equal(out.classId, "bootstrap");
      assert.equal(out.mergeMethod, "merge");
      assert.equal(out.handoff, null);
      assert.equal(out.checks.evidence, "pass");
      assert.equal(out.checks.review, "pass");
    });
  }
  test("检查全绿但头上没有审查 → 等审查", () => {
    const { w, pr } = bootstrapPr("standard");
    w.green(pr);
    assert.deepEqual(verdict(gate(w, pr.number)), ["wait", "review-pending"]);
  });
  test("有审查但 e2e 没有结论 → 不放行", () => {
    const { w, pr } = bootstrapPr("high");
    w.green(pr, { review: true, evidence: { e2e: { present: false } } });
    const { out } = gate(w, pr.number);
    assert.notEqual(out.decision, "allow");
    assert.match(out.reason, /^evidence-(pending|missing)$/);
  });
  test("verify 失败 → 拒绝", () => {
    const { w, pr } = bootstrapPr("minimal");
    w.green(pr, { review: true, evidence: { verify: { conclusion: "failure" } } });
    assert.deepEqual(verdict(gate(w, pr.number)), ["deny", "evidence-missing"]);
  });
  test("地基已交接后再来的 stage-0 PR → 认不出", () => {
    const w = world("gate-boot-late", { tier: "standard" });
    const pr = w.green(w.pr({ branch: "stage-0", base: "main", files: { "src/lib/boot.ts": "export const boot = 2;\n" } }), { review: true });
    assert.deepEqual(verdict(gate(w, pr.number)), ["deny", "unclassified"]);
  });
});
