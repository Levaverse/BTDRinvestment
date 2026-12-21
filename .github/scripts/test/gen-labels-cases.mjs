// gen-labels.mjs 与 acceptance-lib.mjs 的用例（M4B 1.12，G-1 到 G-15）。计划文本内联；命令行用例在夹具目录里用子进程跑。
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { parseLabelTable, renderFrozen, renderLabels, run, writeAll } from "../../../.ai/bin/gen-labels.mjs";
import { parseMarkdownTables, safeRelPath, safeWriteTarget, sectionByHeading } from "../../../.ai/bin/acceptance-lib.mjs";
import { makeFixtureDir, removeFixtureDir } from "./helpers/fixture-root.mjs";

const SCRIPT = fileURLToPath(new URL("../../../.ai/bin/gen-labels.mjs", import.meta.url));

const TABLE = [
  "| 键 | 位置 | 角色 | 名称（zh） | 名称（en） |",
  "|---|---|---|---|---|",
  "| checkout.hkAddress.recipient | 香港收货表单 | textbox | 收货人 | Recipient |",
  "| checkout.hkAddress.phone | 香港收货表单 | textbox | 手机号（+852） | — |",
  "| checkout.hkAddress.region | 香港收货表单 | textbox | 地区 | Region |",
  "| checkout.submit | 结算页 | button | 提交订单 | Place order |",
].join("\n");

const plan = (table = TABLE, head = "## 5. 界面名称表（由地基锁进 e2e/support/labels.ts）") =>
  `# 计划\n\n## 4. 其他\n\n正文。\n\n${head}\n\n说明一句。\n\n${table}\n\n## 6. 其他\n\n| a | b |\n|---|---|\n| 1 | 2 |\n`;

const EXPECTED = `// 生成文件，不要手改。来源：e2e/support/labels.md（E1 时由计划的"界面名称表"一节冻结而来）；生成器：node .ai/bin/gen-labels.mjs
// 改名称：改 labels.md 里那一行，再运行 node .ai/bin/gen-labels.mjs --frozen，两个文件放在同一个提交里。
export const labels = {
  "checkout.hkAddress.recipient": { role: "textbox", name: { "zh": "收货人", "en": "Recipient" } },
  "checkout.hkAddress.phone": { role: "textbox", name: { "zh": "手机号（+852）" } },
  "checkout.hkAddress.region": { role: "textbox", name: { "zh": "地区", "en": "Region" } },
  "checkout.submit": { role: "button", name: { "zh": "提交订单", "en": "Place order" } },
} as const;

export const groups = {
  "checkout.hkAddress": ["checkout.hkAddress.recipient", "checkout.hkAddress.phone", "checkout.hkAddress.region"],
  "checkout": ["checkout.submit"],
} as const;

export type LabelKey = keyof typeof labels;
`;

