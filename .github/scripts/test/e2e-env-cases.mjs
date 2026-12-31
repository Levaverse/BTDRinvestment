// e2e.yml 的"export E2E_ test settings"一步：地基不用改工作流，e2e 要用的测试密钥和变量一律起名 E2E_<名字>，这一步按前缀导出。
// 静态读工作流文本（模板里不装 YAML 依赖），再把这一步的脚本原样取出来，用 bash 在临时目录里真跑一遍；缺 bash、jq、openssl 时跑的那组 skip。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { makeFixtureDir, removeFixtureDir } from "./helpers/fixture-root.mjs";

const text = readFileSync(new URL("../../workflows/e2e.yml", import.meta.url), "utf8");
const lines = text.split("\n");
const STEP = "      - name: export E2E_ test settings";

// 取出这一步 run: | 下面的脚本（去掉 10 个空格的缩进）。
function stepScript() {
  const at = lines.indexOf(STEP);
  assert.ok(at > 0, "找不到这一步");
  const run = lines.indexOf("        run: |", at);
  const out = [];
  for (const line of lines.slice(run + 1)) {
    if (line.trim() !== "" && !line.startsWith("          ")) break;
    out.push(line.slice(10));
  }
  return out.join("\n").trimEnd() + "\n";
}

// GITHUB_ENV 的多行写法：NAME<<DELIM \n 值 \n DELIM。
function parseEnvFile(body) {
  const out = {};
  const rows = body.split("\n");
  for (let i = 0; i < rows.length; i += 1) {
    const head = /^([A-Za-z_][A-Za-z0-9_]*)<<(.+)$/.exec(rows[i]);
    if (!head) continue;
    const value = [];
    for (i += 1; i < rows.length && rows[i] !== head[2]; i += 1) value.push(rows[i]);
    out[head[1]] = value.join("\n");
  }
  return out;
}

const probe = spawnSync("bash", ["-c", "command -v jq >/dev/null && command -v openssl >/dev/null && echo ok"], { encoding: "utf8" });
const skipRun = probe.error || probe.stdout.trim() !== "ok" ? "没有 bash、jq 或 openssl" : false;
if (skipRun) console.log("# 跳过 e2e-env-cases 里真跑的一组：" + skipRun);
const dirs = [];
after(() => dirs.forEach(removeFixtureDir));

const runStep = (dir, settings) => {
  const scriptPath = join(dir, "step.sh");
  const envFile = join(dir, "github-env");
  writeFileSync(scriptPath, stepScript());
  writeFileSync(envFile, "");
  const env = { ...process.env, GITHUB_ENV: envFile.replace(/\\/g, "/") };
  if (settings !== undefined) env.EXPORT_SETTINGS_JSON = settings;
  else delete env.EXPORT_SETTINGS_JSON;
  const r = spawnSync("bash", [scriptPath.replace(/\\/g, "/")], { encoding: "utf8", env });
  return { ...r, got: parseEnvFile(readFileSync(envFile, "utf8").replace(/\r\n/g, "\n")) };
};

describe("e2e.yml：按 E2E_ 前缀导出测试设置", () => {
  test("EE-01 这一步在装好浏览器之后、跑 e2e 之前；只交出 E2E_SETTINGS_JSON 这一个密钥，不用 toJSON(secrets)/toJSON(vars)（D1 的接入清单认不出那种写法要了哪些名字）", () => {
    const at = lines.indexOf(STEP);
    assert.ok(at > lines.findIndex((l) => l.includes("playwright install --with-deps chromium")));
    assert.ok(at < lines.findIndex((l) => l.includes("corepack pnpm e2e")));
    assert.ok(!text.includes("toJSON(secrets)") && !text.includes("toJSON(vars)"));
    assert.equal(text.split("secrets.E2E_SETTINGS_JSON").length - 1, 1);
    assert.equal(lines[at + 2], "          EXPORT_SETTINGS_JSON: ${{ secrets.E2E_SETTINGS_JSON }}");
    const script = stepScript();
    assert.ok(script.includes('select(test("^E2E_[A-Z0-9_]+$"))'), "只认 E2E_ 开头的全大写名字");
    assert.ok(!/\becho\b[^\n]*\$value/.test(script) && !script.includes('echo "$EXPORT'), "不打印值");
    assert.ok(script.includes("openssl rand -hex 16"), "分隔符随机");
  });
  test("EE-02 真跑一遍：只导出 E2E_ 开头的键；多行的值、带空格的值原样；小写、前缀不全、别的名字一个不导出；屏幕上什么也不打", { skip: skipRun }, () => {
    const dir = makeFixtureDir("e2e-env-" + process.pid);
    dirs.push(dir);
    const settings = { E2E_ADMIN_EMAIL: "admin@example.invalid", E2E_ADMIN_PASSWORD: "p@ss word", E2E_PEM: "-----BEGIN-----\nline2\n-----END-----", E2E_PORT: 5432,
      e2e_lower: "x", E2E_: "empty-suffix", XE2E_A: "no", DATABASE_URL: "postgres://x" };
    const r = runStep(dir, JSON.stringify(settings));
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout + r.stderr, "", "不打印任何东西");
    assert.deepEqual(Object.keys(r.got).sort(), ["E2E_ADMIN_EMAIL", "E2E_ADMIN_PASSWORD", "E2E_PEM", "E2E_PORT"]);
    assert.equal(r.got.E2E_ADMIN_PASSWORD, "p@ss word");
    assert.equal(r.got.E2E_PEM, "-----BEGIN-----\nline2\n-----END-----");
    assert.equal(r.got.E2E_PORT, "5432");
  });
  test("EE-03 没设这个密钥：什么也不导出、照常往下；设成了不是对象的 JSON：停下并说明（不带值）", { skip: skipRun }, () => {
    const dir = makeFixtureDir("e2e-env-empty-" + process.pid);
    dirs.push(dir);
    const none = runStep(dir, undefined);
    assert.equal(none.status, 0, none.stderr);
    assert.deepEqual(none.got, {});
    const bad = runStep(dir, '["E2E_A"]');
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /E2E_SETTINGS_JSON is not a JSON object/);
  });
});
