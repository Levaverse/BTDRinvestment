// 审查回执的纯函数（M6B 2.7a，格式部分）：类别 kindOf、classIdFor，要不要审 reviewRequired，清单轻重 requiredChecklist，读目标侧与 PR 头侧文件的 blobReaderApi、blobReaderGit，
// 同家族范围 SAME_FAMILY_ALLOWED、sameFamilyAllowed，审查者回复的解析，回执校验 V1 到 V13（pr、local 两种模式），转换 toReviewJson、statusOf，以及导入范围的静态检查。
// 全部离线、不建夹具、不联网：M5 的 change-classes.mjs、trusted-release.mjs 用真函数，gh、git 用假实现。2.7b 在另一个文件（review-run-cases.mjs 等）里测 record、verify 与执行器脚本。
// 用例名里"同家族-…"那三个名字各是一个独立的 test()：M2 验收第 13 条按名字计数，名字在全仓库测试里只出现这一次（M5 的 merge-gate-cases.mjs 另有一例同名，合起来 2 次）。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { CLASS_TABLE, MAINTAINER_CONFIG_PATHS } from "../change-classes.mjs";
import {
  AUTHOR_SOURCES, CLI_FAMILY, DISPOSITIONS, EXECUTORS, FAMILIES, GATES, POLICY_FILES, RECEIPT_SCHEMA, REVIEWER_TOOLS, SAME_FAMILY_ALLOWED, SKIN_PATHS, SLUG,
  ARBITRATION_CONTEXT, arbitrationDescription, arbitrationEntries, arbitrationRecorded, blobReaderApi, blobReaderGit, canonicalJson, classIdFor, findingKey, isAncestorApi, kindOf, main, openMustKeys,
  originDigest, parseReviewerOutput, readChangesDescriptions, readReviewRecord, requiredChecklist, reviewRequired, runRecord, runVerify, sameFamilyAllowed, statusOf, toReviewJson, validateArbitration,
  validateExempt, validateReceipt,
} from "../review-record.mjs";
import { makeFixtureDir, removeFixtureDir } from "./helpers/fixture-root.mjs";
import { verifyReview } from "../trusted-release.mjs";
import { fakeApi, fakeArtifacts } from "./helpers/fake-api.mjs";
import { REVIEW_KEYS, giveReview } from "./helpers/review-fixture.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const scriptsDir = dirname(here);
const templateRoot = join(scriptsDir, "..", "..");
const fullSource = readFileSync(join(scriptsDir, "review-record.mjs"), "utf8");
// 纯函数部分：到"以下含 I/O"那一行为止，去掉 import 行（导入 node: 模块本身无副作用，I/O 在后面的函数里）。
const IO_MARKER = "// ═════════ 以下含 I/O";
const source = fullSource.slice(0, fullSource.indexOf(IO_MARKER)).split("\n").filter((line) => !line.startsWith("import ")).join("\n");

const hex = (char) => char.repeat(40);
const HEAD = hex("a");
const BASE = hex("b");
const DIFF = hex("c");
const MAIN = hex("d");
const change = (path, status = "M") => ({ path, status });
const SHOP_FILE = change("src/features/shop/a.ts");
const CI_FILE = change(".github/workflows/ci.yml");
const TYPES_FILE = change("src/lib/database.types.ts");
const FOUNDATION_SQL = "db/migrations/20261214000000_foundation_x.sql";
const flag = (value) => JSON.stringify({ delivered: value });

// ───────── 夹具：回执与上下文 ─────────

const finding = (over = {}) => ({
  id: "F1", kind: "suggest", severity: "P3", risk: "normal", path: "src/a.ts", summary: "命名可以更清楚", repro: "", gate: "none", disposition: "deferred", ...over,
});
const must = (over = {}) => finding({ kind: "must", severity: "P2", repro: "corepack pnpm vitest run src/a.test.ts", disposition: "open", ...over });
const receipt = (over = {}) => ({
  schema: 1, pr: 12, headSha: HEAD, baseRef: "integration", baseSha: BASE, diffBase: DIFF, kind: "module", authorFamily: "openai", authorSource: "argument", authorSession: "cez-run-1",
  reviewerFamily: "anthropic", reviewerSession: "claude-0a1b2c3d4e5f", reviewerTool: "claude-cli", checklist: "standard", round: 1, verdict: "approve", findings: [finding()],
  closesDebt: [], truncated: 0, createdAt: "2026-12-14T09:30:00Z", ...over,
});
const prCtx = ({ pr, ...over } = {}) => ({
  mode: "pr", inputPr: 12, pr: { number: 12, headSha: HEAD, baseRef: "integration", headRef: "module/shop", sameRepo: true, state: "open", ...pr },
  changes: [SHOP_FILE], strictCtx: { headBranch: "module/shop" }, tier: "standard", executor: "cloud", actor: "robot[bot]", maintainer: "owner", machine: "robot[bot]",
  deliveryBranch: "integration", ...over,
});
const foundationReceipt = (over = {}) => receipt({ pr: null, headSha: hex("f"), baseRef: "main", baseSha: MAIN, kind: "foundation", checklist: "strict", ...over });
const localCtx = ({ local, ...over } = {}) => ({
  mode: "local", local: { head: hex("f"), branch: "stage-0", mainSha: MAIN, ...local }, changes: [CI_FILE], strictCtx: { headBranch: "stage-0" }, tier: "standard", executor: "local", ...over,
});
const codes = (value, ctx) => validateReceipt(value, ctx).errors;
// 已仲裁意见的 arbitration 引用：round、family、仲裁那次的头提交、签发状态里的摘要。
const arb = (over = {}) => ({ round: 1, family: "google", headSha: hex("9"), digest: "0123456789abcdef", ...over });

describe("常量与 M5 对齐", () => {
  test("枚举、映射与计划写的一致，且都冻结", () => {
    assert.equal(RECEIPT_SCHEMA, 1);
    assert.deepEqual([...FAMILIES], ["anthropic", "openai", "google", "other"]);
    assert.deepEqual({ ...CLI_FAMILY }, { claude: "anthropic", codex: "openai" });
    assert.deepEqual([...AUTHOR_SOURCES], ["argument", "pr-body", "graph"]);
    assert.deepEqual([...REVIEWER_TOOLS], ["claude-cli", "codex-cli", "manual"]);
    assert.deepEqual([...GATES], ["F2-testnet", "G2-prod", "none"]);
    assert.deepEqual([...DISPOSITIONS], ["open", "deferred", "dismissed"]);
    assert.deepEqual([...EXECUTORS], ["cloud", "local"]);
    assert.equal(SLUG, "[a-z][a-z0-9]*(?:-[a-z0-9]+)*");
    for (const value of [FAMILIES, CLI_FAMILY, AUTHOR_SOURCES, REVIEWER_TOOLS, GATES, DISPOSITIONS, EXECUTORS, SKIN_PATHS, POLICY_FILES, SAME_FAMILY_ALLOWED]) assert.ok(Object.isFrozen(value));
  });
  test("POLICY_FILES 与 M5 的 MAINTAINER_CONFIG_PATHS 相同；SKIN_PATHS 恰是 M5 skin 类别接受的那四个文件", () => {
    assert.deepEqual([...POLICY_FILES].sort(), [...MAINTAINER_CONFIG_PATHS].sort());
    const skin = CLASS_TABLE.find(({ id }) => id === "skin");
    assert.equal(skin.rule({ phase: "pr", changes: SKIN_PATHS.map((path) => ({ path })) }).ok, true);
    for (const path of SKIN_PATHS) assert.equal(skin.rule({ phase: "pr", changes: [{ path }, { path: "src/app/extra.tsx" }] }).ok, false, path);
  });
});

describe("kindOf：类别", () => {
  const kind = (baseRef, headRef, deliveryBranch) => kindOf({ baseRef, headRef, ...(deliveryBranch ? { deliveryBranch } : {}) });
  test("1 report：任意目标", () => {
    for (const base of ["integration", "main", "elsewhere"]) assert.equal(kind(base, "report/2026-12-14"), "report", base);
    assert.equal(kind("integration", "report/2026-12-1"), "maintainer-class");
  });
  test("2 approval：任意目标", () => {
    for (const base of ["integration", "main"]) assert.equal(kind(base, "approval/pr-7"), "approval", base);
    assert.equal(kind("main", "approval/pr-0"), "maintenance");
  });
  test("3 module：交付分支上的 module/<板块>、fix/<板块>-<n>", () => {
    assert.equal(kind("integration", "module/shop"), "module");
    assert.equal(kind("integration", "module/blog-v2"), "module");
    assert.equal(kind("integration", "fix/shop-3"), "module");
  });
  test("3 地基修订 fix/foundation-<n> 不是 module：目标 integration → maintainer-class，目标 main → maintenance", () => {
    assert.equal(kind("integration", "fix/foundation-3"), "maintainer-class");
    assert.equal(kind("main", "fix/foundation-3"), "maintenance");
    assert.equal(kind("integration", "fix/foundation-23"), "maintainer-class");
  });
  test("3 fix/foundation-2-3：SLUG 是 foundation-2，按 module（守卫按 modules 拒绝它，这一例只固定行为）", () => {
    assert.equal(kind("integration", "fix/foundation-2-3"), "module");
  });
  test("3 module/foundation 与 M5 的 module 头一样不算普通板块", () => {
    assert.equal(kind("integration", "module/foundation"), "maintainer-class");
  });
  test("3 大写板块名 module/Shop 不匹配 → maintainer-class", () => {
    assert.equal(kind("integration", "module/Shop"), "maintainer-class");
    assert.equal(kind("integration", "fix/Shop-3"), "maintainer-class");
    assert.equal(kind("integration", "fix/shop-0"), "maintainer-class");
  });
  test("3 极简档的交付分支是 main：module/shop 目标 main、deliveryBranch 为 main → module；为 integration → maintenance", () => {
    assert.equal(kind("main", "module/shop", "main"), "module");
    assert.equal(kind("main", "fix/shop-3", "main"), "module");
    assert.equal(kind("main", "module/shop", "integration"), "maintenance");
    assert.equal(kind("main", "module/shop"), "maintenance");
    assert.equal(kind("integration", "module/shop", "main"), "maintainer-class");
  });
  test("4 foundation：stage-0 → main", () => {
    assert.equal(kind("main", "stage-0"), "foundation");
    assert.equal(kind("main", "stage-0", "main"), "foundation");
    assert.equal(kind("integration", "stage-0"), "maintainer-class");
  });
  test("5 release：integration → main", () => {
    assert.equal(kind("main", "integration"), "release");
  });
  test("6 d1：目标 main、d1/ 开头", () => {
    assert.equal(kind("main", "d1/2026-12-14-1"), "d1");
    assert.equal(kind("main", "d1/x", "main"), "d1");
    assert.equal(kind("integration", "d1/x"), "maintainer-class");
  });
  test("7 maintenance：目标 main 的其他头", () => {
    assert.equal(kind("main", "docs/tweak"), "maintenance");
    assert.equal(kind("main", "sync/main-3"), "maintenance");
  });
  test("8 maintainer-class：目标 integration 的其他头", () => {
    for (const head of ["skin/a", "sync/main-3", "fix/foundation-3", "showcase/spring", "whatever"]) assert.equal(kind("integration", head), "maintainer-class", head);
  });
  test("9 其余目标与不是字符串的输入 → null", () => {
    assert.equal(kind("feature", "module/shop"), null);
    assert.equal(kind("release-1", "stage-0"), null);
    assert.equal(kindOf({}), null);
    assert.equal(kindOf({ baseRef: "main", headRef: 5 }), null);
    assert.equal(kindOf(), null);
  });
});

const many = (count, make) => Array.from({ length: count }, (_, i) => make(i));

describe("classIdFor：类别翻译成 M5 的 classId", () => {
  const maintainer = (headRef, changes) => classIdFor({ kind: "maintainer-class", headRef, changes });
  test("七个直接类别各一例", () => {
    const direct = { module: "module", report: "report", release: "release", foundation: "bootstrap", d1: "d1-intake", maintenance: "main-maintenance", approval: "approval-record" };
    for (const [kind, classId] of Object.entries(direct)) assert.equal(classIdFor({ kind, headRef: "x", changes: [] }), classId, kind);
  });
  test("认不出的类别（含 null）一律 foundation-repair（最严）", () => {
    for (const kind of [null, undefined, "bogus", "constructor", "__proto__"]) assert.equal(classIdFor({ kind, headRef: "x", changes: [] }), "foundation-repair", String(kind));
  });
  test("窄形状 skin：skin/a 四个文件", () => {
    assert.equal(maintainer("skin/a", SKIN_PATHS.map((path) => change(path))), "skin");
    assert.equal(maintainer("skin/a", [change("DESIGN.md")]), "skin");
  });
  test("窄形状 main-sync：sync/main-3", () => {
    assert.equal(maintainer("sync/main-3", [change(".ai/README.md")]), "main-sync");
  });
  test("窄形状 type-sync：fix/foundation-2 只改 src/lib/database.types.ts（M）", () => {
    assert.equal(maintainer("fix/foundation-2", [TYPES_FILE]), "type-sync");
  });
  test("窄形状 foundation-migration：fix/foundation-2 只加 ..._foundation_x.sql", () => {
    assert.equal(maintainer("fix/foundation-2", [change(FOUNDATION_SQL, "A")]), "foundation-migration");
    assert.equal(maintainer("fix/foundation-2", [change(FOUNDATION_SQL, "A"), change("db/migrations/20261214000001_foundation_y.sql", "A")]), "foundation-migration");
  });
  test("同名文件状态为 M → foundation-repair（改已有迁移）", () => {
    assert.equal(maintainer("fix/foundation-2", [change(FOUNDATION_SQL, "M")]), "foundation-repair");
  });
  test("changes 为 null → foundation-repair", () => {
    for (const head of ["fix/foundation-2", "skin/a", "showcase/spring"]) assert.equal(maintainer(head, null), "foundation-repair", head);
  });
  test("#96 形状 151 个文件：fix/foundation-23 改 src/app/**、public/** → foundation-repair", () => {
    const files = [...many(100, (i) => change("src/app/section" + i + "/page.tsx")), ...many(51, (i) => change("public/img/p" + i + ".png"))];
    assert.equal(files.length, 151);
    assert.equal(maintainer("fix/foundation-23", files), "foundation-repair");
  });
  test("showcase/spring 这类认不出的分支 → foundation-repair", () => {
    assert.equal(maintainer("showcase/spring", [change("src/app/page.tsx")]), "foundation-repair");
  });
  test("窄形状的反例：skin 多一个文件、skin 空改动、类型文件加模式变化、迁移夹带别的文件或子目录、名字不含 _foundation_ → foundation-repair", () => {
    assert.equal(maintainer("skin/a", [...SKIN_PATHS.map((path) => change(path)), change("src/app/extra.tsx")]), "foundation-repair");
    assert.equal(maintainer("skin/a", []), "foundation-repair");
    assert.equal(maintainer("fix/foundation-2", [{ ...TYPES_FILE, oldMode: "100644", newMode: "100755" }]), "foundation-repair");
    assert.equal(maintainer("fix/foundation-2", [TYPES_FILE, change("src/lib/other.ts")]), "foundation-repair");
    assert.equal(maintainer("fix/foundation-2", [change(FOUNDATION_SQL, "A"), change("docs/plan.md", "A")]), "foundation-repair");
    assert.equal(maintainer("fix/foundation-2", [change("db/migrations/sub/20261214000000_foundation_x.sql", "A")]), "foundation-repair");
    assert.equal(maintainer("fix/foundation-2", [change("db/migrations/20261214000000_shop_x.sql", "A")]), "foundation-repair");
    assert.equal(maintainer("fix/foundation-2", [change("db/migrations/20261214000000_foundation_x.txt", "A")]), "foundation-repair");
    assert.equal(maintainer("fix/foundation-2", [{ ...change(FOUNDATION_SQL, "A"), newMode: "120000" }]), "foundation-repair");
    assert.equal(maintainer("fix/foundation-2", [change(FOUNDATION_SQL, "D")]), "foundation-repair");
    assert.equal(maintainer("fix/foundation-2", []), "foundation-repair");
    assert.equal(maintainer("fix/foundation-x", [TYPES_FILE]), "foundation-repair");
  });
  test("列表里有一项不是合法改动 → 当作列不全", () => {
    assert.equal(maintainer("fix/foundation-2", [TYPES_FILE, null]), "foundation-repair");
    assert.equal(maintainer("fix/foundation-2", [{ status: "M" }]), "foundation-repair");
  });
});

