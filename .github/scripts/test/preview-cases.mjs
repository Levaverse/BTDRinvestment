// release-preview.mjs 的命令行与预演结论（2.3a 阶段 2）。假仓库里造 PR，子进程运行真实的脚本：
//   · 工作流入口 `pr <头SHA> <目标分支> <头分支> <PR编号>`：写 $GITHUB_OUTPUT 的 state、summary 与 $GITHUB_STEP_SUMMARY，出错也以 0 退出；
//   · 本机入口 `--pr <编号>`：假 gh（见 helpers/fake-gh-preload.mjs）应答 GitHub 接口，报告"证据已具备/尚缺"，`--print-approval` 打印批准记录。
// 目标分支每次重新取：origin 就是夹具仓库自己，测试里移动 integration 分支就等于"目标前进"。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseApprovals } from "../change-classes.mjs";
import { checkReleasePr, previewPr, sanitizeSummary } from "../release-preview.mjs";
import { hasTrustedSchemaStatus } from "../trusted-release.mjs";
import { fakeApi } from "./helpers/fake-api.mjs";
import { fixtureRoot } from "./helpers/fixture-root.mjs";
import { shapeRows } from "./helpers/shape-table.mjs";
import { MIGRATIONS, REPO, buildWorld, disposeShapeWorlds } from "./helpers/shape-world.mjs";
import { giveReview } from "./helpers/review-fixture.mjs";

const scratchDirs = [];
after(() => {
  disposeShapeWorlds();
  for (const dir of scratchDirs) rmSync(dir, { recursive: true, force: true });
});

const script = fileURLToPath(new URL("../release-preview.mjs", import.meta.url));
const preload = pathToFileURL(fileURLToPath(new URL("./helpers/fake-gh-preload.mjs", import.meta.url))).href;
const row = (start) => shapeRows.find(({ name }) => name.startsWith(start));
const hex = (n) => String(n).padStart(40, "a");

let counter = 0;
const world = (source, patch = {}) => buildWorld({ ...source, ...patch }, "pc-" + (counter += 1), "pc");

function scratch(name) {
  const dir = join(fixtureRoot(), "preview-" + name + "-" + counter + "-" + scratchDirs.length);
  mkdirSync(dir, { recursive: true });
  scratchDirs.push(dir);
  return dir;
}

// 工作流入口：在夹具仓库里跑 `pr …`，返回退出码、$GITHUB_OUTPUT 解出的键值与 $GITHUB_STEP_SUMMARY 的内容。
function workflow(w, { env = {}, args } = {}) {
  const dir = scratch("wf");
  const output = join(dir, "output.txt");
  const summary = join(dir, "summary.md");
  writeFileSync(output, "");
  writeFileSync(summary, "");
  const result = spawnSync(process.execPath, [script, ...(args ?? ["pr", w.head, w.base, w.row.head, String(w.number)])], {
    cwd: w.repo.dir, encoding: "utf8",
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, SAME_REPO: "true", GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary, ...env },
  });
  const text = readFileSync(output, "utf8");
  const outputs = Object.fromEntries(text.split("\n").filter(Boolean).map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]));
  return { status: result.status, stderr: result.stderr, text, outputs, summary: readFileSync(summary, "utf8") };
}

// 本机入口：假 gh 应答 routes（世界里已有的路由，加上 pulls/<n>）。
function local(w, args, { routes = {}, pull, env = {}, artifacts = {} } = {}) {
  const dir = scratch("local");
  const all = {
    ...w.routes,
    ["pulls/" + w.number]: pull ?? {
      number: w.number, state: "open", head: { sha: w.head, ref: w.row.head, repo: { full_name: REPO } }, base: { ref: w.base },
    },
    ...routes,
  };
  writeFileSync(join(dir, "routes.json"), JSON.stringify(all));
  writeFileSync(join(dir, "artifacts.json"), JSON.stringify(artifacts));
  const result = spawnSync(process.execPath, ["--import", preload, script, ...args], {
    cwd: w.repo.dir, encoding: "utf8",
    env: {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GITHUB_REPOSITORY: REPO,
      FAKE_GH_ROUTES: join(dir, "routes.json"), FAKE_GH_ARTIFACTS: join(dir, "artifacts.json"), FAKE_GH_LOG: join(dir, "calls.log"), ...env,
    },
  });
  let calls = [];
  try {
    calls = readFileSync(join(dir, "calls.log"), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
  } catch {
    // 没有调用过 gh
  }
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, calls };
}

