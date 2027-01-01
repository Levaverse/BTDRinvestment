// set-agents.mjs：云端版谁开发、谁审查。模板默认 Claude Code 开发、Codex 审查和代决；换成 Codex 开发时五张图的 runner 和审查命令的
// --author 一起改，别的字不动；提交脚本读同一份 agents.json。在夹具目录里复制模板的五张图来改，不碰模板本身。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { AGENTS_FILE, FILES, WORKFLOWS, check, describe as describeGraph, rewrite, run, setAgents } from "../../../.ai/bin/set-agents.mjs";
import { AGENT_FILES } from "../../../.ai/bin/set-executor.mjs";
import { readAgents } from "../../../.ai/bin/batch-io.mjs";
import { makeFixtureDir, removeFixtureDir } from "./helpers/fixture-root.mjs";
import { templateOnly } from "./helpers/template-only.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const dir = makeFixtureDir("set-agents");
after(() => removeFixtureDir(dir));
const read = (root, f) => readFileSync(join(root, f), "utf8");

function project(name) {
  const root = join(dir, name);
  for (const f of [...FILES, ".ai/bin/set-agents.mjs"]) {
    mkdirSync(dirname(join(root, f)), { recursive: true });
    copyFileSync(join(ROOT, f), join(root, f));
  }
  return root;
}

describe("模板默认", () => {
  test("SA-01 模板自带的分工是 Claude Code 开发、Codex 审查和代决，五张图对得上", () => {
    assert.deepEqual(readAgents(ROOT), { worker: "claude", reviewer: "codex" });
    assert.deepEqual(check(ROOT), []);
    const module = describeGraph(read(ROOT, ".ai/cezar/workflows/module-delivery.yaml"));
    assert.deepEqual([[...module.workers], [...module.reviewers], [...module.authors]], [["claude"], ["codex"], ["anthropic"]]);
    const smoke = describeGraph(read(ROOT, ".ai/cezar/workflows/smoke.yaml"));
    assert.deepEqual([[...smoke.workers], [...smoke.reviewers]], [["claude"], ["codex"]]);
  });

  // 执行器清单 .ai/executor.json 定型时删掉，只在模板仓库里查
  test("SA-02 定型时云端版的提交带上这五个文件；它们只属于云端版", { skip: templateOnly }, () => {
    assert.deepEqual([...AGENT_FILES], [...FILES]);
    const manifest = JSON.parse(read(ROOT, ".ai/executor.json"));
    for (const f of [".ai/bin/set-agents.mjs", AGENTS_FILE, ".github/scripts/test/set-agents-cases.mjs", ...WORKFLOWS]) {
      assert.ok(manifest.cloud_only.includes(f), f);
    }
  });
});

describe("改写", () => {
  test("SA-03 换成 Codex 开发：只改 runner 行和审查命令的 --author，换回来逐字还原", () => {
    for (const f of WORKFLOWS) {
      const text = read(ROOT, f);
      const flipped = rewrite(text, "codex");
      const a = text.split("\n");
      const b = flipped.split("\n");
      assert.equal(a.length, b.length, f);
      const changed = a.map((l, k) => [l, b[k]]).filter(([x, y]) => x !== y);
      assert.ok(changed.length > 0, f);
      for (const [x, y] of changed) assert.match(x + "\n" + y, /runner:|--author /, f);
      assert.equal(rewrite(flipped, "claude"), text, f);
      const d = describeGraph(flipped);
      assert.ok([...d.workers].every((v) => v === "codex") && [...d.reviewers].every((v) => v === "claude") && [...d.authors].every((v) => v === "openai"), f);
    }
  });

  test("SA-04 setAgents：写 agents.json 和五张图，再跑一次没有改动；核对能抓到手改的 runner；参数不对退出码 2", () => {
    const root = project("flip");
    let r = setAgents(root, "codex");
    assert.equal(r.code, 0, r.message);
    assert.equal(r.message, "已改 6 个文件。开发 codex（Codex），审查和代决 claude（Claude Code）");
    assert.deepEqual(readAgents(root), { worker: "codex", reviewer: "claude" });
    assert.match(read(root, ".ai/cezar/workflows/module-delivery.yaml"), /review-run\.mjs review '\{\{nodes\.pr\.number\}\}' --author openai"/);
    for (const graph of ["module-delivery.yaml", "foundation-delivery.yaml"]) {
      const text = read(root, ".ai/cezar/workflows/" + graph);
      assert.ok(text.includes("judge.mjs round --author openai") && text.includes("judge.mjs next --author openai"), graph + "：判断用干活这一款，--author 跟着改");
    }
    assert.equal(setAgents(root, "codex").message, "本来就是这样，没有改动。开发 codex（Codex），审查和代决 claude（Claude Code）");
    assert.equal(run([], { root }).code, 0);
    const f = join(root, ".ai/cezar/workflows/smoke.yaml");
    writeFileSync(f, readFileSync(f, "utf8").replace("runner: claude", "runner: codex"));
    r = run(["--check"], { root });
    assert.equal(r.code, 1);
    assert.match(r.message, /smoke\.yaml：审查或代决节点有 runner codex，应是 claude/);
    assert.equal(setAgents(root, "gemini").code, 2);
    assert.equal(run(["--nope"], { root }).code, 2);
    assert.equal(run(["claude", "codex"], { root }).code, 2);
    assert.equal(run(["--print-paths"], { root }).message, "git add -- " + FILES.join(" "));
  });

  test("SA-05 提交脚本读的 agents.json：缺了或写成同一款都报错，报错里带文件名（提交服务把它当作要使用者改的配置错误）", () => {
    const root = project("bad");
    writeFileSync(join(root, AGENTS_FILE), JSON.stringify({ worker: "claude", reviewer: "claude" }));
    assert.throws(() => readAgents(root), /\.ai\/cezar\/agents\.json must name two different CLIs/);
    writeFileSync(join(root, AGENTS_FILE), "{");
    assert.throws(() => readAgents(root), /Cannot read \.ai\/cezar\/agents\.json/);
    assert.match(check(root)[0], /读不到 \.ai\/cezar\/agents\.json/);
    const submit = read(ROOT, ".ai/bin/submit-modules.mjs");
    // 只在开跑前的核对里才调用，模块能加载不代表导入齐了：直接看 import 列表
    const fromBatchIo = /import \{([^}]*)\} from '\.\/batch-io\.mjs';/.exec(submit)?.[1] ?? "";
    assert.ok(fromBatchIo.split(/[\s,]+/).includes("readAgents"), "submit-modules.mjs 要从 batch-io.mjs 导入 readAgents");
    assert.ok(submit.includes("error.message.includes('.ai/cezar/agents.json')"));
    assert.ok(submit.includes("config.defaultRunner !== worker") && submit.includes("local.namerModels?.[worker]"));
    assert.ok(read(ROOT, ".ai/bin/batch-io.mjs").includes("runner: readAgents(repo).worker"));
  });

  test("SA-06 真实命令行", () => {
    const root = project("cli");
    const cli = (...args) => spawnSync(process.execPath, [join(root, ".ai/bin/set-agents.mjs"), ...args], { cwd: root, encoding: "utf8" });
    let r = cli();
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^开发 claude（Claude Code），审查和代决 codex（Codex）；五张图对得上。/);
    r = cli("codex");
    assert.equal(r.status, 0, r.stderr);
    r = cli("--check");
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^开发 codex/);
    assert.equal(cli("x", "y").status, 2);
  });
});