function fixture(name, files = {}) {
  const dir = makeFixtureDir(name);
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(join(dir, rel, ".."), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
  return dir;
}
const cli = (dir, ...args) => spawnSync(process.execPath, [SCRIPT, ...args], { cwd: dir, encoding: "utf8" });
const read = (dir, rel) => readFileSync(join(dir, rel), "utf8");
const messages = (parsed) => parsed.errors.map((e) => `${e.line}:${e.message}`).join("\n");

test("G-1 名称表解析、labels.ts 与 groups 逐字符合预期", () => {
  const parsed = parseLabelTable(plan());
  assert.deepEqual(parsed.errors, []);
  assert.equal(parsed.found, true);
  assert.deepEqual(parsed.langs, ["zh", "en"]);
  assert.equal(parsed.rows.length, 4);
  assert.equal(renderLabels(parsed), EXPECTED);
  assert.match(renderFrozen(parsed), /^<!-- 冻结副本：来源 docs\/plan\.md/);
  assert.ok(parsed.sectionText.startsWith("## 5. 界面名称表"));
  assert.ok(parsed.sectionText.endsWith("| checkout.submit | 结算页 | button | 提交订单 | Place order |"));
});

test("G-2 一格里用斜线拼多个控件（蓝染 #57 的形状）被拒，错误带行号", () => {
  const bad = TABLE.replace("| 手机号（+852） | — |", "| 收货人 / 手机号（+852）/ 地区 | — |");
  const parsed = parseLabelTable(plan(bad));
  assert.equal(parsed.errors.length, 1);
  assert.match(parsed.errors[0].message, /一格只写一个控件/);
  assert.equal(parsed.errors[0].line, 14);
  // 斜线与空白不相邻（URL、2/3 之类）不算
  const ok = TABLE.replace("| 收货人 |", "| 收货人/备注 |");
  assert.deepEqual(parseLabelTable(plan(ok)).errors, []);
});

test("G-3 连续两个空白、反引号里的首空格各一条错误", () => {
  const two = parseLabelTable(plan(TABLE.replace("| 地区 |", "| 地  区 |")));
  assert.equal(two.errors.length, 1);
  assert.match(two.errors[0].message, /连续两个空白/);
  const lead = parseLabelTable(plan(TABLE.replace("| 地区 |", "| ` 地区` |")));
  assert.equal(lead.errors.length, 1);
  assert.match(lead.errors[0].message, /首尾空白/);
  // 反引号包住、里面没有问题的合法
  assert.deepEqual(parseLabelTable(plan(TABLE.replace("| 地区 |", "| `地区` |"))).errors, []);
});

test("G-4 键重复；同组两行同角色同名", () => {
  const dup = parseLabelTable(plan(TABLE + "\n| checkout.submit | 结算页 | button | 提交 | Submit |"));
  assert.equal(dup.errors.length, 1);
  assert.match(dup.errors[0].message, /键重复/);
  const same = parseLabelTable(plan(TABLE + "\n| checkout.hkAddress.mobile | 香港收货表单 | textbox | 手机号（+852） | Mobile |"));
  assert.equal(same.errors.length, 1);
  assert.match(same.errors[0].message, /同组两个控件同角色同名，定位器会有歧义/);
  // 角色不同则不冲突
  const other = parseLabelTable(plan(TABLE + "\n| checkout.hkAddress.mobile | 香港收货表单 | text | 手机号（+852） | Mobile |"));
  assert.deepEqual(other.errors, []);
});

test("G-5 表头问题：未知列、缺列、语言列重复；行列数不对", () => {
  const extra = TABLE.replace("| 名称（en） |\n|---|---|---|---|---|", "| 名称（en） | 备注 |\n|---|---|---|---|---|---|");
  assert.match(messages(parseLabelTable(plan(extra))), /未知列：备注/);
  const noKey = ["| 角色 | 名称（zh） |", "|---|---|", "| button | 提交 |"].join("\n");
  assert.match(messages(parseLabelTable(plan(noKey))), /缺列：键/);
  const twice = ["| 键 | 角色 | 名称（zh） | 名称（zh） |", "|---|---|---|---|", "| a.b | button | 提交 | 提交 |"].join("\n");
  assert.match(messages(parseLabelTable(plan(twice))), /语言列重复/);
  const short = TABLE.replace("| checkout.submit | 结算页 | button | 提交订单 | Place order |", "| checkout.submit | 结算页 | button | 提交订单 |");
  const parsed = parseLabelTable(plan(short));
  assert.equal(parsed.errors.length, 1);
  assert.match(parsed.errors[0].message, /^第 16 行列数不对/);
  assert.equal(parsed.errors[0].line, 16);
});

test("G-6 只解析第一张表；代码围栏里的假标题不算", () => {
  const parsed = parseLabelTable(plan());
  assert.equal(parsed.rows.length, 4);
  const fenced = "# 计划\n\n```md\n## 界面名称表\n```\n\n## 5. 界面名称表\n\n" + TABLE + "\n";
  const p2 = parseLabelTable(fenced);
  assert.equal(p2.found, true);
  assert.equal(p2.headingLine, 7);
  assert.deepEqual(p2.errors, []);
  // 围栏里的表格不算表格
  const onlyFenced = "## 界面名称表\n\n```\n| 键 | 角色 | 名称（zh） |\n|---|---|---|\n| a.b | button | 订阅 |\n```\n";
  assert.match(messages(parseLabelTable(onlyFenced)), /有名称表标题但没有表格/);
});

test("G-7 命令行：无开关写两个文件，--check 通过，--lint 能报错，越界路径退出 2", () => {
  const dir = fixture("gl-g7", { "docs/plan.md": plan() });
  let r = cli(dir);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /LABELS written rows=4/);
  assert.equal(read(dir, "e2e/support/labels.ts"), EXPECTED);
  assert.ok(existsSync(join(dir, "e2e/support/labels.md")));
  r = cli(dir, "--check");
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /LABELS ok rows=4/);
  r = cli(dir, "--lint");
  assert.equal(r.status, 0);
  assert.match(r.stdout, /LABELS lint ok rows=4/);
  writeFileSync(join(dir, "docs/plan.md"), plan(TABLE.replace("| 地区 |", "| 收货人 / 手机号 / 地区 |")));
  r = cli(dir, "--lint");
  assert.equal(r.status, 1);
  assert.match(r.stdout, /docs\/plan\.md:\d+ .*一格只写一个控件/);
  assert.match(r.stdout, /LABELS errors=1/);
  r = cli(dir, "--plan", "../x.md");
  assert.equal(r.status, 2);
  r = cli(dir, "--plan", "/etc/x.md");
  assert.equal(r.status, 2);
  r = cli(dir, "--nonsense");
  assert.equal(r.status, 2);
  r = cli(dir, "--lint", "--check");
  assert.equal(r.status, 2);
  r = cli(dir, "--plan", "docs/missing.md");
  assert.equal(r.status, 2);
  removeFixtureDir(dir);
});

