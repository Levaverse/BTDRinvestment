// delivery-base.mjs（M6A 2.6 阶段 2）：按档位选交付分支，只从 origin/main 的 docs/tier.md 读，读不到就退出 1，从不回落到 integration；
// 极简档的必过检查取 main 规则集（与 M5 的 requiredChecksFromRules 同口径）；integration-pr.sh、wait-checks.sh 按它判断任务基线。
// DB-1 到 DB-10 对应计划里的用例表；后面几条是命令行与静态的补充。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { deliveryBase, main, mainSyncedInto, pinOriginMain, readRequiredChecks, requiredChecks } from "../../../.ai/bin/delivery-base.mjs";
import { requiredChecksFromRules } from "../tier.mjs";
import { createRepo } from "./helpers/fake-repo.mjs";
import { makeFixtureDir, removeFixtureDir } from "./helpers/fixture-root.mjs";
import { bashSkipReason, binPath, cleanupWorlds, shellWorld } from "./helpers/m7a-shell.mjs";

const templateRoot = fileURLToPath(new URL("../../../", import.meta.url));
const script = join(templateRoot, ".ai", "bin", "delivery-base.mjs");
const posix = (path) => path.replaceAll("\\", "/");
const dirs = [];
after(() => {
  dirs.forEach(removeFixtureDir);
  cleanupWorlds();
});

// 仓库自己当自己的 origin：git fetch origin main 取到的就是它的 main。tierText 为 null 时 main 上没有 docs/tier.md。
function repoWith(name, tierText, { branch = null } = {}) {
  const repo = createRepo(name);
  dirs.push(repo.dir);
  repo.commit(tierText === null ? { "README.md": "x\n" } : { "docs/tier.md": tierText }, "tier", "main");
  repo.git("remote", "add", "origin", repo.dir);
  if (branch) {
    repo.commit({ "README.md": "x\n" }, "task", branch);
    repo.git("symbolic-ref", "HEAD", "refs/heads/" + branch);
  }
  return repo;
}

// 注入用的假 git：fetch 什么也不做，show-ref --verify 给出 <sha> <引用>，cat-file -t 给出对象类型；其他调用返回空串。calls 记下每次调用。
const MAIN_REF = "refs/remotes/origin/main";
function fakeGit(sha, { type = "commit\n", ref = MAIN_REF, showRef = null } = {}) {
  const calls = [];
  const git = (...args) => {
    calls.push(args.join(" "));
    if (args[0] === "show-ref") return showRef ?? sha + " " + ref + "\n";
    if (args[0] === "cat-file") return type;
    return "";
  };
  return { calls, git };
}

const cli = (repo, args = [], { entry = script, env = {} } = {}) => {
  const result = spawnSync(process.execPath, [entry, ...args], { cwd: repo.dir, encoding: "utf8", env: { ...process.env, ...env }, timeout: 120000 });
  return { code: result.status, out: result.stdout, err: result.stderr };
};

