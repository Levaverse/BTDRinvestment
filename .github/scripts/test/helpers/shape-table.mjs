// 合并形状表（数据，放在 helpers/ 里，免得被 test/*.mjs 通配当成测试文件）。
// 每一行是一种"允许或不允许合并的形状"，由 consumers-agree-cases.mjs 在假仓库里造出来，分别交给守卫、预览证据、发布链、合并前预演，逐列比对 expect。
// 新增一类允许合并的形状时必须新增一行（计划 2.3a 阶段 2 第 12 项）。
//
// 字段：
//   name        行名
//   base, head  目标分支（默认 integration）、头分支
//   files.after 这次 PR 对目标树做的改动：路径 → 内容字符串 | { content, mode } | null（删除）。目标树固定为 shape-world.mjs 的 deliveredFiles()
//               （"地基已交接"）；world: "undelivered" 是交接前的世界（只有板块表，没有开关）。
//   mergedByAuthorized  合并者是不是维护者（默认是）；pr 编号；sameRepo；noPr（无 PR 的镜像提交）；twoParents（两父合并提交）
//   approval    main 上的批准记录：valid | stale-target | wrong-tree | head-changed | path-missing；不写表示没有记录
//   expect.guard    "accept" | "reject:<类别 id>" | "reject:unclassified" | "reject:withdraw"（无法归类并提示撤回越界文件）| "reject:disabled" | "reject:path"（可加 guardMessage 正则）；null 表示守卫不处理这一形状
//   expect.preview  { allowed, classes, module }：预览证据的部署模式入口——放不放行、branchCandidates 的结果（输出里的 class 用 + 连接）、取到的板块
//   expect.release  类别 id（发布链认得出，owner、typeSync 另按 owner、typeSync 字段核对）| "Unrecognised"（认不出；目标为 main 的行任何拒绝消息都算）
//   expect.rehearsal { state, summary: 正则, lines: 正则（可选） }：release-preview 的结论
//   sync        main 同步行（2.15）：{ main, later, source }。main：main 上先改的内容（默认等于 files.after；与 PR 不同就是"内容不同""模式不同""夹带"）；
//               later：来源之后 main 又改了一次；source：mg（默认）| off-chain | none | two-lines | bad-format，PR 头提交说明里 Sync-Source 的写法。
//   expect.syncSource  发布链认出的条目带 syncSource，且等于 PR 头说明里写的来源
// 守卫、发布链对 module、report、bootstrap 三类的分工（计划"每条规则由谁强制"）：路径与内容只由守卫强制，发布链只核对分支、同仓库、单父与证据，
// 所以"模块带他板块迁移"这类行守卫拒绝、发布链认得出，预演则靠迁移预检拦下（bad-migration）。

export const GUARD_PREFIX = "共有变更由维护者审查并放行；业务分支只向 integration 交付。（";

const MIG = "db/migrations/";
const FLAG = "e2e/acceptance/delivered/";
const SPEC = "e2e/acceptance/checkout.spec.ts";
const SAFE = "create table s (id int);\n";
const target7 = "[0-9a-f]{7}";
const done = (id, owner) => new RegExp("^" + id + (owner ? ":" + owner : "") + " target=" + target7 + " head=" + target7 + "$");

// #96 形状：fix/foundation-23，151 个文件分布在 src/app/**、public/**、src/features/*/**。
const big = {};
for (let i = 0; i < 50; i += 1) big["src/app/[region]/products/p" + i + "/page.tsx"] = "export default function P" + i + "() { return null; }\n";
for (let i = 0; i < 50; i += 1) big["public/images/img" + i + ".svg"] = "<svg/>\n";
for (let i = 0; i < 25; i += 1) big["src/features/storefront/f" + i + ".ts"] = "export const f" + i + " = " + i + ";\n";
for (let i = 0; i < 25; i += 1) big["src/app/[region]/(legal)/l" + i + "/page.tsx"] = "export default function L" + i + "() { return null; }\n";
big["src/app/[region]/contact/page.tsx"] = "export default function Contact() { return null; }\n";

// 合规的批准记录文件：只有一条记录（pr 可调）。字段与 plan 第 8 项一致；用于批准记录 PR 的行。
const goodRecordFile = (pr) => JSON.stringify({
  approvals: [{
    approvalId: "pr" + pr + "-aaaaaaaaaaaa", kind: "foundation-repair", pr, targetSha: "a".repeat(40), baseSha: "b".repeat(40), headSha: "c".repeat(40),
    mergedTree: "d".repeat(40), allowedPaths: ["src/lib/helper.ts"], migrationMode: "none",
  }],
}, null, 2) + "\n";

const repairRow = (name, extra) => ({
  name, head: "fix/foundation-7", files: { after: { "src/lib/helper.ts": "export const helper = 2;\n" } },
  expect: {
    guard: "reject:unclassified",
    preview: { allowed: true, classes: FOUNDATION_FIX_CLASSES, module: "" },
    release: "Unrecognised", rehearsal: { state: "failure", summary: /^approval-record-missing pr=23$/ },
  },
  ...extra,
});

// fix/foundation-<n> 的候选：第 2b 行（破坏性迁移，头正则是 fix/<slug>-<n>）排在最前，后面是第 5 到 8 行。
const FOUNDATION_FIX_CLASSES = ["destructive-migration", "type-sync", "locked-test-erratum", "foundation-migration", "foundation-repair"];
// fix/<板块>-<n> 的候选：破坏性迁移加普通板块（要看改了哪些文件才知道是哪一个）；module 输出仍取本板块，普通返修保留本板块用例。
const BOARD_FIX_CLASSES = ["destructive-migration", "module"];

