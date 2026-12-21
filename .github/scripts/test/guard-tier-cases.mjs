// 守卫按档位选交付分支（M2 11.1 第 7 步，M2-RD-5、M2-RD-10）：极简档一层结构，板块直接向 main 交付；其余档位与一切读不出的情况向 integration 交付。
// 档位只从可信 main（refs/remotes/origin/main）上的 docs/tier.md 读；PR 目标分支（base）上的那份不作数，所以入口用例以子进程运行真实的 guard.mjs
// （cwd 是夹具仓库，受保护清单读夹具工作区里的 .github/protected-paths.txt），才测得到远端跟踪引用的读取。夹具全在 local/test-fixtures/ 下，结束删除。
// 绿灯只说明"路径没越界、目标分支对"，不是合并许可：合并由 merge-gate.mjs 按档位判定。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { deliveryBranchFor, trustedMainSha } from "../guard.mjs";
import { createRepo } from "./helpers/fake-repo.mjs";

const scriptsDir = fileURLToPath(new URL("..", import.meta.url));
const guardPath = join(scriptsDir, "guard.mjs");
const PROTECTED_TEXT = readFileSync(join(scriptsDir, "..", "protected-paths.txt"), "utf8");
const TIER_SKELETON = readFileSync(join(scriptsDir, "..", "..", "docs", "tier.md"), "utf8");

const SHARED = "共有变更由维护者审查并放行；业务分支只向 integration 交付。";
const SHA_A = "a".repeat(40);

// 子进程里不带 GIT_* 变量（例如从钩子里跑测试时的 GIT_DIR），免得夹具仓库被外层仓库顶替。
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));

// ───────── 夹具 ─────────

const repos = [];
after(() => repos.forEach((repo) => repo.dispose()));
let counter = 0;
const nextName = (label) => "gtier-" + process.pid + "-" + label + "-" + (counter += 1);

const MODULES = JSON.stringify({
  modules: [
    { id: "foundation", dependsOn: [], writablePaths: ["src/**"] },
    { id: "shop", dependsOn: ["foundation"], writablePaths: ["src/shop/**"] },
  ],
}, null, 2) + "\n";
// 板块 shop 的可写范围里同时列了三个受保护路径（GT-6 用）：这些路径既在板块可写范围内、又在受保护清单里，只有受保护清单那道判断能拦住它们。
const PROTECTED_SAMPLES = ["docs/tier.md", "docs/ops/authorizations.md", ".github/scripts/guard.mjs"];
const MODULES_WIDE = JSON.stringify({
  modules: [
    { id: "foundation", dependsOn: [], writablePaths: ["src/**"] },
    { id: "shop", dependsOn: ["foundation"], writablePaths: ["src/shop/**", ...PROTECTED_SAMPLES] },
  ],
}, null, 2) + "\n";
const flag = (value) => '{"delivered": ' + value + "}\n";

// C0：受保护清单（真实的）、板块表、交付开关。delivered 为 true 时 foundation 已交付；false 时是"地基交接前"。
// 工作区里另写一份 .github/protected-paths.txt（守卫从当前目录读它，真实运行时当前目录就是目标提交的检出）。
const seeds = new Map();
function seed(delivered, wide = false) {
  const key = delivered + (wide ? "-wide" : "");
  if (seeds.has(key)) return seeds.get(key);
  const repo = createRepo(nextName("seed-" + key));
  repos.push(repo);
  repo.commit({
    ".github/protected-paths.txt": PROTECTED_TEXT,
    "docs/modules.json": wide ? MODULES_WIDE : MODULES,
    "e2e/acceptance/delivered/foundation.json": flag(String(delivered)),
    "e2e/acceptance/delivered/shop.json": flag("false"),
  }, "C0", "main");
  mkdirSync(join(repo.dir, ".github"), { recursive: true });
  writeFileSync(join(repo.dir, ".github", "protected-paths.txt"), PROTECTED_TEXT);
  seeds.set(key, repo);
  return repo;
}

const SHOP = { "src/shop/a.ts": "export const a = 1;\n" };
const tierFile = (text) => (text === null ? { "docs/notes.md": "# notes\n" } : { "docs/tier.md": text });

