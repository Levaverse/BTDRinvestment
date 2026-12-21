// 变更类别表与分类函数（2.3a 阶段 1）：表的结构、每个已开放类别的正反例、"类别未开放"与 disabledAt、
// 批准记录的解析与绑定、更严审查的共用判定。纯函数，不连库、不联网、不建夹具。
// 阶段 2 在本文件上接着加：isOwnerFlagFlip 与守卫 checkChanges 的开关核对对同一组样例结论一致（末尾"开关翻转：与守卫同一口径"）；
// 与守卫、预览证据、发布链、合并前预演的逐行一致性在 consumers-agree-cases.mjs（读 helpers/shape-table.mjs）。
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { verifyModules } from "../../../.ai/bin/batch-state.mjs";
import { checkChanges } from "../guard.mjs";
import {
  CLASS_TABLE, MAINTAINER_CONFIG_PATHS, MIGRATIONS_DIR, MIRROR_FILES, STRICT_CLASSES, STRICT_REVIEW_PATHS, approvalBinding, branchCandidates, branchOwner,
  classify, findApproval, isOwnerFlagFlip, migrationName, migrationSourcesOf, parseApprovals, parseFlag, requiredChecklistFor, requiresSlot, requiresStrictReview,
  reviewRequirement, sameApprovalBinding, strictReviewTriggers, validTimestamp,
} from "../change-classes.mjs";

const hex = (n) => String(n).padStart(40, "a");
const T = hex(1); // 目标
const H = hex(2); // PR 头
const C = hex(3); // 候选树 / 合并树

const modules = verifyModules([
  { id: "foundation", dependsOn: [], writablePaths: ["src/lib/**"] },
  { id: "storefront", dependsOn: ["foundation"], writablePaths: ["src/features/storefront/**"] },
  { id: "none", dependsOn: ["foundation"], writablePaths: ["src/features/none/**"] },
]);

// 一项改动：新增为 000000→100644，其余 100644→100644。
const change = (path, status = "M", oldMode, newMode = "100644") => ({ path, status, oldMode: oldMode ?? (status === "A" ? "000000" : "100644"), newMode });
const facts = (overrides = {}) => ({
  phase: "pr", baseBranch: "integration", headBranch: "module/storefront", sameRepo: true, changes: [], parents: [T], modules, delivered: true,
  mergedBy: "maintainer", mergedByAuthorized: true, prNumber: 7, headSha: H, resultTree: C, existingTimestamps: new Set(["20260101000000"]), ...overrides,
});
const release = (overrides = {}) => facts({ phase: "release", ...overrides });
const idOf = (result) => (result.ok ? result.classId : null);

describe("类别表的结构", () => {
  const ids = CLASS_TABLE.map(({ id }) => id);
  test("按优先级排列，id 唯一", () => {
    assert.deepEqual(ids, [
      "report", "bootstrap", "destructive-migration", "module", "skin", "type-sync", "locked-test-erratum", "foundation-migration",
      "foundation-repair", "main-sync", "trusted-mirror", "release", "approval-record", "maintainer-config", "main-maintenance", "d1-intake",
    ]);
    assert.equal(new Set(ids).size, ids.length);
  });
  test("每行字段齐全，表与每一行都是冻结的", () => {
    assert.ok(Object.isFrozen(CLASS_TABLE));
    for (const row of CLASS_TABLE) {
      assert.ok(Object.isFrozen(row), row.id);
      for (const key of ["id", "label", "base", "head", "enabled", "disabledAt", "sql", "preview", "evidence", "guardExempt", "merge", "owner", "rule"]) {
        assert.ok(Object.hasOwn(row, key), row.id + " 缺 " + key);
      }
      assert.equal(typeof row.owner, "function", row.id);
      assert.equal(typeof row.rule, "function", row.id);
      assert.ok(["delivery", "main", "integration", null].includes(row.base), row.id);
      assert.ok(row.head === null || row.head instanceof RegExp, row.id);
      assert.ok(["none", "head-checks"].includes(row.evidence), row.id);
      assert.equal(typeof row.guardExempt, "boolean", row.id);
    }
  });
  test("合并方式只取 squash、merge、null；两层结构下 main 的合并是 merge commit", () => {
    for (const row of CLASS_TABLE) assert.ok(["squash", "merge", null].includes(row.merge), row.id);
    const merge = Object.fromEntries(CLASS_TABLE.map(({ id, merge: value }) => [id, value]));
    for (const id of ["bootstrap", "release", "approval-record", "maintainer-config", "main-maintenance", "d1-intake"]) assert.equal(merge[id], "merge", id);
    assert.equal(merge["trusted-mirror"], null);
    for (const id of ["report", "destructive-migration", "module", "skin", "type-sync", "locked-test-erratum", "foundation-migration", "foundation-repair", "main-sync"]) {
      assert.equal(merge[id], "squash", id);
    }
  });
  test("开放：main-sync 由 2.15 开放，release、批准记录、档位配置、main 维护由阶段 4 开放，d1-intake 由 M3-B 1.9b 开放，破坏性迁移由阶段 5 开放；表里没有未开放的行", () => {
    const open = CLASS_TABLE.filter(({ enabled }) => enabled).map(({ id }) => id);
    assert.deepEqual(open, ids);
    for (const row of CLASS_TABLE) assert.equal(row.disabledAt, null, row.id);
  });
  test("目标为 main 时，除 maintainer-config 与 main-maintenance（头正则相同、靠路径条件区分）外没有两行的头正则同时匹配同一个分支名", () => {
    for (const name of ["d1/2026-01-31-1", "approval/pr-3", "fix/guard-x", "stage-0", "integration"]) {
      const hits = CLASS_TABLE.filter((row) => row.base === "main" && row.head?.test(name)).map(({ id }) => id);
      const rest = hits.filter((id) => id !== "maintainer-config" && id !== "main-maintenance");
      assert.ok(rest.length <= 1, name + " → " + hits.join(","));
    }
    for (const name of ["d1/2026-01-31-1", "approval/pr-3", "stage-0", "integration"]) {
      assert.deepEqual(CLASS_TABLE.filter((row) => ["maintainer-config", "main-maintenance"].includes(row.id) && row.head.test(name)), [], name);
    }
  });
});

describe("branchCandidates：只看分支名，只列已开放的类别", () => {
  test("fix/foundation-<n> 是第 5 到 8 行四个类别，外加破坏性迁移（第 2b 行，头正则是 fix/<slug>-<n>）", () => {
    assert.deepEqual(branchCandidates("integration", "fix/foundation-3"), ["destructive-migration", "type-sync", "locked-test-erratum", "foundation-migration", "foundation-repair"]);
  });
  test("普通板块、报告、装潢、bootstrap", () => {
    assert.deepEqual(branchCandidates("integration", "module/storefront"), ["module"]);
    assert.deepEqual(branchCandidates("integration", "fix/storefront-2"), ["destructive-migration", "module"]);
    assert.deepEqual(branchCandidates("integration", "report/2026-01-02"), ["report"]);
    assert.deepEqual(branchCandidates("integration", "skin/glow"), ["skin"]);
    assert.deepEqual(branchCandidates("main", "stage-0"), ["bootstrap"]);
  });
  test("module/foundation 不是普通板块；未知分支、目标不对都是空", () => {
    assert.deepEqual(branchCandidates("integration", "module/foundation"), []);
    assert.deepEqual(branchCandidates("integration", "feature/x"), []);
    // 目标 main 时，除 stage-0、integration、approval/、d1/ 外的头名都可能是 main 上的维护类别（要看路径才定）。
    assert.deepEqual(branchCandidates("main", "module/storefront"), ["maintainer-config", "main-maintenance"]);
    assert.deepEqual(branchCandidates("integration", "stage-0"), []);
  });
  test("未开放的类别不列：sync/main-<n> 自 2.15 起是 main-sync；d1/ 分支目标为 main 只有 d1-intake（M3-B 1.9b 加的行）；批准记录与发布自阶段 4 起开放", () => {
    assert.deepEqual(branchCandidates("integration", "sync/main-1"), ["main-sync"]);
    assert.deepEqual(branchCandidates("integration", "sync/main-0"), []);
    assert.deepEqual(branchCandidates("main", "sync/main-1"), ["maintainer-config", "main-maintenance"]);
    assert.deepEqual(branchCandidates("main", "d1/2026-01-31-1"), ["d1-intake"]);
    assert.deepEqual(branchCandidates("main", "approval/pr-3"), ["approval-record"]);
    assert.deepEqual(branchCandidates("main", "integration"), ["release"]);
  });
  test("第三个参数是交付分支：极简档交付到 main", () => {
    assert.deepEqual(branchCandidates("main", "module/storefront", "main"), ["module", "maintainer-config", "main-maintenance"]);
    assert.deepEqual(branchCandidates("integration", "module/storefront", "main"), []);
  });
});

