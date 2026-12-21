// 极简档合并凭据（2.5）：merge-evidence.mjs 的六步核对与退出码。ME-1 到 ME-7。io 全部注入，checkEvidence 用同签名的假实现。
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { main, readMergeEvidence } from "../../../.ai/bin/merge-evidence.mjs";
import { checkEvidence } from "../trusted-release.mjs";
import { fakeApi } from "./helpers/fake-api.mjs";
import { sha } from "./helpers/m6a-ledger.mjs";

const HEAD = sha("e");
const MERGE = sha("c");
const TARGET = sha("d");
const MERGED_AT = "2026-01-02T00:00:00Z";

function fakeIo(overrides = {}) {
  const calls = [];
  const io = {
    calls,
    readPr: async (pr) => { calls.push(["readPr", pr]); return { state: "MERGED", mergeCommit: { oid: MERGE }, headRefOid: HEAD, baseRefName: "main", isCrossRepository: false, mergedAt: MERGED_AT }; },
    isOnDelivery: async (commit, base) => { calls.push(["isOnDelivery", commit, base]); return true; },
    commit: async (commit) => {
      calls.push(["commit", commit]);
      return commit === MERGE ? { parents: [{ sha: TARGET }], commit: { tree: { sha: sha("7") } } } : { parents: [{ sha: TARGET }], commit: { tree: { sha: sha("7") } } };
    },
    requiredChecks: async (base) => { calls.push(["requiredChecks", base]); return ["verify", "guard"]; },
    checkEvidence: async (cls, head, ioArg, opts) => { calls.push(["checkEvidence", cls.id, head, opts.requiredChecks, opts.notAfter]); return { ok: true, missing: [] }; },
    ...overrides,
  };
  return io;
}
const run = (io, extra = {}) => readMergeEvidence({ pr: 7, mergeSha: MERGE, base: "main", io, ...extra });

describe("读合并凭据", () => {
  test("ME-1 一切齐全：ok，targetSha 是合并提交的父，checks 含 verify、guard", async () => {
    const io = fakeIo();
    const result = await run(io);
    assert.equal(result.ok, true);
    assert.equal(result.evidence.targetSha, TARGET);
    assert.equal(result.evidence.mergeSha, MERGE);
    assert.equal(result.evidence.headSha, HEAD);
    assert.equal(result.evidence.prNumber, 7);
    assert.ok(result.evidence.checks.includes("verify") && result.evidence.checks.includes("guard"));
    assert.deepEqual(io.calls.find((call) => call[0] === "checkEvidence"), ["checkEvidence", "module", HEAD, ["verify", "guard"], MERGED_AT]);
    assert.equal(result.evidence.mergedAt, MERGED_AT);
  });

  test("ME-2 PR 未合并、合并提交不符、目标不是 main、来自别的仓库 → not-merged", async () => {
    for (const patch of [{ state: "OPEN" }, { mergeCommit: { oid: sha("0") } }, { baseRefName: "integration" }, { isCrossRepository: true }]) {
      const io = fakeIo({ readPr: async () => ({ state: "MERGED", mergeCommit: { oid: MERGE }, headRefOid: HEAD, baseRefName: "main", isCrossRepository: false, mergedAt: MERGED_AT, ...patch }) });
      assert.deepEqual(await run(io), { ok: false, why: "not-merged" });
    }
  });

  test("ME-2b 合并提交不在交付分支上 → not-on-delivery", async () => {
    const io = fakeIo({ isOnDelivery: async () => false });
    assert.deepEqual(await run(io), { ok: false, why: "not-on-delivery" });
  });

  test("ME-3 合并提交有两个父 → merge-shape", async () => {
    const io = fakeIo({ commit: async () => ({ parents: [{ sha: TARGET }, { sha: sha("2") }], commit: { tree: { sha: sha("7") } } }) });
    assert.deepEqual(await run(io), { ok: false, why: "merge-shape" });
  });

  test("ME-4 头的树与合并提交的树不同 → tree-differs，checkEvidence 零调用", async () => {
    const io = fakeIo({ commit: async (commit) => ({ parents: [{ sha: TARGET }], commit: { tree: { sha: commit === MERGE ? sha("7") : sha("8") } } }) });
    assert.deepEqual(await run(io), { ok: false, why: "tree-differs" });
    assert.equal(io.calls.filter((call) => call[0] === "checkEvidence").length, 0);
  });

  test("ME-5 checkEvidence 返回缺 guard → checks-missing，missing 含 guard", async () => {
    const io = fakeIo({ checkEvidence: async () => ({ ok: false, missing: ["Missing trusted guard and verify on " + HEAD] }) });
    const result = await run(io);
    assert.equal(result.ok, false);
    assert.equal(result.why, "checks-missing");
    assert.match(result.missing.join(" "), /guard/);
  });

  test("ME-6 任一读取抛错 → unreadable，不是 checks-missing", async () => {
    for (const key of ["readPr", "isOnDelivery", "commit", "requiredChecks", "checkEvidence"]) {
      const io = fakeIo({ [key]: async () => { throw new Error("5xx"); } });
      assert.deepEqual(await run(io), { ok: false, why: "unreadable" }, key);
    }
  });

  test("ME-7 规则集读不出必过名单（只登记 verify）→ unreadable", async () => {
    const io = fakeIo({ requiredChecks: async () => { throw new Error("The main rules do not require verify and guard"); } });
    assert.deepEqual(await run(io), { ok: false, why: "unreadable" });
  });

  test("ME-8 读不到合并时间（缺、不是时间）→ unreadable，不去查检查", async () => {
    for (const mergedAt of [undefined, null, "", "not a time"]) {
      const io = fakeIo({ readPr: async () => ({ state: "MERGED", mergeCommit: { oid: MERGE }, headRefOid: HEAD, baseRefName: "main", isCrossRepository: false, mergedAt }) });
      assert.deepEqual(await run(io), { ok: false, why: "unreadable" }, String(mergedAt));
      assert.equal(io.calls.filter((call) => call[0] === "checkEvidence").length, 0);
    }
  });

  test("参数不合法 → unreadable（不当作没有凭据）", async () => {
    assert.deepEqual(await readMergeEvidence({ pr: 0, mergeSha: MERGE, io: fakeIo() }), { ok: false, why: "unreadable" });
    assert.deepEqual(await readMergeEvidence({ pr: 7, mergeSha: "abc", io: fakeIo() }), { ok: false, why: "unreadable" });
  });
});

