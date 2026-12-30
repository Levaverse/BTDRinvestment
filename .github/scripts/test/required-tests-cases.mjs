// required-tests.mjs 与 acceptance-lib.mjs 的分词、用例切分（M4B 2.12：RT-1 到 RT-14、RT-27 到 RT-31；RT-15 到 RT-26 在 2.2）。
// 纯函数用例在进程内跑；命令行与 diff、status 用例用 fake-repo 造真提交，再用子进程在仓库目录里运行。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parseReport, parseWiring, testBlocks, tokenize } from "../../../.ai/bin/acceptance-lib.mjs";
import { renderLabels, parseLabelTable } from "../../../.ai/bin/gen-labels.mjs";
import { checkBinding, checkRecords, crStatus, diffSpec, runProofs } from "../../../.ai/bin/required-tests.mjs";
import { createRepo } from "./helpers/fake-repo.mjs";
import { makeFixtureDir, removeFixtureDir } from "./helpers/fixture-root.mjs";
import { CHANGES, MODULES, PLAN, checkInput, delta, editRegistry, json, linkRow, projectFiles, serverRow, specText, wiringText, writeProject } from "./helpers/m4b-fixtures.mjs";

const SCRIPT = fileURLToPath(new URL("../../../.ai/bin/required-tests.mjs", import.meta.url));
const REG = "e2e/support/required-tests.json";
const cli = (dir, ...args) => spawnSync(process.execPath, [SCRIPT, ...args], { cwd: dir, encoding: "utf8" });
const codesOf = (errors) => errors.map((e) => e.code);
const run = (overrides = {}, extra = {}) => checkRecords(checkInput(projectFiles(overrides), extra));
const caseAt = (i) => (v) => v.cases[i];
// reference 状态的 verified：at 是地基基线、impl 是参考实现、cases 是实际验证的用例，evidence 是与它们对得上的 REF-VERIFY 末行（批2 审查修复）。
const AT40 = "a".repeat(40);
const IMPL40 = "b".repeat(40);
const refEvidence = (module, at, impl, n = 1, extra = {}) => {
  const f = { survived: 0, wrong: 0, inconclusive: 0, counted: "yes", ...extra };
  return `REF-VERIFY module=${module} base=${at.slice(0, 12)} head=${impl.slice(0, 12)} cases=${n} verified=${n} skipped=0 pass=${n} mutations=3 caught=3 survived=${f.survived} wrong=${f.wrong} inconclusive=${f.inconclusive} counted=${f.counted}`;
};
const refVerified = (module, ids, at = AT40, impl = IMPL40, over = {}) => ({ state: "reference", at, by: "e1c", evidence: refEvidence(module, at, impl, ids.length), impl, cases: ids, ...over });

test("RT-1 默认文件树：check 通过", () => {
  assert.deepEqual(run(), []);
  const dir = makeFixtureDir("rt1");
  writeProject(dir);
  const r = cli(dir, "check");
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /REQUIRED-TESTS ok cases=3 unverified=3/);
  removeFixtureDir(dir);
});

test("RT-2 spec 多一条未登记；登记多一条 spec 里没有的", () => {
  const extraSpec = (old) => old + `\ntest("checkout:extra 多出来的", async ({ page }) => {\n  await page.goto("/x");\n});\n`;
  const errors = run({ "e2e/acceptance/checkout.spec.ts": extraSpec });
  assert.deepEqual(codesOf(errors), ["unrecorded"]);
  assert.equal(errors[0].subject, "checkout:extra");
  const ghost = editRegistry((v) => {
    v.cases.push({ ...v.cases[1], id: "checkout:ghost" });
  });
  assert.deepEqual(codesOf(run({ [REG]: ghost })).sort(), ["intent-missing", "orphan"]); // 登记里多出来的编号，计划里也没有
});

test("RT-3 编号写法、板块不对", () => {
  const errors = run({
    [REG]: editRegistry((v) => {
      v.cases.push({ ...v.cases[1], id: "Checkout:x" });
      v.cases.push({ ...v.cases[1], id: "checkout:y", module: "shop" });
      v.cases.push({ ...v.cases[2], id: "payments:x", module: "checkout" });
    }),
  });
  const codes = codesOf(errors);
  assert.ok(codes.includes("bad-id"));
  assert.equal(codes.filter((c) => c === "bad-module").length, 2);
  assert.ok(errors.some((e) => e.code === "bad-id" && e.subject === "Checkout:x"));
});

test("RT-4 意图：plan 要出现在计划里；CR 要已批准；CR 状态不读到下一张单", () => {
  // plan 而计划里没有这个编号
  const noPlan = run({ "docs/plan.md": (t) => t.replace(/^- `payments:reject`【锁定】.*\n/m, "") });
  assert.deepEqual(codesOf(noPlan), ["intent-missing"]);
  // CR-005 待批准 → intent-not-approved；CR-004 已批准无错
  const cr = (id) => editRegistry((v) => {
    v.cases[1].intent = id;
  });
  assert.deepEqual(codesOf(run({ [REG]: cr("CR-005") })), ["intent-not-approved"]);
  assert.deepEqual(run({ [REG]: cr("CR-004") }), []);
  // CR-006 没有状态行，紧挨着已批准的 CR-007
  const changes = CHANGES + "\n### CR-006：没有状态行\n\n- 提出者与日期：x\n\n### CR-007：有状态\n\n- 状态：已批准\n";
  const e6 = run({ "docs/changes.md": changes, [REG]: cr("CR-006") });
  assert.deepEqual(codesOf(e6), ["intent-not-approved"]);
  assert.deepEqual(run({ "docs/changes.md": changes, [REG]: cr("CR-007") }), []);
  // CR 不存在
  assert.deepEqual(codesOf(run({ [REG]: cr("CR-099") })), ["intent-not-approved"]);
  assert.equal(crStatus(changes, "CR-006"), "unapproved");
  assert.equal(crStatus(changes, "CR-007"), "approved");
  assert.equal(crStatus(changes, "CR-099"), "missing");
  assert.equal(crStatus(null, "CR-004"), "missing");
});

test("RT-5 verified 与 state 不相符", () => {
  const set = (i, verified) => ({ [REG]: editRegistry((v) => {
    v.cases[i].verified = verified;
  }) });
  assert.deepEqual(codesOf(run(set(1, { state: "reference", at: null, by: null, evidence: null }))), ["bad-verified"]);
  assert.deepEqual(codesOf(run(set(1, { state: "implementation", at: null, by: null, evidence: null }))), ["bad-verified"]);
  const ref = refVerified("checkout", ["checkout:cn-address"]);
  assert.deepEqual(codesOf(run(set(0, ref))), ["bad-verified"]); // foundation 用例写 reference
  assert.deepEqual(run(set(1, ref)), []);
  assert.deepEqual(codesOf(run(set(1, { state: "reference", at: AT40, by: "e1c", evidence: "正例通过，错例被抓" }))), ["bad-verified"]); // 旧的四项写法不再合格
  assert.deepEqual(codesOf(run(set(1, { ...ref, by: "someone" }))), ["bad-verified"]);
  assert.deepEqual(codesOf(run(set(1, { ...ref, evidence: "长".repeat(201) }))), ["bad-verified"]);
  assert.deepEqual(codesOf(run(set(1, { state: "unverified", at: "a".repeat(40), by: null, evidence: null }))), ["bad-verified"]);
});

test("RT-6 skip、条件 skip、describe.skip、块内 fixme 各一条 skipped；slow 无错", () => {
  const withBody = (id, extra) => `import { expect, test } from "@playwright/test";\nimport { skipUnlessDelivered } from "../support/delivered";\n\nskipUnlessDelivered("checkout");\n${extra}`;
  const normal = `test("checkout:cn-address 大陆地址", async ({ page }) => {\n  await expect(page).toHaveTitle("x");\n});\n`;
  const cases = {
    "test.skip 带标题": `test.skip("checkout:cn-address 大陆地址", async () => {});\n`,
    "条件 skip": normal + `test.skip(!ready, "未就绪");\n`,
    "describe.skip": normal + `test.describe.skip("x", () => {});\n`,
    "块内 fixme": `test("checkout:cn-address 大陆地址", async ({ page }) => {\n  test.fixme();\n  await expect(page).toHaveTitle("x");\n});\n`,
  };
  for (const [name, body] of Object.entries(cases)) {
    const errors = run({ "e2e/acceptance/checkout.spec.ts": withBody("checkout:cn-address", body) });
    assert.deepEqual(codesOf(errors), ["skipped"], name);
  }
  const slow = withBody("checkout:cn-address", `test("checkout:cn-address 大陆地址", async ({ page }) => {\n  test.slow();\n  await expect(page).toHaveTitle("x");\n});\n`);
  assert.deepEqual(run({ "e2e/acceptance/checkout.spec.ts": slow }), []);
  // skipUnlessDelivered 不是 test. 成员调用，不算
  assert.deepEqual(run(), []);
});

