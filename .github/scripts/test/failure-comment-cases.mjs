// 红灯原因评论（M6B 2.21）：failure-comment.mjs 的 PR 反查、分类、评论正文与读写顺序，以及 failure-comment.yml 的形状。
// 假 gh：按端点回答，记录每次调用；不碰网络。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { CHECK_OF, MARKER, main, nextStep, renderComment, resolvePrs } from "../failure-comment.mjs";

const REPO = "o/r";
const HEAD = "a".repeat(40);
const NEWHEAD = "b".repeat(40);
const sha = (c) => c.repeat(40);

// world: { prs: {n: {state, sha, repo}}, headPrs: {sha: [n]}, statuses: {sha: [...]}, runs: {sha: [run]}, comments: {n: [...]}, logs: {runId: text|null}, fail: {step-name: code} }
function makeWorld(init = {}) {
  const world = { prs: {}, headPrs: {}, statuses: {}, runs: {}, comments: {}, logs: {}, fail: {}, calls: [], nextId: 1000, afterWrite: null, ...init };
  const pr = (n) => {
    const item = world.prs[n];
    return { number: Number(n), state: item.state ?? "open", head: { sha: item.sha, repo: { full_name: item.repo ?? REPO } } };
  };
  world.gh = (args) => {
    world.calls.push(args);
    const respond = (value) => ({ code: 0, stdout: JSON.stringify(value), stderr: "" });
    const failWith = (key) => (world.fail[key] ? { code: 1, stdout: "", stderr: "gh: error (HTTP " + world.fail[key] + ")" } : null);
    if (args[0] === "run" && args[1] === "view") {
      const log = world.logs[args[2]];
      return log === null || log === undefined ? { code: 1, stdout: "", stderr: "no logs" } : { code: 0, stdout: log, stderr: "" };
    }
    assert.equal(args[0], "api");
    const write = args[1] === "-X";
    const endpoint = write ? args[3] : args[1];
    const method = write ? args[2] : "GET";
    let m;
    if (method === "GET") {
      if ((m = /^repos\/o\/r\/commits\/([0-9a-f]{40})\/pulls\?/.exec(endpoint))) {
        const answer = failWith("resolve-pr") ?? respond((world.headPrs[m[1]] ?? []).map(pr));
        if (world.flipAfterResolve) world.prs[world.flipAfterResolve.n].sha = world.flipAfterResolve.to; // 反查之后、重读 PR 之前头变了
        return answer;
      }
      if ((m = /^repos\/o\/r\/pulls\/([0-9]+)$/.exec(endpoint))) return failWith("resolve-pr") ?? (world.prs[m[1]] ? respond(pr(m[1])) : { code: 1, stdout: "", stderr: "HTTP 404" });
      if ((m = /^repos\/o\/r\/commits\/([0-9a-f]{40})\/statuses\?/.exec(endpoint))) return respond(/page=1$/.test(endpoint) ? (world.statuses[m[1]] ?? []) : []);
      if ((m = /^repos\/o\/r\/actions\/runs\?head_sha=([0-9a-f]{40})/.exec(endpoint))) return failWith("list-runs") ?? respond({ workflow_runs: world.runs[m[1]] ?? [] });
      if ((m = /^repos\/o\/r\/issues\/([0-9]+)\/comments\?/.exec(endpoint))) return failWith("list-comments") ?? respond(/page=1$/.test(endpoint) ? [...(world.comments[m[1]] ?? [])] : []);
    }
    const body = (args.find((a) => typeof a === "string" && a.startsWith("body=")) ?? "").slice(5);
    if (method === "POST" && (m = /^repos\/o\/r\/issues\/([0-9]+)\/comments$/.exec(endpoint))) {
      if (world.fail["write-comment"]) return failWith("write-comment");
      (world.comments[m[1]] ??= []).push({ id: world.nextId++, user: { login: "github-actions[bot]" }, body });
      world.afterWrite?.(m[1]);
      return respond({});
    }
    if (method === "PATCH" && (m = /^repos\/o\/r\/issues\/comments\/([0-9]+)$/.exec(endpoint))) {
      if (world.fail["write-comment"]) return failWith("write-comment");
      for (const list of Object.values(world.comments)) for (const c of list) if (c.id === Number(m[1])) c.body = body;
      world.afterWrite?.(null);
      return respond({});
    }
    if (method === "DELETE" && (m = /^repos\/o\/r\/issues\/comments\/([0-9]+)$/.exec(endpoint))) {
      for (const [n, list] of Object.entries(world.comments)) world.comments[n] = list.filter((c) => c.id !== Number(m[1]));
      return respond({});
    }
    throw new Error("unexpected gh call: " + JSON.stringify(args));
  };
  world.writes = () => world.calls.filter((args) => args[0] === "api" && args[1] === "-X");
  return world;
}
const run = (id, path, conclusion = "failure", created = "2026-12-14T09:00:00Z") => ({ id, path: path + "@refs/heads/main", conclusion, created_at: created });
const envOf = (over = {}) => ({ GITHUB_REPOSITORY: REPO, GITHUB_SERVER_URL: "https://github.com", RUN_ID: "501", RUN_PATH: ".github/workflows/ci.yml@refs/heads/main", HEAD_SHA: HEAD, RUN_PRS: "[]", ...over });
const ioOf = (world) => ({ gh: world.gh, log: (text) => (world.log ??= []).push(text) });
const CI = ".github/workflows/ci.yml";
const GUARD = ".github/workflows/guard.yml";
const E2E = ".github/workflows/e2e.yml";