// 一个世界：main 在 C0 之上多一个提交 M（带 main 的档位记录；null 表示没有 docs/tier.md），integration 同样多一个提交 I（默认不放 docs/tier.md），
// 头分支 headBranch 在 C0 之上改 headFiles。remote 为 false 时不登记 refs/remotes/origin/main（守卫读不到可信 main）。
function world({ main = null, integration = null, remote = true, delivered = true, headBranch = "module/shop", headFiles = SHOP, wide = false } = {}) {
  const repo = seed(delivered, wide).clone(nextName("case"));
  repos.push(repo);
  const c0 = repo.rev("main");
  repo.branch("integration", c0);
  repo.branch(headBranch, c0);
  const M = repo.commit(tierFile(main), "M", "main");
  const I = repo.commit(tierFile(integration), "I", "integration");
  const H = repo.commit(headFiles, "H", headBranch);
  if (remote) repo.setRemote("main", M);
  repo.setRemote("integration", I);
  return { repo, M, I, H, headBranch };
}

// 子进程运行真实入口：node guard.mjs <base> <head> <目标分支> <头分支>。目标为 main 时 base 取 M，目标为 integration 时取 I。
function guard(w, target) {
  const base = target === "main" ? w.M : w.I;
  const result = spawnSync(process.execPath, [guardPath, base, w.H, target, w.headBranch], { cwd: w.repo.dir, encoding: "utf8", env, timeout: 60000 });
  if (result.error) throw result.error;
  return { code: result.status, stderr: result.stderr.trim() };
}

const accepted = (got) => {
  assert.equal(got.code, 0, got.stderr);
  assert.equal(got.stderr, "");
};
const refused = (got, ...parts) => {
  assert.equal(got.code, 1, "应拒绝，实际退出码 " + got.code + "，标准错误：" + got.stderr);
  for (const part of parts) assert.ok(got.stderr.includes(part), "标准错误应含「" + part + "」，实际：" + got.stderr);
};

// 目标为 main 通过、目标为 integration 被拒（原句）：一层结构。
function oneLayer(w) {
  accepted(guard(w, "main"));
  refused(guard(w, "integration"), SHARED);
}
// 目标为 main 被拒（原句）、目标为 integration 通过：两层结构。
function twoLayers(w) {
  refused(guard(w, "main"), SHARED);
  accepted(guard(w, "integration"));
}

// ───────── 入口用例（子进程、真实 Git） ─────────

describe("GT-1 到 GT-3：三档", () => {
  test("GT-1 极简：module/shop → main 通过；→ integration 被拒（「业务分支只向 integration 交付。」原句）", () => {
    oneLayer(world({ main: "tier: minimal\n" }));
  });
  test("GT-2 标准：module/shop → main 被拒；→ integration 通过", () => {
    twoLayers(world({ main: "tier: standard\n" }));
  });
  test("GT-3 高保障：module/shop → main 被拒；→ integration 通过", () => {
    twoLayers(world({ main: "tier: high\n" }));
  });
});

describe("GT-4 档位读不出一律按两层（→ main 被拒，→ integration 通过）", () => {
  const unreadable = [
    ["docs/tier.md 缺失", null],
    ["没有 tier: 行（真实的骨架文件）", TIER_SKELETON],
    ["有两行 tier:（都是 minimal）", "tier: minimal\ntier: minimal\n"],
    ["有两行 tier:（minimal 与 standard）", "tier: minimal\ntier: standard\n"],
    ["值不认识", "tier: ultra\n"],
    ["值大小写不对", "tier: Minimal\n"],
    ["冒号后没有空格", "tier:minimal\n"],
    ["值后面带空格", "tier: minimal \n"],
    ["行首带空格（不算 tier: 行）", " tier: minimal\n"],
    ["tier: 行只出现在说明文字里", "当前档位：`tier: minimal`\n"],
    ["空文件", ""],
  ];
  for (const [name, text] of unreadable) {
    test("GT-4 " + name, () => {
      twoLayers(world({ main: text }));
    });
  }
  test("GT-4 读不到可信 main（没有 refs/remotes/origin/main，即便本地 main 上是极简）", () => {
    twoLayers(world({ main: "tier: minimal\n", remote: false }));
  });
});

