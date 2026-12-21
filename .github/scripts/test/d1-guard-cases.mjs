// d1/* 分支路径护栏（M3-B 1.9b 守卫部分）：D2 之后 D1 会话对接入清单的改动走 d1/<日期>-<序号> 分支、开 PR 到 main。
// 守卫只在"头是 d1/ 分支、目标是 main、改动只有 docs/intake-checklist.json 与 .md（状态 A 或 M、模式 100644）、不命中受保护清单"时放行；
// 受保护路径先于归类拒绝；d1 分支不读目标上的 docs/modules.json 与迁移名（D1 可能早于板块表推上 main）。
// 入口用例以子进程运行真实的 guard.mjs（cwd 是夹具仓库，受保护清单读夹具工作区里的 .github/protected-paths.txt），夹具全在 local/test-fixtures/ 下，结束删除。
// 绿灯只说明"路径没越界"，不是合并许可：合并由 merge-gate.mjs 按档位判定（merge-gate-cases.mjs）。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { CLASS_TABLE, D1_WRITABLE, branchCandidates, classify } from "../change-classes.mjs";
import { checkChanges } from "../guard.mjs";
import { createRepo } from "./helpers/fake-repo.mjs";

const scriptsDir = fileURLToPath(new URL("..", import.meta.url));
const guardPath = join(scriptsDir, "guard.mjs");
const PROTECTED_TEXT = readFileSync(join(scriptsDir, "..", "protected-paths.txt"), "utf8");
const protectedRules = PROTECTED_TEXT.split(/\r?\n/).filter(Boolean).map((line) => new RegExp(line));

const SHARED = "共有变更由维护者审查并放行；业务分支只向 integration 交付。";
const BEFORE_HANDOFF = "地基交接前只接收 stage-0。";
const JSON_PATH = "docs/intake-checklist.json";
const MD_PATH = "docs/intake-checklist.md";
const BRANCH = "d1/2026-01-31-1";

// 子进程里不带 GIT_* 变量（例如从钩子里跑测试时的 GIT_DIR），免得夹具仓库被外层仓库顶替。
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));

// ───────── 夹具 ─────────

const repos = [];
after(() => repos.forEach((repo) => repo.dispose()));
let counter = 0;
const nextName = (label) => "d1g-" + process.pid + "-" + label + "-" + (counter += 1);

const MODULES = JSON.stringify({
  modules: [
    { id: "foundation", dependsOn: [], writablePaths: ["src/lib/**", "package.json"] },
    { id: "shop", dependsOn: ["foundation"], writablePaths: ["src/features/shop/**", "docs/decisions/shop.md"] },
  ],
}, null, 2) + "\n";
const flag = (value) => '{"delivered": ' + value + "}\n";
const CHECKLIST_V2 = '{"schema_version": 2}\n';