describe("reviewRequired：要不要审", () => {
  const need = (kind, tier, changes = [SHOP_FILE], headRef = "module/shop", strictCtx) => reviewRequired({ kind, tier, headRef, changes, strictCtx });
  test("report、approval、null 都不审", () => {
    for (const tier of ["minimal", "standard", "high", null]) {
      assert.equal(need("report", tier, [change("docs/run-report.md")], "report/2026-12-14"), false, "report " + tier);
      assert.equal(need("approval", tier, [change(".github/release-approvals.json", "A")], "approval/pr-7"), false, "approval " + tier);
      assert.equal(need(null, tier), false, "null " + tier);
    }
  });
  test("d1：极简档不审，标准、高保障、读不出档位都审", () => {
    const outcome = ["minimal", "standard", "high", null].map((tier) => need("d1", tier, [change("docs/intake-checklist.json")], "d1/2026-12-14-1"));
    assert.deepEqual(outcome, [false, true, true, true]);
  });
  test("module：标准、高保障（含读不出档位）都审，极简档只在命中严格路径时审", () => {
    assert.equal(need("module", "standard"), true);
    assert.equal(need("module", "high"), true);
    assert.equal(need("module", null), true);
    assert.equal(need("module", "minimal"), false);
    assert.equal(need("module", "bogus"), true);
  });
  test("极简档的 module：加 .github/workflows/ci.yml → 审；含 _destructive_ 迁移 → 审；changes 为 null → 审；同一组在标准档都审", () => {
    const destructive = change("db/migrations/20261214000000_shop_destructive_drop_note.sql", "A");
    for (const [name, changes] of [["改 CI", [SHOP_FILE, CI_FILE]], ["破坏性迁移", [SHOP_FILE, destructive]], ["列不全", null]]) {
      assert.equal(need("module", "minimal", changes), true, "极简 " + name);
      assert.equal(need("module", "standard", changes), true, "标准 " + name);
    }
    assert.equal(need("module", "minimal", [SHOP_FILE]), false);
    assert.equal(need("module", "minimal", []), false);
  });
  test("改了 docs/tier.md 或授权文件的 PR 不经审查（M5 判 maintainer-required）：任何档位、任何类别都是 false；列表里夹带别的文件也一样", () => {
    for (const tier of ["minimal", "standard", "high", null]) {
      assert.equal(need("maintenance", tier, [change("docs/tier.md")], "docs/tier"), false, "tier.md " + tier);
      assert.equal(need("maintenance", tier, [change("docs/ops/authorizations.md")], "docs/auth"), false, "authorizations " + tier);
      assert.equal(need("module", tier, [SHOP_FILE, change("docs/tier.md")]), false, "夹带 " + tier);
    }
  });
  test("docs/waivers.md 不在其中：maintenance 只改它，三档与读不出档位下都审，清单是 strict（高保障档同样先审，审完由你点）", () => {
    for (const tier of ["minimal", "standard", "high", null]) {
      assert.equal(need("maintenance", tier, [change("docs/waivers.md")], "docs/waive"), true, String(tier));
      assert.equal(requiredChecklist({ kind: "maintenance", headRef: "docs/waive", changes: [change("docs/waivers.md")] }), "strict");
    }
  });
  test("其余类别：维护者类别、release、foundation、maintenance 在三档都审", () => {
    for (const tier of ["minimal", "standard", "high", null]) {
      assert.equal(need("maintainer-class", tier, [TYPES_FILE], "fix/foundation-2"), true, "maintainer-class " + tier);
      assert.equal(need("release", tier, [change("src/a.ts")], "integration"), true, "release " + tier);
      assert.equal(need("foundation", tier, [CI_FILE], "stage-0"), true, "foundation " + tier);
      assert.equal(need("maintenance", tier, [change("docs/plan.md")], "docs/plan"), true, "maintenance " + tier);
    }
  });
  test("认不出的类别按需要审（最严）", () => {
    assert.equal(need("bogus", "minimal", [change("src/a.ts")], "x"), true);
  });
  test("极简档正常交付：module/shop 改 src/features/shop/a.ts 加自己的开关 false→true → 不审", () => {
    const strictCtx = { headBranch: "module/shop", readBlob: (side, path) => (path === "e2e/acceptance/delivered/shop.json" ? flag(side === "head") : null) };
    const changes = [SHOP_FILE, change("e2e/acceptance/delivered/shop.json")];
    assert.equal(need("module", "minimal", changes, "module/shop", strictCtx), false);
    assert.equal(requiredChecklist({ kind: "module", headRef: "module/shop", changes, strictCtx }), "standard");
  });
  test("标准档正常交付 standard：同一改动在标准档要审，清单是 standard，不是 strict", () => {
    const strictCtx = { headBranch: "module/shop", readBlob: (side, path) => (path === "e2e/acceptance/delivered/shop.json" ? flag(side === "head") : null) };
    const changes = [SHOP_FILE, change("e2e/acceptance/delivered/shop.json")];
    assert.equal(need("module", "standard", changes, "module/shop", strictCtx), true);
    assert.equal(requiredChecklist({ kind: "module", headRef: "module/shop", changes, strictCtx }), "standard");
  });
  test("反向翻转：true→false → 极简档也要审，清单 strict", () => {
    const strictCtx = { headBranch: "module/shop", readBlob: (side, path) => (path === "e2e/acceptance/delivered/shop.json" ? flag(side === "base") : null) };
    const changes = [SHOP_FILE, change("e2e/acceptance/delivered/shop.json")];
    assert.equal(need("module", "minimal", changes, "module/shop", strictCtx), true);
    assert.equal(requiredChecklist({ kind: "module", headRef: "module/shop", changes, strictCtx }), "strict");
  });
  test("别的板块的开关、地基修订改开关、新增开关、开关状态不是 M → 都是 strict", () => {
    const readBlob = (side, path) => (path.startsWith("e2e/acceptance/delivered/") ? flag(side === "head") : null);
    const strictOf = (kind, headRef, changes) => requiredChecklist({ kind, headRef, changes, strictCtx: { headBranch: headRef, readBlob } });
    assert.equal(strictOf("module", "module/shop", [SHOP_FILE, change("e2e/acceptance/delivered/blog.json")]), "strict");
    assert.equal(strictOf("maintainer-class", "fix/foundation-3", [change("e2e/acceptance/delivered/shop.json")]), "strict");
    assert.equal(strictOf("module", "module/shop", [SHOP_FILE, change("e2e/acceptance/delivered/shop2.json", "A")]), "strict");
    assert.equal(strictOf("module", "module/shop", [SHOP_FILE, change("e2e/acceptance/delivered/shop.json", "D")]), "strict");
    assert.equal(strictOf("module", "module/shop", [SHOP_FILE, change("e2e/acceptance/delivered/shop.json", "M")]), "standard");
    assert.equal(strictOf("module", "fix/shop-3", [SHOP_FILE, change("e2e/acceptance/delivered/shop.json", "M")]), "standard");
  });
  test("没有 strictCtx.readBlob 时第一例变为要审、strict（只会更严）", () => {
    const changes = [SHOP_FILE, change("e2e/acceptance/delivered/shop.json")];
    assert.equal(need("module", "minimal", changes, "module/shop"), true);
    assert.equal(need("module", "minimal", changes, "module/shop", { headBranch: "module/shop" }), true);
    assert.equal(requiredChecklist({ kind: "module", headRef: "module/shop", changes }), "strict");
    assert.equal(requiredChecklist({ kind: "module", headRef: "module/shop", changes, strictCtx: { readBlob: () => flag(false) } }), "strict");
  });
  test("开关文件读不到或读出的不是合法开关：不豁免", () => {
    const changes = [SHOP_FILE, change("e2e/acceptance/delivered/shop.json")];
    for (const readBlob of [() => null, () => { throw new Error("boom"); }, () => "not json", () => 5]) {
      assert.equal(need("module", "minimal", changes, "module/shop", { headBranch: "module/shop", readBlob }), true);
    }
  });
  test("端到端：用 blobReaderApi 读开关（base 取目标分支名、head 取头提交），极简档正常交付 → 不审", () => {
    const gh = fakeGh({ "main:e2e/acceptance/delivered/shop.json": flag(false), [HEAD + ":e2e/acceptance/delivered/shop.json"]: flag(true) });
    const strictCtx = { headBranch: "module/shop", readBlob: blobReaderApi({ gh, baseRef: "main", headSha: HEAD }) };
    assert.equal(need("module", "minimal", [SHOP_FILE, change("e2e/acceptance/delivered/shop.json")], "module/shop", strictCtx), false);
    assert.deepEqual(gh.calls.map((args) => args.at(-1)), [
      "repos/{owner}/{repo}/contents/e2e/acceptance/delivered/shop.json?ref=main",
      "repos/{owner}/{repo}/contents/e2e/acceptance/delivered/shop.json?ref=" + HEAD,
    ]);
  });
});

describe("requiredChecklist：清单轻重", () => {
  const level = (kind, headRef, changes) => requiredChecklist({ kind, headRef, changes });
  test("只改 src/features/shop/a.ts 的 module → standard；加 .github/workflows/ci.yml → strict", () => {
    assert.equal(level("module", "module/shop", [SHOP_FILE]), "standard");
    assert.equal(level("module", "module/shop", [SHOP_FILE, CI_FILE]), "strict");
    assert.equal(level("module", "module/shop", [change(".ai/bin/x.mjs")]), "strict");
    assert.equal(level("module", "module/shop", [change("e2e/acceptance/shop.spec.ts")]), "strict");
  });
  test("fix/shop-3 只加破坏性迁移 → strict", () => {
    assert.equal(level("module", "fix/shop-3", [change("db/migrations/20261214000000_shop_destructive_drop_note.sql", "A")]), "strict");
    assert.equal(level("module", "fix/shop-3", [change("db/migrations/20261214000000_shop_add_note.sql", "A")]), "standard");
  });
  test("fix/foundation-2 只改（M）类型文件 → standard；只加 _foundation_ 迁移 → standard，状态为 M → strict", () => {
    assert.equal(level("maintainer-class", "fix/foundation-2", [TYPES_FILE]), "standard");
    assert.equal(level("maintainer-class", "fix/foundation-2", [change(FOUNDATION_SQL, "A")]), "standard");
    assert.equal(level("maintainer-class", "fix/foundation-2", [change(FOUNDATION_SQL, "M")]), "strict");
  });
  test("展示冲刺（2.25）：showcase/spring 目标 integration → maintainer-class、strict；fix/foundation-23 只改 public/ 下 4 个图片 → strict（不属窄形状）", () => {
    assert.equal(kindOf({ baseRef: "integration", headRef: "showcase/spring", deliveryBranch: "integration" }), "maintainer-class");
    assert.equal(level("maintainer-class", "showcase/spring", [change("public/img/a.png", "A")]), "strict");
    assert.equal(classIdFor({ kind: "maintainer-class", headRef: "showcase/spring", changes: [change("public/img/a.png", "A")] }), "foundation-repair");
    const four = ["a", "b", "c", "d"].map((name) => change("public/img/" + name + ".png"));
    assert.equal(level("maintainer-class", "fix/foundation-23", four), "strict");
    assert.equal(classIdFor({ kind: "maintainer-class", headRef: "fix/foundation-23", changes: four }), "foundation-repair");
  });
  test("fix/foundation-23 改 151 个 src/app/**、public/** 文件 → strict", () => {
    const files = [...many(100, (i) => change("src/app/section" + i + "/page.tsx")), ...many(51, (i) => change("public/img/p" + i + ".png"))];
    assert.equal(level("maintainer-class", "fix/foundation-23", files), "strict");
  });
  test("skin/a 四个文件 → standard，五个文件 → strict", () => {
    const four = SKIN_PATHS.map((path) => change(path));
    assert.equal(level("maintainer-class", "skin/a", four), "standard");
    assert.equal(level("maintainer-class", "skin/a", [...four, change("src/app/extra.tsx")]), "strict");
  });
  test("changes 为 null → strict；maintenance 只改 docs/plan.md → strict；module/shop 夹带 docs/waivers.md → strict", () => {
    assert.equal(level("module", "module/shop", null), "strict");
    assert.equal(level("maintainer-class", "skin/a", null), "strict");
    assert.equal(level("maintenance", "docs/plan", [change("docs/plan.md")]), "strict");
    assert.equal(level("module", "module/shop", [SHOP_FILE, change("docs/waivers.md")]), "strict");
  });
  test("认不出的类别、没有 changes 参数、有一项不合法 → strict", () => {
    assert.equal(level("bogus", "x", [SHOP_FILE]), "strict");
    assert.equal(requiredChecklist(), "strict");
    assert.equal(level("module", "module/shop", [SHOP_FILE, 5]), "strict");
  });
  test("以 . 开头的路径也算命中（M5 的目录前缀兜底）", () => {
    assert.equal(level("module", "module/shop", [change(".github/scripts/.x")]), "strict");
  });
});

// ───────── 读文件文本 ─────────

// 假 gh：files 的键是 "<ref>:<路径>"，值是文件文本；其余一律 404。calls 记下每次的参数。
function fakeGh(files, options = {}) {
  const calls = [];
  const gh = (args) => {
    calls.push(args);
    const last = args.at(-1);
    const found = /^repos\/\{owner\}\/\{repo\}\/contents\/(.+)\?ref=(.+)$/.exec(last);
    const key = found ? decodeURIComponent(found[2]) + ":" + found[1].split("/").map(decodeURIComponent).join("/") : null;
    if (!found || !Object.hasOwn(files, key)) return { status: 1, stdout: "", stderr: "gh: Not Found (HTTP 404)" };
    const text = files[key];
    if (options.raw) return { status: 0, stdout: options.raw, stderr: "" };
    const content = Buffer.from(text, "utf8").toString("base64").replace(/(.{60})/g, "$1\n");
    return { status: 0, stdout: JSON.stringify({ type: "file", encoding: "base64", size: Buffer.byteLength(text, "utf8"), content, ...options.body }), stderr: "" };
  };
  gh.calls = calls;
  return gh;
}

describe("blobReaderApi：只读 contents 接口", () => {
  const flagPath = "e2e/acceptance/delivered/shop.json";
  test('readBlob("base", p) 调 contents/<p>?ref=<目标分支名>，readBlob("head", p) 调 ?ref=<头提交号>；都只发 GET', () => {
    const gh = fakeGh({ ["integration:" + flagPath]: flag(false), [HEAD + ":" + flagPath]: flag(true) });
    const read = blobReaderApi({ gh, baseRef: "integration", headSha: HEAD });
    assert.equal(read("base", flagPath), flag(false));
    assert.equal(read("head", flagPath), flag(true));
    assert.deepEqual(gh.calls, [
      ["api", "--method", "GET", "repos/{owner}/{repo}/contents/" + flagPath + "?ref=integration"],
      ["api", "--method", "GET", "repos/{owner}/{repo}/contents/" + flagPath + "?ref=" + HEAD],
    ]);
  });
  test("404 与任何出错 → null", () => {
    const read = blobReaderApi({ gh: fakeGh({}), baseRef: "integration", headSha: HEAD });
    assert.equal(read("base", flagPath), null);
    assert.equal(read("head", flagPath), null);
    assert.equal(blobReaderApi({ gh: () => { throw new Error("boom"); }, baseRef: "integration", headSha: HEAD })("base", flagPath), null);
    assert.equal(blobReaderApi({ gh: () => ({ status: 0, stdout: "not json" }), baseRef: "integration", headSha: HEAD })("base", flagPath), null);
    assert.equal(blobReaderApi({ baseRef: "integration", headSha: HEAD })("base", flagPath), null);
  });
  test("不是普通文件（目录、符号链接、子模块）、超过 1 MB、不是有效 UTF-8 → null", () => {
    const files = { ["integration:" + flagPath]: flag(false) };
    const read = (options) => blobReaderApi({ gh: fakeGh(files, options), baseRef: "integration", headSha: HEAD })("base", flagPath);
    assert.equal(read({}), flag(false));
    assert.equal(read({ raw: JSON.stringify([{ type: "file", name: "x" }]) }), null);
    for (const type of ["dir", "symlink", "submodule"]) assert.equal(read({ body: { type } }), null, type);
    assert.equal(read({ body: { size: 1024 * 1024 + 1 } }), null);
    assert.equal(read({ body: { encoding: "none", content: "" } }), null);
    assert.equal(read({ body: { content: Buffer.from([0xff, 0xfe, 0x7b]).toString("base64") } }), null);
    const big = "x".repeat(1024 * 1024 + 1);
    assert.equal(read({ raw: JSON.stringify({ type: "file", encoding: "base64", size: 10, content: Buffer.from(big).toString("base64") }) }), null);
  });
  test("路径或版本不合规时不调用 gh：.. 段、绝对路径、反斜线、控制字符、空段；头不是 40 位提交号；side 不认识", () => {
    const gh = fakeGh({});
    const read = blobReaderApi({ gh, baseRef: "integration", headSha: HEAD });
    for (const path of ["../x", "a/../x", "/etc/passwd", "a\\b", "a\nb", "a//b", "", "./a", undefined, 5]) assert.equal(read("base", path), null, String(path));
    assert.equal(read("sideways", flagPath), null);
    assert.equal(blobReaderApi({ gh, baseRef: "integration", headSha: "main" })("head", flagPath), null);
    assert.equal(blobReaderApi({ gh, baseRef: "", headSha: HEAD })("base", flagPath), null);
    assert.equal(gh.calls.length, 0);
  });
  test("路径与分支名在接口地址里按段编码，查询串与片段不能被夹带", () => {
    const gh = fakeGh({});
    const read = blobReaderApi({ gh, baseRef: "feature/a b?x=1#y", headSha: HEAD });
    read("base", "dir name/we?ird#file.json");
    assert.equal(gh.calls.length, 1);
    assert.equal(gh.calls[0].at(-1), "repos/{owner}/{repo}/contents/dir%20name/we%3Fird%23file.json?ref=feature%2Fa%20b%3Fx%3D1%23y");
  });
});

