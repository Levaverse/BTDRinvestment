// 1.7b-2 改名：迁移与种子的目录从 supabase/ 换成 db/（M7A-D03）。本文件只验"名字跟着换、旧名不再被认"，不验迁移本身的规则（那些在 safe-migration、destructive、classes 等用例里）。
// 每一条判定都成对：新路径被认、旧路径不被认。旧的 supabase/ 现在只是普通路径：迁移脚本不读它，守卫把它当越界文件，类别表不把它认作迁移。
// 迁移目录只有一处定义（change-classes.mjs 的 MIGRATIONS_DIR），其余文件从它派生或导入；下面最后一组读原件文本，核对没有哪个新文件漏改成旧字面量。
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { verifyModules } from "../../../.ai/bin/batch-state.mjs";
import { MIGRATIONS_DIR, STRICT_REVIEW_PATHS, classify, requiresStrictReview, strictReviewTriggers } from "../change-classes.mjs";
import { checkChanges } from "../guard.mjs";
import { SEED_FILE, collectBatches } from "../migrate-schema.mjs";
import { countNewMigrations } from "../tier.mjs";
import { createRepo } from "./helpers/fake-repo.mjs";

const scriptsDir = fileURLToPath(new URL("..", import.meta.url));
const githubDir = join(scriptsDir, "..");
const protectedText = readFileSync(join(githubDir, "protected-paths.txt"), "utf8");
const protectedLines = protectedText.split(/\r?\n/).filter(Boolean);
const protectedRules = protectedLines.map((line) => new RegExp(line));
const isProtected = (path) => protectedRules.some((rule) => rule.test(path));

const OLD_MIGRATION = "supabase/migrations/20260101000001_foundation_extra.sql";
const NEW_MIGRATION = "db/migrations/20260101000000_foundation_schema.sql";

function inCwd(dir, action) {
  const before = process.cwd();
  process.chdir(dir);
  try {
    return action();
  } finally {
    process.chdir(before);
  }
}

describe("常量：唯一定义处与它的消费方", () => {
  test("MIGRATIONS_DIR 是 db/migrations/，SEED_FILE 是 db/seed.sql", () => {
    assert.equal(MIGRATIONS_DIR, "db/migrations/");
    assert.equal(SEED_FILE, "db/seed.sql");
  });
  test("更严审查路径表里的破坏性迁移那一项由 MIGRATIONS_DIR 拼出，且文件名规则没变", () => {
    assert.equal(STRICT_REVIEW_PATHS.at(-1), MIGRATIONS_DIR + "*_destructive_*.sql");
    assert.equal(STRICT_REVIEW_PATHS.at(-1), "db/migrations/*_destructive_*.sql");
    assert.ok(!STRICT_REVIEW_PATHS.some((pattern) => pattern.includes("supabase")));
  });
});

describe("迁移收集：collectBatches 只收 db/migrations/ 下的文件", () => {
  const repos = [];
  after(() => repos.forEach((repo) => repo.dispose()));
  test("第一个提交同时有两个目录：只收 db/ 下的那个", () => {
    const repo = createRepo("rename-collect-a");
    repos.push(repo);
    const sha = repo.commit({
      [NEW_MIGRATION]: "create table t (id int);\n",
      [OLD_MIGRATION]: "create table u (id int);\n",
    }, "base");
    const batches = inCwd(repo.dir, () => collectBatches([{ sha, owner: "foundation" }]));
    assert.equal(batches.length, 1);
    assert.deepEqual(batches[0].files.map((file) => file.name), ["20260101000000_foundation_schema.sql"]);
    assert.equal(batches[0].files[0].bootstrap, true);
  });
  test("只有旧目录里的地基迁移：认不出引导迁移，直接拒绝（旧路径不被当作迁移）", () => {
    const repo = createRepo("rename-collect-b");
    repos.push(repo);
    const sha = repo.commit({ "supabase/migrations/20260101000000_foundation_schema.sql": "create table t (id int);\n" }, "base");
    assert.throws(() => inCwd(repo.dir, () => collectBatches([{ sha, owner: "foundation" }])), /Expected the initial foundation migration/);
  });
  test("后续批次只往旧目录加文件：不进批次，也不报错（迁移脚本不读它）", () => {
    const repo = createRepo("rename-collect-c");
    repos.push(repo);
    const first = repo.commit({ [NEW_MIGRATION]: "create table t (id int);\n" }, "base");
    const second = repo.commit({ "supabase/migrations/20260102000000_shop_add.sql": "create table s (id int);\n" }, "later");
    const added = repo.commit({ "db/migrations/20260103000000_shop_more.sql": "create table m (id int);\n" }, "newer");
    const batches = inCwd(repo.dir, () => collectBatches([{ sha: first, owner: "foundation" }, { sha: second, owner: "shop" }, { sha: added, owner: "shop" }]));
    assert.deepEqual(batches.map((batch) => batch.files.map((file) => file.name)), [
      ["20260101000000_foundation_schema.sql"], [], ["20260103000000_shop_more.sql"],
    ]);
  });
});