describe("DB-1 到 DB-7 档位文件：从 origin/main 读，读不到退出 1", () => {
  const cases = [
    ["DB-1 tier: minimal → main", "tier: minimal\n", 0, "main"],
    ["DB-2 tier: standard → integration", "tier: standard\n", 0, "integration"],
    ["DB-3 tier: high → integration", "tier: high\n", 0, "integration"],
    ["DB-4 两行 tier: → 退出 1", "tier: standard\ntier: high\n", 1, ""],
    ["DB-5 只有“当前档位：未选定” → 退出 1", "# 档位\n\n当前档位：未选定\n", 1, ""],
    ["DB-6 文件缺失 → 退出 1", null, 1, ""],
    ["值不认识 → 退出 1", "tier: custom\n", 1, ""],
    ["带前导空格的声明 → 退出 1（档位文件按原始内容读，不先去空白）", " tier: minimal\n", 1, ""],
  ];
  for (const [name, text, code, base] of cases) {
    test(name, () => {
      const repo = repoWith("db-" + Math.abs(name.split("").reduce((sum, char) => sum * 31 + char.charCodeAt(0), 7) | 0), text);
      const got = cli(repo);
      assert.equal(got.code, code, got.err);
      assert.equal(got.out.trim(), base);
      if (code === 1) {
        assert.match(got.err, /The development tier could not be read from main/);
        assert.equal(got.out.trim(), "", "读不到档位时不回落：什么都不输出");
      }
    });
  }

  test("DB-7 删掉 tier.mjs：退出 1（不回落）", () => {
    const tpl = makeFixtureDir("db-7-tpl");
    dirs.push(tpl);
    cpSync(join(templateRoot, ".ai", "bin", "delivery-base.mjs"), join(tpl, ".ai", "bin", "delivery-base.mjs"), { recursive: true });
    const scripts = join(templateRoot, ".github", "scripts");
    cpSync(scripts, join(tpl, ".github", "scripts"), { recursive: true, filter: (source) => !/[\\/](test|node_modules)([\\/]|$)/.test(source.slice(scripts.length)) });
    const repo = repoWith("db-7", "tier: standard\n");
    const before = cli(repo, [], { entry: join(tpl, ".ai", "bin", "delivery-base.mjs") });
    assert.equal(before.code, 0, before.err);
    assert.equal(before.out.trim(), "integration");
    rmSync(join(tpl, ".github", "scripts", "tier.mjs"));
    const got = cli(repo, [], { entry: join(tpl, ".ai", "bin", "delivery-base.mjs") });
    assert.equal(got.code, 1);
    assert.equal(got.out.trim(), "");
  });

  test("origin 不可达或没有 main：退出 1，没有回落", () => {
    const repo = repoWith("db-no-origin", "tier: minimal\n");
    repo.git("remote", "set-url", "origin", join(repo.dir, "does-not-exist"));
    const got = cli(repo);
    assert.equal(got.code, 1);
    assert.equal(got.out.trim(), "");
  });

  test("--json 带档位与 main 提交号；参数不对退出 2", () => {
    const repo = repoWith("db-json", "tier: minimal\n");
    const got = cli(repo, ["--json"]);
    assert.equal(got.code, 0, got.err);
    assert.deepEqual(JSON.parse(got.out), { base: "main", tier: "minimal", mainSha: repo.rev("main") });
    for (const args of [["--bogus"], ["--json", "--required-checks"], ["--json", "--json"]]) assert.equal(cli(repo, args).code, 2, JSON.stringify(args));
  });

  test("deliveryBase 的 io 可注入：拿到的提交号原样交给 readTier；档位文字按原始内容解析", async () => {
    const { calls, git } = fakeGit("a".repeat(40));
    const io = { git, show: (spec) => { calls.push("show " + spec); return "tier: minimal\n"; } };
    assert.deepEqual(await deliveryBase({ io }), { base: "main", tier: "minimal", mainSha: "a".repeat(40) });
    // 抓取、精确读 refs/remotes/origin/main、核对对象是提交、之后一律用提交号（从不解析简写 origin/main）
    assert.deepEqual(calls, ["fetch --no-tags origin +refs/heads/main:" + MAIN_REF, "show-ref --verify " + MAIN_REF, "cat-file -t " + "a".repeat(40), "show " + "a".repeat(40) + ":docs/tier.md"]);
    assert.ok(calls.every((call) => !call.startsWith("rev-parse") && !call.replaceAll(MAIN_REF, "").includes("origin/main")), "没有任何调用用简写 origin/main 或 rev-parse：" + calls.join(" | "));
    await assert.rejects(() => deliveryBase({ io: { git: () => "not-a-sha", show: () => "tier: minimal\n" } }), /could not be read from main/);
    await assert.rejects(() => deliveryBase({ io: { git: () => { throw new Error("offline"); }, show: () => "" } }), /could not be read from main/);
  });

  test("pinOriginMain：fetch 失败抛错；show-ref 的输出不是恰好一行 <40 位小写十六进制> refs/remotes/origin/main、或对象不是提交，都抛错，且不会读档位", async () => {
    const sha = "a".repeat(40);
    const failing = fakeGit(sha);
    assert.throws(() => pinOriginMain({ git: (...args) => { failing.git(...args); if (args[0] === "fetch") throw new Error("offline"); return ""; } }), /offline/);
    assert.deepEqual(failing.calls, ["fetch --no-tags origin +refs/heads/main:" + MAIN_REF], "fetch 失败后不去读本地残留的引用");
    for (const showRef of ["", "\n", sha, sha + " ", sha + " refs/tags/origin/main", sha + " refs/heads/main", sha + " " + MAIN_REF + "2", sha + " " + MAIN_REF + " extra", "A".repeat(40) + " " + MAIN_REF,
      sha.slice(1) + " " + MAIN_REF, sha + "a " + MAIN_REF, sha + " " + MAIN_REF + "\n" + sha + " " + MAIN_REF, "origin/main", "not-a-sha"]) {
      const { git } = fakeGit(sha, { showRef });
      assert.throws(() => pinOriginMain({ git }), /not a commit/, JSON.stringify(showRef));
    }
    for (const type of ["tag\n", "tree\n", "blob\n", "", "commit extra\n", "Commit\n"]) {
      const { git } = fakeGit(sha, { type });
      assert.throws(() => pinOriginMain({ git }), /not a commit/, JSON.stringify(type));
    }
    assert.equal(pinOriginMain(fakeGit(sha, { showRef: sha + " " + MAIN_REF + "\r\n" })), sha, "Windows 的换行也认");
  });

  // 同名的标签、本地分支顶替不了：简写 origin/main 会先匹配 refs/tags/origin/main、refs/heads/origin/main，再匹配 refs/remotes/origin/main。
  // decoy 提交上写着相反的档位；若读到的是 decoy，结果（和 --json 的 mainSha）都会变。
  for (const kind of ["tag", "branch"]) {
    for (const [real, fake, base] of [["tier: standard\n", "tier: minimal\n", "integration"], ["tier: minimal\n", "tier: standard\n", "main"]]) {
      test("同名" + (kind === "tag" ? "标签" : "本地分支") + " origin/main 写 " + fake.trim() + "，真实的 main 写 " + real.trim() + "：档位与提交号仍取自刚抓取的 main（" + base + "）", () => {
        const repo = repoWith("db-decoy-" + kind + "-" + base, real);
        const decoy = repo.commit({ "docs/tier.md": fake }, "decoy", "decoy");
        if (kind === "tag") repo.git("tag", "origin/main", decoy);
        else repo.branch("origin/main", decoy);
        assert.equal(repo.rev("origin/main"), decoy, "前提：简写确实被顶替了，否则本例什么也没证明");
        const got = cli(repo, ["--json"]);
        assert.equal(got.code, 0, got.err);
        assert.deepEqual(JSON.parse(got.out), { base, tier: real.slice(6).trim(), mainSha: repo.rev("main") });
        assert.notEqual(JSON.parse(got.out).mainSha, decoy);
        assert.equal(cli(repo).out.trim(), base);
      });
    }
  }
});

