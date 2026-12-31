import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { afterAll, describe, expect, it } from "vitest";

// stage0/github/workflows/e2e.yml（E2 由发起人移到 .github/）里地基加的两段，在 bash、node、python3 里实跑。
// 第 8 轮审查 F1：E2 动作 3 把暂存文件 mv 到 .github/workflows/e2e.yml、删掉 stage0/ 之后，这份单测仍要能跑（pnpm verify 不能因此变红）：
// 暂存文件还在就读它（E2 之前 .github/ 里是模板原样，没有地基加的步骤）；不在了就读移过去的那一份。
const ROOT = process.cwd();
const STAGED = "stage0/github/workflows/e2e.yml";
const INSTALLED = ".github/workflows/e2e.yml";
/** 地基加的 e2e 工作流现在在哪：暂存路径还在就用它，否则用 E2 动作 3 移进去的 .github/ 路径。 */
function workflowPath(root: string, exists: (path: string) => boolean = existsSync): string {
  return exists(join(root, STAGED)) ? join(root, STAGED) : join(root, INSTALLED);
}
const YAML = readFileSync(workflowPath(ROOT), "utf8");
const dirs: string[] = [];
const scratch = () => {
  const d = mkdtempSync(join(tmpdir(), "stage0-wf-"));
  dirs.push(d);
  return d;
};
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

