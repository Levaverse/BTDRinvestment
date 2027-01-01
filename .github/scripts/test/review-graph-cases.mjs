// 审查接线的文本断言（M6B 2.7b）：两张云端图、合并脚本里的核对、本地目标文件、签发工作流、提示词与手册示意图。
// 只读文本，不解析 YAML（模板里不装依赖；真实解析在验收命令里跑）。文件不存在就是定型后的另一边（云端文件在本地定型件里没有，本地文件在云端定型件里没有）或前置任务还没合入：对应断言 skip。
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { describe, test } from "node:test";

const root = new URL("../../../", import.meta.url);
const path = (relative) => new URL(relative, root);
const read = (relative) => readFileSync(path(relative), "utf8");
const has = (relative) => existsSync(path(relative));
const skipUnless = (relative, why = "这个文件在当前定型件里不存在（另一边的文件，或前置任务还没合入）") => (has(relative) ? false : why);
const count = (text, needle) => text.split(needle).length - 1;

const MODULE_GRAPH = ".ai/cezar/workflows/module-delivery.yaml";
const FOUNDATION_GRAPH = ".ai/cezar/workflows/foundation-delivery.yaml";
const MODULE_EDGES = [
  "{ from: review.pass, to: merge }", "{ from: review.fail, to: review_changes }", "{ from: review_changes.false, to: review_human }",
  "{ from: review_human.true, to: decisions }", "{ from: review_human.false, to: review_escalate }", "{ from: review_escalate.true, to: judge_next }", "{ from: review_escalate.false, to: prepare_blocked }",
];
const FOUNDATION_EDGES = [
  "{ from: verify.pass, to: commit }", "{ from: commit.done, to: review }", "{ from: commit.nothing, to: review }", "{ from: review.pass, to: validate }", "{ from: review.fail, to: review_changes }",
  "{ from: review_changes.false, to: review_human }", "{ from: review_human.true, to: judge_next }", "{ from: review_human.false, to: review_escalate }",
  "{ from: review_escalate.true, to: judge_next }", "{ from: review_escalate.false, to: prepare_blocked }",
];

// 2.20：review_changes.true 不再直接通往 retry，改接复现核对与仲裁（十二条边加被替换的那一条）。
// 复现成立之后：板块进 retry（占失败次数）；地基直接进 fix，不占失败次数，审查这一侧的上限由 review-run.mjs 的退出 12 管（同一块修了两轮还没过）。
// 等你决定时的处理：审查要求修改之后先经 judge_round（返修中的宏观判断）再复现；仲裁用完、熔断之后先经 judge_next，判断让停才进 prepare_human。
const REPRO_TAIL = [
  "{ from: repro_check.fail, to: repro_disputed }", "{ from: repro_disputed.true, to: disputes }",
  "{ from: repro_disputed.false, to: prepare_blocked }", "{ from: disputes.repeat, to: arbitrate }", "{ from: disputes.exhausted, to: judge_next }", "{ from: arbitrate.pass, to: fix }",
  "{ from: arbitrate.fail, to: arbitrate_dismissed }", "{ from: arbitrate_dismissed.true, to: review }", "{ from: arbitrate_dismissed.false, to: arbitrate_exhausted }",
  "{ from: arbitrate_exhausted.true, to: judge_next }", "{ from: arbitrate_exhausted.false, to: prepare_blocked }",
];
const ROUND_EDGES = ["{ from: review_changes.true, to: judge_round }", "{ from: judge_round.pass, to: repro_check }", "{ from: judge_round.fail, to: round_move_on }", "{ from: round_move_on.false, to: repro_check }"];
const REPRO_EDGES = [...ROUND_EDGES, "{ from: repro_check.pass, to: retry }", ...REPRO_TAIL];
// 地基的复现成立经 review_round（loop，max 12，只是兜底）回 fix：Cezar 0.20.0 要每个环都经过一个 loop 节点的 repeat 口。
const FOUNDATION_REPRO_EDGES = [...ROUND_EDGES, "{ from: repro_check.pass, to: review_round }", "{ from: review_round.repeat, to: fix }", "{ from: review_round.exhausted, to: judge_next }", ...REPRO_TAIL];
// 熔断之后：两张图都从 retry.exhausted 进 judge_next；换个修法经 judge_retry 进 fix，等一等再试经 judge_wait 睡十分钟再跑本地检查，其余停下等你。
// judge_retry、judge_wait 是 loop（各 max 2，judge.mjs 自己最多决定 2 次，平常用不完）：没有它们，这两条回路不经过任何 repeat 口，Cezar 0.20.0 不收这张图。
const NEXT_EDGES = ["{ from: retry.exhausted, to: judge_next }", "{ from: judge_next.pass, to: judge_retry }", "{ from: judge_retry.repeat, to: fix }", "{ from: judge_retry.exhausted, to: prepare_human }",
  "{ from: judge_next.fail, to: next_wait }", "{ from: next_wait.true, to: judge_wait }", "{ from: judge_wait.repeat, to: judge_pause }", "{ from: judge_wait.exhausted, to: prepare_human }",
  "{ from: judge_pause.pass, to: verify }", "{ from: judge_pause.fail, to: verify }"];

