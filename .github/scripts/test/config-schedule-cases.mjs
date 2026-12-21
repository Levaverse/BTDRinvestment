// config-schedule.mjs（M3A 1.8b）：命令行在夹具上的 18 个用例（S1～S18），每条同时断言退出码和输出行。
// 与位置无关：脚本与样例都按本文件的相对位置解析，在源仓库和生成的项目里都成立。
// 夹具写在 fixtureRoot() 下的 m3a-config-schedule/，结束时删除。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { makeFixtureDir, removeFixtureDir } from "./helpers/fixture-root.mjs";

const script = fileURLToPath(new URL("../../../.ai/bin/config-schedule.mjs", import.meta.url));
const samplePath = fileURLToPath(new URL("../../../docs/intake-checklist.sample.json", import.meta.url));
const SHA = "0123456789abcdef0123456789abcdef01234567";

const mod = (id, dependsOn = ["foundation"]) => ({ id, dependsOn, writablePaths: ["src/" + id + "/**"] });
const MODULES = [mod("foundation", []), mod("storefront"), mod("payments"), mod("reports"), mod("search", ["reports"])];

// 一项只写脚本要读的字段；consumers 简写成 [步骤, 消耗方, need]
const item = (id, batch, verify, consumers, status = "not_started") => ({
  id, batch, status, verify_step: verify,
  consumers: consumers.map(([step, by, need]) => ({ step, by, need })),
});

let base;
before(() => { base = makeFixtureDir("m3a-config-schedule"); });
after(() => { removeFixtureDir(base); });

// 在 base/<name>/ 下写 docs/intake-checklist.json 和 docs/modules.json，返回目录
function fixture(name, items, { modules = MODULES, schema = 2 } = {}) {
  const dir = join(base, name);
  mkdirSync(join(dir, "docs"), { recursive: true });
  writeFileSync(join(dir, "docs", "intake-checklist.json"), JSON.stringify({ schema_version: schema, items }, null, 2));
  writeFileSync(join(dir, "docs", "modules.json"), JSON.stringify({ modules }, null, 2));
  return dir;
}

function run(dir, ...args) {
  const r = spawnSync(process.execPath, [script, ...args], { cwd: dir, encoding: "utf8" });
  assert.equal(r.error, undefined);
  return { code: r.status, out: r.stdout, err: r.stderr, all: r.stdout + r.stderr, lines: r.stdout.split("\n") };
}

const has = (r, line) => assert.ok(r.lines.includes(line), "缺这一行：" + line + "\n--- 实际输出 ---\n" + r.out);
const lacks = (r, text) => assert.ok(!r.out.includes(text), "不该有：" + text + "\n--- 实际输出 ---\n" + r.out);
const counts = (h, s, a) => "预期断点：硬断点 " + h + " 个，软断点 " + s + " 个，已接受 " + a + " 个";

const S1 = () => [
  item("db", 1, "D1", [["F1", "storefront", "mock"]]),
  item("rules", 1, "E3", [["F1", "ci", "mock"]]),
];
const S2 = (status = "not_started") => [item("stripe", 2, "E3", [["F1", "payments", "real"]], status)];
const S3 = (status = "not_started") => [item("rice", 3, "F2", [["F1", "reports", "mock"]], status)];

test("S1 c5：第 1 批按计划后续验证，不算断点", () => {
  const r = run(fixture("s1", S1()), "--at", "c5");
  assert.equal(r.code, 0, r.all);
  has(r, "配置排程（检查点：C5 首次排程；排的是 F1 第 1 轮）");
  has(r, "storefront  第1轮可跑");
  has(r, "按计划后续验证：db（D1 门禁）、rules（按计划在 E3 验）");
  has(r, counts(0, 0, 0));
  has(r, "- 无");
  assert.ok(r.lines.some((l) => l.startsWith("E3 带迁移真实链路：C5 时还没有。")));
  lacks(r, "流水线");
});

test("S2 c5：第 2 批、real 的消耗只是软断点，并列进请确认", () => {
  const r = run(fixture("s2", S2()), "--at", "c5");
  assert.equal(r.code, 0, r.all);
  has(r, "payments  第1轮在 Mock 上可跑（真实验证要等：stripe（第2批））");
  has(r, "请确认（按 real 处理）：payments·stripe");
  has(r, counts(0, 1, 0));
  has(r, "- payments：照常在 Mock 上做完，只把要真实 stripe 才能验的验收用例留到对应批次配好之后；板块不拆。");
  has(r, "storefront  第1轮可跑");
});