// 种子仓库：main 的第一个提交；工作区里另写一份 .github/protected-paths.txt（守卫从当前目录读它，真实运行时当前目录就是目标提交的检出）。
const seeds = new Map();
function seed(key, files, protectedText = PROTECTED_TEXT) {
  if (seeds.has(key)) return seeds.get(key);
  const repo = createRepo(nextName("seed-" + key));
  repos.push(repo);
  repo.commit({ ".github/protected-paths.txt": protectedText, ...files }, "main", "main");
  mkdirSync(join(repo.dir, ".github"), { recursive: true });
  writeFileSync(join(repo.dir, ".github", "protected-paths.txt"), protectedText);
  seeds.set(key, repo);
  return repo;
}
const worlds = {
  // 只有 README 与受保护清单：没有 docs/modules.json、没有交付开关（D2 之前，或板块表还没推上 main）。
  bare: () => seed("bare", { "README.md": "# demo\n" }),
  // main 上已有清单 JSON（改、删、换类型的底）与几个不许 d1 动的文件。
  listed: () => seed("listed", { "README.md": "# demo\n", [JSON_PATH]: CHECKLIST_V2, "docs/plan.md": "# plan\n", "docs/tier.md": "tier: standard\n" }),
  // 地基已交付：合法板块表，foundation 开关为 true，shop 为 false，清单 JSON 已在 main 上。
  delivered: () => seed("delivered", {
    "README.md": "# demo\n", "docs/modules.json": MODULES, "docs/plan.md": "# plan\n", "docs/tier.md": "tier: standard\n", [JSON_PATH]: CHECKLIST_V2,
    "e2e/acceptance/delivered/foundation.json": flag("true"), "e2e/acceptance/delivered/shop.json": flag("false"),
  }),
  // 地基未交付：开关齐全但 foundation 为 false。
  undelivered: () => seed("undelivered", {
    "README.md": "# demo\n", "docs/modules.json": MODULES, "docs/plan.md": "# plan\n", [JSON_PATH]: CHECKLIST_V2,
    "e2e/acceptance/delivered/foundation.json": flag("false"), "e2e/acceptance/delivered/shop.json": flag("false"),
  }),
  // 板块表不是合法 JSON：非 d1 分支读它会出错，d1 分支不该读。
  junk: () => seed("junk", { "README.md": "# demo\n", "docs/modules.json": "this is not json\n" }),
};

// 每个用例一份复制品，互不影响。
function fresh(world) {
  const repo = worlds[world]().clone(nextName("case"));
  repos.push(repo);
  return repo;
}

// 在 main 当前头之上造 PR 头提交（不移动 main），返回 { base, head }。
function pr(repo, files, { exec } = {}) {
  const base = repo.rev("main");
  if (exec) repo.setExecutable(exec);
  const head = repo.squashOnto(base, files, "pr head");
  return { base, head };
}

// 子进程运行真实入口：node guard.mjs <base> <head> <目标分支> <头分支>。
function guard(repo, { base, head }, { target = "main", branch = BRANCH } = {}) {
  const result = spawnSync(process.execPath, [guardPath, base, head, target, branch], { cwd: repo.dir, encoding: "utf8", env, timeout: 60000 });
  if (result.error) throw result.error;
  return { code: result.status, stderr: result.stderr.trim(), stdout: result.stdout };
}

const both = (extra = {}) => ({ [JSON_PATH]: '{"schema_version": 2, "items": []}\n', [MD_PATH]: "# 接入清单\n", ...extra });
const accepted = (got) => {
  assert.equal(got.code, 0, got.stderr);
  assert.equal(got.stderr, "");
};
const refused = (got, ...parts) => {
  assert.equal(got.code, 1, "应拒绝，实际退出码 " + got.code + "，标准错误：" + got.stderr);
  for (const part of parts) assert.ok(got.stderr.includes(part), "标准错误应含「" + part + "」，实际：" + got.stderr);
};

// ───────── 入口用例（子进程、真实 Git） ─────────