describe("DB-11 --main-synced：integration 带没带上 main（squash 同步之后不再是祖先）", () => {
  // main 上有地基和一份护栏文件，integration 从它切出，又合进了一个板块
  function split(name, tier = "tier: standard\n") {
    const repo = repoWith(name, tier);
    repo.commit({ ".ai/goals/x.md": "v1\n", "src/app.ts": "base\n" }, "foundation", "main");
    repo.git("branch", "integration", "main");
    repo.commit({ "src/module.ts": "module\n" }, "module a (#3)", "integration");
    return repo;
  }
  const run = (repo) => cli(repo, ["--main-synced"]);

  test("integration 从 main 切出：main 是祖先，退出 0", () => {
    const r = run(split("db-11-ancestor"));
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /in sync \(main is an ancestor/);
  });

  test("main 改了护栏文件、已用 --make-sync 同样的内容带进 integration：不是祖先也算同步，退出 0", () => {
    const repo = split("db-11-synced");
    repo.commit({ ".ai/goals/x.md": "v2\n", "docs/decisions/m.md": "main only\n" }, "guard change", "main");
    repo.commit({ ".ai/goals/x.md": "v2\n" }, "Sync main (1 files)", "integration");
    const r = run(repo);
    assert.equal(r.code, 0, r.out + r.err);
    assert.match(r.out, /no main-first file differs/);
  });

  test("main 改了 docs/modules.json 还没同步：退出 1，列出文件并给出 --make-sync", () => {
    const repo = split("db-11-behind");
    repo.commit({ "docs/modules.json": "{}\n" }, "plan", "main");
    const r = run(repo);
    assert.equal(r.code, 1);
    assert.match(r.out, /not in sync: 1 main-first file\(s\) differ: docs\/modules\.json/);
    assert.match(r.out, /release-preview\.mjs --make-sync/);
  });

  test("只差板块代码和不同步的文件（docs/decisions/、发布合并带回 main 的代码）：不算没同步", () => {
    const repo = split("db-11-release");
    repo.mergeCommit("main", "integration", "release", {});
    repo.commit({ "docs/decisions/a.md": "x\n", "src/other.ts": "main side\n" }, "after release", "main");
    const r = run(repo);
    assert.equal(r.code, 0, r.out + r.err);
  });

  test("两边没有共同历史：退出 1", () => {
    const repo = repoWith("db-11-unrelated", "tier: standard\n");
    repo.commit({ "README.md": "other\n" }, "root", "integration");
    const r = run(repo);
    assert.equal(r.code, 1);
    assert.match(r.out, /share no history/);
  });

  test("极简档没有 integration：退出 0", () => {
    const r = run(repoWith("db-11-minimal", "tier: minimal\n"));
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /no integration branch/);
  });

  test("git 出错（不是退出 1）时抛错，不当作同步或没同步", () => {
    const a = "a".repeat(40), b = "b".repeat(40);
    const broken = { git: () => { const error = new Error("boom"); error.status = 128; throw error; } };
    assert.throws(() => mainSyncedInto(broken, a, b), /Could not compare main with integration/);
    assert.throws(() => mainSyncedInto(broken, "main", b), /two commit ids/);
  });

  test("命令行：--main-synced 不能和别的参数一起用", () => {
    const r = cli(repoWith("db-11-usage", "tier: standard\n"), ["--main-synced", "--json"]);
    assert.equal(r.code, 2);
  });
});

