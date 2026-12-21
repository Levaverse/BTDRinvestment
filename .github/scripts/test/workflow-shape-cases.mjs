// guard.yml 的形状（2.3a 阶段 2）：新增的 preview、preview-publish 两个作业不拖累守卫运行的结论、不检出 PR 代码，
// decide、publish 两个作业与改动前逐字相同。静态读文本，不解析 YAML（模板里不装依赖）；真实的 YAML 解析在验收命令里跑。
// 2.15 的改动：decide 里发布 PR 分支的三行（算共同祖先、查第一父链、比 .github 差异）换成一行 release-preview.mjs release-check，其余逐字不变；
// 修复 2（2.15 复审 2，发现 2）：发布 PR 分支先取 main 的当前头并检出它，再跑 release-check 与 schema 核验——判定代码与目标取自 main 的同一个提交；release-check 要求检出的就是
// 它取到的 main 头；guard-evidence.json 另记 target（实际判定的目标），base 仍是事件快照。
// 修复 1（审查发现 1）：release-check 不再收事件快照 $PR_BASE，每次取 main 的当前头（见 release-preview.mjs）；decide 的步骤加 id: check、作业输出 target，
// publish 把 target 绑进 guard 状态的描述（release target=<40 位>）与同名检查的 output.summary，让绿灯可以被后续核对是对哪个 main 头算的。
// preview 的权限在 contents: read 之外加 actions、statuses 只读（发布 PR 的预演要读 integration-schema 状态与它指向的运行）。
// migrate-integration.yml 的形状（2.13）：verify 暴露信号输出，publish 在 verify 失败时也给已验证的信号提交发失败状态、只给非前缀条目发状态、
// 跳过判断取最新一条状态。
// 预览槽位的三个工作流与 e2e.yml 的新步骤（M5 3.2 第 3 步）：作业都带 PREVIEW_SCHEMA_MODE 条件，request 没有密钥且只读，apply 与 reap 只在 main 上、用 db-admin 环境。
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { releaseGuardTarget } from "../release-preview.mjs";

const guard = readFileSync(new URL("../../workflows/guard.yml", import.meta.url), "utf8");
// 阶段 2 开始前保存的 guard.yml 全文（当时只有 decide、publish 两个作业）。
const baseline = readFileSync(new URL("./helpers/guard-yml-baseline.txt", import.meta.url), "utf8");

// jobs: 之下，每个顶格两空格的键是一个作业；返回 作业名 → 作业文本（去掉末尾空白）。
function jobs(text) {
  const lines = text.split("\n");
  const blocks = new Map();
  let current = null;
  for (const line of lines.slice(lines.indexOf("jobs:") + 1)) {
    const key = /^  ([A-Za-z0-9_-]+):\s*$/.exec(line);
    if (key) {
      current = key[1];
      blocks.set(current, [line]);
    } else if (current) {
      blocks.get(current).push(line);
    }
  }
  return new Map([...blocks].map(([name, block]) => [name, block.join("\n").trimEnd()]));
}

const now = jobs(guard);
const before = jobs(baseline);

// 作业里某个子块（如 permissions:）的内容行：键在四个空格，内容在六个空格。
function subBlock(job, key) {
  const lines = job.split("\n");
  const at = lines.indexOf("    " + key + ":");
  assert.notEqual(at, -1, "没有 " + key);
  const content = [];
  for (const line of lines.slice(at + 1)) {
    if (!line.startsWith("      ")) break;
    content.push(line.trim());
  }
  return content;
}

// 所有 run: | 脚本里的行。
function runScripts(job) {
  const lines = job.split("\n");
  const scripts = [];
  for (let i = 0; i < lines.length; i += 1) {
    const found = /^(\s*)(?:- )?run: \|\s*$/.exec(lines[i]);
    if (!found) continue;
    const indent = found[1].length + (lines[i].includes("- run") ? 2 : 0);
    const body = [];
    for (const line of lines.slice(i + 1)) {
      if (line.trim() !== "" && line.length - line.trimStart().length <= indent) break;
      body.push(line);
    }
    scripts.push(body.join("\n"));
  }
  return scripts;
}