test("S3 c5：第 3 批的 mock 缺口让板块跑不起来，依赖它的板块（沿 dependsOn 传递）随它", () => {
  const r = run(fixture("s3", S3()), "--at", "c5");
  assert.equal(r.code, 1, r.all);
  has(r, "reports  第1轮跑不起来（Mock 路径缺：rice（第3批））");
  has(r, "search  第1轮跑不起来（依赖的 reports 跑不起来）");
  has(r, "storefront  第1轮可跑");
  has(r, counts(1, 0, 0));
  assert.ok(r.lines.some((l) => l.startsWith("- reports：Mock 路径要用 rice，第1轮跑不起来。三选一：")));
  has(r, "- search：依赖 reports，随它一起跑不起来，或去掉这条依赖。");
  // 传递：shelf 依赖 search，desk 依赖 storefront 和 search（只列跑不起来的那个）；
  // late 在板块表里排在 search 前面，结果不能取决于板块表的先后
  const deep = [MODULES[0], MODULES[1], mod("late", ["search"]), ...MODULES.slice(2), mod("shelf", ["search"]), mod("desk", ["storefront", "search"])];
  const t = run(fixture("s3-deep", S3(), { modules: deep }), "--at", "c5");
  assert.equal(t.code, 1, t.all);
  has(t, "late  第1轮跑不起来（依赖的 search 跑不起来）");
  has(t, "shelf  第1轮跑不起来（依赖的 search 跑不起来）");
  has(t, "desk  第1轮跑不起来（依赖的 search 跑不起来）");
  has(t, counts(1, 0, 0));
});

test("S4 c5 --accept：已接受的硬断点不计入退出码，板块照常派出", () => {
  const dir = fixture("s4", S3());
  const r = run(dir, "--at", "c5", "--accept", "reports");
  assert.equal(r.code, 0, r.all);
  has(r, "reports  第1轮跑不起来，已接受：本批照常派出，缺东西时按搁置规则停下（Mock 路径缺：rice（第3批））");
  has(r, "search  第1轮可跑");
  has(r, counts(0, 0, 1));
  const t = run(dir, "--at", "c5", "--accept=reports,search");
  assert.equal(t.code, 0, t.all);
  has(t, counts(0, 0, 1));
  assert.equal(run(dir, "--at", "c5", "--accept", "foundation").code, 1); // 没有硬断点的板块写进 --accept 不改结果
});

test("S5 c5：流水线 mock 缺口是流水线硬断点", () => {
  const r = run(fixture("s5", [item("ci-vars", 2, "E3", [["F1", "ci", "mock"]])]), "--at", "c5");
  assert.equal(r.code, 1, r.all);
  has(r, "流水线  缺：ci-vars（第2批）——F1 跑不起来");
  has(r, counts(1, 0, 0));
  has(r, "- 流水线：ci-vars 是 F1 的流水线必需项，F1 开跑前必须配好并验证；属于第 2、3 批的考虑提前到第 1 批。");
  has(r, "storefront  第1轮可跑");
});

test("S6 e-end：第 1 批没验完是缺口，D1 门禁漏项另有标签", () => {
  const r = run(fixture("s6", S1()), "--at", "e-end", "--e3", "passed:" + SHA);
  assert.equal(r.code, 1, r.all);
  has(r, "storefront  第1轮跑不起来（Mock 路径缺：db（第1批，D1 门禁漏项））");
  has(r, "流水线  缺：rules（第1批，应在 E3 验，还没验证）——F1 跑不起来");
  has(r, counts(2, 0, 0));
  has(r, "- db：第 1 批的项在 E 开跑前（D1 门禁）或它的 D1 就该验完，先补上。");
  has(r, "- rules：第 1 批的项在 E 开跑前（D1 门禁）或它的 E3 就该验完，先补上。");
  lacks(r, "按计划后续验证");
});

