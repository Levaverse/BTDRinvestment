// batch-io.mjs 的交付分支判断（2.5，M6A-RD-21）：真实的临时 Git 仓库，origin 是只有 main、没有 integration 的裸仓库。BI-1 到 BI-4。
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import http from "node:http";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { GITHUB_LOGIN_PROBLEM, checkGithubLogin, loginProblems, openCezar, openForge, refusalDetail, refusedForLogin } from "../../../.ai/bin/batch-io.mjs";
import { makeFixtureDir, removeFixtureDir } from "./helpers/fixture-root.mjs";

const flags = ["-c", "user.name=test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false"];
const git = (cwd, ...args) => execFileSync("git", [...flags, ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

let dir;
let work;
let mainSha;
let sideSha;
before(() => {
  dir = makeFixtureDir("m6a-batch-io");
  const origin = join(dir, "origin.git");
  work = join(dir, "work");
  git(dir, "init", "--bare", "-b", "main", origin);
  git(dir, "clone", origin, work);
  git(work, "checkout", "-b", "main");
  writeFileSync(join(work, "a.txt"), "a\n");
  git(work, "add", "a.txt");
  git(work, "commit", "-m", "main commit");
  git(work, "push", "origin", "main");
  mainSha = git(work, "rev-parse", "HEAD");
  git(work, "checkout", "-b", "module/side");
  writeFileSync(join(work, "b.txt"), "b\n");
  git(work, "add", "b.txt");
  git(work, "commit", "-m", "side commit");
  git(work, "push", "origin", "module/side");
  sideSha = git(work, "rev-parse", "HEAD");
  git(work, "checkout", "main");
});
after(() => removeFixtureDir(dir));

describe("isOnDelivery：只有 main 的 origin", () => {
  test("BI-1 main 上的提交为真，没合进 main 的分支提交为假", () => {
    const forge = openForge(work);
    assert.equal(forge.isOnDelivery(mainSha, "main"), true);
    assert.equal(forge.isOnDelivery(sideSha, "main"), false);
  });

  test("BI-2 不给第二个参数（或给了别的名字）→ 抛 isOnDelivery needs the delivery branch", () => {
    const forge = openForge(work);
    assert.throws(() => forge.isOnDelivery(mainSha), /isOnDelivery needs the delivery branch/);
    assert.throws(() => forge.isOnDelivery(mainSha, "dev"), /isOnDelivery needs the delivery branch/);
  });

  test("BI-3 integration 不在这个 origin 上 → 抛 The delivery branch integration is not on origin（不回 false）", () => {
    const forge = openForge(work);
    assert.throws(() => forge.isOnDelivery(mainSha, "integration"), /The delivery branch integration is not on origin/);
  });

  test("BI-4 补建 integration 之后 isOnDelivery(sha, 'integration') 正常（回归）", () => {
    git(work, "push", "origin", "main:refs/heads/integration");
    const forge = openForge(work);
    assert.equal(forge.isOnDelivery(mainSha, "integration"), true);
    assert.equal(forge.isOnDelivery(sideSha, "integration"), false);
  });
});

describe("远端与本地分支读取、带旧值的删除", () => {
  test("remoteBranchHead、localBranchHead、worktreeHolding", () => {
    const forge = openForge(work);
    assert.equal(forge.remoteBranchHead("module/side"), sideSha);
    assert.equal(forge.remoteBranchHead("module/none"), null);
    assert.equal(forge.localBranchHead("module/side"), sideSha);
    assert.equal(forge.localBranchHead("module/none"), null);
    assert.equal(forge.worktreeHolding("module/side"), null);
    const wt = join(dir, "wt");
    git(work, "worktree", "add", wt, "module/side");
    assert.ok(forge.worktreeHolding("module/side")?.replaceAll("\\", "/").endsWith("/wt"), "分支被另一个工作树检出");
    git(work, "worktree", "remove", "--force", wt);
    assert.equal(forge.worktreeHolding("module/side"), null);
  });

  test("deleteRemoteBranchAt：旧值对得上才删；对不上不删。deleteLocalBranchAt 同理", () => {
    const forge = openForge(work);
    assert.throws(() => forge.deleteRemoteBranchAt("module/side", mainSha));
    assert.equal(forge.remoteBranchHead("module/side"), sideSha);
    forge.deleteRemoteBranchAt("module/side", sideSha);
    assert.equal(forge.remoteBranchHead("module/side"), null);
    assert.throws(() => forge.deleteLocalBranchAt("module/side", mainSha));
    forge.deleteLocalBranchAt("module/side", sideSha);
    assert.equal(forge.localBranchHead("module/side"), null);
  });

  test("dropTrackingRef：只删本地的跟踪引用，远端分支不动；没有这个引用也不报错", () => {
    const forge = openForge(work);
    git(work, "push", "origin", "main:module/track");
    git(work, "fetch", "origin");
    forge.dropTrackingRef("module/track");
    assert.throws(() => git(work, "show-ref", "--verify", "--quiet", "refs/remotes/origin/module/track"));
    assert.match(git(work, "ls-remote", "origin", "refs/heads/module/track"), new RegExp(mainSha));
    forge.dropTrackingRef("module/track");
  });

  test("参数不合法时直接抛错", () => {
    const forge = openForge(work);
    assert.throws(() => forge.remoteBranchHead("main"), /Invalid task branch/);
    assert.throws(() => forge.createTag("archive/x", mainSha), /Invalid archive tag name/);
    assert.throws(() => forge.pushTag("archive/b/shop/attempt-1", "abc"), /Invalid commit SHA/);
    forge.pushTag("archive/b/shop/attempt-1", mainSha);
    assert.equal(forge.remoteTag("archive/b/shop/attempt-1"), mainSha);
  });
});

// ───────── 阶段 4（M6A 2.6）：交付分支的规则集与返修序号 ─────────

describe("verifyDeliveryRules", () => {
  const rule = (...checks) => ({ type: "required_status_checks", parameters: { required_status_checks: checks.map(([context, integration_id]) => ({ context, integration_id })) } });
  const kinds = ["pull_request", "non_fast_forward", "deletion"].map((type) => ({ type }));
  const four = [["verify", 1], ["guard", 1], ["e2e", 1], ["Vercel", 1]];
  // 假的 gh 与 git：rules 是 gh api .../rules/branches/<分支> 的返回，tier 是 origin/main 上 docs/tier.md 的内容（null 表示读不出）
  const forgeWith = ({ rules, tier = "tier: standard\n" }) => {
    const calls = [];
    const invoke = (file, args) => {
      calls.push([file, ...args]);
      if (file === "gh") return JSON.stringify(rules);
      if (args[0] === "show" && args[1] === "origin/main:docs/tier.md") {
        if (tier === null) throw new Error("no such path");
        return tier;
      }
      throw new Error("unexpected " + file + " " + args.join(" "));
    };
    return { forge: openForge(work, invoke), calls };
  };

  test("BI-5 integration：三类规则加 verify、guard、e2e、Vercel 在，通过；缺任何一项、检查没有集成号都抛 Required integration rules are missing", () => {
    assert.doesNotThrow(() => forgeWith({ rules: [...kinds, rule(...four)] }).forge.verifyDeliveryRules("integration"));
    for (const missing of ["verify", "guard", "e2e", "Vercel"]) {
      const { forge } = forgeWith({ rules: [...kinds, rule(...four.filter(([name]) => name !== missing))] });
      assert.throws(() => forge.verifyDeliveryRules("integration"), new RegExp("^Error: Required integration rules are missing: " + missing + " is not required$"), missing);
    }
    assert.throws(() => forgeWith({ rules: [...kinds, rule(...four.map(([name]) => [name, name === "Vercel" ? null : 1]))] }).forge.verifyDeliveryRules("integration"),
      /^Error: Required integration rules are missing: Vercel has no source \(integration_id\)$/, "只填了名字、没选来源的那一项要点名");
    assert.throws(() => forgeWith({ rules: [...kinds.slice(0, 2), rule(...four)] }).forge.verifyDeliveryRules("integration"), /Required integration rules are missing/);
  });

  test("BI-6 高保障档的 integration 规则集还要登记 independent-review；标准档不要求；读不出档位（缺文件、多行、值不认识）抛 Cannot read docs/tier.md from origin/main", () => {
    const withReview = [...kinds, rule(...four, ["independent-review", 1])];
    assert.doesNotThrow(() => forgeWith({ rules: withReview, tier: "tier: high\n" }).forge.verifyDeliveryRules("integration"));
    assert.throws(() => forgeWith({ rules: [...kinds, rule(...four)], tier: "tier: high\n" }).forge.verifyDeliveryRules("integration"), /Required integration rules are missing/);
    assert.doesNotThrow(() => forgeWith({ rules: [...kinds, rule(...four)], tier: "tier: standard\n" }).forge.verifyDeliveryRules("integration"));
    for (const tier of [null, "tier: standard\ntier: high\n", "tier: custom\n", "当前档位：未选定\n"]) {
      assert.throws(() => forgeWith({ rules: withReview, tier }).forge.verifyDeliveryRules("integration"), /^Error: Cannot read docs\/tier\.md from origin\/main$/, String(tier));
    }
  });

  test("BI-7 main（极简档）：三类规则加 requiredChecks('main') 不抛错，通过，且不读档位；缺 deletion 抛 Required main rules are missing；没有 verify 与 guard 抛 The main rules do not require verify and guard", () => {
    const ok = forgeWith({ rules: [...kinds, rule(["verify", 1], ["guard", 1])], tier: null });
    assert.doesNotThrow(() => ok.forge.verifyDeliveryRules("main"));
    assert.equal(ok.calls.some((call) => call[0] === "git"), false, "main 分支不读档位");
    assert.deepEqual(ok.calls[0].slice(0, 3), ["gh", "api", "repos/{owner}/{repo}/rules/branches/main"]);
    assert.throws(() => forgeWith({ rules: [...kinds.slice(0, 2), rule(["verify", 1], ["guard", 1])] }).forge.verifyDeliveryRules("main"), /^Error: Required main rules are missing$/);
    assert.throws(() => forgeWith({ rules: [...kinds, rule(["verify", 1])] }).forge.verifyDeliveryRules("main"), /The main rules do not require verify and guard/);
    assert.throws(() => forgeWith({ rules: [...kinds, rule(["verify", 1], ["guard", null])] }).forge.verifyDeliveryRules("main"), /The main rules do not require verify and guard/);
  });

  test("BI-8 不给分支或给了别的名字：抛 verifyDeliveryRules needs the delivery branch；旧名 verifyIntegrationRules 已经没有", () => {
    const { forge } = forgeWith({ rules: [] });
    assert.throws(() => forge.verifyDeliveryRules(), /verifyDeliveryRules needs the delivery branch/);
    assert.throws(() => forge.verifyDeliveryRules("dev"), /verifyDeliveryRules needs the delivery branch/);
    assert.equal(forge.verifyIntegrationRules, undefined);
  });
});

describe("remoteFixNumbers", () => {
  test("BI-9 读 origin 上 fix/<板块>-<数字> 的数字：别的板块、非数字后缀、更长的名字不算；时间戳序号原样返回（认领看板自己忽略它）", () => {
    for (const name of ["fix/shop-2", "fix/shop-10", "fix/shop-2612131530", "fix/shop-a", "fix/shop-3-extra", "fix/other-3", "fix/shopx-4"]) {
      git(work, "push", "origin", "main:refs/heads/" + name);
    }
    const forge = openForge(work);
    assert.deepEqual(forge.remoteFixNumbers("shop").sort((a, b) => a - b), [2, 10, 2612131530]);
    assert.deepEqual(forge.remoteFixNumbers("other"), [3]);
    assert.deepEqual(forge.remoteFixNumbers("cart"), []);
    assert.throws(() => forge.remoteFixNumbers("Shop"), /Invalid module ID/);
    assert.throws(() => forge.remoteFixNumbers("a b"), /Invalid module ID/);
  });
});

// 驾驶舱拒收时说清楚（Cezar 0.20.0 收运行前核对每款命令行的登录，认不到就回 409 "<命令行> credentials are unavailable"）。BI-L1 到 BI-L4。
describe("驾驶舱拒收时说清楚", () => {
  test("BI-L1 refusalDetail：去掉控制字符，像令牌的、URL 里的口令遮掉，最多 300 字", () => {
    const text = refusalDetail('{"error":"bad\n token sk-abcdefghijklmnop ghp_' + "a".repeat(30) + ' Bearer abc.def http://u:pw@host/x"}' + "x".repeat(400));
    assert.ok(!/sk-abcdefgh|ghp_a|abc\.def|u:pw/.test(text), text);
    assert.ok(!text.includes("\n"));
    assert.equal(text.length, 300);
    assert.equal(refusalDetail(undefined), "");
  });
  test("BI-L2 refusedForLogin：只认 409 且说登录不可用的；别的状态码、别的说法都不算（可能已经收下了）", () => {
    const refusal = (status, detail) => Object.assign(new Error("x"), { cezarStatus: status, cezarDetail: detail });
    assert.equal(refusedForLogin(refusal(409, '{"error":"Claude Code credentials are unavailable"}')), true);
    assert.equal(refusedForLogin(refusal(409, "Codex credentials are unavailable")), true);
    assert.equal(refusedForLogin(refusal(409, "A run with this task already exists")), false);
    assert.equal(refusedForLogin(refusal(500, "credentials are unavailable")), false);
    assert.equal(refusedForLogin(new Error("socket hang up")), false);
    assert.equal(refusedForLogin(undefined), false);
  });
  test("BI-L3 loginProblems：明说没连上的才算问题；有一个连上的、格式不认识、状态词不认识的都不拦", () => {
    assert.deepEqual(loginProblems([{ provider: "claude", status: "connected" }, { provider: "codex", status: "connected" }], ["claude", "codex"]), []);
    assert.deepEqual(loginProblems({ profiles: [{ provider: "codex", status: "disconnected", reason: "Not logged in" }] }, ["claude", "codex"]), ["codex disconnected (Not logged in)"]);
    assert.deepEqual(loginProblems([{ provider: "claude", status: "unavailable" }, { provider: "claude", status: "connected" }], ["claude"]), [], "有一个具名账号连上了就不拦");
    assert.deepEqual(loginProblems([{ provider: "claude", status: "ready" }], ["claude"]), [], "不认识的状态词不拦");
    assert.deepEqual(loginProblems([{ provider: "claude", status: "ready" }, { provider: "claude", status: "disconnected" }], ["claude"]), [], "有一个状态不认识的（可能正在用）就不拦");
    assert.deepEqual(loginProblems({ something: "else" }, ["claude", "codex"]), []);
    assert.deepEqual(loginProblems(null, ["claude"]), []);
    assert.deepEqual(loginProblems([{ provider: "gemini", status: "disconnected" }], ["claude", "codex"]), [], "图里不用的命令行不管");
  });
  test("BI-L4 真的 HTTP：提交被 409 拒时错误里有状态码和驾驶舱的原话；读登录状态只读，接口没有时当作没问题", async () => {
    const repo = join(dir, "cezar-repo");
    mkdirSync(join(repo, ".ai", "cezar"), { recursive: true });
    writeFileSync(join(repo, ".ai", "cezar", "agents.json"), JSON.stringify({ worker: "claude", reviewer: "codex" }));
    let profiles = { status: 200, body: JSON.stringify([{ provider: "claude", status: "connected" }, { provider: "codex", status: "disconnected", reason: "Not logged in" }]) };
    const seen = [];
    const server = http.createServer((request, response) => {
      seen.push(request.method + " " + request.url);
      response.setHeader("content-type", "application/json");
      if (request.url === "/api/v1/projects") response.end(JSON.stringify({ projects: [{ id: "p1", root: realpathSync(repo) }] }));
      else if (request.url === "/api/v1/workspace/agent-profiles") { response.statusCode = profiles.status; response.end(profiles.body); }
      else if (request.url === "/api/v1/p/p1/runs" && request.method === "POST") { response.statusCode = 409; response.end('{"error":"Claude Code credentials are unavailable"}'); }
      else { response.statusCode = 404; response.end("{}"); }
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const cezar = await openCezar("http://127.0.0.1:" + server.address().port, repo);
      assert.deepEqual(await cezar.agentLogins(["claude", "codex"]), ["codex disconnected (Not logged in)"]);
      profiles = { status: 404, body: "{}" };
      assert.deepEqual(await cezar.agentLogins(["claude", "codex"]), [], "接口没有（旧版或没开）时不拦");
      const error = await cezar.submit("module-delivery", "task").then(() => null, (e) => e);
      assert.ok(error, "提交应被拒");
      assert.match(error.message, /^Cezar returned HTTP 409 while submitting: .*Claude Code credentials are unavailable/);
      assert.equal(error.cezarStatus, 409);
      assert.equal(refusedForLogin(error), true);
      assert.ok(seen.every((line) => !line.startsWith("POST") || line === "POST /api/v1/p/p1/runs"), "读登录状态不发 POST");
    } finally {
      server.close();
    }
  });
});

// 提交服务的 GitHub 账号（手册 3.5.3"提交服务的设置"）：设了 CEZAR_GITHUB_LOGIN，gh api user 必须正好是它。BI-G1。
describe("提交服务用的 GitHub 账号", () => {
  const answering = (value) => (file, args) => {
    assert.deepEqual([file, ...args], ["gh", "api", "user", "--jq", ".login"]);
    if (value instanceof Error) throw value;
    return value;
  };
  test("BI-G1 对上不报；账号不对、令牌被拒是设置问题（退出 78 那一类）；连不上 GitHub 是可以重试的；没设就不核对", () => {
    assert.doesNotThrow(() => checkGithubLogin("dev-bot", "/x", answering("dev-bot\n")));
    assert.doesNotThrow(() => checkGithubLogin("Dev-Bot", "/x", answering("dev-bot")), "GitHub 的登录名不分大小写");
    const limited = Object.assign(new Error("Command failed: gh api user"), { stderr: "gh: API rate limit exceeded for user (HTTP 403)" });
    assert.throws(() => checkGithubLogin("dev-bot", "/x", answering(limited)), (e) => !e.message.startsWith(GITHUB_LOGIN_PROBLEM), "限流也回 403：可以重试，不是设置问题");
    assert.throws(() => checkGithubLogin("dev-bot", "/x", answering("someone-else")), (e) => e.message.startsWith(GITHUB_LOGIN_PROBLEM) && /someone-else, expected dev-bot/.test(e.message));
    const rejected = Object.assign(new Error("Command failed: gh api user"), { stderr: "gh: Bad credentials (HTTP 401)" });
    assert.throws(() => checkGithubLogin("dev-bot", "/x", answering(rejected)), (e) => e.message.startsWith(GITHUB_LOGIN_PROBLEM) && /rejected/.test(e.message));
    const offline = Object.assign(new Error("Command failed: gh api user"), { stderr: "dial tcp: lookup api.github.com: no such host" });
    assert.throws(() => checkGithubLogin("dev-bot", "/x", answering(offline)), (e) => !e.message.startsWith(GITHUB_LOGIN_PROBLEM) && /could not be reached/.test(e.message));
    let called = false;
    checkGithubLogin(undefined, "/x", () => { called = true; return ""; });
    assert.equal(called, false);
  });
});