const GUARD_YML = ".github/workflows/guard.yml";
const syncExpect = (extra = {}) => ({
  guard: "reject:unclassified", preview: { allowed: true, classes: ["main-sync"], module: "" }, release: "main-sync", owner: null, syncSource: true,
  rehearsal: { state: "success", summary: done("main-sync") }, ...extra,
});
const syncRow = (name, extra = {}) => ({
  name, head: "sync/main-1", files: { after: { [GUARD_YML]: "name: guard v2\n" } }, sync: {}, expect: syncExpect(), ...extra,
});
const syncRefused = (name, row, code, releaseCode = code) => syncRow(name, {
  ...row,
  expect: syncExpect({
    release: "Unrecognised", syncSource: false,
    releaseMessage: new RegExp("^Unrecognised integration merge [0-9a-f]{40} \\(PR #\\d+, branch sync/main-1, \\d+ files\\): main-sync：" + releaseCode),
    rehearsal: { state: "failure", summary: new RegExp("^" + code + " class=main-sync$") },
    ...row.expect,
  }),
});

// 守卫拿不到来源事实（Sync-Source、main 上的树条目），对 main 同步一律是"无法归类"；预览证据照常放行；预演与发布链按同一张表判定。
function mainSyncRows() {
  return [
    syncRow("main 同步 S-1：改 guard.yml，来源是 main 上的提交"),
    syncRow("main 同步：docs 与 .ai 的多个文件", {
      files: { after: { "docs/plan.md": "# plan 2\n", "docs/field-notes.md": "# notes\n", ".ai/bin/x.mjs": "// x\n", "AGENTS.md": "# agents\n" } },
    }),
    syncRow("main 同步 S-8：main 删除 .ai/bin/old.sh 后同步删除", { files: { after: { ".ai/bin/old.sh": null } } }),
    syncRefused("main 同步 S-2：Sync-Source 不在 main 第一父链上（来源不可信）", { sync: { source: "off-chain" } }, "sync-source-untrusted", "来源不可信"),
    syncRefused("main 同步 S-3：夹带 src/app/page.tsx（范围外）", {
      files: { after: { [GUARD_YML]: "name: guard v2\n", "src/app/page.tsx": "export default function Page() { return 2; }\n" } },
      sync: { main: { [GUARD_YML]: "name: guard v2\n" } },
    }, "sync-paths", "main 同步只能改"),
    syncRefused("main 同步 S-4：guard.yml 内容与 main 上的来源不同", {
      files: { after: { [GUARD_YML]: "name: guard v3\n" } }, sync: { main: { [GUARD_YML]: "name: guard v2\n" } },
    }, "sync-entries", "文件内容或模式与 main"),
    syncRefused("main 同步 S-5：内容相同但模式 100644 对 100755", {
      files: { after: { [GUARD_YML]: { content: "name: guard v2\n", mode: "100755" } } }, sync: { main: { [GUARD_YML]: "name: guard v2\n" } },
    }, "sync-entries", "文件内容或模式与 main"),
    syncRefused("main 同步：main 没有删除，PR 却删了 .ai/bin/old.sh", {
      files: { after: { ".ai/bin/old.sh": null } }, sync: { main: { ".ai/bin/other.sh": "#!/bin/sh\n" } },
    }, "sync-entries", "文件内容或模式与 main"),
    syncRefused("main 同步 S-6：非维护者合并（预演假设维护者，发布链核验）", { mergedByAuthorized: false, expect: { rehearsal: { state: "success", summary: done("main-sync") } } }, "merger-not-authorized", "合并者不是维护者"),
    syncRefused("main 同步 S-7：夹带迁移文件", {
      files: { after: { [GUARD_YML]: "name: guard v2\n", [MIG + "20260104000000_foundation_sync.sql"]: SAFE } },
    }, "sync-paths", "main 同步只能改"),
    syncRow("main 同步 S-9：来源之后 main 又改了同一文件（预演拒；发布链用合并当时固定的来源，仍认）", {
      sync: { later: { [GUARD_YML]: "name: guard v3\n" } },
      expect: syncExpect({ rehearsal: { state: "failure", summary: /^sync-source-stale class=main-sync$/ } }),
    }),
    syncRefused("main 同步 S-13：提交说明里没有 Sync-Source", { sync: { source: "none" } }, "sync-source-missing", "PR 头提交的说明里没有"),
    syncRefused("main 同步 S-13：提交说明里有两行 Sync-Source", { sync: { source: "two-lines" } }, "sync-source-missing", "PR 头提交的说明里没有"),
    syncRefused("main 同步 S-13：Sync-Source 不是完整的 40 位提交号", { sync: { source: "bad-format" } }, "sync-source-missing", "PR 头提交的说明里没有"),
    syncRefused("main 同步：外仓 PR", {
      sameRepo: false, expect: { preview: { allowed: false, classes: ["main-sync"], module: "" }, releaseMessage: /^Expected a single squash-merged pull request for / },
    }, "not-same-repo", "同步 PR 必须来自本仓库"),
  ];
}