describe("classify：报告", () => {
  const report = (overrides) => facts({ headBranch: "report/2026-01-02", changes: [change("docs/run-report.md")], ...overrides });
  test("pr 阶段：新增或更新 docs/run-report.md", () => {
    assert.equal(idOf(classify(report())), "report");
    assert.equal(idOf(classify(report({ changes: [change("docs/run-report.md", "M")] }))), "report");
  });
  test("不看 delivered", () => assert.equal(idOf(classify(report({ delivered: false }))), "report"));
  for (const [name, changes] of [
    ["改了别的文件", [change("docs/other.md")]],
    ["多改一个文件", [change("docs/run-report.md"), change("docs/other.md")]],
    ["删除报告", [change("docs/run-report.md", "D", "100644", "000000")]],
    ["可执行模式", [change("docs/run-report.md", "A", undefined, "100755")]],
    ["没有改动", []],
  ]) {
    test("反例：" + name, () => assert.equal(classify(report({ changes })).ok, false));
  }
  test("目标不是交付分支", () => assert.equal(classify(report({ baseBranch: "main" })).ok, false));
  test("release 阶段：同仓库、单父、合并者是维护者或机器账号", () => {
    assert.equal(idOf(classify(report({ phase: "release" }))), "report");
    assert.equal(idOf(classify(report({ phase: "release", mergedBy: "machine", mergedByAuthorized: false }))), "report");
    assert.equal(classify(report({ phase: "release", mergedBy: "other" })).ok, false);
    assert.equal(classify(report({ phase: "release", sameRepo: false })).ok, false);
    assert.equal(classify(report({ phase: "release", parents: [T, H] })).ok, false);
  });
  test("release 阶段也核对路径（预演、合并入口对夹带别的文件的报告要说不属此类）", () => {
    assert.equal(classify(report({ phase: "release", changes: [change("docs/run-report.md"), change("src/a.ts")] })).ok, false);
  });
});

describe("classify：bootstrap", () => {
  const boot = (overrides) => facts({ baseBranch: "main", headBranch: "stage-0", delivered: false, changes: [change("src/lib/a.ts", "A")], ...overrides });
  test("pr 阶段：地基交接前", () => {
    const result = classify(boot());
    assert.equal(idOf(result), "bootstrap");
    assert.equal(result.owner, "foundation");
  });
  test("交接后不再接收 stage-0", () => assert.equal(classify(boot({ delivered: true })).ok, false));
  test("目标是 integration 不属此类", () => assert.equal(classify(boot({ baseBranch: "integration" })).ok, false));
  test("release 阶段：首条、同仓库、合并者获授权；不查路径", () => {
    assert.equal(idOf(classify(boot({ phase: "release", delivered: undefined, isFirstRelease: true }))), "bootstrap");
    assert.equal(classify(boot({ phase: "release", isFirstRelease: false })).ok, false);
    assert.equal(classify(boot({ phase: "release", isFirstRelease: true, sameRepo: false })).ok, false);
    assert.equal(classify(boot({ phase: "release", isFirstRelease: true, mergedByAuthorized: false })).ok, false);
  });
});

describe("classify：普通板块", () => {
  const mod = (overrides) => facts({ changes: [change("src/features/storefront/a.ts", "A")], ...overrides });
  test("module/<板块> 与 fix/<板块>-<n>，业主是板块", () => {
    for (const headBranch of ["module/storefront", "fix/storefront-2"]) {
      const result = classify(mod({ headBranch }));
      assert.equal(idOf(result), "module", headBranch);
      assert.equal(result.owner, "storefront");
    }
  });
  test("板块叫 none 也是合法业主", () => {
    const result = classify(mod({ headBranch: "module/none" }));
    assert.equal(idOf(result), "module");
    assert.equal(result.owner, "none");
  });
  test("板块没有登记、foundation、目标不是交付分支都不成立", () => {
    assert.equal(classify(mod({ headBranch: "module/ghost" })).ok, false);
    assert.equal(classify(mod({ headBranch: "module/foundation" })).ok, false);
    assert.equal(classify(mod({ baseBranch: "main" })).ok, false);
  });
  test("夹带 docs/waivers.md 或破坏性迁移文件：本行不成立", () => {
    assert.equal(classify(mod({ changes: [change("src/features/storefront/a.ts", "A"), change("docs/waivers.md")] })).ok, false);
    assert.equal(classify(mod({ changes: [change(MIGRATIONS_DIR + "20260102000000_storefront_destructive_drop.sql", "A")] })).ok, false);
    assert.equal(idOf(classify(mod({ changes: [change(MIGRATIONS_DIR + "20260102000000_storefront_add.sql", "A")] }))), "module");
  });
  test("pr 阶段只确认身份，不查路径（路径由守卫的现有循环判定）", () => {
    assert.equal(idOf(classify(mod({ changes: [change("docs/other.md")] }))), "module");
  });
  test("release 阶段：同仓库、单父 squash；不要求合并者", () => {
    assert.equal(idOf(classify(mod({ phase: "release", mergedBy: "other", mergedByAuthorized: false }))), "module");
    assert.equal(classify(mod({ phase: "release", sameRepo: false })).ok, false);
    assert.equal(classify(mod({ phase: "release", parents: [T, H] })).ok, false);
  });
});

describe("classify：装潢、类型同步", () => {
  const skinPaths = ["DESIGN.md", "src/app/globals.css", "src/app/layout.tsx", "src/app/page.tsx"];
  const skin = (paths, overrides) => facts({ headBranch: "skin/glow", changes: paths.map((path) => change(path)), ...overrides });
  test("装潢：四个文件可以改任意几个", () => {
    assert.equal(idOf(classify(skin(skinPaths))), "skin");
    assert.equal(idOf(classify(skin(["DESIGN.md"]))), "skin");
  });
  test("装潢：第五个文件、没有改动都不成立", () => {
    assert.equal(classify(skin([...skinPaths, "README.md"])).ok, false);
    assert.equal(classify(skin([])).ok, false);
  });
  test("装潢 release 阶段要求合并者获授权", () => {
    assert.equal(idOf(classify(skin(skinPaths, { phase: "release" }))), "skin");
    assert.equal(classify(skin(skinPaths, { phase: "release", mergedByAuthorized: false })).ok, false);
  });
  const sync = (changes, overrides) => facts({ headBranch: "fix/foundation-3", changes, ...overrides });
  test("类型同步：只改 database.types.ts，状态 M、模式不变", () => {
    const result = classify(sync([change("src/lib/database.types.ts")]));
    assert.equal(idOf(result), "type-sync");
    assert.equal(result.typeSync, true);
    assert.equal(result.evidence, "none");
  });
  test("类型同步的反例：多改一个文件、模式变了、新增、编号为 0", () => {
    assert.equal(idOf(classify(sync([change("src/lib/database.types.ts"), change("src/lib/x.ts")]))), null);
    assert.equal(classify(sync([change("src/lib/database.types.ts", "M", "100644", "100755")])).ok, false);
    assert.equal(classify(sync([change("src/lib/database.types.ts", "A")])).ok, false);
    assert.equal(classify(sync([change("src/lib/database.types.ts")], { headBranch: "fix/foundation-0" })).ok, false);
  });
  test("类型同步 release 阶段要求合并者获授权", () => {
    assert.equal(classify(sync([change("src/lib/database.types.ts")], { phase: "release", mergedByAuthorized: false })).ok, false);
  });
});

describe("classify：锁定测试勘误", () => {
  const erratum = (paths, overrides) => facts({ headBranch: "fix/foundation-3", changes: paths.map((path) => change(path)), ...overrides });
  test("改 1 到 3 个 spec 或夹具文件，状态 M、模式 100644", () => {
    assert.equal(idOf(classify(erratum(["e2e/acceptance/checkout.spec.ts"]))), "locked-test-erratum");
    assert.equal(idOf(classify(erratum(["e2e/acceptance/a.spec.ts", "e2e/acceptance/b.spec.ts", "e2e/fixtures/data/seed.json"]))), "locked-test-erratum");
  });
  for (const [name, paths] of [
    ["四个文件", ["e2e/acceptance/a.spec.ts", "e2e/acceptance/b.spec.ts", "e2e/acceptance/c.spec.ts", "e2e/acceptance/d.spec.ts"]],
    ["交付开关", ["e2e/acceptance/delivered/storefront.json"]],
    ["子目录下的 spec", ["e2e/acceptance/delivered/x.spec.ts"]],
    ["测试基础设施", ["e2e/support/check-delivered.ts"]],
    ["spec 之外的验收文件", ["e2e/acceptance/helper.ts"]],
    ["夹带源码", ["e2e/acceptance/a.spec.ts", "src/lib/x.ts"]],
  ]) {
    test("反例（不是勘误）：" + name, () => assert.notEqual(idOf(classify(erratum(paths))), "locked-test-erratum"));
  }
  test("反例：新增、删除、模式变化", () => {
    assert.notEqual(idOf(classify(facts({ headBranch: "fix/foundation-3", changes: [change("e2e/acceptance/a.spec.ts", "A")] }))), "locked-test-erratum");
    assert.notEqual(idOf(classify(facts({ headBranch: "fix/foundation-3", changes: [change("e2e/acceptance/a.spec.ts", "D", "100644", "000000")] }))), "locked-test-erratum");
    assert.notEqual(idOf(classify(facts({ headBranch: "fix/foundation-3", changes: [change("e2e/acceptance/a.spec.ts", "M", "100644", "100755")] }))), "locked-test-erratum");
  });
  test("release 阶段要求合并者获授权", () => {
    assert.notEqual(idOf(classify(erratum(["e2e/acceptance/a.spec.ts"], { phase: "release", mergedByAuthorized: false }))), "locked-test-erratum");
  });
});