describe("D1-1 到 D1-14：d1/ 分支的守卫入口", () => {
  test("D1-1 没有板块表、没有交付开关：只新增两个清单文件，放行，标准错误为空", () => {
    const repo = fresh("bare");
    accepted(guard(repo, pr(repo, both())));
  });
  test("D1-2 再改 docs/plan.md：拒绝，点名越界文件", () => {
    const repo = fresh("listed");
    refused(guard(repo, pr(repo, both({ "docs/plan.md": "# plan 2\n" }))), "D1 分支只能新增或修改", "docs/plan.md");
  });
  test("D1-3 新增 scripts/d1-probe.mjs：以受保护路径拒绝（scripts/ 在受保护清单里）", () => {
    const repo = fresh("bare");
    refused(guard(repo, pr(repo, { "scripts/d1-probe.mjs": "export {};\n" })), "受保护路径", "scripts/d1-probe.mjs");
  });
  test("D1-4 目标是 integration：拒绝", () => {
    const repo = fresh("bare");
    refused(guard(repo, pr(repo, both()), { target: "integration" }), "D1 分支只向 main 提交。");
  });
  test("D1-5 删除 main 上已有的清单 JSON：拒绝", () => {
    const repo = fresh("listed");
    refused(guard(repo, pr(repo, { [JSON_PATH]: null })), "只能新增或修改普通文件", JSON_PATH);
  });
  test("D1-6 清单 JSON 改成可执行（100755，内容不变）：拒绝", () => {
    const repo = fresh("listed");
    const got = pr(repo, { [JSON_PATH]: CHECKLIST_V2 }, { exec: JSON_PATH });
    assert.match(repo.git("diff", "--raw", "--no-renames", got.base, got.head), /^:100644 100755 \S+ \S+ M\t/);
    refused(guard(repo, got), "只能新增或修改普通文件", JSON_PATH);
  });
  test("D1-7 清单 JSON 换成符号链接（状态 T）：拒绝", () => {
    const repo = fresh("listed");
    const got = pr(repo, { [JSON_PATH]: { content: "docs/plan.md", mode: "120000" } });
    assert.match(repo.git("diff", "--raw", "--no-renames", got.base, got.head), /^:100644 120000 \S+ \S+ T\t/);
    refused(guard(repo, got), "只能新增或修改普通文件", JSON_PATH);
  });
  test("D1-8 地基已交付：把清单 JSON 改成带 items 的版本并新增 .md，放行（板块表合法、shop 未交付）", () => {
    const repo = fresh("delivered");
    accepted(guard(repo, pr(repo, both()), { branch: "d1/2026-02-01-2" }));
  });
  test("D1-9 只有一个空提交：拒绝，说没有改动", () => {
    const repo = fresh("bare");
    refused(guard(repo, pr(repo, {}), { branch: "d1/2026-01-31-3" }), "没有改动");
  });
  test("D1-10 受保护清单在运行时多了一行 ^docs/intake-checklist\\.json$：d1 分支改它被拒（受保护路径先于白名单）", () => {
    const repo = fresh("bare");
    const extended = PROTECTED_TEXT.replace(/\r?\n?$/, "\n") + "^docs/intake-checklist\\.json$\n";
    repo.commit({ ".github/protected-paths.txt": extended }, "protect the checklist", "main");
    writeFileSync(join(repo.dir, ".github", "protected-paths.txt"), extended);
    refused(guard(repo, pr(repo, both())), "受保护路径", JSON_PATH);
  });
  test("D1-11 没有板块表时，非 d1 分支（docs/update）改清单仍被拒（行为与改动前相同：读不到 docs/modules.json）", () => {
    const repo = fresh("bare");
    const got = guard(repo, pr(repo, { [JSON_PATH]: CHECKLIST_V2 }), { branch: "docs/update" });
    assert.equal(got.code, 1);
    assert.notEqual(got.stderr, "");
    assert.ok(!got.stderr.includes("D1 分支"), got.stderr);
  });
  test("D1-12 地基未交付：docs/update 改清单，说「地基交接前只接收 stage-0。」（交接前规则不变）", () => {
    const repo = fresh("undelivered");
    refused(guard(repo, pr(repo, { [JSON_PATH]: '{"schema_version": 2, "items": []}\n' }), { branch: "docs/update" }), BEFORE_HANDOFF);
  });
  test("D1-13 地基已交付：docs/update 改清单，以「共有变更由维护者审查并放行；业务分支只向 integration 交付。」开头（交接后规则不变）", () => {
    const repo = fresh("delivered");
    const got = guard(repo, pr(repo, { [JSON_PATH]: '{"schema_version": 2, "items": []}\n' }), { branch: "docs/update" });
    refused(got);
    assert.ok(got.stderr.startsWith(SHARED), got.stderr);
  });
  test("D1-14 头是 d1/x/y：头不匹配，不归 d1（没有板块表时读不到 docs/modules.json 而被拒）", () => {
    const repo = fresh("bare");
    const got = guard(repo, pr(repo, { [JSON_PATH]: CHECKLIST_V2 }), { branch: "d1/x/y" });
    assert.equal(got.code, 1);
    assert.ok(!got.stderr.includes("D1 分支"), got.stderr);
  });
});