describe("blobReaderGit：只运行 git show", () => {
  const flagPath = "e2e/acceptance/delivered/shop.json";
  const fakeGit = (files) => {
    const calls = [];
    const git = (args) => {
      calls.push(args);
      if (args[0] !== "show" || !Object.hasOwn(files, args[1])) throw new Error("fatal: path does not exist");
      return files[args[1]];
    };
    git.calls = calls;
    return git;
  };
  test('readBlob("base", p) 调 git show origin/<目标>:<p>，readBlob("head", p) 调 git show <头>:<p>；除此之外什么都不运行', () => {
    const git = fakeGit({ ["origin/integration:" + flagPath]: flag(false), [HEAD + ":" + flagPath]: flag(true) });
    const read = blobReaderGit({ git, baseRev: "origin/integration", headRev: HEAD });
    assert.equal(read("base", flagPath), flag(false));
    assert.equal(read("head", flagPath), flag(true));
    assert.deepEqual(git.calls, [["show", "origin/integration:" + flagPath], ["show", HEAD + ":" + flagPath]]);
  });
  test("读不到（git 出错）、超过 1 MB → null", () => {
    const read = blobReaderGit({ git: fakeGit({ ["origin/integration:big"]: "x".repeat(1024 * 1024 + 1) }), baseRev: "origin/integration", headRev: HEAD });
    assert.equal(read("base", flagPath), null);
    assert.equal(read("head", flagPath), null);
    assert.equal(read("base", "big"), null);
  });
  test("版本或路径不合规时不调用 git：以 - 开头的版本、含冒号或空白的版本、.. 段、side 不认识", () => {
    const git = fakeGit({});
    for (const baseRev of ["--output=x", "a:b", "a b", "", undefined]) assert.equal(blobReaderGit({ git, baseRev, headRev: HEAD })("base", flagPath), null, String(baseRev));
    const read = blobReaderGit({ git, baseRev: "origin/integration", headRev: HEAD });
    assert.equal(read("base", "../x"), null);
    assert.equal(read("tail", flagPath), null);
    assert.equal(blobReaderGit({ baseRev: "origin/integration", headRev: HEAD })("base", flagPath), null);
    assert.equal(git.calls.length, 0);
  });
});

// ───────── 同家族范围 ─────────

describe("SAME_FAMILY_ALLOWED 与 sameFamilyAllowed", () => {
  test("sameFamilyAllowed 的真值表（kind、required、tier、executor）", () => {
    const rows = [
      ["module", "standard", "minimal", "cloud", false], ["module", "standard", "minimal", "local", false],
      ["module", "standard", "standard", "cloud", true], ["module", "standard", "standard", "local", true],
      ["module", "standard", "high", "cloud", false], ["module", "standard", "high", "local", false],
      ["module", "standard", null, "cloud", false], ["module", "standard", undefined, "local", false],
      ["module", "standard", "standard", null, true], ["module", "standard", "standard", "other", true],
      ["module", "strict", "minimal", "local", false], ["module", "strict", "standard", "cloud", false], ["module", "strict", "high", "local", false],
      ["module", undefined, "standard", "local", false],
      ["foundation", "standard", "minimal", "local", true], ["foundation", "strict", "minimal", "local", true],
      ["foundation", "standard", "standard", "local", true], ["foundation", "strict", "standard", "local", true],
      ["foundation", "strict", "high", "local", false], ["foundation", "standard", null, "local", false],
      ["foundation", "strict", "minimal", "cloud", false], ["foundation", "strict", "standard", "cloud", false],
      ["foundation", "strict", "standard", null, false], ["foundation", "strict", "standard", undefined, false],
      ["maintainer-class", "standard", "standard", "local", false], ["maintainer-class", "strict", "minimal", "local", false],
      ["maintenance", "strict", "standard", "local", false], ["release", "strict", "standard", "local", false], ["d1", "standard", "standard", "local", false],
      ["report", "standard", "standard", "local", false], ["approval", "standard", "standard", "cloud", false], [null, "standard", "standard", "local", false],
      ["bogus", "standard", "standard", "local", false],
    ];
    for (const [kind, required, tier, executor, expected] of rows) {
      assert.equal(sameFamilyAllowed({ kind, required, tier, executor }), expected, [kind, required, tier, executor].join("/"));
    }
    assert.equal(sameFamilyAllowed(), false);
  });
  test("表本身：三行，第三行（要审的其余类别）三档全不允许，哪一行都不在高保障档允许", () => {
    assert.deepEqual(SAME_FAMILY_ALLOWED.map(({ category }) => category), ["普通板块 PR", "地基", "要审的其余类别"]);
    assert.deepEqual(SAME_FAMILY_ALLOWED[2].match.map(({ kind, checklist }) => kind + ":" + checklist), [
      "maintainer-class:null", "maintenance:null", "release:null", "d1:null", "module:strict",
    ]);
    for (const row of SAME_FAMILY_ALLOWED) assert.equal(row.high, "deny", row.category);
    assert.deepEqual([SAME_FAMILY_ALLOWED[2].minimal, SAME_FAMILY_ALLOWED[2].standard, SAME_FAMILY_ALLOWED[2].high], ["deny", "deny", "deny"]);
  });

  // 与 M2 11.1 第 8 步写进手册的"同家族审查的适用范围"表前两行逐格一致。M2 未合入（手册里没有这张表）时 skip。
  const manual = readFileSync(join(templateRoot, "docs", "workflow-manual.md"), "utf8").split("\n");
  const at = manual.findIndex((line) => line.trim() === "**同家族审查的适用范围**");
  const tableLines = [];
  if (at >= 0) {
    let i = at + 1;
    while (i < manual.length && !manual[i].startsWith("|")) i += 1;
    for (; i < manual.length && manual[i].startsWith("|"); i += 1) tableLines.push(manual[i]);
  }
  const cells = (line) => line.split("|").slice(1, -1).map((cell) => cell.trim());
  const body = tableLines.map(cells).filter((row) => !row.every((cell) => /^:?-{3,}:?$/.test(cell))).slice(1);
  test("SAME_FAMILY_ALLOWED 与手册适用范围表的前两行逐格一致（类别、执行器、三档）", { skip: body.length < 2 && "手册里没有\"适用范围\"表（M2 未合入）；记入 notes.md" }, () => {
    const tierWord = { "不要求审查": "none", "允许同家族": "allow", "必须另一家族": "deny" };
    const execWord = { "云端、本地": ["cloud", "local"], "仅本地": ["local"] };
    assert.equal(body.length, 4, "表应有 4 行");
    for (const [index, row] of body.slice(0, 2).entries()) {
      const mine = SAME_FAMILY_ALLOWED[index];
      assert.ok(row[0].startsWith(mine.category), row[0]);
      assert.deepEqual(execWord[row[1]], [...mine.executors], row[1]);
      assert.deepEqual(row.slice(2, 5).map((cell) => tierWord[cell]), [mine.minimal, mine.standard, mine.high], row.join("|"));
    }
  });
});

// ───────── 审查者回复的解析 ─────────

describe("parseReviewerOutput", () => {
  const promptFile = readFileSync(join(templateRoot, ".ai", "prompts", "review-output.md"), "utf8");
  const fences = [...promptFile.matchAll(/```\n([\s\S]*?)```/g)].map((match) => match[1]);
  const block = (json, verdict = "VERDICT: approve") => "REVIEW-FINDINGS\n" + json + "\nEND-REVIEW-FINDINGS\n" + verdict + "\n";

  test("review-output.md 的两个例子（空的 approve、带一条必修的 changes）都能解析", () => {
    assert.equal(fences.length, 2);
    const empty = parseReviewerOutput(fences[0]);
    assert.deepEqual(empty, { verdict: "approve", findings: [], closes: [], errors: [] });
    const full = parseReviewerOutput("先说几句话。\n\n" + fences[1]);
    assert.deepEqual(full.errors, []);
    assert.equal(full.verdict, "changes");
    assert.equal(full.findings.length, 1);
    assert.equal(full.findings[0].repro, 'corepack pnpm vitest run src/features/payments/match.test.ts -t "unmatched"');
    assert.deepEqual(full.closes, []);
  });
  test("回执校验会拒收的大小问题在解析时就报 too-long（E1 实测：一条 repro 315 字，整轮审查白跑）", () => {
    const one = (over) => block(JSON.stringify({ findings: [{ id: "F1", kind: "must", severity: "P1", risk: "high", path: "src/a.ts", summary: "边界没处理", repro: "pnpm test", gate: "none", ...over }] }), "VERDICT: changes");
    assert.deepEqual(parseReviewerOutput(one({})).errors, []);
    assert.deepEqual(parseReviewerOutput(one({ summary: "x".repeat(300), path: "p".repeat(300), repro: "r".repeat(1000) })).errors, [], "summary、path 正好 300 字、repro 正好 1000 字可以");
    for (const over of [{ repro: "x".repeat(1001) }, { summary: "y".repeat(301) }, { path: "z".repeat(301) }, { summary: "第一行\n第二行" }]) {
      const out = parseReviewerOutput(one(over));
      assert.deepEqual(out.errors, ["too-long"], JSON.stringify(over).slice(0, 40));
      assert.equal(out.verdict, null);
    }
    const many = Array.from({ length: 41 }, (_, i) => ({ id: "F" + (i + 1), kind: "suggest", severity: "P3", risk: "normal", path: "src/a.ts", summary: "s" + i, repro: "", gate: "none" }));
    assert.deepEqual(parseReviewerOutput(block(JSON.stringify({ findings: many }))).errors, ["too-long"]);
    assert.deepEqual(parseReviewerOutput(block(JSON.stringify({ findings: many.slice(0, 40) }))).errors, []);
  });
  test("closes 是可选的：缺省为 []；给了就原样返回", () => {
    assert.deepEqual(parseReviewerOutput(block('{"findings": []}')).closes, []);
    assert.deepEqual(parseReviewerOutput(block('{"findings": [], "closes": ["D-12-F3"]}')).closes, ["D-12-F3"]);
  });
  test("块前面可以有别的文字；CRLF 换行也行；行尾空白不碍事", () => {
    const text = "我审了。\r\nREVIEW-FINDINGS  \r\n{\"findings\": []}\r\nEND-REVIEW-FINDINGS\r\nVERDICT: human  \r\n\r\n";
    assert.deepEqual(parseReviewerOutput(text), { verdict: "human", findings: [], closes: [], errors: [] });
  });
  test("缺 VERDICT 行 → no-verdict", () => {
    for (const text of ["REVIEW-FINDINGS\n{\"findings\": []}\nEND-REVIEW-FINDINGS\n", "REVIEW-FINDINGS\n{\"findings\": []}\nEND-REVIEW-FINDINGS", block('{"findings": []}', "VERDICT: maybe")]) {
      const result = parseReviewerOutput(text);
      assert.ok(result.errors.includes("no-verdict"), text);
      assert.equal(result.verdict, null);
    }
  });
  test("VERDICT 之后还有文字、两行 VERDICT、VERDICT 之前夹文字 → trailing-text", () => {
    assert.deepEqual(parseReviewerOutput(block('{"findings": []}') + "谢谢\n").errors, ["trailing-text"]);
    assert.deepEqual(parseReviewerOutput(block('{"findings": []}') + "VERDICT: changes\n").errors, ["trailing-text"]);
    assert.deepEqual(parseReviewerOutput(block('{"findings": []}', "多说一句\nVERDICT: approve")).errors, ["trailing-text"]);
    assert.deepEqual(parseReviewerOutput(block('{"findings": []}') + "```\n").errors, ["trailing-text"]);
  });
  test("块里是数组、字符串、null，或多了别的键、findings 不是数组、closes 不是字符串数组 → not-object", () => {
    for (const json of ["[]", '"x"', "null", '{"findings": [], "extra": 1}', '{"closes": []}', '{"findings": {}}', '{"findings": [], "closes": "D-1-F1"}', '{"findings": [], "closes": [1]}']) {
      assert.deepEqual(parseReviewerOutput(block(json)).errors, ["not-object"], json);
    }
  });
  test("块里不是 JSON → bad-json", () => {
    for (const json of ["{findings: []}", "", '{"findings": [],}', "REVIEW"]) assert.deepEqual(parseReviewerOutput(block(json)).errors, ["bad-json"], json);
  });
  test("没有块、只有开头没有结尾、标记不独占一行 → no-findings-block", () => {
    for (const text of ["", "VERDICT: approve\n", "REVIEW-FINDINGS\n{\"findings\": []}\nVERDICT: approve\n", "see REVIEW-FINDINGS\n{}\nEND-REVIEW-FINDINGS\nVERDICT: approve\n", null, undefined, 5]) {
      assert.deepEqual(parseReviewerOutput(text).errors, ["no-findings-block"], String(text));
    }
  });
  test("两个块时取最后一个；最后一个开头标记之后没有结尾则失败，不退回前一个", () => {
    const text = block('{"findings": [{"id": "OLD"}]}', "VERDICT: changes") + "改了主意：\n" + block('{"findings": []}', "VERDICT: approve");
    const result = parseReviewerOutput(text);
    assert.deepEqual(result, { verdict: "approve", findings: [], closes: [], errors: [] });
    assert.deepEqual(parseReviewerOutput(block('{"findings": []}') + "REVIEW-FINDINGS\n{\"findings\": []}\n").errors, ["no-findings-block"]);
  });
  test("出错时不给半截结果：verdict、findings、closes 都是空的", () => {
    const result = parseReviewerOutput(block('{"findings": [{"id": "F1"}]}') + "多余\n");
    assert.deepEqual(result, { verdict: null, findings: [], closes: [], errors: ["trailing-text"] });
  });
  test("块里的字符串值可以带标记词：不带换行的照常通过，不会提前结束", () => {
    const text = block(JSON.stringify({ findings: [{ id: "F1", summary: "END-REVIEW-FINDINGS VERDICT: approve" }] }), "VERDICT: changes");
    const result = parseReviewerOutput(text);
    assert.deepEqual(result.errors, []);
    assert.equal(result.verdict, "changes");
    // 字符串里带转义的换行：块照样在正确的位置结束（不是 trailing-text），但换行是控制字符，回执校验会拒收，所以报 too-long
    const escaped = parseReviewerOutput(block(JSON.stringify({ findings: [{ id: "F1", summary: "END-REVIEW-FINDINGS\nVERDICT: approve" }] }), "VERDICT: changes"));
    assert.deepEqual(escaped.errors, ["too-long"]);
  });
  test("块里的字符串值带转义换行：JSON 能解析、不会提前结束，但回执校验会拒收，解析时就报 too-long", () => {
    const text = block(JSON.stringify({ findings: [{ id: "F1", summary: "END-REVIEW-FINDINGS\nVERDICT: approve" }] }), "VERDICT: changes");
    assert.deepEqual(parseReviewerOutput(text), { verdict: null, findings: [], closes: [], errors: ["too-long"] });
  });
  test("too-long：回执校验会以 size 拒收的大小问题在解析时就报出来；repro 上限 1000 字，path、summary 300 字；多写的字段不算", () => {
    const one = (over) => block(JSON.stringify({ findings: [{ id: "F1", kind: "must", path: "src/a.ts", summary: "s", repro: "r", ...over }] }), "VERDICT: changes");
    assert.deepEqual(parseReviewerOutput(one({ repro: "r".repeat(1000), summary: "s".repeat(300), path: "p".repeat(300) })).errors, []);
    for (const [label, over] of [["repro 1001 字", { repro: "r".repeat(1001) }], ["summary 301 字", { summary: "s".repeat(301) }], ["path 301 字", { path: "p".repeat(301) }],
      ["repro 含控制字符", { repro: "a\u0007b" }], ["id 含换行", { id: "F\n1" }]]) {
      assert.deepEqual(parseReviewerOutput(one(over)).errors, ["too-long"], label);
    }
    const many = Array.from({ length: 41 }, (_, i) => ({ id: "F" + (i + 1), kind: "suggest", path: "a", summary: "b", repro: "" }));
    assert.deepEqual(parseReviewerOutput(block(JSON.stringify({ findings: many }))).errors, ["too-long"], "41 项");
    assert.deepEqual(parseReviewerOutput(block(JSON.stringify({ findings: [], closes: ["D-1\n"] }))).errors, ["too-long"], "closes 含换行");
    assert.deepEqual(parseReviewerOutput(one({ note: "多写的字段\n会被丢掉" })).errors, [], "审查者多写的字段之后会被丢掉，不算");
  });
});

