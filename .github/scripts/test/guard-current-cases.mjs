// 表征测试（2.3a 阶段 0）：记录守卫 checkChanges 在分类表引入之前的现行行为与报错原文。
// 后续阶段只许给"共有变更由维护者审查并放行；业务分支只向 integration 交付。"加后缀；
// 其余报错原文、拒绝与放行的集合都不得变，变了就是放宽或收紧了现有规则。
// 阶段 1：该句现在带后缀"（类别：…，见 release-preview）""（类别未开放：…）"或"（无法归类）"，这里一律按"以原句开头"断言（rejectsShared）；
// 拒绝与放行的集合没有变。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { verifyModules } from "../../../.ai/bin/batch-state.mjs";
import { CLASS_TABLE } from "../change-classes.mjs";
import { branchOwner, checkChanges, migrationName, parseFlag, validTimestamp } from "../guard.mjs";

const scriptsDir = fileURLToPath(new URL("..", import.meta.url));
const protectedPaths = readFileSync(join(scriptsDir, "..", "protected-paths.txt"), "utf8")
  .split(/\r?\n/).filter(Boolean).map((line) => new RegExp(line));

const SHARED = "共有变更由维护者审查并放行；业务分支只向 integration 交付。";
const BEFORE_HANDOFF = "地基交接前只接收 stage-0。";
const OUT_OF_SCOPE = "撤回越界文件；共有修订请写入 PR 的需要地基变更一节：";
const REPORT = "报告分支只能新增或更新普通文件 docs/run-report.md。";
const SEED = "地基须提交计划里的全部交付开关，且只开启 foundation.json。";

const modules = verifyModules([
  { id: "foundation", dependsOn: [], writablePaths: ["src/lib/**", "package.json"] },
  {
    id: "storefront",
    dependsOn: ["foundation"],
    writablePaths: [
      "src/app/page.tsx",
      "src/features/storefront/**",
      "db/migrations/*_storefront_*.sql",
      "e2e/features/storefront.spec.ts",
    ],
  },
  {
    id: "seo",
    dependsOn: ["foundation"],
    writablePaths: ["src/features/seo/**", "db/migrations/*_seo_*.sql"],
  },
]);

const flagsAfterHandoff = () => new Map([
  ["foundation.json", '{"delivered":true}'],
  ["storefront.json", '{"delivered":false}'],
  ["seo.json", '{"delivered":false}'],
]);

const file = (path, status = "A", mode = "100644") => ({ path, status, mode });

function run(overrides = {}) {
  return checkChanges({
    changes: [],
    protectedPaths,
    baseBranch: "integration",
    headBranch: "module/storefront",
    delivered: true,
    modules,
    baseFlags: flagsAfterHandoff(),
    headFlags: flagsAfterHandoff(),
    timestamps: new Set(),
    ...overrides,
  });
}

const accepts = (name, overrides) => test("通过：" + name, () => assert.doesNotThrow(() => run(overrides)));
const rejects = (name, overrides, message) => test("拒绝：" + name, () => assert.throws(() => run(overrides), { message }));
// SHARED 原句保留为前缀，后面可以跟一个括号后缀；suffix 给了就要求后缀等于它。
const rejectsShared = (name, overrides, suffix) => test("拒绝：" + name, () => assert.throws(() => run(overrides), (error) => {
  assert.ok(error.message.startsWith(SHARED), error.message);
  if (suffix !== undefined) assert.equal(error.message.slice(SHARED.length), "（" + suffix + "）");
  return true;
}));

