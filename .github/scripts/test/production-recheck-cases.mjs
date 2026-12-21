// 生产迁移的预授权上限与进入生产写入前的授权复核（2.3a 阶段 4 修复 1，审查发现 3、4、5）。
//   · 发现 3：预授权的文件数按"迁移器真正要应用的文件"算——在生产库事务里、拿到锁之后，数已验证清单里账本还没应用的文件——而不是只数本次 PR 相对合并前目标新增的文件。
//     多批积压（前面有从没应用过的批次）、重试（文件已在账本里）都在这里测；改回只数 PR 新增，积压那一例必须失败。
//   · 发现 4：migrate.yml 的生产运行在写入前，从当前的 origin/main 复核触发者资格、档位、上限（trusted-release.mjs production-recheck）；
//     触发提交上的档位与上限（排队或重跑的旧运行手里的那份）不再作数。读不出档位、取不到 main、账号不合格都拒绝。
//   · 发现 5：档位读不出一律拒绝（manual 生产模式不再回落成"只许维护者"的老行为）。
// 修复 2（第二轮审查）：高 3 核验清单绑定核验时的档位（recheckProduction 的 verified），调过档就拒绝、要求重新核验同一迁移目标；
//   中 4 manual() 生产模式与 integration 入口在取不到 main 时一律拒绝；中 9 取 main 的 fetch 带只读令牌（readOnlyFetchConfig）。
// 修复 3（阶段 4 第三轮复审的高 / 阶段 5 报告高③）：发布 PR 的生命周期——初验 manual() 与写入前复核 recheckProduction 都核对：未合并的必须仍是 open 且头仍是核验的提交，
//   已合并的合并提交必须在 main 的第一父链上；复核用 verified-context.json 记录的 PR 编号与提交号重新取 PR（已关闭未合并、核验后关闭、合并后位于第一父链三种状态）。
// 修复 4（阶段 5 复审 r4 的高）：标准档、高保障档已合并的发布还必须是两父合并提交、第二父等于核验的发布头（计划第 25 项），初验、migrationWindow、写入前复核共用同一个校验；极简档不变。
// 数据库用假 pg（helpers/fake-pg.mjs，子进程里用解析钩子换掉 import("pg")），Git 用夹具仓库，不联网。
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, afterEach, describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { productionCap } from "../migrate-schema.mjs";
import { schemaTypes } from "../schema-types.mjs";
import { countNewMigrations, gitShowRaw } from "../tier.mjs";
import { manual, readOnlyFetchConfig, recheckProduction } from "../trusted-release.mjs";
import { MACHINE, MAINT, baseFiles, mig } from "./helpers/chain-world.mjs";
import { createRepo } from "./helpers/fake-repo.mjs";

const repos = [];
after(() => repos.forEach((repo) => repo.dispose()));

const register = pathToFileURL(fileURLToPath(new URL("./helpers/fake-pg-register.mjs", import.meta.url))).href;
const driver = fileURLToPath(new URL("./helpers/migrate-driver.mjs", import.meta.url));
const migrateScript = fileURLToPath(new URL("../migrate-schema.mjs", import.meta.url));
const releaseScript = fileURLToPath(new URL("../trusted-release.mjs", import.meta.url));
const ghPreload = pathToFileURL(fileURLToPath(new URL("./helpers/fake-gh-preload.mjs", import.meta.url))).href;

const FOUNDATION = "20260101000000_foundation_schema.sql";
const FILE = (n) => "2026010" + (n + 1) + "000000_storefront_m" + n + ".sql";
const TABLE = (n) => "create table s" + n + " (id int);\n";
// 假库的类型就是空库生成的那份（假 pg 对列信息查询返回空）。
const emptyTypes = await schemaTypes({ query: async () => ({ rows: [] }) }, "business_test");
const sha256 = (text) => createHash("sha256").update(text).digest("hex");

// 一条链：第 0 个提交是地基（一份地基迁移加类型文件），之后每个提交带一份板块迁移。返回 { repo, shas, releases }。
function chain(name, count) {
  const repo = createRepo(name);
  repos.push(repo);
  const shas = [repo.commit({ [mig(FOUNDATION)]: "create table base (id int);\n", "src/lib/database.types.ts": emptyTypes }, "foundation", "main")];
  for (let n = 1; n <= count; n += 1) shas.push(repo.commit({ [mig(FILE(n))]: TABLE(n) }, "migration " + n, "main"));
  const releases = shas.map((sha, index) => ({ sha, owner: index === 0 ? "foundation" : "storefront" }));
  return { repo, shas, releases };
}

function migrateInChild(input, cwd) {
  const output = execFileSync(process.execPath, ["--import", register, driver], {
    cwd, input: JSON.stringify(input), encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
  });
  return JSON.parse(output.trim().split("\n").at(-1));
}
const sqls = (result) => result.log.filter((entry) => entry.kind === "query").map((entry) => entry.sql);
const applied = (result, n) => sqls(result).some((sql) => sql.trim() === TABLE(n).trim());

