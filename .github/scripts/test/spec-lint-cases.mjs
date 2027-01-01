// spec-lint.mjs（M4B 2.4a，锁定前核对的静态部分）：SL-1 起。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { lintSource, selectorNestsMain } from "../../../.ai/bin/spec-lint.mjs";
import { writeProject } from "./helpers/m4b-fixtures.mjs";
import { makeFixtureDir, removeFixtureDir } from "./helpers/fixture-root.mjs";

const SCRIPT = fileURLToPath(new URL("../../../.ai/bin/spec-lint.mjs", import.meta.url));
const KEYS = new Set(["checkout.hkAddress.phone", "x.y"]);
const dirs = [];
after(() => dirs.forEach((d) => removeFixtureDir(d)));

const spec = (body) => `test("a:b 标题", async ({ page }) => {\n${body}\n});\n`;
const lint = (src, extra = {}) => lintSource("e2e/acceptance/a.spec.ts", src, { labelKeys: KEYS, hasLabels: true, isSpec: true, ...extra });
const rules = (found) => found.map((f) => f.rule);

describe("spec-lint 规则", () => {
  test("SL-1 名称从 labels 取：无发现", () => {
    assert.deepEqual(lint(spec('await page.getByRole("textbox", { name: labels["checkout.hkAddress.phone"].name.zh }).fill("x");')), []);
  });
  test("SL-2 角色加字面名称、getByText 的正则：两条 literal-name", () => {
    assert.deepEqual(rules(lint(spec('await page.getByRole("button", { name: "订阅" }).click();\nawait page.getByText(/订阅/).click();'))), ["literal-name", "literal-name"]);
  });
  test("SL-3 全页 getByRole(alert)：page-wide-role", () => {
    assert.deepEqual(rules(lint(spec('await expect(page.getByRole("alert")).toBeVisible();'))), ["page-wide-role"]);
  });
  test("SL-4 先限定区域、或带有效名称：没有 page-wide-role", () => {
    assert.deepEqual(lint(spec('await page.locator("main").getByRole("alert").click();')), []);
    assert.deepEqual(rules(lint(spec('await page.getByRole("alert", { name: labels["x.y"].name.zh }).click();'))), []);
  });
  test("SL-11 在别的区块里找 main（任何正常页面都过不了）：nested-main；先 main 再往里找、main 之内的选择器不报", () => {
    assert.deepEqual(rules(lint(spec('await page.locator("section main").click();'))), ["nested-main"]);
    assert.deepEqual(rules(lint(spec('await page.locator("[role=region] > main").click();'))), ["nested-main"]);
    assert.deepEqual(rules(lint(spec('await page.locator("section").getByRole("main").click();'))), ["nested-main"]);
    assert.deepEqual(rules(lint(spec('await page.locator("article").locator("main").click();'))), ["nested-main"]);
    assert.deepEqual(lint(spec('await page.locator("main").getByRole("alert").click();')), []);
    assert.deepEqual(lint(spec('await page.locator("main section .total").click();')), []);
    assert.deepEqual(lint(spec('await page.locator(".main-panel").click();')), []);
    assert.equal(selectorNestsMain("article > main, footer"), true);
    assert.equal(selectorNestsMain("main > .x"), false);
    assert.equal(selectorNestsMain("body > main"), false, "body、html 里的 main 就是顶层的");
    assert.equal(selectorNestsMain("html body main .total"), false);
    assert.equal(selectorNestsMain("body section main"), true);
    for (const fine of ["header + main", "nav ~ main", "#root main", "body > div > main", "body:has(> main)", '[title="go main"]']) {
      assert.equal(selectorNestsMain(fine), false, fine);
    }
    assert.deepEqual(lint(spec('await page.frameLocator("iframe").locator("main").click();\nawait (await popup).getByRole("main").click();\nawait page.locator("#list").locator("main").click();')), [],
      "框架、弹窗、普通包装层里的 main 仍是那一页的顶层 main");
    assert.deepEqual(rules(lint(spec('await page.getByRole("region", { name: labels["x.y"].name.zh }).locator("main").click();'))), ["nested-main"]);
    assert.equal(selectorNestsMain("mainland"), false);
  });
  test("SL-5 辅助代码里按 \" / \" 拆名称：split-label", () => {
    const found = lintSource("e2e/support/acceptance.ts", 'export const parts = (label: string) => label.split(" / ");\n', { labelKeys: KEYS, hasLabels: true });
    assert.deepEqual(rules(found), ["split-label"]);
  });
  test("SL-9 拆路径、拆日期不报", () => {
    const found = lintSource("e2e/support/acceptance.ts", 'const a = url.pathname.split("/");\nconst b = date.split("-");\n', { labelKeys: KEYS, hasLabels: true });
    assert.deepEqual(found, []);
  });
  test("SL-10 name 为空串或变量都不算有效：page-wide-role", () => {
    assert.deepEqual(rules(lint(spec('page.getByRole("alert", { name: "" });'))), ["page-wide-role"]);
    assert.deepEqual(rules(lint(spec('const name = "x";\npage.getByRole("alert", { name });'))), ["page-wide-role"]);
  });
  test("SL-6 labels 里没有这个键：unknown-label", () => {
    assert.deepEqual(rules(lint(spec('const n = labels["checkout.nope"];'))), ["unknown-label"]);
  });
  test("SL-7 计划没有名称表：不查 literal-name 与 unknown-label，page-wide-role 与 split-label 照查", () => {
    const off = { labelKeys: new Set(), hasLabels: false };
    assert.deepEqual(rules(lint(spec('await page.getByRole("button", { name: "订阅" }).click();'), off)), []);
    assert.deepEqual(rules(lint(spec('labels["x.z"];'), off)), []);
    assert.deepEqual(rules(lint(spec('page.getByRole("status");'), off)), ["page-wide-role"]);
  });
  test("发现带行号", () => {
    const found = lint(spec('\n\npage.getByRole("alert");'));
    assert.equal(found[0].line, 4);
  });
  test("支持文件里不查 literal-name 与 page-wide-role（它们只对锁定 spec 有意义）", () => {
    const found = lintSource("e2e/support/helpers.ts", 'page.getByRole("alert");\npage.getByRole("button", { name: "x" });\n', { labelKeys: KEYS, hasLabels: true, isSpec: false });
    assert.deepEqual(found, []);
  });
});

