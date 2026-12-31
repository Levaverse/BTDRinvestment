// 板块规模核对（2.19a）：check-modules.mjs 对每个业务板块的 estimate 与规模上限。CM-1 到 CM-10；地基的 estimate 与手写文件上限 CM-11、CM-12。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { dirname, join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { verifyModules } from "../../../.ai/bin/batch-state.mjs";
import { MAX_FILES, MAX_FOUNDATION_FILES, MAX_LOCKED_TESTS, checkEstimates } from "../../../.ai/bin/check-modules.mjs";
import { makeFixtureDir, removeFixtureDir } from "./helpers/fixture-root.mjs";

const script = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", ".ai", "bin", "check-modules.mjs");
const dir = makeFixtureDir("m6a-modules");
after(() => removeFixtureDir(dir));

const foundation = { id: "foundation", dependsOn: [], writablePaths: ["src/lib/**"], estimate: { lockedTests: 40, files: 80 } };
const mod = (id, extra = {}) => ({
  id, dependsOn: ["foundation"], writablePaths: [`src/features/${id}/**`, `docs/decisions/${id}.md`], ...extra,
});

let counter = 0;
function write(modules) {
  const file = join(dir, `plan-${++counter}.json`);
  fs.writeFileSync(file, JSON.stringify({ modules }), "utf8");
  return file;
}
function run(modules) {
  const file = write(modules);
  const result = spawnSync(process.execPath, [script, file], { encoding: "utf8" });
  return { code: result.status, out: result.stdout + result.stderr, stdout: result.stdout, file };
}

describe("板块规模核对", () => {
  test("CM-1 estimate 在范围内：退出 0，输出以 OK: 开头", () => {
    const r = run([foundation, mod("shop", { estimate: { lockedTests: 12, files: 30 } })]);
    assert.equal(r.code, 0, r.out);
    assert.ok(r.stdout.startsWith("OK:"), r.stdout);
  });

  test("CM-2 超限且没有原因：退出 1，写明用例数与上限", () => {
    const r = run([foundation, mod("payments", { estimate: { lockedTests: 40, files: 50 } })]);
    assert.equal(r.code, 1);
    assert.match(r.out, /payments 超过规模上限（用例 40\/30/);
    assert.match(r.out, /oversizeReason/);
  });

  test("CM-3 超限但写了原因：退出 0，输出含已登记原因", () => {
    const r = run([foundation, mod("payments", {
      estimate: { lockedTests: 40, files: 50 }, oversizeReason: "支付状态机拆开后契约更多",
    })]);
    assert.equal(r.code, 0, r.out);
    assert.match(r.stdout, /payments 超过规模上限，已登记原因：支付状态机拆开后契约更多/);
    assert.ok(r.stdout.startsWith("OK:"));
  });

  test("CM-4 业务板块没有 estimate：退出 1，含缺 estimate", () => {
    const r = run([foundation, mod("shop")]);
    assert.equal(r.code, 1);
    assert.match(r.out, /shop 缺 estimate/);
  });

  test("CM-5 foundation 的锁定用例总数不设上限（各板块的考卷都由地基写）；只有 foundation 一个条目时也不报错", () => {
    const { errors } = checkEstimates([{ ...foundation, estimate: { lockedTests: 134, files: 90 } }, mod("shop", { estimate: { lockedTests: 1, files: 1 } })]);
    assert.deepEqual(errors, []);
    assert.deepEqual(checkEstimates([foundation]), { errors: [], oversized: [] });
  });

  test("CM-11 foundation 缺 estimate：退出 1，写明两个数怎么算；OK 时打印地基规模一行", () => {
    const missing = run([{ id: "foundation", dependsOn: [], writablePaths: ["src/lib/**"] }, mod("shop", { estimate: { lockedTests: 1, files: 1 } })]);
    assert.equal(missing.code, 1);
    assert.match(missing.out, /foundation 缺 estimate（预计手写文件数 files，不含机器生成的测试数据/);
    const ok = run([foundation, mod("shop", { estimate: { lockedTests: 1, files: 1 } })]);
    assert.equal(ok.code, 0, ok.out);
    assert.match(ok.stdout, /地基规模：手写文件约 80 个，锁定用例 40 条/);
  });

  test("CM-12 foundation 手写文件超过 100 个：没写原因退出 1（先把共用的业务逻辑挪给业务板块）；写了原因退出 0 并列出", () => {
    assert.equal(MAX_FOUNDATION_FILES, 100);
    const edge = run([{ ...foundation, estimate: { lockedTests: 10, files: 100 } }, mod("shop", { estimate: { lockedTests: 1, files: 1 } })]);
    assert.equal(edge.code, 0, edge.out);
    const big = run([{ ...foundation, estimate: { lockedTests: 10, files: 214 } }, mod("shop", { estimate: { lockedTests: 1, files: 1 } })]);
    assert.equal(big.code, 1);
    assert.match(big.out, /foundation 手写文件超过上限（214\/100）：先把几个板块共用的业务逻辑挪给一个先做的业务板块/);
    const told = run([{ ...foundation, estimate: { lockedTests: 10, files: 214 }, oversizeReason: "十二家服务的适配器都要先接好" }, mod("shop", { estimate: { lockedTests: 1, files: 1 } })]);
    assert.equal(told.code, 0, told.out);
    assert.match(told.stdout, /foundation 超过规模上限，已登记原因：十二家服务的适配器都要先接好/);
  });

  test("CM-6 恰在上限（30 个用例、60 个文件）：退出 0", () => {
    assert.equal(MAX_LOCKED_TESTS, 30);
    assert.equal(MAX_FILES, 60);
    const r = run([foundation, mod("shop", { estimate: { lockedTests: 30, files: 60 } })]);
    assert.equal(r.code, 0, r.out);
  });

  test("CM-7 超限的同一个文件交给 verifyModules：正常返回，守卫不受影响", () => {
    const r = run([foundation, mod("payments", { estimate: { lockedTests: 40, files: 50 } })]);
    const plan = JSON.parse(fs.readFileSync(r.file, "utf8"));
    const modules = verifyModules(plan.modules);
    assert.deepEqual(modules.map(m => m.id), ["foundation", "payments"]);
    assert.equal("estimate" in modules[1], false);
  });

  test("CM-8 文件数超限：退出 1，含 文件 61/60", () => {
    const r = run([foundation, mod("shop", { estimate: { lockedTests: 12, files: 61 } })]);
    assert.equal(r.code, 1);
    assert.match(r.out, /文件 61\/60/);
  });

  test("CM-9 lockedTests 为 -1、1.5、字符串：都退出 1，含缺 estimate", () => {
    for (const bad of [-1, 1.5, "10"]) {
      const r = run([foundation, mod("shop", { estimate: { lockedTests: bad, files: 10 } })]);
      assert.equal(r.code, 1, String(bad));
      assert.match(r.out, /shop 缺 estimate/, String(bad));
    }
  });

  test("CM-10 超限且 oversizeReason 只有空白：退出 1（原因不算数）", () => {
    const r = run([foundation, mod("shop", { estimate: { lockedTests: 31, files: 5 }, oversizeReason: "   " })]);
    assert.equal(r.code, 1);
    assert.match(r.out, /shop 超过规模上限（用例 31\/30/);
  });
});

