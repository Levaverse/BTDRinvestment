// 两张云端图的失败落盘顺序（M4A 2.29）：写说明 → 收起旧 PR → 提交 → 校验 → 推送 → 草稿 PR → 更新正文 → 通知。
// 只读 YAML 里的边，不运行图。成功路径只比先后、不钉下一跳（M6-B 挪 commit 后仍应通过）。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";

const EDGE = /^\s*- \{ from: ([\w.]+), to: (\w+) \}\s*$/;
const OUTCOMES = ["pass", "done", "created", "implemented", "approve", "true"];

function loadEdges(name) {
  const text = readFileSync(new URL("../../../.ai/cezar/workflows/" + name + ".yaml", import.meta.url), "utf8");
  const edges = new Map();
  for (const line of text.split(/\r?\n/)) {
    const match = EDGE.exec(line);
    if (!match) continue;
    assert.ok(!edges.has(match[1]), name + " 里 " + match[1] + " 出现了两次");
    edges.set(match[1], match[2]);
  }
  return edges;
}

// 从边键（如 prepare_blocked.pass，或没有后缀的 start）出发，之后每个节点按 OUTCOMES 的顺序取第一条存在的出边（成功路上的 if 节点取 true，例如地基的 reviewed），到 ok 或 blocked 为止；返回经过的节点（不含起点本身）。
function walk(edges, from) {
  const path = [];
  let next = edges.get(from);
  assert.ok(next, "没有从 " + from + " 出发的边");
  for (let step = 0; step < 60; step += 1) {
    path.push(next);
    if (next === "ok" || next === "blocked") return path;
    const key = OUTCOMES.map((outcome) => next + "." + outcome).find((candidate) => edges.has(candidate));
    assert.ok(key, "走到 " + next + " 时没有 " + OUTCOMES.join("/") + " 出边：" + path.join(" → "));
    next = edges.get(key);
  }
  assert.fail("60 步内没有走到 ok 或 blocked：" + path.join(" → "));
}

for (const graph of ["foundation-delivery", "module-delivery"]) {
  describe(graph + " 的失败落盘顺序", () => {
    const edges = loadEdges(graph);

    test("F-1 边：writeup → failure_disarm → failure_commit → failure_validate → failure_push，失败都去 log", () => {
      const expected = {
        "writeup.done": "failure_disarm",
        "failure_disarm.pass": "failure_commit",
        "failure_commit.done": "failure_validate",
        "failure_commit.nothing": "failure_validate",
        "failure_validate.pass": "failure_push",
        "writeup.failed": "log",
        "failure_disarm.fail": "log",
        "failure_commit.failed": "log",
        "failure_validate.fail": "log",
      };
      for (const [from, to] of Object.entries(expected)) assert.equal(edges.get(from), to, from);
    });

    for (const [id, entry] of [["F-2", "prepare_blocked.pass"], ["F-3", "prepare_human.pass"]]) {
      test(id + " 从 " + entry + " 走：收起旧 PR、提交、校验、推送、草稿 PR、正文先后出现，终点前是 alert，路径里没有 log", () => {
        const path = walk(edges, entry);
        const order = ["writeup", "failure_disarm", "failure_commit", "failure_validate", "failure_push", "failure_pr", "failure_body"].map((node) => path.indexOf(node));
        assert.ok(order.every((index) => index >= 0), "缺节点：" + path.join(" → "));
        assert.deepEqual([...order].sort((a, b) => a - b), order, "顺序不对：" + path.join(" → "));
        assert.equal(path.at(-1), "blocked");
        assert.equal(path.at(-2), "alert");
        assert.ok(!path.includes("log"), "成功落盘不应经过 log：" + path.join(" → "));
      });
    }

    test("F-4 成功路径：commit 在 push 之前，disarm 在 push 之前，有 validate 时它在 commit 之后", () => {
      const path = walk(edges, "start");
      assert.equal(path.at(-1), "ok");
      const at = (node) => path.indexOf(node);
      assert.ok(at("commit") >= 0 && at("push") >= 0 && at("disarm") >= 0, path.join(" → "));
      assert.ok(at("commit") < at("push"), "commit 要在 push 之前：" + path.join(" → "));
      assert.ok(at("disarm") < at("push"), "disarm 要在 push 之前：" + path.join(" → "));
      if (at("validate") >= 0) assert.ok(at("validate") > at("commit"), "validate 要在 commit 之后：" + path.join(" → "));
    });
  });
}