describe("classify：追加式地基迁移", () => {
  const dir = MIGRATIONS_DIR;
  const migration = (files, overrides) => facts({ headBranch: "fix/foundation-5", changes: files.map((path) => change(dir + path, "A")), ...overrides });
  test("只追加 <时间戳>_foundation_<名>.sql，业主 foundation", () => {
    const result = classify(migration(["20260103000000_foundation_more.sql"]));
    assert.equal(idOf(result), "foundation-migration");
    assert.equal(result.owner, "foundation");
    assert.equal(result.guardExempt, true);
  });
  for (const [name, files, overrides] of [
    ["<时间戳>_foundation_schema.sql", ["20260103000000_foundation_schema.sql"]],
    ["业主不是 foundation", ["20260103000000_storefront_more.sql"]],
    ["时间戳与目标树已有迁移重复", ["20260101000000_foundation_more.sql"]],
    ["时间戳不是合法日期", ["20261340000000_foundation_more.sql"]],
    ["同一次改动里时间戳重复", ["20260103000000_foundation_a.sql", "20260103000000_foundation_b.sql"]],
    ["文件名不合规", ["notes.sql"]],
  ]) {
    test("反例：" + name, () => assert.notEqual(idOf(classify(migration(files, overrides))), "foundation-migration"));
  }
  test("反例：修改已有迁移、可执行模式、夹带别的文件", () => {
    assert.notEqual(idOf(classify(facts({ headBranch: "fix/foundation-5", changes: [change(dir + "20260103000000_foundation_more.sql", "M")] }))), "foundation-migration");
    assert.notEqual(idOf(classify(facts({ headBranch: "fix/foundation-5", changes: [change(dir + "20260103000000_foundation_more.sql", "A", undefined, "100755")] }))), "foundation-migration");
    assert.notEqual(idOf(classify(facts({
      headBranch: "fix/foundation-5", changes: [change(dir + "20260103000000_foundation_more.sql", "A"), change("src/lib/x.ts")],
    }))), "foundation-migration");
  });
  test("release 阶段要求合并者获授权", () => {
    assert.equal(classify(migration(["20260103000000_foundation_more.sql"], { phase: "release", mergedByAuthorized: false })).ok, false);
    assert.equal(idOf(classify(migration(["20260103000000_foundation_more.sql"], { phase: "release" }))), "foundation-migration");
  });
});

describe("classify：破坏性迁移（第 2b 行，阶段 5 第 30 项）", () => {
  const dir = MIGRATIONS_DIR;
  const FILE = "20260103000000_storefront_destructive_drop_note.sql";
  const SQL = "-- destructive: v1\n-- destructive-object: table notes\ndrop table notes;\n";
  // files：文件名 → 内容；changes 与 migrationSources 由它造出（每个都是新增的普通文件）。
  const destructive = (files = { [FILE]: SQL }, overrides = {}) => facts({
    headBranch: "fix/storefront-4", changes: Object.keys(files).map((name) => change(dir + name, "A")),
    migrationSources: Object.fromEntries(Object.entries(files).map(([name, source]) => [dir + name, source])), ...overrides,
  });
  const codeOf = (result) => result.details.find(({ classId }) => classId === "destructive-migration")?.code;

  test("正例：只含一个声明过的破坏性迁移，业主取自文件名；免 guard、要头上的检查、squash", () => {
    const result = classify(destructive());
    assert.equal(idOf(result), "destructive-migration");
    assert.equal(result.owner, "storefront");
    assert.equal(result.guardExempt, true);
    assert.equal(result.evidence, "head-checks");
    assert.equal(result.merge, "squash");
    assert.equal(result.typeSync, false);
    assert.equal(result.label, "破坏性迁移");
  });
  test("正例：fix/foundation-<n> 上业主是 foundation；一个 PR 可含几个声明过的文件", () => {
    const one = classify(destructive({ "20260103000000_foundation_destructive_old.sql": SQL }, { headBranch: "fix/foundation-5" }));
    assert.equal(idOf(one), "destructive-migration");
    assert.equal(one.owner, "foundation");
    const two = classify(destructive({ [FILE]: SQL, "20260103000001_storefront_destructive_more.sql": "-- destructive: v1\n-- destructive-object: rows audit\ntruncate audit;\n" }));
    assert.equal(idOf(two), "destructive-migration");
  });
  test("正例：四种对象各一条语句，外加一条追加式语句（声明之外的语句走原有白名单）", () => {
    const source = [
      "-- destructive: v1", "-- destructive-object: table orders_legacy", "-- destructive-object: column orders.note", "-- destructive-object: type orders.amount", "-- destructive-object: rows audit_log",
      "drop table orders_legacy;", "alter table orders drop column note;", "alter table orders alter column amount type numeric(12,2) using amount::numeric(12,2);", "truncate audit_log;",
      "create index orders_amount_idx on orders (amount);", "",
    ].join("\n");
    assert.equal(idOf(classify(destructive({ [FILE]: source }))), "destructive-migration");
  });
  test("release 阶段要求合并者获授权，没有也不看单父（单父由发布链的入口核对）", () => {
    assert.equal(idOf(classify(destructive(undefined, { phase: "release", parents: [T] }))), "destructive-migration");
    const refused = classify(destructive(undefined, { phase: "release", parents: [T], mergedByAuthorized: false }));
    assert.equal(refused.ok, false);
    assert.equal(codeOf(refused), "merger-not-authorized");
  });

  const cases = [
    ["没有给 migrationSources", () => destructive(undefined, { migrationSources: undefined }), "destructive-source"],
    ["migrationSources 里这个文件不是字符串", () => destructive(undefined, { migrationSources: { [dir + FILE]: null } }), "destructive-source"],
    ["文件名含 _destructive_ 却没有声明", () => destructive({ [FILE]: "drop table notes;\n" }), "destructive-sql"],
    ["有声明但没有对应的语句", () => destructive({ [FILE]: "-- destructive: v1\n-- destructive-object: table notes\ncreate table t (id int);\n" }), "destructive-sql"],
    ["声明之外多一条 drop", () => destructive({ [FILE]: SQL + "drop table other;\n" }), "destructive-sql"],
    ["drop table … cascade", () => destructive({ [FILE]: "-- destructive: v1\n-- destructive-object: table notes\ndrop table notes cascade;\n" }), "destructive-sql"],
    ["夹带不含 _destructive_ 的迁移", () => destructive({ [FILE]: SQL, "20260103000001_storefront_add.sql": "create table t (id int);\n" }), "destructive-paths"],
    ["夹带别的路径的文件", () => facts({ headBranch: "fix/storefront-4", changes: [change(dir + FILE, "A"), change("src/features/storefront/a.ts", "A")], migrationSources: { [dir + FILE]: SQL } }), "destructive-paths"],
    ["文件名里的业主不是头分支的业主", () => destructive({ "20260103000000_none_destructive_drop_note.sql": SQL }), "destructive-owner"],
    ["fix/foundation-<n> 上业主是板块", () => destructive(undefined, { headBranch: "fix/foundation-5" }), "destructive-owner"],
    ["时间戳与目标树已有迁移重复", () => destructive({ "20260101000000_storefront_destructive_drop_note.sql": SQL }), "destructive-timestamp"],
    ["时间戳不是合法日期", () => destructive({ "20261340000000_storefront_destructive_drop_note.sql": SQL }), "destructive-timestamp"],
    ["同一次改动里时间戳重复", () => destructive({ [FILE]: SQL, "20260103000000_storefront_destructive_other.sql": SQL }), "destructive-timestamp"],
    ["修改已有迁移（状态 M）", () => facts({ headBranch: "fix/storefront-4", changes: [change(dir + FILE, "M")], migrationSources: { [dir + FILE]: SQL } }), "destructive-shape"],
    ["可执行模式 100755", () => facts({ headBranch: "fix/storefront-4", changes: [change(dir + FILE, "A", undefined, "100755")], migrationSources: { [dir + FILE]: SQL } }), "destructive-shape"],
  ];
  for (const [name, build, code] of cases) {
    test("反例：" + name, () => {
      const result = classify(build());
      assert.notEqual(idOf(result), "destructive-migration");
      assert.equal(codeOf(result), code);
    });
  }
  test("反例：没有任何改动（规则本身拒绝；整张表里这种空改动落到别的类别，由那一类的规则判）", () => {
    const row = CLASS_TABLE.find(({ id }) => id === "destructive-migration");
    assert.deepEqual({ ...row.rule(destructive({})), reason: undefined }, { ok: false, code: "destructive-empty", reason: undefined });
  });
  test("反例：目标不是交付分支、头分支不是 fix/<板块>-<n>", () => {
    assert.equal(classify(destructive(undefined, { baseBranch: "main" })).candidates?.includes("destructive-migration"), false);
    assert.equal(classify(destructive(undefined, { headBranch: "module/storefront" })).candidates?.includes("destructive-migration"), false);
    assert.equal(classify(destructive(undefined, { headBranch: "skin/glow" })).candidates?.includes("destructive-migration"), false);
  });
  test("板块 PR 夹带破坏性迁移文件：module 不成立，借不到本行的放宽；fix/<板块>-<n> 的普通返修仍是 module", () => {
    const mixed = classify(facts({ headBranch: "fix/storefront-4", changes: [change(dir + FILE, "A"), change("src/features/storefront/a.ts", "A")], migrationSources: { [dir + FILE]: SQL } }));
    assert.equal(mixed.ok, false);
    assert.equal(mixed.details.find(({ classId }) => classId === "module")?.code, "destructive-in-module");
    assert.equal(idOf(classify(facts({ headBranch: "fix/storefront-4", changes: [change("src/features/storefront/a.ts", "A")] }))), "module");
    assert.equal(classify(facts({ headBranch: "module/storefront", changes: [change(dir + FILE, "A")], migrationSources: { [dir + FILE]: SQL } })).ok, false);
  });
  test("追加式地基迁移与地基修订不收 _destructive_ 文件（破坏性迁移只能单独走本类别）", () => {
    const foundation = "20260103000000_foundation_destructive_old.sql";
    const mixed = facts({ headBranch: "fix/foundation-5", changes: [change(dir + foundation, "A"), change(dir + "20260103000001_foundation_more.sql", "A")] });
    const result = classify(mixed);
    assert.equal(result.ok, false);
    assert.equal(result.details.find(({ classId }) => classId === "foundation-migration")?.code, "migration-file");
    // 有批准记录、允许追加迁移也一样。
    const paths = [dir + foundation, dir + "20260103000001_foundation_more.sql"];
    const record = {
      approvalId: "pr7-aaaaaaaaaaaa", kind: "foundation-repair", pr: 7, targetSha: T, baseSha: T, headSha: H, mergedTree: C, allowedPaths: paths, migrationMode: "foundation-append",
    };
    const approved = classify({ ...mixed, approval: [record] });
    assert.equal(approved.ok, false);
    assert.equal(approved.details.find(({ classId }) => classId === "foundation-repair")?.code, "migration-file");
  });
  test("migrationSourcesOf：只收新增的迁移文件，读不到的不放进去", () => {
    const changes = [change(dir + FILE, "A"), change(dir + "20260103000001_storefront_gone.sql", "A"), change(dir + "20260101000000_foundation_schema.sql", "M"), change("src/a.ts", "A")];
    const read = (path) => (path === dir + "20260103000001_storefront_gone.sql" ? null : "text of " + path);
    assert.deepEqual(migrationSourcesOf(changes, read), { [dir + FILE]: "text of " + dir + FILE });
  });
});