describe("GT-5 到 GT-7：不受档位影响与不放宽", () => {
  const stage0 = { "e2e/acceptance/delivered/foundation.json": flag("true"), "src/a.ts": "export const a = 1;\n" };
  test("GT-5 地基交接前：stage-0 → main 在极简、标准和读不出档位时都通过（不受影响）", () => {
    for (const main of ["tier: minimal\n", "tier: standard\n", null]) {
      accepted(guard(world({ main, delivered: false, headBranch: "stage-0", headFiles: stage0 }), "main"));
    }
  });
  test("GT-5 地基交接前：极简档的 module/shop 仍被拒，说「地基交接前只接收 stage-0。」", () => {
    refused(guard(world({ main: "tier: minimal\n", delivered: false }), "main"), "地基交接前只接收 stage-0。");
  });
  test("GT-6 极简档：板块改受保护路径（docs/tier.md、docs/ops/authorizations.md、.github/ 下的文件）被拒，点名越界文件；这三个路径同时在板块自己的可写范围内，所以拦住它们的只有受保护清单", () => {
    for (const path of PROTECTED_SAMPLES) {
      const w = world({ main: "tier: minimal\n", wide: true, headFiles: { ...SHOP, [path]: "x\n" } });
      refused(guard(w, "main"), "撤回越界文件", path);
    }
  });
  test("GT-6 对照：同一个夹具里，板块可写范围内、不在受保护清单里的文件通过（上一条被拒是清单的作用，不是夹具坏了）", () => {
    accepted(guard(world({ main: "tier: minimal\n", wide: true, headFiles: { ...SHOP, "src/shop/b.ts": "export const b = 2;\n" } }), "main"));
  });
  test("GT-6 极简档：板块改板块自己可写路径之外的文件被拒", () => {
    refused(guard(world({ main: "tier: minimal\n", headFiles: { ...SHOP, "docs/plan.md": "# plan\n" } }), "main"), "撤回越界文件", "docs/plan.md");
  });
  test("GT-7 极简档：报告分支 report/<日期> 改 docs/run-report.md → main 通过；→ integration 被拒", () => {
    oneLayer(world({ main: "tier: minimal\n", headBranch: "report/2026-01-02", headFiles: { "docs/run-report.md": "# 报告\n" } }));
  });
  test("GT-7 标准档：同一个报告分支 → main 被拒；→ integration 通过", () => {
    twoLayers(world({ main: "tier: standard\n", headBranch: "report/2026-01-02", headFiles: { "docs/run-report.md": "# 报告\n" } }));
  });
});

describe("GT-8 两条分支的档位记录不一致：以 main 为准，不读 base（目标分支提交）上的那份", () => {
  // 读 base 的写法会让 a、b、c、d 四例都失败，读 refs/remotes/origin/main 的写法四例全过。
  test("GT-8a main 是 standard、integration 是 minimal：→ main 被拒；→ integration 通过", () => {
    twoLayers(world({ main: "tier: standard\n", integration: "tier: minimal\n" }));
  });
  test("GT-8b main 是 minimal、integration 是 standard：→ main 通过；→ integration 被拒", () => {
    oneLayer(world({ main: "tier: minimal\n", integration: "tier: standard\n" }));
  });
  test("GT-8c main 上有两行 tier:、integration 是 minimal：→ main 被拒；→ integration 通过", () => {
    twoLayers(world({ main: "tier: minimal\ntier: minimal\n", integration: "tier: minimal\n" }));
  });
  test("GT-8d 读不到可信 main、两条分支都写 minimal：→ main 被拒；→ integration 通过", () => {
    twoLayers(world({ main: "tier: minimal\n", integration: "tier: minimal\n", remote: false }));
  });
});

describe("GT-9 同名的标签、本地分支顶替不了可信 main", () => {
  // 简写 origin/main 先匹配 refs/tags/origin/main、refs/heads/origin/main，再匹配 refs/remotes/origin/main。
  for (const kind of ["tag", "branch"]) {
    for (const [real, fake, shape] of [["tier: standard\n", "tier: minimal\n", twoLayers], ["tier: minimal\n", "tier: standard\n", oneLayer]]) {
      test("GT-9 " + kind + " origin/main 写 " + fake.trim() + "，远端跟踪引用写 " + real.trim() + "：仍按远端跟踪引用", () => {
        const w = world({ main: real });
        const decoy = w.repo.commit(tierFile(fake), "decoy", "decoy");
        if (kind === "tag") w.repo.git("tag", "origin/main", decoy);
        else w.repo.branch("origin/main", decoy);
        // 前提：简写确实被顶替了，否则本例什么也没证明。
        assert.equal(w.repo.rev("origin/main"), decoy);
        shape(w);
      });
    }
  }
});