describe("守卫现行行为：报告分支", () => {
  for (const status of ["A", "M"]) {
    accepts("报告分支 " + status + " docs/run-report.md", { headBranch: "report/2026-01-02", changes: [file("docs/run-report.md", status)] });
  }
  // 报告分支不看 delivered
  accepts("交接前也放行报告分支", { headBranch: "report/2026-01-02", delivered: false, changes: [file("docs/run-report.md")] });
  rejects("报告分支改了别的文件", { headBranch: "report/2026-01-02", changes: [file("docs/other.md")] }, REPORT);
  rejects("报告分支改了两个文件", { headBranch: "report/2026-01-02", changes: [file("docs/run-report.md"), file("docs/other.md")] }, REPORT);
  rejects("报告分支没有改动", { headBranch: "report/2026-01-02", changes: [] }, REPORT);
  rejects("报告分支删除报告", { headBranch: "report/2026-01-02", changes: [file("docs/run-report.md", "D")] }, REPORT);
  rejects("报告分支用可执行模式", { headBranch: "report/2026-01-02", changes: [file("docs/run-report.md", "A", "100755")] }, REPORT);
  // 目标不是 integration 时不按报告处理，落进后面的判断
  rejectsShared("目标为 main 的报告分支（已交接）", { baseBranch: "main", headBranch: "report/2026-01-02", changes: [file("docs/run-report.md")] });
  rejects("目标为 main 的报告分支（未交接）", { baseBranch: "main", headBranch: "report/2026-01-02", delivered: false, changes: [file("docs/run-report.md")] }, BEFORE_HANDOFF);
  rejectsShared("报告分支名日期格式不对", { headBranch: "report/2026-1-2", changes: [file("docs/run-report.md")] });
});

describe("守卫（阶段 4）：报告分支先问类别表、按交付分支比较目标", () => {
  const without = (patch) => CLASS_TABLE.map((row) => (row.id === "report" ? { ...row, ...patch } : row));
  const report = { headBranch: "report/2026-01-02", changes: [file("docs/run-report.md")] };
  test("报告类别 enabled: false：按类别未开放拒绝，原句保留为前缀；报告分支本身的形状错误仍先于它不出现", () => {
    assert.throws(() => run({ ...report, table: without({ enabled: false }) }), (error) => {
      assert.equal(error.message, SHARED + "（类别未开放：report）");
      return true;
    });
  });
  test("报告类别曾开放、此后关闭（disabledAt）：同样拒绝", () => {
    assert.throws(() => run({ ...report, table: without({ disabledAt: "a".repeat(40) }) }), { message: SHARED + "（类别未开放：report）" });
  });
  test("类别开放时行为不变：放行；形状不对仍报原句", () => {
    assert.doesNotThrow(() => run({ ...report, table: without({}) }));
    assert.throws(() => run({ headBranch: "report/2026-01-02", changes: [file("docs/other.md")], table: without({}) }), { message: REPORT });
  });
  test("极简档（交付分支 main）：目标 main 的报告分支按报告放行；目标 integration 的不按报告处理", () => {
    assert.doesNotThrow(() => run({ ...report, baseBranch: "main", deliveryBranch: "main" }));
    assert.throws(() => run({ ...report, baseBranch: "main", deliveryBranch: "main", changes: [file("docs/other.md")] }), { message: REPORT });
    assert.throws(() => run({ ...report, baseBranch: "integration", deliveryBranch: "main" }), (error) => error.message.startsWith(SHARED));
  });
});

describe("守卫现行行为：地基交接前", () => {
  const before = (overrides = {}) => ({
    delivered: false,
    baseBranch: "main",
    headBranch: "stage-0",
    baseFlags: new Map(),
    headFlags: flagsAfterHandoff(),
    ...overrides,
  });

  accepts("交接前 stage-0 带全部开关与地基路径", before({
    changes: [file("src/lib/a.ts"), file("e2e/acceptance/delivered/foundation.json"), file("e2e/acceptance/delivered/storefront.json"), file("e2e/acceptance/delivered/seo.json")],
  }));
  rejects("交接前 module/storefront", before({ baseBranch: "integration", headBranch: "module/storefront", changes: [file("src/features/storefront/a.ts")] }), BEFORE_HANDOFF);
  rejects("交接前 stage-0 但目标是 integration", before({ baseBranch: "integration", changes: [file("src/lib/a.ts")] }), BEFORE_HANDOFF);
  rejects("交接前 fix/foundation-1", before({ baseBranch: "integration", headBranch: "fix/foundation-1" }), BEFORE_HANDOFF);
  rejects("交接前 skin/a", before({ baseBranch: "integration", headBranch: "skin/a" }), BEFORE_HANDOFF);
  rejects("交接前 stage-0 少一个开关", before({
    headFlags: new Map([["foundation.json", '{"delivered":true}'], ["storefront.json", '{"delivered":false}']]),
    changes: [file("src/lib/a.ts")],
  }), SEED);
  rejects("交接前 stage-0 开启了别的板块", before({
    headFlags: new Map([["foundation.json", '{"delivered":true}'], ["storefront.json", '{"delivered":true}'], ["seo.json", '{"delivered":false}']]),
    changes: [file("src/lib/a.ts")],
  }), SEED);
  rejects("交接前 stage-0 没开 foundation", before({
    headFlags: new Map([["foundation.json", '{"delivered":false}'], ["storefront.json", '{"delivered":false}'], ["seo.json", '{"delivered":false}']]),
    changes: [file("src/lib/a.ts")],
  }), SEED);
  rejects("交接前 stage-0 越界", before({ changes: [file("docs/other.md")] }), OUT_OF_SCOPE + "docs/other.md");
  rejects("交接前 stage-0 改了清单之外的开关名", before({
    changes: [file("e2e/acceptance/delivered/ghost.json")],
  }), "按固定清单保留有效开关：e2e/acceptance/delivered/ghost.json");
});

