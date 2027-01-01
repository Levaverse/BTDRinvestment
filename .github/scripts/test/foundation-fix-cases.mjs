// foundation-fix.mjs：云端地基返修在服务器上按 foundation-delivery.yaml 走图。读图用真文件；走图、准备用注入的假 io（假 git、gh、bash、命令行），
// 不起子进程、不碰文件系统。数据虚构。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { AGENT_ARGS, GRAPH_FILE, NOTICE_LOST, fill, main, parseArgs, parseGraph, prepare, runFix, walk, worktreesOf } from "../../../.ai/bin/foundation-fix.mjs";

const read = (name) => readFileSync(new URL("../../../.ai/cezar/workflows/" + name, import.meta.url), "utf8");
const GRAPH_TEXT = read("foundation-delivery.yaml");
const ROOT = "/srv/projects/demo";
const FIX = "/home/agent/cezar-fix/demo/stage-0";
const CARD = "这是对已有地基 PR（分支 stage-0）的返修，不是重做：只做 local/e1b/gaps.md 里列出的条目。";
const norm = (p) => String(p).replace(/\\/g, "/").replace(/^[A-Za-z]:/, "");

// 假世界。script：每类命令依次的退出码（用完了就取最后一个）；worktrees：git worktree list 的条目。
function world(o = {}) {
  const files = new Map(Object.entries({ [ROOT + "/.ai/executor"]: "cloud\n", [ROOT + "/" + GRAPH_FILE]: GRAPH_TEXT, ...(o.files ?? {}) }));
  const calls = [];
  const said = [];
  const copies = [];
  const seq = {};
  const next = (key, fallback = 0) => {
    const list = o.script?.[key];
    if (!list) return fallback;
    const k = seq[key] ?? 0;
    seq[key] = k + 1;
    return list[Math.min(k, list.length - 1)];
  };
  const res = (status, stdout = "") => ({ status, stdout, stderr: status ? "失败了" : "", error: null, signal: null });
  let uuids = 0;
  const io = {
    root: ROOT, home: "/home/agent", env: { PATH: "/usr/bin" },
    now: () => "2026-12-28T12:00:00.000Z",
    uuid: () => "00000000-0000-4000-8000-00000000000" + (uuids += 1),
    say: (line) => said.push(line),
    read: (p) => files.get(norm(p)) ?? null,
    write: (p, text) => files.set(norm(p), text),
    exists: (p) => [...files.keys()].some((k) => k === norm(p) || k.startsWith(norm(p) + "/")),
    mkdir: () => {},
    copyDir: (from, to) => copies.push([norm(from), norm(to)]),
    copyPrivate: (from, to) => {
      copies.push([norm(from), norm(to)]);
      files.set(norm(to), files.get(norm(from)));
    },
    spawn(command, args, opts = {}) {
      calls.push({ command, args, cwd: opts.cwd && norm(opts.cwd), env: opts.env, input: opts.input });
      const line = args.join(" ");
      if (command === "bash") {
        const cmd = args[1];
        if (cmd.includes("delivery.sh mode foundation blocked")) { files.set(FIX + "/.git-mode", "blocked\n"); return res(0, "blocked\n"); }
        if (cmd.includes("delivery.sh mode foundation needs-human")) { files.set(FIX + "/.git-mode", "needs-human\n"); return res(0, "needs-human\n"); }
        if (cmd.includes("pnpm verify")) return res(next("verify"), "verify 输出");
        if (cmd.includes("review-run.mjs review")) return res(next("review"), "VERDICT");
        if (cmd.includes("review-run.mjs repro")) return res(next("repro"));
        if (cmd.includes("review-run.mjs arbitrate")) return res(next("arbitrate"));
        if (cmd.includes("delivery.sh notify")) return res(next("notify"));
        if (cmd.includes("judge.mjs round")) return res(next("round"));
        if (cmd.includes("delivery.sh pr foundation")) return res(next("pr"), o.prNumber ?? "42");
        if (cmd.includes("judge.mjs next")) return res(next("judge"));
        return res(next("check"));
      }
      if (command === "git") {
        if (line === "fetch --no-tags origin +refs/heads/main:refs/remotes/origin/main +refs/heads/stage-0:refs/remotes/origin/stage-0") return res(next("fetch"));
        if (line === "worktree list --porcelain") return res(0, (o.worktrees ?? []).map((w) => "worktree " + w.path + "\nHEAD " + "1".repeat(40) + "\nbranch " + w.branch + "\n").join("\n"));
        if (args[0] === "-C" && args[2] === "status") return res(0, o.dirty?.[args[1]] ?? "");
        if (line === "rev-parse -q --verify refs/heads/stage-0") return res(o.localStage0 ? 0 : 1);
        if (line === "merge-base --is-ancestor refs/heads/stage-0 refs/remotes/origin/stage-0") return res(o.localAhead ? 1 : 0);
        if (args[0] === "-C" && args[2] === "branch" && args[3] === "--show-current") return res(0, "stage-0\n");
        if (args[0] === "-C" && args[2] === "rev-parse") return res(0, ".git-mode\n");
        if (args[0] === "-C" && args[2] === "log") return res(0, "abc1234 地基 5/5：runner 与手册\n");
        if (args[0] === "diff") return res(next("diff", 1));
        return res(0);
      }
      if (command === "gh") {
        if (args[1] === "list") return res(0, o.prs ?? "42\n");
        if (args[1] === "create") return res(0, "https://github.com/example/demo/pull/43\n");
      }
      if (command === "claude" || command === "codex") return res(next("agent"));
      return res(0);
    },
  };
  return { io, files, calls, said, copies, bashCommands: () => calls.filter((c) => c.command === "bash").map((c) => c.args[1]) };
}