// 破坏性迁移（2.3a 阶段 5）：fix/<板块>-<n> 或 fix/foundation-<n> 上只含声明过的 <时间戳>_<业主>_destructive_<说明>.sql。
// 守卫对它仍是红：守卫不读迁移内容，所以这一行在守卫看来是"含破坏性迁移文件名的板块 PR"（module 不成立，提示撤回越界文件；fix/foundation-<n> 则是无法归类）；
// 预演与发布链读到内容、按声明核对，认成 destructive-migration，业主取自文件名。
const DECLARED = "-- destructive: v1\n-- destructive-object: table t\ndrop table t;\n";
const destructiveDone = (owner) => done("destructive-migration", owner);
function destructiveRows() {
  const file = (owner, stamp = "20260102000000") => MIG + stamp + "_" + owner + "_destructive_drop_note.sql";
  return [
    {
      name: "破坏性迁移：fix/<板块>-<n> 只含一个声明过的文件", head: "fix/storefront-3", files: { after: { [file("storefront")]: DECLARED } },
      expect: {
        guard: "reject:withdraw", preview: { allowed: true, classes: BOARD_FIX_CLASSES, module: "storefront" },
        release: "destructive-migration", owner: "storefront", rehearsal: { state: "success", summary: destructiveDone("storefront") },
      },
    },
    {
      name: "破坏性迁移：fix/foundation-<n> 只含一个声明过的文件，业主 foundation", head: "fix/foundation-3", files: { after: { [file("foundation")]: DECLARED } },
      expect: {
        guard: "reject:unclassified", preview: { allowed: true, classes: FOUNDATION_FIX_CLASSES, module: "" },
        release: "destructive-migration", owner: "foundation", rehearsal: { state: "success", summary: destructiveDone("foundation") },
      },
    },
    {
      name: "破坏性迁移：同一个文件再加一个 src/ 文件（无法归类）", head: "fix/storefront-3",
      files: { after: { [file("storefront")]: DECLARED, "src/features/storefront/a.ts": "export const a = 3;\n" } },
      expect: {
        guard: "reject:withdraw", preview: { allowed: true, classes: BOARD_FIX_CLASSES, module: "storefront" },
        release: "Unrecognised", rehearsal: { state: "failure", summary: /^destructive-in-module class=module$/ },
      },
    },
    {
      name: "破坏性迁移：fix/foundation-<n> 里与追加式地基迁移夹在一起（只能单独走本类别）", head: "fix/foundation-3",
      files: { after: { [file("foundation")]: DECLARED, [MIG + "20260103000000_foundation_more.sql"]: SAFE } },
      expect: {
        guard: "reject:unclassified", preview: { allowed: true, classes: FOUNDATION_FIX_CLASSES, module: "" },
        release: "Unrecognised", rehearsal: { state: "failure", summary: /^approval-record-missing pr=23$/ },
        note: "夹带普通迁移时第 2b 行不成立，追加式地基迁移也不收破坏性文件，最后只剩地基修订（要批准记录）。",
      },
    },
    {
      name: "破坏性迁移：module/<板块> 夹带破坏性迁移文件（module 不成立）", head: "module/storefront", files: { after: { [file("storefront")]: DECLARED } },
      expect: {
        guard: "reject:withdraw", preview: { allowed: true, classes: ["module"], module: "storefront" },
        release: "Unrecognised", rehearsal: { state: "failure", summary: /^destructive-in-module class=module$/ },
      },
    },
    {
      name: "破坏性迁移：文件名里的业主是 none，分支是 fix/storefront-3（拒）", head: "fix/storefront-3", files: { after: { [file("none")]: DECLARED } },
      expect: {
        guard: "reject:withdraw", preview: { allowed: true, classes: BOARD_FIX_CLASSES, module: "storefront" },
        release: "Unrecognised", rehearsal: { state: "failure", summary: /^destructive-in-module class=module$/ },
      },
    },
    {
      name: "破坏性迁移：声明与语句对不上（多声明了 table b）", head: "fix/storefront-3",
      files: { after: { [file("storefront")]: "-- destructive: v1\n-- destructive-object: table t\n-- destructive-object: table b\ndrop table t;\n" } },
      expect: {
        guard: "reject:withdraw", preview: { allowed: true, classes: BOARD_FIX_CLASSES, module: "storefront" },
        release: "Unrecognised", rehearsal: { state: "failure", summary: /^bad-migration file=20260102000000_storefront_destructive_drop_note\.sql$/ },
      },
    },
    {
      name: "破坏性迁移：时间戳与目标树已有迁移重复", head: "fix/storefront-3", files: { after: { [file("storefront", "20260101000000")]: DECLARED } },
      expect: {
        guard: "reject:withdraw", preview: { allowed: true, classes: BOARD_FIX_CLASSES, module: "storefront" },
        release: "Unrecognised", rehearsal: { state: "failure", summary: /^bad-migration file=20260101000000_storefront_destructive_drop_note\.sql$/ },
      },
    },
    {
      name: "破坏性迁移：合并者不是维护者（预演假设维护者，发布链核验）", head: "fix/storefront-3", mergedByAuthorized: false, files: { after: { [file("storefront")]: DECLARED } },
      expect: {
        guard: "reject:withdraw", preview: { allowed: true, classes: BOARD_FIX_CLASSES, module: "storefront" },
        release: "Unrecognised", rehearsal: { state: "success", summary: destructiveDone("storefront") },
      },
    },
  ];
}