describe("resolvePrs：触发的运行对应哪个打开的同仓库 PR", () => {
  test("ci 运行：头提交上有一个打开的同仓库 PR → 该 PR", () => {
    const world = makeWorld({ prs: { 7: { sha: HEAD } }, headPrs: { [HEAD]: [7] } });
    assert.deepEqual(resolvePrs(envOf(), ioOf(world)), [7]);
  });
  test("PR 已关闭、来自分叉、head.sha 与头提交不等 → 空", () => {
    for (const item of [{ sha: HEAD, state: "closed" }, { sha: HEAD, repo: "evil/r" }, { sha: NEWHEAD }]) {
      const world = makeWorld({ prs: { 7: item }, headPrs: { [HEAD]: [7] } });
      assert.deepEqual(resolvePrs(envOf(), ioOf(world)), [], JSON.stringify(item));
    }
  });
  test("e2e 运行同 ci", () => {
    const world = makeWorld({ prs: { 7: { sha: HEAD } }, headPrs: { [HEAD]: [7] } });
    assert.deepEqual(resolvePrs(envOf({ RUN_PATH: E2E + "@refs/heads/main" }), ioOf(world)), [7]);
  });
  const guardEnv = (over = {}) => envOf({ RUN_PATH: GUARD + "@refs/heads/main", RUN_PRS: JSON.stringify([{ number: 7 }]), HEAD_SHA: sha("c"), ...over });
  test("guard 运行：RUN_PRS 有号且 PR 头上的 guard 状态指向这次运行 → 该 PR", () => {
    const world = makeWorld({ prs: { 7: { sha: NEWHEAD } }, statuses: { [NEWHEAD]: [{ context: "guard", state: "failure", target_url: "https://github.com/o/r/actions/runs/501" }] } });
    assert.deepEqual(resolvePrs(guardEnv(), ioOf(world)), [7]);
  });
  test("guard 运行：状态指向另一次运行（含只多一位数字的前缀）→ 空", () => {
    for (const url of ["https://github.com/o/r/actions/runs/502", "https://github.com/o/r/actions/runs/5011"]) {
      const world = makeWorld({ prs: { 7: { sha: NEWHEAD } }, statuses: { [NEWHEAD]: [{ context: "guard", state: "failure", target_url: url }] } });
      assert.deepEqual(resolvePrs(guardEnv(), ioOf(world)), [], url);
    }
  });
  test("guard 运行：RUN_PRS 为空 → 空；RUN_PRS 不是 JSON → 空；状态的名字不是 guard → 空", () => {
    const world = makeWorld({ prs: { 7: { sha: NEWHEAD } }, statuses: { [NEWHEAD]: [{ context: "other", state: "failure", target_url: "https://github.com/o/r/actions/runs/501" }] } });
    assert.deepEqual(resolvePrs(guardEnv({ RUN_PRS: "[]" }), ioOf(world)), []);
    assert.deepEqual(resolvePrs(guardEnv({ RUN_PRS: "not json" }), ioOf(world)), []);
    assert.deepEqual(resolvePrs(guardEnv(), ioOf(world)), []);
  });
  test("路径不在 CHECK_OF → 空", () => {
    const world = makeWorld();
    assert.deepEqual(resolvePrs(envOf({ RUN_PATH: ".github/workflows/other.yml" }), ioOf(world)), []);
    assert.deepEqual(Object.values(CHECK_OF).sort(), ["e2e", "guard", "verify"]);
  });
});

