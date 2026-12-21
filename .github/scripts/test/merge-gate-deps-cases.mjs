// merge-gate.mjs 的依赖清单与自检（2.3a 阶段 4 第 28 项，M6-A 的 merge-pr.sh 只从 origin/main 导出清单里的文件来运行本入口）：
// ① 静态走查：从 merge-gate.mjs 出发跟踪全部相对导入，每个文件都落在 TRUSTED_COPY_PATHS 里；batch-state.mjs 只导入 node: 模块；
// ② 实跑：只把清单里的文件复制到 local/test-fixtures/ 下的副本，在那里跑 --self-check；删掉副本里的 batch-state.mjs 就失败；
// ③ 文件头注释里的清单与 TRUSTED_COPY_PATHS 逐字相同；
// ④ 债务门只用可信副本里的 debt.mjs，工作树里的同名文件不被调用。
// .ai/bin/debt.mjs（M6-B 2.23）合入前用一个只含 process.exit(0) 的假文件顶替；合入后同样走查它。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { main as debtMain, renderLedger, rowsFromReceipt } from "../../../.ai/bin/debt.mjs";
import { TRUSTED_COPY_PATHS } from "../merge-gate.mjs";
import { GATE_DEBT_FULL_TIMEOUT_MS, GATE_DEBT_QUICK_TIMEOUT_MS } from "../tier.mjs";
import { fixtureRoot } from "./helpers/fixture-root.mjs";
import { gateWorld } from "./helpers/gate-world.mjs";

const templateRoot = resolve(fileURLToPath(new URL("../../../", import.meta.url)));
const gateFile = join(templateRoot, ".github/scripts/merge-gate.mjs");
const rel = (path) => relative(templateRoot, path).split(sep).join("/");
const covered = (path) => TRUSTED_COPY_PATHS.some((entry) => path === entry || path.startsWith(entry + "/"));

const created = [];
after(() => created.forEach((dir) => rmSync(dir, { recursive: true, force: true })));
const scratch = (name) => {
  const dir = join(fixtureRoot(), "merge-gate-deps", name);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  created.push(dir);
  return dir;
};

