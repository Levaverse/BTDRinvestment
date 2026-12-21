// contract-matrix.mjs（M4B 2.10b，E2 动作 8c）：CM-1 起。板块表、文件清单与 spec 文本都内联；protectedPaths 用模板里真实的 protected-paths.txt。
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { tokenize, testBlocks } from "../../../.ai/bin/acceptance-lib.mjs";
import { analyze, buildRoutes, main, matchUrl, ownersOf, urlsOf } from "../../../.ai/bin/contract-matrix.mjs";
import { makeFixtureDir, removeFixtureDir } from "./helpers/fixture-root.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const SCRIPT = fileURLToPath(new URL("../../../.ai/bin/contract-matrix.mjs", import.meta.url));
const PROTECTED_TEXT = readFileSync(join(here, "..", "..", "protected-paths.txt"), "utf8");
const PROTECTED = PROTECTED_TEXT.split(/\r?\n/).filter(Boolean).map((l) => new RegExp(l));
const dirs = [];
after(() => dirs.forEach((d) => removeFixtureDir(d)));

const mod = (id, writablePaths) => ({ id, dependsOn: id === "foundation" ? [] : ["foundation"], writablePaths });
const MODULES = [
  mod("foundation", ["src/features/foundation/**"]),
  mod("checkout", ["src/app/[region]/checkout/**", "src/features/checkout/**"]),
  mod("payments", ["src/app/[region]/pay/**", "src/features/payments/**"]),
  mod("storefront", ["src/app/[region]/products/**", "src/features/storefront/**"]),
  mod("admin", ["src/app/admin/**", "src/features/admin/**"]),
];
const spec = (id, body) => `test("${id} 标题", async ({ page, request }) => {\n${body}\n});\n`;
const rec = (id, extra = {}) => ({ id, module: id.split(":")[0], intent: "plan", contracts: [], routes: [], ...extra });
const link = (id, provider, consumers, consumerCases, entry) => ({ id, provider, consumers, consumerCases, entry, proof: [], line: 1 });

function run({ files, cases, bodies, wiring = [], modules = MODULES }) {
  const specs = {};
  for (const c of cases) {
    const key = `e2e/acceptance/${c.module}.spec.ts`;
    specs[key] = (specs[key] ?? "") + spec(c.id, bodies[c.id] ?? "");
  }
  return analyze({ records: { cases }, specs, modules, wiring: { links: wiring }, files, protectedPaths: PROTECTED });
}
const codes = (r) => r.rows.map((x) => x.caseId + ":" + x.code);