test("G-8 计划没有名称表：生成件都不存在 → none；有其一 → orphan", () => {
  const dir = fixture("gl-g8", { "docs/plan.md": "# 计划\n\n没有名称表。\n" });
  let r = cli(dir, "--check");
  assert.equal(r.status, 0);
  assert.match(r.stdout, /LABELS none/);
  assert.equal(cli(dir).status, 0);
  assert.match(cli(dir).stdout, /LABELS none/);
  assert.equal(existsSync(join(dir, "e2e")), false);
  mkdirSync(join(dir, "e2e/support"), { recursive: true });
  writeFileSync(join(dir, "e2e/support/labels.ts"), "// x\n");
  r = cli(dir, "--check");
  assert.equal(r.status, 1);
  assert.match(r.stdout, /LABELS orphan/);
  removeFixtureDir(dir);
  const dir2 = fixture("gl-g8b", { "docs/plan.md": "# 计划\n", "e2e/support/labels.md": "x\n" });
  assert.match(cli(dir2, "--check").stdout, /LABELS orphan/);
  assert.equal(cli(dir2, "--lint").status, 0);
  removeFixtureDir(dir2);
});

test("G-9 同一计划生成两次字节相同，不含 CR，以单个换行结尾", () => {
  const a = parseLabelTable(plan());
  const b = parseLabelTable(plan());
  assert.equal(renderLabels(a), renderLabels(b));
  assert.equal(renderFrozen(a), renderFrozen(b));
  for (const text of [renderLabels(a), renderFrozen(a)]) {
    assert.ok(!text.includes("\r"));
    assert.ok(text.endsWith("\n") && !text.endsWith("\n\n"));
  }
  // CRLF 的计划也得到同样的输出
  assert.equal(renderLabels(parseLabelTable(plan().replace(/\n/g, "\r\n"))), renderLabels(a));
});

test("G-10 parseMarkdownTables：转义的竖线、对齐冒号、标题路径", () => {
  const text = "# 一\n\n## 二\n\n| a | b\\|c | d |\n|:---|:---:|---:|\n| 1 | x\\|y | 3 |\n\n后面。\n| 不是表 |\n";
  const t = parseMarkdownTables(text);
  assert.equal(t.length, 1);
  assert.deepEqual(t[0].header, ["a", "b|c", "d"]);
  assert.deepEqual(t[0].rows[0].cells, ["1", "x|y", "3"]);
  assert.deepEqual(t[0].headingPath, ["一", "二"]);
  assert.equal(t[0].headerLine, 5);
  assert.equal(t[0].rows[0].line, 7);
  const sec = sectionByHeading(text, /二/);
  assert.deepEqual([sec.start, sec.level, sec.title], [3, 2, "二"]);
  assert.equal(sectionByHeading(text, /不存在/), null);
});

test("G-11 两个名称表标题；有标题没有表；有表头没有数据行", () => {
  const two = parseLabelTable(plan() + "\n## 7. 界面名称表（补充）\n\n" + TABLE + "\n");
  assert.match(messages(two), /名称表一节只能有一个/);
  assert.match(messages(parseLabelTable("## 5. 界面名称表\n\n没有表。\n\n## 6. 别的\n\n| a | b |\n|---|---|\n| 1 | 2 |\n")), /有名称表标题但没有表格/);
  assert.match(messages(parseLabelTable("## 5. 界面名称表\n\n| 键 | 角色 | 名称（zh） |\n|---|---|---|\n")), /名称表是空的/);
});