describe("classify：地基修订（批准记录）", () => {
  const record = (overrides = {}) => ({
    approvalId: "pr7-" + T.slice(0, 12), kind: "foundation-repair", pr: 7, targetSha: T, baseSha: T, headSha: H, mergedTree: C,
    allowedPaths: ["src/lib/x.ts"], migrationMode: "none", ...overrides,
  });
  const repair = (overrides) => facts({ headBranch: "fix/foundation-7", changes: [change("src/lib/x.ts")], approval: [record()], ...overrides });
  const reasonCodes = (result) => result.details.map(({ code }) => code);

  test("有与目标、头、树、路径都相符的记录：成立，无业主", () => {
    const result = classify(repair());
    assert.equal(idOf(result), "foundation-repair");
    assert.equal(result.owner, null);
    assert.equal(result.guardExempt, true);
  });
  test("没有记录、记录文件是空的", () => {
    for (const approval of [[], null, undefined]) {
      const result = classify(repair({ approval }));
      assert.equal(result.ok, false);
      assert.ok(reasonCodes(result).includes("approval-record-missing"), JSON.stringify(approval));
    }
  });
  test("只有绑定旧目标的记录：目标已过期（stale-approval）", () => {
    const result = classify(repair({ approval: [record({ approvalId: "old", targetSha: hex(9) })] }));
    assert.equal(result.ok, false);
    assert.ok(reasonCodes(result).includes("stale-approval"));
    assert.ok(result.reasons.some((reason) => reason.includes("目标已过期")));
  });
  test("同一目标上的记录绑的头或树或路径与当前不符：approval-record-conflict", () => {
    for (const override of [{ headSha: hex(8) }, { mergedTree: hex(8) }, { allowedPaths: ["src/lib/y.ts"] }, { allowedPaths: ["src/lib/x.ts", "src/lib/y.ts"] }]) {
      const result = classify(repair({ approval: [record(override)] }));
      assert.equal(result.ok, false, JSON.stringify(override));
      assert.ok(reasonCodes(result).includes("approval-record-conflict"), JSON.stringify(override));
    }
  });
  test("别的 PR 的记录不算", () => {
    assert.equal(classify(repair({ approval: [record({ pr: 8 })] })).ok, false);
  });
  test("同一个 PR 两条记录：取目标相符的那条", () => {
    const old = record({ approvalId: "old", targetSha: hex(9), headSha: hex(8) });
    assert.equal(idOf(classify(repair({ approval: [old, record()] }))), "foundation-repair");
  });
  test(".github/**、.ai/** 一律不属此类", () => {
    for (const path of [".github/workflows/ci.yml", ".ai/bin/x.mjs"]) {
      const result = classify(repair({ changes: [change("src/lib/x.ts"), change(path)] }));
      assert.equal(result.ok, false, path);
      assert.ok(reasonCodes(result).includes("repair-protected"), path);
    }
  });
  test("迁移文件只在记录是 foundation-append 时允许，且按追加式地基迁移的文件规则", () => {
    const file = MIGRATIONS_DIR + "20260103000000_foundation_more.sql";
    const withMigration = (migrationMode, name = file) => repair({
      changes: [change("src/lib/x.ts"), change(name, "A")], approval: [record({ allowedPaths: ["src/lib/x.ts", name], migrationMode })],
    });
    assert.equal(classify(withMigration("none")).ok, false);
    const ok = classify(withMigration("foundation-append"));
    assert.equal(idOf(ok), "foundation-repair");
    assert.equal(ok.owner, "foundation");
    assert.equal(classify(withMigration("foundation-append", MIGRATIONS_DIR + "20260103000000_foundation_schema.sql")).ok, false);
    assert.equal(classify(withMigration("foundation-append", MIGRATIONS_DIR + "20260101000000_foundation_more.sql")).ok, false);
  });
  test("reviewBound：极简档 pr 阶段、交付分支是 main 时不要记录", () => {
    const bound = repair({ baseBranch: "main", deliveryBranch: "main", approval: [], reviewBound: true });
    assert.equal(idOf(classify(bound)), "foundation-repair");
    assert.equal(classify({ ...bound, reviewBound: false }).ok, false);
    assert.equal(classify({ ...bound, deliveryBranch: "integration", baseBranch: "integration" }).ok, false);
    assert.equal(classify({ ...bound, phase: "release" }).ok, false);
  });
  test("reviewBound 时 .github 仍不属此类（极简档里它是 main 维护，审查按 strict）", () => {
    const bound = repair({ baseBranch: "main", deliveryBranch: "main", approval: [], reviewBound: true, changes: [change(".github/x.yml")] });
    assert.equal(idOf(classify(bound)), "main-maintenance");
  });
  test("release 阶段：同仓库、单父、合并者获授权", () => {
    assert.equal(idOf(classify(repair({ phase: "release" }))), "foundation-repair");
    assert.equal(classify(repair({ phase: "release", mergedByAuthorized: false })).ok, false);
    assert.equal(classify(repair({ phase: "release", sameRepo: false })).ok, false);
    assert.equal(classify(repair({ phase: "release", parents: [T, H] })).ok, false);
  });
  test("记录的头或树变了、目标前进了：旧证据不能替代（#96 形状：一百多个文件、没有记录）", () => {
    const paths = Array.from({ length: 151 }, (_, i) => (i % 3 === 0 ? "src/app/p" + i + "/page.tsx" : i % 3 === 1 ? "public/a" + i + ".png" : "src/features/f" + i + "/x.ts"));
    const result = classify(facts({ headBranch: "fix/foundation-23", changes: paths.map((path) => change(path)), approval: [] }));
    assert.equal(result.ok, false);
    assert.ok(result.reasons[0].startsWith("foundation-repair："), result.reasons[0]);
    assert.ok(result.reasons[0].includes("批准记录"));
  });
});

describe("classify：镜像提交", () => {
  const mirror = (overrides) => ({
    phase: "release", baseBranch: null, headBranch: null, parents: [T], changes: MIRROR_FILES.map((path) => change(path)), onMainFirstParent: true, ...overrides,
  });
  test("无 PR、单父、只改两个固定文件、在 main 第一父链上", () => {
    const result = classify(mirror());
    assert.equal(idOf(result), "trusted-mirror");
    assert.equal(result.merge, null);
    assert.equal(idOf(classify(mirror({ changes: [change(MIRROR_FILES[0])] }))), "trusted-mirror");
  });
  test("反例：多改一个文件、不在 main 第一父链上、两父、没有改动、pr 阶段", () => {
    assert.equal(classify(mirror({ changes: [...MIRROR_FILES.map((path) => change(path)), change("README.md")] })).ok, false);
    assert.equal(classify(mirror({ onMainFirstParent: false })).ok, false);
    assert.equal(classify(mirror({ parents: [T, H] })).ok, false);
    assert.equal(classify(mirror({ changes: [] })).ok, false);
    assert.equal(classify(mirror({ phase: "pr" })).ok, false);
  });
  test("有 PR 的提交不会被当成镜像", () => {
    assert.equal(classify(mirror({ baseBranch: "integration", headBranch: "module/storefront" })).classId, undefined);
  });
});