// 一个典型的 PR：当前头 HEAD，触发运行 501（ci）红。
function prWorld(extra = {}) {
  return makeWorld({
    prs: { 7: { sha: HEAD } }, headPrs: { [HEAD]: [7] },
    runs: { [HEAD]: [run(501, CI), run(502, GUARD, "success"), run(503, E2E, "success")] },
    logs: { 501: "npm ERR! network ETIMEDOUT registry" }, ...extra,
  });
}
const bodyOf = (world, n = 7) => (world.comments[n] ?? []).map((c) => c.body);

describe("分类与正文：类别来自 classifyCheck，正文只含固定词表", () => {
  test("ci.yml 的日志含 npm ERR! network ETIMEDOUT → 行里 verify、infra-net，下一步由机器", () => {
    const world = prWorld();
    assert.equal(main(envOf(), ioOf(world)), 0);
    const [body] = bodyOf(world);
    assert.ok(body.startsWith(MARKER + "\n"));
    assert.match(body, /\| verify \| infra-net \| net-runner \| 机器 \|/);
    assert.match(body, /actions\/runs\/501/);
    assert.match(body.split("\n")[1], /^\*\*红灯原因\*\*（自动生成；只列当前提交 `aaaaaaa` 上的红灯，不含日志原文）$/);
    assert.ok(body.endsWith("槽位类红灯只在执行器侧能认出，这里可能显示为 content。"));
  });
  test("e2e 额度句 → infra-quota，下一步由你（classifyCheck 要收到 check）", () => {
    const world = makeWorld({
      prs: { 7: { sha: HEAD } }, headPrs: { [HEAD]: [7] }, runs: { [HEAD]: [run(503, E2E)] },
      logs: { 503: "Error: exceeded the compute time quota for this project" },
    });
    assert.equal(main(envOf({ RUN_ID: "503", RUN_PATH: E2E }), ioOf(world)), 0);
    assert.match(bodyOf(world)[0], /\| e2e \| infra-quota \| quota-sentence \| 你 \|/);
  });
  test("日志读不到 → unknown，原因码 logs-unavailable", () => {
    const world = prWorld({ logs: { 501: null } });
    main(envOf(), ioOf(world));
    assert.match(bodyOf(world)[0], /\| verify \| unknown \| logs-unavailable \| 会话 \|/);
  });
  test("日志里的网址、邮箱、@某人、<!--、长令牌一样都不进评论", () => {
    const secret = "ghp_" + "A1b2C3d4".repeat(6);
    const log = ["npm ERR! network ETIMEDOUT", "see https://evil.example/x?token=1", "mail bob@example.com", "ping @someone", "<!-- injected -->", secret].join("\n");
    const world = prWorld({ logs: { 501: log } });
    main(envOf(), ioOf(world));
    const [body] = bodyOf(world);
    for (const text of ["evil.example", "bob@example.com", "@someone", "injected", secret, "token=1"]) assert.ok(!body.includes(text), text);
    assert.equal(body.split("<!--").length - 1, 1, "只有开头的标记");
  });
  test("renderComment：原因码含 | 等字符时被去掉，类别不在 CLASSES 里写 unknown，按 verify、guard、e2e 排序", () => {
    const body = renderComment({
      headSha: HEAD, serverUrl: "https://github.com", repo: REPO,
      rows: [{ check: "e2e", cls: "content", reason: "a|b", runId: 3 }, { check: "verify", cls: "made-up", reason: "x`y\nz", runId: 1 }, { check: "guard", cls: "content", reason: "ok-1", runId: 2 }],
    });
    const rows = body.split("\n").filter((line) => line.startsWith("| ") && !line.startsWith("| 检查"));
    assert.deepEqual(rows.map((row) => row.split(" | ")[0].slice(2)), ["verify", "guard", "e2e"]);
    assert.match(rows[0], /\| unknown \| xyz \|/);
    assert.match(rows[2], /\| ab \|/);
    for (const row of rows) assert.equal(row.split(" | ").length, 6);
  });
  test("renderComment：服务器地址或仓库名格式不对时不照抄", () => {
    const body = renderComment({ headSha: HEAD, serverUrl: "javascript:alert(1)", repo: "a b", rows: [{ check: "verify", cls: "content", reason: "x", runId: 5 }] });
    assert.ok(!body.includes("javascript"));
    assert.ok(!body.includes("actions/runs/5"));
  });
  test("nextStep：content 的 guard 与其他检查写法不同；infra-quota 由你", () => {
    assert.equal(nextStep("guard", "content").who, "会话");
    assert.match(nextStep("guard", "content").action, /3\.1c/);
    assert.match(nextStep("verify", "content").action, /计一次失败/);
    assert.equal(nextStep("e2e", "infra-quota").who, "你");
    assert.equal(nextStep("verify", "unknown").who, "会话");
  });
});