describe("GT-9b 精确的远端跟踪引用缺失、但别的命名空间里有匹配项：仍回落到 integration", () => {
  // rev-parse refs/remotes/origin/main 在真实引用缺失时还会依次试 refs/<名>、refs/tags/<名>、refs/heads/<名>、refs/remotes/<名>；
  // show-ref --verify 只认这一个引用。decoy 上写着极简档，若被读到，→ main 会通过。
  const shadows = [
    ["标签 refs/tags/refs/remotes/origin/main", (repo, decoy) => repo.git("update-ref", "refs/tags/refs/remotes/origin/main", decoy)],
    ["本地分支 refs/heads/refs/remotes/origin/main", (repo, decoy) => repo.git("update-ref", "refs/heads/refs/remotes/origin/main", decoy)],
    ["命名空间 refs/refs/remotes/origin/main", (repo, decoy) => repo.git("update-ref", "refs/refs/remotes/origin/main", decoy)],
    ["命名空间 refs/remotes/refs/remotes/origin/main", (repo, decoy) => repo.git("update-ref", "refs/remotes/refs/remotes/origin/main", decoy)],
  ];
  for (const [name, plant] of shadows) {
    test("GT-9b " + name + " 指向极简档提交，真实的 refs/remotes/origin/main 缺失：按两层（→ main 被拒，→ integration 通过）", () => {
      const w = world({ main: "tier: standard\n", remote: false });
      const decoy = w.repo.commit(tierFile("tier: minimal\n"), "decoy", "decoy");
      plant(w.repo, decoy);
      // 前提：真实引用确实缺失，而 rev-parse 全名确实被顶替了（否则本例什么也没证明）
      assert.throws(() => w.repo.git("show-ref", "--verify", "refs/remotes/origin/main"));
      assert.equal(w.repo.git("rev-parse", "--verify", "refs/remotes/origin/main^{commit}").trim(), decoy);
      twoLayers(w);
    });
  }
  test("GT-9b 真实的 refs/remotes/origin/main 指向的是带注释的标签对象（不是提交；rev-parse ^{commit} 会替它剥到极简档的提交）：按两层", () => {
    const w = world({ main: "tier: standard\n", remote: false });
    const decoy = w.repo.commit(tierFile("tier: minimal\n"), "decoy", "decoy");
    w.repo.git("tag", "-a", "-m", "annotated", "annotated-main", decoy);
    const tagObject = w.repo.git("rev-parse", "--verify", "refs/tags/annotated-main").trim();
    assert.notEqual(tagObject, decoy, "前提：标签对象与它指向的提交不是同一个对象");
    w.repo.git("update-ref", "refs/remotes/origin/main", tagObject);
    assert.equal(w.repo.git("show-ref", "--verify", "refs/remotes/origin/main").trim().split(" ")[0], tagObject);
    assert.equal(w.repo.git("rev-parse", "--verify", "refs/remotes/origin/main^{commit}").trim(), decoy, "前提：旧写法会把它剥成极简档的提交");
    twoLayers(w);
  });
  test("GT-9b 对照：真实引用在、标签同名全名也在：按真实引用（show-ref 只认它）", () => {
    const w = world({ main: "tier: minimal\n" });
    const decoy = w.repo.commit(tierFile("tier: standard\n"), "decoy", "decoy");
    w.repo.git("update-ref", "refs/tags/refs/remotes/origin/main", decoy);
    oneLayer(w);
  });
});

// ───────── 纯函数（注入 git，不碰仓库） ─────────

const recorder = (answer) => {
  const calls = [];
  return { calls, io: { git: (...args) => { calls.push(args); if (answer instanceof Error) throw answer; return typeof answer === "function" ? answer(...args) : answer; } } };
};