test("RT-7 contracts 引用的接线编号不在接线表里：contract-unknown；表里有且互指时无错", () => {
  const withContract = { [REG]: editRegistry((v) => {
    v.cases[1].contracts = ["W-01"];
  }) };
  assert.deepEqual(codesOf(run(withContract)), ["contract-unknown"]);
  assert.deepEqual(codesOf(run({ ...withContract, "docs/wiring.md": null })).sort(), ["contract-unknown", "wiring-missing"]);
  const wiring = wiringText({ links: [linkRow("W-01", "foundation", "checkout", "checkout:cn-address", "/api/foundation/orders", "foundation:home-health")] });
  assert.deepEqual(run({ ...withContract, "docs/wiring.md": wiring }), []);
  assert.deepEqual(codesOf(run({ ...withContract, "docs/wiring.md": wiring.replace("W-01", "W-02") })).sort(), ["contract-mismatch", "contract-unknown"]);
});

test("RT-8 tokenize：字符串里的 //、正则、模板、注释、除法、未闭合", () => {
  const toks = tokenize(`const a = "a//b"; // 注释\nconst r = /a\\/b/g; /* 块\n注释 */ const t = \`x\${y}z\`; const d = a / b;\n`);
  const kinds = toks.map((t) => t.type);
  assert.equal(toks.find((t) => t.type === "str").value, "a//b");
  assert.equal(kinds.filter((k) => k === "regex").length, 1);
  assert.equal(toks.find((t) => t.type === "regex").value, "/a\\/b/g");
  assert.equal(toks.find((t) => t.type === "tpl").hasExpr, true);
  assert.ok(!toks.some((t) => /注释/.test(String(t.value))));
  const div = toks.filter((t) => t.type === "punct" && t.value === "/");
  assert.equal(div.length, 1);
  assert.equal(toks.find((t) => t.type === "regex").line, 2);
  assert.throws(() => tokenize('const a = 1;\nconst b = "abc\n'), (e) => e instanceof SyntaxError && /unterminated string at line 2/.test(e.message));
  assert.throws(() => tokenize("/* 没有结尾"), /unterminated comment at line 1/);
  assert.throws(() => tokenize("x = `abc"), /unterminated template/);
  assert.throws(() => tokenize("x = /abc\n"), /unterminated regex at line 1/);
});

test("RT-9 testBlocks：块、修饰调用、坏标题、step 不算块、交付开关深度", () => {
  const src = `import { test } from "@playwright/test";
skipUnlessDelivered("checkout");
test("checkout:a 文案", async () => {
  await test.step("x", async () => {});
  skipUnlessDelivered("checkout");
});
test.describe("组", () => {});
test.fixme("payments:b 说明", async () => {});
test(name, fn);
`;
  const r = testBlocks(src);
  assert.deepEqual(r.blocks.map((b) => b.id), ["checkout:a", "payments:b"]);
  assert.deepEqual(r.modifierCalls.map((m) => m.kind), ["fixme"]);
  assert.deepEqual(r.bad.map((b) => b.reason), ["bad-title"]);
  assert.deepEqual(r.deliveredCalls.map((c) => c.depth > 0), [false, true]);
  assert.equal(r.deliveredCalls[0].moduleId, "checkout");
  // 块范围覆盖到与 ( 配对的 )
  const b = r.blocks[0];
  assert.equal(r.tokens[b.startTok].value, "test");
  assert.equal(r.tokens[b.endTok].value, ")");
});

const specWith = (body) => `import { expect, test } from "@playwright/test";\n${body}`;
const oneCase = (inner) => specWith(`test("checkout:a x", async ({ page }) => {\n${inner}\n});\n`);

test("RT-10 diff：fill 的字面量和定位名称是数据（L2），expect 的期望值是 L1", () => {
  const base = oneCase(`  await page.getByRole("button", { name: "订阅" }).click();\n  await page.getByLabel("金额").fill("a");\n  await expect(page.getByRole("alert")).toHaveText("¥10");`);
  const fill = diffSpec(base, base.replace('fill("a")', 'fill("b")'));
  assert.equal(fill.level, "L2");
  const expected = diffSpec(base, base.replace('"¥10"', '"¥1"'));
  assert.equal(expected.level, "L1");
  assert.ok(expected.reasons.includes("expected-value-changed"));
  assert.deepEqual(expected.weakening, []);
  const name = diffSpec(base, base.replace('name: "订阅"', 'name: "订 阅"'));
  assert.equal(name.level, "L2");
});

test("RT-11 diff：定位方式改了是 L1；块外的辅助函数改了一行是 preamble-changed", () => {
  const base = oneCase(`  await expect(page.getByRole("alert")).toBeVisible();`);
  const narrowed = diffSpec(base, base.replace('page.getByRole("alert")', 'page.locator("main").getByRole("alert")'));
  assert.equal(narrowed.level, "L1");
  const withHelper = `import { expect, test } from "@playwright/test";\nconst limit = 3;\ntest("checkout:a x", async ({ page }) => {\n  await expect(page).toHaveTitle("t");\n});\n`;
  const preamble = diffSpec(withHelper, withHelper.replace("limit = 3", "limit = 4"));
  assert.equal(preamble.level, "L1");
  assert.ok(preamble.reasons.includes("preamble-changed"));
  assert.deepEqual(preamble.weakening, []);
});

// ---- 需要真提交的用例 ----
function repoWith(name, overrides = {}) {
  const repo = createRepo(name);
  const base = repo.commit(projectFiles(), "base");
  repo.branch("trusted", base);
  return { repo, base, head: (files, branch = "head") => {
    repo.branch(branch, base);
    return repo.commit(files, "change", branch);
  } };
}
const diffCli = (repo, branch, ...extra) => cli(repo.dir, "diff", "main", branch, "--trusted-ref", "trusted", ...extra);
const lastLine = (r) => r.stdout.split("\n").filter((l) => l.startsWith("SPEC-DIFF level="))[0] ?? "";