describe("E2 动作 3 之后照样能跑（第 8 轮审查 F1）", () => {
  it("F1 暂存文件还在时读暂存的那一份", () => {
    expect(workflowPath("/repo", (p) => p === join("/repo", STAGED))).toBe(join("/repo", STAGED));
  });
  it("F1 移走 stage0/ 之后读 .github/workflows/e2e.yml，内容就是地基加的那一份", () => {
    // 模拟 E2 动作 3：只有 .github/workflows/e2e.yml（内容是现在的暂存文件），没有 stage0/。
    const root = scratch();
    mkdirSync(join(root, ".github/workflows"), { recursive: true });
    writeFileSync(join(root, INSTALLED), YAML);
    expect(existsSync(join(root, "stage0"))).toBe(false);
    const path = workflowPath(root);
    expect(path).toBe(join(root, INSTALLED));
    const moved = readFileSync(path, "utf8");
    // 后面各组用例要找的标记在移过去的文件里都在。
    for (const marker of ["python3 -I - <<'PY'", "SLOT_CHECK: |", "DEPLOYMENT_SHA: ${{ needs.deploy.outputs.sha }}\n        run: |"]) expect(moved, marker).toContain(marker);
  });
  it("F1 本文件不再在模块加载时写死暂存路径去读", () => {
    const self = readFileSync(join(ROOT, "src/lib/testing/stage0-workflows.test.ts"), "utf8");
    expect(self).not.toMatch(/readFileSync\(join\(ROOT, "[^"]+\.yml"\)/);
  });
});

// 第 11 轮审查 F1：E2 动作 3 把暂存文件装进 .github/ 之后，动作 8 要跑的可信用例（.github/scripts/test/）里读 e2e.yml、ci.yml 的几组必须照样全过，
// 不能靠到时再改可信断言（那是改护栏，归维护者）。这里在读文件处把 .github/workflows/{e2e,ci}.yml 换成暂存的那一份，实跑这几组；
// 暂存目录已经移走（E2 之后）就直接跑 .github/ 里的。
const TRUSTED_READERS: ReadonlyArray<[file: string, pattern?: string]> = [
  [".github/scripts/test/workflow-shape-cases.mjs"],
  [".github/scripts/test/required-tests-cases.mjs", "RT-38"],
  [".github/scripts/test/failure-comment-cases.mjs"],
];
const REDIRECT = `import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
const root = process.env.STAGE0_ROOT;
const staged = process.env.STAGED_WORKFLOWS;
const read = fs.readFileSync;
fs.readFileSync = (p, ...a) => {
  const file = p instanceof URL ? fileURLToPath(p) : typeof p === "string" ? resolve(p) : null;
  for (const name of ["e2e.yml", "ci.yml"]) if (file === resolve(root, ".github/workflows", name)) return read(resolve(staged, name), ...a);
  return read(p, ...a);
};
syncBuiltinESMExports();
`;
/** 在 ROOT 跑一组可信用例；stagedDir 里有暂存的工作流（默认 stage0/github/workflows，还在的话）就在读文件处替换进去。 */
function runTrusted(file: string, pattern?: string, stagedDir = existsSync(join(ROOT, STAGED)) ? join(ROOT, "stage0/github/workflows") : undefined) {
  const args = ["--test", ...(pattern ? ["--test-name-pattern", pattern] : []), file];
  if (stagedDir) {
    const loader = join(scratch(), "redirect.mjs");
    writeFileSync(loader, REDIRECT);
    args.unshift("--import", loader);
  }
  return spawnSync("node", args, { cwd: ROOT, encoding: "utf8", env: { ...process.env, STAGE0_ROOT: ROOT, STAGED_WORKFLOWS: stagedDir ?? "", NODE_OPTIONS: "" } });
}

describe("装进 .github/ 之后可信用例照样全过（第 11 轮审查 F1）", () => {
  for (const [file, pattern] of TRUSTED_READERS) {
    it(`F1 ${file}${pattern ? `（${pattern}）` : ""} 对暂存的工作流全过`, () => {
      const r = runTrusted(file, pattern);
      expect(r.status, r.stdout.split("\n").filter((l) => l.startsWith("✖") || /^\s+(Assertion|TypeError)/.test(l)).join("\n")).toBe(0);
      expect(r.stdout).toMatch(/^ℹ pass [1-9]/m);
      expect(r.stdout).toMatch(/^ℹ fail 0$/m);
    });
  }
  it("F1 替换确实生效：把暂存的 deploy 作业改回上一轮的样子（多两项输出），形状用例就红", () => {
    const dir = scratch();
    const broken = YAML.replace("      module: ${{ steps.deploy.outputs.module }}\n", "      module: ${{ steps.deploy.outputs.module }}\n      preview_slot: ${{ steps.slot.outputs.slot }}\n");
    expect(broken).not.toBe(YAML);
    writeFileSync(join(dir, "e2e.yml"), broken);
    writeFileSync(join(dir, "ci.yml"), readFileSync(join(ROOT, existsSync(join(ROOT, "stage0/github/workflows/ci.yml")) ? "stage0/github/workflows/ci.yml" : ".github/workflows/ci.yml")));
    const r = runTrusted(".github/scripts/test/workflow-shape-cases.mjs", undefined, dir);
    expect(r.status).not.toBe(0);
    expect(r.stdout).toContain("原有的 integration-schema 步骤逐字不变，deploy 作业的输出与权限没变");
  });
  it.runIf(existsSync(join(ROOT, STAGED)))("F1 deploy 作业与 .github/ 里模板的 deploy 作业逐字相同；browser 作业的权限仍只有 contents: read", () => {
    // deploy 作业：从 "  deploy:" 到下一行顶格两空格的内容（下一个作业或它前面的注释）为止。
    const deployOf = (text: string) => {
      const start = text.indexOf("  deploy:\n");
      const rest = text.slice(start + 1);
      const end = rest.search(/\n {2}\S/);
      return rest.slice(0, end);
    };
    const template = readFileSync(join(ROOT, INSTALLED), "utf8");
    expect(deployOf(YAML)).toBe(deployOf(template));
    const browser = YAML.slice(YAML.indexOf("  browser:\n"));
    expect(browser).toMatch(/^ {2}browser:\n {4}needs: \[deploy, slot\]\n {4}if: [^\n]+\n {4}runs-on: ubuntu-latest\n {4}timeout-minutes: 20\n {4}permissions:\n {6}contents: read\n {4}steps:/);
  });
});

/** 从 YAML 里 from 位置所在那一行之后，取出缩进不少于 indent 的连续行（块文本），去掉这层缩进。 */
function blockAt(from: number, indent: number): string {
  const out: string[] = [];
  for (const line of YAML.slice(YAML.indexOf("\n", from) + 1).split("\n")) {
    if (line.trim() !== "" && !line.startsWith(" ".repeat(indent))) break;
    out.push(line.slice(indent));
  }
  return out.join("\n");
}
function block(after: string, indent: number): string {
  const at = YAML.indexOf(after);
  expect(at, after).toBeGreaterThanOrEqual(0);
  return blockAt(at, indent);
}
const has = (cmd: string) => spawnSync("bash", ["-c", `command -v ${cmd}`]).status === 0;

describe("上传 Playwright 产物之前脱敏（a4 审计 F9）", () => {
  const TOKEN = "dbg-" + "7".repeat(28);
  const BYPASS = "bypass-" + "8".repeat(25);
  const script = () => {
    const at = YAML.indexOf("python3 -I - <<'PY'");
    expect(at).toBeGreaterThan(0);
    return blockAt(YAML.lastIndexOf("        run: |", at), 10);
  };
  const zipWith = (dir: string, name: string, content: string): string => {
    const out = join(dir, "embedded.zip");
    const r = spawnSync("python3", ["-I", "-c", "import sys,zipfile\nwith zipfile.ZipFile(sys.argv[1],'w') as z: z.writestr(sys.argv[2], sys.argv[3])", out, name, content]);
    expect(r.status, r.stderr?.toString()).toBe(0);
    return readFileSync(out).toString("base64");
  };

  it("a4-F9 脱敏步骤在绑定记录之前、且失败时也运行；上传路径不变", () => {
    const redact = YAML.indexOf("python3 -I - <<'PY'");
    const bind = YAML.indexOf("DEPLOYMENT_SHA: ${{ needs.deploy.outputs.sha }}\n        run: |");
    expect(redact).toBeGreaterThan(YAML.indexOf("corepack pnpm e2e"));
    expect(redact).toBeLessThan(bind);
    expect(YAML.slice(YAML.lastIndexOf("      - ", redact), redact)).toMatch(/if: \$\{\{ always\(\) \}\}/);
    expect(YAML).toMatch(/path: \|\n\s+playwright-report\/\n\s+test-results\/\n\s+e2e-binding\.json\n/);
  });

  it.runIf(has("python3"))("a4-F9 删掉跟踪、文本里的口令换掉、内嵌报告带口令的 index.html 不上传", () => {
    const dir = scratch();
    mkdirSync(join(dir, "test-results/foundation-debug-guard"), { recursive: true });
    mkdirSync(join(dir, "playwright-report/data"), { recursive: true });
    writeFileSync(join(dir, "test-results/foundation-debug-guard/trace.zip"), `PK fill ${TOKEN}`);
    writeFileSync(join(dir, "playwright-report/data/abc.zip"), `PK ${BYPASS}`);
    writeFileSync(join(dir, "test-results/results.json"), JSON.stringify({ step: `Fill "${TOKEN}"`, header: BYPASS }));
    writeFileSync(join(dir, "playwright-report/data/error-context.md"), "no secrets here");
    writeFileSync(join(dir, "playwright-report/index.html"), `<script>window.playwrightReportBase64 = "data:application/zip;base64,${zipWith(dir, "report.json", `{"title":"Fill \\"${TOKEN}\\""}`)}";</script>`);
    const r = spawnSync("bash", ["-c", script()], { cwd: dir, encoding: "utf8", env: { ...process.env, DEBUG_TOKEN: TOKEN, VERCEL_AUTOMATION_BYPASS_SECRET: BYPASS } });
    expect(r.status, r.stderr).toBe(0);
    expect(existsSync(join(dir, "test-results/foundation-debug-guard/trace.zip"))).toBe(false);
    expect(existsSync(join(dir, "playwright-report/data/abc.zip"))).toBe(false);
    expect(existsSync(join(dir, "playwright-report/index.html"))).toBe(false);
    const results = readFileSync(join(dir, "test-results/results.json"), "utf8");
    expect(results).not.toContain(TOKEN);
    expect(results).not.toContain(BYPASS);
    expect(results).toContain("[redacted]");
    expect(readFileSync(join(dir, "playwright-report/data/error-context.md"), "utf8")).toBe("no secrets here");
  });

  it.runIf(has("python3"))("内嵌报告里没有口令的 index.html 照常上传", () => {
    const dir = scratch();
    mkdirSync(join(dir, "playwright-report"), { recursive: true });
    const html = `<script>window.playwrightReportBase64 = "data:application/zip;base64,${zipWith(dir, "report.json", '{"title":"Click"}')}";</script>`;
    writeFileSync(join(dir, "playwright-report/index.html"), html);
    const r = spawnSync("bash", ["-c", script()], { cwd: dir, encoding: "utf8", env: { ...process.env, DEBUG_TOKEN: TOKEN, VERCEL_AUTOMATION_BYPASS_SECRET: BYPASS } });
    expect(r.status, r.stderr).toBe(0);
    expect(readFileSync(join(dir, "playwright-report/index.html"), "utf8")).toBe(html);
  });
});

describe("脱敏失败或清理失败时作业失败、不上传（第六轮审查 F3）", () => {
  const TOKEN = "dbg-" + "6".repeat(28);
  const script = () => blockAt(YAML.lastIndexOf("        run: |", YAML.indexOf("python3 -I - <<'PY'")), 10);
  const stepOf = (marker: string) => {
    const at = YAML.indexOf(marker);
    expect(at, marker).toBeGreaterThanOrEqual(0);
    return YAML.slice(YAML.lastIndexOf("      - ", at), at);
  };
  // 内嵌报告不是合法的 zip：解析时抛错，走"脱敏失败"那条路。
  const broken = (dir: string) => {
    mkdirSync(join(dir, "playwright-report"), { recursive: true });
    writeFileSync(join(dir, "playwright-report/index.html"), '<script>window.playwrightReportBase64 = "data:application/zip;base64,AAAA";</script>');
    mkdirSync(join(dir, "test-results/case"), { recursive: true });
    writeFileSync(join(dir, "test-results/case/results.json"), JSON.stringify({ step: `Fill "${TOKEN}"` }));
  };
  const runIn = (dir: string) => spawnSync("bash", ["-c", script()], { cwd: dir, encoding: "utf8", env: { ...process.env, DEBUG_TOKEN: TOKEN, VERCEL_AUTOMATION_BYPASS_SECRET: "" } });

  // 第 11 轮审查 F1 改正：绑定记录那一步的条件回到模板的 always()（可信用例 RT-38 要求它在测试失败时也写记录；上一轮这里要求它带 redact 条件，
  // 装进 .github/ 后 RT-38 会红）。防的仍是同一件事——可能没脱敏的报告不被上传：上传那一步仍只在脱敏成功时运行，
  // 脱敏之后只写 always() 的只有绑定记录这一步，它不用任何 action、只写哈希，所以不会把报告传出去。
  it("F3 清理不再忽略错误；脱敏步骤有 id，上传只在它成功时运行；之后只写 always() 的只有不上传的绑定记录", () => {
    expect(YAML).not.toMatch(/ignore_errors=True/);
    expect(stepOf("python3 -I - <<'PY'")).toMatch(/- id: redact\n\s+if: \$\{\{ always\(\) \}\}/);
    const bind = stepOf("DEPLOYMENT_SHA: ${{ needs.deploy.outputs.sha }}\n        run: |");
    expect(bind).toMatch(/^ {6}- if: \$\{\{ always\(\) \}\}\n {8}env:\n {10}$/);
    expect(YAML.indexOf("DEPLOYMENT_SHA: ${{ needs.deploy.outputs.sha }}\n        run: |")).toBeGreaterThan(YAML.indexOf("python3 -I - <<'PY'"));
    const upload = YAML.slice(YAML.indexOf("- uses: actions/upload-artifact@v4\n        if:", YAML.indexOf("python3 -I - <<'PY'")));
    expect(upload).toMatch(/^- uses: actions\/upload-artifact@v4\n\s+if: \$\{\{ always\(\) && steps\.redact\.outcome == 'success' \}\}\n\s+with:\n\s+name: playwright-/);
    const after = YAML.slice(YAML.indexOf("python3 -I - <<'PY'")).split("\n      - ").slice(1);
    const plain = after.filter((step) => /if: \$\{\{ always\(\) \}\}/.test(step));
    expect(plain).toHaveLength(1);
    expect(plain[0]).toContain("e2e-binding.json");
    expect(plain[0]).not.toMatch(/uses:|upload|curl|gh /);
    for (const step of after.filter((s) => /uses:/.test(s))) expect(step).toContain("steps.redact.outcome == 'success'");
  });

  it.runIf(has("python3"))("F3 脱敏出错：两个报告目录都删掉，这一步失败", () => {
    const dir = scratch();
    broken(dir);
    const r = runIn(dir);
    expect(r.status, r.stdout + r.stderr).not.toBe(0);
    expect(r.stdout).toContain("report redaction failed");
    expect(existsSync(join(dir, "playwright-report"))).toBe(false);
    expect(existsSync(join(dir, "test-results"))).toBe(false);
  });

  it.runIf(has("python3") && process.getuid?.() !== 0)("F3 脱敏出错而且删不掉残留目录：这一步失败，写明哪个目录还在", () => {
    const dir = scratch();
    broken(dir);
    const locked = join(dir, "test-results/case");
    chmodSync(locked, 0o555);
    try {
      const r = runIn(dir);
      expect(r.status, r.stdout + r.stderr).not.toBe(0);
      expect(r.stdout).toContain("could not remove test-results");
      expect(r.stdout).toContain("unredacted report directories remain: test-results");
      expect(existsSync(join(dir, "playwright-report"))).toBe(false);
    } finally {
      chmodSync(locked, 0o755);
    }
  });

  it.runIf(has("python3"))("F3 脱敏正常：这一步成功（退出码 0），之后照常绑定、上传", () => {
    const dir = scratch();
    mkdirSync(join(dir, "test-results"), { recursive: true });
    writeFileSync(join(dir, "test-results/results.json"), JSON.stringify({ step: `Fill "${TOKEN}"` }));
    const r = runIn(dir);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(readFileSync(join(dir, "test-results/results.json"), "utf8")).not.toContain(TOKEN);
  });
});

describe("槽位与代际取自通过核验的同一份状态列表（a4 审计 F12）", () => {
  const SHA = "a".repeat(40);
  const REPO = "o/r";
  const SERVER = "https://github.example";
  const status = (gen: number, runId: number) => ({
    context: "preview-schema", state: "success", creator: { login: "github-actions[bot]" }, description: `slot=3 gen=${gen} base=abcdef1`,
    target_url: `${SERVER}/${REPO}/actions/runs/${runId}`, url: `https://api.github.example/repos/${REPO}/statuses/${SHA}`,
  });
  const run = { path: ".github/workflows/preview-slots-apply.yml", event: "workflow_run", repository: { full_name: REPO }, conclusion: "success" };

  it("a4-F12 只取一次状态列表；就绪时写出的槽位与代际就是核验过的那一条（之后再变也不影响）", () => {
    const script = block("SLOT_CHECK: |", 12);
    expect(script).toContain("slotExitCode");
    expect(YAML).not.toMatch(/preview-evidence\.mjs slot[^\n]*; then[\s\S]{0,500}desc="\$\(gh api/);
    const dir = scratch();
    const bin = join(dir, "bin");
    mkdirSync(bin);
    // 假的 gh：第一次取状态列表返回 gen=5；之后再取就返回换代后的 gen=6（模拟并发重建）。
    writeFileSync(join(dir, "first.json"), JSON.stringify([status(5, 11)]));
    writeFileSync(join(dir, "later.json"), JSON.stringify([status(6, 12), status(5, 11)]));
    writeFileSync(join(dir, "run.json"), JSON.stringify(run));
    writeFileSync(
      join(bin, "gh"),
      `#!/usr/bin/env bash\ncase "$4" in\n  */statuses*) echo x >> "${dir}/calls"; if [[ $(wc -l < "${dir}/calls") -eq 1 ]]; then cat "${dir}/first.json"; else cat "${dir}/later.json"; fi ;;\n  */actions/runs/*) cat "${dir}/run.json" ;;\nesac\n`,
    );
    chmodSync(join(bin, "gh"), 0o755);
    const output = join(dir, "out");
    writeFileSync(output, "");
    const r = spawnSync("node", ["--input-type=module", "-e", script], {
      cwd: ROOT, encoding: "utf8",
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, GITHUB_REPOSITORY: REPO, GITHUB_SERVER_URL: SERVER, DEPLOYMENT_SHA: SHA, GITHUB_OUTPUT: output },
    });
    expect(r.status, r.stderr).toBe(0);
    expect(readFileSync(output, "utf8")).toBe("slot=3\ngeneration=5\n");
    expect(readFileSync(join(dir, "calls"), "utf8").trim().split("\n")).toHaveLength(1);
  });

  it("a4-F12 来源不对的状态：不写预期值，按核验结果失败", () => {
    const script = block("SLOT_CHECK: |", 12);
    const dir = scratch();
    const bin = join(dir, "bin");
    mkdirSync(bin);
    writeFileSync(join(dir, "s.json"), JSON.stringify([status(5, 11)]));
    writeFileSync(join(dir, "run.json"), JSON.stringify({ ...run, path: ".github/workflows/other.yml" }));
    writeFileSync(join(bin, "gh"), `#!/usr/bin/env bash\ncase "$4" in\n  */statuses*) cat "${dir}/s.json" ;;\n  */actions/runs/*) cat "${dir}/run.json" ;;\nesac\n`);
    chmodSync(join(bin, "gh"), 0o755);
    const output = join(dir, "out");
    writeFileSync(output, "");
    const r = spawnSync("node", ["--input-type=module", "-e", script], {
      cwd: ROOT, encoding: "utf8",
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, GITHUB_REPOSITORY: REPO, GITHUB_SERVER_URL: SERVER, DEPLOYMENT_SHA: SHA, GITHUB_OUTPUT: output },
    });
    expect(r.status).toBe(1);
    expect(readFileSync(output, "utf8")).toBe("");
  });

  // 第 11 轮审查 F1：取值挪到单独的 slot 作业后，它看不到 deploy 那一步要不要等槽位（deploy 的输出按可信形状不能加），所以：
  // 提交上没有 preview-schema 状态 → 这次没有等槽位，成功、不写预期值（槽位模式的预览由开跑前核对中止）；有状态就照 slotExitCode 判。
  const runCheck = (statuses: unknown[], runOverride: Record<string, unknown> = {}) => {
    const script = block("SLOT_CHECK: |", 12);
    const dir = scratch();
    const bin = join(dir, "bin");
    mkdirSync(bin);
    writeFileSync(join(dir, "s.json"), JSON.stringify(statuses));
    writeFileSync(join(dir, "run.json"), JSON.stringify({ ...run, ...runOverride }));
    writeFileSync(join(bin, "gh"), `#!/usr/bin/env bash\ncase "$4" in\n  */statuses*) cat "${dir}/s.json" ;;\n  */actions/runs/*) cat "${dir}/run.json" ;;\nesac\n`);
    chmodSync(join(bin, "gh"), 0o755);
    const output = join(dir, "out");
    writeFileSync(output, "");
    const r = spawnSync("node", ["--input-type=module", "-e", script], {
      cwd: ROOT, encoding: "utf8",
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, GITHUB_REPOSITORY: REPO, GITHUB_SERVER_URL: SERVER, DEPLOYMENT_SHA: SHA, GITHUB_OUTPUT: output },
    });
    return { status: r.status, out: readFileSync(output, "utf8"), stderr: r.stderr };
  };
  // 最终审查 r17 F2：slot 一步只在 need 定下 required=true 后运行，这时提交上没有 preview-schema 状态不再当作"没有等槽位"，而是失败（退出 1、不重试、不写预期值）。
  it("r17-F2 已定要槽位、提交上却没有 preview-schema 状态：退出 1，不写预期值", () => {
    const other = { ...status(5, 11), context: "integration-schema" };
    expect(runCheck([])).toMatchObject({ status: 1, out: "" });
    expect(runCheck([other])).toMatchObject({ status: 1, out: "" });
    // 别人发的 preview-schema 状态不算数，同样当作没有。
    expect(runCheck([{ ...status(5, 11), creator: { login: "someone" } }])).toMatchObject({ status: 1, out: "" });
  });
  it("r17-F2 审查回执的复现：第二次查询读到空列表，脚本退出非 0、不写预期值（不能返回成功又不给预检传预期值）", () => {
    const script = block("SLOT_CHECK: |", 12).replace(/^\s*import .*;$/gm, "");
    const outputs: string[] = [];
    const proc: { env: Record<string, string>; exitCode?: number } = { env: { DEPLOYMENT_SHA: SHA } };
    runInNewContext(script, { process: proc, execFileSync: () => "[]", appendFileSync(_f: string, t: string) { outputs.push(t); }, console: { log() {}, error() {} } });
    expect(proc.exitCode).toBe(1);
    expect(outputs).toEqual([]);
  });
  it("r17-F2 同一个作业里循环见到空列表不重试：只读一次就失败", () => {
    const r = runStep("SLOT_CHECK", { statuses: [[]] }, true);
    expect(r, r.stdout + r.stderr).toMatchObject({ status: 1, out: "", sleeps: 0 });
    expect(r.calls).toHaveLength(1);
  });
  it("F1 槽位正在重建（pending，运行没结束）退出码 3 再等；已被回收（error）退出码 2；都不写预期值", () => {
    expect(runCheck([{ ...status(6, 12), state: "pending", description: "building" }, status(5, 11)], { conclusion: null })).toMatchObject({ status: 3, out: "" });
    expect(runCheck([{ ...status(6, 12), state: "error", description: "released" }, status(5, 11)])).toMatchObject({ status: 2, out: "" });
  });
  it("F1 取值的作业：第一步 need 只挂开关、非 integration；后三步再加 required == 'true'；browser 等它，预期值取自它的输出", () => {
    const job = YAML.slice(YAML.indexOf("  slot:\n"), YAML.indexOf("  browser:\n"));
    expect(job).toMatch(/^ {2}slot:\n {4}needs: deploy\n/);
    expect(job).toMatch(/ {4}permissions:\n {6}contents: read\n {6}statuses: read\n {6}actions: read\n {6}pull-requests: read\n {4}outputs:/);
    expect(job).not.toContain("secrets.");
    const steps = job.split("\n      - ").slice(1);
    expect(steps).toHaveLength(4);
    expect(steps[0]!.startsWith("if: vars.PREVIEW_SCHEMA_MODE == 'slots' && needs.deploy.outputs.integration != 'true'\n        id: need\n"), steps[0]).toBe(true);
    for (const step of steps.slice(1)) expect(step.startsWith("if: vars.PREVIEW_SCHEMA_MODE == 'slots' && needs.deploy.outputs.integration != 'true' && steps.need.outputs.required == 'true'\n"), step).toBe(true);
    expect(YAML).toContain("EXPECTED_PREVIEW_SLOT: ${{ needs.slot.outputs.slot }}\n");
    expect(YAML).toContain("EXPECTED_PREVIEW_GENERATION: ${{ needs.slot.outputs.generation }}\n");
    expect(YAML).not.toMatch(/preview_slot|preview_generation/);
  });

  // 合并前全量审查预跑（3.2b r13）F3：开了槽位模式时，免领槽位的 stage-0 预览（目标是 main，requiresSlot 为假）原来照样跑 slot 查询，
  // 查询失败会让 slot 作业变红、browser 不跑，E2 用的验收证据跟着变红（S2）。deploy 作业要与模板逐字相同、不能多导出 slot，
  // 所以 slot 作业按部署自己的分支（github.event.deployment.ref，deploy 已核验它就是那个 PR 的头分支）判断：stage-0 只有"目标 main"一类，免领，不查。
  // 别的分支照旧查；万一判断错了（例如有人开 stage-0 → integration），开跑前核对见到槽位模式却没有预期值会中止（e2e/support/preflight.ts），不会假绿。
  const slotJobIf = (ctx: Record<string, string>) => {
    const job = YAML.slice(YAML.indexOf("  slot:\n"), YAML.indexOf("  browser:\n"));
    return job.split("\n      - ").slice(1).map((step) => {
      const cond = /^if: (.+)\n/.exec(step)?.[1] ?? "";
      // 只认 "<上下文> == '<值>'"、"<上下文> != '<值>'" 用 && 连起来的写法；认不出的写法让用例失败，不猜。
      return cond.split(" && ").every((term) => {
        const m = /^([a-z_.A-Z]+) (==|!=) '([^']*)'$/.exec(term);
        if (!m) throw new Error(`认不出的条件：${term}`);
        const [, key, op, lit] = m as unknown as [string, string, string, string];
        return op === "==" ? (ctx[key] ?? "") === lit : (ctx[key] ?? "") !== lit;
      });
    });
  };
  const ctx = (required: string, over: Record<string, string> = {}) => ({ "vars.PREVIEW_SCHEMA_MODE": "slots", "needs.deploy.outputs.integration": "false", "steps.need.outputs.required": required, ...over });
  it("r13-F3 槽位模式下免领槽位的预览：只跑定不定的 need 一步，后三步都不运行（不查状态），输出为空，browser 照常跑", () => {
    expect(slotJobIf(ctx("false"))).toEqual([true, false, false, false]);
    // need 失败、没写 required：同样不查状态。
    expect(slotJobIf(ctx(""))).toEqual([true, false, false, false]);
  });
  it("r13-F3 要领槽位的 PR 预览照旧查；开关没开、integration 部署照旧都不跑", () => {
    expect(slotJobIf(ctx("true"))).toEqual([true, true, true, true]);
    expect(slotJobIf(ctx("true", { "vars.PREVIEW_SCHEMA_MODE": "" }))).toEqual([false, false, false, false]);
    expect(slotJobIf(ctx("true", { "needs.deploy.outputs.integration": "true" }))).toEqual([false, false, false, false]);
  });

  // 最终审查 r14 F1：部署记录以提交号作为 ref 的 stage-0 预览，deploy 照样认（deploymentOutputs 给 slot=false），原来的分支名判断认不出它，照查状态。
  // 现在由 need 一步照 deploy 认 PR 的同一套筛选定 required，这里在 node 里实跑它（假的 gh 记下每次调用）。
  const SHA0 = "0".repeat(40);
  const REPO0 = "o/r";
  const prOf = (head: string, base: string, over: Record<string, unknown> = {}) => ({
    state: "open", head: { sha: SHA0, ref: head, repo: { full_name: REPO0 } }, base: { ref: base }, ...over,
  });
  // 只跑一次脚本（不经 run 里的循环）；短暂失败后再读到的情形见下面 r16-F2 的 runStep。
  const runNeed = (ref: string, prs: unknown[] | "fail") => {
    const script = block("NEED_CHECK: |", 12);
    const dir = scratch();
    const bin = join(dir, "bin");
    mkdirSync(bin);
    writeFileSync(join(dir, "prs.json"), JSON.stringify(prs === "fail" ? [] : prs));
    const body = prs === "fail" ? "exit 1" : `cat "${dir}/prs.json"`;
    writeFileSync(join(bin, "gh"), `#!/usr/bin/env bash\necho "$4" >> "${dir}/calls"\ncase "$4" in\n  */pulls*) ${body} ;;\n  *) exit 9 ;;\nesac\n`);
    chmodSync(join(bin, "gh"), 0o755);
    const output = join(dir, "out");
    writeFileSync(output, "");
    const r = spawnSync("node", ["--input-type=module", "-e", script], {
      cwd: ROOT, encoding: "utf8",
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, GITHUB_REPOSITORY: REPO0, DEPLOYMENT_SHA: SHA0, DEPLOYMENT_REF: ref, GITHUB_OUTPUT: output },
    });
    const calls = existsSync(join(dir, "calls")) ? readFileSync(join(dir, "calls"), "utf8").trim().split("\n") : [];
    return { status: r.status, out: readFileSync(output, "utf8"), calls };
  };
  it("r14-F1 以提交号作为 ref 的 stage-0 → main 预览：required=false，只读一次 PR、不查状态（审查回执的复现场景）", () => {
    const r = runNeed(SHA0, [prOf("stage-0", "main")]);
    expect(r).toMatchObject({ status: 0, out: "required=false\n" });
    expect(r.calls).toEqual([`repos/${REPO0}/commits/${SHA0}/pulls?per_page=100`]);
    expect(r.calls.some((c) => c.includes("statuses"))).toBe(false);
  });
  it("r14-F1 分支名 stage-0、refs/heads/stage-0：required=false，不联网", () => {
    for (const ref of ["stage-0", "refs/heads/stage-0"]) expect(runNeed(ref, "fail"), ref).toMatchObject({ status: 0, out: "required=false\n", calls: [] });
  });
  it("r14-F1 别的分支名只可能是目标 integration 的 PR：required=true，不联网", () => {
    for (const ref of ["rules", "refs/heads/fix/rules-1", "stage-0x"]) expect(runNeed(ref, "fail"), ref).toMatchObject({ status: 0, out: "required=true\n", calls: [] });
  });
  it("r14-F1 以提交号作为 ref、目标 integration 的 PR：required=true；与 deploymentOutputs 的 slot 一致", async () => {
    expect(runNeed(SHA0, [prOf("rules", "integration")])).toMatchObject({ status: 0, out: "required=true\n" });
    const pe = (await import(join(ROOT, ".github/scripts/preview-evidence.mjs"))) as { deploymentOutputs: (a: unknown) => { slot: boolean } };
    for (const [head, base] of [["stage-0", "main"], ["rules", "integration"], ["skin/glow", "integration"]] as const) {
      const want = pe.deploymentOutputs({ evidence: { ref: SHA0, sha: SHA0 }, pr: prOf(head, base), integrationHead: undefined }).slot;
      expect(runNeed(SHA0, [prOf(head, base)]).out, `${head} → ${base}`).toBe(`required=${want}\n`);
    }
  });
  // 最终审查 r15 F1：原来这里要 need 失败。deploy 已经认过这个 PR、判过要不要槽位，need 第二次读 PR 短暂失败就让 slot 作业变红，
  // browser 照跑且通过时整次工作流的结论仍是失败，E2 不采信它的报告（S2）。现在读不到（重试三次之后）或认不出时 need 不失败、不写 required：
  // 后三步不运行（不查状态），预期值为空，browser 照跑；真要槽位的预览由开跑前核对见到槽位模式却没有预期值而中止，不会假绿。
  // 最终审查 r16 F2（改了这条的期望，按判断会话定的修法）：读不到 PR 不再在脚本里读三次后放弃，而是这一次退出 3、只读一次、不写 required，
  // 由 run 里的循环再读（见下面 r16-F2 几条）；认不出（读到了、是列表、但不是恰好一条）照旧不失败、不写 required。
  it("r14-F1/r15-F1/r16-F2 认不出（关着、头提交不对、别的仓库、目标不对、两条）：need 不失败、不写 required，不查状态；读不到时这一次退出 3、只读一次", () => {
    const bad: unknown[][] = [
      [], [prOf("stage-0", "main", { state: "closed" })], [prOf("stage-0", "main", { head: { sha: "1".repeat(40), ref: "stage-0", repo: { full_name: REPO0 } } })],
      [prOf("stage-0", "main", { head: { sha: SHA0, ref: "stage-0", repo: { full_name: "x/y" } } })], [prOf("rules", "main")],
      [prOf("rules", "integration"), prOf("stage-0", "main")],
    ];
    for (const prs of bad) {
      const r = runNeed(SHA0, prs);
      expect(r, JSON.stringify(prs)).toMatchObject({ status: 0, out: "" });
      expect(r.calls.some((c) => c.includes("statuses")), JSON.stringify(prs)).toBe(false);
    }
    const down = runNeed(SHA0, "fail");
    expect(down).toMatchObject({ status: 3, out: "" });
    expect(down.calls).toHaveLength(1);
    // 没写 required：后三步都不运行，browser 照跑（slot 作业成功）。
    expect(slotJobIf(ctx(""))).toEqual([true, false, false, false]);
  });
  it("r15-F1/r16-F2 读 PR 第一、二次短暂失败、第三次读到（经 run 里的循环）：照常定 required（stage-0 → main 为 false、目标 integration 为 true）", () => {
    expect(runStep("NEED_CHECK", { pulls: [FAIL, FAIL, [prOf("stage-0", "main")]] }, true)).toMatchObject({ status: 0, out: "required=false\n", sleeps: 2 });
    expect(runStep("NEED_CHECK", { pulls: [FAIL, [prOf("rules", "integration")]] }, true)).toMatchObject({ status: 0, out: "required=true\n", sleeps: 1 });
  });
  it("r15-F1 审查回执的复现：以提交号作为 ref、deploy 之后读 PR 的接口短暂失败，NEED_CHECK 不抛错", () => {
    const m = /NEED_CHECK: \|\n((?: {12}[^\n]*\n)+)/.exec(YAML);
    expect(m).not.toBeNull();
    const sha = "a".repeat(40);
    const script = m![1]!.replace(/^ +import .*\n/gm, "");
    const outputs: string[] = [];
    expect(() => runInNewContext(script, {
      process: { env: { DEPLOYMENT_SHA: sha, DEPLOYMENT_REF: sha, GITHUB_REPOSITORY: "sample/repo", GITHUB_OUTPUT: "unused" } },
      execFileSync() { throw Error("transient PR API failure after deploy succeeded"); },
      appendFileSync(_file: string, text: string) { outputs.push(text); },
      console: { log() {}, error() {} },
    })).not.toThrow();
    expect(outputs).toEqual([]);
  });
  it("r14-F1 browser：slot 作业定下不要、或在定之前失败都照跑；定下要槽位之后失败、deploy 没成功、被取消都不跑", () => {
    const cond = /^ {2}browser:\n {4}needs: \[deploy, slot\]\n {4}if: \$\{\{ (.+) \}\}\n/m.exec(YAML)?.[1] ?? "";
    expect(cond).toBe("!cancelled() && needs.deploy.result == 'success' && (needs.slot.result == 'success' || needs.slot.outputs.required != 'true')");
    const run = (c: { cancelled?: boolean; deploy: string; slot: string; required: string }) => {
      const js = cond
        .replace("!cancelled()", String(!c.cancelled))
        .replace(/needs\.deploy\.result/g, JSON.stringify(c.deploy))
        .replace(/needs\.slot\.result/g, JSON.stringify(c.slot))
        .replace(/needs\.slot\.outputs\.required/g, JSON.stringify(c.required))
        .replace(/'([^']*)'/g, '"$1"').replace(/ == /g, " === ").replace(/ != /g, " !== ");
      return new Function(`return ${js};`)() as boolean;
    };
    expect(run({ deploy: "success", slot: "success", required: "false" })).toBe(true);
    expect(run({ deploy: "success", slot: "success", required: "" })).toBe(true);
    expect(run({ deploy: "success", slot: "success", required: "true" })).toBe(true);
    expect(run({ deploy: "success", slot: "failure", required: "" })).toBe(true);
    expect(run({ deploy: "success", slot: "failure", required: "false" })).toBe(true);
    expect(run({ deploy: "success", slot: "failure", required: "true" })).toBe(false);
    expect(run({ deploy: "failure", slot: "skipped", required: "" })).toBe(false);
    expect(run({ deploy: "skipped", slot: "skipped", required: "" })).toBe(false);
    expect(run({ cancelled: true, deploy: "success", slot: "success", required: "false" })).toBe(false);
  });
  it("r13-F3 stage-0 只有目标是 main 的一类（requiresSlot 为假），与 deploy 认的 PR 一致；判断错了由开跑前核对中止", () => {
    const classes = readFileSync(join(ROOT, ".github/scripts/change-classes.mjs"), "utf8");
    expect(classes).toMatch(/id: "bootstrap", label: "bootstrap", base: "main", head: \/\^stage-0\$\//);
    expect(classes).toMatch(/export function requiresSlot\(\{ baseBranch \}\) \{\n  return baseBranch === "integration";\n\}/);
    const evidence = readFileSync(join(ROOT, ".github/scripts/preview-evidence.mjs"), "utf8");
    expect(evidence).toContain('(candidate.base.ref === "integration" || (candidate.base.ref === "main" && candidate.head.ref === "stage-0"))');
    expect(evidence).toContain("(branch === evidence.sha || candidate.head.ref === branch)");
    const preflight = readFileSync(join(ROOT, "e2e/support/preflight.ts"), "utf8");
    expect(preflight).toContain('else if (env.CI) out.push("CI 里开了槽位却没有 EXPECTED_PREVIEW_SLOT、EXPECTED_PREVIEW_GENERATION，核对不了槽位和代际")');
  });

  // 最终审查 r16 F2：slot 作业里有三处读 GitHub：need 一步读这个提交的 PR（commits/<sha>/pulls），slot 一步读状态列表（commits/<sha>/statuses）
  // 和状态指向的运行（actions/runs/<id>，由 slotExitCode 的 getRun 读）。原来 slot 一步任何一次读失败都退出 1，slot 作业变红、browser 不跑（S2）；
  // need 一步自己读三次、失败就不写 required。现在三处都走同一个 read：调用失败、读回的不是 JSON 都标成可重试，脚本退出码 3，
  // 由 run 里同一个循环（90 次、间隔 20 秒）再读，超时才失败；只有明确读到槽位失败状态（2）、来源不对或数据不合法（1）才不重试。
  const FAIL = Symbol("fail");
  const GARBAGE = Symbol("garbage");
  type Kind = "pulls" | "statuses" | "runs";
  const fakeGh = (dir: string, plan: Record<Kind, unknown[]>) => {
    const bin = join(dir, "bin");
    mkdirSync(bin);
    const text = (v: unknown) => (v === FAIL ? "FAIL" : v === GARBAGE ? "<html>502 Bad Gateway</html>" : JSON.stringify(v));
    for (const [kind, seq] of Object.entries(plan)) {
      seq.forEach((v, i) => writeFileSync(join(dir, `${kind}.${i + 1}`), text(v)));
      writeFileSync(join(dir, `${kind}.last`), text(seq.length > 0 ? seq[seq.length - 1] : FAIL));
    }
    writeFileSync(join(bin, "gh"), [
      "#!/usr/bin/env bash",
      `D="${dir}"`,
      'echo "$4" >> "$D/calls"',
      'case "$4" in */pulls*) k=pulls ;; */statuses*) k=statuses ;; */actions/runs/*) k=runs ;; *) exit 9 ;; esac',
      'echo x >> "$D/count-$k"; n=$(wc -l < "$D/count-$k"); f="$D/$k.$((n))"; [[ -f "$f" ]] || f="$D/$k.last"',
      'if [[ "$(cat "$f")" == FAIL ]]; then echo "HTTP 502: Bad Gateway" >&2; exit 1; fi',
      'cat "$f"',
      "",
    ].join("\n"));
    writeFileSync(join(bin, "sleep"), `#!/usr/bin/env bash\necho "$1" >> "${dir}/sleeps"\n`);
    chmodSync(join(bin, "gh"), 0o755);
    chmodSync(join(bin, "sleep"), 0o755);
    return bin;
  };
  /** 这一步 run: | 里的循环（找不到、或者循环跑的不是这个脚本，用例失败）。 */
  const loopOf = (which: "NEED_CHECK" | "SLOT_CHECK") => {
    const at = YAML.indexOf(`${which}: |`);
    const runAt = YAML.indexOf("\n        run: |\n", at);
    const loop = runAt === -1 ? "" : blockAt(runAt + 1, 10);
    expect(loop, `${which} 的 run 循环`).toContain(`node --input-type=module -e "$${which}"`);
    return loop;
  };
  const runStep = (which: "NEED_CHECK" | "SLOT_CHECK", plan: Partial<Record<Kind, unknown[]>>, loop = false) => {
    const dir = scratch();
    const bin = fakeGh(dir, { pulls: [FAIL], statuses: [FAIL], runs: [FAIL], ...plan });
    const output = join(dir, "out");
    writeFileSync(output, "");
    const sha = which === "NEED_CHECK" ? SHA0 : SHA;
    const script = block(`${which}: |`, 12);
    const env = {
      ...process.env, PATH: `${bin}:${process.env.PATH}`, GITHUB_REPOSITORY: REPO, GITHUB_SERVER_URL: SERVER,
      DEPLOYMENT_SHA: sha, DEPLOYMENT_REF: sha, GITHUB_OUTPUT: output, [which]: script,
    };
    const r = loop
      ? spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", loopOf(which)], { cwd: ROOT, encoding: "utf8", env })
      : spawnSync("node", ["--input-type=module", "-e", script], { cwd: ROOT, encoding: "utf8", env });
    const lines = (f: string) => (existsSync(join(dir, f)) ? readFileSync(join(dir, f), "utf8").trim().split("\n") : []);
    return { status: r.status, out: readFileSync(output, "utf8"), calls: lines("calls"), sleeps: lines("sleeps").length, stderr: r.stderr, stdout: r.stdout };
  };
  const ready = [status(5, 11)];

  it("r16-F2 审查回执的复现：deploy 之后 slot 一步读状态遇到一次临时 API 错误，不抛错、退出码 3（由循环再读），不写预期值", () => {
    const script = block("SLOT_CHECK: |", 12).replace(/^\s*import .*;$/gm, "");
    const outputs: string[] = [];
    const proc: { env: Record<string, string>; exitCode?: number } = { env: { DEPLOYMENT_SHA: SHA } };
    expect(() => runInNewContext(script, {
      process: proc, execFileSync() { throw Error("temporary API failure"); }, appendFileSync(_f: string, t: string) { outputs.push(t); }, console: { error() {} },
    })).not.toThrow();
    expect(proc.exitCode).toBe(3);
    expect(outputs).toEqual([]);
  });
  it("r16-F2 slot 一步：读状态、读运行，调用失败或读回的不是 JSON 都退出 3、不写预期值；读回的不是列表、来源不对退出 1；槽位失败状态退出 2", () => {
    const cases: Array<[string, Partial<Record<Kind, unknown[]>>, number]> = [
      ["读状态失败", { statuses: [FAIL] }, 3],
      ["读状态读回的不是 JSON", { statuses: [GARBAGE] }, 3],
      ["读运行失败", { statuses: [ready], runs: [FAIL] }, 3],
      ["读运行读回的不是 JSON", { statuses: [ready], runs: [GARBAGE] }, 3],
      ["状态列表不是列表（数据不合法）", { statuses: [{ message: "Not Found" }] }, 1],
      ["运行不是对象（数据不合法）", { statuses: [ready], runs: [null] }, 1],
      ["来源不对", { statuses: [ready], runs: [{ ...run, path: ".github/workflows/other.yml" }] }, 1],
      ["槽位已被回收", { statuses: [[{ ...status(6, 12), state: "error", description: "released" }, status(5, 11)]], runs: [run] }, 2],
    ];
    for (const [name, plan, code] of cases) expect(runStep("SLOT_CHECK", plan), name).toMatchObject({ status: code, out: "" });
    expect(runStep("SLOT_CHECK", { statuses: [ready], runs: [run] })).toMatchObject({ status: 0, out: "slot=3\ngeneration=5\n" });
  });
  it("r16-F2 need 一步：读 PR 调用失败或读回的不是 JSON 退出 3、只读一次、不写 required；读回的不是列表退出 1；认不出照旧退出 0、不写 required", () => {
    for (const [name, reply] of [["调用失败", FAIL], ["不是 JSON", GARBAGE]] as const) {
      const r = runStep("NEED_CHECK", { pulls: [reply] });
      expect(r, name).toMatchObject({ status: 3, out: "" });
      expect(r.calls, name).toHaveLength(1);
    }
    expect(runStep("NEED_CHECK", { pulls: [{ message: "Not Found" }] })).toMatchObject({ status: 1, out: "" });
    expect(runStep("NEED_CHECK", { pulls: [[prOf("rules", "main")]] })).toMatchObject({ status: 0, out: "" });
  });
  it("r16-F2 循环：短暂失败后再读到就照常定 required、取预期值；数据不合法不重试；一直读不到到第 90 次才失败", () => {
    const need = runStep("NEED_CHECK", { pulls: [FAIL, GARBAGE, [prOf("stage-0", "main")]] }, true);
    expect(need, need.stdout + need.stderr).toMatchObject({ status: 0, out: "required=false\n", sleeps: 2 });
    expect(need.calls).toHaveLength(3);
    expect(runStep("NEED_CHECK", { pulls: [FAIL, [prOf("rules", "integration")]] }, true)).toMatchObject({ status: 0, out: "required=true\n" });
    const slot = runStep("SLOT_CHECK", { statuses: [FAIL, ready], runs: [GARBAGE, run] }, true);
    expect(slot, slot.stdout + slot.stderr).toMatchObject({ status: 0, out: "slot=3\ngeneration=5\n", sleeps: 2 });
    expect(runStep("SLOT_CHECK", { statuses: [{ message: "Not Found" }] }, true)).toMatchObject({ status: 1, out: "", sleeps: 0 });
    const down = runStep("NEED_CHECK", { pulls: [FAIL] }, true);
    expect(down).toMatchObject({ status: 1, out: "", sleeps: 90 });
    expect(down.calls).toHaveLength(90);
  }, 60_000);
  it("r16-F2 同一处理：两段脚本的 read 逐字相同，slot 作业里调 gh 的只有这一个 read；两步的循环除了脚本名逐字相同", () => {
    const job = YAML.slice(YAML.indexOf("  slot:\n"), YAML.indexOf("  browser:\n"));
    const readOf = (which: string) => /\n(const read = [\s\S]*?\n};)\n/.exec(block(`${which}: |`, 12))?.[1] ?? "";
    expect(readOf("NEED_CHECK")).toContain('execFileSync("gh"');
    expect(readOf("NEED_CHECK")).toBe(readOf("SLOT_CHECK"));
    expect(job.match(/execFileSync\("gh"/g)).toHaveLength(2);
    expect(job).not.toMatch(/\bgh api\b/);
    expect(job).not.toContain("NEED_RETRY_MS");
    // 超时那一行的说明各写各的（need 读的是 PR，slot 读的是状态），其余逐字相同。
    const same = (which: "NEED_CHECK" | "SLOT_CHECK") => loopOf(which).replaceAll(which, "X").replace(/echo "::error::No successful [^"]*"/, "");
    expect(same("NEED_CHECK")).toBe(same("SLOT_CHECK"));
  });
});