test("G-12 E1 之后勘误：改冻结副本再 --frozen；--check 通过并提示计划还是旧的", () => {
  const dir = fixture("gl-g12", { "docs/plan.md": plan() });
  assert.equal(cli(dir).status, 0);
  const md = read(dir, "e2e/support/labels.md").replace("| 提交订单 |", "| 提交订单！|");
  writeFileSync(join(dir, "e2e/support/labels.md"), md);
  let r = cli(dir, "--check");
  assert.equal(r.status, 1);
  assert.match(r.stdout, /LABELS drift/);
  r = cli(dir, "--frozen");
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /LABELS frozen written rows=4/);
  assert.match(read(dir, "e2e/support/labels.ts"), /"zh": "提交订单！"/);
  r = cli(dir, "--check");
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /LABELS note: .*（1 处）/);
  assert.match(r.stdout, /LABELS ok rows=4/);
  assert.ok(r.stdout.indexOf("LABELS note") < r.stdout.indexOf("LABELS ok"));
  // 冻结副本有错误时 --frozen 退出 1，不动 labels.ts
  const before = read(dir, "e2e/support/labels.ts");
  writeFileSync(join(dir, "e2e/support/labels.md"), md.replace("| 地区 |", "| 收货人 / 地区 |"));
  r = cli(dir, "--frozen");
  assert.equal(r.status, 1);
  assert.match(r.stdout, /e2e\/support\/labels\.md:\d+ /);
  assert.equal(read(dir, "e2e/support/labels.ts"), before);
  // 读不到冻结副本退出 2
  assert.equal(cli(dir, "--frozen", "--frozen-file", "e2e/support/none.md").status, 2);
  removeFixtureDir(dir);
});

test("G-13 --check：缺冻结副本、缺 labels.ts、改了冻结副本没重新生成、手改 labels.ts", () => {
  const dir = fixture("gl-g13", { "docs/plan.md": plan() });
  let r = cli(dir, "--check");
  assert.equal(r.status, 1);
  assert.match(r.stdout, /LABELS missing: e2e\/support\/labels\.md 不存在/);
  assert.equal(cli(dir).status, 0);
  const ts = read(dir, "e2e/support/labels.ts");
  const md = read(dir, "e2e/support/labels.md");
  // labels.ts 不存在
  rmSync(join(dir, "e2e/support/labels.ts"), { force: true });
  r = cli(dir, "--check");
  assert.equal(r.status, 1);
  assert.match(r.stdout, /LABELS missing: e2e\/support\/labels\.ts 不存在/);
  // 改了冻结副本没有重新生成
  writeFileSync(join(dir, "e2e/support/labels.ts"), ts);
  writeFileSync(join(dir, "e2e/support/labels.md"), md.replace("| 地区 |", "| 区域 |"));
  r = cli(dir, "--check");
  assert.equal(r.status, 1);
  assert.match(r.stdout, /LABELS drift line=\d+:/);
  // 只改 labels.ts 一个字
  writeFileSync(join(dir, "e2e/support/labels.md"), md);
  writeFileSync(join(dir, "e2e/support/labels.ts"), ts.replace("提交订单", "提交定单"));
  r = cli(dir, "--check");
  assert.equal(r.status, 1);
  assert.match(r.stdout, /LABELS drift line=7:/);
  // 末尾多一行也算
  writeFileSync(join(dir, "e2e/support/labels.ts"), ts + "// x\n");
  assert.equal(cli(dir, "--check").status, 1);
  removeFixtureDir(dir);
});

test("G-14 无开关运行：冻结副本已存在且与计划不同则拒绝，相同则幂等", () => {
  const dir = fixture("gl-g14", { "docs/plan.md": plan() });
  assert.equal(cli(dir).status, 0);
  const md0 = read(dir, "e2e/support/labels.md");
  const ts0 = read(dir, "e2e/support/labels.ts");
  let r = cli(dir);
  assert.equal(r.status, 0);
  assert.equal(read(dir, "e2e/support/labels.md"), md0);
  assert.equal(read(dir, "e2e/support/labels.ts"), ts0);
  // 计划里改了一个名称，冻结副本是旧的：拒绝
  writeFileSync(join(dir, "docs/plan.md"), plan(TABLE.replace("| 地区 |", "| 区域 |")));
  r = cli(dir);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /LABELS refuse/);
  assert.equal(read(dir, "e2e/support/labels.md"), md0);
  assert.equal(read(dir, "e2e/support/labels.ts"), ts0);
  // 计划有错误：不写文件
  writeFileSync(join(dir, "docs/plan.md"), plan(TABLE.replace("| 地区 |", "| 收货人 / 地区 |")));
  r = cli(dir);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /LABELS errors=1/);
  assert.equal(read(dir, "e2e/support/labels.md"), md0);
  removeFixtureDir(dir);
});