test("RT-12 diff：放松检查、交付开关、意图批准来源", () => {
  const { repo, head } = repoWith("rt12");
  const spec = projectFiles()["e2e/acceptance/checkout.spec.ts"];
  const check = (name, files, wantCode, wantText, extraArgs = [], branch = name) => {
    head(files, branch);
    const r = diffCli(repo, branch, ...extraArgs);
    assert.equal(r.status, wantCode, `${name}\n${r.stdout}${r.stderr}`);
    for (const text of [].concat(wantText)) assert.ok(r.stdout.includes(text), `${name}: 缺 ${text}\n${r.stdout}`);
    return r;
  };
  check("rm-expect", { "e2e/acceptance/checkout.spec.ts": spec.replace(/  await expect\(.*\n/, "") }, 20, "expect-removed");
  check("add-skip", { "e2e/acceptance/checkout.spec.ts": spec + 'test.describe.skip("x", () => {});\n' }, 20, "case-skipped");
  check("flag-off", { "e2e/acceptance/delivered/foundation.json": '{"delivered": false}\n' }, 20, "flag-touched");
  check("flag-on", { "e2e/acceptance/delivered/payments.json": '{"delivered": true}\n' }, 0, "flag-flip");
  const reg = (id) => ({ [REG]: editRegistry((v) => {
    v.cases[1].intent = id;
  })(projectFiles()[REG]) });
  const approved = check("intent-ok", reg("CR-004"), 10, "intent-changed");
  assert.ok(!approved.stdout.includes("intent-unapproved"));
  check("intent-pending", reg("CR-005"), 20, "intent-unapproved");
  const selfApproved = check(
    "self-approve",
    { ...reg("CR-005"), "docs/changes.md": CHANGES.replace("- 状态：待批准", "- 状态：已批准") },
    20,
    ["approval-self-edited", "intent-unapproved"],
  );
  assert.match(lastLine(selfApproved), /weakening=\d/);
  check("no-trusted", reg("CR-004"), 20, ["intent-unapproved", "trusted=none"], ["--trusted-ref", "no-such-ref"]);
  repo.dispose();
});

// 本机 ref-verify 的结果文件：写在仓库目录的 local/ref/<板块>/result.json（不进仓库），status 默认到这里读。
function writeResult(dir, module, over = {}) {
  mkdirSync(join(dir, "local/ref", module), { recursive: true });
  writeFileSync(join(dir, "local/ref", module, "result.json"), JSON.stringify({ version: 1, module, base: AT40, head: IMPL40, counted: true, verifiedCases: [`${module}:x`], ...over }));
}

test("RT-13 status：stale、invalid-ref、frozen 与 present；stale=yes、invalid-ref 让 status 退出 1", () => {
  const repo = createRepo("rt13");
  const b0 = repo.commit(projectFiles(), "b0");
  repo.setRemote("main", b0);
  repo.branch("refb", b0);
  const impl = repo.commit({ "src/impl.txt": "参考实现\n" }, "impl", "refb");
  const ids = ["checkout:cn-address"];
  const withAt = (at, over = {}) => editRegistry((v) => {
    v.cases[1].verified = refVerified("checkout", ids, at, impl, over);
  })(projectFiles()[REG]);
  const result = (over = {}) => writeResult(repo.dir, "checkout", { base: b0, head: impl, verifiedCases: ids, ...over });
  const status = (...args) => {
    const r = cli(repo.dir, "status", ...args, "--trusted-ref", b0);
    return { r, line: (id) => r.stdout.split("\n").find((l) => l.startsWith(id + " ")) ?? "" };
  };
  result();
  // 只改了 docs/ 与登记：stale=no，本机结果对得上：退出 0
  repo.commit({ [REG]: withAt(b0), "docs/plan.md": PLAN + "\n补一句。\n" }, "b1");
  let s = status("--ref", "main");
  assert.equal(s.r.status, 0, s.r.stdout + s.r.stderr);
  assert.match(s.line("checkout:cn-address"), /verified=reference stale=no present=yes frozen=yes evidence=ok/);
  assert.match(s.line("foundation:home-health"), /verified=unverified stale=- /);
  // 之后又改了 labels.ts：stale=yes，退出 1
  repo.commit({ "e2e/support/labels.ts": projectFiles()["e2e/support/labels.ts"] + "// 手改\n" }, "b2");
  s = status("--ref", "main");
  assert.match(s.line("checkout:cn-address"), /stale=yes/);
  assert.match(s.r.stdout, /REQUIRED-TESTS status cases=3 .*stale=1 /);
  assert.equal(s.r.status, 1, "stale=yes 要让 status 退出 1");
  assert.match(s.r.stdout, /stale-reference checkout:cn-address/);
  // at 不存在：invalid-ref，退出 1
  repo.commit({ [REG]: withAt("f".repeat(40)) }, "b3");
  s = status("--ref", "main");
  assert.match(s.line("checkout:cn-address"), /stale=invalid-ref/);
  assert.equal(s.r.status, 1, "invalid-ref 要让 status 退出 1");
  assert.match(s.r.stdout, /invalid-reference checkout:cn-address/);
  // 可信锁定基线上没有这条 spec：frozen=no（present=yes）
  repo.branch("nospec", b0);
  repo.commit({ "e2e/acceptance/checkout.spec.ts": null }, "x", "nospec");
  s = status("--ref", "main", "--frozen-ref", "nospec");
  assert.match(s.line("checkout:cn-address"), /present=yes frozen=no/);
  assert.match(s.line("payments:reject"), /present=yes frozen=yes/);
  // 基线引用不存在：frozen=?
  s = status("--ref", "main", "--frozen-ref", "no-such-ref");
  assert.match(s.line("checkout:cn-address"), /frozen=\?/);
  // ref 不存在：退出 2
  assert.equal(cli(repo.dir, "status", "--ref", "no-such-ref", "--trusted-ref", b0).status, 2);
  repo.dispose();
});

test("RT-33b status 对 reference 的证据逐项独立核对：候选把 at 填成自己的祖先、没有本机记录、记录与登记不符、参考实现读不到，都退出 1", () => {
  const repo = createRepo("rt33b");
  const b0 = repo.commit(projectFiles(), "foundation"); // 真正的地基基线，就是 main
  repo.setRemote("main", b0);
  repo.branch("refb", b0);
  const impl = repo.commit({ "src/impl.txt": "参考实现\n" }, "impl", "refb");
  // 地基 PR：先改了 labels.ts（这是会让 stale 变成 yes 的改动），再把登记写成"at 是自己刚才的提交"——at 之后只剩登记和文档
  repo.branch("pr", b0);
  const touched = repo.commit({ "e2e/support/labels.ts": projectFiles()["e2e/support/labels.ts"] + "// 地基之后的改动\n" }, "touch", "pr");
  const ids = ["checkout:cn-address"];
  const forge = (at, implSha, over = {}) => editRegistry((v) => {
    v.cases[1].verified = refVerified("checkout", ids, at, implSha, over);
  })(projectFiles()[REG]);
  const status = (ref) => cli(repo.dir, "status", "--ref", ref, "--trusted-ref", b0);
  const lineOf = (r, id) => r.stdout.split("\n").find((l) => l.startsWith(id + " ")) ?? "";
  // 对照：诚实的记录（at 是地基基线 b0，本机有对应的 result.json）：stale=yes（labels.ts 在 at 之后改过），退出 1
  repo.commit({ [REG]: forge(b0, impl) }, "honest", "pr");
  writeResult(repo.dir, "checkout", { base: b0, head: impl, verifiedCases: ids });
  let r = status("pr");
  assert.match(lineOf(r, "checkout:cn-address"), /stale=yes/);
  assert.equal(r.status, 1);
  // 反例：候选把 at 改成自己的祖先 touched——stale=no 了，但本机没有对应的运行结果（没有 result.json）
  repo.commit({ [REG]: forge(touched, touched) }, "forged-at", "pr");
  rmSync(join(repo.dir, "local/ref/checkout"), { recursive: true, force: true }); // 这台机器上没有做过这次验证
  writeResult(repo.dir, "other-module", {}); // 别的板块的记录不顶用
  r = status("pr");
  assert.match(lineOf(r, "checkout:cn-address"), /stale=no .* evidence=missing/, r.stdout);
  assert.equal(r.status, 1, "at 伪造成自己的祖先，status 不能退出 0\n" + r.stdout);
  assert.match(r.stdout, /evidence-missing checkout:cn-address/);
  // 本机有诚实的记录（base=b0），但登记里写的是 touched：base 对不上，mismatch
  writeResult(repo.dir, "checkout", { base: b0, head: impl, verifiedCases: ids });
  r = status("pr");
  assert.match(lineOf(r, "checkout:cn-address"), /stale=no .* evidence=mismatch/, r.stdout);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /evidence-mismatch checkout:cn-address/);
  // 记录与登记对得上，但本机记录里实际验证的用例不含登记的那条、或 counted=false：mismatch
  repo.commit({ [REG]: forge(b0, impl) }, "honest2", "pr");
  for (const over of [{ verifiedCases: ["checkout:other"] }, { counted: false }, { head: touched }, { module: "payments" }]) {
    writeResult(repo.dir, "checkout", { base: b0, head: impl, verifiedCases: ids, ...over });
    r = status("pr");
    assert.match(lineOf(r, "checkout:cn-address"), /evidence=mismatch/, JSON.stringify(over));
  }
  // 参考实现提交读不到：invalid-reference
  repo.commit({ [REG]: forge(b0, "c".repeat(40)) }, "no-impl", "pr");
  writeResult(repo.dir, "checkout", { base: b0, head: "c".repeat(40), verifiedCases: ids });
  r = status("pr");
  assert.match(r.stdout, /invalid-reference checkout:cn-address：impl/);
  assert.equal(r.status, 1);
  // --results 指向别处的目录，同样要对得上；路径含 .. 退出 2
  assert.equal(cli(repo.dir, "status", "--ref", "pr", "--trusted-ref", b0, "--results", "../x").status, 2);
  repo.dispose();
});