describe("工作流入口：pr <头SHA> <目标分支> <头分支> <PR编号>", () => {
  test("#96 形状：state=failure，摘要以 approval-record-missing pr= 开头，中文说明提到批准记录；退出码 0", () => {
    const w = world(row("#96 形状"));
    const got = workflow(w);
    assert.equal(got.status, 0, got.stderr);
    assert.equal(got.outputs.state, "failure");
    assert.ok(got.outputs.summary.startsWith("approval-record-missing pr="), got.outputs.summary);
    assert.match(got.summary, /批准记录/);
    assert.equal(got.text.split("\n").filter(Boolean).length, 2, "$GITHUB_OUTPUT 只有 state、summary 两行");
  });

  test("D1 清单 PR（目标 main、头 d1/2026-01-31-1、只改两个清单文件）：state=success，摘要以 d1-intake target= 开头", () => {
    const w = world({ name: "D1 清单", base: "main", head: "d1/2026-01-31-1", files: { after: { "docs/intake-checklist.json": "{}\n", "docs/intake-checklist.md": "# d1\n" } } });
    const got = workflow(w);
    assert.equal(got.outputs.state, "success");
    assert.ok(got.outputs.summary.startsWith("d1-intake target="), got.outputs.summary);
  });

  test("模块 PR：state=success，摘要含 target= 与 head=，中文说明写出类别", () => {
    const w = world(row("普通板块：module 分支 squash"));
    const got = workflow(w);
    assert.equal(got.outputs.state, "success");
    assert.match(got.outputs.summary, /^module:storefront target=[0-9a-f]{7} head=[0-9a-f]{7}$/);
    assert.ok(got.outputs.summary.includes("target=" + w.target.slice(0, 7)));
    assert.ok(got.outputs.summary.includes("head=" + w.head.slice(0, 7)));
    assert.match(got.summary, /普通板块（module）/);
  });

  test("目标前进反例：先在 T1 上预演得 success，integration 前进到 T2（改了同一文件，制造冲突），同一命令重跑得 failure 且摘要含 T2 的前 7 位", () => {
    const w = world(row("普通板块：fix/<板块>-<n> 分支"));
    const first = workflow(w);
    assert.equal(first.outputs.state, "success", first.outputs.summary);
    assert.ok(first.outputs.summary.includes(w.target.slice(0, 7)));
    const t2 = w.repo.squashOnto("integration", { "src/features/storefront/a.ts": "export const a = 99;\n" }, "T2");
    assert.equal(w.repo.rev("integration"), t2);
    const second = workflow(w);
    assert.equal(second.outputs.state, "failure");
    assert.ok(second.outputs.summary.includes(t2.slice(0, 7)), second.outputs.summary);
    assert.ok(second.outputs.summary.startsWith("conflict"), second.outputs.summary);
    assert.ok(!second.outputs.summary.includes(w.target.slice(0, 7)));
    // 中文说明里列出冲突的文件（2.3a 第 10 项"退出码 1 表示冲突，输出冲突文件"）；摘要仍只含英文代码与编号。
    assert.match(second.summary, /冲突文件：`src\/features\/storefront\/a\.ts`/);
    assert.ok(!second.outputs.summary.includes("storefront"), second.outputs.summary);
  });
  test("冲突文件说明里去掉控制字符与反引号，最多列 20 个", () => {
    const calls = [];
    const names = Array.from({ length: 25 }, (_, i) => (i === 0 ? "src/a`b\u0007c.ts" : "src/f" + i + ".ts"));
    const io = {
      git: (...args) => {
        calls.push(args[0]);
        if (args[0] === "rev-parse") return hex(1) + "\n";
        if (args[0] === "merge-tree") throw Object.assign(new Error("conflict"), { status: 1, stdout: [hex(2), ...names].join("\0") + "\0" });
        return "";
      },
    };
    const got = previewPr({ headSha: hex(5), baseBranch: "integration", headBranch: "module/storefront", prNumber: 23 }, io);
    assert.equal(got.state, "failure");
    const line = got.lines.find((text) => text.startsWith("冲突文件："));
    assert.ok(line, got.lines.join("\n"));
    assert.ok(line.includes("`src/a b c.ts`"), line);
    assert.ok(!/[\u0000-\u001f\u007f]/.test(line));
    assert.ok(line.endsWith(" 等共 25 个"), line);
    assert.equal((line.match(/`/g) ?? []).length, 40);
  });

  test("目标前进但不冲突：候选树按新目标重算，摘要里的 target= 是新目标", () => {
    const w = world(row("普通板块：module 分支 squash"));
    const t2 = w.repo.squashOnto("integration", { "docs/plan.md": "# plan 2\n" }, "T2");
    const got = workflow(w);
    assert.equal(got.outputs.state, "success", got.outputs.summary);
    assert.ok(got.outputs.summary.includes("target=" + t2.slice(0, 7)));
  });

  test("脚本内部抛错：退出码 0，GITHUB_OUTPUT 里 state=failure，摘要 preview-error", () => {
    const w = world(row("普通板块：module 分支 squash"));
    w.repo.git("remote", "remove", "origin");
    const got = workflow(w);
    assert.equal(got.status, 0, got.stderr);
    assert.equal(got.outputs.state, "failure");
    assert.equal(got.outputs.summary, "preview-error");
    assert.match(got.summary, /预演自身出错/);
  });

  test("参数不合规（头 SHA 不是完整提交号）：同样 state=failure、退出码 0", () => {
    const w = world(row("普通板块：module 分支 squash"));
    const got = workflow(w, { args: ["pr", "abc123", w.base, w.row.head, "23"] });
    assert.equal(got.status, 0);
    assert.equal(got.outputs.state, "failure");
    assert.equal(got.outputs.summary, "preview-error");
  });

  test("改动路径里有控制字符：直接判失败（git 造不出这样的路径，用假 git 的输出）", () => {
    const calls = [];
    const io = {
      git: (...args) => {
        calls.push(args[0]);
        if (args[0] === "rev-parse") return hex(1) + "\n";
        if (args[0] === "merge-tree") return hex(2) + "\n";
        if (args[0] === "diff-tree") return ":100644 100644 " + hex(3) + " " + hex(4) + " M\0src/features/storefront/a\u0007b.ts\0";
        return "";
      },
    };
    assert.throws(() => previewPr({ headSha: hex(5), baseBranch: "integration", headBranch: "module/storefront", prNumber: 23 }, io), { code: "bad-path", message: /控制字符/ });
    assert.ok(calls.includes("diff-tree"));
  });

  test("没有 SAME_REPO=true 时按外仓 PR 处理（fail closed）", () => {
    const w = world(row("普通板块：module 分支 squash"));
    const got = workflow(w, { env: { SAME_REPO: "false" } });
    assert.equal(got.outputs.state, "failure");
    assert.match(got.outputs.summary, /^not-squash class=module$/);
  });

  test("没有 GITHUB_OUTPUT 与 GITHUB_STEP_SUMMARY 也不抛错", () => {
    const w = world(row("普通板块：module 分支 squash"));
    const result = spawnSync(process.execPath, [script, "pr", w.head, w.base, w.row.head, "23"], {
      cwd: w.repo.dir, encoding: "utf8", env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, SAME_REPO: "true" },
    });
    assert.equal(result.status, 0, result.stderr);
  });
});

describe("sanitizeSummary", () => {
  test("先删控制字符，再只留 [A-Za-z0-9:/#._=+ -]，截到 140 字", () => {
    assert.equal(sanitizeSummary("a\nb\rc\u0000d\u0007e"), "abcde");
    assert.equal(sanitizeSummary("module:shop target=1a2b3c4 head=5d6e7f8"), "module:shop target=1a2b3c4 head=5d6e7f8");
    assert.equal(sanitizeSummary("中文 name `x` ${y} <z> \"q\" 'r' ; | &"), "name x y z q r");
    assert.equal(sanitizeSummary("x".repeat(500)).length, 140);
    assert.match(sanitizeSummary("a/b#c._=+ -d:e"), /^[A-Za-z0-9:/#._=+ -]+$/);
  });
  test("注入行：换行后的 state=success 进不了输出", () => {
    assert.equal(sanitizeSummary("ok\nstate=success"), "okstate=success");
  });
});

describe("本机入口：--pr <编号>（假 gh）", () => {
  test("模块 PR：预演成功，调用了 checkEvidence（查了头上的状态与检查），证据已具备", () => {
    const w = world(row("普通板块：module 分支 squash"));
    const got = local(w, ["--pr", "23"]);
    assert.equal(got.status, 0, got.stderr + got.stdout);
    assert.match(got.stdout, /预演成功：module:storefront /);
    assert.match(got.stdout, /证据：已具备/);
    const endpoints = got.calls.map(({ endpoint }) => endpoint);
    assert.ok(endpoints.includes("commits/" + w.head + "/statuses?per_page=100"), endpoints.join("\n"));
    assert.ok(endpoints.includes("commits/" + w.head + "/check-runs?filter=latest&per_page=100"));
  });

  test("交接前的地基 PR（stage-0）：显示 bootstrap，该类别无需头上证据", () => {
    const w = world(shapeRows[0]);
    const got = local(w, ["--pr", "23"]);
    assert.equal(got.status, 0, got.stderr + got.stdout);
    assert.match(got.stdout, /预演成功：bootstrap:foundation /);
    assert.match(got.stdout, /证据：已具备（该类别无需头上证据）/);
  });

  test("同名 e2e 状态但创建者不是 github-actions[bot]：证据尚缺", () => {
    const w = world(row("普通板块：module 分支 squash"));
    const key = "commits/" + w.head + "/statuses?per_page=100";
    const statuses = structuredClone(w.routes[key]);
    statuses[0].find((status) => status.context === "e2e").creator.login = "someone-else";
    const got = local(w, ["--pr", "23"], { routes: { [key]: statuses } });
    assert.equal(got.status, 1);
    assert.match(got.stdout, /证据：尚缺/);
    assert.match(got.stdout, new RegExp("Missing trusted E2E or Vercel result on " + w.head));
  });

  test("同名 e2e 状态但目标链接指向别的工作流：证据尚缺", () => {
    const w = world(row("普通板块：module 分支 squash"));
    const key = "commits/" + w.head + "/statuses?per_page=100";
    const status = structuredClone(w.routes[key])[0].find((candidate) => candidate.context === "e2e");
    const runKey = "actions/runs/" + status.target_url.split("/").at(-1);
    const run = { ...structuredClone(w.routes[runKey]), path: ".github/workflows/other.yml@refs/heads/main" };
    const got = local(w, ["--pr", "23"], { routes: { [runKey]: run } });
    assert.equal(got.status, 1);
    assert.match(got.stdout, /证据：尚缺/);
    assert.match(got.stdout, /Missing trusted E2E or Vercel result on /);
  });

  test("头变了，旧证据不能替代：守卫、e2e 状态只在旧头 H0 上，PR 头推进到 H1 后判证据尚缺", () => {
    const w = world(row("普通板块：module 分支 squash"));
    const h1 = w.repo.squashOnto(w.head, { "src/features/storefront/c.ts": "export const c = 1;\n" }, "H1");
    w.repo.git("update-ref", "refs/pull/23/head", h1);
    const routes = {
      ["commits/" + h1 + "/statuses?per_page=100"]: [[]],
      ["commits/" + h1 + "/check-runs?filter=latest&per_page=100"]: [{ check_runs: [] }],
    };
    const pull = { number: 23, state: "open", head: { sha: h1, ref: "module/storefront", repo: { full_name: REPO } }, base: { ref: "integration" } };
    const got = local(w, ["--pr", "23"], { routes, pull });
    assert.equal(got.status, 1);
    assert.match(got.stdout, /预演成功：module:storefront /);
    assert.match(got.stdout, /证据：尚缺/);
    assert.match(got.stdout, new RegExp("Missing trusted guard and verify on " + h1));
  });

  test("PR 头在取回期间变了：报错退出 1", () => {
    const w = world(row("普通板块：module 分支 squash"));
    const pull = { number: 23, state: "open", head: { sha: hex(9), ref: "module/storefront", repo: { full_name: REPO } }, base: { ref: "integration" } };
    const got = local(w, ["--pr", "23"], { pull });
    assert.equal(got.status, 1);
    assert.match(got.stderr, /PR 头在取回期间变了/);
  });

  test("没有批准记录的地基修订：预演失败，退出 1", () => {
    const w = world(row("地基修订：没有批准记录"));
    const got = local(w, ["--pr", "23"]);
    assert.equal(got.status, 1);
    assert.match(got.stdout, /预演失败：approval-record-missing pr=23/);
  });

  test("用法错误退出 2：缺编号、未知参数、--review 没配 --print-approval、--merged 没配 --print-approval", () => {
    const w = world(row("普通板块：module 分支 squash"));
    for (const args of [[], ["--pr"], ["--pr", "abc"], ["--pr", "23", "--bogus"], ["--pr", "23", "--review"], ["--pr", "23", "--merged", hex(1)]]) {
      assert.equal(local(w, args).status, 2, args.join(" "));
    }
  });
  test("--print-approval --review：头上有可信的 strict 审查：打印的记录带 review（context、headSha、审查运行号）", () => {
    const w = world(row("地基修订：没有批准记录"));
    const routes = { ...w.routes };
    const artifacts = {};
    const { runId } = giveReview({ routes, artifacts, repository: REPO, pr: w.number, head: w.head, review: { checklist: "strict" } });
    const got = local(w, ["--pr", "23", "--print-approval", "--review"], { routes, artifacts });
    assert.equal(got.status, 0, got.stderr + got.stdout);
    const record = JSON.parse(got.stdout.slice(got.stdout.indexOf("{")));
    assert.deepEqual(record.review, { context: "independent-review", headSha: w.head, runId });
    assert.deepEqual(Object.keys(record).slice(-1), ["review"]);
  });
  test("--print-approval --review：审查清单只是 standard：退出 1，不输出记录", () => {
    const w = world(row("地基修订：没有批准记录"));
    const routes = { ...w.routes };
    const artifacts = {};
    giveReview({ routes, artifacts, repository: REPO, pr: w.number, head: w.head, review: { checklist: "standard" } });
    const got = local(w, ["--pr", "23", "--print-approval", "--review"], { routes, artifacts });
    assert.equal(got.status, 1);
    assert.ok(!got.stdout.includes("approvalId"));
    assert.match(got.stderr, /review-not-ready review-invalid/);
  });
  test("--print-approval --review：PR 头上没有可信审查时退出 1，不输出记录（要求审查通过且是 strict 清单）", () => {
    const w = world(row("地基修订：没有批准记录"));
    const got = local(w, ["--pr", "23", "--print-approval", "--review"]);
    assert.equal(got.status, 1, got.stderr + got.stdout);
    assert.ok(!got.stdout.includes("approvalId"), got.stdout);
  });
});

describe("--print-approval", () => {
  test("地基修订没有记录：打印一条记录（字段、approvalId 格式、绑定当前目标与候选树），parseApprovals 通过", () => {
    const w = world(row("地基修订：没有批准记录"));
    const got = local(w, ["--pr", "23", "--print-approval"]);
    assert.equal(got.status, 0, got.stderr + got.stdout);
    const record = JSON.parse(got.stdout.slice(got.stdout.indexOf("{")));
    assert.deepEqual(Object.keys(record), ["approvalId", "kind", "pr", "targetSha", "baseSha", "headSha", "mergedTree", "allowedPaths", "migrationMode"]);
    assert.equal(record.approvalId, "pr23-" + w.target.slice(0, 12));
    assert.equal(record.kind, "foundation-repair");
    assert.equal(record.pr, 23);
    assert.equal(record.targetSha, w.target);
    assert.equal(record.baseSha, w.target);
    assert.equal(record.headSha, w.head);
    assert.equal(record.mergedTree, w.tree);
    assert.deepEqual(record.allowedPaths, ["src/lib/helper.ts"]);
    assert.equal(record.migrationMode, "none");
    assert.doesNotThrow(() => parseApprovals(JSON.stringify({ approvals: [record] })));
  });

  test("往返：把打印出的记录放进 main 之后，同一个 PR 的预演由 approval-record-missing 变成 success", () => {
    const w = world(row("地基修订：没有批准记录"));
    assert.equal(workflow(w).outputs.state, "failure");
    const printed = local(w, ["--pr", "23", "--print-approval"]);
    const record = JSON.parse(printed.stdout.slice(printed.stdout.indexOf("{")));
    const main = w.repo.squashOnto("main", { ".github/release-approvals.json": JSON.stringify({ approvals: [record] }, null, 2) + "\n" }, "approval");
    w.repo.branch("main", main);
    const after = workflow(w);
    assert.equal(after.outputs.state, "success", after.outputs.summary);
    assert.match(after.outputs.summary, /^foundation-repair target=[0-9a-f]{7} head=[0-9a-f]{7}$/);
  });

  test("带迁移的地基修订：migrationMode 为 foundation-append，allowedPaths 含迁移文件", () => {
    const w = world({
      name: "带迁移的地基修订", head: "fix/foundation-7",
      files: { after: { "src/lib/helper.ts": "export const helper = 2;\n", [MIGRATIONS + "20260103000000_foundation_add_orders.sql"]: "create table orders (id int);\n" } },
    });
    const got = local(w, ["--pr", "23", "--print-approval"]);
    assert.equal(got.status, 0, got.stderr + got.stdout);
    const record = JSON.parse(got.stdout.slice(got.stdout.indexOf("{")));
    assert.equal(record.migrationMode, "foundation-append");
    assert.deepEqual(record.allowedPaths, [MIGRATIONS + "20260103000000_foundation_add_orders.sql", "src/lib/helper.ts"]); // 路径按字典序排列：db/ 在 src/ 之前
  });

  test("同键记录已落地且绑定相同：退出 5，打印 approval-record-exists，不输出记录", () => {
    const w = world(row("地基修订：有效批准记录"));
    const got = local(w, ["--pr", "23", "--print-approval"]);
    assert.equal(got.status, 5, got.stderr + got.stdout);
    assert.match(got.stderr, /approval-record-exists pr=23/);
    assert.ok(!got.stdout.includes('"approvalId"'));
  });

  test("同键记录已落地、原头已变：退出 4，打印 approval-record-conflict，不输出记录", () => {
    const w = world(row("地基修订：PR 头在记录之后变了"));
    const got = local(w, ["--pr", "23", "--print-approval"]);
    assert.equal(got.status, 4, got.stderr + got.stdout);
    assert.match(got.stderr, /approval-record-conflict pr=23/);
    assert.ok(!got.stdout.includes('"approvalId"'));
  });

  test("不是需要记录的 PR（普通板块）：退出 1，不输出记录", () => {
    const w = world(row("普通板块：module 分支 squash"));
    const got = local(w, ["--pr", "23", "--print-approval"]);
    assert.equal(got.status, 1);
    assert.ok(!got.stdout.includes('"approvalId"'));
  });

  test("--merged：对已合入的修订，用合并提交的第一父与树生成记录", () => {
    const w = world(row("地基修订：没有批准记录"));
    const pull = {
      number: 23, state: "closed", merge_commit_sha: w.merge, head: { sha: w.head, ref: "fix/foundation-7", repo: { full_name: REPO } }, base: { ref: "integration" },
    };
    const got = local(w, ["--pr", "23", "--print-approval", "--merged", w.merge], { pull });
    assert.equal(got.status, 0, got.stderr + got.stdout);
    const record = JSON.parse(got.stdout);
    assert.equal(record.targetSha, w.target);
    assert.equal(record.mergedTree, w.tree);
    assert.equal(record.headSha, w.head);
    assert.deepEqual(record.allowedPaths, ["src/lib/helper.ts"]);
  });

  test("--merged：给的提交不是这个 PR 的合并提交，报错退出 1", () => {
    const w = world(row("地基修订：没有批准记录"));
    const pull = {
      number: 23, state: "closed", merge_commit_sha: w.merge, head: { sha: w.head, ref: "fix/foundation-7", repo: { full_name: REPO } }, base: { ref: "integration" },
    };
    const got = local(w, ["--pr", "23", "--print-approval", "--merged", w.head], { pull });
    assert.equal(got.status, 1);
    assert.match(got.stderr, /不是这个 PR 的合并提交/);
  });
});

describe("previewPr：极简档的地基修订、发布路由", () => {
  const git = (w) => ({ git: (...args) => w.repo.git(...args) });

  test("极简档（deliveryBranch 为 main）：地基修订没有批准记录，按 reviewBound 分类，摘要写 record-after-merge", () => {
    const w = world({ name: "极简档地基修订", base: "main", head: "fix/foundation-7", files: { after: { "src/lib/helper.ts": "export const helper = 2;\n" } } });
    const got = previewPr({ headSha: w.head, baseBranch: "main", headBranch: "fix/foundation-7", prNumber: 23, deliveryBranch: "main" }, git(w));
    assert.equal(got.state, "success");
    assert.match(got.summary, /^foundation-repair record-after-merge pr=23 target=[0-9a-f]{7} head=[0-9a-f]{7}$/);
    const twoLayer = previewPr({ headSha: w.head, baseBranch: "main", headBranch: "fix/foundation-7", prNumber: 23 }, git(w));
    assert.equal(twoLayer.state, "failure", "两层结构里目标是 integration，目标为 main 的 fix/foundation 不成立");
  });

  test("极简档的外仓 PR 不走 reviewBound", () => {
    const w = world({ name: "极简档外仓", base: "main", head: "fix/foundation-7", files: { after: { "src/lib/helper.ts": "export const helper = 2;\n" } } });
    const got = previewPr({ headSha: w.head, baseBranch: "main", headBranch: "fix/foundation-7", prNumber: 23, deliveryBranch: "main", sameRepo: false }, git(w));
    assert.equal(got.state, "failure");
  });

  describe("发布 PR（main ← integration）：与 guard.yml 的 decide 同一口径（checkReleasePr，再加 integration-schema）", () => {
    process.env.GITHUB_REPOSITORY = REPO;
    const run = (w, head, routes, extra = {}) => previewPr(
      { headSha: head, baseBranch: "main", headBranch: "integration", prNumber: 23, github: { api: fakeApi(routes) }, ...extra }, git(w),
    );
    // 世界：main 是引导合并之上多一份批准记录；integration 停在引导合并。i1 在 integration 上再加一个提交，作为发布 PR 的头（integration 的当前头）。
    const source = { name: "发布", base: "main", head: "integration", files: { after: { "src/features/storefront/z.ts": "export const z = 1;\n" } } };
    const releaseWorld = (files = { "src/features/storefront/z.ts": "export const z = 1;\n" }) => {
      const w = world(source);
      const head = w.repo.squashOnto("integration", files, "I1");
      return { w, head };
    };
    const schemaRoutes = (head, { creator = "github-actions[bot]", state = "success", conclusion = "success" } = {}) => ({
      ["commits/" + head + "/statuses?per_page=100"]: [[{ context: "integration-schema", state, creator: { login: creator }, target_url: "https://github.com/" + REPO + "/actions/runs/900" }]],
      "actions/runs/900": {
        id: 900, repository: { full_name: REPO }, head_branch: "main", event: "workflow_run", path: ".github/workflows/migrate-integration.yml@refs/heads/main", conclusion,
      },
    });

    test("合并结果保留 main 的 .github、无冲突、integration-schema 可信：success，摘要 github=ok schema=trusted", () => {
      const { w, head } = releaseWorld();
      const got = run(w, head, schemaRoutes(head));
      assert.equal(got.state, "success", got.summary + got.lines.join("\n"));
      assert.match(got.summary, /^release target=[0-9a-f]{7} head=[0-9a-f]{7} github=ok schema=trusted$/);
      assert.ok(got.summary.includes("head=" + head.slice(0, 7)));
    });
    // 第三轮审查中 3：工作流预演（requireCodeAtTarget）要求工作区检出的就是刚取到的 main 当前头；检出之后 main 前进了，旧代码不给新目标报成功。
    test("工作流预演：检出的就是 main 当前头：success；检出之后 main 前进：抛 code-not-current，不报成功；本机 --pr（不传这个选项）不受影响", () => {
      const { w, head } = releaseWorld();
      w.repo.git("update-ref", "--no-deref", "HEAD", w.repo.rev("main"));
      const fine = run(w, head, schemaRoutes(head), { requireCodeAtTarget: true });
      assert.equal(fine.state, "success", fine.summary);
      const advanced = w.repo.squashOnto("main", { "docs/other-note.md": "# later\n" }, "main moves on");
      w.repo.branch("main", advanced);
      assert.notEqual(w.repo.git("rev-parse", "HEAD").trim(), advanced, "前提：检出的是旧的 main 头");
      assert.throws(() => run(w, head, schemaRoutes(head), { requireCodeAtTarget: true }), (error) => error.code === "code-not-current" && /请重跑/.test(error.message));
      const local = run(w, head, schemaRoutes(head));
      assert.equal(local.state, "success", "不传选项（本机）照常预演");
      assert.ok(local.summary.includes("target=" + advanced.slice(0, 7)));
    });
    test("工作流入口把这个选项传给 previewPr，并把 code-not-current 作为摘要码写出（不落成 preview-error）；手册写明这个原因码", () => {
      const source = readFileSync(new URL("../release-preview.mjs", import.meta.url), "utf8");
      assert.match(source, /deliveryBranch: deliveryBranchOf\(\{ git: localGit \}\), requireCodeAtTarget: true \}\)/);
      assert.ok(source.includes('["bad-path", "tier-unavailable", "code-not-current"].includes(error.code)'));
      const manualText = readFileSync(new URL("../../../docs/workflow-manual.md", import.meta.url), "utf8");
      assert.ok(manualText.includes("`code-not-current`（预演检出的代码不是 `main` 当前头"));
    });
    test("integration-schema 不是 github-actions[bot] 创建的：failure，schema=missing", () => {
      const { w, head } = releaseWorld();
      const got = run(w, head, schemaRoutes(head, { creator: "someone" }));
      assert.equal(got.state, "failure");
      assert.match(got.summary, /github=ok schema=missing$/);
    });
    test("读不到状态（接口出错）：按不可信处理，failure，schema=unknown", () => {
      const { w, head } = releaseWorld();
      const got = run(w, head, {});
      assert.equal(got.state, "failure");
      assert.match(got.summary, /github=ok schema=unknown$/);
    });
    test("与目标冲突：failure，摘要 conflict，说明里列出冲突文件", () => {
      const { w, head } = releaseWorld();
      const conflicting = w.repo.squashOnto("main", { "src/features/storefront/z.ts": "export const z = 2;\n" }, "main edits z");
      w.repo.branch("main", conflicting);
      const got = run(w, head, schemaRoutes(head));
      assert.equal(got.state, "failure");
      assert.ok(got.summary.startsWith("conflict target=" + conflicting.slice(0, 7)), got.summary);
      assert.match(got.lines.join("\n"), /冲突文件：`src\/features\/storefront\/z\.ts`/);
    });

    // 2.15 之前预演只凭"无冲突加 schema 可信"报绿（github=unchecked），守卫的发布路径却会拒绝。下面三例 schema 都可信，预演与守卫同样拒绝。
    test("反例：integration 上有未经 main 的 .github 改动，schema 可信，守卫会拒绝，预演也 failure（release-check code=github-changed）", () => {
      const { w, head } = releaseWorld({ "src/features/storefront/z.ts": "export const z = 1;\n", ".github/workflows/e2e.yml": "name: e2e v2\n" });
      const routes = schemaRoutes(head);
      const got = run(w, head, routes);
      assert.equal(got.state, "failure");
      assert.match(got.summary, /^release-check code=github-changed target=[0-9a-f]{7} head=[0-9a-f]{7}$/);
      assert.match(got.lines.join("\n"), /\.github/);
      assert.match(got.lines.join("\n"), /`\.github\/workflows\/e2e\.yml`/);
      // 同一夹具上 integration-schema 确实可信：只因为 .github 才失败，不是 schema。
      assert.equal(hasTrustedSchemaStatus(head, { api: fakeApi(routes) }), true);
      // 守卫调的是同一个函数。
      const checked = checkReleasePr({ baseSha: got.target, headSha: head, io: git(w) });
      assert.equal(checked.ok, false);
      assert.equal(checked.code, "github-changed");
    });
    test("反例：PR 头不是 integration 的当前头（头落后），schema 可信，也 failure（release-check code=head-not-tip）", () => {
      const { w, head } = releaseWorld();
      w.repo.squashOnto("integration", { "src/features/storefront/y.ts": "export const y = 1;\n" }, "I2");
      const got = run(w, head, schemaRoutes(head));
      assert.equal(got.state, "failure");
      assert.match(got.summary, /^release-check code=head-not-tip /);
    });
    test("反例：头来自别的仓库，schema 可信，也 failure（release-check code=not-same-repo）", () => {
      const { w, head } = releaseWorld();
      const got = run(w, head, schemaRoutes(head), { sameRepo: false });
      assert.equal(got.state, "failure");
      assert.match(got.summary, /^release-check code=not-same-repo /);
    });
  });
});

describe("工作流入口按 main 上的 docs/tier.md 取交付分支（阶段 4 接线）", () => {
  // 目标 main 的 fix/foundation-4 只改 src/lib/helper.ts；main 当前头上放一份 docs/tier.md（tier 为 null 表示没有这个文件）。
  function tierWorld(tier) {
    const w = world({ name: "tier", base: "main", head: "fix/foundation-4", files: { after: { "src/lib/helper.ts": "export const helper = 9;\n" } }, expect: {} });
    // 世界里默认有 docs/tier.md（标准档）；null 表示把它删掉。
    const tip = w.repo.squashOnto("main", { "docs/tier.md": tier === null ? null : "tier: " + tier + "\n" }, "tier");
    w.repo.branch("main", tip);
    w.repo.setRemote("main", tip);
    return w;
  }
  test("极简档：交付分支是 main，没有批准记录的地基修订按 reviewBound 成功（合并后再追加记录）", () => {
    const w = tierWorld("minimal");
    const got = workflow(w);
    assert.equal(got.status, 0, got.stderr);
    assert.equal(got.outputs.state, "success");
    assert.match(got.outputs.summary, /^foundation-repair record-after-merge pr=23 target=[0-9a-f]{7} head=[0-9a-f]{7}$/);
  });
  test("标准档、高保障档：交付分支是 integration，目标 main 的这个 PR 只可能是 main 上的维护类别，路径不对就失败", () => {
    for (const tier of ["standard", "high"]) {
      const got = workflow(tierWorld(tier));
      assert.equal(got.outputs.state, "failure", tier);
      assert.match(got.outputs.summary, /^maintenance-paths class=main-maintenance$/, tier);
    }
  });
  test("读不出档位（没有 docs/tier.md）：预演失败，摘要 tier-unavailable，不替合并入口猜成 integration（修复 1，审查发现 5）；退出码仍是 0", () => {
    const got = workflow(tierWorld(null));
    assert.equal(got.status, 0, got.stderr);
    assert.equal(got.outputs.state, "failure");
    assert.equal(got.outputs.summary, "tier-unavailable");
    assert.match(got.summary, /无法读取 main 上的档位/);
  });
  test("档位文件损坏（两行、值不认识、行首行尾有空白）：同样 tier-unavailable，不是某一档", () => {
    const damaged = (text) => {
      const w = tierWorld(null);
      const tip = w.repo.squashOnto("main", { "docs/tier.md": text }, "damaged tier");
      w.repo.branch("main", tip);
      w.repo.setRemote("main", tip);
      return workflow(w);
    };
    for (const text of ["tier: minimal\ntier: standard\n", "tier: mostly\n", " tier: minimal\n", "tier: minimal \n", "# nothing\n"]) {
      const got = damaged(text);
      assert.equal(got.status, 0, JSON.stringify(text));
      assert.deepEqual([got.outputs.state, got.outputs.summary], ["failure", "tier-unavailable"], JSON.stringify(text));
    }
  });
});

describe("stage-0 引导迁移的预检补查：普通文件（100644 blob）与真实存在的时间戳（2.3a 阶段 2 审查待补，阶段 4 做）", () => {
  const stage0 = row("交接前：stage-0 引导");
  const MIGRATION = "db/migrations/";
  // 与现成的 stage-0 行相同，只换引导迁移文件（名字与模式）。
  const variant = (name, spec) => {
    const after = Object.fromEntries(Object.entries(stage0.files.after).filter(([path]) => !path.startsWith(MIGRATION)));
    after[MIGRATION + name] = spec;
    return { ...stage0, files: { after } };
  };
  const content = "create table t (id int);\n";
  test("对照：合规的引导迁移预演成功", () => {
    const w = world(variant("20260101000000_foundation_schema.sql", content));
    const got = workflow(w);
    assert.equal(got.outputs.state, "success", got.text);
  });
  test("时间戳不是真实存在的时间（13 月）：bad-migration，文件名在摘要里", () => {
    const w = world(variant("20261301000000_foundation_schema.sql", content));
    const got = workflow(w);
    assert.equal(got.outputs.state, "failure");
    assert.equal(got.outputs.summary, "bad-migration file=20261301000000_foundation_schema.sql");
  });
  test("模式是 100755：bad-migration（collectBatches 第 0 批要 100644 blob）", () => {
    const w = world(variant("20260101000000_foundation_schema.sql", { content, mode: "100755" }));
    const got = workflow(w);
    assert.equal(got.outputs.state, "failure");
    assert.equal(got.outputs.summary, "bad-migration file=20260101000000_foundation_schema.sql");
  });
  test("符号链接（120000）：bad-migration", () => {
    const w = world(variant("20260101000000_foundation_schema.sql", { content: "other.sql", mode: "120000" }));
    const got = workflow(w);
    assert.equal(got.outputs.state, "failure");
    assert.equal(got.outputs.summary, "bad-migration file=20260101000000_foundation_schema.sql");
  });
});