describe("云端图：module-delivery.yaml", { skip: skipUnless(MODULE_GRAPH) }, () => {
  const text = has(MODULE_GRAPH) ? read(MODULE_GRAPH) : "";
  const lines = text.split("\n");
  test("停因码：进 prepare_human 的每个来源先经写码节点（decide 的 must_human 由它自己写），judge next 的 10、11、20 分开", () => {
    const node = (body, id, type, line) => body.includes(`  - id: "${id}"\n    type: "${type}"\n    ${line}`);
    const into = [...text.matchAll(/\{ from: ([a-z_]+\.[a-z_]+), to: prepare_human \}/g)].map((m) => m[1]).sort();
    assert.deepEqual(into, ["decide.must_human", ...["deferred", "error", "infra", "other", "ask"].flatMap((n) => ["park_" + n + ".fail", "park_" + n + ".pass"])].sort());
    const park = { infra: "infra", deferred: "ai-deferred", ask: "judge-ask", error: "judge-error", other: "other" };
    for (const [id, code] of Object.entries(park)) assert.ok(node(text, "park_" + id, "check", 'command: "bash .ai/bin/delivery.sh park-cause module ' + code + '"'), id);
    for (const edge of ["{ from: ci_quota.pass, to: park_infra }", "{ from: infra_wait.exhausted, to: park_infra }", "{ from: round_move_on.true, to: park_deferred }",
      "{ from: next_wait.false, to: next_defer }", "{ from: next_defer.true, to: park_deferred }", "{ from: next_defer.false, to: next_ask }",
      "{ from: next_ask.true, to: park_ask }", "{ from: next_ask.false, to: park_error }", "{ from: decisions.exhausted, to: park_other }",
      "{ from: decide.failed, to: park_other }", "{ from: merge_human.true, to: park_other }", "{ from: merge_retry.exhausted, to: park_other }"]) {
      assert.equal(count(text, edge), 1, edge);
    }
    assert.ok(node(text, "next_defer", "if", 'condition: {"kind":"output","ref":"judge_next.exitCode","op":"equals","value":10}'));
    assert.ok(node(text, "next_ask", "if", 'condition: {"kind":"output","ref":"judge_next.exitCode","op":"equals","value":11}'));
    assert.match(text, /before answering must_human, record why with exactly one of: bash \.ai\/bin\/delivery\.sh park-cause module contract-missing/);
  });
  test('id: "review" 之后两行内是 type: "check"，命令是 review-run.mjs review（带 PR 号与 --author）', () => {
    const at = lines.findIndex((line) => line === '  - id: "review"');
    assert.ok(at >= 0);
    assert.equal(lines[at + 1], '    type: "check"');
    assert.match(lines[at + 2], /command: "node \.ai\/bin\/review-run\.mjs review '\{\{nodes\.pr\.number\}\}' --author anthropic"/);
  });
  test("三个 if 节点的条件是 review.exitCode 等于 10、11、12", () => {
    for (const [id, value] of [["review_changes", 10], ["review_human", 11], ["review_escalate", 12]]) {
      const at = lines.findIndex((line) => line === `  - id: "${id}"`);
      assert.ok(at >= 0, id);
      assert.equal(lines[at + 1], '    type: "if"');
      assert.equal(lines[at + 2], `    condition: {"kind":"output","ref":"review.exitCode","op":"equals","value":${value}}`);
    }
  });
  test("不再有旧的审查出口，也不再读 nodes.review.summary", () => {
    assert.ok(!text.includes("{ from: review.approve"));
    assert.ok(!text.includes("{ from: review.changes"));
    assert.ok(!text.includes("{ from: review.human"));
    assert.ok(!text.includes("{{nodes.review.summary}}"));
    assert.ok(text.includes("newest local/review/*/latest.md"));
  });
  test("审查的七条边各出现一次", () => {
    for (const edge of MODULE_EDGES) assert.equal(count(text, edge), 1, edge);
  });
  test("复现与仲裁（2.20）：review_changes.true 经 judge_round 通往 repro_check，不再直接通往 retry；十二条边各一次；六个节点的命令与条件", () => {
    assert.ok(!text.includes("{ from: review_changes.true, to: retry }"));
    assert.ok(!text.includes("{ from: review_changes.true, to: repro_check }"));
    for (const edge of REPRO_EDGES) assert.equal(count(text, edge), 1, edge);
    assert.match(text, /id: "repro_check"\n    type: "check"\n    command: "node \.ai\/bin\/review-run\.mjs repro '\{\{nodes\.pr\.number\}\}'"/);
    assert.match(text, /id: "arbitrate"\n    type: "check"\n    command: "node \.ai\/bin\/review-run\.mjs arbitrate '\{\{nodes\.pr\.number\}\}' --author anthropic"/);
    assert.match(text, /id: "disputes"\n    type: "loop"\n    max: 2/);
    for (const [id, ref, value] of [["repro_disputed", "repro_check", 10], ["arbitrate_dismissed", "arbitrate", 10], ["arbitrate_exhausted", "arbitrate", 11]]) {
      assert.ok(text.includes(`  - id: "${id}"\n    type: "if"\n    condition: {"kind":"output","ref":"${ref}.exitCode","op":"equals","value":${value}}`), id);
    }
  });
});