describe("tier.mjs 的 countNewMigrations 只数 db/migrations/ 下新增的文件", () => {
  const repos = [];
  after(() => repos.forEach((repo) => repo.dispose()));
  test("两个提交之间新增一个 db/migrations/ 文件与一个 supabase/migrations/ 文件：返回 1", () => {
    const repo = createRepo("rename-count");
    repos.push(repo);
    const base = repo.commit({ [NEW_MIGRATION]: "create table t (id int);\n" }, "base");
    const head = repo.commit({
      "db/migrations/20260102000000_shop_add.sql": "create table a (id int);\n",
      "supabase/migrations/20260103000000_shop_old.sql": "create table b (id int);\n",
    }, "head");
    const io = { git: (...args) => repo.git(...args).trim() };
    assert.equal(countNewMigrations(base, head, io), 1);
  });
  test("只加旧目录的文件：返回 0", () => {
    const repo = createRepo("rename-count-old");
    repos.push(repo);
    const base = repo.commit({ [NEW_MIGRATION]: "create table t (id int);\n" }, "base");
    const head = repo.commit({ "supabase/migrations/20260103000000_shop_old.sql": "create table b (id int);\n" }, "head");
    assert.equal(countNewMigrations(base, head, { git: (...args) => repo.git(...args).trim() }), 0);
  });
});

describe("受保护清单：db/ 受保护，旧的 supabase/ 只是普通路径", () => {
  test("清单文件里有 ^db/ 与 ^src/lib/db/ 两行，已没有 supabase 字样（就地改名，没有追加）", () => {
    assert.ok(protectedLines.includes("^db/"));
    assert.ok(protectedLines.includes("^src/lib/db/"));
    assert.ok(!/supabase/i.test(protectedText));
  });
  test("db/seed.sql 与 db/ 下的迁移、其他文件受保护", () => {
    for (const path of ["db/seed.sql", NEW_MIGRATION, "db/config.toml", "src/lib/db/admin.ts"]) assert.equal(isProtected(path), true, path);
  });
  test("supabase/seed.sql 与 supabase/ 下的迁移不再受保护", () => {
    for (const path of ["supabase/seed.sql", OLD_MIGRATION, "supabase/config.toml"]) assert.equal(isProtected(path), false, path);
  });
});

describe("更严审查：破坏性迁移的文件名规则跟着新路径走", () => {
  test("db/migrations/ 下的破坏性迁移要更严审查，普通迁移不要，旧目录下的同名文件不要", () => {
    assert.equal(requiresStrictReview(["db/migrations/20260101000002_shop_destructive_drop_note.sql"]), true);
    assert.equal(requiresStrictReview(["db/migrations/20260101000003_shop_add_note.sql"]), false);
    assert.equal(requiresStrictReview(["supabase/migrations/20260101000002_shop_destructive_drop_note.sql"]), false);
    assert.deepEqual(strictReviewTriggers(["db/migrations/20260101000002_shop_destructive_drop_note.sql", "db/seed.sql"]), ["db/migrations/20260101000002_shop_destructive_drop_note.sql"]);
  });
});