describe("d1 分支的更多反例（子进程）", () => {
  test("只改清单 JSON（两个文件任取其一）：放行；两个都已在 main 上、都改：放行（状态 M）", () => {
    const repo = fresh("bare");
    accepted(guard(repo, pr(repo, { [MD_PATH]: "# 接入清单\n" })));
    const delivered = fresh("delivered");
    delivered.commit({ [MD_PATH]: "# 旧\n" }, "md on main", "main");
    accepted(guard(delivered, pr(delivered, both())));
  });
  test("d1 分支不读 docs/modules.json：板块表不是合法 JSON 也放行；同样的目标上，非 d1 分支读它而失败", () => {
    const repo = fresh("junk");
    accepted(guard(repo, pr(repo, both())));
    const other = fresh("junk");
    refused(guard(other, pr(other, both()), { branch: "docs/update" }));
  });
  test("受保护路径先于归类：同一个 PR 里先有越界的 docs/plan.md、后有受保护的 scripts/x.mjs，报的是受保护路径", () => {
    const repo = fresh("listed");
    const got = guard(repo, pr(repo, { "docs/plan.md": "# plan 2\n", "scripts/x.mjs": "export {};\n" }));
    refused(got, "D1 分支不能改受保护路径：scripts/x.mjs");
    assert.ok(!got.stderr.includes("D1 分支只能新增或修改"), got.stderr);
  });
  test("目标不是 main 先于受保护路径：目标 integration 又改受保护文件，报「只向 main 提交」", () => {
    const repo = fresh("bare");
    refused(guard(repo, pr(repo, { "scripts/x.mjs": "export {};\n" }), { target: "integration" }), "D1 分支只向 main 提交。");
  });
  test("清单 .md 是可执行文件或符号链接：拒绝；JSON 合法也不行", () => {
    const repo = fresh("bare");
    refused(guard(repo, pr(repo, both(), { exec: MD_PATH })), "只能新增或修改普通文件", MD_PATH);
    const link = fresh("bare");
    refused(guard(link, pr(link, both({ [MD_PATH]: { content: "README.md", mode: "120000" } }))), "只能新增或修改普通文件", MD_PATH);
  });
  test("路径只差一点：大小写不同、多一个后缀、同目录下的 schema 文件，都拒绝（精确匹配，不是前缀）", () => {
    for (const path of [
      "docs/Intake-checklist.json", "docs/intake-checklist.json.bak", "docs/intake-checklist.jsonx", "docs/intake-checklist.schema.json",
      "docs/intake-checklist/x.json", "intake-checklist.json", "docs/intake-checklist.MD",
    ]) {
      const repo = fresh("bare");
      refused(guard(repo, pr(repo, { [path]: "x\n" })), "D1 分支只能新增或修改", path);
    }
  });
  test("授权清单与档位文件不在白名单：新增 docs/ops/authorizations.md、修改 docs/tier.md 都拒绝", () => {
    const repo = fresh("listed");
    refused(guard(repo, pr(repo, { "docs/ops/authorizations.md": "# 授权\n" })), "docs/ops/authorizations.md");
    const tier = fresh("listed");
    refused(guard(tier, pr(tier, { "docs/tier.md": "tier: minimal\n" })), "docs/tier.md");
    const mixed = fresh("listed");
    const got = guard(mixed, pr(mixed, both({ "docs/tier.md": "tier: minimal\n" })));
    refused(got, "docs/tier.md");
    assert.ok(got.stderr.startsWith("D1 分支"), got.stderr);
  });
  test("板块表、交付开关、工作流、AI 规则：都拒绝；这几处在受保护清单里，所以报受保护路径", () => {
    for (const path of ["docs/modules.json", "e2e/acceptance/delivered/shop.json", ".github/workflows/guard.yml", ".ai/bin/x.mjs", "AGENTS.md", "docs/waivers.md"]) {
      const repo = fresh("delivered");
      refused(guard(repo, pr(repo, { [path]: path.endsWith(".json") ? flag("true") : "x\n" })), "D1 分支不能改受保护路径：" + path);
    }
  });
  test("夹带别的文件、哪怕不受保护：整个 PR 被拒（src/、docs/decisions/ 下的文件）", () => {
    for (const path of ["src/features/shop/a.ts", "docs/decisions/shop.md", "docs/field-notes.md", "docs/run-report.md"]) {
      const repo = fresh("delivered");
      refused(guard(repo, pr(repo, both({ [path]: "x\n" }))), "D1 分支只能新增或修改", path);
    }
  });
  test("头分支名不是 d1/<日期>-<序号> 一族：d1、d1/、d1/A、d1/x/y、D1/…、过长、以 - 开头——都不放行（地基已交付、只改清单，仍按原规则被拒）", () => {
    for (const branch of ["d1", "d1/", "d1/A", "d1/x/y", "D1/2026-01-31-1", "d1/" + "a".repeat(64), "d1/-a", "d1/a_b", "xd1/a", "feature/d1/a"]) {
      const repo = fresh("delivered");
      const got = guard(repo, pr(repo, both()), { branch });
      refused(got);
      assert.ok(!got.stderr.includes("D1 分支"), branch + "：" + got.stderr);
      assert.ok(got.stderr.startsWith(SHARED), branch + "：" + got.stderr);
    }
  });
  test("头分支名恰在长度上限内（d1/ 加 63 个字符）与带连字符、数字的名字：放行", () => {
    for (const branch of ["d1/" + "a".repeat(63), "d1/0", "d1/2026-12-31-10", "d1/a-b-c"]) {
      const repo = fresh("bare");
      accepted(guard(repo, pr(repo, both()), { branch }));
    }
  });
});

