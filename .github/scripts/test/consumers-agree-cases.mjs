// 三方一致（2.3a 阶段 2）：helpers/shape-table.mjs 的每一行，在假仓库里造出对应的提交后，分别交给
//   · 守卫 assertFileSet（真实的 git 差异、真实的受保护清单），
//   · 预览证据 preview-evidence.mjs 的部署模式入口（子进程，假 gh），与 branchCandidates，
//   · 发布链 releasesThrough（假接口、假证据），
//   · 合并前预演 previewPr（真实的 git merge-tree、候选树），
// 逐列比对 expect。改类别表的一行（例如给 skin 的允许路径加 README.md），"装潢：五个文件"这一行就会失败：规则可执行，改表即改行为。
// 每行在一个子进程里（helpers/shape-row.mjs）造世界、跑四个消费方，行与行并行：每次 git 子进程在 Windows 上要约 0.1 秒，一行要几十个。
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { CLASS_TABLE, branchCandidates } from "../change-classes.mjs";
import { fixtureRoot } from "./helpers/fixture-root.mjs";
import { GUARD_PREFIX, shapeRows } from "./helpers/shape-table.mjs";

const run = promisify(execFile);
const rowScript = fileURLToPath(new URL("./helpers/shape-row.mjs", import.meta.url));

// 子进程自己会清理夹具；万一中途崩了，这里把留下的 shape-* 目录收掉。
after(() => {
  try {
    for (const name of readdirSync(fixtureRoot())) if (/^shape-(?:seed-(?:delivered|undelivered)-|gh-)?\d+-\d+$/.test(name)) rmSync(join(fixtureRoot(), name), { recursive: true, force: true });
  } catch {
    // 夹具根不存在就没有可清的。
  }
});

const labelOf = (id) => CLASS_TABLE.find((row) => row.id === id).label;

function checkGuard(row, got) {
  const want = row.expect.guard;
  if (want === null) return;
  if (want === "accept") {
    assert.equal(got.accepted, true, "[守卫] 应放行，实际拒绝：" + got.message);
    return;
  }
  assert.equal(got.accepted, false, "[守卫] 应拒绝（" + want + "），实际放行");
  const [, kind] = want.split(":");
  if (kind === "path") {
    assert.ok(!got.message.startsWith(GUARD_PREFIX), "[守卫] 应是路径或内容层面的拒绝，实际是类别拒绝：" + got.message);
  } else {
    assert.ok(got.message.startsWith(GUARD_PREFIX), "[守卫] 应是类别拒绝，实际：" + got.message);
    if (kind === "unclassified") assert.ok(got.message.endsWith("（无法归类）"), "[守卫] 应说无法归类：" + got.message);
    else if (kind === "withdraw") assert.match(got.message, /（无法归类；撤回越界文件：[^）]+）$/, "[守卫] 应说无法归类并提示撤回越界文件");
    else if (kind === "disabled") assert.ok(got.message.includes("（类别未开放："), "[守卫] 应说类别未开放：" + got.message);
    else assert.ok(got.message.endsWith("（类别：" + labelOf(kind) + "，见 release-preview）"), "[守卫] 应说类别 " + kind + "：" + got.message);
  }
  if (row.expect.guardMessage) assert.match(got.message, row.expect.guardMessage, "[守卫] 拒绝原因");
}

function checkPreview(row, result) {
  const want = row.expect.preview;
  if (want === null) return;
  assert.deepEqual(result.candidates, want.classes, "[预览证据] 分支名可能属于的类别");
  assert.equal(result.preview.allowed, want.allowed, "[预览证据] 部署模式放不放行");
  if (!want.allowed) return;
  assert.equal(result.preview.outputs.class, want.classes.join("+"), "[预览证据] 输出 class");
  assert.equal(result.preview.outputs.module, want.module, "[预览证据] 输出 module");
}