describe("classify：类别未开放与 disabledAt", () => {
  // 表里已经没有未开放的行（破坏性迁移自阶段 5 起开放）；这里用 opts.table 把 destructive-migration 关掉，演示"类别未开放"（目标 integration，头 fix/<板块>-<n>）。
  const closedDestructive = CLASS_TABLE.map((row) => (row.id === "destructive-migration" ? { ...row, enabled: false } : row));
  test("已登记、未开放的类别：报「类别未开放」，与同名头分支的普通板块并列成候选", () => {
    for (const phase of ["pr", "release"]) {
      const result = classify(facts({ phase, headBranch: "fix/storefront-2", changes: [change("docs/waivers.md")] }), { table: closedDestructive });
      assert.equal(result.ok, false);
      assert.deepEqual(result.candidates, ["destructive-migration", "module"]);
      assert.deepEqual(result.details.map(({ classId, code }) => [classId, code]), [["module", "waivers-in-module"], ["destructive-migration", "class-disabled"]]);
      assert.deepEqual(result.reasons[1], "destructive-migration：类别未开放");
    }
  });
  test("目标为 main 的维护类别头分支：d1/ 分支只有 d1-intake 一个候选（维护类别不认领）", () => {
    // 路径用 src/lib/x.ts（不在"只能先改 main"的范围）让 main 维护类别都不成立，只看候选。
    const main = (headBranch) => classify(facts({ baseBranch: "main", headBranch, changes: [change("src/lib/x.ts")] }));
    assert.deepEqual(main("fix/guard-x").candidates, ["maintainer-config", "main-maintenance"]);
    assert.deepEqual(main("approval/pr-3").candidates, ["approval-record"]);
    assert.deepEqual(main("d1/2026-01-31-1").candidates, ["d1-intake"]);
    assert.equal(idOf(main("integration")), "release", "目标 main、头 integration：发布行（pr 阶段只确认来自本仓库）");
  });
  test("disabledAt：曾开放、此后关闭——关闭点之前的合并仍认，之后不认", () => {
    // 真表里没有关闭过的行，所以用 opts.table 造一张：把 skin 行改成"关闭于 X"。
    const skinRow = CLASS_TABLE.find(({ id }) => id === "skin");
    const closedAt = hex(9);
    const table = [{ ...skinRow, enabled: false, disabledAt: closedAt }];
    const skin = (phase) => facts({ phase, headBranch: "skin/glow", changes: [change("DESIGN.md")] });
    const seen = [];
    const covered = (value) => { seen.push(value); return true; };
    // 关闭点之前（含自身）：release 阶段认。
    assert.equal(idOf(classify(skin("release"), { table, covered })), "skin");
    assert.deepEqual(seen, [closedAt]);
    // 关闭点之后：release 阶段不认，原因是类别未开放。
    const after = classify(skin("release"), { table, covered: () => false });
    assert.equal(after.ok, false);
    assert.deepEqual(after.reasons, ["skin：类别未开放"]);
    // 没给 covered：按"不是"。
    assert.equal(classify(skin("release"), { table }).ok, false);
    // pr 阶段（守卫、预演）一律不认，covered 不起作用。
    assert.equal(classify(skin("pr"), { table, covered: () => true }).ok, false);
    // branchCandidates 只看真表，不受影响。
    assert.deepEqual(branchCandidates("integration", "skin/glow"), ["skin"]);
  });
  test("enabled: false 且没有 disabledAt 的行（从未开放），covered 也救不了", () => {
    const approval = CLASS_TABLE.find(({ id }) => id === "approval-record");
    const table = [{ ...approval, enabled: false }];
    const closed = facts({ phase: "release", baseBranch: "main", headBranch: "approval/pr-3", changes: [change(".github/release-approvals.json")] });
    const result = classify(closed, { table, covered: () => true });
    assert.equal(result.ok, false);
    assert.deepEqual(result.details.map(({ code }) => code), ["class-disabled"]);
  });
  test("phase 只能是 pr 或 release", () => {
    assert.throws(() => classify({ phase: "other" }), TypeError);
    assert.throws(() => classify(null), TypeError);
  });
});

describe("classify：deliveryBranch（极简档一层结构）", () => {
  const onMain = (overrides) => facts({ baseBranch: "main", deliveryBranch: "main", ...overrides });
  test("板块、报告、装潢、类型同步、勘误、地基迁移、地基修订都按交付分支比较目标", () => {
    assert.equal(idOf(classify(onMain({ changes: [change("src/features/storefront/a.ts", "A")] }))), "module");
    assert.equal(idOf(classify(onMain({ headBranch: "report/2026-01-02", changes: [change("docs/run-report.md")] }))), "report");
    assert.equal(idOf(classify(onMain({ headBranch: "skin/a", changes: [change("DESIGN.md")] }))), "skin");
    assert.equal(idOf(classify(onMain({ headBranch: "fix/foundation-1", changes: [change("src/lib/database.types.ts")] }))), "type-sync");
    assert.equal(idOf(classify(onMain({ headBranch: "fix/foundation-1", changes: [change("e2e/acceptance/a.spec.ts")] }))), "locked-test-erratum");
    assert.equal(idOf(classify(onMain({ headBranch: "fix/foundation-1", changes: [change(MIGRATIONS_DIR + "20260103000000_foundation_more.sql", "A")] }))), "foundation-migration");
  });
  test("目标是 integration 而交付分支是 main：这些行都不成立", () => {
    for (const [headBranch, changes] of [
      ["module/storefront", [change("src/features/storefront/a.ts", "A")]],
      ["skin/a", [change("DESIGN.md")]],
      ["fix/foundation-1", [change("src/lib/database.types.ts")]],
    ]) {
      assert.equal(classify(facts({ baseBranch: "integration", deliveryBranch: "main", headBranch, changes })).ok, false, headBranch);
    }
  });
  test("交付分支是 integration（默认）而目标是 main：这些行都不成立", () => {
    assert.equal(classify(facts({ baseBranch: "main", headBranch: "skin/a", changes: [change("DESIGN.md")] })).ok, false);
  });
  test("main-sync 的目标永远是 integration，不随交付分支变（极简档没有 integration，所以也没有 main 同步）", () => {
    assert.deepEqual(classify(onMain({ headBranch: "sync/main-1", baseBranch: "integration" })).candidates, ["main-sync"]);
    assert.equal(classify(onMain({ headBranch: "sync/main-1", baseBranch: "main" })).candidates.includes("main-sync"), false);
  });
});

describe("parseApprovals、approvalBinding、sameApprovalBinding、findApproval", () => {
  const rec = (overrides = {}) => ({
    approvalId: "pr7-aaaa", kind: "foundation-repair", pr: 7, targetSha: T, baseSha: T, headSha: H, mergedTree: C,
    allowedPaths: ["src/lib/x.ts", "src/lib/a.ts"], migrationMode: "none", ...overrides,
  });
  const text = (...records) => JSON.stringify({ approvals: records });
  test("空表与合规的记录", () => {
    assert.deepEqual(parseApprovals('{"approvals": []}\n'), { approvals: [] });
    assert.equal(parseApprovals(text(rec())).approvals.length, 1);
  });
  test("同一个 pr 绑定不同 targetSha 的两条是正例；带 review 的记录是正例", () => {
    assert.equal(parseApprovals(text(rec(), rec({ approvalId: "pr7-bbbb", targetSha: hex(4) }))).approvals.length, 2);
    assert.equal(parseApprovals(text(rec({ review: { context: "independent-review", headSha: H, runId: 12 } }))).approvals.length, 1);
  });
  for (const [name, input] of [
    ["不是 JSON", "{"],
    ["顶层多一个键", JSON.stringify({ approvals: [], extra: 1 })],
    ["顶层是数组", "[]"],
    ["记录里有未知字段", text(rec({ extra: true }))],
    ["记录缺字段", text((({ migrationMode, ...rest }) => rest)(rec()))],
    ["重复的 approvalId", text(rec(), rec({ targetSha: hex(4) }))],
    ["同一 pr、同一 targetSha（即使 headSha 不同）", text(rec(), rec({ approvalId: "other", headSha: hex(5) }))],
    ["SHA 不是 40 位小写十六进制", text(rec({ targetSha: "abc123" }))],
    ["大写 SHA", text(rec({ mergedTree: C.toUpperCase() }))],
    ["pr 不是正整数", text(rec({ pr: 0 }))],
    ["kind 不对", text(rec({ kind: "skin" }))],
    ["allowedPaths 含 .github/", text(rec({ allowedPaths: [".github/workflows/ci.yml"] }))],
    ["allowedPaths 含 .ai/", text(rec({ allowedPaths: [".ai/bin/x.mjs"] }))],
    ["allowedPaths 为空", text(rec({ allowedPaths: [] }))],
    ["allowedPaths 有重复", text(rec({ allowedPaths: ["a", "a"] }))],
    ["migrationMode 不认识", text(rec({ migrationMode: "all" }))],
    ["review 缺 runId", text(rec({ review: { context: "independent-review", headSha: H } }))],
  ]) {
    test("反例：" + name, () => assert.throws(() => parseApprovals(input), /release-approvals\.json/));
  }
  test("approvalBinding：approvalId 不参与，allowedPaths 排序，review 没有就是 null", () => {
    const binding = approvalBinding(rec());
    assert.deepEqual(binding.allowedPaths, ["src/lib/a.ts", "src/lib/x.ts"]);
    assert.equal(binding.review, null);
    assert.equal(Object.hasOwn(binding, "approvalId"), false);
  });
  test("sameApprovalBinding：路径顺序不同仍相等；approvalId 不参与；头、树、review.runId 不同则不等", () => {
    assert.equal(sameApprovalBinding(rec(), rec({ approvalId: "x", allowedPaths: ["src/lib/a.ts", "src/lib/x.ts"] })), true);
    assert.equal(sameApprovalBinding(rec(), rec({ headSha: hex(5) })), false);
    assert.equal(sameApprovalBinding(rec(), rec({ mergedTree: hex(5) })), false);
    const review = (runId) => rec({ review: { context: "independent-review", headSha: H, runId } });
    assert.equal(sameApprovalBinding(review(1), review(1)), true);
    assert.equal(sameApprovalBinding(review(1), review(2)), false);
    assert.equal(sameApprovalBinding(rec(), review(1)), false);
    assert.equal(sameApprovalBinding(approvalBinding(rec()), rec()), true);
  });
  test("findApproval：按 (pr, targetSha) 取", () => {
    const list = [rec(), rec({ approvalId: "other", targetSha: hex(4) })];
    assert.equal(findApproval(list, { pr: 7, targetSha: hex(4) }).approvalId, "other");
    assert.equal(findApproval(list, { pr: 7, targetSha: hex(6) }), null);
    assert.equal(findApproval(list, { pr: 8, targetSha: T }), null);
  });
});