test("G-15 写路径：与计划相同、在夹具之外、符号链接指向夹具之外、目录建不了，都退出 2 且不留痕迹", (t) => {
  const dir = fixture("gl-g15", { "docs/plan.md": plan(), "keep.txt": "keep\n" });
  const planBytes = read(dir, "docs/plan.md");
  let r = cli(dir, "--out", "docs/plan.md");
  assert.equal(r.status, 2);
  assert.equal(read(dir, "docs/plan.md"), planBytes);
  r = cli(dir, "--out", "../gl-g15-outside.ts");
  assert.equal(r.status, 2);
  assert.equal(existsSync(join(dir, "..", "gl-g15-outside.ts")), false);
  r = cli(dir, "--out", "e2e/support/labels.ts", "--frozen-file", "e2e/support/labels.ts");
  assert.equal(r.status, 2);
  // 目录建不了：e2e 是一个文件
  writeFileSync(join(dir, "e2e"), "我是文件\n");
  r = cli(dir);
  assert.equal(r.status, 2);
  assert.equal(read(dir, "e2e"), "我是文件\n");
  assert.equal(existsSync(join(dir, "docs", "labels.md")), false);
  removeFixtureDir(dir);
  // 符号链接：文件链接建不了的系统（没有权限的 Windows）跳过这一半，目录用 junction 另测
  const outside = fixture("gl-g15-outside", { "target.ts": "outside\n" });
  const dir2 = fixture("gl-g15b", { "docs/plan.md": plan() });
  mkdirSync(join(dir2, "e2e/support"), { recursive: true });
  let linked = true;
  try {
    symlinkSync(join(outside, "target.ts"), join(dir2, "e2e/support/labels.ts"), "file");
  } catch {
    linked = false;
    t.diagnostic("文件符号链接建不了，跳过 --out 是符号链接的一半");
  }
  if (linked) {
    r = cli(dir2);
    assert.equal(r.status, 2, r.stdout);
    assert.equal(read(outside, "target.ts"), "outside\n");
    assert.equal(existsSync(join(dir2, "e2e/support/labels.md")), false);
  }
  removeFixtureDir(dir2);
  // 目录链接指到夹具之外
  const dir3 = fixture("gl-g15c", { "docs/plan.md": plan() });
  let dirLinked = true;
  try {
    symlinkSync(outside, join(dir3, "e2e"), "junction");
  } catch {
    dirLinked = false;
    t.diagnostic("目录链接建不了，跳过");
  }
  if (dirLinked) {
    r = cli(dir3);
    assert.equal(r.status, 2, r.stdout);
    assert.equal(existsSync(join(outside, "support")), false);
    assert.equal(existsSync(join(outside, "labels.md")), false);
    assert.equal(read(outside, "target.ts"), "outside\n");
  }
  removeFixtureDir(dir3);
  removeFixtureDir(outside);
});

// G-16：临时文件必须排他创建（M4B 批1 审查修复）。临时路径已存在（文件、文件符号链接、目录 junction）时，写入被拒绝，且不改写那个路径指向的任何东西。
// 夹具里没法预知随机名，所以 writeAll 允许注入固定后缀；"文件已存在"这一条在所有平台实际执行，链接两条只在建不了链接时明确 skip 并写原因。
const OUT_REL = "e2e/support/labels.ts";
const FIXED = () => "fixed";
function linkOrSkip(t, target, path, kind) {
  try {
    symlinkSync(target, path, kind);
    return true;
  } catch (e) {
    if (!["EPERM", "EACCES", "ENOSYS", "UNKNOWN"].includes(e.code)) throw e;
    t.skip(`建不了${kind === "junction" ? "目录链接" : "文件符号链接"}（${e.code}）：该平台或权限不支持，这一条未执行`);
    return false;
  }
}
const tmpPathOf = (dir) => join(dir, OUT_REL + ".tmp-fixed");