function checkRelease(row, got, syncSource) {
  const want = row.expect;
  if (want.release === "Unrecognised") {
    assert.equal(got.ok, false, "[发布链] 应认不出，实际认出了：" + JSON.stringify(got.last));
    if (want.releaseMessage) assert.match(got.message, want.releaseMessage, "[发布链] 拒绝原因");
    else if ((row.base ?? "integration") !== "main") assert.match(got.message, /^Unrecognised integration merge [0-9a-f]{40} \(PR #\d+, branch [^,]+, \d+ files\)(?:: |$)/, "[发布链] 拒绝消息");
    return;
  }
  assert.equal(got.ok, true, "[发布链] 应认出为 " + want.release + "，实际：" + got.message);
  assert.equal(got.last.isMerge, true, "[发布链] 最后一条是这次合并");
  assert.equal(got.last.owner, want.owner ?? null, "[发布链] 迁移业主");
  assert.equal(Boolean(got.last.typeSync), Boolean(want.typeSync), "[发布链] typeSync");
  // main 同步的条目带 syncSource（2.15，2.13 的前缀原样保留它）；别的类别没有这个字段。
  if (want.syncSource) assert.ok(syncSource && got.last.syncSource === syncSource, "[发布链] 条目带 syncSource，等于 PR 头说明里的来源：" + got.last.syncSource);
  else assert.equal(got.last.syncSource, undefined, "[发布链] 非 main 同步的条目不带 syncSource");
}

function checkRehearsal(row, got) {
  const want = row.expect.rehearsal;
  if (want === null) return;
  assert.equal(got.state, want.state, "[预演] 结论：" + got.summary);
  assert.match(got.summary, want.summary, "[预演] 摘要");
  if (want.lines) assert.match(got.lines.join("\n"), want.lines, "[预演] 中文说明");
  assert.match(got.summary, /^[A-Za-z0-9:/#._=+ -]{1,140}$/, "[预演] 摘要只含英文代码与编号");
}

describe("合并形状表：守卫、预览证据、发布链、合并前预演逐列一致", { concurrency: 16 }, () => {
  for (const [index, row] of shapeRows.entries()) {
    test(row.name, async () => {
      const { stdout } = await run(process.execPath, [rowScript, String(index)], { encoding: "utf8", maxBuffer: 8 * 1024 ** 2 });
      const result = JSON.parse(stdout.trim().split("\n").at(-1));
      assert.equal(result.name, row.name);
      for (const column of ["guard", "candidates", "preview", "release", "rehearsal"]) {
        assert.equal(result[column]?.crashed, undefined, "[" + column + "] 意外崩了：" + result[column]?.crashed);
      }
      checkGuard(row, result.guard);
      checkPreview(row, result);
      checkRelease(row, result.release, result.syncSource);
      checkRehearsal(row, result.rehearsal);
    });
  }
});

describe("合并形状表自身", () => {
  test("行名唯一", () => {
    assert.equal(new Set(shapeRows.map(({ name }) => name)).size, shapeRows.length);
  });
  // 目标是 main 的五个类别（发布、批准记录、档位与授权配置、main 维护、D1 接入清单）不进 integration 的发布链：它们的发布链正例在一层结构的链上（release-one-layer-cases、release-legacy-prefix-cases）。
  const MAIN_ONLY = ["release", "approval-record", "maintainer-config", "main-maintenance", "d1-intake"];
  test("每个已开放的类别至少有一行认得出的正例（发布链认出、预演成功）；只在 main 上的五个类别改看预演成功的行", () => {
    const seen = new Set(shapeRows.filter(({ expect }) => expect.release !== "Unrecognised").map(({ expect }) => expect.release));
    for (const row of CLASS_TABLE.filter((candidate) => candidate.enabled && !MAIN_ONLY.includes(candidate.id))) assert.ok(seen.has(row.id), row.id + " 没有正例");
    const succeeded = shapeRows.map(({ expect }) => expect.rehearsal?.summary?.source ?? "").join("\n");
    for (const classId of MAIN_ONLY.filter((name) => name !== "release")) assert.ok(succeeded.includes("^" + classId + " target="), classId + " 没有预演成功的行");
  });
  test("表里的类别都已开放（main-sync 自 2.15 起、四个 main 类别自阶段 4 起、破坏性迁移自阶段 5 起）：没有'类别未开放'的行，破坏性迁移有正例与反例", () => {
    const mentioned = shapeRows.map(({ expect }) => (expect.guardMessage?.source ?? "") + (expect.rehearsal?.summary?.source ?? "")).join("\n");
    assert.ok(!mentioned.includes("class-disabled"), "没有哪一行还是类别未开放");
    assert.ok(CLASS_TABLE.every(({ enabled, disabledAt }) => enabled && !disabledAt), "表里没有关着的行");
    const destructive = shapeRows.filter(({ files }) => Object.keys(files?.after ?? {}).some((path) => path.includes("_destructive_")));
    assert.ok(destructive.some(({ expect }) => expect.release === "destructive-migration"), "破坏性迁移至少一行正例");
    assert.ok(destructive.filter(({ expect }) => expect.release === "Unrecognised").length >= 4, "破坏性迁移的反例");
  });
  test("main 同步至少有一行正例、每个失败码至少一行反例", () => {
    const rows = shapeRows.filter(({ head }) => head === "sync/main-1");
    assert.ok(rows.some(({ expect }) => expect.release === "main-sync"));
    const codes = rows.map(({ expect }) => /^\^([a-z-]+) class=main-sync\$$/.exec(expect.rehearsal?.summary?.source ?? "")?.[1]).filter(Boolean);
    for (const code of ["sync-paths", "sync-entries", "sync-source-missing", "sync-source-untrusted", "sync-source-stale", "not-same-repo"]) {
      assert.ok(codes.includes(code), code);
    }
    // 非维护者合并：预演假设维护者所以成功，发布链核验合并者。
    assert.ok(rows.some(({ expect }) => expect.releaseMessage?.source.includes("合并者不是维护者")));
  });
  test("守卫只放行报告、bootstrap、普通板块三类：别的类别的正例守卫都拒绝", () => {
    for (const { name, expect } of shapeRows) {
      if (expect.release === "Unrecognised" || expect.guard === null) continue;
      if (!["report", "bootstrap", "module"].includes(expect.release)) assert.notEqual(expect.guard, "accept", name);
    }
  });
  test("branchCandidates 与表里写的类别一致", () => {
    for (const { name, base, head, expect } of shapeRows) {
      if (!expect.preview) continue;
      assert.deepEqual(branchCandidates(base ?? "integration", head), expect.preview.classes, name);
    }
  });
});
