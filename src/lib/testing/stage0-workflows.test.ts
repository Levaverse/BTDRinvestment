import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

  it("F3 清理不再忽略错误；脱敏步骤有 id，绑定记录和上传只在它成功时运行", () => {
    expect(YAML).not.toMatch(/ignore_errors=True/);
    expect(stepOf("python3 -I - <<'PY'")).toMatch(/- id: redact\n\s+if: \$\{\{ always\(\) \}\}/);
    expect(stepOf("DEPLOYMENT_SHA: ${{ needs.deploy.outputs.sha }}\n        run: |")).toContain("if: ${{ always() && steps.redact.outcome == 'success' }}");
    const upload = YAML.slice(YAML.indexOf("- uses: actions/upload-artifact@v4\n        if:", YAML.indexOf("python3 -I - <<'PY'")));
    expect(upload).toMatch(/^- uses: actions\/upload-artifact@v4\n\s+if: \$\{\{ always\(\) && steps\.redact\.outcome == 'success' \}\}\n\s+with:\n\s+name: playwright-/);
    // 脱敏之后再没有无条件（只写 always()）的步骤。
    expect(YAML.slice(YAML.indexOf("python3 -I - <<'PY'"))).not.toMatch(/if: \$\{\{ always\(\) \}\}/);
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
});