describe("migrate()：预授权文件数按账本里还没应用的文件算，在事务里拿到锁之后核对（审查发现 3）", () => {
  const OVER = (pending, cap) => "Production migrations exceed the pre-authorized file count (" + pending + " > " + cap + ")";

  test("三份待应用、上限 2：拒绝，一份迁移的语句都没发出，锁已拿到、整笔回滚；上限 3：通过并提交", () => {
    const { repo, releases } = chain("pc-three", 3);
    const refused = migrateInChild({ mode: "collect", releases, applied: 1, maxNewFiles: 2 }, repo.dir);
    assert.equal(refused.ok, false);
    assert.equal(refused.message, OVER(3, 2));
    for (const n of [1, 2, 3]) assert.equal(applied(refused, n), false, "没有执行第 " + n + " 份");
    const all = sqls(refused);
    assert.ok(all.some((sql) => sql.includes("pg_advisory_xact_lock")), "核对发生在拿到锁之后");
    assert.ok(all.findIndex((sql) => sql.includes("pg_advisory_xact_lock")) < all.findIndex((sql) => sql.includes("from _business_migrations")), "先锁、再读账本");
    assert.equal(all.at(-1), "rollback");
    const ok = migrateInChild({ mode: "collect", releases, applied: 1, maxNewFiles: 3 }, repo.dir);
    assert.equal(ok.ok, true, ok.message);
    for (const n of [1, 2, 3]) assert.equal(applied(ok, n), true);
    assert.equal(sqls(ok).at(-1), "commit");
  });

  test("多批积压：前两批从没应用过，本次 PR 只新增最后一份——旧写法（只数 PR 相对合并前目标新增的）数出 1，上限 1 放行；按账本数是 3，拒绝", () => {
    const { repo, shas, releases } = chain("pc-backlog", 3);
    const io = { git: (...args) => repo.git(...args).trim() };
    assert.equal(countNewMigrations(shas[2], shas[3], io), 1, "旧口径：本次 PR 相对合并前目标只新增 1 份");
    const result = migrateInChild({ mode: "collect", releases, applied: 1, maxNewFiles: 1 }, repo.dir);
    assert.equal(result.ok, false);
    assert.equal(result.message, OVER(3, 1), "账本里还有 3 份没应用：积压的两份也算");
    for (const n of [1, 2, 3]) assert.equal(applied(result, n), false);
  });

  test("重试：文件都已在账本里，待应用 0 份，上限 0 也通过，不再执行任何迁移；只差最后一份时上限 1 通过、上限 0 拒绝", () => {
    const { repo, releases } = chain("pc-retry", 3);
    const again = migrateInChild({ mode: "collect", releases, applied: 4, maxNewFiles: 0 }, repo.dir);
    assert.equal(again.ok, true, again.message);
    for (const n of [1, 2, 3]) assert.equal(applied(again, n), false, "已应用的不重跑");
    assert.equal(sqls(again).at(-1), "commit");
    const last = migrateInChild({ mode: "collect", releases, applied: 3, maxNewFiles: 1 }, repo.dir);
    assert.equal(last.ok, true, last.message);
    assert.equal(applied(last, 3), true);
    assert.equal(applied(last, 1) || applied(last, 2), false);
    assert.equal(migrateInChild({ mode: "collect", releases, applied: 3, maxNewFiles: 0 }, repo.dir).message, OVER(1, 0));
  });

  test("不给上限（维护者触发）：积压照常应用，不比数量", () => {
    const { repo, releases } = chain("pc-uncapped", 3);
    const result = migrateInChild({ mode: "collect", releases, applied: 1 }, repo.dir);
    assert.equal(result.ok, true, result.message);
    for (const n of [1, 2, 3]) assert.equal(applied(result, n), true);
  });

  test("上限不是非负整数（-1、1.5、字符串、null）：在连库之前就拒绝，没有任何数据库调用", () => {
    const { repo, releases } = chain("pc-invalid", 1);
    for (const maxNewFiles of [-1, 1.5, "2", null]) {
      const result = migrateInChild({ mode: "collect", releases, applied: 1, maxNewFiles }, repo.dir);
      assert.equal(result.ok, false, JSON.stringify(maxNewFiles));
      assert.equal(result.message, "Use a non-negative integer for the pre-authorized file count");
      assert.deepEqual(result.log, [], "没有连库");
    }
  });
});

describe("productionCap：生产运行必须带着授权复核的结果（审查发现 3、4）", () => {
  test("维护者触发：不限上限；机器账号：取 PRODUCTION_FILE_CAP；其他目标一律不限", () => {
    assert.equal(productionCap("production", { PRODUCTION_ACTOR: "maintainer" }), undefined);
    assert.equal(productionCap("production", { PRODUCTION_ACTOR: "maintainer", PRODUCTION_FILE_CAP: "abc" }), undefined);
    assert.equal(productionCap("production", { PRODUCTION_ACTOR: "machine", PRODUCTION_FILE_CAP: "2" }), 2);
    assert.equal(productionCap("production", { PRODUCTION_ACTOR: "machine", PRODUCTION_FILE_CAP: "0" }), 0);
    for (const target of ["local", "test"]) assert.equal(productionCap(target, {}), undefined);
  });
  test("没有复核结果、不认识的触发者、机器账号没有合法的数：拒绝", () => {
    const refusals = [
      {}, { PRODUCTION_ACTOR: "" }, { PRODUCTION_ACTOR: "someone" }, { PRODUCTION_ACTOR: "machine" }, { PRODUCTION_ACTOR: "machine", PRODUCTION_FILE_CAP: "" },
      { PRODUCTION_ACTOR: "machine", PRODUCTION_FILE_CAP: "-1" }, { PRODUCTION_ACTOR: "machine", PRODUCTION_FILE_CAP: "2.5" }, { PRODUCTION_ACTOR: "machine", PRODUCTION_FILE_CAP: "abc" },
      { PRODUCTION_ACTOR: "machine", PRODUCTION_FILE_CAP: "02" }, { PRODUCTION_ACTOR: "machine", PRODUCTION_FILE_CAP: "9007199254740993" },
    ];
    for (const env of refusals) assert.throws(() => productionCap("production", env), /last authorization check/, JSON.stringify(env));
  });
});

