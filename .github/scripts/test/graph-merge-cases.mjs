// 云端图里的合并入口（M6A 2.6 阶段 3）：module-delivery.yaml 的 merge 节点经 trusted-run.sh 调 merge-pr.sh，退出码 5、6 各接一条边；
// final-report.yaml 在报告 PR 开好之后等检查、经同一个合并命令合并，没能合并时回到原来的 notify。
// 图只有节点与边的文字，这里按文字解析（不依赖 YAML 库）并按退出码走一遍 if 节点，看停在哪个节点。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const read = (name) => readFileSync(fileURLToPath(new URL("../../../.ai/cezar/workflows/" + name, import.meta.url)), "utf8");

// → { nodes: Map(id → { type, command, condition, max }), edges: [{ from, to }] }
function parse(text) {
  const nodes = new Map();
  let current = null;
  const edges = [];
  for (const line of text.split("\n")) {
    const id = /^ {2}- id: "([^"]+)"/.exec(line);
    if (id) {
      current = { id: id[1] };
      nodes.set(current.id, current);
      continue;
    }
    const field = /^ {4}(type|command|max|condition): (.*)$/.exec(line);
    if (field && current) {
      const [, key, rest] = field;
      if (key === "condition") current.condition = JSON.parse(rest);
      else if (key === "max") current.max = Number(rest);
      else current[key] = JSON.parse(rest);
      continue;
    }
    const edge = /^ {2}- \{ from: ([a-z_]+(?:\.[a-z_]+)?), to: ([a-z_]+) \}/.exec(line);
    if (edge) edges.push({ from: edge[1], to: edge[2] });
  }
  return { nodes, edges };
}

const edgesFrom = (graph, from) => graph.edges.filter((edge) => edge.from === from).map((edge) => edge.to);

// 从某个端口出发，按 merge 的退出码走 if 节点，直到不是 if 节点为止
function route(graph, port, exitCode) {
  let at = port;
  for (let step = 0; step < 20; step += 1) {
    const targets = edgesFrom(graph, at);
    assert.equal(targets.length, 1, at + " 只有一条出边：" + targets.join(","));
    const node = graph.nodes.get(targets[0]);
    assert.ok(node, "没有节点 " + targets[0]);
    if (node.type !== "if") return node.id;
    at = node.id + (exitCode === node.condition.value ? ".true" : ".false");
  }
  throw new Error("走不出去：" + port);
}