describe("守卫现行行为：交接后一律拒绝的分支", () => {
  for (const [name, headBranch, baseBranch] of [
    ["fix/foundation-1", "fix/foundation-1", "integration"],
    ["stage-0", "stage-0", "integration"],
    ["skin/a", "skin/a", "integration"],
    ["未知分支 feature/x", "feature/x", "integration"],
    ["未登记的板块 module/ghost", "module/ghost", "integration"],
    ["目标为 main 的板块分支", "module/storefront", "main"],
    ["目标为 main 的 fix/storefront-2", "fix/storefront-2", "main"],
    ["目标为 main 的 stage-0", "stage-0", "main"],
    ["integration 本身", "integration", "main"],
  ]) {
    rejectsShared(name, { headBranch, baseBranch, changes: [file("src/features/storefront/a.ts")] });
  }
  accepts("fix/storefront-2 目标 integration", { headBranch: "fix/storefront-2", changes: [file("src/features/storefront/a.ts")] });
});

describe("守卫现行行为：越界与受保护", () => {
  accepts("板块自己的路径", { changes: [file("src/features/storefront/a.ts"), file("src/features/storefront/x/y/z.ts", "M")] });
  rejects("别的板块的路径", { changes: [file("src/features/seo/a.ts")] }, OUT_OF_SCOPE + "src/features/seo/a.ts");
  rejects("文档目录", { changes: [file("docs/other.md")] }, OUT_OF_SCOPE + "docs/other.md");
  rejects("受保护路径 .github", { changes: [file(".github/workflows/ci.yml")] }, OUT_OF_SCOPE + ".github/workflows/ci.yml");
  rejects("受保护路径 package.json", { changes: [file("package.json", "M")] }, OUT_OF_SCOPE + "package.json");
  rejects("受保护的 e2e/acceptance 验收", { changes: [file("e2e/acceptance/a.spec.ts", "M")] }, OUT_OF_SCOPE + "e2e/acceptance/a.spec.ts");
  rejects("在板块范围内但属受保护清单", {
    modules: verifyModules([
      { id: "foundation", dependsOn: [], writablePaths: ["src/lib/**"] },
      { id: "storefront", dependsOn: ["foundation"], writablePaths: ["src/features/storefront/**", "package.json"] },
    ]),
    changes: [file("package.json", "M")],
  }, OUT_OF_SCOPE + "package.json");
  rejects("删除越界文件也算越界", { changes: [file("docs/other.md", "D", "000000")] }, OUT_OF_SCOPE + "docs/other.md");
  accepts("删除本板块文件", { changes: [file("src/features/storefront/a.ts", "D", "000000")] });
  accepts("可执行模式 100755 的普通文件", { changes: [file("src/features/storefront/run.sh", "A", "100755")] });
  rejects("符号链接", { changes: [file("src/features/storefront/link", "A", "120000")] }, "请使用普通文件，禁止链接和子模块：src/features/storefront/link");
  rejects("子模块", { changes: [file("src/features/storefront/sub", "A", "160000")] }, "请使用普通文件，禁止链接和子模块：src/features/storefront/sub");
  rejects("删除本板块已有的功能用例", { changes: [file("e2e/features/storefront.spec.ts", "D", "000000")] }, "保留已有功能用例：e2e/features/storefront.spec.ts");
  accepts("修改本板块功能用例", { changes: [file("e2e/features/storefront.spec.ts", "M")] });
  rejects("可写路径写法不支持", {
    modules: verifyModules([
      { id: "foundation", dependsOn: [], writablePaths: ["src/lib/**"] },
      { id: "storefront", dependsOn: ["foundation"], writablePaths: ["src//x/**"] },
    ]),
    changes: [file("src/x/a.ts")],
  }, "可写路径写法不支持：src//x/**（不能有空段（开头、结尾或连续的 /））");
});