describe("所有权与路由匹配", () => {
  const FILES = ["src/app/[region]/pay/page.tsx", "src/app/[region]/checkout/page.tsx", "src/app/[region]/page.tsx"];

  test("CM-1 payments 拥有 pay 页，checkout 用例访问它：cross-owner，业主 payments", () => {
    const r = run({ files: FILES, cases: [rec("checkout:pay-link")], bodies: { "checkout:pay-link": 'await page.goto("/cn/pay");' } });
    assert.deepEqual(codes(r), ["checkout:pay-link:cross-owner"]);
    assert.equal(r.rows[0].owner, "payments");
    assert.equal(r.gaps, 1);
  });

  test("CM-2 登记 contracts 引用接线 W-02（提供者、消费者、消费者用例、入口都对得上）：通过，经 W-02", () => {
    const r = run({
      files: FILES, cases: [rec("checkout:pay-link", { contracts: ["W-02"] })], bodies: { "checkout:pay-link": 'await page.goto("/cn/pay");' },
      wiring: [link("W-02", "payments", ["checkout"], ["checkout:pay-link"], "/[region]/pay")],
    });
    assert.deepEqual(codes(r), ["checkout:pay-link:via:W-02"]);
    assert.equal(r.gaps, 0);
  });

  test("CM-3 W-02 的提供者写成 storefront：仍是 cross-owner", () => {
    const r = run({
      files: FILES, cases: [rec("checkout:pay-link", { contracts: ["W-02"] })], bodies: { "checkout:pay-link": 'await page.goto("/cn/pay");' },
      wiring: [link("W-02", "storefront", ["checkout"], ["checkout:pay-link"], "/[region]/pay")],
    });
    assert.deepEqual(codes(r), ["checkout:pay-link:cross-owner"]);
  });

  test("CM-4 路由组 (legal) 不占 URL 段", () => {
    const table = buildRoutes(["src/app/[region]/(legal)/terms/page.tsx"]);
    const m = matchUrl(table, "/cn/terms", "page");
    assert.deepEqual(m.best.map((b) => b.file), ["src/app/[region]/(legal)/terms/page.tsx"]);
  });

  test("CM-5 静态段优先于动态段，没有待核对", () => {
    const r = run({
      files: ["src/app/[region]/how-it-works/page.tsx", "src/app/[region]/[slug]/page.tsx"],
      modules: [mod("foundation", ["src/**"]), mod("checkout", ["src/features/checkout/**"])],
      cases: [rec("foundation:home")], bodies: { "foundation:home": 'await page.goto("/cn/how-it-works");' },
    });
    assert.equal(r.rows[0].file, "src/app/[region]/how-it-works/page.tsx");
    assert.equal(r.todo, 0);
  });

  test("CM-6 全捕获至少一段，可选全捕获零段或多段", () => {
    const t1 = buildRoutes(["src/app/docs/[...slug]/page.tsx"]);
    assert.equal(matchUrl(t1, "/docs/a/b", "page").best.length, 1);
    assert.equal(matchUrl(t1, "/docs", "page").best.length, 0);
    const t2 = buildRoutes(["src/app/[[...x]]/page.tsx"]);
    assert.equal(matchUrl(t2, "/", "page").best.length, 1);
    assert.equal(matchUrl(t2, "/a/b/c", "page").best.length, 1);
  });

  test("CM-7 request.post 找接口文件，方法是 POST", () => {
    const src = spec("payments:post", 'await request.post("/api/orders/acceptance", { data: {} });');
    const tokens = tokenize(src);
    const block = testBlocks(src).blocks[0];
    const calls = urlsOf(block, tokens);
    assert.equal(calls.length, 1);
    assert.deepEqual([calls[0].kind, calls[0].method, calls[0].url], ["api", "POST", "/api/orders/acceptance"]);
    const m = matchUrl(buildRoutes(["src/app/api/orders/acceptance/route.ts"]), calls[0].url, calls[0].kind);
    assert.deepEqual(m.best.map((b) => b.file), ["src/app/api/orders/acceptance/route.ts"]);
  });

  test("CM-8 call 补录一处不消去另一处；补全后两处都解析，第 2 处方法仍是 GET", () => {
    const body = 'await page.goto(`/cn/orders/${id}`);\nawait request.get(url);';
    const files = ["src/app/[region]/orders/[id]/page.tsx", "src/app/api/orders/[id]/route.ts"];
    const modules = [mod("foundation", ["src/**"]), mod("checkout", ["src/features/checkout/**"])];
    const one = run({ files, modules, cases: [rec("foundation:orders", { routes: [{ call: 1, url: "/cn/orders/1" }] })], bodies: { "foundation:orders": body } });
    assert.equal(one.unresolved, 1);
    assert.equal(one.rows.find((x) => x.code === "unresolved").call, 2);
    const two = run({ files, modules, cases: [rec("foundation:orders", { routes: [{ call: 1, url: "/cn/orders/1" }, { call: 2, url: "/api/orders/1" }] })], bodies: { "foundation:orders": body } });
    assert.equal(two.unresolved, 0);
    assert.equal(two.accesses, 2);
    const src = spec("foundation:orders", body);
    assert.equal(urlsOf(testBlocks(src).blocks[0], tokenize(src))[1].method, "GET");
  });

  test("CM-9 页面还不存在：按目录习惯推测文件，标 (推测)，业主 checkout，通过", () => {
    const r = run({ files: ["src/app/[region]/page.tsx"], cases: [rec("checkout:go")], bodies: { "checkout:go": 'await page.goto("/cn/checkout");' } });
    assert.equal(r.rows[0].file, "src/app/[region]/checkout/page.tsx");
    assert.equal(r.rows[0].mark, " (推测)");
    assert.equal(r.rows[0].owner, "checkout");
    assert.equal(r.gaps, 0);
  });

  test("CM-10 没人认领的非受保护文件是 no-owner；两个板块都覆盖的是 multi-owner", () => {
    const r1 = run({ files: ["src/app/orphan/page.tsx"], cases: [rec("checkout:o")], bodies: { "checkout:o": 'await page.goto("/orphan");' } });
    assert.deepEqual(codes(r1), ["checkout:o:no-owner"]);
    const both = [mod("foundation", ["src/features/foundation/**"]), mod("checkout", ["src/app/shared/**"]), mod("payments", ["src/app/shared/**"])];
    const r2 = run({ files: ["src/app/shared/page.tsx"], modules: both, cases: [rec("checkout:o")], bodies: { "checkout:o": 'await page.goto("/shared");' } });
    assert.deepEqual(codes(r2), ["checkout:o:multi-owner"]);
  });
});