test("RT-33c check 对 reference 的结构化字段：evidence 不是 REF-VERIFY 末行、base/head/板块/条数对不上、有未抓到的变异、cases 缺自己或混入别的板块、同板块各条不一致，各一条 bad-verified", () => {
  const set = (verified, i = 1) => ({ [REG]: editRegistry((v) => {
    v.cases[i].verified = verified;
  }) });
  const good = refVerified("checkout", ["checkout:cn-address"]);
  assert.deepEqual(run(set(good)), []);
  const bad = (name, verified) => assert.deepEqual(codesOf(run(set(verified))), ["bad-verified"], name);
  bad("evidence 随便写", { ...good, evidence: "正例通过，错例被抓" });
  bad("base 与 at 不符", { ...good, evidence: refEvidence("checkout", "c".repeat(40), IMPL40) });
  bad("head 与 impl 不符", { ...good, evidence: refEvidence("checkout", AT40, "c".repeat(40)) });
  bad("板块不符", { ...good, evidence: refEvidence("payments", AT40, IMPL40) });
  bad("有变异没被抓到", { ...good, evidence: refEvidence("checkout", AT40, IMPL40, 1, { survived: 1 }) });
  bad("counted=no", { ...good, evidence: refEvidence("checkout", AT40, IMPL40, 1, { counted: "no" }) });
  bad("verified 条数与 cases 不符", { ...good, evidence: refEvidence("checkout", AT40, IMPL40, 2) });
  bad("cases 缺自己", { ...good, cases: ["checkout:other"] });
  bad("cases 混入别的板块", { ...good, cases: ["checkout:cn-address", "payments:reject"] });
  bad("cases 为空", { ...good, cases: [] });
  bad("impl 不是 40 位", { ...good, impl: "xyz" });
  bad("少一个键", (({ impl, ...rest }) => rest)(good));
  // 同一板块两条 reference 用例：at 或 impl 不同，或 cases 不是恰好这两条
  const two = (second) => ({ [REG]: editRegistry((v) => {
    v.cases.push({ ...v.cases[1], id: "checkout:b" });
    v.cases[1].verified = refVerified("checkout", ["checkout:cn-address", "checkout:b"]);
    v.cases[2 + 1].verified = second;
  }), "docs/plan.md": (t) => t + "\n- `checkout:b`【锁定】备用\n", "e2e/acceptance/checkout.spec.ts": (t) => t + `\ntest("checkout:b 备用", async ({ page }) => {\n  await page.goto("/b");\n});\n` });
  const okTwo = run(two(refVerified("checkout", ["checkout:cn-address", "checkout:b"])));
  assert.deepEqual(okTwo, [], JSON.stringify(okTwo));
  assert.ok(codesOf(run(two(refVerified("checkout", ["checkout:cn-address", "checkout:b"], "c".repeat(40))))).includes("bad-verified"));
  assert.ok(codesOf(run(two(refVerified("checkout", ["checkout:b"])))).includes("bad-verified"));
});

test("RT-14 命令行：check 在默认目录通过；diff 给不存在的引用退出 2；check 按可信引用核对批准", () => {
  const dir = makeFixtureDir("rt14a");
  writeProject(dir);
  assert.equal(cli(dir, "check").status, 0);
  assert.equal(cli(dir, "frobnicate").status, 2);
  removeFixtureDir(dir);
  const repo = createRepo("rt14");
  const first = repo.commit(projectFiles(), "base");
  assert.equal(cli(repo.dir, "diff", "main", "no-such-ref").status, 2);
  assert.equal(cli(repo.dir, "diff", "no-such-ref", "main").status, 2);
  // 可信引用上 CR-004 待批准，PR 树里是已批准
  repo.branch("trusted", first);
  repo.commit({ "docs/changes.md": CHANGES.replace("### CR-004：加一项功能\n\n- 提出者与日期：你，2026-01-01\n- 批准（你，日期）：2026-01-02\n- 状态：已批准", "### CR-004：加一项功能\n\n- 提出者与日期：你，2026-01-01\n- 批准（你，日期）：\n- 状态：待批准") }, "pending", "trusted");
  writeProject(repo.dir, { [REG]: editRegistry((v) => {
    v.cases[1].intent = "CR-004";
  }) });
  const r = cli(repo.dir, "check", "--trusted-ref", "trusted");
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stdout, /intent-not-approved-on-main/);
  // 没有可信引用：打印提示，只核对 PR 树，通过
  const r2 = cli(repo.dir, "check", "--trusted-ref", "no-such-ref");
  assert.equal(r2.status, 0, r2.stdout);
  assert.match(r2.stdout, /批准来源未核对/);
  repo.dispose();
});

// ---- M4B 批1 审查修复：E2 动作 8a 的批准来源只认 main 上固定提交 ----
const approvedChanges = (cr) => CHANGES.replace("### CR-005：改一个规则\n\n- 提出者与日期：你，2026-01-03\n- 批准（你，日期）：\n- 状态：待批准", `### ${cr}：改一个规则\n\n- 提出者与日期：你，2026-01-03\n- 批准（你，日期）：2026-01-04\n- 状态：已批准`);
const intentTo = (cr) => editRegistry((v) => {
  v.cases[1].intent = cr;
});

test("RT-32 status：地基 PR 自带 docs/changes.md 写已批准、main 上没有对应批准 → intent 不是 ok，退出 1", () => {
  const repo = createRepo("rt32");
  const main0 = repo.commit(projectFiles(), "main"); // main 上 CR-004 已批准，CR-005 待批准，没有 CR-006
  // 地基 PR：自己把 CR-005 改成已批准、自己加一张已批准的 CR-006，登记引用它们
  repo.branch("pr", main0);
  repo.commit({ "docs/changes.md": approvedChanges("CR-005") + "\n### CR-006：自己加的\n\n- 提出者与日期：你，2026-01-05\n- 批准（你，日期）：2026-01-06\n- 状态：已批准\n", [REG]: intentTo("CR-005")(projectFiles()[REG]) }, "pr", "pr");
  const status = (...args) => cli(repo.dir, "status", "--ref", "pr", "--trusted-ref", main0, ...args);
  let r = status();
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /checkout:cn-address intent=not-on-main /);
  assert.match(r.stdout, /intent-not-approved-on-main/);
  assert.match(r.stdout, /intent-ok=2 /); // 另两条 intent 是 plan
  // 登记引用候选提交自己加的 CR-006（可信记录里压根没有这张单）：同样不是 ok
  repo.commit({ [REG]: intentTo("CR-006")(projectFiles()[REG]) }, "pr2", "pr");
  r = status();
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /checkout:cn-address intent=not-on-main /);
  // 对照：main 上本来就已批准的 CR-004 → ok，退出 0
  repo.commit({ [REG]: intentTo("CR-004")(projectFiles()[REG]) }, "pr3", "pr");
  r = status();
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /checkout:cn-address intent=ok /);
  assert.match(r.stdout, /intent-ok=3 /);
  repo.dispose();
});

test("RT-33 status：缺可信引用、不是 40 位提交号、提交不存在、提交上没有 docs/changes.md → 退出 2，输出列明路径（未核验）", () => {
  const repo = createRepo("rt33");
  const main0 = repo.commit(projectFiles(), "main");
  repo.branch("nochg", main0);
  const noChanges = repo.commit({ "docs/changes.md": null }, "no-changes", "nochg");
  const bareStatus = cli(repo.dir, "status", "--ref", "main");
  assert.equal(bareStatus.status, 2, bareStatus.stdout);
  assert.match(bareStatus.stdout, /缺 --trusted-ref/);
  const branchName = cli(repo.dir, "status", "--ref", "main", "--trusted-ref", "main");
  assert.equal(branchName.status, 2);
  assert.match(branchName.stdout, /40 位/);
  const absent = cli(repo.dir, "status", "--ref", "main", "--trusted-ref", "f".repeat(40));
  assert.equal(absent.status, 2, absent.stdout);
  assert.match(absent.stdout, new RegExp("REQUIRED-TESTS status unverified: .*" + "f".repeat(40) + ":docs/changes\\.md"));
  const noFile = cli(repo.dir, "status", "--ref", "main", "--trusted-ref", noChanges);
  assert.equal(noFile.status, 2, noFile.stdout);
  assert.match(noFile.stdout, new RegExp("unverified: .*" + noChanges + ":docs/changes\\.md"));
  assert.ok(!/intent=ok/.test(noFile.stdout), "未核验时不输出逐条 intent=ok");
  // 对照：给对提交号就通过
  assert.equal(cli(repo.dir, "status", "--ref", "main", "--trusted-ref", main0).status, 0);
  repo.dispose();
});