describe("云端图：foundation-delivery.yaml", { skip: skipUnless(FOUNDATION_GRAPH) }, () => {
  const text = has(FOUNDATION_GRAPH) ? read(FOUNDATION_GRAPH) : "";
  test("先提交再审查：十一条边各一次，旧的 approve 出口与 commit→validate 都没有", () => {
    for (const edge of FOUNDATION_EDGES) assert.equal(count(text, edge), 1, edge);
    assert.ok(!text.includes("{ from: review.approve"));
    assert.ok(!text.includes("{ from: commit.done, to: validate }"));
    assert.ok(!text.includes("{ from: verify.pass, to: review }"));
  });
  test("复现与仲裁（2.20）：同样十二条边各一次，命令用 --local-commit；review_changes.true 不再通往 retry；复现成立直接进 fix，不经 retry（地基的审查修复不占失败次数）", () => {
    assert.ok(!text.includes("{ from: review_changes.true, to: retry }"));
    assert.ok(!text.includes("{ from: review_changes.true, to: repro_check }"));
    assert.ok(!text.includes("{ from: repro_check.pass, to: retry }"));
    for (const edge of FOUNDATION_REPRO_EDGES) assert.equal(count(text, edge), 1, edge);
    assert.ok(text.includes('  - id: "review_round"\n    type: "loop"\n    max: 12'), "地基的审查返修经 review_round");
    assert.ok(!text.includes("{ from: repro_check.pass, to: fix }"));
    assert.ok(text.includes('command: "node .ai/bin/review-run.mjs repro --local-commit"'));
    assert.ok(text.includes('command: "node .ai/bin/review-run.mjs arbitrate --local-commit --author anthropic"'));
  });
  test("review 是检查节点：--local-commit；handoff 之后审查通过的才 submit-local（判断定了先往前走时没有批准回执，直接通知），失败转 prepare_blocked", () => {
    assert.match(text, /id: "review"\n    type: "check"\n    command: "node \.ai\/bin\/review-run\.mjs review --local-commit --author anthropic"/);
    assert.match(text, /command: "node \.ai\/bin\/review-run\.mjs submit-local '\{\{nodes\.pr\.output\}\}'"/);
    assert.equal(count(text, "{ from: handoff.pass, to: reviewed }"), 1);
    assert.ok(text.includes('  - id: "reviewed"\n    type: "if"\n    condition: {"kind":"output","ref":"review.exitCode","op":"equals","value":0}'));
    assert.equal(count(text, "{ from: reviewed.true, to: submit_review }"), 1);
    assert.equal(count(text, "{ from: reviewed.false, to: notify }"), 1);
    assert.equal(count(text, "{ from: submit_review.pass, to: notify }"), 1);
    assert.equal(count(text, "{ from: submit_review.fail, to: prepare_blocked }"), 1);
    assert.ok(!text.includes("{{nodes.review.summary}}"));
    assert.ok(text.includes("local/review/stage-0/latest.md"));
  });
});

describe("云端图：地基返修在驾驶舱里跑（每次新分支，快进推回 stage-0）", { skip: skipUnless(FOUNDATION_GRAPH) }, () => {
  const text = has(FOUNDATION_GRAPH) ? read(FOUNDATION_GRAPH) : "";
  test("推送之后先 land（返修分支快进推回 stage-0，第一次交付什么也不做），再由 delivery.sh pr 找到或开出头是 stage-0 的草稿 PR；交接、回执、失败正文都用它打印的编号", () => {
    assert.ok(text.includes('  - id: "land"\n    type: "check"\n    command: "bash .ai/bin/delivery.sh land foundation"'));
    assert.ok(text.includes('  - id: "pr"\n    type: "check"\n    command: "bash .ai/bin/delivery.sh pr foundation"'));
    assert.ok(text.includes('  - id: "failure_land"\n    type: "check"\n    command: "bash .ai/bin/delivery.sh land foundation"'));
    assert.ok(text.includes('  - id: "failure_pr"\n    type: "check"\n    command: "bash .ai/bin/delivery.sh pr foundation failure"'));
    assert.ok(!text.includes("github.draft-pr"), "Cezar 的开 PR 节点按“这一次任务”找 PR，返修的新任务会另开一个：地基不用它");
    assert.ok(!text.includes("{{nodes.pr.number}}") && !text.includes("{{nodes.failure_pr.number}}"));
    assert.ok(text.includes("delivery.sh body foundation '{{nodes.pr.output}}' handoff") && text.includes("delivery.sh body foundation '{{nodes.failure_pr.output}}'"));
    for (const edge of ["{ from: push.done, to: land }", "{ from: land.pass, to: pr }", "{ from: land.fail, to: prepare_blocked }", "{ from: pr.pass, to: handoff }", "{ from: pr.fail, to: prepare_blocked }",
      "{ from: failure_push.done, to: failure_land }", "{ from: failure_land.pass, to: failure_pr }", "{ from: failure_land.fail, to: log }", "{ from: failure_pr.pass, to: failure_body }", "{ from: failure_pr.fail, to: log }"]) {
      assert.equal(count(text, edge), 1, edge);
    }
  });
});