describe("共享入口与受保护路径", () => {
  test("CM-11 没人认领 src/app/page.tsx：业主是 foundation，地基用例通过", () => {
    assert.deepEqual(ownersOf(MODULES, "src/app/page.tsx", PROTECTED), ["foundation"]);
    const r = run({ files: ["src/app/page.tsx"], cases: [rec("foundation:home-health")], bodies: { "foundation:home-health": 'await page.goto("/");' } });
    assert.equal(r.gaps, 0);
    assert.equal(r.rows[0].owner, "foundation");
  });

  test("CM-12 checkout 用例访问首页：cross-owner 业主 foundation；admin 写进完整文件名后通过；只写 src/app/** 仍归 foundation", () => {
    const files = ["src/app/page.tsx"];
    const r1 = run({ files, cases: [rec("checkout:home-banner")], bodies: { "checkout:home-banner": 'await page.goto("/");' } });
    assert.deepEqual(codes(r1), ["checkout:home-banner:cross-owner"]);
    assert.equal(r1.rows[0].owner, "foundation");
    const claim = MODULES.map((m) => (m.id === "admin" ? { ...m, writablePaths: [...m.writablePaths, "src/app/page.tsx"] } : m));
    const r2 = run({ files, modules: claim, cases: [rec("admin:home-link")], bodies: { "admin:home-link": 'await page.goto("/");' } });
    assert.equal(r2.gaps, 0);
    assert.equal(r2.rows[0].owner, "admin");
    const wide = MODULES.map((m) => (m.id === "admin" ? { ...m, writablePaths: ["src/app/**"] } : m));
    assert.deepEqual(ownersOf(wide, "src/app/page.tsx", PROTECTED), ["foundation"]);
  });

  test("CM-19 admin 的 writablePaths 含 src/app/**，用例访问 /maintain/login（受保护）：业主 foundation，cross-owner", () => {
    const wide = MODULES.map((m) => (m.id === "admin" ? { ...m, writablePaths: ["src/app/**"] } : m));
    const r = run({ files: ["src/app/maintain/login/page.tsx"], modules: wide, cases: [rec("admin:login")], bodies: { "admin:login": 'await page.goto("/maintain/login");' } });
    assert.deepEqual(codes(r), ["admin:login:cross-owner"]);
    assert.equal(r.rows[0].owner, "foundation");
  });
});