describe("更严审查的共用判定", () => {
  const flag = (name) => "e2e/acceptance/delivered/" + name;
  const flip = (overrides = {}) => ({
    headBranch: "module/storefront", path: flag("storefront.json"), status: "M", oldMode: "100644", newMode: "100644",
    baseText: '{"delivered":false}', headText: '{"delivered":true}', ...overrides,
  });
  test("路径表与类别表", () => {
    assert.deepEqual([...STRICT_REVIEW_PATHS], [".github/**", ".ai/**", "e2e/acceptance/**", "e2e/support/**", "e2e/fixtures/**", "docs/waivers.md", "db/migrations/*_destructive_*.sql"]);
    assert.deepEqual([...STRICT_CLASSES], ["locked-test-erratum", "foundation-repair", "destructive-migration", "main-maintenance"]);
  });
  test("isOwnerFlagFlip：本板块 false→true 为真", () => assert.equal(isOwnerFlagFlip(flip()), true));
  for (const [name, overrides] of [
    ["true→false", { baseText: '{"delivered":true}', headText: '{"delivered":false}' }],
    ["false→false", { headText: '{"delivered":false}' }],
    ["别的板块的开关", { path: flag("none.json") }],
    ["fix/foundation-3 分支", { headBranch: "fix/foundation-3" }],
    ["状态 A", { status: "A" }],
    ["状态 D", { status: "D" }],
    ["模式 100755", { newMode: "100755" }],
    ["baseText 为 null", { baseText: null }],
    ["不是单键布尔", { headText: '{"delivered":true,"x":1}' }],
  ]) {
    test("isOwnerFlagFlip 为假：" + name, () => assert.equal(isOwnerFlagFlip(flip(overrides)), false));
  }
  test("isOwnerFlagFlip：没给模式就不核对（守卫已核对）", () => assert.equal(isOwnerFlagFlip(flip({ oldMode: undefined, newMode: undefined })), true));
  test("strictReviewTriggers：没有 ctx 时开关路径照旧返回；null 返回 null", () => {
    assert.deepEqual(strictReviewTriggers([flag("storefront.json")]), [flag("storefront.json")]);
    assert.deepEqual(strictReviewTriggers([{ path: flag("storefront.json"), status: "M", oldMode: "100644", newMode: "100644" }]), [flag("storefront.json")]);
    assert.equal(strictReviewTriggers(null), null);
  });
  test("strictReviewTriggers：本板块开关翻转不触发；开关加 .github/x.yml 只含后者", () => {
    const readBlob = (side, path) => (path === flag("storefront.json") ? (side === "base" ? '{"delivered":false}' : '{"delivered":true}') : null);
    const ctx = { headBranch: "module/storefront", readBlob };
    const flipped = { path: flag("storefront.json"), status: "M", oldMode: "100644", newMode: "100644" };
    assert.deepEqual(strictReviewTriggers([flipped], ctx), []);
    assert.deepEqual(strictReviewTriggers([flipped, { path: ".github/x.yml", status: "A", oldMode: "000000", newMode: "100644" }], ctx), [".github/x.yml"]);
    assert.deepEqual(strictReviewTriggers([{ ...flipped, path: flag("none.json") }], ctx), [flag("none.json")]);
  });
  test("strictReviewTriggers：读文件失败当作读不到，不豁免", () => {
    const ctx = { headBranch: "module/storefront", readBlob: () => { throw new Error("boom"); } };
    assert.deepEqual(strictReviewTriggers([{ path: flag("storefront.json"), status: "M", oldMode: "100644", newMode: "100644" }], ctx), [flag("storefront.json")]);
  });
  test("requiresStrictReview：五个目录各一正例、普通源码一反例、null 为真", () => {
    for (const path of [".github/workflows/ci.yml", ".ai/bin/x.mjs", "e2e/acceptance/a.spec.ts", "e2e/support/x.ts", "e2e/fixtures/a.json"]) {
      assert.equal(requiresStrictReview([path]), true, path);
    }
    assert.equal(requiresStrictReview(["src/app/page.tsx"]), false);
    assert.equal(requiresStrictReview(null), true);
  });
  test("requiresStrictReview：豁免文件与破坏性迁移文件命中；目录下以 . 开头的文件也命中", () => {
    assert.equal(requiresStrictReview(["docs/waivers.md"]), true);
    assert.equal(requiresStrictReview(["docs/plan.md"]), false);
    assert.equal(requiresStrictReview([MIGRATIONS_DIR + "20260102000000_shop_destructive_drop.sql"]), true);
    assert.equal(requiresStrictReview([MIGRATIONS_DIR + "20260102000000_shop_add.sql"]), false);
    for (const path of [".github/scripts/.hidden", ".github/.x/y.yml", ".ai/.x", "e2e/support/.setup.ts", "e2e/acceptance/.x.spec.ts"]) {
      assert.equal(requiresStrictReview([path]), true, path);
    }
  });
  test("scripts/ 与 src/app/api/debug/ 不在路径表里，由类别要求 strict", () => {
    for (const path of ["scripts/gen.mjs", "src/app/api/debug/route.ts"]) {
      assert.equal(requiresStrictReview([path]), false, path);
      assert.equal(requiredChecklistFor("foundation-repair", [path]), "strict", path);
      assert.equal(requiredChecklistFor("skin", [path]), "standard", path);
    }
  });
  test("requiredChecklistFor：四个类别一律 strict；别的类别看路径", () => {
    for (const id of STRICT_CLASSES) assert.equal(requiredChecklistFor(id, ["src/a.ts"]), "strict", id);
    assert.equal(requiredChecklistFor("module", ["src/a.ts"]), "standard");
    assert.equal(requiredChecklistFor("module", [".github/x.yml"]), "strict");
    assert.equal(requiredChecklistFor("module", null), "strict");
  });
  test("requiredChecklistFor：正常交付的开关翻转不让板块变 strict（ctx 传 readBlob）", () => {
    const readBlob = (side) => (side === "base" ? '{"delivered":false}' : '{"delivered":true}');
    const changes = [{ path: flag("storefront.json"), status: "M", oldMode: "100644", newMode: "100644" }];
    assert.equal(requiredChecklistFor("module", changes, { headBranch: "module/storefront", readBlob }), "standard");
    assert.equal(requiredChecklistFor("module", changes), "strict");
  });
});

describe("requiresSlot", () => {
  test("目标为 integration 的要槽位，目标为 main 的不要", () => {
    assert.equal(requiresSlot({ baseBranch: "integration" }), true);
    assert.equal(requiresSlot({ baseBranch: "main" }), false);
    assert.equal(requiresSlot({ baseBranch: "other" }), false);
  });
});

describe("搬到类别表文件里的函数", () => {
  test("migrationName、validTimestamp、branchOwner、parseFlag 与守卫里的写法一致", () => {
    assert.equal(validTimestamp("20260102030405"), true);
    assert.equal(validTimestamp("20260230000000"), false);
    assert.equal(migrationName.exec("20260102030405_storefront_add.sql")[2], "storefront");
    assert.equal(branchOwner("module/storefront"), "storefront");
    assert.equal(branchOwner("fix/foundation-1"), "foundation");
    assert.equal(branchOwner("stage-0"), "foundation");
    assert.equal(branchOwner("skin/a"), undefined);
    assert.equal(parseFlag('{"delivered":true}'), true);
    assert.throws(() => parseFlag("{}"), { message: "保留仅含布尔 delivered 的单键开关。" });
    assert.equal(MIGRATIONS_DIR, "db/migrations/");
  });
});

// 风险（接口审查 F2）：isOwnerFlagFlip 与守卫"开关只让对应板块从 false 改为 true"若以后各改各的会漂移，
// 所以对同一组样例：守卫放行这一项开关改动 ⇔ isOwnerFlagFlip 为真。
describe("开关翻转：isOwnerFlagFlip 与守卫 checkChanges 同一口径", () => {
  const flagPath = (name) => "e2e/acceptance/delivered/" + name;
  const flagModules = verifyModules([
    { id: "foundation", dependsOn: [], writablePaths: ["src/lib/**"] },
    { id: "storefront", dependsOn: ["foundation"], writablePaths: ["src/features/storefront/**"] },
    { id: "none", dependsOn: ["foundation"], writablePaths: ["src/features/none/**"] },
  ]);
  const flags = (overrides = {}) => new Map(Object.entries({
    "foundation.json": '{"delivered":true}', "storefront.json": '{"delivered":false}', "none.json": '{"delivered":false}', ...overrides,
  }));
  // 守卫对这一项开关改动的结论：放行（true）或抛错（false）。受保护清单给空：别的拒绝原因都不在样例里。
  function guardAccepts({ headBranch, path, status, mode, oldMode, baseText, headText }) {
    const name = path.slice(flagPath("").length);
    const baseFlags = flags();
    const headFlags = flags();
    if (baseText !== null) baseFlags.set(name, baseText);
    else baseFlags.delete(name);
    if (headText !== null) headFlags.set(name, headText);
    else headFlags.delete(name);
    try {
      checkChanges({
        changes: [{ path, status, mode, oldMode }], protectedPaths: [], baseBranch: "integration", headBranch, delivered: true, modules: flagModules,
        baseFlags, headFlags, timestamps: new Set(),
      });
      return true;
    } catch {
      return false;
    }
  }
  const base = {
    headBranch: "module/storefront", path: flagPath("storefront.json"), status: "M", mode: "100644", oldMode: "100644",
    baseText: '{"delivered":false}', headText: '{"delivered":true}',
  };
  const samples = [
    ["本板块 false→true", {}],
    ["本板块 true→false", { baseText: '{"delivered":true}', headText: '{"delivered":false}' }],
    ["本板块 false→false", { headText: '{"delivered":false}' }],
    ["本板块 true→true", { baseText: '{"delivered":true}' }],
    ["别的板块的开关", { path: flagPath("none.json") }],
    ["fix/<板块>-<n> 分支改本板块开关", { headBranch: "fix/storefront-2" }],
    ["fix/foundation-3 分支", { headBranch: "fix/foundation-3" }],
    ["报告分支", { headBranch: "report/2026-01-02" }],
    ["状态 A（新增开关）", { status: "A", oldMode: "000000", baseText: null }],
    ["状态 D（删除开关）", { status: "D", headText: null }],
    ["模式改成 100755", { mode: "100755" }],
    ["改后内容不是单键布尔", { headText: '{"delivered":true,"x":1}' }],
    ["改前内容不是单键布尔", { baseText: '{"delivered":"no"}' }],
    ["改后内容不是 JSON", { headText: "delivered" }],
  ];
  for (const [name, overrides] of samples) {
    test(name + "：守卫放行 ⇔ isOwnerFlagFlip 为真", () => {
      const sample = { ...base, ...overrides };
      const flip = isOwnerFlagFlip({
        headBranch: sample.headBranch, path: sample.path, status: sample.status, oldMode: sample.oldMode, newMode: sample.mode,
        baseText: sample.baseText, headText: sample.headText,
      });
      assert.equal(flip, guardAccepts(sample));
    });
  }
  test("样例里两边同为真的只有两个（module/ 与 fix/<板块>-<n> 分支上本板块 false→true），其余同为假", () => {
    const accepted = samples.filter(([, overrides]) => guardAccepts({ ...base, ...overrides })).map(([name]) => name);
    assert.deepEqual(accepted, ["本板块 false→true", "fix/<板块>-<n> 分支改本板块开关"]);
  });
});