// 准备好的返修工作树（card.md、state.json 都在）
const prepared = (o = {}) => world({
  ...o,
  files: { [FIX + "/local/foundation-fix/card.md"]: CARD + "\n", [FIX + "/local/foundation-fix/state.json"]: JSON.stringify({ schema: 1, project: "demo", sessions: {}, loops: {}, trail: [] }), ...(o.files ?? {}) },
});
const trailOf = (w) => JSON.parse(w.files.get(FIX + "/local/foundation-fix/state.json")).trail.map((t) => t.node + (t.outcome ? "." + t.outcome : ""));

describe("读图", () => {
  test("FF-01 真的 foundation-delivery.yaml：节点和连线都读得出，implement 与 fix 的提示词原文、fix 续用 implement 的会话、审查命令", () => {
    const graph = parseGraph(GRAPH_TEXT);
    assert.equal(graph.nodes.size, (GRAPH_TEXT.match(/^ {2}- id: /gm) ?? []).length);
    assert.equal(graph.edges.length, (GRAPH_TEXT.match(/^ {2}- \{ from: /gm) ?? []).length);
    const implement = graph.nodes.get("implement");
    assert.ok(implement.prompt.startsWith("{{task}}\n\nImplement only stage-0."), implement.prompt);
    assert.equal(graph.nodes.get("fix").session.continue, "implement");
    assert.match(graph.nodes.get("review").command, /^node \.ai\/bin\/review-run\.mjs review --local-commit --author [a-z]+$/);
    assert.deepEqual(graph.nodes.get("review_changes").condition, { kind: "output", ref: "review.exitCode", op: "equals", value: 10 });
    assert.equal(graph.nodes.get("retry").max, 2);
    assert.deepEqual([graph.nodes.get("ok").status, graph.nodes.get("blocked").status], ["success", "failed"]);
    for (const node of graph.nodes.values()) if (node.type === "agent") assert.ok(AGENT_ARGS[node.runner], node.id + " 的 runner 有对应的命令行参数");
  });
  test("FF-02 另外三张图也读得懂（读法没有只为一张图凑）；读不懂的行、指向不存在节点的连线直接报错", () => {
    for (const name of ["module-delivery.yaml", "smoke.yaml", "final-report.yaml"]) assert.ok(parseGraph(read(name)).nodes.has("start"), name);
    const smoke = parseGraph(read("smoke.yaml"));
    assert.deepEqual(smoke.nodes.get("mark"), { id: "mark", type: "check", command: "bash .ai/bin/smoke.sh mark '{{nodes.pr.number}}'" }, "一行写完的节点");
    assert.deepEqual([smoke.nodes.get("retry").max, smoke.nodes.get("ok").status], [2, "success"]);
    assert.throws(() => parseGraph("nodes:\n  - id: \"start\"\n    type: \"start\"\n  oops\nedges:\n"), /读不懂的节点行/);
    assert.throws(() => parseGraph("nodes:\n  - id: \"start\"\n    type: \"start\"\nedges:\n  - { from: start, to: nowhere }\n"), /不存在的节点/);
    assert.throws(() => parseGraph("nodes:\n  - type: \"start\"\nedges:\n"), /以 id 开头/);
  });
  test("FF-03 占位符：{{task}} 换成任务卡，{{nodes.<节点>.output|exitCode|number}} 换成那一步的结果，别的换成空", () => {
    const ctx = { task: "卡", results: { verify: { output: "红了", exitCode: 1 }, pr: { number: 42 } } };
    assert.equal(fill("{{task}} / {{nodes.verify.output}} / {{nodes.verify.exitCode}} / {{nodes.pr.number}} / {{params.base}} / {{nodes.none.output}}", ctx), "卡 / 红了 / 1 / 42 /  / ");
  });
});

describe("走图", () => {
  test("FF-04 一路顺利：写代码 → 检查 → 提交 → 审查通过 → 校验 → 收起草稿 → 推送 → 推回 stage-0（本来就在 stage-0 上，什么也不做）→ 找到已有 PR #42 → 交接正文 → 交回执 → 通知；子进程的 PATH 带 ~/.local/bin；环境带 stage-0 与 main", () => {
    const w = prepared();
    assert.equal(runFix(w.io, {}), 0);
    assert.deepEqual(trailOf(w), ["start", "scope.pass", "implement.done", "verify.pass", "commit.done", "review.pass", "validate.pass", "disarm.pass", "push.done", "land.pass", "pr.pass",
      "handoff.pass", "reviewed.true", "submit_review.pass", "notify.pass", "ok"]);
    const agent = w.calls.find((c) => c.command === "claude");
    assert.ok(agent.input.startsWith(CARD + "\n\nImplement only stage-0."), "提示词是任务卡加 implement 节点的原文");
    assert.deepEqual(agent.args.slice(-2), ["--session-id", "00000000-0000-4000-8000-000000000001"]);
    assert.equal(agent.cwd, FIX);
    assert.deepEqual([agent.env.CEZ_BRANCH, agent.env.CEZ_BASE, agent.env.CEZ_PROJECT_ID], ["stage-0", "main", "demo"]);
    assert.match(agent.env.CEZ_RUN_ID, /^fix-[a-z0-9]+$/);
    assert.ok(w.bashCommands().includes("bash .ai/bin/delivery.sh body foundation '42' handoff"));
    assert.ok(w.bashCommands().includes("node .ai/bin/review-run.mjs submit-local '42'"));
    assert.ok(w.calls.some((c) => c.command === "git" && c.args.join(" ") === "push origin HEAD:refs/heads/stage-0"), "推送只推 stage-0，不强推");
    assert.ok(!w.calls.some((c) => c.command === "gh" && c.args[1] === "create"), "PR 由 delivery.sh pr 找，走图的脚本自己不开");
    assert.ok(w.bashCommands().includes("bash .ai/bin/delivery.sh land foundation") && w.bashCommands().includes("bash .ai/bin/delivery.sh pr foundation"));
    assert.equal(agent.env.PATH, "/home/agent/.local/bin:/usr/bin", "非登录的 SSH 会话里也找得到 ~/.local/bin 下的 pnpm、codex");
    assert.ok(w.files.has(FIX + "/local/foundation-fix/003-implement.log"), "每一步的输出存进 local/foundation-fix/");
  });
  test("FF-05 审查要改（10）→ 宏观判断（继续修）→ 复现成功 → 经 review_round（循环节点，不占 retry 的次数）返修，续用 implement 的会话（--resume），提示词带上一次检查的输出 → 再审通过 → 交接", () => {
    const w = prepared({ script: { review: [10, 0], repro: [0] } });
    assert.equal(runFix(w.io, {}), 0);
    const trail = trailOf(w);
    assert.deepEqual(trail.slice(5, 14), ["review.fail", "review_changes.true", "judge_round.pass", "repro_check.pass", "review_round.repeat", "fix.done", "verify.pass", "commit.done", "review.pass"]);
    assert.ok(!trail.some((step) => step.startsWith("retry.")));
    const agents = w.calls.filter((c) => c.command === "claude");
    assert.equal(agents.length, 2);
    assert.deepEqual(agents[1].args.slice(-2), ["--resume", agents[0].args.at(-1)]);
    assert.ok(agents[1].input.includes("Fix local verification or the last foundation review.") && agents[1].input.includes("Verification: verify 输出"));
  });
  test("FF-06 审查要你决定（11）→ 先判断，判断让停（11）→ 写人工单、收起草稿、提交、推送、PR 正文、提醒 → 失败的终点；交付模式是 needs-human → 退出 10", () => {
    const w = prepared({ script: { review: [11], judge: [11] } });
    assert.equal(main(["run"], w.io), 10);
    assert.deepEqual(trailOf(w).slice(5), ["review.fail", "review_changes.false", "review_human.true", "judge_next.fail", "next_wait.false", "next_move_on.false", "prepare_human.pass", "writeup.done", "failure_disarm.pass", "failure_commit.done",
      "failure_validate.pass", "failure_push.done", "failure_land.pass", "failure_pr.pass", "failure_body.pass", "alert.pass", "blocked"]);
    assert.ok(w.calls.filter((c) => c.command === "claude")[1].input.includes("Mode:  needs-human"), "写说明的提示词带交付模式");
    assert.match(w.said.at(-1), /要你决定/);
  });
  test("FF-12 驾驶舱外发不出提醒（转发脚本读不到通知配置）：交接仍算成功（退出 0），记“提醒没发出”并在结束时说出来；受阻那条路照样走到受阻", () => {
    const w = prepared({ script: { notify: [1] } });
    assert.equal(main(["run"], w.io), 0);
    assert.ok(trailOf(w).includes("notify.pass") && trailOf(w).at(-1) === "ok");
    assert.ok(w.said.includes("notify → pass（提醒没发出）"));
    assert.ok(w.said.includes(NOTICE_LOST));
    assert.match(w.said.at(-1), /交接完成/);
    assert.equal(JSON.parse(w.files.get(FIX + "/local/foundation-fix/state.json")).notices.length, 1);
    const sent = prepared({ script: {} });
    assert.equal(main(["run"], sent.io), 0);
    assert.ok(!sent.said.includes(NOTICE_LOST), "发出去了就不说");
    const stuck = prepared({ script: { verify: [1], notify: [1], judge: [11] } });
    assert.equal(main(["run"], stuck.io), 10);
    assert.ok(trailOf(stuck).includes("alert.pass") && trailOf(stuck).at(-1) === "blocked");
  });
  test("FF-07 本地检查一直不过：返修两次后用尽（失败熔断）→ 判断换个修法再修一轮 → 还是不过 → 判断停下问你 → 退出 10；判断出错也停下问你；走不下去、节点类型不认识时报错停下", () => {
    const w = prepared({ script: { verify: [1], judge: [0, 11] } });
    assert.equal(runFix(w.io, {}), 10);
    const trail = trailOf(w);
    assert.equal(trail.filter((t) => t === "fix.done").length, 3, "熔断之后判断让再修一轮");
    assert.equal(trail.filter((t) => t === "retry.exhausted").length, 2);
    assert.equal(trail[trail.indexOf("judge_next.pass") + 1], "judge_retry.repeat", "换个修法经循环节点 judge_retry 回 fix");
    assert.ok(trail.includes("judge_next.pass") && trail.includes("prepare_human.pass") && !trail.includes("prepare_blocked.pass") && trail.at(-1) === "blocked");
    const broke = prepared({ script: { verify: [1], judge: [20] } });
    assert.equal(runFix(broke.io, {}), 10);
    assert.ok(trailOf(broke).includes("next_move_on.false") && trailOf(broke).includes("prepare_human.pass"));
    const broken = { nodes: new Map([["start", { id: "start", type: "start" }], ["x", { id: "x", type: "weird" }]]), edges: [{ from: "start", to: "x" }] };
    assert.throws(() => walk(broken, { io: w.io, state: { sessions: {}, loops: {}, trail: [] }, results: {} }), /类型不认识/);
  });
  test("FF-13 返修中第 2 次审查要求修改，判断先往前走（10）→ 记一笔提交 → 校验、推送、交接正文 → 没有批准回执，不交回执，直接通知 → 交接成功", () => {
    const w = prepared({ script: { review: [10], repro: [0], round: [0, 10] } });
    assert.equal(runFix(w.io, {}), 0);
    const trail = trailOf(w);
    const at = trail.indexOf("round_move_on.true");
    assert.ok(at > 0, trail.join(" "));
    assert.deepEqual(trail.slice(at, at + 10), ["round_move_on.true", "move_on_note.done", "validate.pass", "disarm.pass", "push.done", "land.pass", "pr.pass", "handoff.pass", "reviewed.false", "notify.pass"]);
    assert.ok(!w.bashCommands().some((c) => c.includes("submit-local")), "审查没通过，没有回执可交");
    assert.ok(w.calls.some((c) => c.command === "git" && c.args.includes("docs: record the AI decision")), "先往前走的那一笔记录单独提交");
  });
  test("FF-14 失败熔断后判断等一等再试（3）→ 睡十分钟 → 重新跑本地检查，过了就照常交接", () => {
    const w = prepared({ script: { verify: [1, 1, 1, 0], judge: [3] } });
    assert.equal(runFix(w.io, {}), 0);
    const trail = trailOf(w);
    assert.ok(trail.includes("next_wait.true") && trail.includes("judge_pause.pass") && trail.at(-1) === "ok");
    assert.ok(w.bashCommands().includes("sleep 600"));
    assert.equal(trail[trail.indexOf("judge_pause.pass") + 1], "verify.pass");
    assert.equal(trail[trail.indexOf("next_wait.true") + 1], "judge_wait.repeat", "等一等再试经循环节点 judge_wait");
  });
  test("FF-08 --from：从某个节点接着走（例如人工修好之后从 verify 起）；没准备过就运行 → 退出 2", () => {
    const w = prepared();
    assert.equal(runFix(w.io, { from: "verify" }), 0);
    assert.equal(trailOf(w)[0], "verify.pass");
    assert.ok(!w.calls.some((c) => c.command === "claude"), "没有再写代码");
    const none = world();
    assert.equal(main(["run"], none.io), 2);
    assert.match(none.said.at(-1), /先运行 prepare/);
  });
});

describe("准备", () => {
  const OLD = ROOT + "/.ai/cezar/worktrees/run-1";
  test("FF-09 占着 stage-0 的旧工作树：先备份它的 local/ 到 ~/cezar-archive/<项目名>/stage-0-<时间>/，再删掉；建返修工作树对到 origin/stage-0；复制环境文件；存任务卡", () => {
    const w = world({
      worktrees: [{ path: ROOT, branch: "refs/heads/main" }, { path: OLD, branch: "refs/heads/stage-0" }],
      localStage0: true,
      files: { "/tmp/card.md": CARD, [OLD + "/local/review/stage-0/r1/result.md"]: "x", "/home/agent/secrets/demo.env.local": "A=1\n" },
    });
    assert.equal(main(["prepare", "--card", "/tmp/card.md"], w.io), 0, w.said.join("\n"));
    assert.deepEqual(w.copies[0], [OLD + "/local", "/home/agent/cezar-archive/demo/stage-0-20261228T120000Z/local"]);
    const git = w.calls.filter((c) => c.command === "git").map((c) => c.args.join(" "));
    assert.ok(git.indexOf("worktree remove --force " + OLD) > 0);
    assert.ok(git.includes("worktree add -B stage-0 " + FIX + " refs/remotes/origin/stage-0") || git.some((l) => norm(l) === "worktree add -B stage-0 " + FIX + " refs/remotes/origin/stage-0"), git.join("\n"));
    assert.equal(w.files.get(FIX + "/.env.local"), "A=1\n");
    assert.equal(w.files.get(FIX + "/local/foundation-fix/card.md"), CARD);
    assert.deepEqual(JSON.parse(w.files.get(FIX + "/local/foundation-fix/state.json")).trail, []);
    assert.match(w.said.at(-1), /下一步：node \.ai\/bin\/foundation-fix\.mjs run/);
  });
  test("FF-10 停下、什么也不删：旧工作树有没提交的改动；本地 stage-0 有远端没有的提交；返修工作树已在；放进 .ai/cezar/ 里；origin 上没有 stage-0；不是云端版；没给任务卡", () => {
    const base = { worktrees: [{ path: OLD, branch: "refs/heads/stage-0" }], files: { "/tmp/card.md": CARD } };
    const cases = [
      [{ ...base, dirty: { [OLD]: " M src/a.ts\n" } }, [], /没提交的已跟踪改动/],
      [{ files: { "/tmp/card.md": CARD }, localStage0: true, localAhead: true }, [], /远端没有的提交/],
      [{ files: { "/tmp/card.md": CARD, [FIX + "/README.md"]: "x" } }, [], /已经在了/],
      [{ files: { "/tmp/card.md": CARD } }, ["--dir", ROOT + "/.ai/cezar/worktrees/fix"], /不能放在 \.ai\/cezar\//],
      [{ files: { "/tmp/card.md": CARD }, script: { fetch: [1] } }, [], /第一次交付地基照常在驾驶舱提交/],
      [{ files: { "/tmp/card.md": CARD, [ROOT + "/.ai/executor"]: "local\n" } }, [], /只属于云端版/],
      [{}, [], /要 --card/],
    ];
    for (const [o, extra, message] of cases) {
      const w = world(o);
      const argv = o.files?.["/tmp/card.md"] ? ["prepare", "--card", "/tmp/card.md", ...extra] : ["prepare", ...extra];
      assert.equal(main(argv, w.io), 2, String(message));
      assert.match(w.said.at(-1), message);
      assert.ok(!w.calls.some((c) => c.command === "git" && ["remove", "add"].includes(c.args[1])), "没有删、没有建工作树：" + message);
    }
  });
  test("FF-11 工作树列表与参数", () => {
    assert.deepEqual(worktreesOf("worktree /a\nHEAD 1\nbranch refs/heads/main\n\nworktree /b\nHEAD 2\ndetached\n"), [{ path: "/a", branch: "refs/heads/main" }, { path: "/b", branch: null }]);
    assert.deepEqual(parseArgs(["run", "--from", "verify", "--dir", "/x"]), { cmd: "run", from: "verify", dir: "/x" });
    for (const argv of [[], ["go"], ["run", "--card", "a"], ["prepare", "--from", "x"], ["status", "--dir"], ["run", "--oops", "1"]]) assert.throws(() => parseArgs(argv), argv.join(" "));
  });
});