describe("migrate-schema.mjs 命令行（生产目标，假 pg）：授权复核的结果决定上限", () => {
  // 地基已应用（账本里有它），板块迁移 b1、b2 待应用。
  function world(name, { appliedAll = false } = {}) {
    const w = chain(name, 2);
    const dir = join(w.repo.dir, "out");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "releases.json"), JSON.stringify(w.releases));
    const foundation = "create table base (id int);\n";
    const files = [[FOUNDATION, foundation], [FILE(1), TABLE(1)], [FILE(2), TABLE(2)]].slice(0, appliedAll ? 3 : 1);
    const state = { ledger: files.map(([file, text]) => ({ name: file, digest: sha256(text) })), releases: w.shas.slice(0, appliedAll ? 3 : 1).map((sha) => ({ sha, types: emptyTypes })) };
    return { ...w, dir, state };
  }
  function cli(w, env) {
    return spawnSync(process.execPath, ["--import", register, migrateScript, "production", join(w.dir, "releases.json"), join(w.dir, "types.ts")], {
      cwd: w.repo.dir, encoding: "utf8",
      env: {
        PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, FAKE_PG_STATE: JSON.stringify(w.state),
        SCHEMA_DATABASE_URL: "postgresql://prod_migrator:secret@prod-db.example.invalid/prod_db?sslmode=require",
        EXPECTED_PRODUCTION_DATABASE_HOST: "prod-db.example.invalid", EXPECTED_PRODUCTION_DATABASE_NAME: "prod_db",
        EXPECTED_DATABASE_HOST: "test-db.example.invalid", EXPECTED_DATABASE_NAME: "test_db", ...env,
      },
    });
  }
  test("没有授权复核的结果（PRODUCTION_ACTOR 缺失）：拒绝，不写类型文件", () => {
    const w = world("pc-cli-none");
    const got = cli(w, {});
    assert.equal(got.status, 1);
    assert.match(got.stderr, /last authorization check/);
    assert.throws(() => readFileSync(join(w.dir, "types.ts")), { code: "ENOENT" });
  });
  test("机器账号、上限 1，待应用 2 份：拒绝；上限 2：通过并写出类型文件；上限缺失或不合法：拒绝", () => {
    const w = world("pc-cli-machine");
    const over = cli(w, { PRODUCTION_ACTOR: "machine", PRODUCTION_FILE_CAP: "1" });
    assert.equal(over.status, 1);
    assert.match(over.stderr, /exceed the pre-authorized file count \(2 > 1\)/);
    const ok = cli(w, { PRODUCTION_ACTOR: "machine", PRODUCTION_FILE_CAP: "2" });
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(readFileSync(join(w.dir, "types.ts"), "utf8"), emptyTypes);
    for (const cap of [undefined, "", "x"]) {
      const bad = cli(w, { PRODUCTION_ACTOR: "machine", ...(cap === undefined ? {} : { PRODUCTION_FILE_CAP: cap }) });
      assert.equal(bad.status, 1, String(cap));
      assert.match(bad.stderr, /last authorization check/);
    }
  });
  test("维护者触发：不比上限；机器账号重试（文件都已应用）：上限 0 也通过", () => {
    const w = world("pc-cli-maintainer");
    assert.equal(cli(w, { PRODUCTION_ACTOR: "maintainer" }).status, 0);
    const retried = world("pc-cli-retry", { appliedAll: true });
    assert.equal(cli(retried, { PRODUCTION_ACTOR: "machine", PRODUCTION_FILE_CAP: "0" }).status, 0);
  });
});

// ───────── 授权复核：从当前 origin/main 取 ─────────

const saved = {};
const KEYS = ["GITHUB_REPOSITORY", "MAINTAINER_GITHUB_LOGIN", "MACHINE_GITHUB_LOGIN", "GITHUB_REF", "GITHUB_ACTOR", "GITHUB_TRIGGERING_ACTOR", "REVIEWED_SHA"];
for (const key of KEYS) saved[key] = process.env[key];
afterEach(() => KEYS.forEach((key) => (saved[key] === undefined ? delete process.env[key] : (process.env[key] = saved[key]))));
function actAs(actor, { triggering = actor, ref = "refs/heads/main" } = {}) {
  Object.assign(process.env, { GITHUB_REPOSITORY: "acme/shop", MAINTAINER_GITHUB_LOGIN: MAINT, MACHINE_GITHUB_LOGIN: MACHINE, GITHUB_REF: ref, GITHUB_ACTOR: actor, GITHUB_TRIGGERING_ACTOR: triggering });
}

// 清单核验时记下的档位、提交号与 PR 编号（verify 作业写的 verified-context.json 的内容）。两层档位核验的是还没合并的 integration 发布头（a…a）；
// 极简档核验的是已合并 PR 的合并提交，所以传 authWorld 的返回值时 ref 取 main 的头（它就是那次合并提交）。
const verifiedAt = (tier, w) => ({ mode: "production", tier, ref: tier === "minimal" && w ? w.commits.at(-1) : "a".repeat(40), pull_request: "7" });
const REPO_NAME = "acme/shop";
// 发布 PR（编号 7）：两层档位是还没合并、头为 a…a 的 integration → main；极简档是已合并、合并提交就是 main 的头。
function releasePr(tier, tip) {
  const head = { ref: tier === "minimal" ? "module/storefront" : "integration", sha: tier === "minimal" ? "c".repeat(40) : "a".repeat(40), repo: { full_name: REPO_NAME } };
  return tier === "minimal"
    ? { number: 7, state: "closed", base: { ref: "main" }, head, merged_at: "2026-01-02T00:00:00Z", merge_commit_sha: tip }
    : { number: 7, state: "open", base: { ref: "main" }, head, merged_at: null, merge_commit_sha: null };
}

// main 上依次有 tier/cap 各异的提交；origin 是仓库自己（git fetch origin 能取到本地 main 的当前头）。HEAD 指向第一个提交（模拟触发提交），origin/main 先指向它。
function authWorld(name, steps, { origin = true } = {}) {
  const repo = createRepo(name);
  repos.push(repo);
  const commits = steps.map((step, index) => repo.commit(baseFiles(step), "step " + index, "main"));
  if (origin) {
    repo.git("remote", "add", "origin", repo.dir);
    repo.git("config", "--unset-all", "remote.origin.fetch");
  }
  repo.setRemote("main", commits[0]);
  repo.git("update-ref", "--no-deref", "HEAD", commits[0]);
  // pr 是写入前复核此刻读到的发布 PR（用例可以改它：关闭、换头、合并）；api 只答 pulls/7，别的一律抛错，并记录调用。
  const world = { repo, commits, pr: releasePr(steps.at(-1).tier ?? "minimal", commits.at(-1)), calls: [] };
  world.io = {
    git: (...args) => repo.git(...args).trim(),
    show: (spec) => repo.git("show", spec),
    api: (endpoint) => {
      world.calls.push(endpoint);
      if (endpoint !== "pulls/7") throw new Error("unexpected api call " + endpoint);
      return structuredClone(world.pr);
    },
  };
  return world;
}