// ───────── 阶段 4：main 上的类别（批准记录、档位与授权配置、main 维护、发布）与共用判定 reviewRequirement ─────────

const approvalRecord = (pr, overrides = {}) => ({
  approvalId: "pr" + pr + "-" + T.slice(0, 12), kind: "foundation-repair", pr, targetSha: T, baseSha: T, headSha: H, mergedTree: C,
  allowedPaths: ["src/lib/x.ts"], migrationMode: "none", ...overrides,
});
const approvalsText = (...records) => JSON.stringify({ approvals: records }, null, 2);
const APPROVALS = ".github/release-approvals.json";

describe("classify：批准记录 PR（approval-record）", () => {
  const old = approvalRecord(5, { targetSha: hex(7), approvalId: "pr5-old" });
  const add = (overrides) => facts({
    baseBranch: "main", headBranch: "approval/pr-8", changes: [change(APPROVALS)], approvalFiles: { before: approvalsText(old), after: approvalsText(old, approvalRecord(8)) }, ...overrides,
  });
  test("pr 阶段：只追加一条、新记录的 pr 等于分支名里的编号", () => {
    const result = classify(add());
    assert.equal(idOf(result), "approval-record");
    assert.equal(result.merge, "merge");
    assert.equal(result.guardExempt, true);
  });
  test("空表追加第一条也成立", () => {
    assert.equal(idOf(classify(add({ approvalFiles: { before: '{"approvals": []}', after: approvalsText(approvalRecord(8)) } }))), "approval-record");
  });
  for (const [name, overrides] of [
    ["多改一个文件", { changes: [change(APPROVALS), change("docs/plan.md")] }],
    ["新增而不是修改文件", { changes: [change(APPROVALS, "A")] }],
    ["模式改成 100755", { changes: [change(APPROVALS, "M", "100644", "100755")] }],
    ["改的不是批准记录文件", { changes: [change("docs/plan.md")] }],
    ["旧记录被改写", { approvalFiles: { before: approvalsText(old), after: approvalsText({ ...old, headSha: hex(9) }, approvalRecord(8)) } }],
    ["旧记录被删除", { approvalFiles: { before: approvalsText(old), after: approvalsText(approvalRecord(8)) } }],
    ["一次追加两条", { approvalFiles: { before: approvalsText(old), after: approvalsText(old, approvalRecord(8), approvalRecord(8, { targetSha: hex(8), approvalId: "pr8-x" })) } }],
    ["没有追加", { approvalFiles: { before: approvalsText(old), after: approvalsText(old) } }],
    ["新记录的 pr 与分支名不一致", { headBranch: "approval/pr-9" }],
    ["新文件不是合规的批准记录（未知字段）", { approvalFiles: { before: approvalsText(old), after: approvalsText(old, { ...approvalRecord(8), extra: 1 }) } }],
    ["新文件不是 JSON", { approvalFiles: { before: approvalsText(old), after: "not json" } }],
    ["没有读到文件内容", { approvalFiles: undefined }],
    ["新记录重复了旧记录的 (pr, targetSha)", { approvalFiles: { before: approvalsText(old), after: approvalsText(old, approvalRecord(5, { targetSha: hex(7), approvalId: "pr5-new" })) }, headBranch: "approval/pr-5" }],
  ]) {
    test("反例：" + name, () => assert.equal(classify(add(overrides)).ok, false));
  }
  test("release 阶段：维护者合并成立；他人合并不成立；同仓库、单父", () => {
    assert.equal(idOf(classify(add({ phase: "release" }))), "approval-record");
    assert.equal(classify(add({ phase: "release", mergedBy: "other", mergedByAuthorized: false })).ok, false);
    assert.equal(classify(add({ phase: "release", sameRepo: false })).ok, false);
    assert.equal(classify(add({ phase: "release", parents: [T, H] })).ok, false);
    assert.equal(idOf(classify(add({ phase: "release", parents: [T, H], allowTwoParents: true }))), "approval-record", "旧发布前缀里认两父");
  });
  test("release 阶段：机器账号要新记录带 review，且回指核验通过（recordReviewOk）", () => {
    const withReview = { approvalFiles: { before: approvalsText(old), after: approvalsText(old, approvalRecord(8, { review: { context: "independent-review", headSha: H, runId: 99 } })) } };
    assert.equal(idOf(classify(add({ phase: "release", mergedBy: "machine", ...withReview, recordReviewOk: true }))), "approval-record");
    assert.equal(classify(add({ phase: "release", mergedBy: "machine", ...withReview, recordReviewOk: false })).ok, false, "回指没通过");
    assert.equal(classify(add({ phase: "release", mergedBy: "machine", ...withReview })).ok, false, "没给回指结论按没通过");
    assert.equal(classify(add({ phase: "release", mergedBy: "machine", recordReviewOk: true })).ok, false, "新记录没有 review 字段");
  });
  test("头分支只认 approval/pr-<正整数>；目标只认 main", () => {
    assert.deepEqual(branchCandidates("main", "approval/pr-8"), ["approval-record"]);
    for (const name of ["approval/pr-0", "approval/pr-x", "approval/pr-08", "approval/8"]) assert.ok(!branchCandidates("main", name).includes("approval-record"), name);
    assert.ok(!branchCandidates("integration", "approval/pr-8").includes("approval-record"));
  });
});

describe("classify：档位与授权配置（maintainer-config）", () => {
  const config = (changes, overrides) => facts({ baseBranch: "main", headBranch: "fix/docs-2", changes: changes.map((path) => change(path)), ...overrides });
  test("pr 阶段：只改这两个文件之一或两个，成立（目标 main）", () => {
    assert.deepEqual([...MAINTAINER_CONFIG_PATHS], ["docs/tier.md", "docs/ops/authorizations.md"]);
    assert.equal(idOf(classify(config(["docs/tier.md"]))), "maintainer-config");
    assert.equal(idOf(classify(config(["docs/ops/authorizations.md"]))), "maintainer-config");
    assert.equal(idOf(classify(config(["docs/tier.md", "docs/ops/authorizations.md"]))), "maintainer-config");
  });
  test("pr 阶段：掺了别的路径不成立，也不会落到 main 维护（它不收这两个文件）", () => {
    for (const extra of ["docs/plan.md", ".github/workflows/e2e.yml", "src/a.ts", "docs/waivers.md"]) {
      const result = classify(config(["docs/tier.md", extra]));
      assert.equal(result.ok, false, extra);
      assert.ok(result.details.some(({ code }) => code === "config-mixed"), extra);
      assert.ok(result.details.some(({ code }) => code === "maintenance-config"), extra);
    }
  });
  test("release 阶段：已合入的混改历史照认（路径是这两个文件加只能先改 main 的文件），至少含一个配置文件", () => {
    assert.equal(idOf(classify(config(["docs/tier.md", ".github/workflows/e2e.yml"], { phase: "release" }))), "maintainer-config");
    assert.equal(idOf(classify(config(["docs/tier.md", "docs/plan.md"], { phase: "release" }))), "maintainer-config");
    assert.equal(classify(config(["docs/tier.md", "src/a.ts"], { phase: "release" })).ok, false, "src/ 不在只能先改 main 的范围");
    assert.equal(idOf(classify(config(["docs/plan.md"], { phase: "release" }))), "main-maintenance", "没有配置文件就不是本类");
  });
  test("release 阶段：合并者必须是维护者，机器账号永远不行；单父或两父都认；同仓库", () => {
    assert.equal(idOf(classify(config(["docs/tier.md"], { phase: "release", mergedBy: "maintainer" }))), "maintainer-config");
    assert.equal(classify(config(["docs/tier.md"], { phase: "release", mergedBy: "machine", mergedByAuthorized: true })).ok, false);
    assert.equal(classify(config(["docs/tier.md"], { phase: "release", mergedBy: "other", mergedByAuthorized: false })).ok, false);
    assert.equal(idOf(classify(config(["docs/tier.md"], { phase: "release", parents: [T, H] }))), "maintainer-config");
    assert.equal(classify(config(["docs/tier.md"], { phase: "release", parents: [T, H, C] })).ok, false);
    assert.equal(classify(config(["docs/tier.md"], { phase: "release", sameRepo: false })).ok, false);
  });
  test("目标不是 main 时不成立；d1/、approval/、stage-0、integration 头名不属本类", () => {
    assert.equal(classify(config(["docs/tier.md"], { baseBranch: "integration" })).ok, false);
    for (const head of ["d1/2026-01-31-1", "approval/pr-3", "stage-0", "integration"]) {
      assert.ok(!branchCandidates("main", head).includes("maintainer-config"), head);
    }
  });
});