describe("板块规模核对：补充反例", () => {
  test("CM-11 files 不合格也报缺 estimate；estimate 不是对象、是数组、是 null 都不合格", () => {
    for (const estimate of [{ lockedTests: 5 }, { lockedTests: 5, files: "3" }, { lockedTests: 5, files: Infinity }, [], null, 7, undefined]) {
      const { errors } = checkEstimates([foundation, mod("shop", { estimate })]);
      assert.equal(errors.length, 1, JSON.stringify(estimate));
      assert.match(errors[0], /shop 缺 estimate/);
    }
  });

  test("CM-12 原因要去空白后至少 4 个字：3 个字不算，4 个字算；非字符串不算", () => {
    const big = { lockedTests: 31, files: 5 };
    assert.equal(checkEstimates([foundation, mod("a", { estimate: big, oversizeReason: "太少了" })]).errors.length, 1);
    assert.equal(checkEstimates([foundation, mod("a", { estimate: big, oversizeReason: " 拆 不 开 了 " })]).errors.length, 0);
    assert.equal(checkEstimates([foundation, mod("a", { estimate: big, oversizeReason: 12345 })]).errors.length, 1);
    assert.equal(checkEstimates([foundation, mod("a", { estimate: big, oversizeReason: true })]).errors.length, 1);
  });

  test("CM-13 多个板块的错误一次全部打印；没有错误时才打印已登记的原因", () => {
    const r = run([foundation,
      mod("a"),
      mod("b", { estimate: { lockedTests: 99, files: 1 } }),
      mod("c", { estimate: { lockedTests: 99, files: 1 }, oversizeReason: "拆不开的状态机" })]);
    assert.equal(r.code, 1);
    assert.match(r.out, /a 缺 estimate/);
    assert.match(r.out, /b 超过规模上限（用例 99\/30/);
    assert.doesNotMatch(r.out, /已登记原因/);
    assert.equal(r.stdout, "");
  });

  test("CM-14 verifyModules 不过时照旧报原来的错，不先报规模", () => {
    const r = run([mod("shop", { estimate: { lockedTests: 99, files: 99 } })]);
    assert.equal(r.code, 1);
    assert.match(r.out, /foundation prerequisite/);
  });
});