describe("recheckProduction：写入前从现在的 origin/main 复核触发者、档位、上限（审查发现 4）", () => {
  test("维护者（两个身份都是）：任何档位都通过，不限上限", () => {
    for (const tier of ["minimal", "standard", "high"]) {
      actAs(MAINT);
      const w = authWorld("pr-maint-" + tier, [{ tier, cap: 0 }]);
      assert.deepEqual(recheckProduction(w.io, verifiedAt(tier, w)), { actor: "maintainer", tier, cap: null });
    }
  });
  test("机器账号：极简、标准档通过并带回授权文件里的上限；高保障档拒绝；只有一个身份是机器账号也拒绝", () => {
    for (const tier of ["minimal", "standard"]) {
      actAs(MACHINE);
      const w = authWorld("pr-machine-" + tier, [{ tier, cap: 2 }]);
      assert.deepEqual(recheckProduction(w.io, verifiedAt(tier, w)), { actor: "machine", tier, cap: 2 });
    }
    actAs(MACHINE);
    assert.throws(() => recheckProduction(authWorld("pr-machine-high", [{ tier: "high", cap: 2 }]).io, verifiedAt("high")), /does not let this account start a production migration/);
    actAs(MACHINE, { triggering: MAINT });
    assert.throws(() => recheckProduction(authWorld("pr-mixed", [{ tier: "standard", cap: 2 }]).io, verifiedAt("standard")), /does not let this account/);
    actAs("someone-else");
    assert.throws(() => recheckProduction(authWorld("pr-other", [{ tier: "standard", cap: 2 }]).io, verifiedAt("standard")), /does not let this account/);
  });
  test("排队的旧运行：触发提交（HEAD）上还是标准档，main 现在已调到高保障：机器账号被拒；旧写法读 HEAD 会放行（证明修的是真问题）", () => {
    const w = authWorld("pr-stale-tier", [{ tier: "standard", cap: 2 }, { tier: "high", cap: 2 }]);
    assert.match(w.repo.git("show", "HEAD:docs/tier.md"), /tier: standard/, "前提：触发提交上还是标准档");
    assert.match(w.repo.git("show", w.commits[1] + ":docs/tier.md"), /tier: high/);
    actAs(MACHINE);
    // 清单是在高保障档下核验的（比如重新触发后）：机器账号被拒。清单是旧的标准档核验的：先被"档位变了"拒绝（见下面的绑定用例）。
    assert.throws(() => recheckProduction(w.io, verifiedAt("high")), /does not let this account start a production migration/);
    assert.equal(w.repo.rev("refs/remotes/origin/main"), w.commits[1], "复核时已把 origin/main 取到最新");
  });
  test("上限也取现在的：触发提交上是 5，main 现在是 0，复核带回 0（迁移器按 0 在事务里核对）", () => {
    const w = authWorld("pr-stale-cap", [{ tier: "standard", cap: 5 }, { tier: "standard", cap: 0 }]);
    actAs(MACHINE);
    assert.deepEqual(recheckProduction(w.io, verifiedAt("standard")), { actor: "machine", tier: "standard", cap: 0 });
  });
  test("档位读不出（文件缺失、两行、值不认识、行首行尾有空白）：拒绝，不回落成任何一档", () => {
    const damaged = (name, files) => {
      const w = authWorld(name, [{ tier: "standard", cap: 1, extra: files }]);
      return w;
    };
    actAs(MAINT);
    for (const [name, text] of [["two", "tier: standard\ntier: high\n"], ["unknown", "tier: mostly\n"], ["lead", " tier: standard\n"], ["trail", "tier: standard \n"], ["none", "# nothing\n"]]) {
      assert.throws(() => recheckProduction(damaged("pr-damaged-" + name, { "docs/tier.md": text }).io, verifiedAt("standard")), /Cannot read the tier on the current main/, name);
    }
    assert.throws(() => recheckProduction(damaged("pr-missing", { "docs/tier.md": null }).io, verifiedAt("standard")), /Cannot read the tier on the current main/);
  });
  test("取不到 main（没有 origin）、运行不在 main 上：拒绝", () => {
    actAs(MAINT);
    assert.throws(() => recheckProduction(authWorld("pr-no-origin", [{ tier: "standard", cap: 1 }], { origin: false }).io, verifiedAt("standard")), /Cannot fetch the current main/);
    actAs(MAINT, { ref: "refs/heads/feature" });
    assert.throws(() => recheckProduction(authWorld("pr-not-main", [{ tier: "standard", cap: 1 }]).io, verifiedAt("standard")), /protected main/);
  });
  test("命令行 production-recheck：标准输出一行 JSON（真实的 io，在仓库里运行）；拒绝时退出 1、标准输出为空", () => {
    const w = authWorld("pr-cli", [{ tier: "standard", cap: 3 }, { tier: "standard", cap: 4 }]);
    const contextFile = join(w.repo.dir, "verified-context.json");
    writeFileSync(contextFile, JSON.stringify(verifiedAt("standard")));
    // 发布 PR 的取法是真实的 gh api（这里用 fake-gh-preload 按路由表答，不联网）。
    const routesFile = join(w.repo.dir, "gh-routes.json");
    writeFileSync(routesFile, JSON.stringify({ "pulls/7": w.pr }));
    const run = (actor, file = contextFile) => spawnSync(process.execPath, ["--import", ghPreload, releaseScript, "production-recheck", ...(file === null ? [] : [file])], {
      cwd: w.repo.dir, encoding: "utf8",
      env: {
        PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GITHUB_REPOSITORY: REPO_NAME, FAKE_GH_ROUTES: routesFile,
        MAINTAINER_GITHUB_LOGIN: MAINT, MACHINE_GITHUB_LOGIN: MACHINE, GITHUB_REF: "refs/heads/main", GITHUB_ACTOR: actor, GITHUB_TRIGGERING_ACTOR: actor,
      },
    });
    const ok = run(MACHINE);
    assert.equal(ok.status, 0, ok.stderr);
    assert.deepEqual(JSON.parse(ok.stdout), { actor: "machine", tier: "standard", cap: 4 });
    const refused = run("someone-else");
    assert.equal(refused.status, 1);
    assert.equal(refused.stdout, "");
    assert.match(refused.stderr, /does not let this account/);
    // 没有给记录文件、文件不存在、内容损坏：拒绝（不当成"没有记录就不比档位"）。
    writeFileSync(join(w.repo.dir, "broken.json"), "{");
    for (const file of [null, join(w.repo.dir, "absent.json"), join(w.repo.dir, "broken.json")]) {
      const bad = run(MACHINE, file);
      assert.equal(bad.status, 1, String(file));
      assert.equal(bad.stdout, "");
      assert.match(bad.stderr, /does not record the tier it was verified under/, String(file));
    }
    // 记录里是标准档，main 现在是极简档：命令行也拒绝。
    writeFileSync(contextFile, JSON.stringify(verifiedAt("minimal")));
    const changed = run(MACHINE);
    assert.equal(changed.status, 1);
    assert.equal(changed.stdout, "");
    assert.match(changed.stderr, /The tier changed from minimal .* to standard/);
    // 发布 PR 在核验之后被关闭（没有合并）：命令行也拒绝，标准输出为空。
    writeFileSync(contextFile, JSON.stringify(verifiedAt("standard")));
    writeFileSync(routesFile, JSON.stringify({ "pulls/7": { ...w.pr, state: "closed" } }));
    const closed = run(MACHINE);
    assert.equal(closed.status, 1);
    assert.equal(closed.stdout, "");
    assert.match(closed.stderr, /The release pull request was closed without being merged/);
  });
  test("gitShowRaw 不去首尾空白（档位与授权文件的格式边界）", () => {
    const w = authWorld("pr-raw", [{ tier: "standard", cap: 1, extra: { "docs/tier.md": "tier: standard\n\n" } }]);
    assert.equal(gitShowRaw("main:docs/tier.md", w.repo.dir), "tier: standard\n\n");
    assert.equal(w.io.git("show", "main:docs/tier.md"), "tier: standard", "trim 之后的输出看不出尾部的空行与空白");
  });
});