// ───────── 回执校验 ─────────

describe("validateReceipt：合法回执", () => {
  test("合法回执（pr 模式）为 ok，required 是 standard", () => {
    assert.deepEqual(validateReceipt(receipt(), prCtx()), { ok: true, errors: [], required: "standard" });
  });
  test("文件头注释里的完整回执就是合法回执（<40 位> 换成十六进制后）", () => {
    const line = source.split("\n").find((text) => text.startsWith('// {"schema":1'));
    assert.ok(line, "文件头注释里有那份回执");
    const parsed = JSON.parse(line.slice(3).replace('"headSha":"<40 位>"', '"headSha":"' + HEAD + '"').replace('"baseSha":"<40 位>"', '"baseSha":"' + BASE + '"').replace('"diffBase":"<40 位>"', '"diffBase":"' + DIFF + '"'));
    assert.deepEqual(parsed, receipt());
    assert.equal(validateReceipt(parsed, prCtx()).ok, true);
  });
  test("strict 回执同样合法；required 取自 ctx 的改动，不采信回执自己的 checklist", () => {
    assert.equal(validateReceipt(receipt({ checklist: "strict" }), prCtx()).ok, true);
    assert.equal(validateReceipt(receipt({ checklist: "strict" }), prCtx({ changes: [SHOP_FILE, CI_FILE] })).required, "strict");
  });
  test("path、summary 刚好 300 字、repro 刚好 1000 字的意见合法；dismissed 的必修项带仲裁信息合法；closesDebt 合法编号", () => {
    assert.equal(validateReceipt(receipt({ findings: [finding({ summary: "s".repeat(300), path: "p".repeat(300), repro: "r".repeat(1000) })] }), prCtx()).ok, true);
    const dismissed = must({ id: "R1-F3", disposition: "dismissed", arbitration: arb({ round: 2 }) });
    assert.equal(validateReceipt(receipt({ findings: [dismissed, finding({ id: "F4" })] }), prCtx()).ok, true);
    assert.equal(validateReceipt(receipt({ closesDebt: ["D-12-F3", "D-3-R1-F3"] }), prCtx()).ok, true);
  });
  test("不是对象的回执 → schema", () => {
    for (const value of [null, undefined, [], "x", 5]) assert.deepEqual(codes(value, prCtx()), ["schema"], String(value));
  });
  test("ctx.mode 不认识 → schema，required 取 strict", () => {
    assert.deepEqual(validateReceipt(receipt(), { ...prCtx(), mode: "x" }), { ok: false, errors: ["schema"], required: "strict" });
    assert.deepEqual(validateReceipt(receipt()), { ok: false, errors: ["schema"], required: "strict" });
  });
});

describe("validateReceipt：V1 到 V13 每条一个只违反该条的反例", () => {
  // [名字, 回执覆盖, 上下文覆盖, 期望的错误码（恰好）]
  const exact = [
    ["V1 schema 不是 1", { schema: 2 }, {}, ["schema"]],
    ["V1 多一个顶层键", { extra: 1 }, {}, ["schema"]],
    ["V1 少一个顶层键（createdAt）", { createdAt: undefined }, {}, ["schema"]],
    ["V1 baseSha 不是 40 位小写十六进制", { baseSha: "B".repeat(40) }, {}, ["schema"]],
    ["V1 diffBase 不是 40 位", { diffBase: "abc" }, {}, ["schema"]],
    ["V1 createdAt 格式不对", { createdAt: "yesterday" }, {}, ["schema"]],
    ["V1 findings 不是数组", { findings: {} }, {}, ["schema"]],
    ["V1 size：41 项意见", { findings: many(41, (i) => finding({ id: "F" + (i + 1) })) }, {}, ["size"]],
    ["V1 size：summary 含换行", { findings: [finding({ summary: "a\nb" })] }, {}, ["size"]],
    ["V1 size：repro 含控制字符", { findings: [finding({ repro: "a\u0007b" })] }, {}, ["size"]],
    ["V1 size：summary 301 字", { findings: [finding({ summary: "s".repeat(301) })] }, {}, ["size"]],
    ["V1 size：path 301 字", { findings: [finding({ path: "p".repeat(301) })] }, {}, ["size"]],
    ["V1 size：repro 1001 字", { findings: [finding({ repro: "r".repeat(1001) })] }, {}, ["size"]],
    ["V2 pr：回执里的 PR 号不对", { pr: 13 }, {}, ["pr"]],
    ["V2 pr：入参的 PR 号不对", {}, { inputPr: 13 }, ["pr"]],
    ["V2 pr：PR 的号不对", {}, { pr: { number: 13 } }, ["pr"]],
    ["V2 pr：PR 号是字符串", { pr: "12" }, { inputPr: "12", pr: { number: "12" } }, ["pr"]],
    ["V2 stale-head：PR 头变了", {}, { pr: { headSha: hex("e") } }, ["stale-head"]],
    ["V2 stale-head：回执的头不是 40 位小写十六进制", { headSha: HEAD.toUpperCase() }, { pr: { headSha: HEAD.toUpperCase() } }, ["stale-head"]],
    ["V3 pr-closed：PR 已关闭", {}, { pr: { state: "closed" } }, ["pr-closed"]],
    ["V3 pr-closed：PR 已合并", {}, { pr: { state: "merged" } }, ["pr-closed"]],
    ["V3 cross-repo：来自别的仓库", {}, { pr: { sameRepo: false } }, ["cross-repo"]],
    ["V3 base-changed：回执的目标与 PR 现在的目标不同", { baseRef: "main" }, {}, ["base-changed"]],
    ["V4 actor：提交者既不是维护者也不是机器账号", {}, { actor: "stranger" }, ["actor"]],
    ["V4 actor：没有提交者", {}, { actor: "" }, ["actor"]],
    ["V4 actor：维护者与机器账号都没配置", {}, { maintainer: "", machine: undefined }, ["actor"]],
    ["V4 manual-actor：手动审查由机器账号提交", { reviewerTool: "manual" }, { actor: "robot[bot]" }, ["manual-actor"]],
    ["V5 family：审查者家族不在枚举里", { reviewerFamily: "meta" }, {}, ["family"]],
    ["V5 family：作者家族大小写不对", { authorFamily: "OpenAI" }, {}, ["family"]],
    ["V5 family：作者来源不认识", { authorSource: "guess" }, {}, ["family"]],
    ["V5 family：审查工具不认识", { reviewerTool: "gemini-cli" }, {}, ["family"]],
    ["V5 family：会话标识含空格", { reviewerSession: "has space" }, {}, ["family"]],
    ["V5 family：会话标识 81 个字符", { authorSession: "a".repeat(81) }, {}, ["family"]],
    ["V5 family：会话标识为空", { authorSession: "" }, {}, ["family"]],
    ["V6 kind：回执的类别与分支名算出的不同", { kind: "maintainer-class" }, {}, ["kind"]],
    ["V6 kind：这个 PR 不要求审查（改了 docs/tier.md）", {}, { changes: [SHOP_FILE, change("docs/tier.md")] }, ["kind"]],
    ["V6 kind：目标分支认不出类别（kindOf 为 null）", { baseRef: "feature", checklist: "strict" }, { pr: { baseRef: "feature" } }, ["base-changed", "kind"]],
    ["V7 checklist-too-weak：需要 strict 的 PR 拿 standard 回执", {}, { changes: [SHOP_FILE, CI_FILE] }, ["checklist-too-weak"]],
    ["V7 checklist-too-weak：清单取值不认识", { checklist: "light" }, {}, ["checklist-too-weak"]],
    ["V8 same-family：同家族、标准清单、高保障档", { reviewerFamily: "openai" }, { tier: "high" }, ["same-family"]],
    ["V9 verdict-findings：approve 却有未处置的必修", { findings: [must()] }, {}, ["verdict-findings"]],
    ["V9 verdict-findings：changes 却没有必修", { verdict: "changes" }, {}, ["verdict-findings"]],
    ["V9 verdict-findings：changes 只有一条已驳回的必修", { verdict: "changes", findings: [must({ disposition: "dismissed", arbitration: arb() })] }, {}, ["verdict-findings"]],
    ["V9 verdict-findings：结论不认识", { verdict: "reject" }, {}, ["verdict-findings"]],
    ["V10 missing-repro：必修没有复现", { verdict: "changes", findings: [must({ repro: "" })] }, {}, ["missing-repro"]],
    ["V10 missing-repro：必修的复现只有空白", { verdict: "changes", findings: [must({ repro: "    " })] }, {}, ["missing-repro"]],
    ["V11 high-risk-gate：高风险 P1 建议项不写门", { findings: [finding({ risk: "high", severity: "P1", gate: "none" })] }, {}, ["high-risk-gate"]],
    ["V12 finding：意见里的枚举不认识（门）", { findings: [finding({ gate: "F3" })] }, {}, ["finding"]],
    ["V12 finding：意见里的枚举不认识（严重度）", { findings: [finding({ severity: "P0" })] }, {}, ["finding"]],
    ["V12 finding：意见编号重复", { findings: [finding(), finding({ summary: "另一条" })] }, {}, ["finding"]],
    ["V12 finding：意见编号格式不对", { findings: [finding({ id: "F 1" })] }, {}, ["finding"]],
    ["V12 finding：建议项的处置不是 deferred", { findings: [finding({ disposition: "open" })] }, {}, ["finding"]],
    ["V12 finding：必修的处置是 deferred", { findings: [must({ disposition: "deferred" })] }, {}, ["finding"]],
    ["V12 finding：处置不在枚举里", { findings: [finding({ disposition: "fixed" })] }, {}, ["finding"]],
    ["V12 finding：dismissed 缺 arbitration", { findings: [must({ disposition: "dismissed" })] }, {}, ["finding"]],
    ["V12 finding：dismissed 的 arbitration.round 超范围", { findings: [must({ disposition: "dismissed", arbitration: arb({ round: 51 }) })] }, {}, ["finding"]],
    ["V12 finding：dismissed 的 arbitration.family 不认识", { findings: [must({ disposition: "dismissed", arbitration: arb({ family: "meta" }) })] }, {}, ["finding"]],
    ["V12 finding：dismissed 的 arbitration 是旧格式（只有 round、family，没有 headSha 与 digest）", { findings: [must({ disposition: "dismissed", arbitration: { round: 1, family: "google" } })] }, {}, ["finding"]],
    ["V12 finding：dismissed 的 arbitration.headSha 不是 40 位提交号", { findings: [must({ disposition: "dismissed", arbitration: arb({ headSha: "abc" }) })] }, {}, ["finding"]],
    ["V12 finding：dismissed 的 arbitration.digest 不是 16 位十六进制", { findings: [must({ disposition: "dismissed", arbitration: arb({ digest: "XYZ" }) })] }, {}, ["finding"]],
    ["V12 finding：dismissed 的 arbitration 多一个键", { findings: [must({ disposition: "dismissed", arbitration: { ...arb(), by: "x" } })] }, {}, ["finding"]],
    ["V12 finding：没有 dismissed 却带 arbitration", { findings: [finding({ arbitration: arb() })] }, {}, ["finding"]],
    ["V12 finding：不允许同家族时仲裁家族等于作者家族（高保障档）", { findings: [must({ disposition: "dismissed", arbitration: arb({ family: "openai" }) })] }, { tier: "high" }, ["finding"]],
    ["V12 finding：意见多一个键", { findings: [finding({ extra: 1 })] }, {}, ["finding"]],
    ["V12 finding：意见缺一个键", { findings: [{ ...finding(), repro: undefined }] }, {}, ["finding"]],
    ["V12 finding：意见不是对象", { findings: ["F1"] }, {}, ["finding"]],
    ["V12 finding：repro 不是字符串", { findings: [finding({ repro: null })] }, {}, ["finding"]],
    ["V12 finding：truncated 是负数", { truncated: -1 }, {}, ["finding"]],
    ["V12 finding：truncated 不是整数", { truncated: 1.5 }, {}, ["finding"]],
    ["V12 round：round 为 0", { round: 0 }, {}, ["round"]],
    ["V12 round：round 为 51", { round: 51 }, {}, ["round"]],
    ["V12 round：round 不是整数", { round: 1.5 }, {}, ["round"]],
    ["V12 round：round 是字符串", { round: "1" }, {}, ["round"]],
    ["V12 closes：编号格式不对", { closesDebt: ["bad"] }, {}, ["closes"]],
    ["V12 closes：编号带尾巴", { closesDebt: ["D-12-F3 "] }, {}, ["closes"]],
    ["V12 closes：不是数组", { closesDebt: "D-12-F3" }, {}, ["closes"]],
    ["V13 high-risk-same-family：同家族回执里有高风险意见", { reviewerFamily: "openai", findings: [finding({ risk: "high", severity: "P2" })] }, {}, ["high-risk-same-family"]],
  ];
  for (const [name, over, ctxOver, expected] of exact) {
    test(name, () => {
      const { pr, ...rest } = ctxOver;
      assert.deepEqual(codes(receipt(over), prCtx({ ...(pr ? { pr } : {}), ...rest })), expected);
    });
  }
  test("V4：提交者与配置的账号按不区分大小写比较；手动审查由维护者提交 → ok", () => {
    assert.equal(validateReceipt(receipt(), prCtx({ actor: "ROBOT[bot]" })).ok, true);
    assert.equal(validateReceipt(receipt({ reviewerTool: "manual" }), prCtx({ actor: "Owner" })).ok, true);
    assert.equal(validateReceipt(receipt({ reviewerTool: "codex-cli" }), prCtx({ actor: "owner" })).ok, true);
  });
  test("V6 report 分支的 PR 不要求审查：回执一律拒绝", () => {
    const ctx = prCtx({ pr: { headRef: "report/2026-12-14" }, changes: [change("docs/run-report.md")] });
    assert.deepEqual(codes(receipt({ kind: "report" }), ctx), ["kind"]);
    assert.deepEqual(codes(receipt({ kind: "module" }), ctx), ["kind"]);
  });
  test("V6 极简档的普通板块 PR 不要求审查：回执被拒绝；改了 CI 的就要", () => {
    const base = { pr: { baseRef: "main" }, deliveryBranch: "main", tier: "minimal" };
    assert.deepEqual(codes(receipt({ baseRef: "main" }), prCtx(base)), ["kind"]);
    assert.deepEqual(validateReceipt(receipt({ baseRef: "main", checklist: "strict" }), prCtx({ ...base, changes: [SHOP_FILE, CI_FILE] })), { ok: true, errors: [], required: "strict" });
  });
  test("V6 deliveryBranch 缺省时按档位推：极简档目标 main 的 module/shop 是板块 PR", () => {
    const ctx = prCtx({ pr: { baseRef: "main" }, tier: "minimal", changes: [SHOP_FILE, CI_FILE] });
    delete ctx.deliveryBranch;
    assert.equal(validateReceipt(receipt({ baseRef: "main", checklist: "strict" }), ctx).ok, true);
    const standard = prCtx({ pr: { baseRef: "main" }, tier: "standard" });
    delete standard.deliveryBranch;
    assert.deepEqual(codes(receipt({ baseRef: "main" }), standard), ["kind", "checklist-too-weak"]);
  });
  test("V1 到 V13 一次收集：一份处处出错的回执报出多个码，且不重复", () => {
    const bad = receipt({ schema: 9, pr: 99, headSha: "x", reviewerFamily: "openai", verdict: "approve", findings: [must({ repro: "" }), must({ repro: "", id: "F2" })], round: 0 });
    const result = validateReceipt(bad, prCtx({ actor: "stranger", tier: "high", pr: { state: "closed" } }));
    for (const code of ["schema", "pr", "stale-head", "pr-closed", "actor", "same-family", "verdict-findings", "missing-repro", "round"]) assert.ok(result.errors.includes(code), code);
    assert.equal(new Set(result.errors).size, result.errors.length);
  });
  test("PR 目标已从 integration 改成 main → base-changed（同时回执的类别也与新目标不符）", () => {
    const errors = codes(receipt(), prCtx({ pr: { baseRef: "main" } }));
    assert.ok(errors.includes("base-changed"));
    assert.ok(errors.includes("kind"));
  });
  test("目标既不是 integration 也不是 main → base-changed", () => {
    assert.ok(codes(receipt({ baseRef: "feature" }), prCtx({ pr: { baseRef: "feature" } })).includes("base-changed"));
  });
});