test("G-16a 临时路径已存在（普通文件）：写入被拒绝，原文件字节不变，输出文件没有创建", () => {
  const dir = fixture("gl-g16a", { [OUT_REL + ".tmp-fixed"]: "precious\n" });
  assert.throws(() => writeAll(dir, [{ rel: OUT_REL, content: "new\n" }], FIXED), /temporary file/);
  assert.equal(read(dir, OUT_REL + ".tmp-fixed"), "precious\n");
  assert.equal(existsSync(join(dir, OUT_REL)), false);
  removeFixtureDir(dir);
});

test("G-16b 临时路径是指向夹具之外的目录链接（junction）：写入被拒绝，外面不变", (t) => {
  const outside = fixture("gl-g16b-out", { "keep.txt": "outside\n" });
  const dir = fixture("gl-g16b", {});
  mkdirSync(join(dir, "e2e/support"), { recursive: true });
  if (linkOrSkip(t, outside, tmpPathOf(dir), "junction")) {
    assert.throws(() => writeAll(dir, [{ rel: OUT_REL, content: "new\n" }], FIXED));
    assert.deepEqual(readdirSync(outside), ["keep.txt"]);
    assert.equal(read(outside, "keep.txt"), "outside\n");
    assert.equal(existsSync(join(dir, OUT_REL)), false);
  }
  removeFixtureDir(dir);
  removeFixtureDir(outside);
});

test("G-16c 临时路径是指向夹具之外文件的符号链接：写入被拒绝，外面的文件字节不变", (t) => {
  const outside = fixture("gl-g16c-out", { "target.txt": "outside\n" });
  const dir = fixture("gl-g16c", {});
  mkdirSync(join(dir, "e2e/support"), { recursive: true });
  if (linkOrSkip(t, join(outside, "target.txt"), tmpPathOf(dir), "file")) {
    assert.throws(() => writeAll(dir, [{ rel: OUT_REL, content: "new\n" }], FIXED));
    assert.equal(read(outside, "target.txt"), "outside\n");
    assert.equal(existsSync(join(dir, OUT_REL)), false);
  }
  removeFixtureDir(dir);
  removeFixtureDir(outside);
});

test("G-16d 旧的可预测临时名（.tmp-<进程号>）已被占用：随机临时名不碰它，写入成功且不留临时文件", () => {
  const old = OUT_REL + ".tmp-" + process.pid;
  const dir = fixture("gl-g16d", { [old]: "precious\n" });
  writeAll(dir, [{ rel: OUT_REL, content: "new\n" }]);
  assert.equal(read(dir, OUT_REL), "new\n");
  assert.equal(read(dir, old), "precious\n");
  assert.deepEqual(readdirSync(join(dir, "e2e/support")).sort(), [OUT_REL.split("/").pop(), old.split("/").pop()].sort());
  removeFixtureDir(dir);
});

test("G-16e 两个目标里第二个的临时路径被占用：第一个的临时文件被清理，输出都没有创建", () => {
  const dir = fixture("gl-g16e", { "docs/b.txt.tmp-fixed": "precious\n" });
  let n = 0;
  // 第一个目标用 fixed 也会成功创建 a.txt.tmp-fixed；第二个目标 b.txt.tmp-fixed 已存在 → 失败
  assert.throws(() => writeAll(dir, [{ rel: "docs/a.txt", content: "a\n" }, { rel: "docs/b.txt", content: "b\n" }], () => (++n, "fixed")));
  assert.deepEqual(readdirSync(join(dir, "docs")), ["b.txt.tmp-fixed"]);
  assert.equal(read(dir, "docs/b.txt.tmp-fixed"), "precious\n");
  removeFixtureDir(dir);
});

test("acceptance-lib：safeRelPath 与 safeWriteTarget", () => {
  for (const bad of ["", "/a", "C:/a", "a\\b", "a/../b", "..", "../a"]) assert.throws(() => safeRelPath(bad), /bad path/, bad);
  assert.equal(safeRelPath("e2e/support/labels.ts"), "e2e/support/labels.ts");
  const dir = fixture("gl-lib", {});
  assert.ok(safeWriteTarget("a/b/c.txt", dir).endsWith("c.txt"));
  assert.throws(() => safeWriteTarget("../x", dir), /bad path/);
  removeFixtureDir(dir);
});

test("run()：未知参数退出 2，不抛异常", () => {
  assert.equal(run(["--nope"], process.cwd()).code, 2);
});