describe("manual()：生产模式的档位取现在的 origin/main，读不出就拒绝（审查发现 4、5）", () => {
  const event = { inputs: { mode: "production", ref: "a".repeat(40), pull_request: "7" } };
  test("触发提交上是标准档、main 现在是高保障：机器账号触发被拒（报要由维护者启动）", () => {
    const w = authWorld("mn-stale", [{ tier: "standard", cap: 2 }, { tier: "high", cap: 2 }]);
    actAs(MACHINE);
    assert.throws(() => manual(event, w.io), /^Error: Start manual migrations from protected main as the maintainer$/);
  });
  test("档位读不出：连维护者也被拒（不再回落成只许维护者的老行为）；档位正常时越过这一关", () => {
    const missing = authWorld("mn-missing", [{ tier: "standard", cap: 2, extra: { "docs/tier.md": null } }]);
    actAs(MAINT);
    assert.throws(() => manual(event, missing.io), /Cannot read the tier on the current main/);
    const fine = authWorld("mn-fine", [{ tier: "standard", cap: 2 }]);
    assert.throws(() => manual(event, { ...fine.io, api: () => { throw new Error("reached the pull request lookup"); } }), /reached the pull request lookup/);
  });
  test("bootstrap-test 不需要档位", () => {
    const missing = authWorld("mn-bootstrap", [{ tier: "standard", cap: 2, extra: { "docs/tier.md": null } }]);
    actAs(MAINT);
    assert.throws(() => manual({ inputs: { mode: "bootstrap-test", ref: "a".repeat(40), pull_request: "7" } }, { ...missing.io, api: () => { throw new Error("reached the pull request lookup"); } }), /reached the pull request lookup/);
  });
});

// ───────── 高 3：核验清单绑定核验时的档位 ─────────