describe("蓝染缺口回测（K-1 ~ K-4，用最小夹具重造）", () => {
  const files = [
    "src/app/[region]/products/[id]/page.tsx", "src/app/[region]/pay/page.tsx", "src/app/[region]/checkout/page.tsx", "src/app/[region]/customize/page.tsx", "src/app/[region]/orders/[id]/page.tsx",
  ];
  const modules = [
    ...MODULES,
    mod("customize", ["src/app/[region]/customize/**"]),
    mod("seo-geo", ["src/features/seo-geo/**"]),
    mod("rice", ["src/features/rice/**"]),
    mod("returns", ["src/features/returns/**"]),
  ].map((m) => (m.id === "checkout" ? { ...m, writablePaths: [...m.writablePaths, "src/app/[region]/orders/**"] } : m));
  test("CM-13 K-1：seo-geo 用例访问商品页，页面归 storefront", () => {
    const r = run({ files, modules, cases: [rec("seo-geo:product-jsonld")], bodies: { "seo-geo:product-jsonld": 'await page.goto("/cn/products/7");' } });
    assert.deepEqual(codes(r), ["seo-geo:product-jsonld:cross-owner"]);
    assert.equal(r.rows[0].owner, "storefront");
  });
  test("CM-14 K-2：rice 用例访问支付页，页面归 payments", () => {
    const r = run({ files, modules, cases: [rec("rice:point-mount")], bodies: { "rice:point-mount": 'await page.goto("/cn/pay");' } });
    assert.deepEqual(codes(r), ["rice:point-mount:cross-owner"]);
    assert.equal(r.rows[0].owner, "payments");
  });
  test("CM-15 K-3：admin 用例访问 checkout 与 customize 的买家路由：两条 cross-owner，业主各自是 checkout、customize", () => {
    const r = run({ files, modules, cases: [rec("admin:derive-run")], bodies: { "admin:derive-run": 'await page.goto("/cn/checkout");\nawait page.goto("/cn/customize");' } });
    assert.deepEqual(r.rows.map((x) => [x.code, x.owner]), [["cross-owner", "checkout"], ["cross-owner", "customize"]]);
  });
  test("CM-16 K-4：订单详情页归 checkout，returns 用例访问它", () => {
    const r = run({ files, modules, cases: [rec("returns:open-app")], bodies: { "returns:open-app": 'await page.goto("/cn/orders/42");' } });
    assert.deepEqual(codes(r), ["returns:open-app:cross-owner"]);
    assert.equal(r.rows[0].owner, "checkout");
  });
  test("K-5、K-6 不经过路由：矩阵看不到，也不会把它们误报为通过（它们根本不在矩阵里）", () => {
    const r = run({ files, modules, cases: [rec("foundation:read-config")], bodies: { "foundation:read-config": "expect(1).toBe(1);" } });
    assert.equal(r.accesses, 0);
    assert.equal(r.gaps, 0);
  });
});

describe("接线表入口与补录声明", () => {
  test("CM-17 同提供者同消费者的 W- 行不放过别的入口：/cn/pay 经 W-02，/cn/pay/history 仍是 cross-owner", () => {
    const files = ["src/app/[region]/pay/page.tsx", "src/app/[region]/pay/history/page.tsx"];
    const r = run({
      files, cases: [rec("checkout:pay-link", { contracts: ["W-02"] })],
      bodies: { "checkout:pay-link": 'await page.goto("/cn/pay");\nawait page.goto("/cn/pay/history");' },
      wiring: [link("W-02", "payments", ["checkout"], ["checkout:pay-link"], "/[region]/pay")],
    });
    assert.deepEqual(codes(r), ["checkout:pay-link:via:W-02", "checkout:pay-link:cross-owner"]);
  });

  test("CM-18 用例里没有访问：no-access；补 extra 后进入判定；补 none 后无缺口", () => {
    const files = ["src/app/[region]/checkout/page.tsx"];
    const bodies = { "checkout:helper": "await helper(page);" };
    const r0 = run({ files, cases: [rec("checkout:helper")], bodies });
    assert.deepEqual(codes(r0), ["checkout:helper:no-access"]);
    const r1 = run({ files, cases: [rec("checkout:helper", { routes: [{ extra: "/cn/checkout", kind: "page", method: "GET" }] })], bodies });
    assert.equal(r1.gaps, 0);
    assert.equal(r1.accesses, 1);
    const r2 = run({ files, cases: [rec("checkout:helper", { routes: [{ none: "纯逻辑用例" }] })], bodies });
    assert.equal(r2.gaps, 0);
    assert.equal(r2.rows.length, 0);
  });

  test("CM-20 并列、并行插槽、可能被改写：待核对，todo 各加一；补 file（在清单里）后清零并标 (声明)；file 不在清单里仍待核对", () => {
    const wide = [mod("foundation", ["src/**"]), mod("checkout", ["src/features/checkout/**"])];
    const mk = (files, routes = []) => run({ files, modules: wide, cases: [rec("foundation:t", { routes })], bodies: { "foundation:t": 'await page.goto("/cn/x");' } });
    const tie = mk(["src/app/[a]/x/page.tsx", "src/app/[b]/x/page.tsx"]);
    assert.equal(tie.todo, 1);
    assert.equal(tie.rows[0].code, "ambiguous");
    const slot = mk(["src/app/[region]/x/@modal/page.tsx"]);
    assert.equal(slot.rows.find((x) => x.kind === "todo").code, "slot");
    const rewrite = mk(["src/app/[region]/x/page.tsx", "middleware.ts"]);
    assert.equal(rewrite.rows.find((x) => x.kind === "todo").code, "rewrite");
    const declared = mk(["src/app/[a]/x/page.tsx", "src/app/[b]/x/page.tsx"], [{ call: 1, url: "/cn/x", file: "src/app/[a]/x/page.tsx" }]);
    assert.equal(declared.todo, 0);
    assert.ok(declared.rows[0].mark.includes("声明"));
    const unknown = mk(["src/app/[a]/x/page.tsx", "src/app/[b]/x/page.tsx"], [{ call: 1, url: "/cn/x", file: "src/app/nope/page.tsx" }]);
    assert.equal(unknown.todo, 1);
  });
});