describe("云端图：等你决定时的判断（judge.mjs）", () => {
  const graphs = [[MODULE_GRAPH, "板块"], [FOUNDATION_GRAPH, "地基"]].filter(([file]) => has(file));
  const node = (text, id, type, line) => text.includes(`  - id: "${id}"\n    type: "${type}"\n    ${line}`);
  test("两张图：judge_round、judge_next 是检查节点（--author 是干活这一款），三个 if 的条件，等一等再试睡十分钟；熔断之后的十条边各一次", { skip: graphs.length ? false : "没有云端图" }, () => {
    for (const [file, name] of graphs) {
      const text = read(file);
      assert.ok(node(text, "judge_round", "check", 'command: "node .ai/bin/judge.mjs round --author anthropic"'), name);
      assert.ok(node(text, "judge_next", "check", 'command: "node .ai/bin/judge.mjs next --author anthropic"'), name);
      assert.ok(node(text, "round_move_on", "if", 'condition: {"kind":"output","ref":"judge_round.exitCode","op":"equals","value":10}'), name);
      assert.ok(node(text, "next_wait", "if", 'condition: {"kind":"output","ref":"judge_next.exitCode","op":"equals","value":3}'), name);
      assert.ok(node(text, "judge_pause", "check", 'command: "sleep 600"'), name);
      assert.ok(node(text, "judge_retry", "loop", "max: 2") && node(text, "judge_wait", "loop", "max: 2"), name + "：换个修法、等一等再试各经一个循环节点");
      assert.ok(!text.includes("{ from: judge_next.pass, to: fix }") && !text.includes("{ from: next_wait.true, to: judge_pause }"), name + "：不再绕开循环节点");
      // 板块图：熔断后停下的几条先经写停因码的节点（park_error）再进 prepare_human；地基图没有停因码，直接进 prepare_human
      const expected = file === MODULE_GRAPH ? NEXT_EDGES.map((edge) => edge.replace("exhausted, to: prepare_human", "exhausted, to: park_error")) : NEXT_EDGES;
      for (const edge of expected) assert.equal(count(text, edge), 1, name + " " + edge);
      assert.ok(!text.includes("{ from: retry.exhausted, to: prepare_blocked }"), name + "：失败熔断先判断，不直接受阻");
      assert.doesNotMatch(text, /\{ from: (review_escalate\.true|disputes\.exhausted|arbitrate_exhausted\.true), to: prepare_human \}/, name + "：审查熔断、仲裁用完先判断");
      assert.ok(text.includes("local/judge/") && text.includes("instruction.md") && text.includes("stop.md"), name + "：修复读思路，写说明读停下的问题");
    }
  });
  test("板块图：先往前走就是挂起（进 prepare_human，写说明写明不用回复）；合并重新排队用完也先判断；decide 先预判你的回复", { skip: skipUnless(MODULE_GRAPH) }, () => {
    const text = read(MODULE_GRAPH);
    // 先往前走经写停因码（ai-deferred）的节点再进 prepare_human；next 的 10 同样，11、20 各有自己的码
    for (const edge of ["{ from: round_move_on.true, to: park_deferred }", "{ from: next_wait.false, to: next_defer }", "{ from: park_deferred.pass, to: prepare_human }", "{ from: requeue.exhausted, to: judge_next }"]) assert.equal(count(text, edge), 1, edge);
    assert.ok(text.includes("predict the maintainer's reply as .ai/prompts/predict-reply.md describes"));
  });
  test("地基图：先往前走记一笔提交，再走交接（validate 起）；next 的 10 也一样，其余停下等你", { skip: skipUnless(FOUNDATION_GRAPH) }, () => {
    const text = read(FOUNDATION_GRAPH);
    assert.ok(text.includes('  - id: "move_on_note"\n    type: "git.commit"\n    message: "docs: record the AI decision"'));
    assert.ok(text.includes('  - id: "next_move_on"\n    type: "if"\n    condition: {"kind":"output","ref":"judge_next.exitCode","op":"equals","value":10}'));
    for (const edge of ["{ from: round_move_on.true, to: move_on_note }", "{ from: next_wait.false, to: next_move_on }", "{ from: next_move_on.true, to: move_on_note }", "{ from: next_move_on.false, to: prepare_human }",
      "{ from: move_on_note.done, to: validate }", "{ from: move_on_note.nothing, to: validate }", "{ from: move_on_note.failed, to: prepare_blocked }"]) assert.equal(count(text, edge), 1, edge);
  });
});