describe("DB-8 必过检查：与 M5 的 requiredChecksFromRules 同口径", () => {
  const rule = (...checks) => [{ type: "required_status_checks", parameters: { required_status_checks: checks.map(([context, integration_id]) => ({ context, integration_id })) } }];

  test("DB-8 requiredChecks('main', 含 verify、guard、e2e) → verify,guard,e2e；只含 verify → 抛错", () => {
    assert.equal(requiredChecks("main", rule(["verify", 1], ["guard", 1], ["e2e", 1])).join(","), "verify,guard,e2e");
    assert.throws(() => requiredChecks("main", rule(["verify", 1])), /The main rules do not require verify and guard/);
    assert.equal(requiredChecks("integration", []).join(","), "verify,guard,e2e,Vercel");
    assert.throws(() => requiredChecks("staging", []), /Cannot read the required checks/);
  });

  test("五组规则集样例：与 tier.mjs 的结论（或抛出的文字）逐项相同；integration_id 不是正整数的检查不算", () => {
    const samples = [
      rule(["verify", 1], ["guard", 1]), rule(["verify", 1], ["guard", 1], ["e2e", 1], ["Vercel", 1], ["lint", 1]), rule(["verify", 1]), rule(["verify", 1], ["guard", null]), [],
    ];
    const outcome = (fn) => { try { return { value: fn() }; } catch (error) { return { error: error.message }; } };
    for (const rules of samples) assert.deepEqual(outcome(() => requiredChecks("main", rules)), outcome(() => requiredChecksFromRules("main", rules)));
  });

  test("readRequiredChecks：integration 不读规则集；main 读 io.rules('main')，读不到就抛错", async () => {
    let reads = 0;
    const io = { rules: async (base) => { reads += 1; assert.equal(base, "main"); return rule(["verify", 15368], ["guard", 15368], ["e2e", 15368]); } };
    assert.deepEqual(await readRequiredChecks("integration", { io }), ["verify", "guard", "e2e", "Vercel"]);
    assert.equal(reads, 0);
    assert.deepEqual(await readRequiredChecks("main", { io }), ["verify", "guard", "e2e"]);
    await assert.rejects(() => readRequiredChecks("main", { io: { rules: async () => { throw new Error("HTTP 502"); } } }), /HTTP 502/);
    await assert.rejects(() => readRequiredChecks("main", { io: { rules: async () => rule(["verify", 1]) } }), /verify and guard/);
  });

  test("--required-checks（命令行入口，io 注入）：integration 四项不读规则集；main 取规则集；规则集读不出退出 1", async () => {
    const run = async (tier, rules) => {
      const out = [];
      const err = [];
      const io = { git: fakeGit("b".repeat(40)).git, show: () => "tier: " + tier + "\n", ...(rules ? { rules } : { rules: async () => { throw new Error("must not be read"); } }) };
      const code = await main(["--required-checks"], { io, out: (text) => out.push(text), err: (text) => err.push(text) });
      return { code, out: out.join(""), err: err.join("") };
    };
    const integration = await run("standard");
    assert.deepEqual([integration.code, integration.out], [0, "verify,guard,e2e,Vercel\n"]);
    const minimal = await run("minimal", async () => rule(["verify", 9], ["guard", 9]));
    assert.deepEqual([minimal.code, minimal.out], [0, "verify,guard\n"]);
    const unreadable = await run("minimal", async () => { throw new Error("HTTP 502"); });
    assert.equal(unreadable.code, 1);
    assert.match(unreadable.err, /required checks of main could not be read/);
    const misconfigured = await run("minimal", async () => rule(["verify", 9]));
    assert.equal(misconfigured.code, 1);
  });
});