test("RT-34 check --require-trusted：缺引用、不是提交号、提交上没有 docs/changes.md → 退出 2；可信记录里待批准 → 1；已批准 → 0；不带开关保持原样", () => {
  const repo = createRepo("rt34");
  const main0 = repo.commit(projectFiles(), "main");
  repo.branch("nochg", main0);
  const noChanges = repo.commit({ "docs/changes.md": null }, "no-changes", "nochg");
  writeProject(repo.dir, { [REG]: intentTo("CR-005"), "docs/changes.md": approvedChanges("CR-005") }); // 工作树里自己批准了 CR-005
  const check = (...args) => cli(repo.dir, "check", ...args);
  assert.equal(check("--require-trusted").status, 2);
  assert.equal(check("--require-trusted", "--trusted-ref", "main").status, 2);
  const noFile = check("--require-trusted", "--trusted-ref", noChanges);
  assert.equal(noFile.status, 2, noFile.stdout);
  assert.match(noFile.stdout, new RegExp("check unverified: .*" + noChanges + ":docs/changes\\.md"));
  const absent = check("--require-trusted", "--trusted-ref", "e".repeat(40));
  assert.equal(absent.status, 2, absent.stdout);
  const pending = check("--require-trusted", "--trusted-ref", main0); // main 上 CR-005 待批准
  assert.equal(pending.status, 1, pending.stdout);
  assert.match(pending.stdout, /intent-not-approved-on-main/);
  writeProject(repo.dir, { [REG]: intentTo("CR-004") });
  assert.equal(check("--require-trusted", "--trusted-ref", main0).status, 0);
  // 不带开关：没有可信引用仍只打提示（CI 里的 pnpm acceptance 就是这样）
  assert.equal(check("--trusted-ref", "e".repeat(40)).status, 0);
  repo.dispose();
});

test("RT-27 登记与 spec 一起被删而计划仍标【锁定】：plan-uncovered；去掉标记则无错", () => {
  const gone = {
    "e2e/acceptance/payments.spec.ts": null,
    [REG]: editRegistry((v) => {
      v.cases = v.cases.filter((c) => c.module !== "payments");
    }),
  };
  assert.deepEqual(codesOf(run(gone)), ["plan-uncovered"]);
  assert.deepEqual(run({ ...gone, "docs/plan.md": (t) => t.replace("`payments:reject`【锁定】", "`payments:reject`") }), []);
  // 登记在、spec 不在：同样 plan-uncovered（外加 orphan）
  const codes = codesOf(run({ "e2e/acceptance/payments.spec.ts": null }));
  assert.ok(codes.includes("plan-uncovered") && codes.includes("orphan"));
});

test("RT-28 子目录、重复编号、标题带表达式、分词失败、交付开关写法", () => {
  const sub = run({ "e2e/acceptance/sub/x.spec.ts": specText("checkout", "checkout:cn-address", "重复") });
  assert.ok(codesOf(sub).includes("bad-location"));
  const dupSpec = projectFiles()["e2e/acceptance/checkout.spec.ts"];
  assert.ok(codesOf(run({ "e2e/acceptance/checkout.spec.ts": dupSpec + dupSpec.slice(dupSpec.indexOf("test(")) })).includes("dup-case"));
  assert.ok(codesOf(run({ "e2e/acceptance/checkout.spec.ts": (t) => t + "test(`${a}`, async () => {});\n" })).includes("bad-title"));
  assert.ok(codesOf(run({ "e2e/acceptance/checkout.spec.ts": (t) => t + 'const broken = "abc\n' })).includes("bad-spec"));
  const guard = (body) => codesOf(run({ "e2e/acceptance/payments.spec.ts": body })).filter((c) => c === "delivered-guard").length;
  const original = projectFiles()["e2e/acceptance/payments.spec.ts"];
  assert.equal(guard(original.replace('skipUnlessDelivered("payments");\n', "")), 1); // 缺
  assert.equal(guard(original.replace('skipUnlessDelivered("payments");\n', 'skipUnlessDelivered("payments");\nskipUnlessDelivered("payments");\n')), 1); // 两次
  assert.equal(guard(original.replace('\nskipUnlessDelivered("payments");\n', "\n").replace("  await page.goto", '  skipUnlessDelivered("payments");\n  await page.goto')), 1); // 写在块里
  assert.equal(guard(original.replace('skipUnlessDelivered("payments")', 'skipUnlessDelivered("checkout")')), 1); // 板块 ID 与文件名不符
  assert.equal(guard(original), 0);
});

test("RT-29 diff 的合并基点：目标分支在分叉后新增的断言不算本 PR 删的", () => {
  const repo = createRepo("rt29");
  const base = repo.commit(projectFiles(), "base");
  repo.branch("pr", base);
  repo.commit({ "e2e/acceptance/foundation.spec.ts": (projectFiles()["e2e/acceptance/foundation.spec.ts"]).replace('fill("张三")', 'fill("李四")') }, "pr change", "pr");
  const checkout = projectFiles()["e2e/acceptance/checkout.spec.ts"];
  repo.commit({ "e2e/acceptance/checkout.spec.ts": checkout.replace("  await expect", '  await expect(page).toHaveTitle("t");\n  await expect') }, "target adds expect", "main");
  const r = cli(repo.dir, "diff", "main", "pr", "--trusted-ref", "main");
  assert.equal(r.status, 0, r.stdout);
  assert.ok(!r.stdout.includes("checkout.spec.ts"), r.stdout);
  const m = /expect=(\d+)->(\d+)/.exec(r.stdout);
  assert.equal(m[1], m[2]);
  repo.dispose();
});

test("RT-30 diff：子目录新增 spec、匹配器改了、夹具改了", () => {
  const { repo, head } = repoWith("rt30");
  head({ "e2e/acceptance/sub/x.spec.ts": specText("checkout", "checkout:other", "x") }, "sub");
  let r = diffCli(repo, "sub");
  assert.equal(r.status, 20, r.stdout);
  assert.match(r.stdout, /bad-location/);
  const checkout = projectFiles()["e2e/acceptance/checkout.spec.ts"];
  head({ "e2e/acceptance/checkout.spec.ts": checkout.replace("toHaveText", "toContainText") }, "matcher");
  r = diffCli(repo, "matcher");
  assert.equal(r.status, 10, r.stdout);
  assert.match(r.stdout, /matcher-changed/);
  head({ "e2e/fixtures/data/seed.json": '{"phone": "13800000000"}\n' }, "fixture");
  r = diffCli(repo, "fixture");
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /e2e\/fixtures\/data\/seed\.json L2/);
  assert.match(r.stdout, /夹具内容是否改变业务结果，审查者按 S3 判断/);
  repo.dispose();
});

test("RT-31 diff：名称表冻结副本——只改名称单元格是 L2，改角色或只改 labels.ts 是 L1", () => {
  const { repo, head } = repoWith("rt31");
  const files = projectFiles();
  const md = files["e2e/support/labels.md"];
  const regen = (text) => renderLabels(parseLabelTable(text));
  const renamed = md.replace("| 提交订单 |", "| 提交订单！|");
  head({ "e2e/support/labels.md": renamed, "e2e/support/labels.ts": regen(renamed) }, "names");
  let r = diffCli(repo, "names");
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /labels\.md L2 names-changed/);
  assert.match(r.stdout, /labels\.ts L2 follows-labels\.md/);
  const reroled = md.replace("| button |", "| link |");
  head({ "e2e/support/labels.md": reroled, "e2e/support/labels.ts": regen(reroled) }, "role");
  r = diffCli(repo, "role");
  assert.equal(r.status, 10, r.stdout);
  assert.match(r.stdout, /labels\.md L1 labels-structure/);
  head({ "e2e/support/labels.ts": files["e2e/support/labels.ts"].replace("提交订单", "提交定单") }, "ts-only");
  r = diffCli(repo, "ts-only");
  assert.equal(r.status, 10, r.stdout);
  assert.match(r.stdout, /labels\.ts L1 labels-ts-only/);
  // labels.md 改了、labels.ts 没跟着重新生成：diff 只列 labels.md（漂移由 pnpm acceptance 的 gen-labels --check 报）
  head({ "e2e/support/labels.md": renamed }, "no-regen");
  r = diffCli(repo, "no-regen");
  assert.equal(r.status, 0, r.stdout);
  assert.ok(!r.stdout.includes("labels.ts"), r.stdout);
  repo.dispose();
});

