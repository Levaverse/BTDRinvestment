// claim.mjs（M6A 2.6 阶段 1）：认领看板的原子占号、幂等认领、同板块串行、写入者上限、带令牌的合并锁。
// 假接口在内存里实现"带 SHA 条件写入"，每次读写之间让出一次事件循环，并发的两个写入者真的会交错（见 helpers/m6a-board.mjs）。
// CL-1 到 CL-16 对应计划里的用例表；后面几条是纯函数与命令行的补充反例。
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  BoardBusyError, decideClaim, decideHeartbeat, decideLock, decideRelease, decideUnlock, checkLock, countWriters, effectiveCap, emptyBoard,
  main, openBoardIo, validateBoard,
} from "../../../.ai/bin/claim.mjs";
import { makeFakeBoard, noSleep } from "./helpers/m6a-board.mjs";

const T0 = "2026-12-01T00:00:00.000Z";
const at = (minutes, base = T0) => new Date(Date.parse(base) + minutes * 60000).toISOString();
const sha = (char) => char.repeat(40);
const INTEGRATION_HEAD = sha("1");

let counter = 0;
function world({ tier = "standard", base = tier === "minimal" ? "main" : "integration", board = emptyBoard(), remote = {}, ...rest } = {}) {
  const fake = makeFakeBoard({ board, remote: { [base]: INTEGRATION_HEAD, ...remote }, ...rest });
  const io = openBoardIo(fake.invoke, { sleep: noSleep, random: () => 0, newOpId: () => "op-" + ++counter });
  const cli = async (argv, { now = T0, env = {} } = {}) => {
    const out = [];
    const err = [];
    const code = await main(argv, {
      io, env, now: () => now, readDelivery: async () => ({ base, tier, mainSha: sha("a") }),
      out: (text) => out.push(text), err: (text) => err.push(text), newId: () => "c-" + String(++counter).padStart(12, "0"), newLockToken: () => "tok-" + ++counter,
    });
    return { code, out: out.join(""), err: err.join(""), json: () => JSON.parse(out.join("").trim().split("\n").at(-1)) };
  };
  return { fake, io, cli };
}

const claimArgs = (module, holder, extra = []) => ["claim", "--kind", "fix", "--module", module, "--holder", holder, ...extra];

function boardWith(claims, extra = {}) {
  const board = emptyBoard();
  board.claims = claims.map((claim, index) => ({
    id: "c-" + String(index + 1).padStart(12, "0"), ref: "session:x:" + claim.module, kind: "fix", branch: "fix/" + claim.module + "-1", holder: "session:x",
    base: null, paths: [], startedAt: T0, heartbeatAt: T0, expiresAt: at(360), pr: null, ...claim,
  }));
  return Object.assign(board, extra);
}