describe("DB-9 integration-pr.sh 的 require_integration_task", { skip: bashSkipReason() }, () => {
  const check = (repo, base) => {
    const result = spawnSync("bash", ["-c", 'source "$1"; require_integration_task', "_", posix(binPath("integration-pr.sh"))], {
      cwd: repo.dir, encoding: "utf8", env: { ...process.env, CEZ_BASE: base, CEZ_BRANCH: "module/shop" }, timeout: 120000,
    });
    return result.status;
  };

  test("DB-9 极简夹具：CEZ_BASE=main（或 origin/main）返回 0，integration 返回 1；标准夹具反过来；没有设置返回 1", () => {
    const minimal = repoWith("db-9-min", "tier: minimal\n", { branch: "module/shop" });
    assert.equal(check(minimal, "main"), 0);
    assert.equal(check(minimal, "origin/main"), 0);
    assert.equal(check(minimal, "integration"), 1);
    assert.equal(check(minimal, ""), 1);
    const standard = repoWith("db-9-std", "tier: standard\n", { branch: "module/shop" });
    assert.equal(check(standard, "integration"), 0);
    assert.equal(check(standard, "origin/integration"), 0);
    assert.equal(check(standard, "main"), 1);
    const unreadable = repoWith("db-9-none", null, { branch: "module/shop" });
    assert.equal(check(unreadable, "integration"), 1, "档位读不到：不放行任何基线");
    assert.equal(check(unreadable, "main"), 1);
  });

  test("任务分支与 CEZ_BRANCH 不一致时返回 1", () => {
    const repo = repoWith("db-9-branch", "tier: standard\n", { branch: "module/shop" });
    const result = spawnSync("bash", ["-c", 'source "$1"; require_integration_task', "_", posix(binPath("integration-pr.sh"))], {
      cwd: repo.dir, encoding: "utf8", env: { ...process.env, CEZ_BASE: "integration", CEZ_BRANCH: "module/other" }, timeout: 120000,
    });
    assert.equal(result.status, 1);
  });
});