// 一个文件里的相对导入：import / export … from "./x"、import("./x")、new URL("./x", import.meta.url)。
const IMPORT = /(?:import|export)\s+(?:[^'"()]*?\s+from\s+)?["'](\.{1,2}\/[^"']+)["']|import\(\s*["'](\.{1,2}\/[^"']+)["']\s*\)|new URL\(\s*["'](\.{1,2}\/[^"']+)["']\s*,\s*import\.meta\.url\s*\)/g;
const BARE = /(?:import|export)\s+(?:[^'"()]*?\s+from\s+)?["']([^."'][^"']*)["']/g;
function dependencies(file) {
  const source = readFileSync(file, "utf8");
  const relative = [...source.matchAll(IMPORT)].map((match) => resolve(dirname(file), match[1] ?? match[2] ?? match[3]));
  const bare = [...source.matchAll(BARE)].map((match) => match[1]);
  return { relative, bare };
}
function walk(entry) {
  const seen = new Set();
  const bare = new Map();
  const queue = [entry];
  while (queue.length > 0) {
    const file = queue.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    if (!existsSync(file)) continue;
    const found = dependencies(file);
    bare.set(file, found.bare);
    for (const next of found.relative) queue.push(next);
  }
  return { files: [...seen], bare };
}

describe("① 静态走查：从 merge-gate.mjs 出发的每个文件都在 TRUSTED_COPY_PATHS 里", () => {
  const { files, bare } = walk(gateFile);
  test("走查到的文件（含债务门脚本）都落在清单里", () => {
    assert.ok(files.length >= 8, "至少走到 8 个文件：" + files.map(rel).join());
    for (const file of files) assert.ok(covered(rel(file)), rel(file) + " 不在 TRUSTED_COPY_PATHS 里");
    assert.ok(files.some((file) => rel(file) === ".ai/bin/batch-state.mjs"), "走到了 batch-state.mjs");
    assert.ok(files.some((file) => rel(file) === ".ai/bin/debt.mjs"), "走到了债务门脚本（new URL(…, import.meta.url)）");
  });
  test("所有裸导入都是 node: 内置模块或本模板锁定的依赖（pg 只在 connect() 里动态导入）", () => {
    for (const [file, names] of bare) {
      for (const name of names) assert.ok(name.startsWith("node:"), rel(file) + " 导入了 " + name);
    }
  });
  test("batch-state.mjs 只导入 node: 开头的模块（它在清单里只靠清单里的文件运行；M6-A 2.5 往里加内容只许是纯函数，不加任何新的 import）", () => {
    const file = join(templateRoot, ".ai/bin/batch-state.mjs");
    const found = dependencies(file);
    assert.deepEqual(found.relative, []);
    for (const name of found.bare) assert.ok(name.startsWith("node:"), name);
  });
  test(".ai/bin/debt.mjs 已合入时同样走查它；还没有时 skip（M6-B 2.23 未合入）", { skip: !existsSync(join(templateRoot, ".ai/bin/debt.mjs")) && "M6-B 2.23 未合入（debt.mjs 不存在）" }, () => {
    const found = walk(join(templateRoot, ".ai/bin/debt.mjs"));
    for (const file of found.files) assert.ok(covered(rel(file)), rel(file) + " 不在 TRUSTED_COPY_PATHS 里");
  });
  test("清单里的每一项在模板里都存在（债务门脚本除外，它由 M6-B 建）", () => {
    for (const entry of TRUSTED_COPY_PATHS) {
      if (entry === ".ai/bin/debt.mjs") continue;
      assert.ok(existsSync(join(templateRoot, entry)), entry);
    }
  });
});

// 复制清单里的文件到 dir（.github/scripts 里不含 test/，那是测试自己的东西）；debt.mjs 不存在时放一个只含 process.exit(0) 的假文件。
function exportCopy(dir, { debt = "process.exit(0);\n" } = {}) {
  for (const entry of TRUSTED_COPY_PATHS) {
    const from = join(templateRoot, entry);
    const to = join(dir, entry);
    mkdirSync(dirname(to), { recursive: true });
    if (!existsSync(from)) {
      writeFileSync(to, debt);
      continue;
    }
    if (statSync(from).isDirectory()) cpSync(from, to, { recursive: true, filter: (source) => !source.split(sep).includes("test") && !source.split(sep).includes("node_modules") });
    else cpSync(from, to);
  }
}
const selfCheck = (dir) => spawnSync(process.execPath, [join(dir, ".github/scripts/merge-gate.mjs"), "--self-check"], { encoding: "utf8", cwd: dir, env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot } });

describe("② 实跑：只有清单里的文件时 --self-check 通过；少一项就被发现", () => {
  test("副本里 --self-check 退出 0、打印 merge-gate self-check ok", () => {
    const dir = scratch("copy-ok");
    exportCopy(dir);
    const result = selfCheck(dir);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "merge-gate self-check ok\n");
  });
  test("删掉副本里的 batch-state.mjs：退出非 0（证明清单少一项就会被发现）", () => {
    const dir = scratch("copy-missing");
    exportCopy(dir);
    rmSync(join(dir, ".ai/bin/batch-state.mjs"));
    assert.notEqual(selfCheck(dir).status, 0);
  });
  test("副本里没有债务门脚本：退出 1，列出缺的文件；债务门脚本语法有错：同样退出 1", () => {
    const dir = scratch("copy-no-debt");
    exportCopy(dir);
    rmSync(join(dir, ".ai/bin/debt.mjs"));
    const missing = selfCheck(dir);
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /\.ai\/bin\/debt\.mjs/);
    const broken = scratch("copy-bad-debt");
    exportCopy(broken, { debt: "process.exit(0;\n" });
    if (!existsSync(join(templateRoot, ".ai/bin/debt.mjs"))) assert.equal(selfCheck(broken).status, 1);
  });
  test("--self-check 不接受别的参数（退出 2）", () => {
    const dir = scratch("copy-usage");
    exportCopy(dir);
    const result = spawnSync(process.execPath, [join(dir, ".github/scripts/merge-gate.mjs"), "--self-check", "--pr", "1"], { encoding: "utf8", cwd: dir });
    assert.equal(result.status, 2);
  });
});

describe("③ 文件头注释里的清单与导出命令跟 TRUSTED_COPY_PATHS 逐字相同", () => {
  const header = readFileSync(gateFile, "utf8").split("\n").filter((line) => line.startsWith("//")).join("\n");
  test("清单行", () => assert.ok(header.includes("//   " + TRUSTED_COPY_PATHS.join("  ")), header));
  test("git archive 导出命令", () => assert.ok(header.includes('git archive "$main_sha" ' + TRUSTED_COPY_PATHS.join(" ") + " | tar -x -C \"$dir\""), header));
  test("TRUSTED_COPY_PATHS 是冻结的，且恰为三项", () => {
    assert.ok(Object.isFrozen(TRUSTED_COPY_PATHS));
    assert.deepEqual([...TRUSTED_COPY_PATHS], [".github/scripts", ".ai/bin/batch-state.mjs", ".ai/bin/debt.mjs"]);
  });
});

describe("④ 债务门只用可信副本里的 debt.mjs，工作树里另放的一份不被调用", () => {
  const preload = pathToFileURL(fileURLToPath(new URL("./helpers/fake-gh-preload.mjs", import.meta.url))).href;
  test("工作树里放一个总退出 0 的 debt.mjs（写自己的标记）、可信副本里放一个退出 1 的（写自己的标记）：结果是 debt-blocking，只有可信副本的标记存在", () => {
    const dir = scratch("debt-trusted");
    const markers = { trusted: join(dir, "marker-trusted"), worktree: join(dir, "marker-worktree") };
    const script = (marker, code) => "import { writeFileSync } from 'node:fs';\nwriteFileSync(" + JSON.stringify(markers[marker]) + ", process.argv.slice(2).join(' '));\nprocess.exit(" + code + ");\n";
    const copy = join(dir, "copy");
    exportCopy(copy, { debt: script("trusted", 1) });
    // 本模板里 debt.mjs 已存在时用可信副本里的覆盖它。
    writeFileSync(join(copy, ".ai/bin/debt.mjs"), script("trusted", 1));
    const w = gateWorld("gate-deps-debt", { tier: "standard", cap: 1 });
    try {
      const p = w.release();
      mkdirSync(join(w.repo.dir, ".ai/bin"), { recursive: true });
      writeFileSync(join(w.repo.dir, ".ai/bin/debt.mjs"), script("worktree", 0));
      writeFileSync(join(dir, "routes.json"), JSON.stringify(w.routes));
      writeFileSync(join(dir, "artifacts.json"), JSON.stringify(w.artifacts));
      const result = spawnSync(process.execPath, ["--import", preload, join(copy, ".github/scripts/merge-gate.mjs"), "--pr", String(p.number)], {
        cwd: w.repo.dir, encoding: "utf8",
        env: {
          PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GITHUB_REPOSITORY: "acme/shop", FAKE_GH_ROUTES: join(dir, "routes.json"), FAKE_GH_ARTIFACTS: join(dir, "artifacts.json"),
        },
      });
      const out = JSON.parse(result.stdout);
      assert.equal(result.status, 1, result.stderr + result.stdout);
      assert.deepEqual([out.decision, out.reason], ["deny", "debt-blocking"]);
      assert.equal(existsSync(markers.trusted), true, "可信副本里的债务门被调用了");
      assert.equal(readFileSync(markers.trusted, "utf8"), "check --gate G2 --ref " + p.head + " --full");
      assert.equal(existsSync(markers.worktree), false, "工作树里的债务门没有被调用");
    } finally {
      w.dispose();
    }
  });
  test("对照：可信副本里的债务门退出 0 时，同一个 PR allow（子进程里端到端跑通：真实的 git、假 gh、假产物）", () => {
    const dir = scratch("debt-ok");
    const copy = join(dir, "copy");
    exportCopy(copy);
    writeFileSync(join(copy, ".ai/bin/debt.mjs"), "process.exit(0);\n");
    const w = gateWorld("gate-deps-ok", { tier: "standard", cap: 1 });
    try {
      const p = w.release();
      writeFileSync(join(dir, "routes.json"), JSON.stringify(w.routes));
      writeFileSync(join(dir, "artifacts.json"), JSON.stringify(w.artifacts));
      const result = spawnSync(process.execPath, ["--import", preload, join(copy, ".github/scripts/merge-gate.mjs"), "--pr", String(p.number)], {
        cwd: w.repo.dir, encoding: "utf8",
        env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GITHUB_REPOSITORY: "acme/shop", FAKE_GH_ROUTES: join(dir, "routes.json"), FAKE_GH_ARTIFACTS: join(dir, "artifacts.json") },
      });
      assert.equal(result.status, 0, result.stderr + result.stdout);
      assert.deepEqual(JSON.parse(result.stdout).decision, "allow");
    } finally {
      w.dispose();
    }
  });
  test("readdir：副本里没有 test 目录（导出的只是运行本入口要的文件）", () => {
    const dir = scratch("copy-shape");
    exportCopy(dir);
    assert.equal(readdirSync(join(dir, ".github/scripts")).includes("test"), false);
  });
});

describe("⑤ 发布判定接真实的债务门：报告里的台账与来源（合并历史、审查回执）不一致被拒绝", () => {
  const NOW = "2026-12-14T09:30:00Z";
  const PR_HEAD = "1".repeat(40);
  const finding = (over = {}) => ({ id: "F1", kind: "suggest", severity: "P1", risk: "high", path: "src/features/payments/a.ts", summary: "未匹配的转账可能分给错误买家", repro: "", gate: "F2-testnet", disposition: "deferred", ...over });
  // 假仓库：integration 上先合入 PR #12（板块 payments，回执里有一条 finding），再由总报告提交带入台账（只改 docs/run-report.md），发布 PR 的头就是那个报告提交。
  // 债务门用真实的 debt.mjs（进程内、同一个假仓库的真 git），GitHub 与回执读取经假的 io：来源是 PR #12 的回执。
  function setup({ source = finding(), ledgerOf }) {
    const w = gateWorld("gate-deps-ledger", { tier: "standard", cap: 1 });
    const prSha = w.advance("integration", { "src/features/payments/a.ts": "export const a = 1;\n" }, "PR #12");
    const truth = rowsFromReceipt({ findings: [source] }, { pr: 12, headSha: PR_HEAD, owner: "payments", runId: 900 });
    const rows = ledgerOf(truth);
    const report = "# 总报告\n\n" + renderLedger({ snapshot: prSha, rows, now: NOW }) + "\n";
    const p = w.release({ files: { "docs/run-report.md": report } });
    const calls = [];
    const debtIo = {
      now: () => NOW,
      git: (args) => (args[0] === "fetch" ? "" : w.repo.git(...args)),
      gh: () => { throw new Error("gh must not be called directly"); },
      pullsOf: (commit) => (commit === prSha ? [{ number: 12, baseRef: "integration", headRef: "module/payments", headSha: PR_HEAD }] : []),
      pull: () => null,
      changesOf: () => [{ path: "src/features/payments/a.ts", status: "M" }],
      readRecord: () => ({ ok: true, reason: "ok", runId: 900, data: { verdict: "approve", findings: [source], closesDebt: [] } }),
      print: () => {},
      err: (text) => calls.push("err:" + text),
    };
    const realDebt = (args) => {
      calls.push(args.join(" "));
      return debtMain(args, debtIo);
    };
    return { w, p, realDebt, calls };
  }
  test("台账与来源一致、没有阻断行：allow，checks.debtG2 为 pass，债务门收到的参数带 --full", () => {
    const { w, p, realDebt, calls } = setup({ source: finding({ gate: "none" }), ledgerOf: (truth) => truth });
    try {
      const r = w.gate(p.number, [], { debt: realDebt });
      assert.deepEqual([r.out.decision, r.out.reason, r.out.checks.debtG2], ["allow", "ok", "pass"], JSON.stringify(r.out));
      assert.deepEqual(calls, ["check --gate G2 --ref " + p.head + " --full"]);
    } finally {
      w.dispose();
    }
  });
  test("台账一致但有阻断行（F2-testnet 的 open）：deny debt-blocking", () => {
    const { w, p, realDebt } = setup({ ledgerOf: (truth) => truth });
    try {
      const r = w.gate(p.number, [], { debt: realDebt });
      assert.deepEqual([r.out.decision, r.out.reason], ["deny", "debt-blocking"]);
    } finally {
      w.dispose();
    }
  });
  test("总报告把来源里 open 的阻断行手改成 closed、指纹同步重算：只看报告的快速检查放行（演示漏洞），发布判定从来源重算、拒绝（debt-gate-unavailable），没有 checks.debtG2", () => {
    const { w, p, realDebt } = setup({ ledgerOf: (truth) => truth.map((row) => ({ ...row, status: "closed", closeEvidence: "PR #99 手改" })) });
    try {
      const quick = w.gate(p.number, [], { debt: (args) => realDebt(args.filter((arg) => arg !== "--full")) });
      assert.deepEqual([quick.out.decision, quick.out.reason], ["allow", "ok"], "不带 --full 只核对报告自己的行与指纹，防不住有意的改动");
      const r = w.gate(p.number, [], { debt: realDebt });
      assert.deepEqual([r.out.decision, r.out.reason], ["deny", "debt-gate-unavailable"]);
      assert.equal(r.out.checks.debtG2, undefined);
    } finally {
      w.dispose();
    }
  });
  test("总报告把阻断行整行删掉（台账为空、指纹重算）：发布判定拒绝", () => {
    const { w, p, realDebt } = setup({ ledgerOf: () => [] });
    try {
      const r = w.gate(p.number, [], { debt: realDebt });
      assert.deepEqual([r.out.decision, r.out.reason], ["deny", "debt-gate-unavailable"]);
    } finally {
      w.dispose();
    }
  });
  test("总报告里多了来源里没有的行，或把门从 F2-testnet 改成 none：发布判定拒绝", () => {
    for (const edit of [(truth) => [...truth, { ...truth[0], id: "D-77-F1" }], (truth) => truth.map((row) => ({ ...row, gate: "none" }))]) {
      const { w, p, realDebt } = setup({ ledgerOf: edit });
      try {
        const r = w.gate(p.number, [], { debt: realDebt });
        assert.deepEqual([r.out.decision, r.out.reason], ["deny", "debt-gate-unavailable"]);
      } finally {
        w.dispose();
      }
    }
  });
  test("真实入口 runDebtDefault：带 --full 的调用给 10 分钟、不带的 30 秒（源码里的超时，防止改回去）", () => {
    const text = readFileSync(gateFile, "utf8");
    assert.match(text, /timeout: args\.includes\("--full"\) \? GATE_DEBT_FULL_TIMEOUT_MS : GATE_DEBT_QUICK_TIMEOUT_MS/);
    assert.equal([GATE_DEBT_FULL_TIMEOUT_MS, GATE_DEBT_QUICK_TIMEOUT_MS].join(), "600000,30000");
    assert.ok(text.includes('io.runDebt(["check", "--gate", "G2", "--ref", H, "--full"])'));
  });
});