describe("守卫现行行为：本板块迁移", () => {
  const name = (ts, owner = "storefront", rest = "add") => "db/migrations/" + ts + "_" + owner + "_" + rest + ".sql";
  const BAD = "只追加本板块唯一 UTC 时间戳的迁移：";
  accepts("本板块新增迁移", { changes: [file(name("20260102030405"))] });
  accepts("同一 PR 两份迁移，时间戳不同", { changes: [file(name("20260102030405")), file(name("20260102030406", "storefront", "more"))] });
  rejects("别的板块的迁移", { changes: [file(name("20260102030405", "seo"))] }, BAD + name("20260102030405", "seo"));
  rejects("修改已有迁移", { changes: [file(name("20260102030405"), "M")] }, BAD + name("20260102030405"));
  rejects("删除迁移", { changes: [file(name("20260102030405"), "D", "000000")] }, BAD + name("20260102030405"));
  rejects("迁移用可执行模式", { changes: [file(name("20260102030405"), "A", "100755")] }, BAD + name("20260102030405"));
  rejects("时间戳不是合法日期", { changes: [file(name("20261340000000"))] }, BAD + name("20261340000000"));
  rejects("时间戳与基线已有迁移重复", { timestamps: new Set(["20260102030405"]), changes: [file(name("20260102030405"))] }, BAD + name("20260102030405"));
  rejects("同一 PR 里时间戳重复", { changes: [file(name("20260102030405")), file(name("20260102030405", "storefront", "again"))] }, BAD + name("20260102030405", "storefront", "again"));
  rejects("文件名不合规", { changes: [file("db/migrations/notes.sql")] }, BAD + "db/migrations/notes.sql");
  rejects("本板块名下但不在可写路径内", {
    modules: verifyModules([
      { id: "foundation", dependsOn: [], writablePaths: ["src/lib/**"] },
      { id: "storefront", dependsOn: ["foundation"], writablePaths: ["src/features/storefront/**"] },
    ]),
    changes: [file(name("20260102030405"))],
  }, BAD + name("20260102030405"));
  test("迁移名与时间戳的导出函数仍是现行写法", () => {
    assert.equal(validTimestamp("20260102030405"), true);
    assert.equal(validTimestamp("20260230000000"), false);
    assert.equal(migrationName.exec("20260102030405_storefront_add.sql")[2], "storefront");
    assert.equal(migrationName.exec("20260102030405_foundation_schema.sql")[2], "foundation");
    assert.equal(migrationName.exec("20260102030405_Storefront_add.sql"), null);
    assert.equal(branchOwner("module/storefront"), "storefront");
    assert.equal(branchOwner("fix/storefront-2"), "storefront");
    assert.equal(branchOwner("fix/foundation-1"), "foundation");
    assert.equal(branchOwner("stage-0"), "foundation");
    assert.equal(branchOwner("skin/a"), undefined);
    assert.equal(branchOwner("fix/storefront"), undefined);
  });
});