describe("DB-10 wait-checks.sh 的必过检查随交付分支变化", { skip: bashSkipReason() }, () => {
  const iso = (offsetSeconds) => new Date(Date.now() + offsetSeconds * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
  let ids = 900;
  const check = (w, name, conclusion) => ({ id: ++ids, name, head_sha: w.head, status: "completed", conclusion, completed_at: iso(-600), details_url: "https://github.com/acme/shop/actions/runs/11/job/5", app: { slug: "github-actions" } });
  const mainRules = [{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "verify", integration_id: 15368 }, { context: "guard", integration_id: 15368 }] } }];
  function minimal(name, checks) {
    const w = shellWorld(name, { base: "main", tier: "minimal" });
    w.setState({ rules: { main: mainRules }, checkRuns: checks(w), statuses: [] });
    return w;
  }

  test("DB-10 极简夹具、PR 目标 main：verify、guard 绿、没有 e2e 与 Vercel → 退出 0；同一夹具 verify 红 → 退出 1 且 cezar-ci-class 存在", () => {
    const green = minimal("db-10-green", (w) => [check(w, "verify", "success"), check(w, "guard", "success")]);
    const got = green.run("wait-checks.sh", [String(green.pr), "0"]);
    assert.equal(got.code, 0, got.err);
    assert.equal(green.read("cezar-ci-result"), "green 7\n");
    assert.equal(green.read("cezar-ci-head"), green.head + "\n");

    const red = minimal("db-10-red", (w) => [check(w, "verify", "failure"), check(w, "guard", "success")]);
    const failed = red.run("wait-checks.sh", [String(red.pr), "0"]);
    assert.equal(failed.code, 1, failed.err);
    assert.equal(red.read("cezar-ci-result"), "red 7 " + red.head + "\n");
    assert.ok(red.exists("cezar-ci-class"), "判红之后写了类别文件");
  });

  test("标准夹具仍要 verify、guard、e2e、Vercel 四项：缺 Vercel 时不是绿", () => {
    const w = shellWorld("db-10-standard");
    w.setState({ checkRuns: ["verify", "guard", "e2e"].map((name) => check(w, name, "success")), statuses: [] });
    const got = w.run("wait-checks.sh", [String(w.pr), "0"]);
    assert.equal(got.code, 1);
    assert.equal(w.read("cezar-ci-result"), "timeout 7 " + w.head + "\n");
  });
});