describe("module-delivery.yaml 的合并节点", () => {
  const text = read("module-delivery.yaml");
  const graph = parse(text);
  const merge = graph.nodes.get("merge");

  test("merge 节点从 origin/main 取 trusted-run.sh 运行 merge-pr.sh，不运行任务工作树里的脚本，命令里没有 automerge.sh；引导脚本每次用 mktemp 建独立临时文件、用后删除，不再写固定路径", () => {
    assert.match(merge.command, /trusted-run\.sh/);
    assert.match(merge.command, /merge-pr\.sh/);
    assert.doesNotMatch(merge.command, /automerge\.sh/);
    assert.match(merge.command, /git fetch -q origin main/);
    assert.match(merge.command, /git show origin\/main:\.ai\/bin\/trusted-run\.sh/);
    assert.match(merge.command, /\{\{nodes\.pr\.number\}\}/);
    assert.match(merge.command, /f=\$\(mktemp "\$\(git rev-parse --git-common-dir\)\/m6a-trusted-run-XXXXXX"\)/);
    assert.match(merge.command, /rm -f -- "\$f"/);
    assert.doesNotMatch(merge.command, /--git-path|m6a-trusted-run\.sh/, "不再用固定文件名");
    assert.match(merge.command, /exit \$rc/, "退出码原样透传（3、5、6 靠它分流）");
    // 整个文件里 automerge.sh 只剩 disarm 节点（把 PR 转回草稿，不是合并）
    const uses = text.split("\n").filter((line) => line.includes("automerge.sh"));
    assert.deepEqual(uses, ['    command: "bash .ai/bin/automerge.sh --disarm"']);
  });

  test("merge.fail 按退出码分流：3 → requeue，5 → merge_retry，6 → 写停因码（park_other）再进 prepare_human，1（及别的）→ prepare_blocked", () => {
    assert.equal(route(graph, "merge.fail", 3), "requeue");
    assert.equal(route(graph, "merge.fail", 5), "merge_retry");
    assert.equal(route(graph, "merge.fail", 6), "park_other");
    assert.equal(route(graph, "merge.fail", 1), "prepare_blocked");
    assert.equal(route(graph, "merge.fail", 2), "prepare_blocked");
    assert.deepEqual(edgesFrom(graph, "merge.pass"), ["wait_merged"]);
  });

  test("等待回路：merge_retry 最多 20 次、每次 sleep 60 再回到 merge；等满以搁置结束（prepare_human）；三个新节点没有任何边通向 retry", () => {
    assert.equal(graph.nodes.get("merge_retry").max, 20);
    assert.equal(graph.nodes.get("merge_pause").command, "sleep 60");
    assert.deepEqual(edgesFrom(graph, "merge_retry.repeat"), ["merge_pause"]);
    assert.deepEqual(edgesFrom(graph, "merge_retry.exhausted"), ["park_other"]);
    assert.deepEqual(edgesFrom(graph, "merge_pause.pass"), ["merge"]);
    assert.deepEqual(edgesFrom(graph, "merge_pause.fail"), ["merge"]);
    for (const id of ["merge_wait", "merge_human", "merge_retry", "merge_pause"]) {
      const reaches = graph.edges.filter((edge) => edge.from.split(".")[0] === id).map((edge) => edge.to);
      assert.ok(!reaches.includes("retry"), id + " 通向了 retry（会扣修复次数）");
    }
    // 旧的 needs_sync.false → prepare_blocked 已经换掉
    assert.ok(!graph.edges.some((edge) => edge.from === "needs_sync.false" && edge.to === "prepare_blocked"));
    assert.equal(graph.nodes.get("merge_wait").condition.value, 5);
    assert.equal(graph.nodes.get("merge_human").condition.value, 6);
  });
});

describe("final-report.yaml 的等检查与合并", () => {
  const graph = parse(read("final-report.yaml"));
  const moduleMerge = parse(read("module-delivery.yaml")).nodes.get("merge");

  test("handoff.pass → checks → merge → ok；checks 红回到原来的 notify；没有 handoff.pass → notify", () => {
    assert.deepEqual(edgesFrom(graph, "handoff.pass"), ["checks"]);
    assert.deepEqual(edgesFrom(graph, "checks.pass"), ["merge"]);
    assert.deepEqual(edgesFrom(graph, "checks.fail"), ["notify"]);
    assert.deepEqual(edgesFrom(graph, "merge.pass"), ["ok"]);
    assert.ok(!graph.edges.some((edge) => edge.from === "handoff.pass" && edge.to === "notify"));
    assert.match(graph.nodes.get("checks").command, /wait-checks\.sh '\{\{nodes\.pr\.number\}\}' 40/);
  });

  test("merge 命令与 module-delivery.yaml 的 merge 命令逐字相同；退出码 5 走到 merge_retry，1、3、6 走到 notify", () => {
    assert.equal(graph.nodes.get("merge").command, moduleMerge.command);
    assert.equal(route(graph, "merge.fail", 5), "merge_retry");
    for (const code of [1, 3, 6]) assert.equal(route(graph, "merge.fail", code), "notify", "退出码 " + code);
    assert.deepEqual(edgesFrom(graph, "merge_retry.repeat"), ["merge_pause"]);
    assert.deepEqual(edgesFrom(graph, "merge_retry.exhausted"), ["notify"]);
    assert.deepEqual(edgesFrom(graph, "merge_pause.pass"), ["merge"]);
    assert.deepEqual(edgesFrom(graph, "merge_pause.fail"), ["merge"]);
    assert.equal(graph.nodes.get("merge_retry").max, 20);
  });

  test("没能合并时仍以原来的 notify 通知并以 ok 结束（报告任务不算失败）；描述改成等检查并合并", () => {
    assert.deepEqual(edgesFrom(graph, "notify.pass"), ["ok"]);
    assert.match(read("final-report.yaml"), /description: "Read one batch summary, publish the final report and merge it once the required checks pass\."/);
    assert.equal(graph.nodes.get("ok").type, "end");
  });
});