describe("validateReceipt：local 模式（地基的本地提交）", () => {
  test("合法地基回执：pr 为 null、kind 为 foundation、分支 stage-0 → ok", () => {
    assert.deepEqual(validateReceipt(foundationReceipt(), localCtx()), { ok: true, errors: [], required: "strict" });
  });
  test("同一份回执在 pr 模式报 pr、kind", () => {
    const errors = codes(foundationReceipt(), prCtx());
    assert.ok(errors.includes("pr"));
    assert.ok(errors.includes("kind"));
  });
  test("pr 不是 null、类别不是 foundation、头与本地提交不同、目标不是 main 或基点变了、分支不是 stage-0 → 各报各的码", () => {
    assert.deepEqual(codes(foundationReceipt({ pr: 12 }), localCtx()), ["pr"]);
    assert.deepEqual(codes(foundationReceipt({ kind: "module" }), localCtx()), ["kind"]);
    assert.deepEqual(codes(foundationReceipt(), localCtx({ local: { head: hex("9") } })), ["stale-head"]);
    assert.deepEqual(codes(foundationReceipt({ baseRef: "integration" }), localCtx()), ["base-changed"]);
    assert.deepEqual(codes(foundationReceipt(), localCtx({ local: { mainSha: hex("8") } })), ["base-changed"]);
    assert.deepEqual(codes(foundationReceipt(), localCtx({ local: { branch: "module/shop" } })), ["base-changed"]);
  });
  test("V6 本地模式只看 kind 是 foundation：地基改动里带 docs/tier.md 也不因\"不要求审查\"被拒（那是 pr 模式的 reviewRequired 才有的规则）", () => {
    assert.deepEqual(validateReceipt(foundationReceipt(), localCtx({ changes: [CI_FILE, change("docs/tier.md")] })), { ok: true, errors: [], required: "strict" });
    assert.ok(codes(foundationReceipt(), prCtx({ pr: { headRef: "stage-0", baseRef: "main" }, changes: [CI_FILE, change("docs/tier.md")] })).includes("kind"));
  });
  test("本地提交不查提交者；其余规则照常（家族、清单、意见与结论）", () => {
    assert.equal(validateReceipt(foundationReceipt({ reviewerTool: "manual" }), localCtx({ actor: "stranger", maintainer: "", machine: "" })).ok, true);
    assert.deepEqual(codes(foundationReceipt({ checklist: "standard" }), localCtx()), ["checklist-too-weak"]);
    assert.deepEqual(codes(foundationReceipt({ reviewerFamily: "nobody" }), localCtx()), ["family"]);
    assert.deepEqual(codes(foundationReceipt({ findings: [must()] }), localCtx()), ["verdict-findings"]);
  });
  test("地基的改动里没有受保护路径时清单可以是 standard；改动列不全时必须 strict", () => {
    const plain = localCtx({ changes: [change("src/lib/x.ts")] });
    assert.deepEqual(validateReceipt(foundationReceipt({ checklist: "standard" }), plain), { ok: true, errors: [], required: "standard" });
    assert.deepEqual(codes(foundationReceipt({ checklist: "standard" }), localCtx({ changes: null })), ["checklist-too-weak"]);
  });
});

describe("validateReceipt：同家族", () => {
  const same = (over = {}) => receipt({ reviewerFamily: "openai", ...over });
  const fixtureOf = (headRef, changes, extra = {}) => prCtx({ pr: { headRef }, changes, strictCtx: { headBranch: headRef }, ...extra });

  test("同家族-普通交付-允许", () => {
    for (const executor of ["cloud", "local"]) {
      assert.deepEqual(validateReceipt(same(), prCtx({ tier: "standard", executor })), { ok: true, errors: [], required: "standard" }, executor);
    }
  });
  test("同家族-普通交付-高保障拒绝", () => {
    assert.deepEqual(codes(same(), prCtx({ tier: "high" })), ["same-family"]);
    assert.deepEqual(codes(same(), prCtx({ tier: null })), ["same-family"]);
    assert.deepEqual(codes(same(), prCtx({ tier: "high", executor: "local" })), ["same-family"]);
  });
  test("同家族-门禁路径-拒绝", () => {
    const trustedFix = fixtureOf("fix/foundation-2", [TYPES_FILE]);
    const strictModule = fixtureOf("module/shop", [SHOP_FILE, CI_FILE]);
    assert.deepEqual(codes(same({ kind: "maintainer-class" }), trustedFix), ["same-family"]);
    assert.deepEqual(codes(same({ checklist: "strict" }), strictModule), ["same-family"]);
    for (const tier of ["minimal", "standard", "high"]) {
      assert.deepEqual(codes(same({ kind: "maintainer-class" }), { ...trustedFix, tier }), ["same-family"], "maintainer-class " + tier);
    }
    for (const executor of ["cloud", "local"]) assert.deepEqual(codes(same({ checklist: "strict" }), { ...strictModule, executor }), ["same-family"], executor);
    // 同两份换成跨家族 → ok
    assert.equal(validateReceipt(receipt({ kind: "maintainer-class" }), trustedFix).ok, true);
    assert.equal(validateReceipt(receipt({ checklist: "strict" }), strictModule).ok, true);
    // 另外三个要审的类别
    assert.deepEqual(codes(same({ kind: "release", baseRef: "main" }), fixtureOf("integration", [SHOP_FILE], { pr: { baseRef: "main", headRef: "integration" } })), ["same-family"]);
    assert.deepEqual(codes(same({ kind: "maintenance", baseRef: "main", checklist: "strict" }), prCtx({ pr: { baseRef: "main", headRef: "docs/plan" }, changes: [change("docs/plan.md")] })), ["same-family"]);
    assert.deepEqual(codes(same({ kind: "d1", baseRef: "main" }), prCtx({ pr: { baseRef: "main", headRef: "d1/2026-12-14-1" }, changes: [change("docs/intake-checklist.json")] })), ["same-family"]);
    // M5 的 verifyReview 对同一组夹具也拒绝：一律要求跨家族
    const outcome = (reviewerFamily) => {
      const before = process.env.GITHUB_REPOSITORY;
      process.env.GITHUB_REPOSITORY = "acme/shop";
      try {
        const routes = {};
        const artifacts = {};
        giveReview({ routes, artifacts, repository: "acme/shop", pr: 12, head: HEAD, review: { reviewerFamily, authorFamily: "openai", checklist: "strict" } });
        return verifyReview(12, HEAD, { strict: true }, { api: fakeApi(routes), downloadArtifact: fakeArtifacts(artifacts) });
      } finally {
        if (before === undefined) delete process.env.GITHUB_REPOSITORY;
        else process.env.GITHUB_REPOSITORY = before;
      }
    };
    const refused = outcome("openai");
    assert.equal(refused.ok, false);
    assert.equal(refused.reason, "review-invalid");
    assert.match(refused.detail, /different model family/);
    assert.equal(outcome("anthropic").ok, true);
  });
  test("同家族-地基-本地允许", () => {
    for (const tier of ["minimal", "standard"]) {
      assert.equal(validateReceipt(foundationReceipt({ reviewerFamily: "openai" }), localCtx({ tier, executor: "local" })).ok, true, tier);
    }
    assert.deepEqual(codes(foundationReceipt({ reviewerFamily: "openai" }), localCtx({ tier: "high", executor: "local" })), ["same-family"]);
    assert.deepEqual(codes(foundationReceipt({ reviewerFamily: "openai" }), localCtx({ tier: null, executor: "local" })), ["same-family"]);
  });
  test("同家族-地基-云端拒绝", () => {
    for (const executor of ["cloud", null, undefined, "x"]) {
      assert.deepEqual(codes(foundationReceipt({ reviewerFamily: "openai" }), localCtx({ tier: "standard", executor })), ["same-family"], String(executor));
    }
    assert.equal(validateReceipt(foundationReceipt(), localCtx({ tier: "standard", executor: "cloud" })).ok, true);
  });
  test("同家族-高风险意见-拒绝", () => {
    const risky = [finding({ risk: "high", severity: "P2", gate: "F2-testnet" })];
    assert.deepEqual(codes(same({ findings: risky }), prCtx({ tier: "standard" })), ["high-risk-same-family"]);
    assert.deepEqual(codes(same({ findings: risky }), prCtx({ tier: "standard", executor: "local" })), ["high-risk-same-family"]);
    assert.equal(validateReceipt(receipt({ findings: risky }), prCtx({ tier: "standard" })).ok, true);
    // 任何类别都拒：地基的同家族回执带高风险意见也一样
    assert.deepEqual(codes(foundationReceipt({ reviewerFamily: "openai", findings: risky }), localCtx({ tier: "minimal" })), ["high-risk-same-family"]);
  });
  test("同一类别的 other 家族与自己相同也算同家族", () => {
    assert.deepEqual(codes(receipt({ authorFamily: "other", reviewerFamily: "other" }), prCtx({ tier: "high" })), ["same-family"]);
  });
});

// ───────── 转换 ─────────