describe("main：读写顺序", () => {
  test("没有关联 PR → 不写任何东西（只有读请求）", () => {
    const world = makeWorld({ prs: {}, headPrs: { [HEAD]: [] } });
    assert.equal(main(envOf(), ioOf(world)), 0);
    assert.equal(world.writes().length, 0);
    assert.ok(world.log.join("\n").includes("无法确定 PR"));
  });
  test("触发运行是旧头、读评论之前 PR 头变了：按新头重建，旧头上的红灯不出现", () => {
    const world = makeWorld({
      prs: { 7: { sha: HEAD } }, headPrs: { [HEAD]: [7] }, flipAfterResolve: { n: 7, to: NEWHEAD },
      runs: { [NEWHEAD]: [run(601, CI, "failure"), run(602, E2E, "success")], [HEAD]: [run(501, CI), run(503, E2E)] },
      logs: { 501: "exceeded the compute time quota", 503: "exceeded the compute time quota", 601: "npm ERR! network ETIMEDOUT" },
    });
    assert.equal(main(envOf(), ioOf(world)), 0);
    const [body] = bodyOf(world);
    assert.match(body, /`bbbbbbb`/);
    assert.match(body, /\| verify \| infra-net \|/);
    assert.ok(!body.includes("aaaaaaa") && !body.includes("infra-quota") && !body.includes("runs/501") && !body.includes("runs/503"));
  });
  test("触发运行是旧头、PR 头早已不同 → 反查为空，不写评论（新头自己的运行会写）", () => {
    const world = makeWorld({ prs: { 7: { sha: NEWHEAD } }, headPrs: { [HEAD]: [7] }, runs: { [NEWHEAD]: [run(601, CI)] } });
    assert.equal(main(envOf(), ioOf(world)), 0);
    assert.equal(world.writes().length, 0);
  });
  test("守卫的触发运行属于该 PR 但 PR 头已变到新头：评论按新头写，行里是新头上的 ci 红灯", () => {
    const world = makeWorld({
      prs: { 7: { sha: NEWHEAD } },
      statuses: { [NEWHEAD]: [{ context: "guard", state: "failure", target_url: "https://github.com/o/r/actions/runs/700" }] },
      runs: { [NEWHEAD]: [run(601, CI, "failure"), run(602, E2E, "success")] },
      logs: { 601: "npm ERR! network ETIMEDOUT", 700: "TLS handshake timeout" },
    });
    assert.equal(main(envOf({ RUN_ID: "700", RUN_PATH: GUARD, HEAD_SHA: sha("c"), RUN_PRS: JSON.stringify([{ number: 7 }]) }), ioOf(world)), 0);
    const [body] = bodyOf(world);
    assert.match(body, /`bbbbbbb`/);
    assert.match(body, /\| verify \| infra-net \|/);
    assert.match(body, /\| guard \| infra-net \| net-github \|/);
    assert.ok(!body.includes("aaaaaaa"));
  });
  test("当前头上三个检查一红两绿 → 评论只有一行红灯", () => {
    const world = prWorld();
    main(envOf(), ioOf(world));
    const rows = bodyOf(world)[0].split("\n").filter((line) => line.startsWith("| ") && !line.startsWith("| 检查"));
    assert.equal(rows.length, 1);
  });
  test("没有旧评论 → POST；有旧评论 → PATCH 最早那条", () => {
    const fresh = prWorld();
    main(envOf(), ioOf(fresh));
    assert.deepEqual(fresh.writes().map((args) => args[2]), ["POST"]);
    const old = prWorld({ comments: { 7: [
      { id: 9, user: { login: "someone" }, body: MARKER + " forged" },
      { id: 11, user: { login: "github-actions[bot]" }, body: MARKER + "\nold" },
    ] } });
    main(envOf(), ioOf(old));
    assert.deepEqual(old.writes().map((args) => args[2] + " " + args[3]), ["PATCH repos/o/r/issues/comments/11"]);
    assert.ok(old.comments[7].find((c) => c.id === 9).body.endsWith("forged"), "别人发的带标记评论不动");
  });
  test("写完后列出两条带标记的评论 → 删掉较晚那条", () => {
    const world = prWorld();
    world.afterWrite = (n) => { if (n) world.comments[n].unshift({ id: 5, user: { login: "github-actions[bot]" }, body: MARKER + "\nracer" }); world.afterWrite = null; };
    main(envOf(), ioOf(world));
    assert.deepEqual(world.writes().map((args) => args[2]), ["POST", "DELETE"]);
    assert.deepEqual(world.comments[7].map((c) => c.id), [5]);
  });
  test("当前头没有红灯：已有评论 → 改成没有红灯；没有评论 → 不发", () => {
    const green = () => prWorld({ runs: { [HEAD]: [run(501, CI, "success"), run(502, GUARD, "success"), run(503, E2E, "success")] } });
    const none = green();
    main(envOf({ RUN_ID: "500" }), ioOf(none));
    assert.equal(none.writes().length, 0);
    const some = green();
    some.comments[7] = [{ id: 11, user: { login: "github-actions[bot]" }, body: MARKER + "\nold" }];
    main(envOf({ RUN_ID: "500" }), ioOf(some));
    assert.match(some.comments[7][0].body, /上没有红灯/);
  });
  test("HEAD_SHA 不合法、路径不认识、运行编号不合法 → 退出 0 且不调用 gh", () => {
    for (const over of [{ HEAD_SHA: "abc" }, { RUN_PATH: ".github/workflows/x.yml" }, { RUN_ID: "0" }, { RUN_ID: "5; rm" }]) {
      const world = prWorld();
      assert.equal(main(envOf(over), ioOf(world)), 0, JSON.stringify(over));
      assert.equal(world.calls.length, 0, JSON.stringify(over));
    }
  });
  test("评论接口返回 403 → 退出 1，输出 step=write-comment status=403", () => {
    const world = prWorld({ fail: { "write-comment": 403 } });
    assert.equal(main(envOf(), ioOf(world)), 1);
    assert.ok(world.log.join("\n").includes("step=write-comment status=403"));
  });
  test("读运行列表失败 → 退出 1，输出 step=list-runs", () => {
    const world = prWorld({ fail: { "list-runs": 500 } });
    assert.equal(main(envOf(), ioOf(world)), 1);
    assert.ok(world.log.join("\n").includes("step=list-runs status=500"));
    assert.equal(world.writes().length, 0);
  });
});