test("S7 e-end：E3 没确认通过就是一个硬断点（failed 与 not-run 文字相同），passed 带提交号后清零", () => {
  const dir = fixture("s7", [item("db", 1, "D1", [["F1", "storefront", "mock"]], "verified")]);
  const notRun = run(dir, "--at", "e-end");
  assert.equal(notRun.code, 1, notRun.all);
  has(notRun, counts(1, 0, 0));
  assert.ok(notRun.out.includes("E3 带迁移真实链路：没有确认通过（已记为硬断点）。"));
  has(notRun, "- E3：带迁移的真实链路还没确认通过，先跑通再开 F1；跑通后用 --e3 passed:<那次链路的 integration 提交号> 重跑。");
  const failed = run(dir, "--at", "e-end", "--e3", "failed");
  assert.equal(failed.code, 1, failed.all);
  assert.equal(failed.out, notRun.out);
  const passed = run(dir, "--at", "e-end", "--e3", "passed:" + SHA);
  assert.equal(passed.code, 0, passed.all);
  has(passed, counts(0, 0, 0));
  assert.ok(passed.out.includes("E3 带迁移真实链路：已确认通过，链路提交 " + SHA.slice(0, 12) + "。"));
  lacks(passed, SHA.slice(0, 13));
  lacks(passed, "- E3：");
});

test("S8 --e3 passed 不带提交号、提交号不合格、参数不全或不认识，都是退出 2", () => {
  const dir = fixture("s8", S1());
  for (const args of [
    ["--at", "e-end", "--e3", "passed"],
    ["--at", "e-end", "--e3", "passed:"],
    ["--at", "e-end", "--e3", "passed:" + SHA.toUpperCase()],
    ["--at", "e-end", "--e3", "passed:" + SHA.slice(1)],
    ["--at", "e-end", "--e3", "passed:" + SHA + "0"],
    ["--at", "e-end", "--e3", "maybe"],
    [],
    ["--at", "later"],
    ["--at"],
    ["--at", "c5", "--accept"],
    ["--at", "c5", "--accept", ","],
    ["--at", "c5", "--nosuch"],
  ]) {
    const r = run(dir, ...args);
    assert.equal(r.code, 2, JSON.stringify(args) + "\n" + r.all);
    assert.equal(r.out, "", JSON.stringify(args));
    assert.ok(r.err.includes("用法：node .ai/bin/config-schedule.mjs"), JSON.stringify(args));
  }
  assert.ok(run(dir, "--at", "e-end", "--e3", "passed").err.includes("40 位小写十六进制"));
  const empty = join(base, "empty-project");
  mkdirSync(empty, { recursive: true });
  const missing = run(empty, "--at", "c5");
  assert.equal(missing.code, 2);
  assert.ok(missing.err.includes("读不到接入清单"));
});

test("S9 e-end：第 2 批的项验过了，板块第 1 轮可跑，退出 0", () => {
  const r = run(fixture("s9", S2("verified")), "--at", "e-end", "--e3", "passed:" + SHA);
  assert.equal(r.code, 0, r.all);
  has(r, "payments  第1轮可跑");
  has(r, counts(0, 0, 0));
  has(r, "请确认（按 real 处理）：payments·stripe"); // 请确认列所有 F1 的 real 消耗，和项验没验无关
});

test("S10 f1-round1：排的是第 2 轮", () => {
  const r = run(fixture("s10", S3("verified")), "--at", "f1-round1", "--e3", "passed:" + SHA);
  assert.equal(r.code, 0, r.all);
  assert.ok(r.lines[0].includes("排的是 F1 第 2 轮"));
  assert.ok(r.lines[0].includes("F1 第一轮之后"));
  has(r, "reports  第2轮可跑");
  has(r, "search  第2轮可跑");
  const t = run(fixture("s10-open", S3()), "--at", "f1-round1", "--e3", "passed:" + SHA);
  assert.equal(t.code, 1, t.all);
  has(t, "reports  第2轮跑不起来（Mock 路径缺：rice（第3批））");
  assert.ok(t.lines.some((l) => l.startsWith("- reports：Mock 路径要用 rice，第2轮跑不起来。")));
});

test("S11 c5：F2 的人工窗口只是软断点，不影响板块", () => {
  const r = run(fixture("s11", [item("tg", 3, "F2", [["F2", "maintainer", "real"]])]), "--at", "c5");
  assert.equal(r.code, 0, r.all);
  has(r, "人工窗口  要等：tg（第3批）");
  has(r, counts(0, 1, 0));
  has(r, "storefront  第1轮可跑");
});