describe("guard.yml 的作业", () => {
  test("四个作业：decide、publish 之后新增 preview、preview-publish", () => {
    assert.deepEqual([...now.keys()], ["decide", "publish", "preview", "preview-publish"]);
    assert.deepEqual([...before.keys()], ["decide", "publish"]);
  });
  // 去掉 YAML 注释行（作业里只有说明，不影响运行）。
  const withoutComments = (text) => text.split("\n").filter((line) => !line.trim().startsWith("#")).join("\n");
  test("decide 与阶段 2 开始前相比只有：发布 PR 分支的三行换成 main 当前头的取回与检出加一行 release-check（只收 $PR_HEAD）、步骤加 id: check、作业加输出 target、证据文件加 target（2.15、修复 1、修复 2）", () => {
    const old = [
      '            common=$(git merge-base "$PR_BASE" "$PR_HEAD")',
      '            git rev-list --first-parent "$PR_HEAD" | grep -Fx "$common" >/dev/null',
      '            git diff --quiet "$common" "$PR_HEAD" -- .github',
    ].join("\n");
    assert.ok(before.get("decide").includes(old), "基线里没有旧的三行");
    const expected = before.get("decide")
      .replace(old, () => '            node .github/scripts/release-preview.mjs release-check "$PR_HEAD"')
      .replace('          test "$(git rev-parse HEAD)" = "$PR_BASE"\n', () => '          test "$(git rev-parse HEAD)" = "$PR_BASE"\n          TARGET="$PR_BASE"\n')
      .replace('            test "$(git rev-parse refs/guard/integration)" = "$PR_HEAD"\n', () => [
        '            test "$(git rev-parse refs/guard/integration)" = "$PR_HEAD"',
        "            git fetch --no-tags origin refs/heads/main:refs/guard/main",
        "            git checkout --quiet --detach refs/guard/main",
        '            TARGET="$(git rev-parse HEAD)"',
        "",
      ].join("\n"))
      .replace('--arg base "$PR_BASE" --arg pr "$PR_NUMBER"             \'{head:$head, base:$base, pullRequest:$pr}\'', () => '--arg base "$PR_BASE" --arg target "$TARGET" --arg pr "$PR_NUMBER"             \'{head:$head, base:$base, target:$target, pullRequest:$pr}\'')
      .replace("      statuses: read\n    steps:\n", () => "      statuses: read\n    outputs:\n      target: ${{ steps.check.outputs.target }}\n    steps:\n")
      .replace("      - env:\n          GH_TOKEN:", () => "      - id: check\n        env:\n          GH_TOKEN:");
    assert.notEqual(expected, before.get("decide"));
    assert.equal(withoutComments(now.get("decide")), expected);
  });
  test("publish 与阶段 2 开始前相比只多了把 decide 取到的 main 头绑进状态描述与同名检查摘要的部分（修复 1）", () => {
    const expected = before.get("publish")
      .replace("      DECISION: ${{ needs.decide.result }}\n", () => "      DECISION: ${{ needs.decide.result }}\n      TARGET_SHA: ${{ needs.decide.outputs.target }}\n")
      .replace('          url="$GITHUB_SERVER_URL', () => [
        "          status_extra=()",
        "          check_extra=()",
        '          if [[ "$TARGET_SHA" =~ ^[a-f0-9]{40}$ ]]; then',
        '            status_extra=(-f description="release target=$TARGET_SHA")',
        '            check_extra=(-f "output[title]=guard" -f "output[summary]=release target=$TARGET_SHA")',
        "          fi",
        '          url="$GITHUB_SERVER_URL',
      ].join("\n"))
      .replace('-f context=guard -f target_url="$url"\n', () => '-f context=guard -f target_url="$url" "${status_extra[@]}"\n')
      .replace('-f details_url="$url"\n', () => '-f details_url="$url" "${check_extra[@]}"\n');
    assert.notEqual(expected, before.get("publish"));
    assert.equal(withoutComments(now.get("publish")), expected);
  });
  test("触发事件、顶层权限没变", () => {
    const head = (text) => text.slice(0, text.indexOf("jobs:"));
    assert.equal(head(guard), head(baseline));
  });
});

describe("decide 的发布 PR 分支（2.15）", () => {
  const [script] = runScripts(now.get("decide"));
  const branch = /if \[\[ "\$BASE_BRANCH" == main && "\$HEAD_BRANCH" == integration \]\]; then\n([\s\S]*?)\n\s*else\n/.exec(script)?.[1];
  test("先核对头就是 integration 当前头，再取 main 的当前头并检出它（判定代码与目标同一个提交），调 release-check（只给头），最后保留 preview-evidence.mjs schema（修复 2）", () => {
    assert.ok(branch, script);
    const lines = branch.split("\n").map((line) => line.trim());
    assert.deepEqual(lines, [
      "git fetch --no-tags origin refs/heads/integration:refs/guard/integration",
      'test "$(git rev-parse refs/guard/integration)" = "$PR_HEAD"',
      "git fetch --no-tags origin refs/heads/main:refs/guard/main",
      "git checkout --quiet --detach refs/guard/main",
      'TARGET="$(git rev-parse HEAD)"',
      'node .github/scripts/release-preview.mjs release-check "$PR_HEAD"',
      'node .github/scripts/preview-evidence.mjs schema "$PR_HEAD"',
    ]);
  });
  test("判定脚本都在检出 main 当前头之后才运行：release-check、schema 核验的位置在 git checkout --detach 之后（旧代码不再给新目标签发）", () => {
    const checkout = branch.indexOf("git checkout --quiet --detach refs/guard/main");
    assert.ok(checkout !== -1 && checkout < branch.indexOf("release-check") && checkout < branch.indexOf("preview-evidence.mjs schema"), branch);
  });
  test("证据文件分记两个值：base 是事件快照 $PR_BASE，target 是实际判定的目标 $TARGET（发布 PR 是检出的 main 头，其余 PR 就是 $PR_BASE）", () => {
    assert.match(script, /^\s*TARGET="\$PR_BASE"$/m);
    assert.match(script, /jq -n --arg head "\$PR_HEAD" --arg base "\$PR_BASE" --arg target "\$TARGET" --arg pr "\$PR_NUMBER"\s+'\{head:\$head, base:\$base, target:\$target, pullRequest:\$pr\}' > guard-evidence\.json/);
    assert.ok(script.indexOf('TARGET="$PR_BASE"') < script.indexOf("if [[ \"$BASE_BRANCH\""), "缺省值在分支之前设好");
  });
  test("发布 PR 分支里不出现事件快照 $PR_BASE（它是 PR 事件发生时 main 的头，main 之后前进它不会变）", () => {
    assert.ok(!branch.includes("PR_BASE"), branch);
  });
  test("旧的 .github 判定（共同祖先到头之间的 git diff）不再出现", () => {
    assert.ok(!script.includes("git diff --quiet"), script);
    assert.ok(!script.includes("grep -Fx"), script);
  });
});