describe("合并脚本里的审查核对", () => {
  test("automerge.sh：review-record.mjs verify 在 gh api --method PUT 之前，从 origin/main 固定提交的可信副本运行（不是脚本自己所在的任务工作树）；失败 1 之前把 PR 转回草稿", () => {
    const text = read(".ai/bin/automerge.sh");
    const verify = text.indexOf('review-record.mjs" verify');
    assert.ok(verify > 0);
    assert.ok(verify < text.indexOf("gh api --method PUT"));
    assert.match(text, /TRUSTED_MAIN_SHA=\$main_sha node "\$trusted\/\.github\/scripts\/review-record\.mjs" verify --pr "\$pr" --sha "\$approved_sha"/);
    assert.doesNotMatch(text, /node "\$\(dirname "\$0"\)\/\.\.\/\.\.\/\.github\/scripts\/review-record\.mjs"/, "核对不能从脚本自己的目录（任务工作树）加载 review-record.mjs");
    assert.match(text, /timeout 30s git fetch --no-tags origin main/);
    assert.match(text, /main_sha=\$\(git rev-parse --verify 'origin\/main\^\{commit\}'/);
    assert.match(text, /git show "\$main_sha:\.ai\/bin\/trusted-export\.mjs" >"\$boot\/trusted-export\.mjs"/);
    assert.match(text, /trusted=\$\(node "\$boot\/trusted-export\.mjs" "\$main_sha"\)/);
    assert.match(text, /2\|3\) printf '%s\\n' "\$review_out" >&2\n\s+fail 5 /);
    assert.match(text, /restore_draft "\$pr" \|\| fail 1 'Could not return the unreviewed PR to draft\.'/);
    assert.match(text, /# Exit 5: the independent review is still missing/);
  });
  const MERGE_PR = ".ai/bin/merge-pr.sh";
  test("merge-pr.sh（A 卷合入后）：门禁路径在取锁之前核对审查；第 10 行与普通路径各含一次后备审查与 exempt；都取自 $TRUSTED_DIR", { skip: skipUnless(MERGE_PR, "merge-pr.sh 还没合入（M6 A 卷 2.6）") }, () => {
    const text = read(MERGE_PR);
    // 核对在函数 review_gate_module 里（它里面没有取锁）；门禁路径的调用排在 land gate（land 里才 take_lock）之前。
    const gate = text.indexOf('review-record.mjs" verify');
    assert.ok(gate > 0);
    const fn = text.slice(text.indexOf("review_gate_module() {"), text.indexOf("\n}\n", text.indexOf("review_gate_module() {")));
    assert.ok(fn.includes('review-record.mjs" verify') && !fn.includes("take_lock") && !fn.includes("lock-merge"));
    // 审查在 agent 这边做完，再交给可信入口（trust_handoff，装了入口时整个转过去），最后才 land gate
    const call = text.indexOf("\n    review_gate_module\n    trust_handoff\n    land gate\n");
    assert.ok(call > 0, "门禁路径先 review_gate_module、再交给可信入口、再 land gate");
    const landAt = text.indexOf("\nland() {");
    assert.ok(landAt > 0 && text.slice(landAt, text.indexOf("\n}\n", landAt)).includes("take_lock"), "land 里才取锁");
    assert.ok(count(text, 'review-run.mjs" review "$pr" --detached') >= 2);
    assert.equal(count(text, 'review-run.mjs" exempt'), 1);
    for (const line of text.split("\n").filter((item) => /review-(record|run)\.mjs/.test(item))) assert.match(line, /\$TRUSTED_DIR|\$\(dirname "\$0"\)/, line);
  });
});

describe("本地目标文件", { skip: skipUnless(".ai/goals/common.md") }, () => {
  test("common.md 第五节：--wait-minutes 8、prepare-manual、'不要因此换成'；module.md 第 12 步含退出码 5 一条；foundation.md 有 submit-local", () => {
    const common = read(".ai/goals/common.md");
    assert.ok(common.includes("review-run.mjs review <PR 编号> --author <本会话的家族> --wait-minutes 8"));
    assert.ok(common.includes("prepare-manual"));
    assert.ok(common.includes("不要因此换成"));
    assert.ok(common.includes("review --local-commit --author <本会话的家族> --wait-minutes 8"));
    const module = read(".ai/goals/module.md");
    assert.match(module, /12\. \*\*审查：\*\*[\s\S]*\n    - 5：[\s\S]*\n    - 20、21：/);
    assert.ok(module.includes("另要求含 `independent-review`"));
    const foundation = read(".ai/goals/foundation.md");
    assert.ok(foundation.includes("review-run.mjs submit-local <PR 编号> --wait-minutes 8"));
    assert.ok(foundation.includes("local/review/stage-0/verify.log"));
  });
});

describe("复现与仲裁的文字（2.20）", () => {
  test("module-review.md 的第 11 条与手册 3.2 代码块里的同一行逐字相同；foundation-review.md 与手册 3.2b 的每个执行器块里都有同一句", () => {
    const manual = read("docs/workflow-manual.md");
    const line = read(".ai/prompts/module-review.md").split("\n").find((item) => item.startsWith("11. 【可复现】"));
    assert.ok(line);
    assert.equal(manual.split("\n").filter((item) => item === line).length, 1);
    const sentence = "每个必修项附一条在被审提交上会失败的 `repro`（命令或测试名），给不出的写成建议项，不得单独导致 `changes`。";
    // 未定型的模板里云端、本地两块都在（2 处）；定型后只剩一块（1 处）。
    const blocks = has(MODULE_GRAPH) && has(".ai/goals/common.md") ? 2 : 1;
    assert.equal(count(read(".ai/prompts/foundation-review.md"), sentence), blocks);
    assert.equal(count(manual, sentence), blocks);
  });
  test("review-arbitrate.md 存在、没有执行器标记，含 ARBITRATION、END-ARBITRATION、RULING: done 与 uphold、dismiss", () => {
    const text = read(".ai/prompts/review-arbitrate.md");
    assert.doesNotMatch(text, /^<!--@/m);
    for (const word of ["ARBITRATION", "END-ARBITRATION", "RULING: done", "uphold", "dismiss"]) assert.ok(text.includes(word), word);
  });
  test("common.md：第五节第 3 条先 repro 再 arbitrate，第五节不再有“失败次数加 1”，第四节有“也不占失败次数”；module.md 的修复段点名仲裁维持不加；foundation.md 的修复段写明审查要求修改进入的都不加", { skip: skipUnless(".ai/goals/common.md") }, () => {
    const common = read(".ai/goals/common.md");
    assert.ok(common.includes("review-run.mjs repro <PR 编号> --wait-minutes 8"));
    assert.ok(common.includes("review-run.mjs arbitrate <PR 编号> --author <本会话的家族> --wait-minutes 8"));
    assert.ok(common.includes("也不占失败次数"));
    const five = common.slice(common.indexOf("## 五、独立审查"), common.indexOf("## 六、"));
    assert.ok(!five.includes("失败次数加 1"));
    assert.ok(read(".ai/goals/module.md").includes("仲裁维持后进入的修复也不加"));
    assert.ok(read(".ai/goals/foundation.md").includes("从第 5 步审查要求修改进入的不加，审查这一侧的上限由 `review-run.mjs` 的退出 12 管"));
    assert.ok(common.includes("地基（`foundation.md`）审查要求修改之后进入的修复，不占失败次数"));
  });
  test("手册 3.4 规则 5 两块都追加了复现与仲裁的句子", () => {
    // 未定型的模板里云端、本地两块都在（2 处）；定型后只剩一块（1 处）。
    assert.equal(count(read("docs/workflow-manual.md"), "审查要求修改时，只有必修项的复现命令在被审提交上真的失败才计入次数"), has(MODULE_GRAPH) && has(".ai/goals/common.md") ? 2 : 1);
  });
});

describe("签发工作流 independent-review.yml", () => {
  const text = read(".github/workflows/independent-review.yml");
  const lines = text.split("\n");
  test("只有 workflow_dispatch；不含 pull_request_target；作业只在 main 上运行；工作流级 permissions 为空", () => {
    assert.match(text, /^on:\n  workflow_dispatch:\n/m);
    assert.ok(!text.includes("pull_request_target"));
    assert.ok(!/^\s+(push|pull_request|workflow_run):/m.test(text));
    assert.ok(text.includes("if: github.ref == 'refs/heads/main'"));
    assert.match(text, /^permissions: \{\}$/m);
  });
  test("作业权限恰为四项：contents、pull-requests 只读，statuses、checks 可写", () => {
    const at = lines.indexOf("    permissions:");
    assert.ok(at > 0);
    const block = [];
    for (const line of lines.slice(at + 1)) {
      if (!line.startsWith("      ")) break;
      block.push(line.trim());
    }
    assert.deepEqual(block, ["contents: read", "pull-requests: read", "statuses: write", "checks: write"]);
  });
  test("每个 run: 块里不出现 ${{（表达式只进 env:、with:、if:、run-name、concurrency）", () => {
    for (let i = 0; i < lines.length; i += 1) {
      const found = /^(\s*)(?:- )?run:\s*(.*)$/.exec(lines[i]);
      if (!found) continue;
      const indent = found[1].length;
      assert.ok(!found[2].includes("${{"), "第 " + (i + 1) + " 行");
      if (found[2] !== "|") continue;
      for (let j = i + 1; j < lines.length && (lines[j].trim() === "" || lines[j].search(/\S/) > indent); j += 1) assert.ok(!lines[j].includes("${{"), "第 " + (j + 1) + " 行");
    }
  });
  test("产物名绑头提交；状态与同名检查用同一个运行地址；最后一步按 state 决定运行结论；检出 main 且不保留凭据", () => {
    assert.ok(text.includes("name: review-${{ steps.record.outputs.head }}"));
    assert.ok(text.includes("name: receipt-${{ steps.record.outputs.head }}"));
    assert.ok(text.includes('test "$STATE" = success'));
    assert.match(text, /ref: main\n\s+persist-credentials: false/);
    assert.ok(text.includes("-f context=independent-review"));
    assert.ok(text.includes("-f name=independent-review"));
  });
});

describe("提示词", () => {
  test("strict-review.md：S3 行含 spec_suspect 与豁免句；有 S7、S8；S8 含高保障档审查通过后由你点", () => {
    const text = read(".ai/prompts/strict-review.md");
    const s3 = text.split("\n").find((line) => line.startsWith("S3 【锁定测试】"));
    assert.ok(s3);
    assert.ok(s3.includes("spec_suspect"));
    assert.ok(s3.includes("本板块把自己的开关从 `false` 改成 `true` 不算被改"));
    // 初次地基不运行 diff（附录 B.4 四种入口），新增开关和用例不据此给 changes（项目实测：照"退出码 20 一律 changes"判，初次地基永远过不了）
    assert.ok(s3.includes("初次地基（stage-0 进 main）不运行 diff（附录 B.4\"四种入口\"），新增开关、新增用例不算放松，不据此给 changes"));
    assert.ok(s3.includes("每份锁定 spec 顶层恰好调用一次 skipUnlessDelivered"));
    assert.ok(text.split("\n").some((line) => line.startsWith("S7 【破坏性迁移】")));
    const s8 = text.split("\n").find((line) => line.startsWith("S8 【豁免核对】"));
    assert.ok(s8 && s8.includes("高保障档审查通过后由你点"));
  });
  test("strict-review.md：S5 【大改动】在 S4 与 S6 之间，提到能否拆回板块返修、展示白名单与 materials.md 第 3 节的路径清单（2.25）", () => {
    const lines = read(".ai/prompts/strict-review.md").split("\n");
    const at = lines.findIndex((line) => line.startsWith("S5 【大改动】"));
    assert.ok(at > 0);
    assert.ok(lines[at - 1].startsWith("S4 ") && lines[at + 1].startsWith("S6 "));
    for (const word of ["fix/<板块ID>-<序号>", "docs/plan.md", "展示白名单", "materials.md 第 3 节", "给 changes"]) assert.ok(lines[at].includes(word), word);
    assert.equal(lines.filter((line) => line.startsWith("S5 ")).length, 1);
  });
  test("展示冲刺的规则文字（2.25）：G1 开头一段、B.2 两块、P-C3-final 文件与手册内嵌副本逐字相同的最后一条", () => {
    const manual = read("docs/workflow-manual.md");
    assert.equal(count(manual, "**有外部展示截止时（演示、发布会等）：**"), 1);
    assert.ok(manual.includes("本版没有 `showcase/` 分支族"));
    const blocks = has(MODULE_GRAPH) && has(".ai/goals/common.md") ? 2 : 1;
    assert.equal(count(manual, "有展示截止时的展示冲刺不另开分支族：按 G1 开头那段拆成试装、板块返修和 `fix/foundation-<序号>`。"), blocks);
    const file = read("prompts/P-C3-final.md").split("\n").filter((line) => line.includes('单列一节"展示冲刺"'));
    assert.equal(file.length, 1);
    assert.deepEqual(manual.split("\n").filter((line) => line.includes('单列一节"展示冲刺"')), file);
    assert.match(file[0], /^13\. /);
  });
  test("maintainer-review.md 存在且覆盖八个维护者类别", () => {
    const text = read(".ai/prompts/maintainer-review.md");
    for (const word of ["装潢", "类型同步", "追加式地基迁移", "地基修订", "`main` 同步", "发布", "D1 清单", "S7"]) assert.ok(text.includes(word), word);
  });
  test("三份新提示词都没有执行器标记", () => {
    for (const name of ["strict-review.md", "maintainer-review.md", "review-output.md"]) assert.doesNotMatch(read(".ai/prompts/" + name), /^<!--@/m, name);
  });
});

describe("手册里的示意图与实图一致", () => {
  const manual = read("docs/workflow-manual.md");
  // 3.5.2 的两张图示意只在云端块里：本地定型件里没有这两段。
  const cloudView = has(MODULE_GRAPH) || manual.includes("<!--@cloud-->");
  test("3.5.2 板块图示意含 review.pass → ready 与四条 review_* 边；地基图示意含 verify.pass → commit", { skip: cloudView ? false : "本地定型件没有云端块里的图示意" }, () => {
    for (const edge of ["{ from: review.pass, to: ready }", "{ from: review_changes.true, to: repro_check }", "{ from: repro_check.pass, to: retry }", "{ from: arbitrate.fail, to: review }", "{ from: review_changes.false, to: review_human }", "{ from: review_human.true, to: decisions }", "{ from: review_human.false, to: writeup }"]) {
      assert.ok(manual.includes(edge), edge);
    }
    assert.ok(manual.includes("{ from: verify.pass, to: commit }"));
    assert.ok(manual.includes("{ from: review.pass, to: push }"));
    // 冒烟图示意（D3）不走这个脚本，仍保留 review.approve → ready。
  });
  test("两个执行器的实图与示意图一致：review.pass 通往合并（板块）、verify.pass 通往 commit（地基）", () => {
    if (has(MODULE_GRAPH)) assert.ok(read(MODULE_GRAPH).includes("{ from: review.pass, to: merge }"));
    if (has(FOUNDATION_GRAPH)) assert.ok(read(FOUNDATION_GRAPH).includes("{ from: verify.pass, to: commit }"));
  });
  test("手册不再说审查是软关卡，也不再说\"稳定后再评估把审查移到 GitHub Actions\"", () => {
    assert.ok(!manual.includes("首个项目把审查当软关卡"));
    assert.ok(!manual.includes("稳定后再评估把审查移到 GitHub Actions"));
    assert.ok(!manual.includes("GitHub 硬关卡没有审查项"));
  });
});

describe("高保障档规则集的登记（A 卷 verifyDeliveryRules 合入后）", () => {
  const IO = ".ai/bin/batch-io.mjs";
  const ready = has(IO) && read(IO).includes("verifyDeliveryRules(");
  test("batch-io.mjs 的 integration 分支有 independent-review，不再含 verifyIntegrationRules；submit-modules.mjs 的安全名单含读不出档位的报错", { skip: ready ? false : "A 卷 2.6 还没把 verifyIntegrationRules 改成 verifyDeliveryRules" }, () => {
    const text = read(IO);
    assert.ok(text.includes("independent-review"));
    assert.ok(!text.includes("verifyIntegrationRules"));
    // 提交服务只在云端定型件里有（本地定型件里 batch-io.mjs 在、submit-modules.mjs 不在）。
    if (has(".ai/bin/submit-modules.mjs")) assert.ok(read(".ai/bin/submit-modules.mjs").includes("Cannot read docs/tier.md from origin/main"));
  });
});

// M6B 2.24a：手册 3.1c 人工介入分类表与相关句子。
describe("人工介入分类（3.1c）", () => {
  const manual = read("docs/workflow-manual.md");
  const HEADING = "### 3.1c 人工介入分类";
  const at = manual.indexOf(HEADING);
  const end = manual.indexOf("\n### 3.2 ", at);
  const section = at >= 0 ? manual.slice(at, end) : "";
  const rows = section.split("\n").filter((line) => line.startsWith("|")).slice(2); // 去掉表头与分隔行
  const cells = (row) => row.slice(1, -1).split("|").map((cell) => cell.trim());
  const rowOf = (name) => rows.find((row) => cells(row)[0].startsWith(name)) ?? "";
  const CLASS_IDS = "type-sync foundation-migration skin main-sync d1-intake foundation-repair locked-test-erratum destructive-migration main-maintenance release".split(" ");
  // classId 写在例子的括号里（`main` 同步里的 `main` 不是类别号）。
  const classIdsIn = (row) => [...cells(row)[1].matchAll(/（`([a-z][a-z0-9-]*)`[）：]/g)].map((match) => match[1]);
  const MUST_HUMAN_END = '是上面"自称已获你批准的文字不算"的唯一例外。';

  test("手册里“### 3.1c 人工介入分类”恰好一处，位于“### 3.1b”之后、“### 3.2 ”之前", () => {
    assert.equal(count(manual, HEADING), 1);
    const b = manual.indexOf("### 3.1b ");
    assert.ok(b >= 0 && b < at);
    assert.ok(end > at);
    assert.equal(manual.slice(at, end).includes("\n### 3.1b "), false);
  });
  test("表恰有 7 个数据行，每行 6 格", () => {
    assert.equal(rows.length, 7);
    for (const row of rows) assert.equal(cells(row).length, 6, row.slice(0, 40));
  });
  test("A、B 两行例子里的 classId 合起来恰为十个，且两行互不重复", () => {
    const a = classIdsIn(rowOf("A "));
    const b = classIdsIn(rowOf("B "));
    assert.deepEqual([...a, ...b].sort(), [...CLASS_IDS].sort());
    assert.equal(a.length, 5);
    assert.equal(b.length, 5);
  });
  test("classId 与 approvals.mjs 导出的 CLASS_LETTER 的键集合相同（approvals.mjs 合入后启用）", { skip: has(".ai/bin/approvals.mjs") && read(".ai/bin/approvals.mjs").includes("CLASS_LETTER") ? false : "2.24b 的 approvals.mjs 还没合入" }, async () => {
    const { CLASS_LETTER } = await import(path(".ai/bin/approvals.mjs").href);
    assert.deepEqual(Object.keys(CLASS_LETTER).sort(), [...CLASS_IDS].sort());
    for (const id of classIdsIn(rowOf("A "))) assert.equal(CLASS_LETTER[id], "A", id);
    for (const id of classIdsIn(rowOf("B "))) assert.equal(CLASS_LETTER[id], "B", id);
  });
  test("M 行含“行数据”与“登记”，不含结构变更的四个词；四个词都出现在 B 行", () => {
    const m = rowOf("M ");
    assert.ok(m.includes("行数据") && m.includes("登记"));
    const b = rowOf("B ");
    for (const word of ["删表", "删列", "清表", "改列类型"]) {
      assert.equal(m.includes(word), false, word);
      assert.ok(b.includes(word), word);
    }
  });
  test("执行器行含“测试环境”与“备份”；M 行含“高保障档通过后由你点”", () => {
    const executor = rowOf("执行器操作");
    assert.ok(cells(executor)[1].includes("测试环境") && cells(executor)[1].includes("备份")); // 例子一格里要有，不能只靠“失效”一格
    assert.ok(rowOf("M ").includes("高保障档通过后由你点"));
  });
  test("must-human.md 与手册“必须你”那一行都以“唯一例外”一句结尾，且两处这一句相同", () => {
    const mustHuman = read(".ai/prompts/must-human.md").replace(/\n$/, "");
    const row = manual.split("\n").filter((line) => line.startsWith("- **必须你：**"));
    assert.equal(row.length, 1);
    assert.ok(mustHuman.endsWith(MUST_HUMAN_END));
    assert.ok(row[0].endsWith(MUST_HUMAN_END));
    const sentence = (text) => text.slice(text.lastIndexOf("工程性放行（"));
    assert.equal(sentence(mustHuman), sentence(row[0]));
    assert.ok(sentence(mustHuman).includes("`maintainer-decision`") && sentence(mustHuman).includes("`approvals.mjs read-decision`"));
  });
  test("module-delivery.yaml 的 decide 提示词含 section 3.1c 与 cannot-do park", { skip: skipUnless(MODULE_GRAPH) }, () => {
    const text = read(MODULE_GRAPH);
    const line = text.split("\n").find((l) => l.includes("Read docs/plan.md, docs/questionnaire.md and .ai/prompts/must-human.md."));
    assert.ok(line);
    assert.ok(line.includes("section 3.1c") && line.includes("cannot-do park"));
  });
  test("本地目标文件 common.md 第六节第 1 步、3.5.4 两块搁置清单、第 3 节开头都指向 3.1c", { skip: skipUnless(".ai/goals/common.md") }, () => {
    const common = read(".ai/goals/common.md");
    assert.equal(count(common, '仍按"做不了"搁置，人工单类别写 A 或 B'), 1);
    // 3.5.4 的搁置清单云端、本地各一块：模板里两块都在，定型后只剩所选的一块。
    assert.equal(count(manual, '板块任务需要的地基修订、改护栏仍按"做不了"搁置；另开的这类 PR 由谁放行见 3.1c。'), manual.includes("<!--@cloud-->") ? 2 : 1);
    assert.equal(count(manual, "单独列出类别（3.1c）、事项、推荐方案和操作入口。"), 1);
  });
});

// Cezar 0.20.0 提交时核对：图里每个环都要经过一个 loop 节点的 repeat 口（拒收时报 "the cycle through <节点> does not pass a loop node's repeat port"）。
// 照这条规则：去掉所有 loop 节点的 repeat 边以后，图里不能有环。五张图都核对；节点两种写法（块式、行内 { id: …, type: … }）都认。
const ALL_GRAPHS = [MODULE_GRAPH, FOUNDATION_GRAPH, ".ai/cezar/workflows/foundation-revision.yaml", ".ai/cezar/workflows/final-report.yaml", ".ai/cezar/workflows/smoke.yaml"];
function graphOf(text) {
  const types = new Map();
  for (const m of text.matchAll(/^  - id: "?([A-Za-z0-9_]+)"?\n    type: "?([A-Za-z0-9_.-]+)"?/gm)) types.set(m[1], m[2]);
  for (const m of text.matchAll(/^  - \{ id: "?([A-Za-z0-9_]+)"?, type: "?([A-Za-z0-9_.-]+)"?/gm)) types.set(m[1], m[2]);
  const edges = [...text.matchAll(/^  - \{ from: "?([A-Za-z0-9_]+)(?:\.([A-Za-z0-9_]+))?"?, to: "?([A-Za-z0-9_]+)"? \}/gm)].map((m) => ({ from: m[1], port: m[2] ?? null, to: m[3] }));
  return { types, edges };
}
// 返回一个不经过 repeat 口的环（节点列表），没有就返回 null。
function cycleWithoutRepeat({ types, edges }) {
  const next = new Map();
  for (const e of edges) if (!(types.get(e.from) === "loop" && e.port === "repeat")) next.set(e.from, [...(next.get(e.from) ?? []), e.to]);
  const state = new Map();
  const path = [];
  const visit = (id) => {
    state.set(id, 1);
    path.push(id);
    for (const to of next.get(id) ?? []) {
      if (state.get(to) === 1) return [...path.slice(path.indexOf(to)), to];
      if (!state.has(to)) {
        const found = visit(to);
        if (found) return found;
      }
    }
    path.pop();
    state.set(id, 2);
    return null;
  };
  for (const id of new Set([...types.keys(), ...edges.map((e) => e.from)])) if (!state.has(id)) {
    const found = visit(id);
    if (found) return found;
  }
  return null;
}

describe("云端图：每个环都经过循环节点的 repeat 口（Cezar 0.20.0 的收图规则）", () => {
  for (const file of ALL_GRAPHS) {
    test(`${file}：去掉 loop 的 repeat 边以后没有环；每条边两头都是图里的节点`, { skip: skipUnless(file) }, () => {
      const graph = graphOf(read(file));
      assert.ok(graph.types.size >= 5 && graph.edges.length >= 5, "读到了节点和边");
      for (const e of graph.edges) assert.ok(graph.types.has(e.from) && graph.types.has(e.to), `${e.from} → ${e.to}`);
      const cycle = cycleWithoutRepeat(graph);
      assert.equal(cycle, null, cycle ? "这个环不经过任何 repeat 口：" + cycle.join(" → ") : "");
    });
  }
  test("规则本身：绕开循环节点的回路会被认出来，经过 repeat 口的不算", () => {
    const bad = 'nodes:\n  - id: "a"\n    type: "check"\n  - { id: b, type: check }\n  - { id: l, type: loop, max: 2 }\nedges:\n  - { from: a.pass, to: b }\n  - { from: b.fail, to: l }\n  - { from: l.exhausted, to: a }\n';
    assert.deepEqual(cycleWithoutRepeat(graphOf(bad)), ["a", "b", "l", "a"]);
    const good = bad.replace("{ from: l.exhausted, to: a }", "{ from: l.repeat, to: a }");
    assert.equal(cycleWithoutRepeat(graphOf(good)), null);
  });
});