describe("CM-21 命令行", () => {
  function project(name, { registry, spec: specText }) {
    const dir = makeFixtureDir(name);
    dirs.push(dir);
    execFileSync("git", ["-C", dir, "init", "-q", "-b", "main"]);
    const write = (rel, text) => {
      mkdirSync(dirname(join(dir, rel)), { recursive: true });
      writeFileSync(join(dir, rel), text);
    };
    write(".github/protected-paths.txt", PROTECTED_TEXT);
    write("docs/modules.json", JSON.stringify({ modules: MODULES }));
    write("src/app/[region]/pay/page.tsx", "export default function P() { return null; }\n");
    if (registry) write("e2e/support/required-tests.json", JSON.stringify(registry));
    write("e2e/acceptance/checkout.spec.ts", specText);
    execFileSync("git", ["-C", dir, "add", "-A"]);
    return dir;
  }
  const exec = (dir) => spawnSync(process.execPath, [SCRIPT], { cwd: dir, encoding: "utf8" });
  const SPEC = spec("checkout:pay-link", 'await page.goto("/cn/pay");');

  test("CM-1 夹具退出 1、末行 gaps=1；加了接线（CM-2）后退出 0", () => {
    const dir = project("cm21a", { registry: { cases: [rec("checkout:pay-link")] }, spec: SPEC });
    const r = exec(dir);
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stdout.trim().split("\n").at(-1), /^CONTRACT-MATRIX cases=1 accesses=1 gaps=1 todo=0 unresolved=0$/);
    writeFileSync(join(dir, "docs/wiring.md"), [
      "# 接线", "",
      "| 编号 | 提供者 | 消费者 | 消费者用例 | 入口 | 测试身份 | 最小合成输入 | 持久化结果 | 拒绝或清理结果 | 占位实现 | 证明用例 |",
      "|---|---|---|---|---|---|---|---|---|---|---|",
      "| W-02 | payments | checkout | checkout:pay-link | /[region]/pay | buyer | x | y | z | 无：上游交付后放行 | payments:a |", "",
    ].join("\n"));
    writeFileSync(join(dir, "e2e/support/required-tests.json"), JSON.stringify({ cases: [rec("checkout:pay-link", { contracts: ["W-02"] })] }));
    const r2 = exec(dir);
    assert.equal(r2.status, 0, r2.stdout + r2.stderr);
    assert.match(r2.stdout.trim().split("\n").at(-1), /gaps=0 todo=0/);
  });

  test("只有待核对时退出 1，gaps=0 todo=1；没有登记文件退出 2", () => {
    const own = project("cm21b", { registry: { cases: [rec("payments:a")] }, spec: "" });
    writeFileSync(join(own, "e2e/acceptance/payments.spec.ts"), spec("payments:a", 'await page.goto("/cn/pay");'));
    execFileSync("git", ["-C", own, "add", "-A"]);
    writeFileSync(join(own, "middleware.ts"), "export default 1;\n");
    writeFileSync(join(own, "src/app/[region]/pay/page.tsx"), "x\n");
    execFileSync("git", ["-C", own, "add", "-A"]);
    const r = exec(own);
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stdout.trim().split("\n").at(-1), /gaps=0 todo=1/);
    const none = project("cm21c", { registry: null, spec: SPEC });
    assert.equal(exec(none).status, 2);
  });

  test("main() 的用法错误退出 2", () => {
    assert.equal(main(["--bogus"]).code, 2);
  });
});