describe("trusted-run.sh：从 origin/main 的固定提交导出一份带清单校验的可信副本再运行", { skip: bashSkipReason() }, () => {
  // origin/main 上的 merge-pr.sh 是个探针：打印它从哪里运行、TRUSTED_* 与参数，再按第一个参数退出；任务分支里另有一份"被改坏的"同名脚本。
  // trusted-export.mjs 用真实的（trusted-run.sh 从固定提交取它来导出）。
  const PROBE = '#!/usr/bin/env bash\nprintf "dir=%s\\nsha=%s\\nargs=%s\\n" "$TRUSTED_DIR" "$TRUSTED_MAIN_SHA" "$*"\nexit "${1:-0}"\n';
  const EXPORTER = readFileSync(join(templateRoot, ".ai", "bin", "trusted-export.mjs"), "utf8");
  function world(name, { exporter = true } = {}) {
    const repo = createRepo(name);
    dirs.push(repo.dir);
    repo.commit({
      "docs/tier.md": "tier: standard\n", ".ai/bin/merge-pr.sh": PROBE, ".github/scripts/merge-gate.mjs": "// gate\n", ".github/scripts/test/big-cases.mjs": "// tests\n", "src/app.ts": "x\n",
      ...(exporter ? { ".ai/bin/trusted-export.mjs": EXPORTER } : {}),
    }, "main", "main");
    repo.git("remote", "add", "origin", repo.dir);
    repo.commit({ ".ai/bin/merge-pr.sh": '#!/usr/bin/env bash\necho "TAMPERED"\nexit 0\n' }, "task", "module/shop");
    repo.git("symbolic-ref", "HEAD", "refs/heads/module/shop");
    return repo;
  }
  const run = (repo, args) => {
    const result = spawnSync("bash", [posix(binPath("trusted-run.sh")), ...args], { cwd: repo.dir, encoding: "utf8", timeout: 120000 });
    return { code: result.status, out: result.stdout, err: result.stderr };
  };
  const fields = (text) => Object.fromEntries(text.trim().split("\n").map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]));

  test("运行的是 origin/main 固定提交导出的那份（不是任务分支里改过的），带 TRUSTED_MAIN_SHA 与 TRUSTED_DIR 和原参数；目录是 <公共目录>/review-trusted/<提交号>，用完留着，第二次运行核对后复用同一个目录", () => {
    const repo = world("tr-1");
    const got = run(repo, ["merge-pr.sh", "0", "12"]);
    assert.equal(got.code, 0, got.err);
    assert.doesNotMatch(got.out, /TAMPERED/);
    const seen = fields(got.out);
    assert.equal(seen.sha, repo.rev("main"));
    assert.ok(posix(seen.dir).endsWith("/.git/review-trusted/" + repo.rev("main")), seen.dir);
    assert.equal(seen.args, "0 12");
    assert.equal(spawnSync("bash", ["-c", 'test -f "$1/.complete"', "_", seen.dir]).status, 0, "目录留着，带清单");
    const again = fields(run(repo, ["merge-pr.sh", "0"]).out);
    assert.equal(again.dir, seen.dir, "同一个提交复用同一个目录");
    // 引导用的临时目录用后都删了
    assert.deepEqual(readdirSync(join(repo.dir, ".git")).filter((name) => name.startsWith("trusted-")), []);
  });

  test("导出范围是 .ai/bin 与 .github/scripts（含 merge-gate.mjs、trusted-export.mjs），不含 test/ 与业务代码", () => {
    const repo = world("tr-2");
    // 在 origin/main 的 merge-pr.sh 位置换成列目录的探针，再提交到 main
    repo.commit({ ".ai/bin/merge-pr.sh": '#!/usr/bin/env bash\n(cd "$TRUSTED_DIR" && find . -type f | sort)\n' }, "list", "main");
    const got = run(repo, ["merge-pr.sh"]);
    assert.equal(got.code, 0, got.err);
    assert.deepEqual(got.out.trim().split("\n").filter((line) => line !== "./.complete").sort(), ["./.ai/bin/merge-pr.sh", "./.ai/bin/trusted-export.mjs", "./.github/scripts/merge-gate.mjs"]);
  });

  test("退出码原样透传（5、6）；只认 merge-pr.sh（别的名字退出 2，不导出任何东西）；origin/main 取不到退出 1；origin/main 上没有 trusted-export.mjs 退出 1，脚本没有运行", () => {
    const repo = world("tr-3");
    assert.equal(run(repo, ["merge-pr.sh", "5"]).code, 5);
    assert.equal(run(repo, ["merge-pr.sh", "6"]).code, 6);
    const other = run(repo, ["automerge.sh"]);
    assert.equal(other.code, 2);
    assert.match(other.err, /Only merge-pr.sh runs through trusted-run.sh/);
    assert.equal(run(repo, []).code, 2);
    const noExporter = world("tr-3b", { exporter: false });
    const missing = run(noExporter, ["merge-pr.sh", "0"]);
    assert.equal(missing.code, 1);
    assert.match(missing.err, /no \.ai\/bin\/trusted-export\.mjs/);
    assert.equal(missing.out, "", "探针没有运行");
    repo.git("remote", "set-url", "origin", join(repo.dir, "gone"));
    const gone = run(repo, ["merge-pr.sh", "0"]);
    assert.equal(gone.code, 1);
    assert.match(gone.err, /Could not fetch origin\/main/);
  });

  test("同一提交的导出目录被改过（文件内容、多出的文件）：下一次运行核对不过，换回与 git 一致的内容再运行；固定提交不随 origin/main 前进（导出的就是 fetch 时那一个）", () => {
    const repo = world("tr-4");
    const first = fields(run(repo, ["merge-pr.sh", "0"]).out);
    const gate = join(first.dir, ".github", "scripts", "merge-gate.mjs");
    writeFileSync(gate, "// tampered\n");
    writeFileSync(join(first.dir, ".ai", "bin", "extra.sh"), "echo extra\n");
    const second = fields(run(repo, ["merge-pr.sh", "0"]).out);
    assert.equal(second.dir, first.dir);
    assert.equal(readFileSync(gate, "utf8"), "// gate\n");
    assert.equal(spawnSync("bash", ["-c", 'test -e "$1"', "_", join(first.dir, ".ai", "bin", "extra.sh")]).status, 1);
    // main 前进一格：新提交新目录，旧目录不动
    repo.commit({ "src/app.ts": "y\n" }, "advance", "main");
    const third = fields(run(repo, ["merge-pr.sh", "0"]).out);
    assert.equal(third.sha, repo.rev("main"));
    assert.notEqual(third.dir, first.dir);
    assert.equal(spawnSync("bash", ["-c", 'test -f "$1/.complete"', "_", first.dir]).status, 0);
  });
});