describe("classify：main 维护（main-maintenance）", () => {
  const maintenance = (changes, overrides) => facts({ baseBranch: "main", headBranch: "fix/docs-1", changes: changes.map((path) => change(path)), ...overrides });
  test("改守卫、AI 规则、文档：成立；只改 docs/waivers.md 也归本类（第十五轮）", () => {
    for (const paths of [[".github/workflows/e2e.yml"], [".ai/bin/x.sh"], ["AGENTS.md"], ["docs/plan.md"], ["docs/waivers.md"], ["docs/waivers.md", "docs/plan.md"]]) {
      const result = classify(maintenance(paths));
      assert.equal(idOf(result), "main-maintenance", paths.join());
      assert.equal(result.merge, "merge");
      assert.equal(result.evidence, "head-checks");
      assert.equal(result.guardExempt, true);
    }
  });
  test("不收：批准记录文件、板块自己的 docs/decisions、报告、源码；档位与授权文件归 maintainer-config", () => {
    for (const paths of [[APPROVALS], ["docs/decisions/x.md"], ["docs/run-report.md"], ["src/lib/x.ts"], [".github/workflows/e2e.yml", "src/lib/x.ts"], ["docs/tier.md"], ["docs/plan.md", "docs/ops/authorizations.md"]]) {
      assert.notEqual(idOf(classify(maintenance(paths))), "main-maintenance", paths.join());
    }
  });
  test("release 阶段：合并者获授权；单父（旧发布前缀里认两父）；同仓库", () => {
    assert.equal(idOf(classify(maintenance([".github/x.yml"], { phase: "release" }))), "main-maintenance");
    assert.equal(classify(maintenance([".github/x.yml"], { phase: "release", mergedByAuthorized: false })).ok, false);
    assert.equal(classify(maintenance([".github/x.yml"], { phase: "release", parents: [T, H] })).ok, false);
    assert.equal(idOf(classify(maintenance([".github/x.yml"], { phase: "release", parents: [T, H], allowTwoParents: true }))), "main-maintenance");
    assert.equal(classify(maintenance([".github/x.yml"], { phase: "release", sameRepo: false })).ok, false);
  });
  test("d1-intake 的 release 阶段：合并者获授权才成立（M3-B 1.9b 修复 1：发布链核验不过会把 mergedByAuthorized 置 false 再判一次，这一类不能因此仍成立）；pr 阶段不看", () => {
    const d1 = (overrides) => facts({
      baseBranch: "main", headBranch: "d1/2026-01-31-1", modules: [], changes: [change("docs/intake-checklist.json"), change("docs/intake-checklist.md", "A")], ...overrides,
    });
    assert.equal(idOf(classify(d1({ phase: "release" }))), "d1-intake");
    for (const mergedBy of ["maintainer", "machine", "other"]) {
      assert.equal(classify(d1({ phase: "release", mergedBy, mergedByAuthorized: false })).ok, false, mergedBy);
      assert.equal(idOf(classify(d1({ phase: "release", mergedBy, mergedByAuthorized: true }))), "d1-intake", mergedBy);
    }
    const refused = classify(d1({ phase: "release", mergedByAuthorized: false }));
    assert.deepEqual(refused.details.map(({ classId, code }) => [classId, code]), [["d1-intake", "merger-not-authorized"]]);
    assert.equal(idOf(classify(d1({ phase: "pr", mergedByAuthorized: false }))), "d1-intake");
  });
  test("头分支名：除 d1/、approval/、stage-0、integration 外都是候选", () => {
    assert.deepEqual(branchCandidates("main", "fix/docs-1"), ["maintainer-config", "main-maintenance"]);
    assert.deepEqual(branchCandidates("main", "d1/2026-01-31-1"), ["d1-intake"]);
  });
  test("板块 PR 夹带 docs/waivers.md：普通板块不成立（交付分支 integration 与 main 都一样），落不到 main 维护", () => {
    for (const [baseBranch, deliveryBranch] of [["integration", "integration"], ["main", "main"]]) {
      const result = classify(facts({ baseBranch, deliveryBranch, headBranch: "module/storefront", changes: [change("src/features/storefront/a.ts"), change("docs/waivers.md")] }));
      assert.equal(result.ok, false, baseBranch);
      assert.ok(result.details.some(({ code }) => code === "waivers-in-module"), baseBranch);
    }
  });
});

describe("classify：发布行（release）", () => {
  const rel = (overrides) => facts({
    baseBranch: "main", headBranch: "integration", changes: [], parents: [T, H], headSha: H, secondParentOnChain: true, schemaTrusted: true, migrationTreesEqual: true, ...overrides,
  });
  test("pr 阶段只确认来自本仓库（合并前的 .github 判定在 release-preview 的 checkReleasePr）", () => {
    assert.equal(idOf(classify(rel({ phase: "pr", parents: [T] }))), "release");
    assert.equal(classify(rel({ phase: "pr", sameRepo: false })).ok, false);
  });
  test("release 阶段（极简档链上的旧发布前缀）：两父、第二父是 PR 头、在链上、有可信 integration-schema、迁移目录的树相同、合并者获授权", () => {
    const result = classify(rel({ phase: "release" }));
    assert.equal(idOf(result), "release");
    assert.equal(result.owner, null);
    assert.equal(result.merge, "merge");
    for (const [name, overrides] of [
      ["单父", { parents: [T] }], ["第二父不是 PR 头", { headSha: hex(9) }], ["第二父不在链上", { secondParentOnChain: false }], ["没有可信 integration-schema", { schemaTrusted: false }],
      ["迁移目录不一致", { migrationTreesEqual: false }], ["合并者没授权", { mergedByAuthorized: false }], ["不是本仓库", { sameRepo: false }],
    ]) {
      assert.equal(classify(rel({ phase: "release", ...overrides })).ok, false, name);
    }
  });
  test("目标 main、头 integration 时只有发布行成立", () => assert.deepEqual(branchCandidates("main", "integration"), ["release"]));
});

describe("classify：地基修订不收只能先改 main 的三个受保护文件", () => {
  const record = (paths) => approvalRecord(7, { allowedPaths: paths });
  for (const path of ["docs/waivers.md", "docs/tier.md", "docs/ops/authorizations.md"]) {
    test(path + "：即使有相符的批准记录也不成立（走 main 上的 main-maintenance、maintainer-config）", () => {
      const result = classify(facts({ headBranch: "fix/foundation-7", changes: [change(path)], approval: [record([path])] }));
      assert.equal(result.ok, false);
      assert.ok(result.details.some(({ classId, code }) => classId === "foundation-repair" && code === "repair-main-only"));
    });
    test(path + "：极简档 reviewBound 同样不成立", () => {
      const result = classify(facts({ phase: "pr", baseBranch: "main", deliveryBranch: "main", headBranch: "fix/foundation-7", changes: [change(path)], approval: [], reviewBound: true }));
      assert.notEqual(idOf(result), "foundation-repair");
    });
  }
  test("对照：同一份记录配 src/lib/x.ts 成立", () => {
    assert.equal(idOf(classify(facts({ headBranch: "fix/foundation-7", changes: [change("src/lib/x.ts")], approval: [record(["src/lib/x.ts"])] }))), "foundation-repair");
  });
});

describe("reviewRequirement：这一类别的合并要不要独立审查、要不要 strict", () => {
  test("module：没有严格路径不要；有严格路径要且 strict；改动列不全（null）也要", () => {
    assert.deepEqual(reviewRequirement("module", ["src/features/a.ts"]), { required: false, strict: false });
    assert.deepEqual(reviewRequirement("module", ["src/features/a.ts", ".github/x.yml"]), { required: true, strict: true });
    assert.deepEqual(reviewRequirement("module", null), { required: true, strict: true });
  });
  test("module 带本板块开关翻转（ctx 给了 readBlob）不触发", () => {
    const flag = { path: "e2e/acceptance/delivered/storefront.json", status: "M", oldMode: "100644", newMode: "100644" };
    const readBlob = (side) => (side === "base" ? '{"delivered":false}' : '{"delivered":true}');
    assert.deepEqual(reviewRequirement("module", [{ path: "src/a.ts" }, flag], { headBranch: "module/storefront", readBlob }), { required: false, strict: false });
    assert.deepEqual(reviewRequirement("module", [flag], { headBranch: "module/storefront" }), { required: true, strict: true }, "没有 readBlob 一个也不豁免");
  });
  test("report、approval-record 不要", () => {
    assert.deepEqual(reviewRequirement("report", ["docs/run-report.md"]), { required: false, strict: false });
    assert.deepEqual(reviewRequirement("approval-record", [APPROVALS]), { required: false, strict: false });
  });
  test("release 要，strict 取路径", () => {
    assert.deepEqual(reviewRequirement("release", ["src/a.ts"]), { required: true, strict: false });
    assert.deepEqual(reviewRequirement("release", ["e2e/acceptance/delivered/shop.json"]), { required: true, strict: true });
  });
  test("其余维护者类别要，strict 取 requiredChecklistFor：skin 看路径，别的四类一律 strict", () => {
    assert.deepEqual(reviewRequirement("skin", ["DESIGN.md"]), { required: true, strict: false });
    assert.deepEqual(reviewRequirement("skin", ["DESIGN.md", ".github/x.yml"]), { required: true, strict: true });
    for (const id of STRICT_CLASSES) assert.deepEqual(reviewRequirement(id, ["src/lib/x.ts"]), { required: true, strict: true }, id);
    assert.deepEqual(reviewRequirement("type-sync", ["src/lib/database.types.ts"]), { required: true, strict: false });
    assert.deepEqual(reviewRequirement("d1-intake", ["docs/intake-checklist.json"]), { required: true, strict: false });
  });
});