describe("守卫现行行为：交付开关", () => {
  const flag = (name) => "e2e/acceptance/delivered/" + name;
  const flipped = (name, from, to) => {
    const base = flagsAfterHandoff();
    const head = flagsAfterHandoff();
    base.set(name, '{"delivered":' + from + "}");
    head.set(name, '{"delivered":' + to + "}");
    return { baseFlags: base, headFlags: head };
  };
  accepts("本板块 false→true", { ...flipped("storefront.json", false, true), changes: [file(flag("storefront.json"), "M")] });
  rejects("本板块 true→false", { ...flipped("storefront.json", true, false), changes: [file(flag("storefront.json"), "M")] }, "开关只让对应板块从 false 改为 true：" + flag("storefront.json"));
  rejects("本板块 false→false", { ...flipped("storefront.json", false, false), changes: [file(flag("storefront.json"), "M")] }, "开关只让对应板块从 false 改为 true：" + flag("storefront.json"));
  rejects("别的板块 false→true", { ...flipped("seo.json", false, true), changes: [file(flag("seo.json"), "M")] }, "开关只让对应板块从 false 改为 true：" + flag("seo.json"));
  rejects("foundation 开关改动", { ...flipped("foundation.json", true, false), changes: [file(flag("foundation.json"), "M")] }, "开关只让对应板块从 false 改为 true：" + flag("foundation.json"));
  rejects("开关以新增状态出现", { ...flipped("storefront.json", false, true), changes: [file(flag("storefront.json"), "A")] }, "开关只让对应板块从 false 改为 true：" + flag("storefront.json"));
  rejects("开关用可执行模式", { ...flipped("storefront.json", false, true), changes: [file(flag("storefront.json"), "M", "100755")] }, "按固定清单保留有效开关：" + flag("storefront.json"));
  rejects("改了清单之外的开关名", { changes: [file(flag("ghost.json"), "A")] }, "按固定清单保留有效开关：" + flag("ghost.json"));
  rejects("开关文件被删除", {
    headFlags: new Map([["foundation.json", '{"delivered":true}'], ["storefront.json", '{"delivered":false}']]),
    changes: [file(flag("seo.json"), "D", "000000")],
  }, "保留交付开关的全部名称。");
  rejects("头树少了一个开关名", {
    headFlags: new Map([["foundation.json", '{"delivered":true}'], ["storefront.json", '{"delivered":false}']]),
    changes: [file("src/features/storefront/a.ts")],
  }, "保留交付开关的全部名称。");
  rejects("头树换了一个开关名", {
    headFlags: new Map([["foundation.json", '{"delivered":true}'], ["storefront.json", '{"delivered":false}'], ["other.json", '{"delivered":false}']]),
    changes: [file("src/features/storefront/a.ts")],
  }, "保留交付开关的全部名称。");
  test("parseFlag 只接受单键布尔开关", () => {
    assert.equal(parseFlag('{"delivered":true}'), true);
    assert.equal(parseFlag(' { "delivered" : false } '), false);
    for (const bad of ['{"delivered":1}', '{"delivered":true,"x":1}', "{}", "true", ""]) {
      assert.throws(() => parseFlag(bad), { message: "保留仅含布尔 delivered 的单键开关。" }, bad);
    }
  });
});

describe("守卫现行行为：共享入口", () => {
  const BAD = "保留其他板块拥有的入口：";
  accepts("唯一精确列出它的板块改共享入口", { changes: [file("src/app/page.tsx", "M")] });
  rejects("共享入口只被通配覆盖", {
    modules: verifyModules([
      { id: "foundation", dependsOn: [], writablePaths: ["src/lib/**"] },
      { id: "storefront", dependsOn: ["foundation"], writablePaths: ["src/app/**", "src/features/storefront/**"] },
    ]),
    changes: [file("src/app/page.tsx", "M")],
  }, BAD + "src/app/page.tsx");
  rejects("共享入口被另一个板块拥有", { headBranch: "module/seo", changes: [file("src/app/page.tsx", "M")] }, BAD + "src/app/page.tsx");
  rejects("删除共享入口", { changes: [file("src/app/page.tsx", "D", "000000")] }, BAD + "src/app/page.tsx");
  rejects("共享入口被两个板块精确列出", {
    modules: verifyModules([
      { id: "foundation", dependsOn: [], writablePaths: ["src/lib/**"] },
      { id: "storefront", dependsOn: ["foundation"], writablePaths: ["src/app/page.tsx"] },
      { id: "seo", dependsOn: ["foundation"], writablePaths: ["src/app/page.tsx"] },
    ]),
    changes: [file("src/app/page.tsx", "M")],
  }, BAD + "src/app/page.tsx");
  accepts("本板块的 jobs.ts 入口", {
    modules: verifyModules([
      { id: "foundation", dependsOn: [], writablePaths: ["src/lib/**"] },
      { id: "storefront", dependsOn: ["foundation"], writablePaths: ["src/features/storefront/jobs.ts", "src/features/storefront/**"] },
    ]),
    changes: [file("src/features/storefront/jobs.ts", "A")],
  });
});