describe("trusted-run.sh：同名的标签、本地分支顶替不了刚抓取的 main", { skip: bashSkipReason() }, () => {
  // 简写 origin/main 先匹配 refs/tags/origin/main、refs/heads/origin/main，再匹配 refs/remotes/origin/main。decoy 提交在 main 之上改了 merge-pr.sh（会打印 DECOY）：
  // 若固定的是 decoy，导出并运行的就是它（TRUSTED_MAIN_SHA 也会是 decoy 的提交号）。
  const PROBE = '#!/usr/bin/env bash\nprintf "dir=%s\\nsha=%s\\nargs=%s\\n" "$TRUSTED_DIR" "$TRUSTED_MAIN_SHA" "$*"\nexit "${1:-0}"\n';
  const EXPORTER = readFileSync(join(templateRoot, ".ai", "bin", "trusted-export.mjs"), "utf8");
  const run = (repo, args) => {
    const result = spawnSync("bash", [posix(binPath("trusted-run.sh")), ...args], { cwd: repo.dir, encoding: "utf8", timeout: 120000 });
    return { code: result.status, out: result.stdout, err: result.stderr };
  };
  for (const kind of ["tag", "branch"]) {
    test("同名" + (kind === "tag" ? "标签" : "本地分支") + " origin/main 指向 decoy：运行的是 main 导出的探针，TRUSTED_MAIN_SHA 是 main 的提交号，decoy 的脚本没有运行，目录名里也没有 decoy 的提交号", () => {
      const repo = createRepo("tr-decoy-" + kind);
      dirs.push(repo.dir);
      const main = repo.commit({ ".ai/bin/merge-pr.sh": PROBE, ".ai/bin/trusted-export.mjs": EXPORTER, ".github/scripts/merge-gate.mjs": "// gate\n" }, "main", "main");
      repo.git("remote", "add", "origin", repo.dir);
      repo.branch("decoy", main);
      const decoy = repo.commit({ ".ai/bin/merge-pr.sh": '#!/usr/bin/env bash\necho DECOY\nexit 0\n' }, "decoy", "decoy");
      repo.git("symbolic-ref", "HEAD", "refs/heads/decoy");
      if (kind === "tag") repo.git("tag", "origin/main", decoy);
      else repo.branch("origin/main", decoy);
      assert.equal(repo.rev("origin/main"), decoy, "前提：简写确实被顶替了，否则本例什么也没证明");
      const got = run(repo, ["merge-pr.sh", "0", "12"]);
      assert.equal(got.code, 0, got.err);
      assert.doesNotMatch(got.out, /DECOY/);
      const lines = Object.fromEntries(got.out.trim().split("\n").map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]));
      assert.equal(lines.sha, main);
      assert.ok(posix(lines.dir).endsWith("/review-trusted/" + main), lines.dir);
      assert.equal(readdirSync(join(repo.dir, ".git", "review-trusted")).includes(decoy), false, "没有导出 decoy");
    });
  }
});

describe("静态检查", () => {
  const text = readFileSync(script, "utf8");
  test("没有回落到 integration；读档位只经 tier.mjs（allowsDirectMain、readTier）", () => {
    assert.equal(/return\s+["']integration["']/.test(text), false);
    assert.match(text, /allowsDirectMain/);
    assert.match(text, /readTier/);
    assert.match(text, /return requiredChecksFromRules\(base, rules\)/);
  });
  test("共用脚本不再写死 integration 作基线判断（只有 delivery-base.mjs 决定）", () => {
    for (const name of ["integration-pr.sh", "wait-checks.sh", "delivery.sh"]) {
      const body = readFileSync(join(templateRoot, ".ai", "bin", name), "utf8");
      assert.equal(/baseRefName\s*==\s*"integration"/.test(body), false, name);
      assert.equal(/\bbase=integration\b/.test(body), false, name);
    }
  });
});