describe("failure-comment.yml 的形状", () => {
  const text = readFileSync(new URL("../../workflows/failure-comment.yml", import.meta.url), "utf8");
  const lines = text.split("\n");
  test("工作流级 permissions: {}；作业权限恰为 actions 读、contents 读、pull-requests 写", () => {
    assert.ok(lines.includes("permissions: {}"));
    const at = lines.indexOf("    permissions:");
    const block = [];
    for (const line of lines.slice(at + 1)) { if (!line.startsWith("      ")) break; block.push(line.trim()); }
    assert.deepEqual(block, ["actions: read", "contents: read", "pull-requests: write"]);
  });
  test("run: 块里没有 ${{；不含 pull_request_target；条件含 startup_failure；PR 代码不检出（checkout 不带 ref）", () => {
    const runAt = lines.findIndex((line) => /^\s+run:/.test(line));
    assert.ok(runAt > 0);
    assert.ok(!lines[runAt].includes("${{"));
    assert.ok(!text.includes("pull_request_target"));
    assert.ok(/if: .*startup_failure/.test(text));
    assert.ok(!/\bref:/.test(text));
    assert.ok(text.includes("persist-credentials: false"));
    assert.ok(!text.includes("concurrency:"));
  });
  test("监听的三个工作流名与实际工作流文件的 name 一致", () => {
    const names = ["ci", "trusted guard", "test preview e2e"];
    assert.ok(text.includes("workflows: [" + names.join(", ") + "]"));
    for (const [file, name] of [["ci.yml", "ci"], ["guard.yml", "trusted guard"], ["e2e.yml", "test preview e2e"]]) {
      assert.ok(readFileSync(new URL("../../workflows/" + file, import.meta.url), "utf8").startsWith("name: " + name + "\n"), file);
    }
  });
});