describe("recheckProduction：核验清单绑定核验时的档位，调档后要重新核验同一个迁移目标（第二轮审查高 3）", () => {
  const CHANGED = (from, to) => new RegExp("The tier changed from " + from + " \\(when the migration list was verified\\) to " + to + "; start the production migration again so the same migration target is verified under the current tier");
  test("排队期间 标准档 → 极简档：机器账号与维护者都被拒；清单是按标准档核验的，极简档要的是 main 上的单父合并提交，不能沿用", () => {
    const w = authWorld("pb-std-min", [{ tier: "standard", cap: 2 }, { tier: "minimal", cap: 2 }]);
    for (const actor of [MACHINE, MAINT]) {
      actAs(actor);
      assert.throws(() => recheckProduction(w.io, verifiedAt("standard")), CHANGED("standard", "minimal"), actor);
    }
    actAs(MACHINE);
    assert.deepEqual(recheckProduction(w.io, verifiedAt("minimal", w)), { actor: "machine", tier: "minimal", cap: 2 }, "按极简档重新核验的清单可以");
  });
  test("同一口径反向：极简档 → 标准档：同样拒绝；重新核验后通过", () => {
    const w = authWorld("pb-min-std", [{ tier: "minimal", cap: 2 }, { tier: "standard", cap: 2 }]);
    for (const actor of [MACHINE, MAINT]) {
      actAs(actor);
      assert.throws(() => recheckProduction(w.io, verifiedAt("minimal")), CHANGED("minimal", "standard"), actor);
    }
    actAs(MAINT);
    assert.equal(recheckProduction(w.io, verifiedAt("standard")).tier, "standard");
  });
  test("标准 ↔ 高保障也算调档：拒绝；档位没变时只更新上限，照常通过", () => {
    const w = authWorld("pb-std-high", [{ tier: "standard", cap: 2 }, { tier: "high", cap: 2 }]);
    actAs(MAINT);
    assert.throws(() => recheckProduction(w.io, verifiedAt("standard")), CHANGED("standard", "high"));
    const same = authWorld("pb-same", [{ tier: "standard", cap: 5 }, { tier: "standard", cap: 1 }]);
    actAs(MACHINE);
    assert.deepEqual(recheckProduction(same.io, verifiedAt("standard")), { actor: "machine", tier: "standard", cap: 1 });
  });
  test("没有记录、记录不是生产模式、档位不认识：拒绝，哪怕维护者触发、档位正常", () => {
    const w = authWorld("pb-norecord", [{ tier: "standard", cap: 2 }]);
    actAs(MAINT);
    for (const verified of [undefined, null, {}, "standard", { mode: "production" }, { mode: "production", tier: "mostly" }, { mode: "bootstrap-test", tier: null }, { mode: "bootstrap-test", tier: "standard" }]) {
      assert.throws(() => recheckProduction(w.io, verified), /does not record the tier it was verified under/, JSON.stringify(verified));
    }
  });
  test("manual() 把核验时用的档位写进 record；bootstrap-test 记 null（命令行据此写 verified-context.json，复核只收生产模式的记录）", () => {
    const w = authWorld("pb-record", [{ tier: "standard", cap: 2 }]);
    actAs(MAINT);
    const record = {};
    assert.throws(() => manual({ inputs: { mode: "production", ref: "a".repeat(40), pull_request: "7" } }, { ...w.io, api: () => { throw new Error("reached the pull request lookup"); } }, record), /reached the pull request lookup/);
    assert.deepEqual(record, { tier: "standard" });
    const boot = {};
    assert.throws(() => manual({ inputs: { mode: "bootstrap-test", ref: "a".repeat(40), pull_request: "7" } }, { ...w.io, api: () => { throw new Error("reached the pull request lookup"); } }, boot), /reached the pull request lookup/);
    assert.deepEqual(boot, { tier: null });
  });
  test("命令行 manual：写出的 verified-context.json 带档位、提交号与 PR 号（与迁移清单一起上传、一起下载）", () => {
    const w = authWorld("pb-cli-manual", [{ tier: "standard", cap: 2 }]);
    const event = { inputs: { mode: "production", ref: "a".repeat(40), pull_request: "7" } };
    writeFileSync(join(w.repo.dir, "event.json"), JSON.stringify(event));
    const got = spawnSync(process.execPath, [releaseScript, "manual"], {
      cwd: w.repo.dir, encoding: "utf8",
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GITHUB_EVENT_PATH: join(w.repo.dir, "event.json"), GITHUB_REPOSITORY: "acme/shop", MAINTAINER_GITHUB_LOGIN: MAINT, GITHUB_REF: "refs/heads/main", GITHUB_ACTOR: MAINT, GITHUB_TRIGGERING_ACTOR: MAINT },
    });
    // 没有 gh：查 PR 时失败，所以没有清单、也没有记录文件（核验没过就不留任何东西让后面的步骤用）。
    assert.equal(got.status, 1);
    assert.throws(() => readFileSync(join(w.repo.dir, "verified-context.json")), { code: "ENOENT" });
    assert.throws(() => readFileSync(join(w.repo.dir, "verified-releases.json")), { code: "ENOENT" });
  });
});

// ───────── 发布 PR 的生命周期：写入前按记录的 PR 编号与提交号重核（阶段 4 第三轮复审的高 / 阶段 5 报告高③） ─────────