describe("发布 PR 的绿灯绑定 main 的目标头（修复 1，审查发现 1）", () => {
  const decide = now.get("decide");
  const publish = now.get("publish");
  test("decide：判定步骤带 id: check，作业输出 target 取自它（release-check 把 main 的当前头写进 $GITHUB_OUTPUT）", () => {
    assert.match(decide, /^      - id: check\n        env:\n/m);
    assert.deepEqual(subBlock(decide, "outputs"), ["target: ${{ steps.check.outputs.target }}"]);
  });
  test("publish：TARGET_SHA 取自 decide 的输出（经 env，run 脚本里没有 ${{ }}）；只在它是 40 位小写十六进制时才写描述", () => {
    assert.match(publish, /^      TARGET_SHA: \$\{\{ needs\.decide\.outputs\.target \}\}$/m);
    const [script] = runScripts(publish);
    assert.ok(!script.includes("${{"), script);
    assert.match(script, /if \[\[ "\$TARGET_SHA" =~ \^\[a-f0-9\]\{40\}\$ \]\]; then/);
  });
  test("publish：guard 状态的 description 与同名检查的 output.summary 都是 release target=<TARGET_SHA>；两个接口调用都带上", () => {
    const [script] = runScripts(publish);
    assert.ok(script.includes('status_extra=(-f description="release target=$TARGET_SHA")'), script);
    assert.ok(script.includes('check_extra=(-f "output[title]=guard" -f "output[summary]=release target=$TARGET_SHA")'), script);
    assert.match(script, /statuses\/\$HEAD_SHA" .*-f context=guard .*"\$\{status_extra\[@\]\}"$/m);
    assert.match(script, /check-runs" .*-f name=guard .*"\$\{check_extra\[@\]\}"$/m);
  });
  test("publish：结论仍只取决于 decide 的结果（绑定只加描述，不改红绿）", () => {
    const [script] = runScripts(publish);
    assert.ok(script.includes('if [[ "$DECISION" == success ]]; then result=success; fi'));
    assert.match(script, /\n          test "\$result" = success\n?$/);
  });
  test("写出来的描述能被 releaseGuardTarget 读回：release target=<40 位>；别的写法、大写、短号、多余文字都读不出", () => {
    const sample = "0123456789abcdef0123456789abcdef01234567";
    const [script] = runScripts(publish);
    const written = /description="?(release target=\$TARGET_SHA)"?\)/.exec(script)?.[1];
    assert.ok(written, script);
    assert.equal(releaseGuardTarget(written.replace("$TARGET_SHA", sample)), sample);
    for (const text of [
      "", "release target=", "release target=" + sample.slice(1), "release target=" + sample + "0", "release target=" + sample.toUpperCase(), " release target=" + sample,
      "release target=" + sample + " ", "target=" + sample, "release  target=" + sample, "release target=" + sample + "\nx", "preview unavailable", undefined, null, 5,
    ]) assert.equal(releaseGuardTarget(text), null, JSON.stringify(text));
  });
});

describe("preview 作业", () => {
  const job = now.get("preview");
  test("作业级 continue-on-error: true，超时 5 分钟", () => {
    assert.match(job, /^    continue-on-error: true$/m);
    assert.match(job, /^    timeout-minutes: 5$/m);
  });
  test("权限只有只读：contents、actions、statuses（actions、statuses 读发布 PR 头上的 integration-schema；写权限只在 preview-publish）", () => {
    assert.deepEqual(subBlock(job, "permissions"), ["contents: read", "actions: read", "statuses: read"]);
    assert.ok(!/write/.test(subBlock(job, "permissions").join("\n")));
  });
  test("检出 main（与发布链同一份分类代码），不检出 PR 的任何引用", () => {
    assert.match(job, /uses: actions\/checkout@v4\n        with:\n          ref: main\n          fetch-depth: 0\n/);
    assert.equal((job.match(/actions\/checkout/g) ?? []).length, 1);
    assert.ok(!/ref: \$\{\{/.test(job));
    assert.ok(!/ref: .*head/i.test(job));
  });
  test("PR 头只作 Git 对象取回并核对，再调用脚本；脚本失败不让作业失败", () => {
    const [script] = runScripts(job);
    assert.match(script, /git fetch --no-tags origin "refs\/pull\/\$PR_NUMBER\/head:refs\/guard\/head"/);
    assert.match(script, /test "\$\(git rev-parse refs\/guard\/head\)" = "\$PR_HEAD"/);
    assert.match(script, /node \.github\/scripts\/release-preview\.mjs pr "\$PR_HEAD" "\$BASE_BRANCH" "\$HEAD_BRANCH" "\$PR_NUMBER" \|\| true/);
    assert.equal((script.match(/\bnode\b/g) ?? []).length, 1, "只运行 release-preview.mjs 一次");
  });
  test("只暴露 state 与 summary 两个输出", () => {
    assert.deepEqual(subBlock(job, "outputs"), [
      "state: ${{ steps.preview.outputs.state }}",
      "summary: ${{ steps.preview.outputs.summary }}",
    ]);
  });
  test("run 脚本里没有 ${{ }}：表达式只出现在 env 下", () => {
    for (const script of runScripts(job)) assert.ok(!script.includes("${{"), script);
  });
});

describe("preview-publish 作业", () => {
  const job = now.get("preview-publish");
  test("作业级 continue-on-error: true，依赖 preview，无论成败都运行", () => {
    assert.match(job, /^    continue-on-error: true$/m);
    assert.match(job, /^    needs: preview$/m);
    assert.match(job, /^    if: \$\{\{ always\(\) && !cancelled\(\) \}\}$/m);
  });
  test("不检出任何代码，也不装 Node", () => {
    assert.ok(!job.includes("actions/checkout"));
    assert.ok(!job.includes("actions/setup-node"));
  });
  test("权限只有 statuses: write 与 checks: write", () => {
    assert.deepEqual(subBlock(job, "permissions"), ["statuses: write", "checks: write"]);
  });
  test("发 release-preview 的状态与同名检查；脚本末尾不 test 结果", () => {
    const [script] = runScripts(job);
    assert.match(script, /-f context=release-preview/);
    assert.match(script, /-f name=release-preview/);
    assert.ok(!/^\s*test "\$result"/m.test(script));
    assert.match(script, /preview unavailable/);
  });
  test("摘要进状态描述之前再过滤一遍：只留 [A-Za-z0-9:/#._=+ -]，截到 140 字", () => {
    const [script] = runScripts(job);
    assert.match(script, /tr -cd 'A-Za-z0-9:\/#\._=\+ -' \| cut -c1-140/);
  });
  test("run 脚本里没有 ${{ }}：表达式只出现在 env 下", () => {
    for (const script of runScripts(job)) assert.ok(!script.includes("${{"), script);
  });
});

describe("两个新作业都不产生新的必过检查", () => {
  test("作业名与 context 都不是 guard", () => {
    for (const name of ["preview", "preview-publish"]) {
      assert.ok(!/-f context=guard\b/.test(now.get(name)), name);
      assert.ok(!/-f name=guard\b/.test(now.get(name)), name);
    }
  });
});

describe("migrate-integration.yml（2.13）", () => {
  const text = readFileSync(new URL("../../workflows/migrate-integration.yml", import.meta.url), "utf8");
  const all = jobs(text);
  const verify = all.get("verify");
  const publish = all.get("publish");

  test("作业仍是 verify、rehearse、migrate、advisors、publish 五个；工作流级权限仍全是只读", () => {
    assert.deepEqual([...all.keys()], ["verify", "rehearse", "migrate", "advisors", "publish"]);
    const head = text.slice(0, text.indexOf("jobs:"));
    assert.ok(!/write/.test(head), "工作流级权限不得有 write");
    assert.match(head, /^permissions:\n  contents: read\n  actions: read\n  checks: read\n  pull-requests: read\n  statuses: read\n/m);
  });

  test("verify：脚本步骤带 id: chain，作业输出 signal_verified、signal_sha、reason、skip 取自它", () => {
    assert.match(verify, /^      - id: chain\n        env:\n/m);
    assert.deepEqual(subBlock(verify, "outputs"), [
      "signal_verified: ${{ steps.chain.outputs.signal_verified }}",
      "signal_sha: ${{ steps.chain.outputs.signal_sha }}",
      "reason: ${{ steps.chain.outputs.reason }}",
      "skip: ${{ steps.chain.outputs.skip }}",
    ]);
    assert.match(verify, /run: node \.github\/scripts\/trusted-release\.mjs integration\n/);
  });

  test("verify：env 里有 RELEASE_CHAIN_MODE，取自仓库变量", () => {
    assert.match(verify, /^          RELEASE_CHAIN_MODE: \$\{\{ vars\.RELEASE_CHAIN_MODE \}\}$/m);
  });

  test("verify 仍只在 main 上、信号运行成功时运行；运行脚本之后才上传产物", () => {
    assert.match(verify, /^    if: github\.ref == 'refs\/heads\/main' && github\.event\.workflow_run\.conclusion == 'success'$/m);
    assert.ok(verify.indexOf("trusted-release.mjs integration") < verify.indexOf("actions/upload-artifact"));
  });

  test("publish 的 if：信号已验证（signal_verified == 'true'），不再要求 verify 成功", () => {
    const condition = /^    if: (.*)$/m.exec(publish)?.[1];
    assert.ok(condition, "没有 if");
    assert.ok(condition.includes("needs.verify.outputs.signal_verified == 'true'"), condition);
    assert.ok(condition.includes("always()") && condition.includes("!cancelled()"), condition);
    assert.ok(!condition.includes("needs.verify.result == 'success'"), condition);
  });

  test("publish：只有 statuses: write 权限，不检出代码；第一个下载产物的步骤只在 verify 成功时运行", () => {
    assert.deepEqual(subBlock(publish, "permissions"), ["statuses: write"]);
    assert.ok(!publish.includes("actions/checkout"));
    assert.match(publish, /^      - if: needs\.verify\.result == 'success'\n        uses: actions\/download-artifact@v4\n        with:\n          name: verified-integration-input\n/m);
  });

  test("publish：reason、signal_sha 都经 env 传入脚本；run 脚本里没有 ${{ }}", () => {
    assert.match(publish, /^          SIGNAL_SHA: \$\{\{ needs\.verify\.outputs\.signal_sha \}\}$/m);
    assert.match(publish, /^          REASON: \$\{\{ needs\.verify\.outputs\.reason \}\}$/m);
    assert.match(publish, /^          VERIFY_RESULT: \$\{\{ needs\.verify\.result \}\}$/m);
    for (const script of runScripts(publish)) assert.ok(!script.includes("${{"), script);
  });

  test("publish：verify 不成功时，只在 failure 时对信号提交发失败状态（描述缺省 release chain verification failed），然后退出 1", () => {
    const [script] = runScripts(publish);
    const branch = /if \[\[ "\$VERIFY_RESULT" != success \]\]; then\n([\s\S]*?)\n          fi\n          state=failure/.exec(script)?.[1];
    assert.ok(branch, script);
    assert.match(branch, /if \[\[ "\$VERIFY_RESULT" == failure \]\]; then/);
    assert.match(branch, /description="\$\{REASON:-release chain verification failed\}"/);
    assert.match(branch, /gh api "repos\/\$GITHUB_REPOSITORY\/statuses\/\$SIGNAL_SHA" -f state=failure -f context=integration-schema -f target_url="\$url" -f description="\$\{description:0:140\}"/);
    assert.match(branch, /^ *exit 1$/m);
    assert.ok(script.indexOf('url="$GITHUB_SERVER_URL/$GITHUB_REPOSITORY/actions/runs/$GITHUB_RUN_ID"') < script.indexOf("gh api"), "目标链接先于任何 gh api 调用定义");
  });

  test("publish：循环只遍历非前缀条目（select(.trusted != true)）", () => {
    const [script] = runScripts(publish);
    assert.ok(script.includes("jq -er '.[] | select(.trusted != true) | .sha' verified-releases.json > shas.txt"), script);
    assert.ok(!script.includes("jq -er '.[].sha'"));
  });

  test("publish：跳过判断取第一条（最新一条）integration-schema 状态，而不是任意一条", () => {
    const [script] = runScripts(publish);
    assert.ok(script.includes('first(.[] | select(.context == "integration-schema"))'), script);
    assert.ok(script.includes('.state == "success" and .creator.login == "github-actions[bot]"'));
    assert.ok(!script.includes("any("), "不得再用 any(...)");
  });

  test("publish：失败时仍只给触发提交发状态；末尾仍以 state 是否成功决定退出码", () => {
    const [script] = runScripts(publish);
    assert.ok(script.includes('if [[ "$state" == failure && "$sha" != "$SIGNAL_SHA" ]]; then continue; fi'));
    assert.match(script, /\n          test "\$state" = success\n?$/);
  });
});

describe("一层结构的工作流（2.3a 阶段 4 第 27 项）", () => {
  const read = (name) => readFileSync(new URL("../../workflows/" + name, import.meta.url), "utf8");
  const merged = read("integration-merged.yml");
  const chain = read("migrate-integration.yml");
  const manual = read("migrate.yml");
  const chainJobs = jobs(chain);

  test("integration-merged.yml：推送到 integration 或 main 都发信号；信号作业接受这两条分支，不接受别的", () => {
    assert.match(merged, /^    branches: \[integration, main\]$/m);
    assert.match(merged, /run: test "\$GITHUB_REF" = refs\/heads\/integration \|\| test "\$GITHUB_REF" = refs\/heads\/main$/m);
    assert.match(merged, /^permissions: \{\}$/m);
  });
  test("migrate-integration.yml：workflow_run 也监听 main；仍只在 main 上、信号成功时运行", () => {
    assert.match(chain, /^    workflows: \[integration merged\]\n    types: \[completed\]\n    branches: \[integration, main\]$/m);
    assert.match(chainJobs.get("verify"), /^    if: github\.ref == 'refs\/heads\/main' && github\.event\.workflow_run\.conclusion == 'success'$/m);
  });
  test("migrate-integration.yml：skip 时只有 verify 跑，不上传清单；rehearse、migrate、publish 都带 skip != 'true' 的条件", () => {
    assert.match(chainJobs.get("verify"), /^      - if: steps\.chain\.outputs\.skip != 'true'\n        uses: actions\/upload-artifact@v4\n/m);
    for (const name of ["rehearse", "migrate", "publish"]) assert.ok(/^    if: .*needs\.verify\.outputs\.skip != 'true'/m.test(chainJobs.get(name)), name);
    assert.match(chainJobs.get("migrate"), /^    needs: \[verify, rehearse\]$/m);
  });
  test("两个工作流的 verify 都把 MACHINE_GITHUB_LOGIN 传给发布链（机器账号合并的维护类与报告才认得出）", () => {
    assert.match(chainJobs.get("verify"), /^          MACHINE_GITHUB_LOGIN: \$\{\{ vars\.MACHINE_GITHUB_LOGIN \}\}$/m);
    assert.match(jobs(manual).get("verify"), /^          MACHINE_GITHUB_LOGIN: \$\{\{ vars\.MACHINE_GITHUB_LOGIN \}\}$/m);
  });
  // 修复 1（审查发现 3、4）：生产写入之前，从现在的 origin/main 重新复核触发者、档位、预授权文件数，并把结果交给迁移器（迁移器在事务里按账本核对）。
  test("migrate.yml 的生产写入步骤：写入之前先取 main 的当前头、导出可信副本、用副本里的 trusted-release.mjs production-recheck 复核，再导出 PRODUCTION_ACTOR 与 PRODUCTION_FILE_CAP", () => {
    const migrate = jobs(manual).get("migrate");
    const script = runScripts(migrate).find((text) => text.includes("migrate-schema.mjs \"$target\""));
    assert.ok(script, "找不到生产写入脚本");
    const at = (text) => {
      const index = script.indexOf(text);
      assert.notEqual(index, -1, "缺：" + text);
      return index;
    };
    const order = [
      "fetch --no-tags origin +refs/heads/main:refs/remotes/origin/main",
      "main_ref=\"$(git show-ref --verify refs/remotes/origin/main)\"",
      "git archive \"$main_sha\" .github/scripts .ai/bin/batch-state.mjs | tar -x -C \"$trusted\"",
      "limit=$(GH_TOKEN=\"$GIT_READ_TOKEN\" node \"$trusted/.github/scripts/trusted-release.mjs\" production-recheck verified-context.json)",
      "actor=$(jq -er '.actor' <<<\"$limit\")",
      "export PRODUCTION_ACTOR=\"$actor\" PRODUCTION_FILE_CAP=\"$cap\"",
      "node .github/scripts/migrate-schema.mjs \"$target\"",
    ].map(at);
    assert.deepEqual(order, [...order].sort((a, b) => a - b), "顺序：取 main、导出副本、复核、导出变量、迁移");
    assert.ok(at("production-recheck") < at("else"), "复核只在 production 分支里");
    // 固定这次抓取的提交：解包只用提交号；脚本代码里除了全名 refs/remotes/origin/main 之外不出现简写 origin/main（同名标签、本地分支会先匹配它）
    const code = script.split("\n").filter((line) => !/^\s*#/.test(line)).join("\n");
    assert.ok(!/(?<!refs\/remotes\/)origin\/main/.test(code), "生产写入脚本里不能出现简写 origin/main");
    assert.ok(code.includes('"$(git cat-file -t "$main_sha")" == commit'), "固定的对象要核对是提交");
    assert.ok(!script.includes("node .github/scripts/trusted-release.mjs production-recheck"), "复核运行的是 main 当前提交里的副本，不是触发提交工作区里的那份");
  });
  // 第二轮审查高 3：复核要拿到核验清单时记下的档位（verified-context.json），它和清单一起上传、一起下载。
  test("migrate.yml：verify 把 verified-context.json 与清单一起上传，复核命令带它；迁移作业从同一份产物下载", () => {
    const upload = manual.slice(manual.indexOf("          name: verified-manual-input"));
    assert.match(upload, /^ {10}path: \|\n {12}verified-releases\.json\n {12}verified-context\.json\n {10}if-no-files-found: error$/m);
    assert.ok(jobs(manual).get("migrate").includes("          name: verified-manual-input"));
    const script = runScripts(jobs(manual).get("migrate")).find((text) => text.includes("production-recheck"));
    assert.ok(script.includes("production-recheck verified-context.json)"), "复核命令带着记录文件");
  });
  // 第二轮审查中 9：私有仓库取 main 要凭据。检出仍是 persist-credentials: false；只读令牌只在生产模式给到这一步，只用于取 main 与复核这两条命令，复核之后立即 unset。
  test("migrate.yml 的生产写入步骤：只读令牌只在生产模式给、只用于 fetch 与复核两条命令（-c 配置，不落盘），复核后 unset，迁移器与 supabase 之前就拿不到；检出仍 persist-credentials: false", () => {
    const migrate = jobs(manual).get("migrate");
    assert.match(migrate, /^ {10}GIT_READ_TOKEN: \$\{\{ inputs\.mode == 'production' && github\.token \|\| '' \}\}$/m);
    assert.equal((manual.match(/^ +persist-credentials: false$/gm) ?? []).length, 2, "两个检出都不留凭据");
    const script = runScripts(migrate).find((text) => text.includes("production-recheck"));
    assert.ok(script.includes("git -c \"http.${GITHUB_SERVER_URL}/.extraheader=$header\" fetch --no-tags origin +refs/heads/main:refs/remotes/origin/main"));
    assert.ok(script.includes("GH_TOKEN=\"$GIT_READ_TOKEN\" node \"$trusted/"), "令牌只作为复核这一条命令的环境");
    assert.ok(script.includes("echo \"::add-mask::$header\""), "请求头也要在日志里遮住");
    assert.ok(script.indexOf("unset GIT_READ_TOKEN header") > script.indexOf("production-recheck"), "复核之后立即 unset");
    assert.ok(script.indexOf("unset GIT_READ_TOKEN header") < script.indexOf("migrate-schema.mjs \"$target\""), "迁移器启动时已经没有令牌");
    assert.ok(!/export [^\n]*GIT_READ_TOKEN/.test(script) && !/GIT_READ_TOKEN[^\n]*>>/.test(script), "不 export、不写进文件");
    assert.equal(migrate.split("GIT_READ_TOKEN: ").length, 2, "只有这一步带这个变量");
  });
  test("migrate.yml 的生产写入步骤：env 带两个账号变量（复核要认出维护者与机器账号）；复核结果用单独的赋值接住（出错时 bash -e 会停下，不会用空值继续）", () => {
    const migrate = jobs(manual).get("migrate");
    const step = migrate.slice(migrate.indexOf("          MODE: ${{ inputs.mode }}\n          MAINTAINER_GITHUB_LOGIN"));
    assert.match(step, /^          MAINTAINER_GITHUB_LOGIN: \$\{\{ vars\.MAINTAINER_GITHUB_LOGIN \}\}$/m);
    assert.match(step, /^          MACHINE_GITHUB_LOGIN: \$\{\{ vars\.MACHINE_GITHUB_LOGIN \}\}$/m);
    const script = runScripts(migrate).find((text) => text.includes("production-recheck"));
    assert.match(script, /^ *limit=\$\(GH_TOKEN="\$GIT_READ_TOKEN" node /m, "limit= 是单独的赋值（令牌只作为这条命令的环境）");
    assert.match(script, /^ *actor=\$\(jq -er /m);
    assert.ok(!/export \w+=\$\(node/.test(script), "不要 export X=$(node …)：它会吞掉失败的退出码");
    assert.ok(!script.includes("set +e"));
  });
  test("migrate.yml：被迁移的提交要么是 PR 头，要么（直接合并产生的提交）在 main 上；run 脚本里没有 ${{ }}", () => {
    const migrate = jobs(manual).get("migrate");
    assert.match(migrate, /if \[\[ "\$\(git rev-parse refs\/verified\/manual\)" != "\$SHA" \]\]; then git merge-base --is-ancestor "\$SHA" origin\/main; fi/);
    for (const name of ["verify", "migrate"]) for (const script of runScripts(jobs(manual).get(name))) assert.ok(!script.includes("${{"), name + "：" + script);
  });
});

describe("预览槽位的三个工作流与 e2e.yml 的新步骤（3.2 第 3 步）", () => {
  const dir = new URL("../../workflows/", import.meta.url);
  const read = (name) => readFileSync(new URL(name, dir), "utf8");
  const request = read("preview-slots-request.yml");
  const apply = read("preview-slots-apply.yml");
  const reap = read("preview-slots-reap.yml");
  const e2e = read("e2e.yml");
  const SWITCH = "vars.PREVIEW_SCHEMA_MODE == 'slots'";
  const jobIf = (job) => /^    if: (.*)$/m.exec(job)?.[1];
  // 去掉 YAML 注释行与行尾空白后的文本（说明文字里会出现 secrets、write 等词）。
  const code = (text) => text.split("\n").filter((line) => !line.trim().startsWith("#")).join("\n");

  test("每个工作流都只有一个作业，作业的 if 都含开关 PREVIEW_SCHEMA_MODE == 'slots'（默认关闭时不运行）", () => {
    for (const [name, text, job] of [["request", request, "request"], ["apply", apply, "apply"], ["reap", reap, "reap"]]) {
      assert.deepEqual([...jobs(text).keys()], [job], name);
      assert.ok(jobIf(jobs(text).get(job))?.includes(SWITCH), name + "：" + jobIf(jobs(text).get(job)));
    }
  });

  describe("preview-slots-request.yml", () => {
    const text = code(request);
    const job = jobs(request).get("request");
    test("触发：pull_request_target，目标 integration，五种动作；工作流级权限只有 contents: read；没有作业级权限块", () => {
      assert.match(request, /^on:\n  pull_request_target:\n    branches: \[integration\]\n    types: \[opened, synchronize, reopened, ready_for_review, closed\]\npermissions:\n  contents: read\njobs:/m);
      assert.ok(!/^    permissions:/m.test(job));
    });
    test("没有任何密钥、没有写权限、没有环境；不装 Node、不跑脚本；只检出 base.sha 且不留凭据", () => {
      assert.ok(!text.includes("secrets."));
      assert.ok(!/write/.test(text));
      assert.ok(!/^    environment:/m.test(job));
      assert.ok(!/setup-node|pnpm|node |git /.test(text));
      assert.equal((job.match(/actions\/checkout/g) ?? []).length, 1);
      assert.match(job, /uses: actions\/checkout@v4\n        with:\n          ref: \$\{\{ github\.event\.pull_request\.base\.sha \}\}\n          persist-credentials: false\n/);
      assert.ok(!/head\.sha \}\}\n\s+persist/.test(job) && !/refs\/pull/.test(text), "不检出 PR 头");
    });
    test("PR 号、动作、头 SHA 经 env 传入脚本并先用正则核对；产物名固定 slot-request，内容只有 pr、action、headSha、beforeSha", () => {
      const [script] = runScripts(job);
      assert.ok(!script.includes("${{"), script);
      assert.ok(script.includes('[[ "$PR_NUMBER" =~ ^[1-9][0-9]{0,8}$ && "$HEAD_SHA" =~ ^[0-9a-f]{40}$ ]]'));
      assert.ok(script.includes('[[ "$ACTION" =~ ^(opened|synchronize|reopened|ready_for_review|closed)$ ]]'));
      assert.ok(script.includes("{pr:$pr, action:$action, headSha:$headSha, beforeSha:$beforeSha}"));
      assert.match(job, /name: slot-request\n          path: slot-request\/slot-request\.json\n          if-no-files-found: error/);
    });
  });

  for (const [label, text, entry] of [["apply", apply, "apply"], ["reap", reap, "reap"]]) {
    describe("preview-slots-" + label + ".yml", () => {
      const job = jobs(text).get(label);
      test("if 里有 github.ref == 'refs/heads/main' 与开关；环境 db-admin；工作流级权限为空，作业只读加 statuses: write", () => {
        assert.equal(jobIf(job), "github.ref == 'refs/heads/main' && " + SWITCH);
        assert.match(job, /^    environment: db-admin$/m);
        assert.match(text, /^permissions: \{\}$/m);
        assert.deepEqual(subBlock(job, "permissions"), ["contents: read", "actions: read", "pull-requests: read", "statuses: write"]);
      });
      test("检出的是 main 的这个提交（github.sha），不留凭据；不检出任何 PR 的引用；入口命令固定", () => {
        assert.match(job, /uses: actions\/checkout@v4\n        with:\n          ref: \$\{\{ github\.sha \}\}\n          fetch-depth: 0\n          persist-credentials: false\n/);
        assert.equal((job.match(/actions\/checkout/g) ?? []).length, 1);
        const script = runScripts(job).at(-1);
        assert.ok(script.trimEnd().endsWith("\n          node .github/scripts/preview-slots-entry.mjs " + entry), "入口命令是脚本的最后一行");
        assert.equal(runScripts(job).filter((one) => one.includes("preview-slots-entry.mjs")).length, 1);
        for (const one of runScripts(job)) assert.ok(!one.includes("${{"), one);
      });
      test("数据库密钥只有 PREVIEW_MIGRATOR_DATABASE_URL，只出现在运行入口的那一步；主机与库名取自仓库变量", () => {
        const secretLines = job.split("\n").filter((line) => line.includes("secrets."));
        assert.deepEqual(secretLines.map((line) => line.trim()), ["PREVIEW_MIGRATOR_DATABASE_URL: ${{ secrets.PREVIEW_MIGRATOR_DATABASE_URL }}"]);
        assert.ok(job.includes("EXPECTED_DATABASE_HOST: ${{ vars.EXPECTED_DATABASE_HOST }}"));
        assert.ok(job.includes("EXPECTED_DATABASE_NAME: ${{ vars.EXPECTED_DATABASE_NAME }}"));
        assert.ok(!/SCHEMA_DATABASE_URL: |TEST_MIGRATOR|PROD_MIGRATOR|SUPABASE_/.test(job));
      });
    });
  }
  test("apply：监听 preview slots request 与 trusted preview status 的 completed；两个名字就是那两个工作流文件里的 name；不设 concurrency（同组只留一个排队，请求会丢）", () => {
    assert.match(apply, /^on:\n  workflow_run:\n    workflows: \[preview slots request, trusted preview status\]\n    types: \[completed\]\n/m);
    assert.match(request, /^name: preview slots request$/m);
    assert.match(read("e2e-status.yml"), /^name: trusted preview status$/m);
    assert.ok(!/concurrency:/.test(code(apply)));
  });
  test("reap：每两小时的定时（17 */2 * * *）加手动触发；同一时刻只跑一个、不取消在跑的", () => {
    assert.match(reap, /^on:\n  schedule:\n    - cron: '17 \*\/2 \* \* \*'\n  workflow_dispatch:\n/m);
    assert.match(reap, /^concurrency:\n  group: preview-slots-reap\n  cancel-in-progress: false\n/m);
  });
  test("PREVIEW_MIGRATOR_DATABASE_URL 只出现在 apply 与 reap 里（别的工作流、别的作业都没有）", () => {
    const names = readdirSync(dir).filter((name) => name.endsWith(".yml") && readFileSync(new URL(name, dir), "utf8").includes("PREVIEW_MIGRATOR_DATABASE_URL"));
    assert.deepEqual(names.sort(), ["preview-slots-apply.yml", "preview-slots-reap.yml"]);
  });

  describe("e2e.yml 的新步骤", () => {
    const deploy = jobs(e2e).get("deploy");
    const steps = code(deploy).split("\n      - ").slice(1).map((step) => "      - " + step);
    const slotStep = steps.filter((step) => step.includes("preview-evidence.mjs slot"));
    test("只多一步，条件同时含开关、integration != 'true'、slot == 'true'（开关没设时这一步不运行，e2e 与原来相同）", () => {
      assert.equal(slotStep.length, 1);
      assert.ok(slotStep[0].startsWith("      - if: " + SWITCH + " && steps.deploy.outputs.integration != 'true' && steps.deploy.outputs.slot == 'true'\n"), slotStep[0]);
      assert.equal(steps.filter((step) => step.includes("PREVIEW_SCHEMA_MODE")).length, 1, "整个 deploy 作业里只有这一步提到开关");
    });
    test("在 integration-schema 等待步骤之后；循环与它相同（20 秒一次，最多 90 次，退出码 3 才继续等）；run 里没有 ${{ }}，表达式只在 env 下", () => {
      const schemaAt = deploy.indexOf("preview-evidence.mjs schema");
      assert.ok(schemaAt !== -1 && schemaAt < deploy.indexOf("preview-evidence.mjs slot"));
      const loop = (step) => step.slice(step.indexOf("          for attempt"));
      const schemaStep = steps.find((step) => step.includes("preview-evidence.mjs schema"));
      assert.equal(loop(slotStep[0]).replace("slot", "schema").replace("preview-schema", "integration-schema"), loop(schemaStep));
      assert.ok(slotStep[0].includes("          DEPLOYMENT_SHA: ${{ steps.deploy.outputs.sha }}\n"));
      for (const script of runScripts(slotStep[0])) assert.ok(!script.includes("${{"), script);
    });
    test("原有的 integration-schema 步骤逐字不变，deploy 作业的输出与权限没变", () => {
      const schemaStep = steps.find((step) => step.includes("preview-evidence.mjs schema"));
      assert.ok(schemaStep.startsWith("      - if: steps.deploy.outputs.integration == 'true'\n"));
      assert.deepEqual(subBlock(deploy, "outputs"), [
        "sha: ${{ steps.deploy.outputs.sha }}", "origin: ${{ steps.deploy.outputs.origin }}", "integration: ${{ steps.deploy.outputs.integration }}", "module: ${{ steps.deploy.outputs.module }}",
      ]);
      assert.deepEqual(subBlock(deploy, "permissions"), ["contents: read", "deployments: read", "pull-requests: read", "statuses: read", "actions: read"]);
    });
  });
});