describe("命令行退出码", () => {
  const exec = async (argv, io) => {
    const out = [];
    const err = [];
    const code = await main(argv, { io, out: (text) => out.push(text), err: (text) => err.push(text) });
    return { code, out: out.join(""), err: err.join("") };
  };

  test("0 有凭据；1 没有；3 读不了；2 用法错", async () => {
    const good = await exec(["--pr", "7", "--sha", MERGE], fakeIo());
    assert.equal(good.code, 0);
    assert.equal(JSON.parse(good.out).ok, true);
    const none = await exec(["--pr", "7", "--sha", MERGE], fakeIo({ isOnDelivery: async () => false }));
    assert.equal(none.code, 1);
    assert.equal(JSON.parse(none.out).why, "not-on-delivery");
    const broken = await exec(["--pr", "7", "--sha", MERGE], fakeIo({ readPr: async () => { throw new Error("x"); } }));
    assert.equal(broken.code, 3);
    for (const argv of [[], ["--pr", "7"], ["--pr", "x", "--sha", MERGE], ["--pr", "7", "--sha", MERGE, "--base", "dev"], ["--pr", "7", "--sha", MERGE, "--oops", "1"]]) {
      assert.equal((await exec(argv, fakeIo())).code, 2, JSON.stringify(argv));
    }
  });
});