describe("守卫与类别表：新路径的板块迁移被认，旧路径的被当作越界文件、不当作迁移", () => {
  const modules = verifyModules([
    { id: "foundation", dependsOn: [], writablePaths: ["src/lib/**"] },
    { id: "shop", dependsOn: ["foundation"], writablePaths: ["src/features/shop/**", "db/migrations/*_shop_*.sql"] },
  ]);
  const flags = () => new Map([["foundation.json", '{"delivered":true}'], ["shop.json", '{"delivered":false}']]);
  const file = (path) => ({ path, status: "A", mode: "100644" });
  const guard = (changes) => checkChanges({
    changes, protectedPaths: protectedRules, baseBranch: "integration", headBranch: "module/shop", delivered: true, modules,
    baseFlags: flags(), headFlags: flags(), timestamps: new Set(),
  });
  const NEWNAME = "db/migrations/20260102030405_shop_add.sql";
  const OLDNAME = "supabase/migrations/20260102030405_shop_add.sql";
  test("守卫：板块新增 db/migrations/ 下自己的迁移通过", () => {
    assert.doesNotThrow(() => guard([file(NEWNAME)]));
  });
  test("守卫：同样的文件放在 supabase/migrations/ 下被拒，提示撤回这个越界文件", () => {
    assert.throws(() => guard([file(OLDNAME)]), { message: "撤回越界文件；共有修订请写入 PR 的需要地基变更一节：" + OLDNAME });
  });
  test("守卫：旧目录下的文件即使夹在合法迁移旁边也被拒", () => {
    assert.throws(() => guard([file(NEWNAME), file(OLDNAME)]), /撤回越界文件/);
  });
  const facts = (path) => ({
    phase: "pr", baseBranch: "integration", headBranch: "fix/foundation-5", sameRepo: true, changes: [{ path, status: "A", oldMode: "000000", newMode: "100644" }],
    parents: ["a".repeat(40)], modules, delivered: true, mergedBy: "maintainer", mergedByAuthorized: true, prNumber: 7, headSha: "b".repeat(40),
    resultTree: "c".repeat(40), existingTimestamps: new Set(["20260101000000"]),
  });
  test("守卫：板块在 db/migrations/ 下的文件名不合规照旧被拒（迁移规则跟着新目录走）", () => {
    assert.throws(() => guard([file("db/migrations/notes.sql")]), { message: "只追加本板块唯一 UTC 时间戳的迁移：db/migrations/notes.sql" });
  });
  test("类别表：fix/foundation-n 追加地基迁移只认 db/migrations/", () => {
    assert.equal(classify(facts("db/migrations/20260103000000_foundation_more.sql")).classId, "foundation-migration");
    assert.notEqual(classify(facts("supabase/migrations/20260103000000_foundation_more.sql")).classId, "foundation-migration");
  });
});

describe("没有漏改：脚本、工作流、清单的原件里不再有旧的迁移与种子路径", () => {
  const read = (...parts) => readFileSync(join(githubDir, ...parts), "utf8");
  const scriptFiles = readdirSync(scriptsDir).filter((name) => /\.(mjs|sql|sh)$/.test(name));
  test("scripts/ 下非测试的脚本没有 supabase/ 字面量", () => {
    assert.ok(scriptFiles.length >= 15);
    for (const name of scriptFiles) assert.ok(!/supabase\//i.test(read("scripts", name)), name);
  });
  test(".ai/bin 下的脚本没有 supabase/ 字面量", () => {
    const aiBin = join(githubDir, "..", ".ai", "bin");
    for (const name of readdirSync(aiBin).filter((entry) => /\.(mjs|sh|py)$/.test(entry))) {
      assert.ok(!/supabase\//i.test(readFileSync(join(aiBin, name), "utf8")), name);
    }
  });
  test("工作流里 supabase/ 只剩类型生成命令行那一处 supabase/setup-cli", () => {
    for (const name of readdirSync(join(githubDir, "workflows")).filter((entry) => entry.endsWith(".yml"))) {
      const text = read("workflows", name).split("supabase/setup-cli@v1").join("");
      assert.ok(!/supabase\//i.test(text), name);
    }
  });
});