export const shapeRows = [
  // ───────── 交接前 ─────────
  {
    name: "交接前：stage-0 引导（目标 main）", world: "undelivered", base: "main", head: "stage-0",
    files: {
      after: {
        [FLAG + "foundation.json"]: '{"delivered":true}\n', [FLAG + "storefront.json"]: '{"delivered":false}\n', [FLAG + "none.json"]: '{"delivered":false}\n',
        // 引导迁移可以带不在追加式白名单里的语句（create type），预演按引导豁免检查它。
        [MIG + "20260101000000_foundation_schema.sql"]: "create type mood as enum ('sad', 'ok');\ncreate table t (id int);\n",
        "src/lib/database.types.ts": "export type Json = null;\n",
      },
    },
    expect: {
      guard: "accept", preview: { allowed: true, classes: ["bootstrap"], module: "" },
      release: "bootstrap", owner: "foundation", rehearsal: { state: "success", summary: done("bootstrap", "foundation") },
    },
  },

  // ───────── 报告 ─────────
  {
    name: "报告：只改 docs/run-report.md", head: "report/2026-01-02", files: { after: { "docs/run-report.md": "# report\n" } },
    expect: {
      guard: "accept", preview: { allowed: true, classes: ["report"], module: "" },
      release: "report", owner: null, rehearsal: { state: "success", summary: done("report") },
    },
  },
  {
    name: "报告：夹带别的文件", head: "report/2026-01-02", files: { after: { "docs/run-report.md": "# report\n", "src/lib/x.ts": "export const x = 1;\n" } },
    expect: {
      guard: "reject:path", guardMessage: /^报告分支只能新增或更新普通文件 docs\/run-report\.md。$/,
      preview: { allowed: true, classes: ["report"], module: "" },
      release: "Unrecognised", rehearsal: { state: "failure", summary: /^report-shape class=report$/ },
    },
  },
  {
    name: "报告：合并者不是维护者", head: "report/2026-01-02", mergedByAuthorized: false, files: { after: { "docs/run-report.md": "# report\n" } },
    expect: {
      guard: "accept", preview: { allowed: true, classes: ["report"], module: "" },
      release: "Unrecognised", rehearsal: { state: "success", summary: done("report") },
    },
  },

  // ───────── 普通板块 ─────────
  {
    name: "普通板块：module 分支 squash", head: "module/storefront", files: { after: { "src/features/storefront/b.ts": "export const b = 1;\n" } },
    expect: {
      guard: "accept", preview: { allowed: true, classes: ["module"], module: "storefront" },
      release: "module", owner: "storefront", rehearsal: { state: "success", summary: done("module", "storefront") },
    },
  },
  {
    name: "普通板块：fix/<板块>-<n> 分支", head: "fix/storefront-2", files: { after: { "src/features/storefront/a.ts": "export const a = 2;\n" } },
    expect: {
      guard: "accept", preview: { allowed: true, classes: BOARD_FIX_CLASSES, module: "storefront" },
      release: "module", owner: "storefront", rehearsal: { state: "success", summary: done("module", "storefront") },
    },
  },
  {
    name: "普通板块：带本板块迁移", head: "module/storefront",
    files: { after: { "src/features/storefront/b.ts": "export const b = 1;\n", [MIG + "20260102000000_storefront_add.sql"]: SAFE } },
    expect: {
      guard: "accept", preview: { allowed: true, classes: ["module"], module: "storefront" },
      release: "module", owner: "storefront", rehearsal: { state: "success", summary: done("module", "storefront") },
    },
  },
  {
    name: "普通板块：板块 ID 叫 none，带自己的迁移", head: "module/none",
    files: { after: { "src/features/none/a.ts": "export const a = 1;\n", [MIG + "20260102000000_none_add.sql"]: SAFE } },
    expect: {
      guard: "accept", preview: { allowed: true, classes: ["module"], module: "none" },
      release: "module", owner: "none", rehearsal: { state: "success", summary: done("module", "none") },
    },
  },
  {
    name: "普通板块：带他板块迁移", head: "module/storefront",
    files: { after: { "src/features/storefront/b.ts": "export const b = 1;\n", [MIG + "20260102000000_none_add.sql"]: SAFE } },
    expect: {
      guard: "reject:path", guardMessage: /^只追加本板块唯一 UTC 时间戳的迁移：/,
      preview: { allowed: true, classes: ["module"], module: "storefront" },
      release: "module", owner: "storefront", rehearsal: { state: "failure", summary: /^bad-migration file=20260102000000_none_add\.sql$/ },
    },
  },
  {
    name: "普通板块：迁移内容含 drop table", head: "module/storefront",
    files: { after: { [MIG + "20260102000000_storefront_drop.sql"]: "drop table t;\n" } },
    expect: {
      guard: "accept", preview: { allowed: true, classes: ["module"], module: "storefront" },
      release: "module", owner: "storefront", rehearsal: { state: "failure", summary: /^bad-migration file=20260102000000_storefront_drop\.sql$/ },
      note: "守卫不读迁移内容（迁移内容由 safeMigration 在测试库迁移时核验），发布链也不读；预演的迁移预检在合并前就把它挡下。",
    },
  },
  {
    name: "普通板块：迁移时间戳与目标树已有的重复", head: "module/storefront",
    files: { after: { [MIG + "20260101000000_storefront_dup.sql"]: SAFE } },
    expect: {
      guard: "reject:path", guardMessage: /^只追加本板块唯一 UTC 时间戳的迁移：/,
      preview: { allowed: true, classes: ["module"], module: "storefront" },
      release: "module", owner: "storefront", rehearsal: { state: "failure", summary: /^bad-migration file=20260101000000_storefront_dup\.sql$/ },
    },
  },
  {
    name: "普通板块：把本板块的交付开关从 false 改为 true", head: "module/storefront",
    files: { after: { "src/features/storefront/b.ts": "export const b = 1;\n", [FLAG + "storefront.json"]: '{"delivered":true}\n' } },
    expect: {
      guard: "accept", preview: { allowed: true, classes: ["module"], module: "storefront" },
      release: "module", owner: "storefront", rehearsal: { state: "success", summary: done("module", "storefront") },
    },
  },
  {
    name: "普通板块：改了别的板块的交付开关", head: "module/storefront",
    files: { after: { "src/features/storefront/b.ts": "export const b = 1;\n", [FLAG + "none.json"]: '{"delivered":true}\n' } },
    expect: {
      guard: "reject:path", guardMessage: /^开关只让对应板块从 false 改为 true：/,
      preview: { allowed: true, classes: ["module"], module: "storefront" },
      release: "module", owner: "storefront", rehearsal: { state: "success", summary: done("module", "storefront") },
      note: "开关规则只由守卫强制；守卫红则不合并。",
    },
  },
  {
    name: "普通板块：夹带 docs/waivers.md", head: "module/storefront",
    files: { after: { "src/features/storefront/b.ts": "export const b = 1;\n", "docs/waivers.md": "# waivers\n" } },
    expect: {
      guard: "reject:withdraw", preview: { allowed: true, classes: ["module"], module: "storefront" },
      release: "Unrecognised", rehearsal: { state: "failure", summary: /^waivers-in-module class=module$/ },
    },
  },
  {
    name: "普通板块：fix/<板块>-<n> 带破坏性迁移文件名、没有声明", head: "fix/storefront-3",
    files: { after: { [MIG + "20260102000000_storefront_destructive_drop_note.sql"]: SAFE } },
    expect: {
      guard: "reject:withdraw", preview: { allowed: true, classes: BOARD_FIX_CLASSES, module: "storefront" },
      release: "Unrecognised", rehearsal: { state: "failure", summary: /^bad-migration file=20260102000000_storefront_destructive_drop_note\.sql$/ },
      note: "文件名含 _destructive_ 就必须有声明：预演的迁移预检（safeMigration）先于类别结论报 bad-migration；发布链的类别规则同样不认。",
    },
  },
  ...destructiveRows(),
  {
    name: "普通板块：合并者不是维护者也认（module 不查合并者）", head: "module/storefront", mergedByAuthorized: false,
    files: { after: { "src/features/storefront/b.ts": "export const b = 1;\n" } },
    expect: {
      guard: "accept", preview: { allowed: true, classes: ["module"], module: "storefront" },
      release: "module", owner: "storefront", rehearsal: { state: "success", summary: done("module", "storefront") },
    },
  },

  // ───────── 装潢 ─────────
  {
    name: "装潢：四个文件", head: "skin/glow",
    files: { after: { "DESIGN.md": "# design 2\n", "src/app/globals.css": "body { margin: 0 }\n", "src/app/layout.tsx": "export default function Layout() { return 1; }\n", "src/app/page.tsx": "export default function Page() { return 1; }\n" } },
    expect: {
      guard: "reject:skin", preview: { allowed: true, classes: ["skin"], module: "" },
      release: "skin", owner: null, rehearsal: { state: "success", summary: done("skin") },
    },
  },
  {
    name: "装潢：五个文件（多一个 README.md）", head: "skin/glow",
    files: { after: { "DESIGN.md": "# design 2\n", "src/app/globals.css": "body { margin: 0 }\n", "src/app/layout.tsx": "export default function Layout() { return 1; }\n", "src/app/page.tsx": "export default function Page() { return 1; }\n", "README.md": "# shop 2\n" } },
    expect: {
      guard: "reject:unclassified", preview: { allowed: true, classes: ["skin"], module: "" },
      release: "Unrecognised", rehearsal: { state: "failure", summary: /^skin-paths class=skin$/ },
    },
  },
  {
    name: "装潢：合并者不是维护者", head: "skin/glow", mergedByAuthorized: false, files: { after: { "DESIGN.md": "# design 2\n" } },
    expect: {
      guard: "reject:skin", preview: { allowed: true, classes: ["skin"], module: "" },
      release: "Unrecognised", rehearsal: { state: "success", summary: done("skin") },
      note: "预演假设合并者是获授权的维护者；谁真正合并由发布链核验。",
    },
  },

  // ───────── 类型同步 ─────────
  {
    name: "类型同步：只改 src/lib/database.types.ts", head: "fix/foundation-3", files: { after: { "src/lib/database.types.ts": "export type Json = string | null;\n" } },
    expect: {
      guard: "reject:type-sync", preview: { allowed: true, classes: FOUNDATION_FIX_CLASSES, module: "" },
      release: "type-sync", owner: null, typeSync: true, rehearsal: { state: "success", summary: done("type-sync") },
    },
  },
  {
    name: "类型同步：夹带一个文件，没有批准记录", head: "fix/foundation-3",
    files: { after: { "src/lib/database.types.ts": "export type Json = string | null;\n", "src/lib/helper.ts": "export const helper = 3;\n" } },
    expect: {
      guard: "reject:unclassified", preview: { allowed: true, classes: FOUNDATION_FIX_CLASSES, module: "" },
      release: "Unrecognised", rehearsal: { state: "failure", summary: /^approval-record-missing pr=23$/ },
    },
  },

  // ───────── 锁定测试勘误 ─────────
  {
    name: "锁定测试勘误：改一个 spec 里的标签字符串（#57 形状）", head: "fix/foundation-4", files: { after: { [SPEC]: "// label v2\n" } },
    expect: {
      guard: "reject:locked-test-erratum", preview: { allowed: true, classes: FOUNDATION_FIX_CLASSES, module: "" },
      release: "locked-test-erratum", owner: null, rehearsal: { state: "success", summary: done("locked-test-erratum") },
    },
  },
  {
    name: "锁定测试勘误：模式由 100644 改成 100755（拒）", head: "fix/foundation-4", files: { after: { [SPEC]: { content: "// label v1\n", mode: "100755" } } },
    expect: {
      guard: "reject:unclassified", preview: { allowed: true, classes: FOUNDATION_FIX_CLASSES, module: "" },
      release: "Unrecognised", rehearsal: { state: "failure", summary: /^approval-record-missing pr=23$/ },
    },
  },
  {
    name: "改 e2e/support/check-delivered.ts：不属勘误，没有批准记录（拒）", head: "fix/foundation-4", files: { after: { "e2e/support/check-delivered.ts": "// support v2\n" } },
    expect: {
      guard: "reject:unclassified", preview: { allowed: true, classes: FOUNDATION_FIX_CLASSES, module: "" },
      release: "Unrecognised", rehearsal: { state: "failure", summary: /^approval-record-missing pr=23$/ },
    },
  },
  {
    name: "改交付开关：不属勘误，没有批准记录（拒）", head: "fix/foundation-4", files: { after: { [FLAG + "storefront.json"]: '{"delivered":true}\n' } },
    expect: {
      guard: "reject:unclassified", preview: { allowed: true, classes: FOUNDATION_FIX_CLASSES, module: "" },
      release: "Unrecognised", rehearsal: { state: "failure", summary: /^approval-record-missing pr=23$/ },
    },
  },

  // ───────── 追加式地基迁移 ─────────
  {
    name: "追加式地基迁移：只追加一份 <时间戳>_foundation_<名>.sql", head: "fix/foundation-6",
    files: { after: { [MIG + "20260103000000_foundation_add_orders.sql"]: "create table orders (id int);\n" } },
    expect: {
      guard: "reject:foundation-migration", preview: { allowed: true, classes: FOUNDATION_FIX_CLASSES, module: "" },
      release: "foundation-migration", owner: "foundation", rehearsal: { state: "success", summary: done("foundation-migration", "foundation") },
    },
  },
  {
    name: "地基迁移：名字是 <时间戳>_foundation_schema.sql（拒）", head: "fix/foundation-6",
    files: { after: { [MIG + "20260103000000_foundation_schema.sql"]: SAFE } },
    expect: {
      guard: "reject:unclassified", preview: { allowed: true, classes: FOUNDATION_FIX_CLASSES, module: "" },
      release: "Unrecognised", rehearsal: { state: "failure", summary: /^bad-migration file=20260103000000_foundation_schema\.sql$/ },
    },
  },
  {
    name: "地基迁移：夹带其他文件，没有批准记录（拒）", head: "fix/foundation-6",
    files: { after: { [MIG + "20260103000000_foundation_add_orders.sql"]: SAFE, "src/lib/helper.ts": "export const helper = 4;\n" } },
    expect: {
      guard: "reject:unclassified", preview: { allowed: true, classes: FOUNDATION_FIX_CLASSES, module: "" },
      release: "Unrecognised", rehearsal: { state: "failure", summary: /^approval-record-missing pr=23$/ },
    },
  },
  {
    name: "地基迁移：时间戳与目标树已有迁移重复（预演 bad-migration，发布链拒）", head: "fix/foundation-6",
    files: { after: { [MIG + "20260101000000_foundation_dup.sql"]: SAFE } },
    expect: {
      guard: "reject:unclassified", preview: { allowed: true, classes: FOUNDATION_FIX_CLASSES, module: "" },
      release: "Unrecognised", rehearsal: { state: "failure", summary: /^bad-migration file=20260101000000_foundation_dup\.sql$/ },
    },
  },
  {
    name: "地基迁移：内容含 drop table（预演 bad-migration）", head: "fix/foundation-6",
    files: { after: { [MIG + "20260103000000_foundation_drop.sql"]: "drop table t;\n" } },
    expect: {
      guard: "reject:foundation-migration", preview: { allowed: true, classes: FOUNDATION_FIX_CLASSES, module: "" },
      release: "foundation-migration", owner: "foundation", rehearsal: { state: "failure", summary: /^bad-migration file=20260103000000_foundation_drop\.sql$/ },
      note: "发布链按文件名认类别，不读 SQL；SQL 由 collectBatches 之后的 safeMigration 核验。预演在合并前就读它。",
    },
  },

  // ───────── 地基修订（批准记录） ─────────
  repairRow("地基修订：有效批准记录", {
    approval: "valid",
    expect: {
      guard: "reject:unclassified", preview: { allowed: true, classes: FOUNDATION_FIX_CLASSES, module: "" },
      release: "foundation-repair", owner: null, rehearsal: { state: "success", summary: done("foundation-repair") },
      note: "守卫不读批准记录（记录在 main 上），所以地基修订在守卫里始终是红的：无法归类；发布链与预演读 origin/main 上的记录。",
    },
  }),
  repairRow("地基修订：没有批准记录（拒）", {}),
  repairRow("地基修订：批准记录的 targetSha 已过期（拒）", {
    approval: "stale-target",
    expect: {
      guard: "reject:unclassified", preview: { allowed: true, classes: FOUNDATION_FIX_CLASSES, module: "" },
      release: "Unrecognised", rehearsal: { state: "failure", summary: /^stale-approval pr=23$/ },
    },
  }),
  repairRow("地基修订：批准记录的 mergedTree 不符（拒）", {
    approval: "wrong-tree",
    expect: {
      guard: "reject:unclassified", preview: { allowed: true, classes: FOUNDATION_FIX_CLASSES, module: "" },
      release: "Unrecognised", rehearsal: { state: "failure", summary: /^approval-record-conflict pr=23$/ },
    },
  }),
  repairRow("地基修订：PR 头在记录之后变了（拒）", {
    approval: "head-changed",
    expect: {
      guard: "reject:unclassified", preview: { allowed: true, classes: FOUNDATION_FIX_CLASSES, module: "" },
      release: "Unrecognised", rehearsal: { state: "failure", summary: /^approval-record-conflict pr=23$/ },
    },
  }),
  {
    name: "地基修订：改了两个文件，批准记录的 allowedPaths 少一个（拒）", head: "fix/foundation-7",
    files: { after: { "src/lib/helper.ts": "export const helper = 2;\n", "src/lib/other.ts": "export const other = 1;\n" } }, approval: "path-missing",
    expect: {
      guard: "reject:unclassified", preview: { allowed: true, classes: FOUNDATION_FIX_CLASSES, module: "" },
      release: "Unrecognised", rehearsal: { state: "failure", summary: /^approval-record-conflict pr=23$/ },
    },
  },
  {
    name: "#96 形状：fix/foundation-23，151 个文件，没有批准记录", head: "fix/foundation-23", files: { after: big },
    expect: {
      guard: "reject:unclassified", preview: { allowed: true, classes: FOUNDATION_FIX_CLASSES, module: "" },
      release: "Unrecognised", releaseMessage: /approval-record-missing|批准记录/,
      rehearsal: { state: "failure", summary: /^approval-record-missing pr=23$/, lines: /批准记录/ },
    },
  },

  // ───────── 镜像提交、同步、形状错误 ─────────
  {
    name: "镜像提交：无 PR，只改 guard.yml，同时在 main 的第一父链上", head: "integration", noPr: true,
    files: { after: { ".github/workflows/guard.yml": "name: guard v2\n" } },
    expect: { guard: null, preview: null, release: "trusted-mirror", owner: null, rehearsal: null },
  },
  // ───────── main 同步（2.15：S-1 到 S-9、S-13；S-10 到 S-12 与 R-1 到 R-4 在 main-sync-cases.mjs） ─────────
  ...mainSyncRows(),
  {
    name: "两父合并提交", head: "module/storefront", twoParents: true, files: { after: { "src/features/storefront/b.ts": "export const b = 1;\n" } },
    expect: {
      guard: "accept", preview: { allowed: true, classes: ["module"], module: "storefront" },
      release: "Unrecognised", releaseMessage: /^Expected a single squash-merged pull request for /,
      rehearsal: { state: "success", summary: done("module", "storefront") },
      note: "预演把 PR 当 squash 或 merge commit 都算出同一棵候选树，合并方式由规则集与发布链核对。",
    },
  },
  {
    name: "外仓 PR（头来自别的仓库）", head: "module/storefront", sameRepo: false, files: { after: { "src/features/storefront/b.ts": "export const b = 1;\n" } },
    expect: {
      guard: "accept", preview: { allowed: false, classes: ["module"], module: "" },
      release: "Unrecognised", releaseMessage: /^Expected a single squash-merged pull request for /,
      rehearsal: { state: "failure", summary: /^not-squash class=module$/ },
      note: "守卫工作流在跑 guard.mjs 之前就拒绝外仓 PR（SAME_REPO 检查）；这里只核对 guard.mjs 本身。",
    },
  },
  {
    name: "未知分支 feature/x", head: "feature/x", files: { after: { "src/lib/helper.ts": "export const helper = 5;\n" } },
    expect: {
      guard: "reject:unclassified", preview: { allowed: true, classes: [], module: "" },
      release: "Unrecognised", rehearsal: { state: "failure", summary: /^unclassified target=[0-9a-f]{7} head=[0-9a-f]{7}$/ },
    },
  },

  // ───────── 目标为 main（批准记录、档位与授权配置、main 维护：阶段 4 开放；发布链上它们属一层结构的链，见 release-one-layer-cases） ─────────
  {
    name: "批准记录 PR 内容不合规（多一个字段）：approval-record 不成立", base: "main", head: "approval/pr-3", files: { after: { ".github/release-approvals.json": '{"approvals": [], "x": 1}\n' } },
    expect: {
      guard: "reject:unclassified", preview: { allowed: false, classes: ["approval-record"], module: "" },
      release: "Unrecognised", rehearsal: { state: "failure", summary: /^approval-record-invalid class=approval-record$/ },
    },
  },
  {
    name: "批准记录 PR：只追加一条，pr 与分支名一致", base: "main", head: "approval/pr-3", files: { after: { ".github/release-approvals.json": goodRecordFile(3) } },
    expect: {
      guard: "reject:unclassified", preview: { allowed: false, classes: ["approval-record"], module: "" },
      release: "Unrecognised", rehearsal: { state: "success", summary: done("approval-record") },
    },
  },
  {
    name: "批准记录 PR：新记录的 pr 与分支名里的编号不一致", base: "main", head: "approval/pr-4", files: { after: { ".github/release-approvals.json": goodRecordFile(3) } },
    expect: {
      guard: "reject:unclassified", preview: { allowed: false, classes: ["approval-record"], module: "" },
      release: "Unrecognised", rehearsal: { state: "failure", summary: /^approval-record-pr class=approval-record$/ },
    },
  },
  {
    name: "改护栏 PR 目标 main（main-maintenance）", base: "main", head: "fix/docs-1", files: { after: { ".github/workflows/e2e.yml": "name: e2e v2\n" } },
    expect: {
      guard: "reject:main-maintenance", preview: { allowed: false, classes: ["maintainer-config", "main-maintenance"], module: "" },
      release: "Unrecognised", rehearsal: { state: "success", summary: done("main-maintenance") },
    },
  },
  {
    name: "只改 docs/waivers.md 目标 main（main-maintenance，第十五轮）", base: "main", head: "fix/docs-5", files: { after: { "docs/waivers.md": "# waivers v2\n" } },
    expect: {
      guard: "reject:main-maintenance", preview: { allowed: false, classes: ["maintainer-config", "main-maintenance"], module: "" },
      release: "Unrecognised", rehearsal: { state: "success", summary: done("main-maintenance") },
    },
  },
  {
    name: "只改 docs/tier.md 目标 main（maintainer-config）", base: "main", head: "fix/docs-2", files: { after: { "docs/tier.md": "tier: high\n" } },
    expect: {
      guard: "reject:maintainer-config", preview: { allowed: false, classes: ["maintainer-config", "main-maintenance"], module: "" },
      release: "Unrecognised", rehearsal: { state: "success", summary: done("maintainer-config") },
    },
  },
  {
    name: "改护栏 PR 改了 src/ 下的文件：main 上的维护类别都不成立", base: "main", head: "fix/docs-3", files: { after: { ".github/workflows/e2e.yml": "name: e2e v2\n", "src/lib/helper.ts": "export const helper = 7;\n" } },
    expect: {
      guard: "reject:unclassified", preview: { allowed: false, classes: ["maintainer-config", "main-maintenance"], module: "" },
      release: "Unrecognised", rehearsal: { state: "failure", summary: /^maintenance-paths class=main-maintenance$/ },
    },
  },
  {
    // M3-B 1.9b 加 d1-intake 之后，d1/ 头由它认领：不属 main-maintenance，守卫在运行时先按受保护清单拒绝，预演报 d1-intake 的路径不符。
    name: "改护栏 PR 的头名为 d1/x（不属 main-maintenance）", base: "main", head: "d1/x", files: { after: { ".github/workflows/e2e.yml": "name: e2e v2\n" } },
    expect: {
      guard: "reject:path", guardMessage: /^D1 分支不能改受保护路径：\.github\/workflows\/e2e\.yml$/, preview: { allowed: false, classes: ["d1-intake"], module: "" },
      release: "Unrecognised", rehearsal: { state: "failure", summary: /^d1-paths class=d1-intake$/ },
    },
  },
  // d1-intake（M3-B 1.9b）：d1/<日期>-<序号> → main，只许新增或修改 docs/intake-checklist.json、docs/intake-checklist.md。
  // 发布链只认 integration 第一父链上的合并，这类合并不在链上，所以 expect.release 是 "Unrecognised"。
  // expect.gate（可选，目前没有测试读它）：merge-gate.mjs 三档下的判定，由 merge-gate-cases.mjs 的"D1 清单 PR"各例实际核对（极简 allow；标准缺审查 wait；高保障 deny maintainer-required）。
  {
    name: "D1 清单 PR：只改 docs/intake-checklist.json 与 .md 两个文件", base: "main", head: "d1/2026-01-31-1",
    files: { after: { "docs/intake-checklist.json": '{"schema_version": 2, "items": []}\n', "docs/intake-checklist.md": "# 接入清单\n" } },
    expect: {
      guard: "accept", preview: { allowed: false, classes: ["d1-intake"], module: "" },
      release: "Unrecognised", rehearsal: { state: "success", summary: /^d1-intake target=[0-9a-f]{7} head=[0-9a-f]{7} release=n\/a$/ },
      gate: { minimal: "allow", standard: "wait", high: "deny" },
    },
  },
  {
    name: "D1 清单 PR 夹带 docs/plan.md：d1-intake 不成立", base: "main", head: "d1/2026-01-31-2",
    files: { after: { "docs/intake-checklist.json": '{"schema_version": 2, "items": []}\n', "docs/plan.md": "# plan 2\n" } },
    expect: {
      guard: "reject:path", guardMessage: /^D1 分支只能新增或修改 docs\/intake-checklist\.json、docs\/intake-checklist\.md（d1-intake：只能改接入清单：docs\/plan\.md）$/,
      preview: { allowed: false, classes: ["d1-intake"], module: "" },
      release: "Unrecognised", rehearsal: { state: "failure", summary: /^d1-paths class=d1-intake$/ },
    },
  },
  {
    name: "改护栏 PR 的目标改成 integration（不成立）", head: "fix/docs-1", files: { after: { ".github/workflows/e2e.yml": "name: e2e v2\n" } },
    expect: {
      guard: "reject:unclassified", preview: { allowed: true, classes: BOARD_FIX_CLASSES, module: "docs" },
      release: "Unrecognised", rehearsal: { state: "failure", summary: /^unknown-module class=module$/ },
    },
  },
];