// ── ④ 凭据证明的是"合并时"全绿：用真实的 checkEvidence（trusted-release.mjs）和假接口，检查结果的时间不能晚于合并时间 ──
describe("合并时的检查（真实 checkEvidence）", () => {
  const REPO = "acme/shop";
  const T = (minutes) => new Date(Date.parse(MERGED_AT) + minutes * 60000).toISOString();
  let saved;
  test.before(() => { saved = process.env.GITHUB_REPOSITORY; process.env.GITHUB_REPOSITORY = REPO; });
  test.after(() => { if (saved === undefined) delete process.env.GITHUB_REPOSITORY; else process.env.GITHUB_REPOSITORY = saved; });

  // guard 状态与 verify 运行各自的时间可调；guard 的运行记录和产物齐全。
  function world({ guard = [{ state: "success", at: T(-20) }], verify = [{ conclusion: "success", completedAt: T(-10) }] } = {}) {
    const routes = {
      ["commits/" + HEAD + "/statuses?per_page=100"]: [guard.map((item) => ({
        context: "guard", state: item.state, creator: { login: "github-actions[bot]" }, target_url: "https://github.com/" + REPO + "/actions/runs/100",
        ...(item.at ? { created_at: item.at } : {}),
      }))],
      "actions/runs/100": { id: 100, path: ".github/workflows/guard.yml@refs/heads/main", event: "pull_request_target", conclusion: "success", repository: { full_name: REPO } },
      "actions/runs/100/artifacts?per_page=100": [{ artifacts: [{ name: "guard-" + HEAD }] }],
    };
    const runs = verify.map((item, index) => ({
      id: index + 1, name: "verify", head_sha: HEAD, app: { slug: "github-actions" }, status: "completed", conclusion: item.conclusion, completed_at: item.completedAt,
    }));
    routes["commits/" + HEAD + "/check-runs?filter=all&per_page=100"] = [{ check_runs: runs }];
    routes["commits/" + HEAD + "/check-runs?filter=latest&per_page=100"] = [{ check_runs: runs.slice(-1) }];
    return { api: fakeApi(routes) };
  }
  const bound = (w) => checkEvidence({ id: "module" }, HEAD, w, { requiredChecks: ["verify", "guard"], notAfter: MERGED_AT });
  const ok = (w) => assert.deepEqual(bound(w), { ok: true, missing: [] });
  const missing = (w, pattern) => { const result = bound(w); assert.equal(result.ok, false); assert.match(result.missing.join(" "), pattern); };

  test("ME-9 合并前都绿：ok", () => {
    ok(world());
  });

  test("ME-9b verify 合并后才通过（合并前没有结果、或合并前是失败）：缺 guard 与 verify", () => {
    missing(world({ verify: [{ conclusion: "success", completedAt: T(5) }] }), /guard and verify/);
    missing(world({ verify: [{ conclusion: "failure", completedAt: T(-10) }, { conclusion: "success", completedAt: T(5) }] }), /guard and verify/);
  });

  test("ME-9c guard 合并后才变绿（合并前是红或没有）：缺", () => {
    missing(world({ guard: [{ state: "success", at: T(3) }] }), /guard and verify/);
    missing(world({ guard: [{ state: "success", at: T(3) }, { state: "failure", at: T(-30) }] }), /guard and verify/);
  });

  test("ME-9d 状态或检查运行没有可读的时间：证明不了，算缺", () => {
    missing(world({ guard: [{ state: "success" }] }), /guard and verify/);
    missing(world({ verify: [{ conclusion: "success", completedAt: undefined }] }), /guard and verify/);
    missing(world({ verify: [{ conclusion: "success", completedAt: "soon" }] }), /guard and verify/);
  });

  test("ME-9e 合并之后的重跑不改变合并时的结果：合并前成功、合并后重跑失败仍 ok；合并时已有两次，以合并前最新的为准", () => {
    ok(world({ verify: [{ conclusion: "success", completedAt: T(-10) }, { conclusion: "failure", completedAt: T(10) }] }));
    ok(world({ guard: [{ state: "failure", at: T(10) }, { state: "success", at: T(-20) }] }));
    missing(world({ verify: [{ conclusion: "success", completedAt: T(-20) }, { conclusion: "failure", completedAt: T(-10) }] }), /guard and verify/);
  });

  test("ME-9f 不带 notAfter（合并门禁）仍按现在的状态判，用 filter=latest：行为不变", () => {
    const w = world({ guard: [{ state: "success" }], verify: [{ conclusion: "success", completedAt: undefined }] });
    assert.deepEqual(checkEvidence({ id: "module" }, HEAD, w, { requiredChecks: ["verify", "guard"] }), { ok: true, missing: [] });
    assert.ok(w.api.calls.some((call) => call.endpoint.includes("filter=latest")));
    assert.equal(w.api.calls.some((call) => call.endpoint.includes("filter=all")), false);
  });

  test("ME-9g 从 readMergeEvidence 走到真实检查：合并后才补绿的 PR 读不出凭据（checks-missing），合并前绿的有凭据", async () => {
    const late = world({ verify: [{ conclusion: "success", completedAt: T(5) }] });
    const lateIo = fakeIo({ checkEvidence, api: late.api });
    const refused = await run(lateIo);
    assert.equal(refused.ok, false);
    assert.equal(refused.why, "checks-missing");
    const early = world();
    const granted = await run(fakeIo({ checkEvidence, api: early.api }));
    assert.equal(granted.ok, true);
    assert.equal(granted.evidence.mergedAt, MERGED_AT);
  });
});