test("delta 与 json 助手：只含与默认文件树不同的路径", () => {
  const d = delta({ "docs/plan.md": null, "e2e/new.txt": "x", [REG]: (t) => t });
  assert.deepEqual(Object.keys(d).sort(), ["docs/plan.md", "e2e/new.txt"]);
  assert.equal(d["docs/plan.md"], null);
  assert.equal(json({ a: 1 }), '{\n  "a": 1\n}\n');
});

// ---- 2.2：接线表、服务端契约表、proofs ----
const W = (text) => ({ "docs/wiring.md": text });
// RT-15 的完整双表夹具：modules 加 admin；登记加 foundation: 四条与 admin:list-orders；两条跨板块接线
function full() {
  const extraPlan = "\n- 地基夹具：`foundation:fixture-auth`、`foundation:cleanup`、`foundation:delete-grant`、`foundation:table-rw`、`admin:list-orders`\n";
  const foundationSpec = (old) => old + ["fixture-auth", "cleanup", "delete-grant", "table-rw"].map((n) => `\ntest("foundation:${n} 说明", async ({ page }) => {\n  await page.goto("/");\n});\n`).join("");
  return {
    "docs/modules.json": json({ modules: [...MODULES.modules, { id: "admin", dependsOn: ["foundation"], writablePaths: ["src/features/admin/**"] }] }),
    "docs/plan.md": (old) => old + extraPlan,
    "e2e/acceptance/foundation.spec.ts": foundationSpec,
    "e2e/acceptance/admin.spec.ts": specText("admin", "admin:list-orders", "订单列表"),
    [REG]: editRegistry((v) => {
      const add = (id, module) => v.cases.push({ ...v.cases[0], id, module });
      ["fixture-auth", "cleanup", "delete-grant", "table-rw"].forEach((n) => add("foundation:" + n, "foundation"));
      add("admin:list-orders", "admin");
      v.cases.find((c) => c.id === "checkout:cn-address").contracts = ["W-01", "W-02"];
      v.cases.find((c) => c.id === "admin:list-orders").contracts = ["W-01"];
    }),
    "docs/wiring.md": wiringText({
      links: [
        linkRow("W-01", "foundation", "checkout、admin", "checkout:cn-address、admin:list-orders", "/api/foundation/orders", "foundation:table-rw"),
        linkRow("W-02", "admin", "checkout", "checkout:cn-address", "src/features/admin/orders.ts#listOrders", "admin:list-orders"),
      ],
      server: [serverRow("S-01", "夹具授权", "foundation:fixture-auth"), serverRow("S-02", "清理", "foundation:cleanup"), serverRow("S-03", "删除授权", "foundation:delete-grant"), serverRow("S-04", "表读写", "foundation:table-rw")],
    }),
  };
}
const withWiring = (mutate) => {
  const f = full();
  const text = f["docs/wiring.md"];
  return { ...f, "docs/wiring.md": mutate(text) };
};
const errs = (overrides) => run(overrides);

test("RT-15 完整双表夹具：check 无错", () => {
  assert.deepEqual(errs(full()), []);
});

test("RT-16 去掉删除授权一行：server-missing-kind，点出缺哪类", () => {
  const e = errs(withWiring((t) => t.split("\n").filter((l) => !l.startsWith("| S-03")).join("\n")));
  assert.deepEqual(codesOf(e), ["server-missing-kind"]);
  assert.match(e[0].message, /删除授权/);
});

test("RT-17 没有写入型用例：不适用一行（理由够长）无错；括号内为空或太短 wiring-table", () => {
  const na = (reason) => W(wiringText({ links: [], serverNA: `服务端契约：不适用（${reason}）` }));
  assert.deepEqual(errs(na("只读站点，没有写入")), []);
  assert.deepEqual(codesOf(errs(na(""))), ["wiring-table", "wiring-table"]);
  assert.deepEqual(codesOf(errs(na("无"))).includes("wiring-table"), true);
});

test("RT-18 服务端契约的证明用例写成业务用例或写成空：proof-unknown", () => {
  const swap = (v) => withWiring((t) => t.replace("| 测试身份，凭据 E2E_SECRET（e2e 工作流与预览同名） | 200 | 401 | 干净 | foundation:fixture-auth |", `| 测试身份，凭据 E2E_SECRET（e2e 工作流与预览同名） | 200 | 401 | 干净 | ${v} |`));
  assert.ok(codesOf(errs(swap("checkout:cn-address"))).includes("proof-unknown"));
  const blank = errs(swap(""));
  assert.ok(codesOf(blank).includes("proof-unknown"));
  assert.ok(codesOf(blank).includes("wiring-cell"));
});

test("RT-19 接线的消费者不在 docs/modules.json：wiring-module", () => {
  const e = errs(withWiring((t) => t.replace("checkout、admin", "shop")));
  assert.ok(codesOf(e).includes("wiring-module"));
});

test("RT-20 有业务板块的用例而没有 docs/wiring.md：wiring-missing", () => {
  assert.ok(codesOf(errs({ ...full(), "docs/wiring.md": null })).includes("wiring-missing"));
});

test("RT-21 证明用例按提供者归属：提供者是 foundation 却写业务用例、提供者是 admin 却写 foundation 用例，各一条 proof-unknown", () => {
  const e = errs(withWiring((t) => t.replace("| foundation:table-rw |\n| W-02", "| admin:list-orders |\n| W-02").replace(/\| admin:list-orders \|\n\n/, "| foundation:table-rw |\n\n")));
  assert.equal(codesOf(e).filter((c) => c === "proof-unknown").length, 2, JSON.stringify(e));
});

test("RT-22 消费者用例写别的板块的、写空：consumer-case", () => {
  const other = errs(withWiring((t) => t.replace("checkout:cn-address、admin:list-orders", "payments:reject")));
  assert.ok(codesOf(other).includes("consumer-case"));
  const blank = errs(withWiring((t) => t.replace("checkout:cn-address、admin:list-orders", "")));
  assert.ok(codesOf(blank).includes("consumer-case"));
});

test("RT-23 contracts 与消费者用例互指：登记少引用、接线表少列，各一条 contract-mismatch", () => {
  const a = errs({ ...full(), [REG]: (old) => {
    const v = JSON.parse(full()[REG](old));
    v.cases.find((c) => c.id === "admin:list-orders").contracts = [];
    return json(v);
  } });
  assert.ok(a.some((e) => e.code === "contract-mismatch" && e.subject === "admin:list-orders"), JSON.stringify(a));
  const b = errs(withWiring((t) => t.replace("| W-02 | admin | checkout | checkout:cn-address |", "| W-02 | admin | checkout | admin:list-orders |")));
  assert.ok(b.some((e) => e.code === "contract-mismatch" && e.subject === "checkout:cn-address"), JSON.stringify(b));
});

test("RT-24 占位实现留空：wiring-cell", () => {
  assert.ok(codesOf(errs(withWiring((t) => t.replace("无：上游交付后放行 | admin:list-orders", " | admin:list-orders")))).includes("wiring-cell"));
});

test("contract-unknown：登记引用的接线编号不在接线表里", () => {
  const e = errs({ ...full(), [REG]: (old) => {
    const v = JSON.parse(full()[REG](old));
    v.cases.find((c) => c.id === "checkout:cn-address").contracts.push("W-09");
    return json(v);
  } });
  assert.ok(e.some((x) => x.code === "contract-unknown"));
});