test("S12 只有 D3 的消耗方（不在 F1、F2）的项，不影响任何板块行，也不算断点或按计划后续验证", () => {
  const items = [item("runner-box", 1, "D3", [["D3", "runner", "mock"]])];
  const r = run(fixture("s12", items), "--at", "c5");
  assert.equal(r.code, 0, r.all);
  for (const id of ["storefront", "payments", "reports", "search"]) has(r, id + "  第1轮可跑");
  has(r, counts(0, 0, 0));
  lacks(r, "流水线");
  lacks(r, "runner-box");
  const later = run(fixture("s12-e-end", items), "--at", "e-end", "--e3", "passed:" + SHA);
  assert.equal(later.code, 0, later.all);
  lacks(later, "runner-box");
  has(later, counts(0, 0, 0));
});

test("S13 c5：foundation 的 F1 消耗按流水线处理", () => {
  const r = run(fixture("s13", [item("blob", 2, "E3", [["F1", "foundation", "mock"]])]), "--at", "c5");
  assert.equal(r.code, 1, r.all);
  has(r, "流水线  缺：blob（第2批）——F1 跑不起来");
  assert.ok(!r.lines.some((l) => l.startsWith("foundation")));
  has(r, counts(1, 0, 0));
  // 流水线的其余情况只是软断点：F1 real、F2 mock
  const soft = run(fixture("s13-soft", [
    item("blob", 2, "E3", [["F1", "foundation", "real"]]),
    item("cdn", 3, "F2", [["F2", "ci", "mock"]]),
  ]), "--at", "c5");
  assert.equal(soft.code, 0, soft.all);
  has(soft, "流水线  真实验证要等：blob（第2批）、cdn（第3批）");
  has(soft, counts(0, 2, 0));
});

test("S14 c5：同一板块的几个缺口只出一行，同一项的多个消耗方不重复计数", () => {
  const items = [
    item("x", 3, "F2", [["F1", "payments", "mock"]]),
    item("y", 2, "E3", [["F1", "payments", "real"]]),
  ];
  const r = run(fixture("s14", items), "--at", "c5");
  assert.equal(r.code, 1, r.all);
  has(r, "payments  第1轮跑不起来（Mock 路径缺：x（第3批））；另有真实验证要等：y（第2批）");
  assert.equal(r.lines.filter((l) => l.startsWith("payments")).length, 1);
  has(r, counts(1, 1, 0));
  // 同一项在同一板块既有 F1 mock 又有 F2 real：只算一个硬断点，不再另算软断点
  const same = run(fixture("s14-same", [item("z", 3, "F2", [["F2", "payments", "real"], ["F1", "payments", "mock"], ["F2", "payments", "mock"]])]), "--at", "c5");
  assert.equal(same.code, 1, same.all);
  has(same, "payments  第1轮跑不起来（Mock 路径缺：z（第3批））");
  has(same, counts(1, 0, 0));
});

test("S15 consumers 引用板块表里没有的消耗方，或 --accept 里有板块表没有的 ID，都退出 2 并点名", () => {
  const dir = fixture("s15", [item("odd", 2, "E3", [["F1", "nosuch", "mock"]])]);
  const r = run(dir, "--at", "c5");
  assert.equal(r.code, 2, r.all);
  assert.ok(r.all.includes("odd 的 consumers 引用了板块表里没有的 nosuch"), r.all);
  const t = run(fixture("s15-accept", S1()), "--at", "c5", "--accept", "nosuch");
  assert.equal(t.code, 2, t.all);
  assert.ok(t.all.includes("nosuch"), t.all);
  assert.equal(t.out, "");
});