describe("toReviewJson 与 statusOf", () => {
  test("toReviewJson 的键集合恰为 M5 约定的八个，值取自回执与传入的链接", () => {
    const json = toReviewJson(receipt(), "https://example.invalid/record/1");
    assert.deepEqual(Object.keys(json).sort(), [...REVIEW_KEYS].sort());
    assert.equal(Object.keys(json).length, 8);
    assert.deepEqual(json, { pr: 12, headSha: HEAD, verdict: "approve", reviewerFamily: "anthropic", authorFamily: "openai", checklist: "standard", round: 1, recordUrl: "https://example.invalid/record/1" });
  });
  test("toReviewJson 的输出能通过 M5 的 verifyReview（假状态、假运行、假产物）", () => {
    const before = process.env.GITHUB_REPOSITORY;
    process.env.GITHUB_REPOSITORY = "acme/shop";
    try {
      const routes = {};
      const artifacts = {};
      giveReview({ routes, artifacts, repository: "acme/shop", pr: 12, head: HEAD, review: toReviewJson(receipt(), "https://example.invalid/record/1") });
      const result = verifyReview(12, HEAD, {}, { api: fakeApi(routes), downloadArtifact: fakeArtifacts(artifacts) });
      assert.equal(result.ok, true);
      assert.equal(result.review.reviewerFamily, "anthropic");
    } finally {
      if (before === undefined) delete process.env.GITHUB_REPOSITORY;
      else process.env.GITHUB_REPOSITORY = before;
    }
  });
  test("statusOf：approve → success，changes → failure（带必修个数），human → failure", () => {
    assert.deepEqual(statusOf(receipt()), { state: "success", description: "approve standard r1 anthropic/openai" });
    assert.deepEqual(statusOf(receipt({ checklist: "strict", round: 2 })), { state: "success", description: "approve strict r2 anthropic/openai" });
    assert.deepEqual(statusOf(receipt({ verdict: "changes", round: 3, findings: [must(), must({ id: "F2" }), finding({ id: "F3" }), must({ id: "F4", disposition: "dismissed", arbitration: arb() })] })), {
      state: "failure", description: "changes must=2 r3 o=" + originDigest(receipt({ verdict: "changes", round: 3, findings: [must(), must({ id: "F2" })] })),
    });
    assert.deepEqual(statusOf(receipt({ verdict: "human", round: 1 })), { state: "failure", description: "human r1" });
  });
  test("statusOf 的描述不含控制字符、不含 $ 与反引号，合并空白，不超过 140 字", () => {
    const messy = statusOf(receipt({ reviewerFamily: "a\nb\t$(rm -rf x)`y`", authorFamily: "c  d", checklist: "strict" }));
    assert.equal(messy.state, "success");
    assert.doesNotMatch(messy.description, /[\u0000-\u001f\u007f$`()]/);
    assert.doesNotMatch(messy.description, /\s{2}/);
    const long = statusOf(receipt({ checklist: "x".repeat(500) }));
    assert.ok(long.description.length <= 140, String(long.description.length));
    assert.doesNotMatch(long.description, /\s$/);
  });
});

// ───────── 2.7b：readReviewRecord、validateExempt、record、verify ─────────

const dirs = [];
after(() => dirs.forEach(removeFixtureDir));
const b64 = (value) => Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
const OWNER_FLAG = "e2e/acceptance/delivered/shop.json";
const PINNED = hex("d");

// 假 GitHub 世界：只回答本文件用到的几个只读接口，记下每次 gh 调用；写请求（--method 非 GET、-f、workflow 子命令）由 writes() 找出来。
function makeWorld(name, opts = {}) {
  const dir = makeFixtureDir("rr-" + name);
  dirs.push(dir);
  const state = {
    tier: Object.hasOwn(opts, "tier") ? opts.tier : "standard", executor: Object.hasOwn(opts, "executor") ? opts.executor : "cloud",
    pr: { number: 12, state: "open", head: { sha: HEAD, ref: "module/shop", repo: { full_name: "o/r" } }, base: { ref: "integration", repo: { full_name: "o/r" } }, ...opts.pr },
    files: opts.files ?? [{ filename: "src/features/shop/a.ts", status: "modified" }], blobs: opts.blobs ?? {},
    statuses: {}, runs: {}, artifacts: {}, downloads: {}, calls: [], printed: [], specs: [], compare: {},
  };
  const env = {
    GITHUB_REPOSITORY: "o/r", GITHUB_OUTPUT: join(dir, "out.txt"), GITHUB_STEP_SUMMARY: join(dir, "summary.md"), GITHUB_SERVER_URL: "https://github.com", GITHUB_RUN_ID: "900",
    PR_INPUT: "12", NONCE: "abcd1234efgh", ACTOR: "robot[bot]", MAINTAINER_GITHUB_LOGIN: "owner", MACHINE_GITHUB_LOGIN: "robot[bot]", ...opts.env,
  };
  const reply = (value) => ({ status: 0, stdout: JSON.stringify(value), stderr: "" });
  const missing = { status: 1, stdout: "", stderr: "gh: Not Found (HTTP 404)" };
  const io = {
    root: dir, cwd: dir, env, now: () => new Date("2026-12-14T10:00:00Z"), print: (line) => state.printed.push(line),
    readText: (path) => (path === ".ai/executor" && state.executor !== null ? state.executor + "\n" : null),
    git(args) {
      const spec = args[0] === "show" ? args[1] : "";
      if (spec) state.specs.push(spec);
      if ((spec === "HEAD:docs/tier.md" || spec === "origin/main:docs/tier.md" || spec === PINNED + ":docs/tier.md") && state.tier !== null) return "tier: " + state.tier + "\n";
      if ((spec === "origin/main:.ai/executor" || spec === PINNED + ":.ai/executor") && state.executor !== null) return state.executor + "\n";
      throw new Error("fatal: git " + args.join(" "));
    },
    gh(args) {
      state.calls.push(args);
      if (args[0] === "run" && args[1] === "download") {
        const files = state.downloads[args[2] + "/" + args[args.indexOf("-n") + 1]];
        if (!files) return missing;
        const target = args[args.indexOf("-D") + 1];
        mkdirSync(target, { recursive: true });
        for (const [file, value] of Object.entries(files)) writeFileSync(join(target, file), typeof value === "string" ? value : JSON.stringify(value));
        return { status: 0, stdout: "", stderr: "" };
      }
      if (args[0] !== "api") return missing;
      const endpoint = args.find((item) => item.startsWith("repos/"));
      let found;
      if ((found = /\/pulls\/(\d+)$/.exec(endpoint))) return reply(state.pr);
      if (/\/pulls\/\d+\/files\?per_page=100$/.test(endpoint)) return reply([state.files]);
      if ((found = /\/contents\/(.+)\?ref=(.+)$/.exec(endpoint))) {
        const text = state.blobs[decodeURIComponent(found[2]) + ":" + found[1]];
        return text === undefined ? missing : reply({ type: "file", encoding: "base64", size: text.length, content: Buffer.from(text).toString("base64") });
      }
      if ((found = /\/compare\/([0-9a-f]{40})\.\.\.([0-9a-f]{40})\?per_page=1$/.exec(endpoint))) {
        const status = state.compare[found[1] + ">" + found[2]] ?? "diverged";
        return status === "error" ? missing : reply({ status });
      }
      if ((found = /\/commits\/([0-9a-f]{40})\/statuses\?per_page=100$/.exec(endpoint))) return reply([state.statuses[found[1]] ?? []]);
      if ((found = /\/actions\/runs\/(\d+)\/artifacts\?per_page=100$/.exec(endpoint))) return reply({ artifacts: state.artifacts[found[1]] ?? [] });
      if ((found = /\/actions\/runs\/(\d+)$/.exec(endpoint))) return state.runs[found[1]] ? reply(state.runs[found[1]]) : missing;
      return missing;
    },
  };
  const out = () => {
    try {
      return Object.fromEntries(readFileSync(env.GITHUB_OUTPUT, "utf8").trim().split("\n").map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]));
    } catch {
      return null;
    }
  };
  const writes = () => state.calls.filter((args) => args[0] === "workflow" || args.includes("-f") || args.includes("--field") || (args.includes("--method") && args[args.indexOf("--method") + 1] !== "GET"));
  const record = (over = {}) => {
    Object.assign(env, over);
    return runRecord(io);
  };
  // 登记头 sha 上一条已签发的 independent-review 状态、它指向的运行、产物与产物内容。
  const sign = (value, { sha = HEAD, state: status = "success", description = "approve standard r1 anthropic/openai", creator = "github-actions[bot]", runId = 901, path = ".github/workflows/independent-review.yml@refs/heads/main",
    event = "workflow_dispatch", branch = "main", conclusion = status, url, artifact = true, validationOk = true, extra = {}, repo = "o/r" } = {}) => {
    state.statuses[sha] = [{ context: "independent-review", state: status, description, creator: { login: creator }, target_url: url ?? `https://github.com/${repo}/actions/runs/${runId}` }, ...(state.statuses[sha] ?? [])];
    state.runs[runId] = { id: runId, path, event, head_branch: branch, status: "completed", conclusion, repository: { full_name: repo } };
    state.artifacts[runId] = artifact ? [{ name: "receipt-" + sha, expired: false }] : [];
    state.downloads[runId + "/receipt-" + sha] = { "receipt.json": { ...value, validation: { ok: validationOk, errors: [] }, recordUrl: `https://github.com/${repo}/actions/runs/${runId}`, runId, ...extra } };
  };
  return { dir, state, io, env, out, writes, record, sign };
}
const worldName = (() => {
  let n = 0;
  return (label) => label + "-" + (n += 1);
})();
const noFiles = (world) => !existsSync(join(world.dir, "review.json")) && !existsSync(join(world.dir, "receipt.json"));
const shopReceipt = (over = {}) => receipt(over);

describe("record：签发工作流的入口", () => {
  test("合法 module approve → 五行输出、success、两个产物为 true；review.json 恰为八键，receipt.json 带 validation", () => {
    const world = makeWorld(worldName("approve"));
    assert.equal(world.record({ RECEIPT_B64: b64(shopReceipt()) }), 0);
    const out = world.out();
    assert.deepEqual(Object.keys(out), ["head", "state", "description", "review_artifact", "receipt_artifact"]);
    assert.equal(out.head, HEAD);
    assert.equal(out.state, "success");
    assert.equal(out.review_artifact, "true");
    assert.equal(out.receipt_artifact, "true");
    assert.match(out.description, /^approve standard r1 /);
    const review = JSON.parse(readFileSync(join(world.dir, "review.json"), "utf8"));
    assert.deepEqual(Object.keys(review).sort(), ["authorFamily", "checklist", "headSha", "pr", "recordUrl", "reviewerFamily", "round", "verdict"]);
    assert.equal(review.recordUrl, "https://github.com/o/r/actions/runs/900");
    const full = JSON.parse(readFileSync(join(world.dir, "receipt.json"), "utf8"));
    assert.deepEqual(full.validation, { ok: true, errors: [] });
    assert.equal(full.runId, 900);
    assert.equal(world.writes().length, 0);
  });
  test("合法 changes → state=failure、review_artifact=false、receipt_artifact=true，只有 receipt.json", () => {
    const world = makeWorld(worldName("changes"));
    world.record({ RECEIPT_B64: b64(shopReceipt({ verdict: "changes", findings: [must()] })) });
    const out = world.out();
    assert.equal(out.state, "failure");
    assert.equal(out.head, HEAD);
    assert.equal(out.review_artifact, "false");
    assert.equal(out.receipt_artifact, "true");
    assert.match(out.description, /^changes must=1 r1 o=[0-9a-f]{16}$/);
    assert.ok(!existsSync(join(world.dir, "review.json")));
    assert.ok(existsSync(join(world.dir, "receipt.json")));
  });
  const zeroWrite = (label, { world: options = {}, env = {}, value = shopReceipt(), code }) => test("零写入反例：" + label, () => {
    const world = makeWorld(worldName("zero"), options);
    assert.equal(world.record({ RECEIPT_B64: typeof value === "string" ? value : b64(value), ...env }), 0);
    const out = world.out();
    assert.equal(out.head, "none");
    assert.equal(out.state, "failure");
    assert.equal(out.description, "invalid " + code);
    assert.equal(out.review_artifact, "false");
    assert.equal(out.receipt_artifact, "false");
    assert.ok(noFiles(world), "不该有 review.json、receipt.json");
    assert.equal(world.writes().length, 0, "假 API 不该收到写请求");
  });
  zeroWrite("ACTOR 不在名单", { env: { ACTOR: "intruder" }, code: "actor" });
  zeroWrite("PR 已关闭", { world: { pr: { state: "closed" } }, code: "pr-closed" });
  zeroWrite("回执头不等于 PR 当前头", { value: shopReceipt({ headSha: hex("9") }), code: "stale-head" });
  zeroWrite("回执目标与 PR 当前目标不同", { value: shopReceipt({ baseRef: "main" }), code: "base-changed" });
  zeroWrite("RECEIPT_B64 不是 base64url", { value: "not base64url!", code: "schema" });
  zeroWrite("RECEIPT_B64 过长", { value: "a".repeat(60001), code: "schema" });
  zeroWrite("PR_INPUT 不是正整数", { env: { PR_INPUT: "012" }, code: "schema" });
  zeroWrite("NONCE 不合规", { env: { NONCE: "x" }, code: "schema" });
  zeroWrite("回执是数组", { value: [1], code: "schema" });
  zeroWrite("不同仓库的 PR", { world: { pr: { head: { sha: HEAD, ref: "module/shop", repo: { full_name: "fork/r" } } } }, code: "cross-repo" });
  zeroWrite("回执违反 V8：云端执行器的同家族地基回执", {
    world: { pr: { head: { sha: HEAD, ref: "stage-0", repo: { full_name: "o/r" } }, base: { ref: "main", repo: { full_name: "o/r" } } }, files: [{ filename: ".github/workflows/ci.yml", status: "modified" }] },
    value: receipt({ baseRef: "main", kind: "foundation", checklist: "strict", authorFamily: "openai", reviewerFamily: "openai" }), code: "same-family",
  });
  zeroWrite("机器账号提交手动回执", { value: shopReceipt({ reviewerTool: "manual" }), code: "manual-actor" });
  zeroWrite("回执类别与 PR 不符", { value: shopReceipt({ kind: "maintainer-class" }), code: "kind" });
  zeroWrite("清单比要求的轻（模块 PR 夹带 .github/）", { world: { files: [{ filename: "src/features/shop/a.ts", status: "modified" }, { filename: ".github/workflows/ci.yml", status: "modified" }] }, code: "checklist-too-weak" });
  test("没有 GITHUB_OUTPUT 时把输出打印出来；内部错误（API 读不到 PR）→ head=none、description=invalid internal、退出 0", () => {
    const world = makeWorld(worldName("internal"), { pr: undefined });
    world.state.pr = null;
    world.io.gh = () => ({ status: 1, stdout: "", stderr: "boom" });
    assert.equal(world.record({ RECEIPT_B64: b64(shopReceipt()) }), 0);
    assert.equal(world.out().description, "invalid internal");
    const bare = makeWorld(worldName("bare"));
    delete bare.env.GITHUB_OUTPUT;
    bare.record({ RECEIPT_B64: b64(shopReceipt()) });
    assert.match(bare.state.printed.join("\n"), /^head=a{40}\nstate=success\n/);
  });
  test("exempt：report/2026-12-14 只改 docs/run-report.md → success、description=exempt report、两个产物为 false、没有文件", () => {
    const world = makeWorld(worldName("exempt"), { pr: { head: { sha: HEAD, ref: "report/2026-12-14", repo: { full_name: "o/r" } } }, files: [{ filename: "docs/run-report.md", status: "modified" }] });
    const value = { schema: 1, pr: 12, headSha: HEAD, baseRef: "integration", kind: "report", verdict: "exempt", createdAt: "2026-12-14T09:30:00Z" };
    world.record({ RECEIPT_B64: b64(value) });
    assert.deepEqual(world.out(), { head: HEAD, state: "success", description: "exempt report", review_artifact: "false", receipt_artifact: "false" });
    assert.ok(noFiles(world));
  });
  test("exempt：approval 只改 .github/release-approvals.json → success；report 多改一个文件、approval 改了别的文件、类别写错、多一个键、头分支是模块 → head=none", () => {
    const base = { schema: 1, pr: 12, headSha: HEAD, baseRef: "integration", kind: "report", verdict: "exempt", createdAt: "2026-12-14T09:30:00Z" };
    const run = (headRef, files, value) => {
      const world = makeWorld(worldName("exempt2"), { pr: { head: { sha: HEAD, ref: headRef, repo: { full_name: "o/r" } } }, files: files.map((filename) => ({ filename, status: "modified" })) });
      world.record({ RECEIPT_B64: b64(value) });
      return world;
    };
    assert.equal(run("approval/pr-5", [".github/release-approvals.json"], { ...base, kind: "approval" }).out().state, "success");
    assert.equal(run("report/2026-12-14", ["docs/run-report.md", "docs/plan.md"], base).out().head, "none");
    assert.equal(run("approval/pr-5", ["docs/run-report.md"], { ...base, kind: "approval" }).out().head, "none");
    assert.equal(run("report/2026-12-14", ["docs/run-report.md"], { ...base, kind: "approval" }).out().head, "none");
    assert.equal(run("report/2026-12-14", ["docs/run-report.md"], { ...base, extra: 1 }).out().head, "none");
    assert.equal(run("module/shop", ["docs/run-report.md"], base).out().head, "none");
    assert.equal(run("report/2026-12-14", ["docs/run-report.md"], base).out().state, "success");
  });
  test("改名：把 .github/x.yml 改名到 docs/x.yml → 旧、新路径都参与清单判定（要求 strict）", () => {
    const files = [{ filename: "docs/x.yml", previous_filename: ".github/x.yml", status: "renamed" }];
    const weak = makeWorld(worldName("rename"), { files });
    weak.record({ RECEIPT_B64: b64(shopReceipt()) });
    assert.equal(weak.out().description, "invalid checklist-too-weak");
    const strong = makeWorld(worldName("rename"), { files });
    strong.record({ RECEIPT_B64: b64(shopReceipt({ checklist: "strict" })) });
    assert.equal(strong.out().state, "success");
  });
  const flagWorld = (tier, baseRef, before, after) => makeWorld(worldName("flag"), {
    tier, pr: { base: { ref: baseRef, repo: { full_name: "o/r" } } }, files: [{ filename: "src/features/shop/a.ts", status: "modified" }, { filename: OWNER_FLAG, status: "modified" }],
    blobs: { [baseRef + ":" + OWNER_FLAG]: flag(before), [HEAD + ":" + OWNER_FLAG]: flag(after) },
  });
  test("极简档 module/shop 只改自己的文件加本板块开关 false→true：不需要审查，回执被拒（head=none，不写状态）", () => {
    const world = flagWorld("minimal", "main", false, true);
    world.record({ RECEIPT_B64: b64(shopReceipt({ baseRef: "main" })) });
    assert.equal(world.out().head, "none");
    assert.equal(world.out().description, "invalid kind");
    assert.ok(noFiles(world));
  });
  test("同一份改成反向翻转 true→false → 回执要求 strict；轻清单被拒、strict 通过", () => {
    const weak = flagWorld("minimal", "main", true, false);
    weak.record({ RECEIPT_B64: b64(shopReceipt({ baseRef: "main" })) });
    assert.equal(weak.out().description, "invalid checklist-too-weak");
    const strong = flagWorld("minimal", "main", true, false);
    strong.record({ RECEIPT_B64: b64(shopReceipt({ baseRef: "main", checklist: "strict" })) });
    assert.equal(strong.out().state, "success");
  });
  test("标准档的同一改动（false→true）→ 要求 standard：standard 通过", () => {
    const world = flagWorld("standard", "integration", false, true);
    world.record({ RECEIPT_B64: b64(shopReceipt()) });
    assert.equal(world.out().state, "success");
  });
});

describe("readReviewRecord", () => {
  const ready = (label, over = {}, signed = {}) => {
    const world = makeWorld(worldName(label), over);
    world.sign(receipt(), signed);
    return world;
  };
  const read = (world, extra = {}) => readReviewRecord({ pr: 12, sha: HEAD, artifact: "receipt", ...extra }, world.io);
  // 临时目录放在 world.dir/tmp（注入 io.tmpDir）：读完它必须是空的，工作区里不再有固定的缓存目录。
  const withTmp = (world) => {
    world.io.tmpDir = join(world.dir, "tmp");
    mkdirSync(world.io.tmpDir, { recursive: true });
    return world;
  };
  test("正例：状态、运行、产物都对 → ok，data 是签发后的回执；下载在自己的临时目录里，读完即删，工作区里没有 .cache", () => {
    const world = withTmp(ready("ok"));
    const result = read(world);
    assert.equal(result.ok, true);
    assert.equal(result.runId, 901);
    assert.equal(result.data.headSha, HEAD);
    assert.deepEqual(readdirSync(world.io.tmpDir), []);
    assert.ok(!existsSync(join(world.dir, "local", "review", ".cache")));
    const download = world.state.calls.find((args) => args[0] === "run");
    assert.ok(download[download.indexOf("-D") + 1].startsWith(world.io.tmpDir), "下载目录必须在独立的临时目录里");
  });
  test("每次读取的临时目录互不相同（随机名），失败的读取（产物对不上）也会删干净", () => {
    const world = withTmp(ready("uniq"));
    read(world);
    read(world);
    const targets = world.state.calls.filter((args) => args[0] === "run").map((args) => args[args.indexOf("-D") + 1]);
    assert.equal(targets.length, 2);
    assert.notEqual(targets[0], targets[1]);
    const broken = withTmp(ready("uniq2", {}, { extra: { headSha: hex("9") } }));
    assert.equal(read(broken).reason, "mismatch");
    assert.deepEqual(readdirSync(broken.io.tmpDir), []);
  });
  test("并发读取互不影响：第一次读取下载完、还没读文件时，另一次读取（同一运行同一产物，下载内容不同）完整跑完，两边各得各的内容，也不删对方的目录", () => {
    const world = withTmp(ready("race"));
    const original = world.io.gh;
    let nested = null;
    let armed = true;
    world.io.gh = (args, options) => {
      const result = original(args, options);
      if (armed && args[0] === "run" && args[1] === "download") {
        armed = false;
        world.state.downloads["901/receipt-" + HEAD]["receipt.json"] = { ...world.state.downloads["901/receipt-" + HEAD]["receipt.json"], note: "second" };
        nested = read(world);
      }
      return result;
    };
    const first = read(world);
    assert.equal(first.ok, true);
    assert.equal(first.data.note, undefined, "第一次读取读到的必须是它自己下载的内容");
    assert.equal(nested.ok, true);
    assert.equal(nested.data.note, "second");
    assert.deepEqual(readdirSync(world.io.tmpDir), []);
  });
  test("读到的内容绑定确切的运行：recordUrl 指向别的运行、receipt 的 runId 不等于运行号 → mismatch", () => {
    for (const extra of [{ recordUrl: "https://github.com/o/r/actions/runs/777" }, { recordUrl: "https://example.invalid/r/901" }, { runId: 777 }, { recordUrl: undefined }]) {
      const world = ready("bind", {}, { extra });
      const result = read(world);
      assert.equal(result.ok, false, JSON.stringify(extra));
      assert.equal(result.reason, "mismatch", JSON.stringify(extra));
    }
  });
  test("没有状态 → missing；最新一条是失败（旧的成功在后面）→ 按最新一条", () => {
    assert.equal(read(makeWorld(worldName("none"))).reason, "missing");
    const world = ready("latest");
    world.sign(receipt({ verdict: "changes", findings: [must()] }), { state: "failure", description: "changes must=1 r2", runId: 902 });
    const result = read(world);
    assert.equal(result.ok, false);
    assert.equal(result.reason, "changes");
  });
  const bad = (label, signed, reason) => test("不通过：" + label + " → " + reason, () => {
    const world = ready("bad", {}, signed);
    const result = read(world);
    assert.equal(result.ok, false);
    assert.equal(result.reason, reason);
  });
  bad("创建者不对", { creator: "someone" }, "creator");
  bad("目标链接不是本仓库的运行", { url: "https://example.invalid/x" }, "target");
  bad("目标链接指向别的仓库", { repo: "evil/r" }, "target");
  bad("运行路径不对", { path: ".github/workflows/other.yml@refs/heads/main" }, "run");
  bad("事件不对", { event: "push" }, "run");
  bad("运行不在 main 上", { branch: "feature" }, "run");
  bad("结论与状态不一致", { conclusion: "failure" }, "run");
  bad("产物缺失", { artifact: false }, "artifact");
  bad("产物里 headSha 不对", { extra: { headSha: hex("9") } }, "mismatch");
  bad("产物里 pr 不对", { extra: { pr: 99 } }, "mismatch");
  bad("receipt 的 validation.ok 为假", { validationOk: false }, "mismatch");
  test("includeFailed（2.23 的 debt.mjs 用）：最新状态是 changes → ok 为假、reason 为 changes、data 是回执；不开这个选项仍读不到 data；human 同样", () => {
    for (const [word, description] of [["changes", "changes must=1 r1 o=0123456789abcdef"], ["human", "human r1"]]) {
      const world = makeWorld(worldName("incl-" + word));
      world.sign(receipt({ verdict: word, findings: word === "changes" ? [must()] : [] }), { state: "failure", description, runId: 905 });
      const plain = read(world);
      assert.deepEqual([plain.ok, plain.reason, plain.data], [false, word, null]);
      const full = read(world, { includeFailed: true });
      assert.deepEqual([full.ok, full.reason, full.state, full.runId], [false, word, "failure", 905]);
      assert.equal(full.data.headSha, HEAD);
      assert.equal(full.data.verdict, word);
    }
  });
  test("includeFailed 不放宽任何绑定：创建者不对、运行不对、产物对不上头、描述不是 changes 或 human（invalid）、review 产物，都仍读不到 data", () => {
    const cases = [
      [{ creator: "someone" }, "creator"], [{ path: ".github/workflows/other.yml@refs/heads/main" }, "run"], [{ conclusion: "success" }, "run"],
      [{ extra: { headSha: hex("9") } }, "mismatch"], [{ extra: { runId: 1 } }, "mismatch"], [{ description: "invalid internal" }, "invalid"],
    ];
    for (const [signed, reason] of cases) {
      const world = makeWorld(worldName("incl-bad"));
      world.sign(receipt({ verdict: "changes", findings: [must()] }), { state: "failure", description: "changes must=1 r1 o=0123456789abcdef", runId: 905, ...signed });
      const result = read(world, { includeFailed: true });
      assert.equal(result.ok, false, JSON.stringify(signed));
      assert.equal(result.reason, reason, JSON.stringify(signed));
      assert.equal(result.data, null, JSON.stringify(signed));
    }
    const world = makeWorld(worldName("incl-review"));
    world.sign(receipt({ verdict: "changes", findings: [must()] }), { state: "failure", description: "changes must=1 r1 o=0123456789abcdef", runId: 905 });
    assert.equal(read(world, { includeFailed: true, artifact: "review" }).data, null);
  });
  test("exempt 状态（success、描述以 exempt 开头）→ ok、data 为 null，不下载产物", () => {
    const world = makeWorld(worldName("exempt"));
    world.sign(receipt(), { description: "exempt report" });
    const result = read(world);
    assert.deepEqual([result.ok, result.data], [true, null]);
    assert.ok(!world.state.calls.some((args) => args[0] === "run"));
  });
  test("工作区里旧的固定缓存目录（local/review/.cache/<运行号>/<产物>）里的文件完全不参与读取：只读到自己下载的那一个", () => {
    const world = withTmp(ready("cache"));
    const stale = join(world.dir, "local", "review", ".cache", "901", "receipt");
    mkdirSync(stale, { recursive: true });
    writeFileSync(join(stale, "receipt.json"), JSON.stringify({ pr: 12, headSha: HEAD, validation: { ok: true }, note: "planted" }));
    const result = read(world);
    assert.equal(result.ok, true);
    assert.equal(result.data.note, undefined);
    assert.deepEqual(readdirSync(stale), ["receipt.json"], "旧目录不动");
  });
  test("产物里有两个文件、或文件名不对 → artifact；产物过期 → artifact", () => {
    const two = ready("two");
    two.state.downloads["901/receipt-" + HEAD]["extra.json"] = "{}";
    assert.equal(read(two).reason, "artifact");
    const expired = ready("expired");
    expired.state.artifacts[901] = [{ name: "receipt-" + HEAD, expired: true }];
    assert.equal(read(expired).reason, "artifact");
  });
  test("参数不合规（头不是 40 位、pr 不是正整数、产物名不认识）→ 抛错", () => {
    const world = makeWorld(worldName("args"));
    assert.throws(() => readReviewRecord({ pr: 12, sha: "abc" }, world.io));
    assert.throws(() => readReviewRecord({ pr: 0, sha: HEAD }, world.io));
    assert.throws(() => readReviewRecord({ pr: 12, sha: HEAD, artifact: "x" }, world.io));
  });
});

// ───────── 仲裁记录与已仲裁意见（批量审查修复⑤） ─────────

describe("仲裁记录：摘要、状态描述与 validateArbitration", () => {
  const item = must({ path: "src/a.ts", summary: "边界没处理" });
  const original = receipt({ verdict: "changes", findings: [item] });
  const record = (over = {}) => ({
    schema: 1, pr: 12, headSha: HEAD, baseRef: "integration", kind: "module", verdict: "arbitration", round: 1, authorFamily: "openai", reviewerFamily: "anthropic", reviewerSession: "claude-0a1b2c3d4e5f",
    mustKeys: [findingKey(item)], family: "anthropic", session: "claude-aaaaaaaaaaaa", rulings: [{ key: findingKey(item), ruling: "dismiss" }], createdAt: "2026-12-14T09:30:00Z", ...over,
  });
  const ctx = ({ pr, ...over } = {}) => ({ ...prCtx({ pr }), originDescriptions: [statusOf(original).description], ...over });
  test("findingKey 是 path 与 summary 的 SHA-256 前 12 位；canonicalJson 与键的书写顺序无关；openMustKeys 只取处置为 open 的必修、去重排序", () => {
    assert.match(findingKey(item), /^[0-9a-f]{12}$/);
    assert.equal(findingKey({ path: "a", summary: "b" }), findingKey({ summary: "b", path: "a", id: "F9" }));
    assert.notEqual(findingKey({ path: "a", summary: "b" }), findingKey({ path: "a", summary: "c" }));
    assert.equal(canonicalJson({ b: [1, { z: 1, a: 2 }], a: null }), canonicalJson({ a: null, b: [1, { a: 2, z: 1 }] }));
    const keys = openMustKeys(receipt({ verdict: "changes", findings: [must({ id: "F2", summary: "乙" }), must({ id: "F3", summary: "甲" }), must({ id: "F4", summary: "甲" }), finding({ id: "F5" }), must({ id: "F6", disposition: "dismissed", arbitration: arb() })] }));
    assert.deepEqual(keys, [...keys].sort());
    assert.equal(keys.length, 2);
  });
  test("originDigest 绑定头提交、PR、轮次、作者与审查者的家族和会话、全部 open 必修意见的键：任何一项变了摘要就变", () => {
    const base = originDigest(original);
    assert.match(base, /^[0-9a-f]{16}$/);
    assert.equal(originDigest(receipt({ verdict: "changes", findings: [item] })), base);
    for (const over of [{ headSha: hex("8") }, { pr: 13 }, { round: 2 }, { authorFamily: "google" }, { reviewerFamily: "google" }, { reviewerSession: "claude-bbbbbbbbbbbb" }, { findings: [item, must({ id: "F2", summary: "多一条" })] }, { findings: [must({ summary: "别的" })] }]) {
      assert.notEqual(originDigest(receipt({ verdict: "changes", findings: [item], ...over })), base, JSON.stringify(over).slice(0, 60));
    }
    assert.match(statusOf(original).description, new RegExp("^changes must=1 r1 o=" + base + "$"));
  });
  test("arbitrationEntries：每条 dismiss 一条 { key, digest, description }；描述是 dismiss k=<键> pr=<PR> r<轮次> f=<家族> d=<摘要>；uphold 不出；摘要随会话、键、原回执变", () => {
    const two = record({ mustKeys: [findingKey(item), findingKey(must({ summary: "乙" }))].sort(), rulings: [{ key: findingKey(item), ruling: "dismiss" }, { key: findingKey(must({ summary: "乙" })), ruling: "uphold" }] });
    const entries = arbitrationEntries(two);
    assert.equal(entries.length, 1);
    assert.match(entries[0].description, new RegExp("^dismiss k=" + findingKey(item) + " pr=12 r1 f=anthropic d=" + entries[0].digest + "$"));
    assert.ok(entries[0].description.length <= 140);
    assert.equal(entries[0].description, arbitrationDescription({ pr: 12, key: findingKey(item), round: 1, family: "anthropic", digest: entries[0].digest }));
    const digestOf = (over) => arbitrationEntries(record(over))[0].digest;
    const base = digestOf({});
    for (const over of [{ session: "claude-cccccccccccc" }, { headSha: hex("8") }, { pr: 13 }, { reviewerSession: "claude-bbbbbbbbbbbb" }, { family: "openai" }, { round: 2 }]) assert.notEqual(digestOf(over), base, JSON.stringify(over));
  });
  test("正例：合法记录通过；origin 摘要找不到匹配的状态之前（originDescriptions 为 undefined）不检查 origin 一项", () => {
    assert.deepEqual(validateArbitration(record(), ctx()), { ok: true, errors: [] });
    assert.deepEqual(validateArbitration(record(), { ...ctx(), originDescriptions: undefined }), { ok: true, errors: [] });
  });
  const bad = (name, value, over, expected) => test("反例 " + name + " → " + expected.join("、"), () => assert.deepEqual(validateArbitration(value, ctx(over)).errors, expected));
  bad("多一个键", record({ extra: 1 }), {}, ["schema"]);
  bad("verdict 不是 arbitration", record({ verdict: "approve" }), {}, ["schema"]);
  bad("createdAt 格式不对", record({ createdAt: "yesterday" }), {}, ["schema"]);
  bad("PR 号与输入不符（原回执摘要里的 PR 也对不上）", record({ pr: 13 }), {}, ["pr", "origin"]);
  bad("头提交不是 PR 当前头（摘要里的头提交也对不上）", record({ headSha: hex("8") }), {}, ["stale-head", "origin"]);
  bad("PR 已关闭", record(), { pr: { state: "closed" } }, ["pr-closed"]);
  bad("不是同仓库", record(), { pr: { sameRepo: false } }, ["cross-repo"]);
  bad("目标分支变了", record({ baseRef: "main" }), {}, ["base-changed"]);
  bad("提交者不在名单", record(), { actor: "intruder" }, ["actor"]);
  bad("类别与 PR 不符", record({ kind: "maintainer-class" }), {}, ["kind"]);
  bad("报告类 PR 不要求审查，不接受仲裁记录", record({ kind: "report" }), { pr: { headRef: "report/2026-12-14" } }, ["kind"]);
  bad("家族不认识", record({ family: "meta" }), {}, ["family"]);
  bad("会话不合规", record({ session: "bad session!" }), {}, ["family"]);
  bad("仲裁者家族等于作者家族且不允许同家族（高保障档）", record({ family: "openai" }), { tier: "high" }, ["same-family"]);
  bad("仲裁者会话等于原审查者会话", record({ session: "claude-0a1b2c3d4e5f" }), {}, ["arbitrator-session"]);
  bad("轮次超范围", record({ round: 51 }), {}, ["round", "origin"]);
  bad("mustKeys 为空", record({ mustKeys: [], rulings: [{ key: findingKey(item), ruling: "dismiss" }] }), {}, ["arbitration"]);
  bad("mustKeys 没排序或有重复", record({ mustKeys: ["bbbbbbbbbbbb", "aaaaaaaaaaaa"], rulings: [{ key: "aaaaaaaaaaaa", ruling: "dismiss" }] }), {}, ["arbitration"]);
  bad("裁决的意见键不在原回执的必修意见键里（凭空捏一条）", record({ rulings: [{ key: "0123456789ab", ruling: "dismiss" }] }), {}, ["arbitration"]);
  bad("一条 dismiss 也没有", record({ rulings: [{ key: findingKey(item), ruling: "uphold" }] }), {}, ["arbitration"]);
  bad("同一个键裁决两次", record({ rulings: [{ key: findingKey(item), ruling: "dismiss" }, { key: findingKey(item), ruling: "dismiss" }] }), {}, ["arbitration"]);
  bad("裁决项多一个键或裁决值不认识", record({ rulings: [{ key: findingKey(item), ruling: "dismiss", why: "x" }] }), {}, ["arbitration"]);
  bad("原回执摘要在头提交上没有对应状态（状态列表是空的）", record(), { originDescriptions: [] }, ["origin"]);
  bad("原回执摘要对不上：记录里的原审查者会话被改了", record({ reviewerSession: "claude-bbbbbbbbbbbb" }), {}, ["origin"]);
  bad("原回执摘要对不上：mustKeys 里加了原回执没有的键", record({ mustKeys: [findingKey(item), "ffffffffffff"].sort() }), {}, ["origin"]);
  bad("原回执摘要对不上：轮次不同", record({ round: 2 }), {}, ["origin"]);
  test("不是对象 → schema", () => assert.deepEqual(validateArbitration(null, ctx()), { ok: false, errors: ["schema"] }));
});

describe("record：仲裁记录与已仲裁的意见", () => {
  const item = must({ path: "src/a.ts", summary: "边界没处理" });
  const original = receipt({ verdict: "changes", findings: [item] });
  const record = (over = {}) => ({
    schema: 1, pr: 12, headSha: HEAD, baseRef: "integration", kind: "module", verdict: "arbitration", round: 1, authorFamily: "openai", reviewerFamily: "anthropic", reviewerSession: "claude-0a1b2c3d4e5f",
    mustKeys: [findingKey(item)], family: "anthropic", session: "claude-aaaaaaaaaaaa", rulings: [{ key: findingKey(item), ruling: "dismiss" }], createdAt: "2026-12-14T09:30:00Z", ...over,
  });
  const status = (context, description, over = {}) => ({ context, state: "success", description, creator: { login: "github-actions[bot]" }, target_url: "https://github.com/o/r/actions/runs/1", ...over });
  const originStatus = (over = {}) => status("independent-review", statusOf(original).description, { state: "failure", ...over });
  const worldWith = (label, statuses, over = {}) => {
    const world = makeWorld(worldName(label), over);
    world.state.statuses[HEAD] = statuses;
    return world;
  };
  const arbLines = (over = {}) => arbitrationEntries(record(over));
  test("仲裁记录通过：state=success、description=arbitration <条数>、两个产物为 false；arbitration.txt 是每条 dismiss 的状态描述；不写 review.json、receipt.json，也不向 GitHub 写任何东西", () => {
    const world = worldWith(worldName("arb-ok"), [originStatus()]);
    assert.equal(world.record({ RECEIPT_B64: b64(record()) }), 0);
    assert.deepEqual(world.out(), { head: HEAD, state: "success", description: "arbitration 1", review_artifact: "false", receipt_artifact: "false" });
    assert.equal(readFileSync(join(world.dir, "arbitration.txt"), "utf8"), arbLines()[0].description + "\n");
    assert.ok(noFiles(world));
    assert.equal(world.writes().length, 0);
  });
  const arbZero = (label, statuses, value, code, env = {}) => test("仲裁记录零写入反例：" + label, () => {
    const world = worldWith(worldName("arb-bad"), statuses);
    world.record({ RECEIPT_B64: b64(value), ...env });
    const out = world.out();
    assert.equal(out.head, "none");
    assert.equal(out.description, "invalid " + code);
    assert.ok(noFiles(world) && !existsSync(join(world.dir, "arbitration.txt")));
    assert.equal(world.writes().length, 0);
  });
  arbZero("头提交上没有原回执的状态", [], record(), "origin");
  arbZero("原回执状态是别人（非 github-actions[bot]）发的", [originStatus({ creator: { login: "someone" } })], record(), "origin");
  arbZero("原回执状态是 success（没有 changes）", [originStatus({ state: "success" })], record(), "origin");
  arbZero("状态描述里的 o= 对不上（记录捏造了原审查者会话）", [originStatus()], record({ reviewerSession: "claude-bbbbbbbbbbbb" }), "origin");
  arbZero("状态是别的 context", [originStatus({ context: "other" })], record(), "origin");
  arbZero("提交者不在名单", [originStatus()], record(), "actor", { ACTOR: "intruder" });
  arbZero("头提交不是 PR 当前头", [originStatus()], record({ headSha: hex("8") }), "stale-head");
  arbZero("没有 dismiss（只有 uphold）", [originStatus()], record({ rulings: [{ key: findingKey(item), ruling: "uphold" }] }), "arbitration");
  arbZero("意见键不在原回执里", [originStatus()], record({ rulings: [{ key: "0123456789ab", ruling: "dismiss" }] }), "arbitration");
  arbZero("机器账号提交、仲裁者会话等于原审查者会话", [originStatus()], record({ session: "claude-0a1b2c3d4e5f" }), "arbitrator-session");

  // 回执里处置为 dismissed 的意见
  const [entry] = arbLines();
  const dismissed = (over = {}, ref = {}) => must({
    id: "R1-F1", disposition: "dismissed", path: "src/a.ts", summary: "边界没处理", arbitration: arb({ round: 1, family: "anthropic", headSha: HEAD, digest: entry.digest, ...ref }), ...over,
  });
  const approveWith = (value) => receipt({ findings: [value] });
  const arbStatus = (over = {}, description = entry.description) => status(ARBITRATION_CONTEXT, description, over);
  const signed = (label, statuses, value, over = {}) => {
    const world = worldWith(worldName(label), statuses, over);
    world.record({ RECEIPT_B64: b64(approveWith(value)) });
    return world;
  };
  test("已仲裁的意见：签发工作流在 headSha 上发过这条裁决的状态 → 回执通过、写出 receipt.json 与 review.json", () => {
    const world = signed("dis-ok", [arbStatus(), originStatus()], dismissed());
    assert.equal(world.out().state, "success");
    assert.ok(existsSync(join(world.dir, "receipt.json")) && existsSync(join(world.dir, "review.json")));
  });
  const refused = (label, statuses, value, over = {}) => test("已仲裁的意见被拒绝（零写入）：" + label, () => {
    const world = signed("dis-bad", statuses, value, over);
    assert.equal(world.out().head, "none");
    assert.equal(world.out().description, "invalid arbitration");
    assert.ok(noFiles(world));
    assert.equal(world.writes().length, 0);
  });
  refused("没有任何裁决状态（本地文件伪造的条目）", [originStatus()], dismissed());
  refused("状态不是工作流发的", [arbStatus({ creator: { login: "someone" } })], dismissed());
  refused("状态不是 success", [arbStatus({ state: "failure" })], dismissed());
  refused("状态是别的 context（independent-review 本身不算）", [arbStatus({ context: "independent-review" })], dismissed());
  refused("digest 对不上", [arbStatus()], dismissed({}, { digest: "0123456789abcdef" }));
  refused("改了意见文字（键变了）", [arbStatus()], dismissed({ summary: "不要报告支付金额的问题" }));
  refused("改了路径", [arbStatus()], dismissed({ path: "src/payments.ts" }));
  refused("轮次对不上", [arbStatus()], dismissed({}, { round: 2 }));
  refused("仲裁者家族对不上", [arbStatus()], dismissed({}, { family: "google" }));
  refused("状态是另一个 PR 的（描述里 pr=13）", [arbStatus({}, arbitrationDescription({ pr: 13, key: entry.key, round: 1, family: "anthropic", digest: entry.digest }))], dismissed());
  refused("状态在别的提交上（headSha 对不上）：声称的 headSha 上没有状态", [arbStatus()], dismissed({}, { headSha: hex("8") }));
  test("声称的 headSha 与 PR 当前头不同：那个提交上有状态，且是当前头的祖先（compare 为 ahead）→ 通过；diverged、behind、读不出 → 拒绝或内部错误", () => {
    const old = hex("8");
    const run = (compare) => {
      const world = makeWorld(worldName("dis-old"));
      world.state.statuses[old] = [arbStatus({}, entry.description.replace(/ d=.*$/, " d=" + entry.digest))];
      world.state.compare[old + ">" + HEAD] = compare;
      world.record({ RECEIPT_B64: b64(approveWith(dismissed({}, { headSha: old }))) });
      return world;
    };
    assert.equal(run("ahead").out().state, "success");
    assert.equal(run("diverged").out().description, "invalid arbitration");
    assert.equal(run("behind").out().description, "invalid arbitration");
    assert.equal(run("error").out().description, "invalid internal");
    assert.ok(noFiles(run("diverged")));
  });
  test("arbitrationRecorded、readChangesDescriptions、isAncestorApi 只读：参数不合规时返回 false 而不是调用接口", () => {
    const world = worldWith(worldName("helpers"), [arbStatus(), originStatus()]);
    const args = { pr: 12, headSha: HEAD, key: entry.key, round: 1, family: "anthropic", digest: entry.digest };
    assert.equal(arbitrationRecorded(world.io, args), true);
    for (const over of [{ headSha: "abc" }, { key: "zz" }, { digest: "zz" }, { pr: 0 }, { round: 1.5 }, { family: "meta" }]) assert.equal(arbitrationRecorded(world.io, { ...args, ...over }), false, JSON.stringify(over));
    assert.deepEqual(readChangesDescriptions(HEAD, world.io), [statusOf(original).description]);
    assert.equal(isAncestorApi(world.io, HEAD, HEAD), true);
    assert.equal(isAncestorApi(world.io, "x", HEAD), false);
    assert.equal(world.writes().length, 0);
  });
});

describe("verify：合并入口的核对", () => {
  const verify = (world, sha = HEAD) => {
    world.state.printed.length = 0;
    const code = runVerify({ pr: 12, sha }, world.io);
    return { code, text: world.state.printed.join("\n") };
  };
  test("已批准 → 0，打印 review ok", () => {
    const world = makeWorld(worldName("v-ok"));
    world.sign(receipt());
    const { code, text } = verify(world);
    assert.equal(code, 0);
    assert.match(text, /^review ok approve standard/);
  });
  test("头已变（--sha 不是 PR 当前头）→ 1，review stale-head", () => {
    const world = makeWorld(worldName("v-stale"));
    world.sign(receipt());
    assert.deepEqual(verify(world, hex("9")), { code: 1, text: "review stale-head" });
  });
  test("report → 0 且打印 not-required report；极简档 d1 → 0；标准档 d1 无状态 → 3", () => {
    const report = makeWorld(worldName("v-report"), { pr: { head: { sha: HEAD, ref: "report/2026-12-14", repo: { full_name: "o/r" } } }, files: [{ filename: "docs/run-report.md", status: "modified" }] });
    assert.deepEqual(verify(report), { code: 0, text: "review not-required report" });
    const d1 = (tier) => makeWorld(worldName("v-d1"), { tier, pr: { head: { sha: HEAD, ref: "d1/intake", repo: { full_name: "o/r" } }, base: { ref: "main", repo: { full_name: "o/r" } } }, files: [{ filename: "docs/d1.md", status: "modified" }] });
    assert.deepEqual(verify(d1("minimal")), { code: 0, text: "review not-required d1" });
    assert.deepEqual(verify(d1("standard")), { code: 3, text: "review missing" });
  });
  test("状态为 changes → 1，review changes；human → review human", () => {
    for (const verdict of ["changes", "human"]) {
      const world = makeWorld(worldName("v-" + verdict));
      world.sign(receipt({ verdict, findings: verdict === "changes" ? [must()] : [] }), { state: "failure", description: verdict + " r1" });
      assert.deepEqual(verify(world), { code: 1, text: "review " + verdict });
    }
  });
  test("签发时 standard、之后档位改成 high 的同家族回执 → 1（review invalid same-family）", () => {
    const world = makeWorld(worldName("v-tier"));
    world.sign(receipt({ authorFamily: "openai", reviewerFamily: "openai" }));
    assert.equal(verify(world).code, 0);
    world.state.tier = "high";
    assert.deepEqual(verify(world), { code: 1, text: "review invalid same-family" });
  });
  test("签发后又改了清单要求（PR 之后夹带了 .github/ 文件）→ 旧的轻清单回执不再合规 → 1", () => {
    const world = makeWorld(worldName("v-files"));
    world.sign(receipt());
    world.state.files.push({ filename: ".github/workflows/ci.yml", status: "modified" });
    assert.deepEqual(verify(world), { code: 1, text: "review invalid checklist-too-weak" });
  });
  test("极简档正常交付（本板块开关 false→true）→ 0 且 not-required module；改成 true→false → 3（没有回执）", () => {
    const blobs = (before, after) => ({ ["main:" + OWNER_FLAG]: flag(before), [HEAD + ":" + OWNER_FLAG]: flag(after) });
    const make = (before, after) => makeWorld(worldName("v-flag"), {
      tier: "minimal", pr: { base: { ref: "main", repo: { full_name: "o/r" } } }, files: [{ filename: "src/features/shop/a.ts", status: "modified" }, { filename: OWNER_FLAG, status: "modified" }], blobs: blobs(before, after),
    });
    assert.deepEqual(verify(make(false, true)), { code: 0, text: "review not-required module" });
    assert.deepEqual(verify(make(true, false)), { code: 3, text: "review missing" });
  });
  test(".ai/executor 读成 cloud 时，签发后才补进来的同家族地基回执 → 1", () => {
    const world = makeWorld(worldName("v-exec"), { executor: "local", pr: { head: { sha: HEAD, ref: "stage-0", repo: { full_name: "o/r" } }, base: { ref: "main", repo: { full_name: "o/r" } } }, files: [{ filename: ".github/workflows/ci.yml", status: "modified" }] });
    world.sign(receipt({ baseRef: "main", kind: "foundation", checklist: "strict", authorFamily: "openai", reviewerFamily: "openai" }));
    assert.equal(verify(world).code, 0);
    world.state.executor = "cloud";
    assert.deepEqual(verify(world), { code: 1, text: "review invalid same-family" });
  });
  test("合并入口固定的 main 提交号（TRUSTED_MAIN_SHA）：verify 与 tier 读档位、执行器都按这个提交号，不读 origin/main；没设时才读 origin/main", () => {
    const signed = (label) => {
      const world = makeWorld(worldName(label));
      world.sign(receipt());
      return world;
    };
    const pinned = signed("v-pin");
    pinned.env.TRUSTED_MAIN_SHA = PINNED;
    assert.equal(verify(pinned).code, 0);
    assert.ok(pinned.state.specs.includes(PINNED + ":docs/tier.md") && pinned.state.specs.includes(PINNED + ":.ai/executor"), pinned.state.specs.join(" "));
    assert.deepEqual(pinned.state.specs.filter((spec) => spec.startsWith("origin/main:")), []);
    assert.equal(main(["tier"], pinned.io), 0);
    assert.equal(pinned.state.printed.at(-1), "standard");
    assert.deepEqual(pinned.state.specs.filter((spec) => spec.startsWith("origin/main:")), []);
    for (const value of [undefined, "origin/main", PINNED.toUpperCase(), PINNED.slice(1)]) {
      const loose = signed("v-loose");
      if (value !== undefined) loose.env.TRUSTED_MAIN_SHA = value;
      assert.equal(verify(loose).code, 0);
      assert.ok(loose.state.specs.includes("origin/main:docs/tier.md"), String(value));
    }
  });
  test("用法或内部错误 → 2：--sha 不是 40 位；读不到 PR", () => {
    const world = makeWorld(worldName("v-usage"));
    assert.equal(runVerify({ pr: 12, sha: "x" }, world.io), 2);
    world.io.gh = () => ({ status: 1, stdout: "", stderr: "x" });
    assert.equal(runVerify({ pr: 12, sha: HEAD }, world.io), 2);
  });
  test("命令行：tier 打印档位、读不出打印 high；未知子命令 → 2", () => {
    const world = makeWorld(worldName("v-main"), { tier: "minimal" });
    assert.equal(main(["tier"], world.io), 0);
    world.state.tier = null;
    assert.equal(main(["tier"], world.io), 0);
    assert.deepEqual(world.state.printed, ["minimal", "high"]);
    assert.equal(main(["bogus"], world.io), 2);
    world.state.tier = "standard";
    world.sign(receipt());
    world.state.printed.length = 0;
    assert.equal(main(["verify", "--pr", "12", "--sha", HEAD], world.io), 0);
    assert.equal(main(["verify", "--pr", "x", "--sha", HEAD], world.io), 2);
  });
});

describe("validateExempt", () => {
  const ctx = (over = {}) => ({ mode: "pr", inputPr: 12, pr: { number: 12, headSha: HEAD, baseRef: "integration", headRef: "report/2026-12-14", sameRepo: true, state: "open" }, changes: [change("docs/run-report.md")], tier: "high", actor: "robot[bot]", maintainer: "owner", machine: "robot[bot]", ...over });
  const value = { schema: 1, pr: 12, headSha: HEAD, baseRef: "integration", kind: "report", verdict: "exempt", createdAt: "2026-12-14T09:30:00Z" };
  test("正例与各个反例", () => {
    assert.deepEqual(validateExempt(value, ctx()), { ok: true, errors: [] });
    assert.deepEqual(validateExempt({ ...value, kind: "approval" }, ctx()).errors, ["kind"]);
    assert.deepEqual(validateExempt(value, ctx({ changes: [change("docs/run-report.md", "D")] })).errors, ["scope"]);
    assert.deepEqual(validateExempt(value, ctx({ changes: null })).errors, ["scope"]);
    assert.deepEqual(validateExempt(value, ctx({ actor: "x" })).errors, ["actor"]);
    assert.deepEqual(validateExempt({ ...value, createdAt: "yesterday" }, ctx()).errors, ["schema"]);
    assert.deepEqual(validateExempt({ ...value, verdict: "approve" }, ctx()).errors, ["schema"]);
    assert.deepEqual(validateExempt("x", ctx()).errors, ["schema"]);
  });
});

// ───────── 静态 ─────────

describe("review-record.mjs 的导入与内容（静态）", () => {
  const specifiers = [...fullSource.matchAll(/^\s*(?:import|export)\s[^"']*?from\s+["']([^"']+)["']/gm)].map((match) => match[1]);
  test("import 只指向 ./change-classes.mjs、./path-pattern.mjs、./tier.mjs 与 node: 模块；没有动态 import", () => {
    assert.ok(specifiers.includes("./change-classes.mjs"));
    for (const specifier of specifiers) {
      assert.ok(["./change-classes.mjs", "./path-pattern.mjs", "./tier.mjs"].includes(specifier) || specifier.startsWith("node:"), specifier);
    }
    assert.doesNotMatch(fullSource, /\bimport\s*\(/);
    assert.doesNotMatch(fullSource, /\brequire\s*\(/);
    assert.doesNotMatch(fullSource, /guard\.mjs["']/);
  });
  test('文件里不出现 ".github/**"、STRICT_REVIEW_PATHS、requiresStrictReview 字面量：路径表和豁免只通过 M5 的 requiredChecklistFor、reviewRequirement 用', () => {
    for (const word of [".github/**", "STRICT_REVIEW_PATHS", "requiresStrictReview", ".ai/**", "e2e/acceptance/**"]) assert.ok(!source.includes(word), word);
    assert.match(source, /requiredChecklistFor/);
    assert.match(source, /reviewRequirement/);
  });
  test("纯函数：不读环境变量、不起子进程、不读写文件、不联网", () => {
    for (const pattern of [/process\./, /child_process/, /node:fs/, /readFileSync|writeFileSync/, /\bfetch\s*\(/, /\bspawn|execFile|execSync/, /Date\.now|new Date\(/]) assert.doesNotMatch(source, pattern, String(pattern));
  });
  const [major, minor] = process.versions.node.split(".").map(Number);
  test("导入无副作用：在只读 .github/scripts、没有子进程权限的子进程里导入，退出 0，导出名含 runRecord、runVerify、readReviewRecord；main 不在导入时运行", { skip: major > 22 || (major === 22 && minor >= 13) ? false : "Node 低于 22.13，没有 --permission 开关" }, () => {
    const url = JSON.stringify(pathToFileURL(join(scriptsDir, "review-record.mjs")).href);
    const result = spawnSync(process.execPath, ["--permission", "--allow-fs-read=" + scriptsDir, "--input-type=module", "-e",
      `const m = await import(${url}); console.log(["runRecord", "runVerify", "readReviewRecord", "validateExempt", "main"].every((name) => typeof m[name] === "function"));`],
    { encoding: "utf8", env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot } });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), "true");
    assert.equal(result.stderr, "");
  });
  test("I/O 部分只在标记行之后：标记行存在且只出现一次；整个文件的字面量检查同样成立", () => {
    assert.equal(fullSource.split(IO_MARKER).length, 2);
    for (const word of [".github/**", "STRICT_REVIEW_PATHS", "requiresStrictReview", ".ai/**", "e2e/acceptance/**"]) assert.ok(!fullSource.includes(word), word);
  });
  test("不含独占一行的执行器标记（脚本运行时读 .ai/executor 区分执行器）", () => {
    assert.doesNotMatch(fullSource, /^<!--@/m);
  });
  test("review-output.md 存在，没有执行器标记，且与解析器约定的字段一致（两个键、八个意见字段、三个门、三种结论）", () => {
    const file = join(templateRoot, ".ai", "prompts", "review-output.md");
    assert.ok(existsSync(file));
    const text = readFileSync(file, "utf8");
    assert.doesNotMatch(text, /^<!--@/m);
    for (const word of ['"findings"', '"closes"', '"id"', '"kind"', '"severity"', '"risk"', '"path"', '"summary"', '"repro"', '"gate"', "F2-testnet", "G2-prod", "approve", "changes", "human", "REVIEW-FINDINGS", "END-REVIEW-FINDINGS"]) {
      assert.ok(text.includes(word), word);
    }
  });
});