const SAMPLE = JSON.parse(readFileSync(new URL("./helpers/playwright-report-sample.json", import.meta.url), "utf8"));
function proofsFixture() {
  const wiring = parseWiring(wiringText({
    links: [
      linkRow("W-01", "foundation", "checkout", "checkout:cn-address", "/a", "foundation:table-rw"),
      // runProofs 只读"提供者"和"证明用例"两格：W-03～W-05 写成 foundation 提供，好在样例报告上覆盖 flaky、duplicate、timeout；W-06 是业务板块提供的
      linkRow("W-03", "foundation", "checkout", "checkout:cn-address", "/b", "payments:reject"),
      linkRow("W-04", "foundation", "checkout", "checkout:cn-address", "/c", "payments:dup"),
      linkRow("W-05", "foundation", "admin", "admin:list-orders", "/d", "checkout:cn-address"),
      linkRow("W-06", "admin", "checkout", "checkout:cn-address", "/e", "admin:list-orders"),
    ],
    server: [serverRow("S-01", "夹具授权", "foundation:fixture-auth"), serverRow("S-02", "清理", "foundation:cleanup"), serverRow("S-03", "删除授权", "foundation:delete-grant"), serverRow("S-04", "表读写", "foundation:table-rw")],
  }));
  const records = { cases: ["fixture-auth", "cleanup", "delete-grant", "table-rw"].map((n) => ({ id: "foundation:" + n })) };
  return { wiring, records };
}

test("RT-25 proofs：逐条 ok / fail:failed / skipped / flaky / duplicate / timeout / missing，末行与逐行一致；全过退出 0", () => {
  const { wiring, records } = proofsFixture();
  const r = runProofs({ reportJson: SAMPLE, records, wiring });
  assert.equal(r.code, 1);
  const line = (id, p) => r.out.find((l) => l.startsWith(`PROOF ${id}@${p} `));
  assert.equal(line("foundation:fixture-auth", "desktop"), "PROOF foundation:fixture-auth@desktop ok");
  assert.equal(line("foundation:delete-grant", "mobile"), "PROOF foundation:delete-grant@mobile fail:failed");
  assert.equal(line("foundation:table-rw", "mobile"), "PROOF foundation:table-rw@mobile fail:skipped");
  assert.equal(line("payments:reject", "desktop"), "PROOF payments:reject@desktop fail:flaky");
  assert.equal(line("payments:dup", "desktop"), "PROOF payments:dup@desktop fail:duplicate");
  assert.equal(line("checkout:cn-address", "desktop"), "PROOF checkout:cn-address@desktop fail:timeout");
  // 业务板块提供的证明（W-06 admin:list-orders）不在地基的证明门禁里：交付开关关着，它在 admin 交付时随它的验收一起跑
  assert.equal(line("admin:list-orders", "desktop"), undefined);
  assert.equal(line("admin:list-orders", "mobile"), undefined);
  const fails = r.out.filter((l) => / fail:/.test(l)).length;
  const last = r.out.at(-1);
  assert.match(last, /^PROOFS cases=\d+ pass=\d+ fail=\d+ missing=0$/);
  assert.equal(Number(/fail=(\d+)/.exec(last)[1]), fails);
  // 缺一条：报告里没有的用例记 missing
  const gap = runProofs({ reportJson: { suites: [] }, records, wiring });
  assert.match(gap.out.join("\n"), /evidence-invalid/);
  assert.equal(gap.code, 1);
  const gap2 = runProofs({ reportJson: { suites: [{ title: "f", suites: [{ title: "g", specs: [{ title: "other:x 无关", tests: [{ projectName: "desktop", status: "expected", results: [{ status: "passed" }] }] }] }] }] }, records, wiring });
  assert.match(gap2.out.at(-1), /pass=0 fail=0 missing=\d+/);
  assert.equal(gap2.code, 1);
  // 全部通过的报告
  const specs = [...new Set([...wiring.links.flatMap((l) => l.proof), ...wiring.server.flatMap((x) => x.proof)])].map((id) => ({
    title: id + " 说明",
    tests: ["desktop", "mobile"].map((p) => ({ projectName: p, status: "expected", results: [{ status: "passed" }] })),
  }));
  const ok = runProofs({ reportJson: { suites: [{ title: "f", suites: [{ title: "g", specs }] }] }, records, wiring });
  assert.equal(ok.code, 0, ok.out.join("\n"));
  assert.match(ok.out.at(-1), /fail=0 missing=0$/);
  // 报告里只有地基提供的证明（业务板块的证明还跑不了）：照样全过
  const foundationOnly = [...new Set([...wiring.links.filter((l) => l.provider === "foundation").flatMap((l) => l.proof), ...wiring.server.flatMap((x) => x.proof)])];
  const onlyFoundation = runProofs({ reportJson: { suites: [{ title: "f", suites: [{ title: "g", specs: specs.filter((sp) => foundationOnly.some((id) => sp.title.startsWith(id + " "))) }] }] }, records, wiring });
  assert.equal(onlyFoundation.code, 0, onlyFoundation.out.join("\n"));
  assert.ok(!onlyFoundation.out.some((l) => l.startsWith("PROOF admin:list-orders@")));
});

// ---- M4B 批2 审查修复 ⑤：proofs 的证据要与运行、候选提交绑定；空证据按失败 ----
const SHA = "1".repeat(40);
const allPassFor = (ids) => ({
  stats: { startTime: "2026-12-20T00:00:00.000Z" },
  suites: [{ title: "f", suites: [{ title: "g", specs: ids.map((id) => ({
    title: id + " 说明",
    tests: ["desktop", "mobile"].map((p) => ({ projectName: p, status: "expected", results: [{ status: "passed" }] })),
  })) }] }],
});
const sha256 = (text) => createHash("sha256").update(text).digest("hex");
const RUN = { id: 77, head_sha: SHA, conclusion: "success", event: "deployment_status", path: ".github/workflows/e2e.yml@refs/heads/main", repository: { full_name: "o/r" } };
function proofsDir(name, { report = allPassFor(["foundation:home-health"]), run = RUN, bindingOver = {}, files } = {}) {
  const dir = makeFixtureDir(name);
  writeProject(dir);
  mkdirSync(join(dir, "local/e2e/art/test-results"), { recursive: true });
  const reportText = JSON.stringify(report);
  writeFileSync(join(dir, "local/e2e/art/test-results/report.json"), reportText);
  const binding = { version: 1, sha: SHA, runId: "77", runAttempt: "1", repository: "o/r", workflow: "test preview e2e", files: files ?? [{ path: "test-results/report.json", sha256: sha256(reportText) }], ...bindingOver };
  writeFileSync(join(dir, "local/e2e/art/e2e-binding.json"), JSON.stringify(binding));
  writeFileSync(join(dir, "local/e2e/run.json"), JSON.stringify(run));
  return dir;
}
const proofsArgs = (over = {}) => ["proofs", "--report", over.report ?? "local/e2e/art/test-results/report.json", "--binding", over.binding ?? "local/e2e/art/e2e-binding.json", "--run", over.run ?? "local/e2e/run.json", "--sha", over.sha ?? SHA];

test("RT-25b proofs 命令行：绑定成立且证明用例都过退出 0；缺参数、sha 不是 40 位、路径含 .. 退出 2", () => {
  const dir = proofsDir("rt25b");
  const r = cli(dir, ...proofsArgs());
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout.trim().split("\n").at(-1), /^PROOFS cases=1 pass=2 fail=0 missing=0$/);
  assert.equal(cli(dir, "proofs", "--report", "local/e2e/art/test-results/report.json").status, 2, "缺 --binding、--run、--sha");
  assert.equal(cli(dir, ...proofsArgs({ sha: "abc" })).status, 2);
  assert.equal(cli(dir, ...proofsArgs({ report: "../x.json" })).status, 2);
  assert.equal(cli(dir, ...proofsArgs({ report: "local/e2e/none.json" })).status, 2);
  removeFixtureDir(dir);
});