describe("GT-10 trustedMainSha", () => {
  // 注入的 git：show-ref 与 cat-file 各有各的应答（answers 里取，缺的按报错处理）
  const MAIN = "refs/remotes/origin/main";
  const by = (answers) => recorder((verb, ...rest) => {
    const answer = answers[verb];
    if (answer === undefined || answer instanceof Error) throw answer ?? new Error("no answer for " + verb);
    return typeof answer === "function" ? answer(...rest) : answer;
  });
  test("用 show-ref --verify 精确读 refs/remotes/origin/main，再核对对象是提交：一行 <40 位小写十六进制> refs/remotes/origin/main（可带换行）就返回那个提交号", () => {
    const { calls, io } = by({ "show-ref": SHA_A + " " + MAIN + "\n", "cat-file": "commit\n" });
    assert.equal(trustedMainSha(io), SHA_A);
    assert.deepEqual(calls, [["show-ref", "--verify", MAIN], ["cat-file", "-t", SHA_A]]);
  });
  test("命令报错（没有这个引用）→ null，不再往下问", () => {
    const { calls, io } = by({ "show-ref": new Error("exit 128"), "cat-file": "commit\n" });
    assert.equal(trustedMainSha(io), null);
    assert.deepEqual(calls, [["show-ref", "--verify", MAIN]]);
    assert.equal(trustedMainSha(recorder(new Error("exit 1")).io), null);
  });
  test("show-ref 的输出不是恰好一行 <40 位小写十六进制> refs/remotes/origin/main → null（不问对象类型）", () => {
    for (const out of ["", "\n", "abc", SHA_A, SHA_A + "\n", SHA_A + " ", SHA_A.slice(1) + " " + MAIN, SHA_A + "a " + MAIN, "A".repeat(40) + " " + MAIN, "g".repeat(40) + " " + MAIN,
      SHA_A + " refs/tags/origin/main", SHA_A + " refs/tags/refs/remotes/origin/main", SHA_A + " refs/heads/main", SHA_A + " refs/remotes/origin/main2", SHA_A + " origin/main",
      SHA_A + " " + MAIN + "\n" + SHA_A + " " + MAIN, SHA_A + " " + MAIN + " extra", SHA_A + "  " + MAIN, "origin/main", "HEAD", undefined, null, 42]) {
      const { calls, io } = by({ "show-ref": out, "cat-file": "commit\n" });
      assert.equal(trustedMainSha(io), null, JSON.stringify(out));
      assert.ok(calls.every((call) => call[0] === "show-ref"), "不合格的输出不往下问：" + JSON.stringify(out));
    }
  });
  test("对象不是提交（标签对象、树、blob、读不出、输出带多余内容）→ null", () => {
    for (const type of ["tag\n", "tree\n", "blob\n", "", "\n", "commit extra", "Commit", "commits", undefined, null, new Error("missing")]) {
      assert.equal(trustedMainSha(by({ "show-ref": SHA_A + " " + MAIN + "\n", "cat-file": type }).io), null, String(type));
    }
  });
});

describe("GT-11 deliveryBranchFor", () => {
  const withTier = (text) => recorder((verb, spec) => {
    assert.equal(verb, "show");
    assert.equal(spec, SHA_A + ":docs/tier.md");
    if (text === null) throw new Error("path does not exist");
    return text;
  });
  test("按传入的提交号读 docs/tier.md：极简 → main；标准、高保障 → integration", () => {
    for (const [text, expected] of [["tier: minimal\n", "main"], ["tier: standard\n", "integration"], ["tier: high\n", "integration"]]) {
      const { calls, io } = withTier(text);
      assert.equal(deliveryBranchFor(SHA_A, io), expected, text);
      assert.deepEqual(calls, [["show", SHA_A + ":docs/tier.md"]]);
    }
  });
  test("读不出（文件缺失、没有或多于一行 tier:、值不认识、带空白）→ integration", () => {
    for (const text of [null, "", "no tier\n", "tier: minimal\ntier: minimal\n", "tier: ultra\n", " tier: minimal\n", "tier: minimal \n"]) {
      assert.equal(deliveryBranchFor(SHA_A, withTier(text).io), "integration", JSON.stringify(text));
    }
  });
  test("null 或不是提交号 → integration，而且根本不起 git（分支名、简写引用传不进去）", () => {
    for (const value of [null, undefined, "", "main", "origin/main", "refs/remotes/origin/main", "HEAD", SHA_A.slice(1), SHA_A + "a", "A".repeat(40), 7, {}]) {
      const { calls, io } = recorder("tier: minimal\n");
      assert.equal(deliveryBranchFor(value, io), "integration", JSON.stringify(value));
      assert.deepEqual(calls, []);
    }
  });
});