describe("SL-8 命令行", () => {
  const exec = (dir) => spawnSync(process.execPath, [SCRIPT], { cwd: dir, encoding: "utf8" });
  test("夹具项目加一条 SL-3 的写法：退出 1，末行 findings=1；去掉后退出 0；没有名称表时打印 note", () => {
    const dir = makeFixtureDir("sl8");
    dirs.push(dir);
    const cleanSpec = (id) => `import { expect, test } from "@playwright/test";\n\ntest("${id} 标题", async ({ page }) => {\n  await page.locator("main").getByRole("alert").click();\n});\n`;
    writeProject(dir, {
      "e2e/acceptance/foundation.spec.ts": cleanSpec("foundation:home-health"),
      "e2e/acceptance/checkout.spec.ts": cleanSpec("checkout:cn-address"),
      "e2e/acceptance/payments.spec.ts": cleanSpec("payments:reject"),
    });
    const clean = exec(dir);
    assert.equal(clean.status, 0, clean.stdout + clean.stderr);
    assert.match(clean.stdout.trim().split("\n").at(-1), /^SPEC-LINT files=\d+ findings=0$/);
    const target = join(dir, "e2e/acceptance/checkout.spec.ts");
    const original = spawnSync("node", ["-e", `process.stdout.write(require("fs").readFileSync(${JSON.stringify(target)}, "utf8"))`], { encoding: "utf8" }).stdout;
    writeFileSync(target, original + '\ntest("checkout:extra 额外", async ({ page }) => {\n  await expect(page.getByRole("alert")).toBeVisible();\n});\n');
    const bad = exec(dir);
    assert.equal(bad.status, 1, bad.stdout);
    assert.match(bad.stdout.trim().split("\n").at(-1), /findings=1$/);
    assert.match(bad.stdout, /e2e\/acceptance\/checkout\.spec\.ts:\d+ page-wide-role /);
    writeFileSync(target, original);
    assert.equal(exec(dir).status, 0);
    const bare = makeFixtureDir("sl8b");
    dirs.push(bare);
    mkdirSync(join(bare, "e2e/acceptance"), { recursive: true });
    writeFileSync(join(bare, "e2e/acceptance/a.spec.ts"), spec('page.getByRole("button", { name: "订阅" });'));
    const noTable = exec(bare);
    assert.equal(noTable.status, 0);
    assert.match(noTable.stdout, /SPEC-LINT note: 计划没有界面名称表，名称来源不查/);
  });
  test("分词失败退出 2", () => {
    const dir = makeFixtureDir("sl8c");
    dirs.push(dir);
    mkdirSync(join(dir, "e2e/acceptance"), { recursive: true });
    writeFileSync(join(dir, "e2e/acceptance/a.spec.ts"), 'const x = "abc;\n');
    assert.equal(exec(dir).status, 2);
  });
});

void dirname;