test("RT-35 证据绑定的反例：sha、运行编号、运行头、运行结论、事件、工作流、仓库、报告哈希、报告不在记录里，各自退出 1 且不输出 PROOF 行", () => {
  const cases = [
    ["候选提交号不符", { sha: "2".repeat(40) }, null, /binding-sha-mismatch|run-head-mismatch/],
    ["记录里的运行编号与 gh 取到的不同", { bindingOver: { runId: "78" } }, null, /run-id-mismatch/],
    ["运行是别的提交上的", { run: { ...RUN, head_sha: "2".repeat(40) } }, null, /run-head-mismatch/],
    ["运行没成功", { run: { ...RUN, conclusion: "failure" } }, null, /run-not-success/],
    ["事件不是 deployment_status", { run: { ...RUN, event: "pull_request" } }, null, /run-event-unexpected/],
    ["不是 e2e.yml 的运行", { run: { ...RUN, path: ".github/workflows/other.yml@refs/heads/main" } }, null, /run-workflow-unexpected/],
    ["不带 @ 的别的工作流", { run: { ...RUN, path: ".github/workflows/other.yml" } }, null, /run-workflow-unexpected/],
    ["前缀相同的别的文件", { run: { ...RUN, path: ".github/workflows/e2e.yml.bak" } }, null, /run-workflow-unexpected/],
    ["仓库不符", { run: { ...RUN, repository: { full_name: "evil/r" } } }, null, /run-repository-mismatch/],
    ["记录里没有这份报告", { files: [{ path: "test-results/other.json", sha256: "0".repeat(64) }] }, null, /report-not-in-binding/],
    ["报告的哈希不符", { files: [{ path: "test-results/report.json", sha256: "0".repeat(64) }] }, null, /report-hash-mismatch/],
    ["记录版本不对", { bindingOver: { version: 2 } }, null, /binding-malformed/],
  ];
  for (const [name, setup, , pattern] of cases) {
    const dir = proofsDir("rt35", setup);
    const r = cli(dir, ...proofsArgs({ sha: setup.sha }));
    assert.equal(r.status, 1, name + "\n" + r.stdout + r.stderr);
    assert.match(r.stdout, /PROOFS evidence-invalid/, name);
    assert.match(r.stdout, pattern, name);
    assert.ok(!/^PROOF /m.test(r.stdout), name + "：绑定不成立时不给逐条结果");
    removeFixtureDir(dir);
  }
  // 绑定成立后才按报告判定：报告里证明用例失败仍是 1，但原因是 PROOF 行
  const dir = proofsDir("rt35b", { report: { ...allPassFor([]), suites: allPassFor(["foundation:other"]).suites } });
  const r = cli(dir, ...proofsArgs());
  assert.equal(r.status, 1);
  assert.match(r.stdout, /PROOF foundation:home-health@desktop fail:missing/);
  removeFixtureDir(dir);
});

test("RT-36 空证据按失败：报告没有 suites、一条结果都解析不出、有业务板块用例却没有任何要证明的用例（cases=0）", () => {
  const { wiring, records } = proofsFixture();
  const one = (id) => ({ suites: [{ title: "f", suites: [{ title: "g", specs: [{ title: id + " x", tests: ["desktop", "mobile"].map((p) => ({ projectName: p, status: "expected", results: [{ status: "passed" }] })) }] }] }] });
  for (const bad of [{}, { suites: [] }, { suites: [{ title: "f", specs: [] }] }, null]) {
    const r = runProofs({ reportJson: bad, records, wiring });
    assert.equal(r.code, 1, JSON.stringify(bad));
    assert.match(r.out.join("\n"), /evidence-invalid/);
  }
  // 有业务板块的用例，接线表与服务端契约表的证明用例都空，登记里也没有 foundation: 用例：cases=0 不能算通过
  const emptyWiring = parseWiring(wiringText({ links: [], serverNA: "服务端契约：不适用（只读站点，没有写入）" }));
  const business = { cases: [{ id: "checkout:cn-address" }] };
  const r = runProofs({ reportJson: one("checkout:cn-address"), records: business, wiring: emptyWiring });
  assert.equal(r.code, 1, r.out.join("\n"));
  assert.match(r.out.join("\n"), /evidence-invalid: 没有任何要证明的用例/);
  assert.match(r.out.at(-1), /^PROOFS cases=0 /);
  // 对照：登记里一条业务用例都没有（只有地基自己没有写入型用例）时，cases=0 不算失败
  const none = runProofs({ reportJson: one("x:y"), records: { cases: [] }, wiring: emptyWiring });
  assert.equal(none.code, 0, none.out.join("\n"));
});

test("RT-37 checkBinding 纯函数：全部成立无问题；sha 不是 40 位也算问题", () => {
  const reportText = "{}";
  const binding = { version: 1, sha: SHA, runId: 77, repository: "o/r", files: [{ path: "a/b.json", sha256: sha256(reportText) }] };
  assert.deepEqual(checkBinding({ binding, run: RUN, sha: SHA, reportRel: "a/b.json", reportSha256: sha256(reportText) }), []);
  // GitHub 对 deployment_status 触发的运行实测 path 不带 "@<ref>"（2026-12-30）：这种也要认
  assert.deepEqual(checkBinding({ binding, run: { ...RUN, path: ".github/workflows/e2e.yml" }, sha: SHA, reportRel: "a/b.json", reportSha256: sha256(reportText) }), []);
  assert.ok(checkBinding({ binding, run: RUN, sha: "abc", reportRel: "a/b.json", reportSha256: sha256(reportText) }).includes("sha-invalid"));
  assert.deepEqual(checkBinding({ binding: null, run: RUN, sha: SHA, reportRel: "a", reportSha256: "x" }), ["binding-malformed"]);
  assert.ok(checkBinding({ binding, run: null, sha: SHA, reportRel: "a", reportSha256: "x" }).includes("run-malformed"));
});

test("RT-38 e2e.yml 的绑定步骤：写 e2e-binding.json 且一并上传；脚本在 bash 里实际跑出的记录能通过 checkBinding", () => {
  const text = readFileSync(new URL("../../workflows/e2e.yml", import.meta.url), "utf8");
  assert.match(text, /path: \|\n\s+playwright-report\/\n\s+test-results\/\n\s+e2e-binding\.json\n/, "产物里带上绑定记录");
  const stepAt = text.indexOf("DEPLOYMENT_SHA: ${{ needs.deploy.outputs.sha }}\n        run: |");
  assert.ok(stepAt > 0, "有绑定步骤，提交号取自 deploy 任务的输出");
  assert.match(text.slice(text.lastIndexOf("      - ", stepAt), stepAt), /if: \$\{\{ always\(\) \}\}/, "测试失败时也写记录");
  const block = /run: \|\n((?: {10}.*\n)+)/.exec(text.slice(stepAt))[1].split("\n").map((l) => l.slice(10)).join("\n");
  const probe = spawnSync("bash", ["-c", "command -v sha256sum"], { encoding: "utf8" });
  if (probe.status !== 0) return; // 没有 bash 或 sha256sum 的机器上只做上面的文本核对
  const dir = makeFixtureDir("rt38");
  mkdirSync(join(dir, "test-results"), { recursive: true });
  mkdirSync(join(dir, "playwright-report"), { recursive: true });
  const reportText = JSON.stringify(allPassFor(["foundation:home-health"]));
  writeFileSync(join(dir, "test-results/report.json"), reportText);
  writeFileSync(join(dir, "playwright-report/we ird$name.json"), "{}"); // 文件名含空格和 $：不进记录
  const r = spawnSync("bash", ["-c", block], { cwd: dir, encoding: "utf8", env: { ...process.env, DEPLOYMENT_SHA: SHA, GITHUB_RUN_ID: "77", GITHUB_RUN_ATTEMPT: "1", GITHUB_REPOSITORY: "o/r", GITHUB_WORKFLOW: "test preview e2e" } });
  assert.equal(r.status, 0, r.stderr);
  const binding = JSON.parse(readFileSync(join(dir, "e2e-binding.json"), "utf8"));
  assert.equal(binding.sha, SHA);
  assert.deepEqual(binding.files.map((f) => f.path), ["test-results/report.json"]);
  assert.deepEqual(checkBinding({ binding, run: RUN, sha: SHA, reportRel: "test-results/report.json", reportSha256: sha256(reportText) }), []);
  removeFixtureDir(dir);
});

test("RT-26 parseReport：每个编号×项目的结果与报错，重复条目的数组长度为 2", () => {
  const m = parseReport(SAMPLE);
  assert.equal(m.get("payments:dup@desktop").length, 2);
  assert.equal(m.get("payments:dup@mobile").length, 1);
  assert.deepEqual(m.get("foundation:fixture-auth@desktop"), [{ status: "expected", last: "passed", error: "" }]);
  const f = m.get("foundation:delete-grant@mobile")[0];
  assert.deepEqual([f.status, f.last], ["unexpected", "failed"]);
  assert.match(f.error, /expect\(received\)/);
  assert.deepEqual(m.get("payments:reject@desktop")[0], { status: "flaky", last: "passed", error: "" });
  assert.equal(m.get("foundation:table-rw@mobile")[0].last, "skipped");
  assert.equal(m.get("checkout:cn-address@desktop")[0].last, "timedOut");
});