describe("CL 命令行：原子占号、并发、上限", () => {
  test("CL-1 两个写入者同时认领 shop 的返修：一个拿到 fix/shop-1，另一个 held（退出 3）", async () => {
    const w = world({ remote: {} });
    const [a, b] = await Promise.all([w.cli(claimArgs("shop", "session:a")), w.cli(claimArgs("shop", "session:b"))]);
    const winners = [a, b].filter((result) => result.code === 0);
    const losers = [a, b].filter((result) => result.code === 3);
    assert.equal(winners.length, 1, JSON.stringify([a, b]));
    assert.equal(losers.length, 1);
    assert.equal(winners[0].json().branch, "fix/shop-1");
    assert.match(losers[0].err, /^held: /);
    assert.equal(w.fake.state.board.claims.length, 1);
    assert.equal(w.fake.state.remote.get("fix/shop-1"), INTEGRATION_HEAD, "会话的返修认领在基线上建了远端分支");
  });

  test("CL-2 两个写入者同时认领 shop、cart 的返修：都成功，fix/shop-1、fix/cart-1，seq 两项", async () => {
    const w = world();
    const [a, b] = await Promise.all([w.cli(claimArgs("shop", "session:a")), w.cli(claimArgs("cart", "session:b"))]);
    assert.deepEqual([a.code, b.code], [0, 0], a.err + b.err);
    assert.deepEqual([a.json().branch, b.json().branch].sort(), ["fix/cart-1", "fix/shop-1"]);
    assert.deepEqual(w.fake.state.board.seq, { "fix/shop": 1, "fix/cart": 1 });
  });

  test("CL-3 远端已有 fix/shop-2 与时间戳序号 fix/shop-2612131530：新号 fix/shop-3", async () => {
    const w = world({ remote: { "fix/shop-2": sha("2"), "fix/shop-2612131530": sha("3") } });
    const result = await w.cli(claimArgs("shop", "session:a"));
    assert.equal(result.code, 0, result.err);
    assert.equal(result.json().branch, "fix/shop-3");
    assert.equal(w.fake.state.board.seq["fix/shop"], 3);
  });

  test("CL-4 写入者上限：3 条没释放的认领（1 条过期也算）→ 第 4 条 cap；CLAIM_MAX_WRITERS 可在 1 到 5 之间调（默认 3）；极简档第 2 条就 cap", async () => {
    const claims = [{ module: "a" }, { module: "b", expiresAt: at(-10) }, { module: "c" }];
    const full = world({ board: boardWith(claims) });
    const fourth = await full.cli(claimArgs("d", "session:z"));
    assert.equal(fourth.code, 3);
    assert.match(fourth.err, /^cap: 3 of 3/);
    assert.equal(full.fake.state.board.claims.length, 3);

    const lowered = world({ board: boardWith(claims.slice(0, 2)) });
    assert.equal((await lowered.cli(claimArgs("d", "session:z"), { env: { CLAIM_MAX_WRITERS: "2" } })).code, 3, "CLAIM_MAX_WRITERS=2 时第 3 条就 cap");
    const raised = world({ board: boardWith(claims.slice(0, 2)) });
    assert.equal((await raised.cli(claimArgs("d", "session:z"), { env: { CLAIM_MAX_WRITERS: "5" } })).code, 0, "设成 5：第 3 条放行");
    const raisedFull = world({ board: boardWith(claims) });
    assert.equal((await raisedFull.cli(claimArgs("d", "session:z"), { env: { CLAIM_MAX_WRITERS: "5" } })).code, 0, "设成 5：第 4 条放行");
    const five = world({ board: boardWith([...claims, { module: "e" }, { module: "f" }]) });
    assert.equal((await five.cli(claimArgs("d", "session:z"), { env: { CLAIM_MAX_WRITERS: "9" } })).code, 3, "设成 9 也只到 5：第 6 条 cap");

    const minimal = world({ tier: "minimal", board: boardWith([{ module: "a" }]) });
    const second = await minimal.cli(claimArgs("b", "session:z"));
    assert.equal(second.code, 3, "极简档第 2 条就 cap");
    assert.match(second.err, /^cap: 1 of 1/);
    const first = world({ tier: "minimal" });
    assert.equal((await first.cli(claimArgs("a", "session:z"))).code, 0);
    assert.equal(first.fake.state.remote.get("fix/a-1"), INTEGRATION_HEAD, "极简档的交付分支是 main，基线取 main 的头");
  });

  test("CL-5 过期的认领：新认领 stale；reap 在没有开放 PR、远端头早于心跳时释放；有开放 PR 时退出 1", async () => {
    const board = boardWith([{ module: "shop", expiresAt: at(-60), heartbeatAt: at(-400) }]);
    const w = world({ board, remote: { "fix/shop-1": sha("5") }, times: { [sha("5")]: at(-500) } });
    const stale = await w.cli(claimArgs("shop", "session:new"));
    assert.equal(stale.code, 3);
    assert.match(stale.err, /^stale: /);
    assert.match(stale.err, /reap --id c-000000000001/);
    const reaped = await w.cli(["reap", "--id", "c-000000000001"]);
    assert.equal(reaped.code, 0, reaped.err);
    assert.equal(w.fake.state.board.claims.length, 0);
    assert.equal(w.fake.state.board.released.at(-1).reason, "reaped");

    const busy = world({ board: boardWith([{ module: "shop", expiresAt: at(-60), heartbeatAt: at(-400) }]), prs: { "fix/shop-1": [{ number: 9 }] } });
    const refused = await busy.cli(["reap", "--id", "c-000000000001"]);
    assert.equal(refused.code, 1);
    assert.match(refused.err, /需对账/);
    assert.equal(busy.fake.state.board.claims.length, 1);

    const fresh = world({ board: boardWith([{ module: "shop", expiresAt: at(-60), heartbeatAt: at(-400) }]), remote: { "fix/shop-1": sha("6") }, times: { [sha("6")]: at(-30) } });
    const newer = await fresh.cli(["reap", "--id", "c-000000000001"]);
    assert.equal(newer.code, 1, "远端头的提交晚于心跳：需对账");
    assert.match(newer.err, /最后一次心跳之后/);

    const notExpired = world({ board: boardWith([{ module: "shop" }]) });
    assert.equal((await notExpired.cli(["reap", "--id", "c-000000000001"])).code, 1, "没过期的认领不 reap");
  });

  test("CL-6 同一 holder、同一 ref 认领两次：第二次拿回同一条（reused），看板只有一条", async () => {
    const w = world();
    const first = await w.cli(claimArgs("shop", "goal:b1", ["--ref", "goal:b1:shop:attempt-1"]));
    const second = await w.cli(claimArgs("shop", "goal:b1", ["--ref", "goal:b1:shop:attempt-1"]), { now: at(5) });
    assert.deepEqual([first.code, second.code], [0, 0], first.err + second.err);
    assert.equal(first.json().reused, false);
    assert.equal(second.json().reused, true);
    assert.equal(second.json().claimId, first.json().claimId);
    assert.equal(second.json().branch, first.json().branch);
    assert.equal(w.fake.state.board.claims.length, 1);
    assert.equal(w.fake.state.board.seq["fix/shop"], 1, "没有多占一个号");
    // 中断后重跑，认领已经过期：续上期限，仍是同一条
    const lateRun = await w.cli(claimArgs("shop", "goal:b1", ["--ref", "goal:b1:shop:attempt-1"]), { now: at(1000) });
    assert.equal(lateRun.json().reused, true);
    assert.equal(w.fake.state.board.claims[0].expiresAt, at(1360));
  });

  test("CL-7 两个合并者同时 lock-merge --base integration：一个拿到 token，另一个退出 3；前者 unlock-merge 之后后者成功", async () => {
    const w = world();
    const args = (holder, pr) => ["lock-merge", "--base", "integration", "--pr", String(pr), "--holder", holder, "--head", sha(String(pr))];
    const [a, b] = await Promise.all([w.cli(args("session:a", 1)), w.cli(args("session:b", 2))]);
    assert.deepEqual([a.code, b.code].sort(), [0, 3], a.err + b.err);
    const winner = a.code === 0 ? a : b;
    const loser = a.code === 0 ? b : a;
    assert.match(loser.err, /^busy: /);
    const token = winner.out.trim();
    assert.match(token, /^tok-/);
    assert.equal((await w.cli(["check-lock", "--base", "integration", "--token", token])).code, 0);
    assert.equal((await w.cli(["unlock-merge", "--base", "integration", "--token", token])).code, 0);
    const retry = await w.cli(args(a.code === 0 ? "session:b" : "session:a", a.code === 0 ? 2 : 1));
    assert.equal(retry.code, 0, retry.err);
    assert.equal(w.fake.state.board.mergeLocks.main, null, "integration 的锁不占 main 的锁");
  });

  test("CL-8 锁已过期：新持有者夺锁并记 takenOverFrom；旧持有者用旧 token check-lock 退出 3", async () => {
    const w = world();
    const first = await w.cli(["lock-merge", "--base", "main", "--pr", "1", "--holder", "session:a", "--head", sha("1")]);
    const old = first.out.trim();
    assert.equal((await w.cli(["check-lock", "--base", "main", "--token", old], { now: at(5) })).code, 0);
    const taken = await w.cli(["lock-merge", "--base", "main", "--pr", "2", "--holder", "session:b", "--head", sha("2")], { now: at(11) });
    assert.equal(taken.code, 0, taken.err);
    assert.equal(w.fake.state.board.mergeLocks.main.takenOverFrom, "session:a");
    assert.equal((await w.cli(["check-lock", "--base", "main", "--token", old], { now: at(12) })).code, 3);
    assert.equal((await w.cli(["check-lock", "--base", "main", "--token", taken.out.trim()], { now: at(12) })).code, 0);
    // 旧持有者的 unlock 不会解掉新锁
    await w.cli(["unlock-merge", "--base", "main", "--token", old], { now: at(12) });
    assert.notEqual(w.fake.state.board.mergeLocks.main, null);
  });

  test("CL-9 假接口连续 7 次返回 409：抛 Board is busy，退出 1，错误类 busy，看板不变", async () => {
    const w = world();
    w.fake.failAlways("PUT contents/board.json", 409, "Conflict");
    const result = await w.cli(claimArgs("shop", "session:a"));
    assert.equal(result.code, 1);
    assert.equal(result.err.split("\n")[0], "busy");
    assert.match(result.err, /Board is busy/);
    assert.equal(w.fake.state.board.claims.length, 0);
    assert.equal(w.fake.puts().length, 7, "第一次加最多 6 次重来");
    await assert.rejects(() => openBoardIo(w.fake.invoke, { sleep: noSleep }).update((board) => ({ board, result: 1 })), BoardBusyError);
  });

  test("CL-10 看板不存在，跑 list、count：退出 0；假接口没有收到任何写请求", async () => {
    const w = world({ board: null });
    const list = await w.cli(["list"]);
    const count = await w.cli(["count", "--json"]);
    assert.deepEqual([list.code, count.code], [0, 0]);
    assert.match(list.out, /看板还没建，没有认领/);
    assert.deepEqual(count.json(), { used: 0, cap: 3, stale: 0 });
    assert.deepEqual(w.fake.writes(), []);
    assert.equal((await w.cli(["check-lock", "--base", "main", "--token", "x"])).code, 3);
    assert.deepEqual(w.fake.writes(), []);
    assert.equal(w.fake.state.branchExists, false);
  });

  test("CL-11 看板不存在，跑 claim：先建 ops-board，再写入认领", async () => {
    const w = world({ board: null });
    const result = await w.cli(claimArgs("shop", "session:a"));
    assert.equal(result.code, 0, result.err);
    const order = w.fake.requests.map((request) => request.args.filter((item) => /^(git\/|contents\/)/.test(item.replace(/^repos\/\{owner\}\/\{repo\}\//, ""))).map((item) => item.replace(/^repos\/\{owner\}\/\{repo\}\//, "").split("?")[0]).join(","))
      .filter(Boolean);
    const first = order.indexOf("git/blobs");
    assert.ok(first >= 0 && order.indexOf("git/refs") > order.indexOf("git/commits") && order.indexOf("git/commits") > order.indexOf("git/trees") && order.indexOf("git/trees") > first, order.join(" | "));
    assert.ok(order.lastIndexOf("contents/board.json") > order.indexOf("git/refs"));
    assert.equal(w.fake.state.board.claims.length, 1);
    assert.equal(w.fake.state.board.claims[0].holder, "session:a");
  });

  test("CL-11b 两个写入者同时在看板不存在时认领：Reference already exists 当作成功，两人都不出错", async () => {
    const w = world({ board: null });
    const [a, b] = await Promise.all([w.cli(claimArgs("shop", "session:a")), w.cli(claimArgs("cart", "session:b"))]);
    assert.deepEqual([a.code, b.code], [0, 0], a.err + b.err);
    assert.equal(w.fake.state.board.claims.length, 2);
  });

  test("CL-12 写入返回 403；写入返回 422 且信息不含 does not match：分别退出 1、错误类 permission、rule；不重试", async () => {
    const forbidden = world();
    forbidden.fake.fail("PUT contents/board.json", 403, "Forbidden");
    const first = await forbidden.cli(claimArgs("shop", "session:a"));
    assert.equal(first.code, 1);
    assert.equal(first.err.split("\n")[0], "permission");
    assert.equal(forbidden.fake.puts().length, 1);

    const rule = world();
    rule.fake.fail("PUT contents/board.json", 422, "Repository rule violations found");
    const second = await rule.cli(claimArgs("shop", "session:a"));
    assert.equal(second.code, 1);
    assert.equal(second.err.split("\n")[0], "rule");
    assert.equal(rule.fake.puts().length, 1);

    const mismatch = world();
    mismatch.fake.fail("PUT contents/board.json", 422, "board.json does not match abc");
    const third = await mismatch.cli(claimArgs("shop", "session:a"));
    assert.equal(third.code, 0, "422 且含 does not match 是冲突，重来后成功：" + third.err);
    assert.equal(mismatch.fake.puts().length, 2);

    const unreadable = world();
    unreadable.fake.failAlways("GET contents/board.json", 403, "Forbidden");
    assert.equal((await unreadable.cli(["list"])).err.split("\n")[0], "permission");
    const down = world();
    down.fake.fail("GET contents/board.json", 502, "Bad Gateway");
    const downResult = await down.cli(["list"]);
    assert.equal(downResult.code, 1);
    assert.equal(downResult.err.split("\n")[0], "unreachable");
  });

  test("CL-13 写入超时但重读看到 lastOp 等于本次操作编号：视为成功，只写了一次", async () => {
    const w = world();
    w.fake.timeoutAfterApply();
    const result = await w.cli(claimArgs("shop", "session:a"));
    assert.equal(result.code, 0, result.err);
    assert.equal(w.fake.puts().length, 1);
    assert.equal(w.fake.state.board.claims.length, 1);
    // 超时而且没有写进去：按冲突重来，最终只有一条
    const lost = world();
    lost.fake.fail("PUT contents/board.json", null);
    const again = await lost.cli(claimArgs("shop", "session:a"));
    assert.equal(again.code, 0, again.err);
    assert.equal(lost.fake.puts().length, 2);
    assert.equal(lost.fake.state.board.claims.length, 1);
  });

  test("CL-14 createBranch 返回 exists（看板之外有人建了同名分支）：释放这条，取下一个号", async () => {
    const w = world();
    w.fake.fail("POST git/refs", 422, "Reference already exists");
    const result = await w.cli(claimArgs("shop", "session:a"));
    assert.equal(result.code, 0, result.err);
    assert.equal(result.json().branch, "fix/shop-2");
    assert.equal(w.fake.state.board.claims.length, 1);
    assert.equal(w.fake.state.board.released.length, 1);
    assert.equal(w.fake.state.board.released[0].branch, "fix/shop-1");
    assert.equal(w.fake.state.board.seq["fix/shop"], 2);
  });

  test("CL-15 kind other：d1/2026-12-01-1 成功并计入名额；feature/x 退出 2", async () => {
    const w = world();
    const ok = await w.cli(["claim", "--kind", "other", "--branch", "d1/2026-12-01-1", "--holder", "session:a"]);
    assert.equal(ok.code, 0, ok.err);
    assert.equal(ok.json().branch, "d1/2026-12-01-1");
    assert.equal(w.fake.state.board.claims[0].kind, "other");
    const bad = await w.cli(["claim", "--kind", "other", "--branch", "feature/x", "--holder", "session:a"]);
    assert.equal(bad.code, 2);
    assert.equal((await w.cli(["count", "--json"])).json().used, 1);
    // 同一个 d1 分支再认领：被占
    assert.equal((await w.cli(["claim", "--kind", "other", "--branch", "d1/2026-12-01-1", "--holder", "session:b"])).code, 3);
  });

  test("CL-16 claim --kind fix --module foundation：得到 fix/foundation-3 并计入名额；--kind module --module foundation 退出 2，看板不变", async () => {
    const w = world({ remote: { "fix/foundation-2": sha("2") } });
    const fix = await w.cli(claimArgs("foundation", "session:a"));
    assert.equal(fix.code, 0, fix.err);
    assert.equal(fix.json().branch, "fix/foundation-3");
    assert.equal((await w.cli(["count", "--json"])).json().used, 1);
    const before = JSON.stringify(w.fake.state.board);
    const module = await w.cli(["claim", "--kind", "module", "--module", "foundation", "--holder", "session:b"]);
    assert.equal(module.code, 2);
    assert.equal(JSON.stringify(w.fake.state.board), before);
  });
});

describe("命令行：其余命令与用法", () => {
  test("kind module 的分支是 module/<id>，会话不建分支；cezar 持有者的返修认领不建分支", async () => {
    const w = world();
    const module = await w.cli(["claim", "--kind", "module", "--module", "shop", "--holder", "goal:b1", "--paths", "src/shop,docs/shop.md"]);
    assert.equal(module.json().branch, "module/shop");
    assert.deepEqual(w.fake.state.board.claims[0].paths, ["src/shop", "docs/shop.md"]);
    assert.equal(w.fake.state.remote.has("module/shop"), false);
    const cezar = await w.cli(claimArgs("cart", "cezar:proj/b1", ["--ref", "cezar:proj/b1:cart@abc:attempt-1"]));
    assert.equal(cezar.json().branch, "fix/cart-1");
    assert.equal(w.fake.state.remote.has("fix/cart-1"), false, "cezar: 的认领不建分支（Cezar 自己建）");
  });

  test("档位读不出：claim、count 退出 1，错误类 tier，看板不动", async () => {
    const w = world();
    const out = [];
    const err = [];
    const code = await main(claimArgs("shop", "session:a"), {
      io: w.io, readDelivery: async () => { throw new Error("no tier"); }, out: (t) => out.push(t), err: (t) => err.push(t),
    });
    assert.equal(code, 1);
    assert.equal(err.join("").split("\n")[0], "tier");
    assert.deepEqual(w.fake.writes(), []);
  });

  test("用法错：缺参数、未知命令、未知参数、非法持有者、非法板块、重复参数都退出 2，看板没有请求", async () => {
    const w = world();
    const bad = [
      [], ["nope"], ["claim", "--kind", "fix", "--module", "shop"], ["claim", "--kind", "fix", "--module", "Shop", "--holder", "session:a"],
      ["claim", "--kind", "fix", "--module", "shop", "--holder", "someone"], ["claim", "--kind", "fix", "--module", "shop", "--holder", "session:a", "--x", "1"],
      ["claim", "--kind", "fix", "--module", "shop", "--module", "cart", "--holder", "session:a"], ["claim", "--kind", "other", "--holder", "session:a"],
      ["claim", "--kind", "fix", "--module", "shop", "--holder", "session:a", "--lease-min", "0"], ["lock-merge", "--base", "dev", "--pr", "1", "--holder", "a", "--head", sha("1")],
      ["lock-merge", "--base", "main", "--pr", "1", "--holder", "a", "--head", "abc"], ["release"], ["check-lock", "--base", "main"],
    ];
    for (const argv of bad) assert.equal((await w.cli(argv)).code, 2, JSON.stringify(argv));
    assert.deepEqual(w.fake.requests, []);
  });

  test("heartbeat 只在剩余租期不到一半时才写入；过期的认领 release 之后名额放出", async () => {
    const w = world();
    const claimed = await w.cli(claimArgs("shop", "session:a"));
    const id = claimed.json().claimId;
    const puts = () => w.fake.puts().length;
    const before = puts();
    const early = await w.cli(["heartbeat", "--id", id], { now: at(60) });
    assert.equal(early.code, 0);
    assert.equal(early.json().renewed, false);
    assert.equal(puts(), before, "剩余 300 分钟，不写");
    const late = await w.cli(["heartbeat", "--id", id], { now: at(200) });
    assert.equal(late.json().renewed, true);
    assert.equal(w.fake.state.board.claims[0].expiresAt, at(560));
    assert.equal((await w.cli(["heartbeat", "--id", "c-nope"])).code, 1);
    const released = await w.cli(["release", "--id", id, "--reason", "merged"]);
    assert.equal(released.json().released, true);
    assert.equal(w.fake.state.board.claims.length, 0);
    assert.equal(w.fake.state.board.released[0].reason, "merged");
    const again = await w.cli(["release", "--id", id]);
    assert.equal(again.code, 0);
    assert.equal(again.json().released, false);
  });

  test("看板被改坏：格式不对退出 1，错误类 format；claim 不会覆盖它", async () => {
    const w = world();
    w.fake.state.board.claims = "oops";
    const result = await w.cli(claimArgs("shop", "session:a"));
    assert.equal(result.code, 1);
    assert.equal(result.err.split("\n")[0], "format");
    assert.deepEqual(w.fake.puts(), []);
  });
});

describe("纯函数", () => {
  const claim = (board, req, now = T0, opts = {}) => decideClaim(board, { kind: "fix", holder: "session:a", ...req }, now, { newId: () => "c-fixed", ...opts });

  test("decideClaim 不改入参；同板块有别人的认领：未过期 held，过期 stale；过期的也占名额", () => {
    const board = boardWith([{ module: "shop" }, { module: "old", expiresAt: at(-1) }]);
    const frozen = JSON.stringify(board);
    assert.equal(claim(board, { module: "shop", holder: "session:b" }).code, "held");
    assert.equal(claim(board, { module: "old", holder: "session:b" }).code, "stale");
    assert.equal(claim(board, { module: "cart" }, T0, { cap: 2 }).code, "cap", "2 条（含过期）已满 2");
    assert.equal(claim(board, { module: "cart" }, T0, { cap: 3 }).ok, true);
    assert.equal(JSON.stringify(board), frozen);
  });

  test("fix 序号：取看板 seq 与远端已有号的较大者加一，远端 >= 100000 的时间戳序号不参与", () => {
    const board = emptyBoard();
    board.seq["fix/shop"] = 4;
    assert.equal(claim(board, { module: "shop" }, T0, { remoteNumbers: [2, 3] }).claim.branch, "fix/shop-5");
    assert.equal(claim(board, { module: "shop" }, T0, { remoteNumbers: [9, 2612131530] }).claim.branch, "fix/shop-10");
    assert.equal(claim(board, { module: "shop" }, T0, { remoteNumbers: [100000] }).claim.branch, "fix/shop-5");
    assert.equal(claim(board, { module: "shop" }).board.seq["fix/shop"], 5);
    assert.equal(board.seq["fix/shop"], 4);
  });

  test("保留字 foundation 只能配 fix；kind other 的分支名按白名单", () => {
    assert.equal(claim(emptyBoard(), { kind: "module", module: "foundation" }).code, "usage");
    assert.equal(claim(emptyBoard(), { module: "foundation" }).claim.branch, "fix/foundation-1");
    for (const branch of ["d1/x", "skin/dark", "approval/pr-12", "sync/main", "report/2026-12-14"]) assert.equal(claim(emptyBoard(), { kind: "other", branch }).ok, true, branch);
    for (const branch of ["feature/x", "d1/", "d1/../x", "integration", "module/shop"]) assert.equal(claim(emptyBoard(), { kind: "other", branch }).code, "usage", branch);
  });

  test("同一 ref 被另一个板块或类别复用：用法错，不拿回别人的认领", () => {
    const made = claim(emptyBoard(), { module: "shop", ref: "r1" });
    assert.equal(claim(made.board, { module: "cart", ref: "r1" }).code, "usage");
    assert.equal(claim(made.board, { kind: "module", module: "shop", ref: "r1" }).code, "usage");
    assert.equal(claim(made.board, { module: "shop", ref: "r1" }).reused, true);
  });

  test("release、heartbeat、锁的纯函数", () => {
    const board = boardWith([{ module: "shop" }]);
    const released = decideRelease(board, "c-000000000001", at(3), "merged");
    assert.equal(released.board.claims.length, 0);
    assert.equal(released.board.released[0].releasedAt, at(3));
    assert.equal(board.claims.length, 1);
    assert.equal(decideRelease(released.board, "c-000000000001", at(4)).already, true);
    let many = emptyBoard();
    for (let i = 0; i < 105; i++) many.released.push({ id: "r" + i });
    many = decideRelease(boardWith([{ module: "x" }], { released: many.released }), "c-000000000001", at(1), "x").board;
    assert.equal(many.released.length, 100, "released 只留最近 100 条");
    assert.equal(decideHeartbeat(board, "c-nope", T0).code, "missing");

    const base = emptyBoard();
    const one = decideLock(base, "main", { pr: 5, holder: "m1", headSha: sha("1") }, T0, { newToken: () => "t1" });
    assert.equal(one.token, "t1");
    assert.equal(decideLock(one.board, "main", { pr: 6, holder: "m2", headSha: sha("2") }, at(5)).code, "busy");
    const reentered = decideLock(one.board, "main", { pr: 5, holder: "m1", headSha: sha("1") }, at(5), { newToken: () => "t2" });
    assert.equal(reentered.token, "t2");
    assert.equal(checkLock(reentered.board, "main", "t1", at(6)), false, "重入换了新 token，旧的失效");
    assert.equal(checkLock(reentered.board, "main", "t2", at(6)), true);
    assert.equal(checkLock(reentered.board, "main", "t2", at(16)), false, "过了 10 分钟");
    assert.equal(decideUnlock(reentered.board, "main", "t1").changed, false);
    assert.equal(decideUnlock(reentered.board, "main", "t2").board.mergeLocks.main, null);
    assert.equal(decideLock(base, "release", { pr: 1, holder: "m", headSha: sha("1") }, T0).code, "usage");
  });

  test("countWriters：cezarActive 给了取 max(cezarActive, cezar 认领) + 其余；没给就全数；stale 是过期没释放的", () => {
    const board = boardWith([
      { module: "a", holder: "cezar:p/b1", ref: "r1" }, { module: "b", holder: "session:x" }, { module: "c", holder: "cezar:other/b1", ref: "r3", expiresAt: at(-5) },
    ]);
    assert.deepEqual(countWriters(board, T0, { project: "p" }), { used: 3, cap: 3, stale: 1 });
    assert.equal(countWriters(board, T0, { project: "p", cezarActive: 0 }).used, 3);
    assert.equal(countWriters(board, T0, { project: "p", cezarActive: 4 }).used, 6, "别的批次、驾驶舱手动返修也占名额：max(4, 1) + 2");
    assert.equal(countWriters(board, T0, { project: "p", cezarActive: 1, cap: 1 }).cap, 1);
  });

  test("effectiveCap：极简档 1；其余默认 3，环境变量可在 1 到 5 之间调，超过 5 按 5", () => {
    assert.equal(effectiveCap("minimal", {}), 1);
    assert.equal(effectiveCap("minimal", { CLAIM_MAX_WRITERS: "3" }), 1);
    for (const [value, want] of [[undefined, 3], ["1", 1], ["2", 2], ["3", 3], ["4", 4], ["5", 5], ["9", 5], ["0", 3], ["x", 3], ["2.5", 3], ["", 3], ["-1", 3]]) {
      assert.equal(effectiveCap("standard", { CLAIM_MAX_WRITERS: value }), want, String(value));
    }
    assert.equal(effectiveCap("high", {}), 3);
  });

  test("validateBoard：认得空看板，拒绝缺字段、重复编号和坏时间", () => {
    assert.doesNotThrow(() => validateBoard(emptyBoard()));
    for (const mutate of [(b) => { b.version = 2; }, (b) => { b.claims = {}; }, (b) => { b.seq.x = -1; }, (b) => { b.mergeLocks.main = { token: 1 }; },
      (b) => { b.claims = [boardWith([{ module: "a" }]).claims[0], boardWith([{ module: "b" }]).claims[0]]; }, (b) => { b.claims = [{ id: "c" }]; }]) {
      const board = emptyBoard();
      mutate(board);
      assert.throws(() => validateBoard(board), /board.json/);
    }
  });
});