test("S16 清单不是 schema v2、板块表缺 foundation、板块 ID 是保留字，都退出 2", () => {
  const v1 = run(fixture("s16-v1", S1(), { schema: 1 }), "--at", "c5");
  assert.equal(v1.code, 2, v1.all);
  assert.ok(v1.err.includes("清单不是 schema v2，先运行 python3 -I .ai/bin/validate_intake.py docs/intake-checklist.json"), v1.all);
  const noFoundation = run(fixture("s16-nofound", S1(), { modules: MODULES.slice(1) }), "--at", "c5");
  assert.equal(noFoundation.code, 2, noFoundation.all);
  assert.ok(noFoundation.err.includes("板块表不合格："), noFoundation.all);
  for (const reserved of ["ci", "runner", "maintainer"]) {
    const r = run(fixture("s16-" + reserved, S1(), { modules: [...MODULES, mod(reserved)] }), "--at", "c5");
    assert.equal(r.code, 2, r.all);
    assert.ok(r.all.includes("保留字"), r.all);
    assert.ok(r.err.includes("板块 ID " + reserved + " 是保留字，C3 生成板块表时就要避开"), r.all);
  }
  const bad = fixture("s16-item", [{ id: "x", batch: 4, status: "not_started", verify_step: "D1", consumers: [] }]);
  const batch = run(bad, "--at", "c5");
  assert.equal(batch.code, 2, batch.all);
  assert.ok(batch.err.includes("x 的 batch 要写 1、2 或 3"), batch.all);
  writeFileSync(join(bad, "docs", "intake-checklist.json"), "{ not json");
  assert.equal(run(bad, "--at", "c5").code, 2);
});

test("S17 --json：能解析，板块状态、软断点数和请确认项都在", () => {
  const r = run(fixture("s17", S2()), "--at", "c5", "--json");
  assert.equal(r.code, 0, r.all);
  const data = JSON.parse(r.out);
  assert.equal(data.at, "c5");
  assert.equal(data.round, 1);
  assert.equal(data.modules.find((m) => m.id === "payments").state, "mock-only");
  assert.deepEqual(data.modules.find((m) => m.id === "payments").reasons,
    [{ kind: "soft", item: "stripe", batch: 2, label: "（第2批）" }]);
  assert.equal(data.modules.find((m) => m.id === "storefront").state, "ok");
  assert.equal(data.soft, 1);
  assert.equal(data.hard, 0);
  assert.equal(data.accepted, 0);
  assert.ok(data.confirmReal.some((e) => e.module === "payments" && e.item === "stripe"));
  assert.deepEqual(data.e3, { state: "not-run" });
  assert.deepEqual(data.pipeline, []);
  assert.deepEqual(data.maintainer, []);
  // 硬断点、接受、依赖、流水线、人工窗口、按计划后续验证、E3 的形状
  const items = [...S3(), item("tg", 3, "F2", [["F2", "maintainer", "real"]]), item("ci-vars", 2, "E3", [["F1", "ci", "mock"]]),
    item("db", 1, "D1", [["F1", "storefront", "mock"]])];
  const dir = fixture("s17-more", items);
  const blocked = JSON.parse(run(dir, "--at", "c5", "--json").out);
  assert.equal(blocked.modules.find((m) => m.id === "reports").state, "blocked");
  assert.deepEqual(blocked.modules.find((m) => m.id === "search").reasons, [{ kind: "follows", upstream: "reports" }]);
  assert.deepEqual(blocked.pipeline, [{ item: "ci-vars", batch: 2, kind: "hard" }]);
  assert.deepEqual(blocked.maintainer, [{ item: "tg", batch: 3 }]);
  assert.deepEqual(blocked.planned, [{ item: "db", source: "D1 门禁" }]);
  assert.equal(blocked.hard, 2);
  assert.equal(blocked.soft, 1);
  const accepted = run(dir, "--at", "e-end", "--accept", "reports", "--e3", "passed:" + SHA, "--json");
  assert.equal(accepted.code, 1);
  const a = JSON.parse(accepted.out);
  assert.equal(a.modules.find((m) => m.id === "reports").state, "accepted");
  assert.equal(a.accepted, 1);
  assert.deepEqual(a.e3, { state: "passed", sha: SHA });
});

test("S18 模板自带的样例清单（板块表只有 foundation）能喂给排程", () => {
  const dir = fixture("s18", [], { modules: [mod("foundation", [])] });
  const r = run(dir, "--at", "c5", "--checklist", samplePath);
  assert.equal(r.code, 0, r.all);
  assert.match(r.out, /^预期断点：硬断点 0 个，/m);
  assert.ok(r.lines.some((l) => l.startsWith("按计划后续验证：")));
  const e = run(dir, "--at", "e-end", "--checklist", samplePath);
  assert.equal(e.code, 1, e.all);
  assert.ok(e.out.includes("D1 门禁漏项"));
  assert.ok(e.out.includes("没有确认通过（已记为硬断点）"));
});