describe("守卫（阶段 1）：归类之后的拒绝带类别后缀", () => {
  const spec = (path) => [file(path, "M", "100644")].map((change) => ({ ...change, oldMode: "100644" }));
  rejectsShared("装潢分支：只改装潢四个文件", { headBranch: "skin/a", changes: [file("DESIGN.md", "M")] }, "类别：装潢，见 release-preview");
  rejectsShared("fix/foundation-<n> 只改 database.types.ts：类型同步", {
    headBranch: "fix/foundation-1", changes: [{ ...file("src/lib/database.types.ts", "M"), oldMode: "100644" }],
  }, "类别：类型同步，见 release-preview");
  rejectsShared("fix/foundation-<n> 改一个 spec：锁定测试勘误", { headBranch: "fix/foundation-1", changes: spec("e2e/acceptance/home.spec.ts") }, "类别：锁定测试勘误，见 release-preview");
  rejectsShared("fix/foundation-<n> 追加地基迁移", {
    headBranch: "fix/foundation-1", changes: [{ ...file("db/migrations/20260102030405_foundation_more.sql"), oldMode: "000000" }],
  }, "类别：追加式地基迁移，见 release-preview");
  rejectsShared("fix/foundation-<n> 改了别的文件：没有批准记录，无法归类", { headBranch: "fix/foundation-1", changes: [file("src/lib/x.ts", "M")] }, "无法归类");
  rejectsShared("未知分支：无法归类", { headBranch: "feature/x", changes: [file("src/features/storefront/a.ts")] }, "无法归类");
  // 2.15：main-sync 已开放，但守卫拿不到它的来源事实（Sync-Source、main 上的树条目），归不了类；判定在 release-preview 与发布链。
  rejectsShared("sync/main-<n>：守卫没有同步来源事实，无法归类（由 release-preview 判定）", { headBranch: "sync/main-1", changes: [file(".github/workflows/ci.yml", "M")] }, "无法归类");
  rejectsShared("目标为 main 的 fix/guard-x 只改 docs/plan.md：main 维护类别（阶段 4 开放），守卫仍拒绝", { baseBranch: "main", headBranch: "fix/guard-x", changes: [file("docs/plan.md", "M")] }, "类别：main 维护，见 release-preview");
  rejectsShared("板块分支夹带 docs/waivers.md：普通板块不成立，提示撤回这个文件", {
    changes: [file("src/features/storefront/a.ts"), file("docs/waivers.md", "M")],
  }, "无法归类；撤回越界文件：docs/waivers.md");
  rejectsShared("板块分支夹带破坏性迁移文件：普通板块不成立，提示撤回这个文件", {
    changes: [file("db/migrations/20260102030405_storefront_destructive_drop.sql")],
  }, "无法归类；撤回越界文件：db/migrations/20260102030405_storefront_destructive_drop.sql");
  test("普通板块、报告、bootstrap 仍走原来的逻辑（不因归类而放宽或收紧）", () => {
    assert.doesNotThrow(() => run({ changes: [file("src/features/storefront/a.ts")] }));
    assert.doesNotThrow(() => run({ headBranch: "report/2026-01-02", changes: [file("docs/run-report.md")] }));
  });
  test("deliveryBranch 给 main：板块分支改按 main 交付", () => {
    // 这里只证明归类按 deliveryBranch 比较目标（报告判断见上一组）；deliveryBranch 怎么从 main 上的档位算出来，见 guard-tier-cases.mjs。
    assert.doesNotThrow(() => run({ baseBranch: "main", deliveryBranch: "main", changes: [file("src/features/storefront/a.ts")] }));
    assert.throws(() => run({ baseBranch: "integration", deliveryBranch: "main", changes: [file("src/features/storefront/a.ts")] }), (error) => error.message.startsWith(SHARED));
  });
  test("守卫从 change-classes.mjs 重新导出五个函数与常量", async () => {
    const guard = await import("../guard.mjs");
    const classes = await import("../change-classes.mjs");
    for (const name of ["migrationName", "validTimestamp", "branchOwner", "parseFlag"]) assert.equal(guard[name], classes[name], name);
  });
});