// ───────── 守卫函数（进程内）：对类别表的依赖与失败即关 ─────────

describe("checkChanges：d1 分支不依赖板块表与交付开关，类别表缺行或关闭时失败即关", () => {
  const change = (path, status = "A", mode = "100644", oldMode = "000000") => ({ path, status, mode, oldMode });
  const run = (overrides = {}) => checkChanges({
    changes: [change(JSON_PATH), change(MD_PATH)], protectedPaths: protectedRules, baseBranch: "main", headBranch: BRANCH, delivered: false, ...overrides,
  });
  test("modules、baseFlags、headFlags、timestamps 都不给也放行（d1 分支不读它们）", () => {
    assert.doesNotThrow(() => run());
    assert.doesNotThrow(() => run({ delivered: true }));
  });
  test("类别表里没有 d1-intake 这一行：拒绝，说无法归类", () => {
    const table = CLASS_TABLE.filter(({ id }) => id !== "d1-intake");
    assert.throws(() => run({ table }), (error) => error.message.startsWith("D1 分支只能新增或修改") && error.message.endsWith("（无法归类）"));
  });
  test("d1-intake 行未开放，或曾开放此后关闭：拒绝，说类别未开放", () => {
    for (const patch of [{ enabled: false }, { disabledAt: "a".repeat(40) }]) {
      const table = CLASS_TABLE.map((row) => (row.id === "d1-intake" ? { ...row, ...patch } : row));
      assert.throws(() => run({ table }), (error) => error.message.startsWith("D1 分支只能新增或修改") && error.message.includes("d1-intake：类别未开放"), JSON.stringify(patch));
    }
  });
  test("受保护路径先于归类：越界文件排在受保护文件之前也报受保护路径；目标不是 main 比两者都先", () => {
    assert.throws(() => run({ changes: [change("docs/plan.md"), change("scripts/d1-probe.mjs")] }), { message: "D1 分支不能改受保护路径：scripts/d1-probe.mjs" });
    assert.throws(() => run({ baseBranch: "integration", changes: [change("scripts/d1-probe.mjs")] }), { message: "D1 分支只向 main 提交。" });
  });
  test("别的分支不受影响：报告分支、stage-0、地基交接前后的拒绝原文都不变", () => {
    assert.throws(() => run({ headBranch: "docs/update", modules: [] }), { message: BEFORE_HANDOFF });
    assert.throws(() => run({ headBranch: "docs/update", delivered: true, modules: [], baseFlags: new Map(), headFlags: new Map() }), (error) => error.message.startsWith(SHARED));
    assert.throws(() => run({ headBranch: "report/2026-01-02", baseBranch: "integration", changes: [change("docs/other.md")] }), { message: "报告分支只能新增或更新普通文件 docs/run-report.md。" });
  });
});

