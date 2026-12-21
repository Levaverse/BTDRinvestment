import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { posix, join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { verifyModules } from "../../../.ai/bin/batch-state.mjs";
import { checkChanges } from "../guard.mjs";
import { checkPathPattern, matchesPathPattern, sharedEntry } from "../path-pattern.mjs";

const scriptsDir = fileURLToPath(new URL("..", import.meta.url));
const cliPath = join(scriptsDir, "path-pattern.mjs");

// ---- 匹配语义：表驱动正例与反例 ----

const positives = [
  ["src/app/[region]/contact/page.tsx", "src/app/[region]/contact/**"],
  ["src/app/[region]/contact/a/b/c.tsx", "src/app/[region]/contact/**"],
  ["src/app/[region]/(legal)/terms/page.tsx", "src/app/[region]/(legal)/**"],
  ["src/app/[region]/page.tsx", "src/app/[region]/page.tsx"],
  ["src/app/[...slug]/page.tsx", "src/app/[...slug]/**"],
  ["src/app/[[...slug]]/page.tsx", "src/app/[[...slug]]/**"],
  ["src/app/@modal/(.)photo/[id]/page.tsx", "src/app/@modal/(.)photo/[id]/**"],
  ["src/app/(..)x/page.tsx", "src/app/(..)x/**"],
  ["db/migrations/20260101000000_storefront_add.sql", "db/migrations/*_storefront_*.sql"],
  ["src/a.ts", "src/**/a.ts"],
  ["src/y/a.ts", "src/**/a.ts"],
  ["src/x/y/z/a.ts", "src/**/a.ts"],
  ["a/b", "a/**/b"],
  ["a/x/y/b", "a/**/b"],
  ["src/x/a.ts", "src/x/*.ts"],
  ["src/x/.env", "src/x/.*"],
  ["src/features/storefront/index.ts", "src/features/storefront/**"],
  ["docs/decisions/storefront.md", "docs/decisions/storefront.md"],
  ["src/app/a?/page.tsx", "src/app/a?/page.tsx"],
  ["src/app/{a,b}/page.tsx", "src/app/{a,b}/**"],
  ["src/app/!x/page.tsx", "src/app/!x/**"],
  ["src/app/+x/page.tsx", "src/app/+x/**"],
];

const negatives = [
  // 旧实现把 [region] 当字符类，会误放行 r、e、g、i、o、n 之一的单字母目录
  ["src/app/r/contact/page.tsx", "src/app/[region]/contact/**"],
  ["src/app/e/contact/page.tsx", "src/app/[region]/contact/**"],
  ["src/app/[region]/contactx/page.tsx", "src/app/[region]/contact/**"],
  ["src/app/[region]/contact", "src/app/[region]/contact/**"],
  ["src/app/legal/terms/page.tsx", "src/app/(legal)/**"],
  ["src/app/a/page.tsx", "src/app/{a,b}/**"],
  ["src/app/b/page.tsx", "src/app/{a,b}/**"],
  ["src/app/a1/page.tsx", "src/app/a?/**"],
  ["src/app/a/x", "src/app/@(a|b)/**"],
  ["src/app/x/page.tsx", "src/app/[!a]/**"],
  ["src/app/a/page.tsx", "src/app/[[...slug]]/**"],
  ["src/x", "src/x/**"],
  ["src/x/.env", "src/x/*"],
  ["src/x/.env", "src/x/**"],
  ["src/x/a/.env", "src/x/**"],
  ["src/x/a/b.ts", "src/x/*"],
  ["src/.x/a.ts", "src/**/a.ts"],
  ["src/x/.a.ts", "src/x/*.ts"],
  ["a/.x/b", "a/**/b"],
  ["a", "a/**"],
  ["a/b/c", "a/*"],
  ["src/x/y.ts", "src/x/*.tsx"],
  ["src/x/", "src/x/*"],
];

describe("matchesPathPattern 正反例", () => {
  for (const [path, pattern] of positives) {
    test("匹配 " + path + " ← " + pattern, () => assert.equal(matchesPathPattern(path, pattern), true));
  }
  for (const [path, pattern] of negatives) {
    test("不匹配 " + path + " ← " + pattern, () => assert.equal(matchesPathPattern(path, pattern), false));
  }
});

// ---- 差分测试：合法且语义未变的输入上，新旧实现结论一致 ----

// 改动前的 inScope 原样复制，旧的 glob 匹配函数改用 path.posix 版（本机 Windows、CI Linux，必须是 POSIX 语义）。
// 函数名用拼接取得，避免本文件自己命中"守卫脚本不得再用旧匹配函数"的字符串检查。
const posixGlob = posix["matches" + "Glob"];
const oldInScope = (path, paths) => paths.some((pattern) => path === pattern ||
  (pattern.includes("*") && posixGlob(path, pattern)));

function seededRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("差分测试：与旧 inScope 在合法输入上一致", () => {
  const words = ["src", "app", "a", "b", "ab", "x", "y", "a.ts", "b.ts", "x-y", "m_n", "v1", "docs", "z9", "a_b-c.d"];
  const wildcards = ["*", "**", "a*", "*b", "*.ts", "a*b", "*a*", "x*y", "*-*", "a*.ts", "*1"];
  const fillers = ["", "a", "b", "xy", "1", "-", "q.ts"];
  const random = seededRandom(20261213);
  const pick = (list) => list[Math.floor(random() * list.length)];

  function makePattern() {
    const count = 1 + Math.floor(random() * 4);
    return Array.from({ length: count }, () => (random() < 0.35 ? pick(words) : pick(wildcards))).join("/");
  }

  function instantiate(pattern) {
    const names = [];
    for (const part of pattern.split("/")) {
      if (part === "**") {
        for (let i = Math.floor(random() * 3); i > 0; i--) names.push(pick(words));
      } else {
        const name = part.replace(/\*/g, () => pick(fillers));
        names.push(name === "" ? "a" : name.startsWith(".") ? "a" + name : name);
      }
    }
    if (names.length === 0) names.push(pick(words));
    return names.join("/");
  }

  function makePath(pattern) {
    if (random() < 0.7) return instantiate(pattern);
    const count = 1 + Math.floor(random() * 5);
    return Array.from({ length: count }, () => pick(words)).join("/");
  }

  test("固定种子生成 3000 组，真匹配与不匹配各不少于 300 组", () => {
    let matched = 0;
    let unmatched = 0;
    for (let i = 0; i < 3000; i++) {
      const pattern = makePattern();
      const path = makePath(pattern);
      assert.equal(checkPathPattern(pattern), null, pattern);
      const expected = oldInScope(path, [pattern]);
      assert.equal(matchesPathPattern(path, pattern), expected, "path=" + path + " pattern=" + pattern);
      if (expected) matched += 1;
      else unmatched += 1;
    }
    assert.ok(matched >= 300, "真匹配只有 " + matched);
    assert.ok(unmatched >= 300, "不匹配只有 " + unmatched);
  });
});

describe("有意改变的语义（不进差分）", () => {
  test("括号类字符按字面", () => {
    assert.equal(posixGlob("src/app/[region]/contact/page.tsx", "src/app/[region]/contact/**"), false, "旧实现误拒");
    assert.equal(matchesPathPattern("src/app/[region]/contact/page.tsx", "src/app/[region]/contact/**"), true);
    assert.equal(posixGlob("src/app/r/contact/page.tsx", "src/app/[region]/contact/**"), true, "旧实现误放行");
    assert.equal(matchesPathPattern("src/app/r/contact/page.tsx", "src/app/[region]/contact/**"), false);
  });
  test("点开头的段：* 与 ** 不匹配，模式段以字面 . 开头才匹配", () => {
    assert.equal(matchesPathPattern("src/x/.env", "src/x/*"), false);
    assert.equal(matchesPathPattern("src/x/.env", "src/x/**"), false);
    assert.equal(matchesPathPattern("src/x/.env", "src/x/.env*"), true);
    assert.equal(matchesPathPattern("src/x/.env", "src/x/.*"), true);
  });
  test("a/** 不匹配 a；a/**/b 匹配零层与多层", () => {
    assert.equal(matchesPathPattern("a", "a/**"), false);
    assert.equal(matchesPathPattern("a/b", "a/**"), true);
    assert.equal(matchesPathPattern("a/b", "a/**/b"), true);
    assert.equal(matchesPathPattern("a/x/y/b", "a/**/b"), true);
  });
  test("路径里的 .. 段与空段不会被通配吞掉", () => {
    assert.equal(matchesPathPattern("src/../secret", "src/**"), false);
    assert.equal(matchesPathPattern("src/x/../../secret", "src/**/secret"), false);
    assert.equal(matchesPathPattern("src//x", "src/**"), false);
  });
});

// ---- checkPathPattern ----

describe("checkPathPattern", () => {
  const good = [
    "src/features/storefront/**",
    "src/app/[region]/(legal)/**",
    "src/app/@modal/(.)photo/[id]/page.tsx",
    "src/**/a.ts",
    "db/migrations/*_storefront_*.sql",
    "docs/decisions/storefront.md",
    "**",
    "*",
    "a.b/c",
  ];
  const bad = ["", "a//b", "/a", "a/", ".", "./a", "a/./b", "..", "a/../b", "a\\b", "a**", "**.ts", "a/**b/c", "a/b**", "***", "a/**/**x"];

  for (const pattern of good) test("接受 " + JSON.stringify(pattern), () => assert.equal(checkPathPattern(pattern), null));
  for (const pattern of bad) {
    test("拒绝 " + JSON.stringify(pattern), () => {
      const reason = checkPathPattern(pattern);
      assert.equal(typeof reason, "string");
      assert.ok(reason.length > 0);
    });
  }
  test("非字符串被拒绝", () => {
    assert.equal(typeof checkPathPattern(undefined), "string");
    assert.equal(typeof checkPathPattern(1), "string");
  });
});

// ---- 守卫 checkChanges ----

describe("guard.checkChanges 用 [region]、(legal) 路径", () => {
  const modules = verifyModules([
    { id: "foundation", dependsOn: [], writablePaths: ["src/lib/**"] },
    {
      id: "storefront",
      dependsOn: ["foundation"],
      writablePaths: [
        "src/app/[region]/page.tsx",
        "src/app/[region]/products/**",
        "src/app/[region]/(legal)/**",
        "src/app/[region]/contact/**",
        "db/migrations/*_storefront_*.sql",
      ],
    },
  ]);
  const flags = () => new Map([
    ["foundation.json", '{"delivered":true}'],
    ["storefront.json", '{"delivered":false}'],
  ]);
  const protectedPaths = readFileSync(join(scriptsDir, "..", "protected-paths.txt"), "utf8")
    .split(/\r?\n/).filter(Boolean).map((line) => new RegExp(line));

  const run = (path, mods = modules) => checkChanges({
    changes: [{ path, mode: "100644", status: "A" }],
    protectedPaths,
    baseBranch: "integration",
    headBranch: "module/storefront",
    delivered: true,
    modules: mods,
    baseFlags: flags(),
    headFlags: flags(),
    timestamps: new Set(),
  });

  for (const path of [
    "src/app/[region]/contact/page.tsx",
    "src/app/[region]/(legal)/privacy/page.tsx",
    "src/app/[region]/products/[id]/page.tsx",
    "src/app/[region]/page.tsx",
    "db/migrations/20260101000000_storefront_init.sql",
  ]) {
    test("通过 " + path, () => assert.doesNotThrow(() => run(path)));
  }

  for (const path of [
    "src/app/r/contact/page.tsx",
    "src/app/e/contact/page.tsx",
    "src/app/[region]/contactx/page.tsx",
    "src/app/legal/terms/page.tsx",
  ]) {
    test("拒绝 " + path, () => assert.throws(() => run(path), /撤回越界文件/));
  }

  test("可写路径写法不支持时拒绝", () => {
    const broken = verifyModules([
      { id: "foundation", dependsOn: [], writablePaths: ["src/lib/**"] },
      { id: "storefront", dependsOn: ["foundation"], writablePaths: ["src/app//x/**", "src/features/storefront/**"] },
    ]);
    assert.throws(() => run("src/features/storefront/a.ts", broken), /可写路径写法不支持：src\/app\/\/x\/\*\*/);
    const adjacent = verifyModules([
      { id: "foundation", dependsOn: [], writablePaths: ["src/lib/**"] },
      { id: "storefront", dependsOn: ["foundation"], writablePaths: ["src/features/storefront/a**"] },
    ]);
    assert.throws(() => run("src/features/storefront/ab", adjacent), /可写路径写法不支持/);
  });

  test("共享入口仍按完整文件名精确归属", () => {
    const shared = verifyModules([
      { id: "foundation", dependsOn: [], writablePaths: ["src/lib/**"] },
      { id: "storefront", dependsOn: ["foundation"], writablePaths: ["src/app/page.tsx"] },
    ]);
    assert.doesNotThrow(() => run("src/app/page.tsx", shared));
    const wildcardOnly = verifyModules([
      { id: "foundation", dependsOn: [], writablePaths: ["src/lib/**"] },
      { id: "storefront", dependsOn: ["foundation"], writablePaths: ["src/app/**"] },
    ]);
    assert.throws(() => run("src/app/page.tsx", wildcardOnly), /保留其他板块拥有的入口/);
  });
});

// ---- 防回归：顶层脚本不再用旧匹配函数 ----

test("scripts 顶层 .mjs 源码不含旧匹配函数名", () => {
  const files = readdirSync(scriptsDir, { withFileTypes: true }).filter((entry) => entry.isFile() && entry.name.endsWith(".mjs"));
  assert.ok(files.some((entry) => entry.name === "guard.mjs"));
  assert.ok(files.some((entry) => entry.name === "path-pattern.mjs"));
  for (const entry of files) {
    assert.ok(!readFileSync(join(scriptsDir, entry.name), "utf8").includes("matches" + "Glob"), entry.name);
  }
});

test("sharedEntry 正则的现行含义", () => {
  for (const path of ["src/app/page.tsx", "src/app/maintain/page.tsx", "src/features/storefront/jobs.ts"]) {
    assert.equal(sharedEntry.test(path), true, path);
  }
  for (const path of ["src/app/[region]/page.tsx", "src/app/x/page.tsx", "src/features/a/b/jobs.ts"]) {
    assert.equal(sharedEntry.test(path), false, path);
  }
});

// ---- CLI：owners ----

describe("CLI owners", () => {
  const root = process.env.M5_FIXTURE_DIR ||
    join(execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8", cwd: scriptsDir }).trim(), "local", "test-fixtures");
  const dir = join(root, "path-pattern-cli");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  after(() => rmSync(dir, { recursive: true, force: true }));

  function modulesFile(name, storefront, seo) {
    const file = join(dir, name + ".json");
    writeFileSync(file, JSON.stringify({
      modules: [
        { id: "foundation", dependsOn: [], writablePaths: ["src/lib/**", "package.json"] },
        { id: "storefront", dependsOn: ["foundation"], writablePaths: storefront },
        { id: "seo", dependsOn: ["foundation"], writablePaths: seo },
      ],
    }, null, 2));
    return file;
  }

  const owners = (file, ...paths) => {
    const result = spawnSync(process.execPath, [cliPath, "owners", file, ...paths], { encoding: "utf8" });
    return { status: result.status, stdout: result.stdout, stderr: result.stderr };
  };

  const exact = modulesFile("exact",
    ["src/app/page.tsx", "src/app/[region]/contact/**", "src/features/storefront/**"],
    ["src/features/seo/**"]);
  const wildcardOnly = modulesFile("wildcard-only",
    ["src/app/**", "src/features/storefront/**"],
    ["src/features/seo/**"]);
  const twoOwners = modulesFile("two-owners",
    ["src/app/page.tsx", "src/app/[region]/**", "src/features/storefront/**"],
    ["src/app/page.tsx", "src/app/[region]/**", "src/features/seo/**"]);

  test("共享入口被一个板块精确列出：退出 0", () => {
    const result = owners(exact, "src/app/page.tsx");
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "src/app/page.tsx\tstorefront\n");
  });

  test("共享入口只被 src/app/** 这样的通配覆盖：退出 1，业主写 -", () => {
    const result = owners(wildcardOnly, "src/app/page.tsx");
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "src/app/page.tsx\t-\n");
  });

  test("共享入口被两个板块都精确列出：退出 1 并列出两个业主", () => {
    const result = owners(twoOwners, "src/app/page.tsx");
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "src/app/page.tsx\tstorefront,seo\n");
  });

  test("带 [region] 的路由只被 storefront 覆盖：退出 0", () => {
    const result = owners(exact, "src/app/[region]/contact/page.tsx");
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "src/app/[region]/contact/page.tsx\tstorefront\n");
  });

  test("相似但越界的路径没有业主：退出 1", () => {
    const result = owners(exact, "src/app/r/contact/page.tsx");
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "src/app/r/contact/page.tsx\t-\n");
  });

  test("非共享入口被两个板块覆盖：退出 1", () => {
    const result = owners(twoOwners, "src/app/[region]/contact/page.tsx");
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "src/app/[region]/contact/page.tsx\tstorefront,seo\n");
  });

  test("foundation 不算多业主；共享入口计算时排除 foundation", () => {
    const foundationAlso = join(dir, "foundation-also.json");
    writeFileSync(foundationAlso, JSON.stringify({
      modules: [
        { id: "foundation", dependsOn: [], writablePaths: ["src/features/**", "src/app/page.tsx"] },
        { id: "storefront", dependsOn: ["foundation"], writablePaths: ["src/features/storefront/**"] },
      ],
    }));
    const first = owners(foundationAlso, "src/features/storefront/a.ts");
    assert.equal(first.status, 0, first.stderr);
    assert.equal(first.stdout, "src/features/storefront/a.ts\tfoundation,storefront\n");
    const second = owners(foundationAlso, "src/app/page.tsx");
    assert.equal(second.status, 1);
    assert.equal(second.stdout, "src/app/page.tsx\t-\n");
  });

  test("多条路径逐行输出，任一不合格则退出 1", () => {
    const result = owners(exact, "src/app/page.tsx", "src/features/seo/a.ts", "docs/none.md");
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "src/app/page.tsx\tstorefront\nsrc/features/seo/a.ts\tseo\ndocs/none.md\t-\n");
  });

  test("用法错误与坏的 modules.json 退出 2 且不输出业主行", () => {
    assert.equal(owners(exact).status, 2);
    const missing = owners(join(dir, "no-such.json"), "a");
    assert.equal(missing.status, 2);
    assert.equal(missing.stdout, "");
    const bad = join(dir, "bad.json");
    writeFileSync(bad, JSON.stringify({ modules: [{ id: "storefront", dependsOn: [], writablePaths: ["a"] }] }));
    const invalid = owners(bad, "a");
    assert.equal(invalid.status, 2);
    assert.equal(invalid.stdout, "");
  });
});