describe("recheckProduction：写入前按 verified-context.json 记录的 PR 编号与提交号重新核对发布资格", () => {
  const CLOSED = /^Error: The release pull request was closed without being merged$/;
  const WRONG_HEAD = /^Error: Use the maintainer-reviewed integration release SHA$/;
  const NO_TARGET = /does not record the migration target \(SHA and pull request\)/;
  const asBoth = (check) => {
    for (const actor of [MAINT, MACHINE]) {
      actAs(actor);
      check(actor);
    }
  };

  test("两层档位：核验时是打开的发布 PR，复核时仍是打开、头仍是核验的提交：通过，并且只读了记录里的那一个 PR（对照）", () => {
    asBoth((actor) => {
      const w = authWorld("lc-open-" + actor, [{ tier: "standard", cap: 2 }]);
      assert.equal(recheckProduction(w.io, verifiedAt("standard")).tier, "standard");
      assert.deepEqual(w.calls, ["pulls/7"]);
    });
  });
  test("核验之后（等环境审批期间）PR 被关闭、没有合并：维护者与机器账号都被拒；同一夹具改回 open 通过", () => {
    asBoth((actor) => {
      const w = authWorld("lc-closed-" + actor, [{ tier: "standard", cap: 2 }]);
      w.pr.state = "closed";
      assert.throws(() => recheckProduction(w.io, verifiedAt("standard")), CLOSED, actor);
      w.pr.state = "open";
      assert.equal(recheckProduction(w.io, verifiedAt("standard")).tier, "standard", actor);
    });
  });
  test("核验之后发布头换了（强制推送）、PR 改了目标分支、换成别的仓库的头：拒绝", () => {
    asBoth((actor) => {
      const w = authWorld("lc-moved-" + actor, [{ tier: "standard", cap: 2 }]);
      w.pr.head.sha = "b".repeat(40);
      assert.throws(() => recheckProduction(w.io, verifiedAt("standard")), WRONG_HEAD, actor + " head");
      w.pr.head.sha = "a".repeat(40);
      w.pr.base.ref = "release";
      assert.throws(() => recheckProduction(w.io, verifiedAt("standard")), /Select the in-repository pull request targeting main/, actor + " base");
      w.pr.base.ref = "main";
      w.pr.head.repo.full_name = "someone/fork";
      assert.throws(() => recheckProduction(w.io, verifiedAt("standard")), /Select the in-repository pull request targeting main/, actor + " fork");
      w.pr.head.repo.full_name = REPO_NAME;
      w.pr.head.ref = "feature";
      assert.throws(() => recheckProduction(w.io, verifiedAt("standard")), WRONG_HEAD, actor + " branch");
    });
  });
  // 两层档位的发布合并：真实的两父合并提交，第一父是 main 的头，第二父是核验的发布头（integration 的头，不在 main 上）。world.head 就是记录里的 ref。
  function mergedTwoLayer(name, tier) {
    const w = authWorld(name, [{ tier, cap: 2 }, { tier, cap: 2 }]);
    const head = w.repo.squashOnto(w.commits[0], { "release.txt": "release head\n" }, "release head");
    const merge = w.repo.mergeCommit("main", head, "release merge");
    Object.assign(w.pr, { state: "closed", merged_at: "2026-01-03T00:00:00Z", merge_commit_sha: merge });
    w.pr.head.sha = head;
    return { w, head, merge, verified: { ...verifiedAt(tier), ref: head } };
  }
  const SECOND_PARENT = /Use the merged release head: a two-parent merge commit whose second parent is the verified integration release head/;
  test("等待期间按预期合并（两父合并提交，第二父是核验的发布头，在 main 的第一父链上）：标准档维护者与机器账号、高保障档维护者通过（对照）", () => {
    asBoth((actor) => {
      const { w, verified } = mergedTwoLayer("lc-merged-" + actor, "standard");
      assert.equal(recheckProduction(w.io, verified).tier, "standard", actor);
    });
    actAs(MAINT);
    const high = mergedTwoLayer("lc-merged-high", "high");
    assert.equal(recheckProduction(high.w.io, high.verified).tier, "high");
  });
  test("等待期间合并成了单父提交（squash、rebase 的形状，合并提交就是发布头也一样）：标准档、高保障档的复核都拒绝；这个提交在第一父链上并不让它通过", () => {
    for (const [tier, actors] of [["standard", [MAINT, MACHINE]], ["high", [MAINT]]]) {
      for (const actor of actors) {
        actAs(actor);
        const { w, verified } = mergedTwoLayer("lc-single-" + tier + "-" + actor, tier);
        // 单父的 main 提交：较早的提交（第一个提交）、新造的一个；再有一个单父提交正好就是记录的 ref（发布头本身 fast-forward 进 main）。
        w.pr.merge_commit_sha = w.commits[0];
        assert.throws(() => recheckProduction(w.io, verified), SECOND_PARENT, tier + " " + actor + " 较早的单父提交");
        w.pr.merge_commit_sha = w.repo.commit({ "squashed.txt": "s\n" }, "squash merge", "main");
        assert.throws(() => recheckProduction(w.io, verified), SECOND_PARENT, tier + " " + actor + " 单父的新提交");
        const ff = w.repo.commit({ "ff.txt": "f\n" }, "fast-forwarded release head", "main");
        w.pr.head.sha = ff;
        w.pr.merge_commit_sha = ff;
        assert.throws(() => recheckProduction(w.io, { ...verified, ref: ff }), SECOND_PARENT, tier + " " + actor + " 合并提交就是发布头");
      }
    }
  });
  test("等待期间合并成了两父提交但第二父不是核验的发布头：拒绝；第二父是第一父（或另一个头）也一样", () => {
    asBoth((actor) => {
      const { w, head, verified } = mergedTwoLayer("lc-other-second-" + actor, "standard");
      const other = w.repo.squashOnto(w.commits[0], { "other.txt": "other head\n" }, "another head");
      w.pr.merge_commit_sha = w.repo.mergeCommit("main", other, "merge of another head");
      assert.throws(() => recheckProduction(w.io, verified), SECOND_PARENT, actor + " 别的头");
      // 记录的发布头是第一父（反着合，other 在前、核验的头在后）：PR 头与记录一致、合并提交在第一父链上，但第二父不是记录的发布头。
      const reversed = w.repo.mergeCommit(other, head, "reversed merge");
      w.repo.branch("main", reversed);
      w.pr.merge_commit_sha = reversed;
      w.pr.head.sha = other;
      assert.throws(() => recheckProduction(w.io, { ...verified, ref: other }), SECOND_PARENT, actor + " 记录的发布头是第一父");
    });
  });
  test("合并提交不在 main 的第一父链上、缺合并提交号、不是完整提交号：拒绝（先于父关系的核对）", () => {
    asBoth((actor) => {
      const { w, verified } = mergedTwoLayer("lc-off-chain-" + actor, "standard");
      w.pr.merge_commit_sha = w.repo.squashOnto(w.commits[0], { "x.txt": "x\n" }, "elsewhere");
      assert.throws(() => recheckProduction(w.io, verified), /The merged pull request must be on the main first-parent chain/, actor + " 不在链上");
      for (const bad of [null, undefined, "abc", "z".repeat(40)]) {
        w.pr.merge_commit_sha = bad;
        assert.throws(() => recheckProduction(w.io, verified), /must be on the main first-parent chain/, actor + " " + String(bad));
      }
    });
  });
  test("极简档：已合并、合并提交就是记录的提交且在 main 第一父链上：通过；没有合并（merged_at 为空，PR 被关闭）、合并提交不是记录的提交、不在第一父链上：拒绝", () => {
    asBoth((actor) => {
      const w = authWorld("lc-minimal-" + actor, [{ tier: "minimal", cap: 2 }, { tier: "minimal", cap: 2 }]);
      assert.equal(recheckProduction(w.io, verifiedAt("minimal", w)).tier, "minimal", actor);
      const merged = { ...w.pr };
      Object.assign(w.pr, { state: "closed", merged_at: null, merge_commit_sha: null });
      assert.throws(() => recheckProduction(w.io, verifiedAt("minimal", w)), /merge commit of the directly merged pull request/, actor + " 未合并");
      Object.assign(w.pr, merged, { merge_commit_sha: w.commits[0] });
      assert.throws(() => recheckProduction(w.io, verifiedAt("minimal", w)), /merge commit of the directly merged pull request/, actor + " 不是记录的提交");
      const off = w.repo.squashOnto(w.commits[0], { "x.txt": "x\n" }, "elsewhere");
      Object.assign(w.pr, { merge_commit_sha: off });
      assert.throws(() => recheckProduction(w.io, { ...verifiedAt("minimal"), ref: off }), /must be on the main first-parent chain/, actor + " 不在链上");
    });
  });
  test("记录里没有迁移目标（缺 ref、缺 pull_request、不是完整提交号、PR 编号不是正整数字符串）：拒绝，哪怕维护者触发、档位正常；一次也没读 PR", () => {
    actAs(MAINT);
    const w = authWorld("lc-norecord", [{ tier: "standard", cap: 2 }]);
    const good = verifiedAt("standard");
    const { ref, ...withoutRef } = good;
    const { pull_request: omitted, ...withoutPr } = good;
    for (const verified of [
      withoutRef, withoutPr, { ...good, ref: "abc" }, { ...good, ref: "A".repeat(40) }, { ...good, ref: 7 }, { ...good, pull_request: "0" }, { ...good, pull_request: "07" },
      { ...good, pull_request: 7 }, { ...good, pull_request: "7/reviews" }, { ...good, pull_request: "" },
    ]) {
      assert.throws(() => recheckProduction(w.io, verified), NO_TARGET, JSON.stringify(verified));
    }
    assert.deepEqual(w.calls, []);
  });
  test("读 PR 失败（接口不可用）：拒绝，不当成放行；账号不合格时先按账号拒绝、不去读 PR", () => {
    actAs(MAINT);
    const w = authWorld("lc-api-down", [{ tier: "standard", cap: 2 }]);
    const down = { ...w.io, api: () => { throw new Error("gh api failed"); } };
    assert.throws(() => recheckProduction(down, verifiedAt("standard")), /gh api failed/);
    actAs("someone-else");
    assert.throws(() => recheckProduction(w.io, verifiedAt("standard")), /does not let this account/);
    assert.deepEqual(w.calls, []);
  });
});