// ───────── 类别表与分类函数（纯函数） ─────────

describe("branchCandidates 与 classify：d1-intake 一行", () => {
  const chg = (path, status = "M", newMode = "100644", oldMode) => ({ path, status, oldMode: oldMode ?? (status === "A" ? "000000" : "100644"), newMode });
  const facts = (overrides = {}) => ({
    phase: "pr", baseBranch: "main", headBranch: BRANCH, sameRepo: true, changes: [chg(JSON_PATH, "A"), chg(MD_PATH, "A")], modules: [], delivered: false, ...overrides,
  });
  const reasonOf = (result) => result.reasons.find((reason) => reason.startsWith("d1-intake："));

  test("d1/ 头在目标 main 上只归 d1-intake，目标 integration 上不归任何类别；没有别的行的头正则匹配 d1/ 分支", () => {
    assert.deepEqual(branchCandidates("main", BRANCH), ["d1-intake"]);
    assert.deepEqual(branchCandidates("main", BRANCH, "main"), ["d1-intake"]);
    assert.deepEqual(branchCandidates("integration", BRANCH), []);
    assert.deepEqual(branchCandidates("integration", BRANCH, "main"), []);
    assert.deepEqual(CLASS_TABLE.filter((row) => row.id !== "d1-intake" && row.head?.test(BRANCH)).map(({ id }) => id), []);
  });
  test("头名不匹配的不归此类：d1、d1/、d1/A、d1/x/y、D1/…、过长、以 - 开头", () => {
    for (const head of ["d1", "d1/", "d1/A", "d1/x/y", "D1/2026-01-31-1", "d1/" + "a".repeat(64), "d1/-a", "xd1/a"]) {
      assert.ok(!branchCandidates("main", head).includes("d1-intake"), head);
    }
  });
  test("行的字段：最后一行、开放、目标 main、合并方式 merge、只要守卫（不免 guard）、没有迁移业主", () => {
    const row = CLASS_TABLE.at(-1);
    assert.equal(row.id, "d1-intake");
    assert.equal(row.base, "main");
    assert.equal(row.enabled, true);
    assert.equal(row.disabledAt, null);
    assert.equal(row.merge, "merge");
    assert.equal(row.guardExempt, false);
    assert.equal(row.owner({}), null);
    assert.ok(Object.isFrozen(row));
  });
  test("D1_WRITABLE 恰好是两个清单文件，且是冻结的", () => {
    assert.deepEqual([...D1_WRITABLE], [JSON_PATH, MD_PATH]);
    assert.ok(Object.isFrozen(D1_WRITABLE));
  });
  test("只改两个清单文件、状态 A 或 M、模式 100644：pr 与 release 阶段都归 d1-intake，owner 为 null；modules 为 [] 不抛错", () => {
    // release 阶段还要合并者已获授权（下一例）：这里按发布链第一次分类的写法传 mergedByAuthorized: true。
    for (const phase of ["pr", "release"]) {
      for (const changes of [
        [chg(JSON_PATH, "A"), chg(MD_PATH, "A")], [chg(JSON_PATH, "M"), chg(MD_PATH, "M")], [chg(JSON_PATH, "M")], [chg(MD_PATH, "A")],
      ]) {
        const result = classify(facts({ phase, changes, mergedByAuthorized: true }));
        assert.equal(result.ok, true, phase + " " + JSON.stringify(changes));
        assert.equal(result.classId, "d1-intake");
        assert.equal(result.owner, null);
        assert.equal(result.merge, "merge");
        assert.equal(result.guardExempt, false);
      }
    }
  });
  test("release 阶段另要合并者已获授权：mergedByAuthorized 为 false、缺省或不是 true 都不成立（merger-not-authorized，与别的维护者类别同一写法）；pr 阶段不看合并者", () => {
    for (const overrides of [{ mergedByAuthorized: false }, {}, { mergedByAuthorized: undefined }, { mergedByAuthorized: null }, { mergedByAuthorized: "true" }, { mergedByAuthorized: 1 }]) {
      const result = classify(facts({ phase: "release", ...overrides }));
      assert.equal(result.ok, false, JSON.stringify(overrides));
      assert.deepEqual(result.candidates, ["d1-intake"]);
      assert.equal(result.details[0].code, "merger-not-authorized");
      assert.equal(reasonOf(result), "d1-intake：合并者不是维护者，也没有可信审查");
    }
    // 路径与形状先判：越界的改动报路径，不是合并者。
    assert.equal(classify(facts({ phase: "release", mergedByAuthorized: false, changes: [chg("docs/plan.md")] })).details[0].code, "d1-paths");
    // pr 阶段（守卫、合并入口）没有合并者可言。
    for (const mergedByAuthorized of [false, undefined, true]) assert.equal(classify(facts({ phase: "pr", mergedByAuthorized })).ok, true);
    // 授权不能替代路径：获授权的合并者合入越界改动照样不成立。
    assert.equal(classify(facts({ phase: "release", mergedByAuthorized: true, changes: [chg(JSON_PATH), chg("docs/plan.md")] })).ok, false);
  });
  test("含别的路径：不成立，原因点名该路径", () => {
    const result = classify(facts({ changes: [chg(JSON_PATH), chg("docs/plan.md")] }));
    assert.equal(result.ok, false);
    assert.deepEqual(result.candidates, ["d1-intake"]);
    assert.equal(reasonOf(result), "d1-intake：只能改接入清单：docs/plan.md");
    assert.equal(result.details[0].code, "d1-paths");
  });
  test("清单文件的状态 D、T、R、C、U、X 或模式 100755、120000、160000、000000：都不成立", () => {
    for (const status of ["D", "T", "R", "C", "U", "X", ""]) {
      assert.equal(classify(facts({ changes: [chg(JSON_PATH, status)] })).ok, false, "状态 " + status);
    }
    for (const newMode of ["100755", "120000", "160000", "000000", "100664", null]) {
      const result = classify(facts({ changes: [chg(JSON_PATH, "M", newMode)] }));
      assert.equal(result.ok, false, "模式 " + newMode);
      assert.equal(reasonOf(result), "d1-intake：只能新增或修改普通文件：" + JSON_PATH);
      assert.equal(result.details[0].code, "d1-shape");
    }
  });
  test("两个文件里只要有一个不合格就整体不成立", () => {
    assert.equal(classify(facts({ changes: [chg(JSON_PATH, "A"), chg(MD_PATH, "A", "100755")] })).ok, false);
    assert.equal(classify(facts({ changes: [chg(JSON_PATH, "A"), chg(MD_PATH, "D")] })).ok, false);
    assert.equal(classify(facts({ changes: [chg(JSON_PATH, "A"), chg(MD_PATH, "A"), chg("scripts/d1-probe.mjs", "A")] })).ok, false);
  });
  test("没有改动：不成立，说没有改动（changes 缺省也一样）", () => {
    for (const changes of [[], undefined]) {
      const result = classify(facts({ changes }));
      assert.equal(result.ok, false);
      assert.equal(reasonOf(result), "d1-intake：D1 分支没有改动");
      assert.equal(result.details[0].code, "d1-empty");
    }
  });
  test("目标不是 main：branchCandidates 为空，classify 不成立也没有候选；行规则自己也拒绝非 main 目标", () => {
    for (const phase of ["pr", "release"]) {
      const result = classify(facts({ phase, baseBranch: "integration" }));
      assert.equal(result.ok, false);
      assert.deepEqual(result.candidates, []);
    }
    const row = CLASS_TABLE.at(-1);
    const direct = row.rule(facts({ baseBranch: "integration" }));
    assert.equal(direct.ok, false);
    assert.equal(direct.code, "d1-target");
  });
  test("头名 d1/x/y、d1/、d1/A 等：classify 不会把它归成 d1-intake", () => {
    for (const headBranch of ["d1", "d1/", "d1/A", "d1/x/y"]) {
      const result = classify(facts({ headBranch }));
      assert.ok(!result.ok || result.classId !== "d1-intake", headBranch);
      assert.ok(result.ok || !result.candidates.includes("d1-intake"), headBranch);
    }
  });
  test("规则不看板块表：modules 缺省、为 [] 或有内容，结果一样", () => {
    const base = classify(facts());
    assert.equal(base.ok, true);
    assert.deepEqual(classify(facts({ modules: undefined })), base);
    assert.deepEqual(classify(facts({ modules: [{ id: "foundation", dependsOn: [], writablePaths: ["**"] }] })), base);
  });
  test("别的类别的放行不受影响：普通板块、报告、bootstrap、main 维护的代表样例结果不变", () => {
    const ok = (overrides) => classify({ ...facts(), changes: [], ...overrides });
    const modules = [{ id: "foundation", dependsOn: [], writablePaths: ["src/lib/**"] }, { id: "shop", dependsOn: ["foundation"], writablePaths: ["src/features/shop/**"] }];
    assert.equal(ok({ baseBranch: "integration", headBranch: "module/shop", modules, changes: [chg("src/features/shop/a.ts", "A")], delivered: true }).classId, "module");
    assert.equal(ok({ baseBranch: "integration", headBranch: "report/2026-01-02", changes: [chg("docs/run-report.md", "A")] }).classId, "report");
    assert.equal(ok({ baseBranch: "main", headBranch: "stage-0", changes: [chg("README.md", "A")] }).classId, "bootstrap");
    assert.equal(ok({ baseBranch: "main", headBranch: "fix/docs-1", changes: [chg("docs/plan.md")] }).classId, "main-maintenance");
    // d1/ 头不能借 main 维护类别绕过白名单：改 docs/plan.md 的 d1/ PR 不归 main-maintenance。
    const stray = ok({ baseBranch: "main", headBranch: BRANCH, changes: [chg("docs/plan.md")] });
    assert.equal(stray.ok, false);
    assert.deepEqual(stray.candidates, ["d1-intake"]);
  });
});

// ───────── 静态核对 ─────────

describe("静态核对：白名单与受保护清单没有交集；外仓 PR 由工作流先拦", () => {
  test("D1_WRITABLE 的每一项都不匹配受保护清单的任何一行", () => {
    assert.ok(protectedRules.length > 20, "受保护清单应有很多行");
    for (const path of D1_WRITABLE) {
      assert.deepEqual(protectedRules.filter((rule) => rule.test(path)).map(String), [], path);
    }
  });
  test("guard.yml：test \"$SAME_REPO\" = true 出现在 node .github/scripts/guard.mjs 之前；发布 PR 另走 integration 头的一支", () => {
    const yml = readFileSync(join(scriptsDir, "..", "workflows", "guard.yml"), "utf8");
    const sameRepo = yml.indexOf('test "$SAME_REPO" = true');
    const call = yml.indexOf('node .github/scripts/guard.mjs "$PR_BASE" "$PR_HEAD" "$BASE_BRANCH" "$HEAD_BRANCH"');
    assert.ok(sameRepo >= 0 && call >= 0 && sameRepo < call, "SAME_REPO 检查应在守卫调用之前");
    assert.ok(yml.includes('[[ "$BASE_BRANCH" == main && "$HEAD_BRANCH" == integration ]]'), "发布 PR 的头是 integration，与 ^d1/ 不相交");
  });
});