// ───────── 中 4：取不到 main 时，授权入口一律拒绝 ─────────

describe("manual() 的生产初验在取不到 main 时拒绝，不用缓存的 origin/main（第二轮审查中 4）", () => {
  const event = { inputs: { mode: "production", ref: "a".repeat(40), pull_request: "7" } };
  const prLookup = (w) => ({ ...w.io, api: () => { throw new Error("reached the pull request lookup"); } });
  test("本地缓存的 origin/main 是标准档、远端取不到：机器账号与维护者都被拒，没走到 PR 查询；取得到时越过这一关（走到 PR 查询）", () => {
    for (const actor of [MACHINE, MAINT]) {
      const offline = authWorld("mf-offline-" + (actor === MACHINE ? "machine" : "maint"), [{ tier: "standard", cap: 2 }], { origin: false });
      assert.match(offline.repo.git("show", "refs/remotes/origin/main:docs/tier.md"), /tier: standard/, "前提：缓存里有标准档");
      actAs(actor);
      assert.throws(() => manual(event, prLookup(offline)), /^Error: Cannot fetch the current main to check the tier$/, actor);
      const online = authWorld("mf-online-" + (actor === MACHINE ? "machine" : "maint"), [{ tier: "standard", cap: 2 }]);
      assert.throws(() => manual(event, prLookup(online)), /reached the pull request lookup/, actor);
    }
  });
  test("bootstrap-test 不读档位（维护者专用入口），取不到 main 也照常走到 PR 查询", () => {
    const offline = authWorld("mf-bootstrap", [{ tier: "standard", cap: 2 }], { origin: false });
    actAs(MAINT);
    assert.throws(() => manual({ inputs: { mode: "bootstrap-test", ref: "a".repeat(40), pull_request: "7" } }, prLookup(offline)), /reached the pull request lookup/);
  });
});

// ───────── 中 9：取 main 的 fetch 带只读令牌（私有仓库） ─────────

describe("readOnlyFetchConfig：取 main 的 fetch 带这次运行的只读令牌，只作为这条命令的 -c 配置、不落盘（第二轮审查中 9）", () => {
  test("有 GH_TOKEN：返回 -c http.<服务器>/.extraheader=AUTHORIZATION: basic <x-access-token:令牌 的 base64>；没有：空；服务器地址取 GITHUB_SERVER_URL（去掉末尾斜杠）", () => {
    const basic = (token) => "AUTHORIZATION: basic " + Buffer.from("x-access-token:" + token).toString("base64");
    assert.deepEqual(readOnlyFetchConfig({ GH_TOKEN: "t0k" }), ["-c", "http.https://github.com/.extraheader=" + basic("t0k")]);
    assert.deepEqual(readOnlyFetchConfig({ GH_TOKEN: "t0k", GITHUB_SERVER_URL: "https://git.example.test//" }), ["-c", "http.https://git.example.test/.extraheader=" + basic("t0k")]);
    assert.deepEqual(readOnlyFetchConfig({}), []);
    assert.deepEqual(readOnlyFetchConfig({ GH_TOKEN: "" }), []);
  });
  test("取 main 的那一条 git fetch 带着这个配置（-c 在 fetch 之前），别的 git 命令不带；没有令牌就不带", () => {
    const w = authWorld("tk-fetch", [{ tier: "standard", cap: 2 }]);
    const seen = [];
    const io = { ...w.io, git: (...args) => { seen.push(args); return w.io.git(...args); } };
    actAs(MAINT);
    process.env.GH_TOKEN = "t0k";
    try {
      recheckProduction(io, verifiedAt("standard"));
    } finally {
      delete process.env.GH_TOKEN;
    }
    const fetches = seen.filter((args) => args.includes("fetch"));
    assert.equal(fetches.length, 1);
    assert.deepEqual(fetches[0].slice(0, 2), ["-c", "http.https://github.com/.extraheader=AUTHORIZATION: basic " + Buffer.from("x-access-token:t0k").toString("base64")]);
    assert.equal(fetches[0][2], "fetch");
    assert.ok(seen.filter((args) => !args.includes("fetch")).every((args) => args[0] !== "-c"), "别的命令不带令牌配置");
    seen.length = 0;
    recheckProduction(io, verifiedAt("standard"));
    assert.equal(seen.find((args) => args.includes("fetch"))[0], "fetch", "没有令牌：原样 fetch");
  });
});
