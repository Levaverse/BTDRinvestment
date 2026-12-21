// 判红前的健康探针（M6A 2.22a）：health-probe.mjs 的 parseHealth、validateDeployment、probe 与命令行。HP-1 起。
// 外部调用（gh、fetch）全部注入假的；validateDeployment 直接导入自 preview-evidence.mjs，样例表与那边的测试共用 helpers/preview-samples.mjs。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { validateDeployment as previewValidate } from "../preview-evidence.mjs";
import { configFromEnv, defaultIo, parseHealth, probe, readProbeSecret, scrubbedEnv, secretFileOk, secretFilePath, validateDeployment } from "../../../.ai/bin/health-probe.mjs";
import { makeFixtureDir, removeFixtureDir } from "./helpers/fixture-root.mjs";
import { GOOD_URL, SHA, accepted, goodConfig, goodDeployment, goodStatus, rejected } from "./helpers/preview-samples.mjs";

const script = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", ".ai", "bin", "health-probe.mjs");

const ENV = {
  CEZ_PREVIEW_PROJECT_ID: "prj_abc123", CEZ_PREVIEW_ENV: "Preview", CEZ_PREVIEW_ACTOR_ID: "12345",
  CEZ_PREVIEW_SLUG: "shop", CEZ_PREVIEW_SUFFIX: "acme-team.vercel.app", CEZ_PRODUCTION_ORIGIN: "https://shop.example.com",
};
const SECRET = "PROBE-SECRET-INVALID-xyz"; // 无效的测试值，不是任何真实密钥
const PREVIEW_URL = "https://shop-abc123xyz-acme-team.vercel.app";
const OTHER_URL = "https://shop-zzz999yyy-acme-team.vercel.app";

// 假的 gh、fetch 与密钥来源（io.secret，真实现读密钥文件）：记下每次调用。statuses 以部署编号为键；secret 为 null 表示没有密钥文件。
function world({
  pr = { headRefOid: SHA, state: "OPEN", isCrossRepository: false },
  deployments = [goodDeployment()],
  statuses = { 11: [goodStatus()] },
  answer = { status: 200, text: '{"status":"ok"}' },
  fetchError = null, ghError = null, secret = SECRET,
} = {}) {
  const calls = { gh: [], fetch: [] };
  const io = {
    gh(args) {
      calls.gh.push(args.join(" "));
      if (ghError) throw ghError;
      if (args[0] === "pr") return JSON.stringify(pr);
      const path = args[1];
      if (/\/deployments\?sha=/.test(path)) return JSON.stringify(deployments);
      const match = /\/deployments\/(\d+)\/statuses/.exec(path);
      if (match) return JSON.stringify(statuses[match[1]] ?? []);
      throw new Error("unexpected gh call " + path);
    },
    async fetch(url, init) {
      calls.fetch.push({ url, init });
      if (fetchError) throw fetchError;
      return { status: answer.status, text: async () => answer.text };
    },
    secret: () => secret,
  };
  return { io, calls };
}
const run = (w, env = ENV, pr = 7, sha = SHA) => probe(pr, sha, { io: w.io, env });

describe("HP-1 parseHealth：响应 -> 一个词", () => {
  test("200 ok → ok；503 db_quota → db_quota；503 db_unreachable → db_unreachable", () => {
    assert.equal(parseHealth(200, '{"status":"ok"}'), "ok");
    assert.equal(parseHealth(503, '{"status":"db_quota"}'), "db_quota");
    assert.equal(parseHealth(503, '{"status":"db_unreachable"}'), "db_unreachable");
  });
  test("401 的 html、200 但 status 是 weird、非 JSON、缺 status → unavailable", () => {
    assert.equal(parseHealth(401, "<html>Authentication Required</html>"), "unavailable");
    assert.equal(parseHealth(200, '{"status":"weird"}'), "unavailable");
    assert.equal(parseHealth(200, "not json"), "unavailable");
    assert.equal(parseHealth(200, "{}"), "unavailable");
    assert.equal(parseHealth(200, "null"), "unavailable");
    assert.equal(parseHealth(200, '"ok"'), "unavailable");
  });
  test("状态码与词对不上（302 或 404 带 ok、200 带 db_quota、503 带 ok）→ unavailable；超长或不是字符串的正文 → unavailable", () => {
    assert.equal(parseHealth(302, '{"status":"ok"}'), "unavailable");
    assert.equal(parseHealth(404, '{"status":"ok"}'), "unavailable");
    assert.equal(parseHealth(200, '{"status":"db_quota"}'), "unavailable");
    assert.equal(parseHealth(503, '{"status":"ok"}'), "unavailable");
    assert.equal(parseHealth(200, '{"status":"ok","pad":"' + "x".repeat(70000) + '"}'), "unavailable");
    assert.equal(parseHealth(200, undefined), "unavailable");
    assert.equal(parseHealth(200, { status: "ok" }), "unavailable");
  });
});

describe("HP-2 validateDeployment：与 preview-evidence.mjs 同一套规则", () => {
  test("合规样例都有 origin；被拒样例都是 null；health-probe 导出的就是 preview-evidence 的那一个函数", () => {
    assert.equal(validateDeployment, previewValidate);
    for (const sample of accepted) {
      const cfg = { sha: SHA, ...goodConfig(sample.cfg) };
      const found = validateDeployment(goodDeployment(sample.deployment), goodStatus(sample.status), cfg);
      assert.ok(found?.origin?.startsWith("https://"), sample.name);
    }
    for (const sample of rejected) {
      const cfg = { sha: SHA, ...goodConfig(sample.cfg) };
      assert.equal(validateDeployment(goodDeployment(sample.deployment), goodStatus(sample.status), cfg), null, sample.name);
    }
  });
  test("cfg.sha 给了就要求部署的 sha 与它相同；不抛错", () => {
    assert.ok(validateDeployment(goodDeployment(), goodStatus(), { ...goodConfig(), sha: SHA }));
    assert.equal(validateDeployment(goodDeployment(), goodStatus(), { ...goodConfig(), sha: "b".repeat(40) }), null);
    assert.equal(validateDeployment(null, null, goodConfig()), null);
    assert.equal(validateDeployment(goodDeployment(), goodStatus({ environment_url: "not a url" }), goodConfig()), null);
  });
});

describe("HP-3 probe：核验部署来源之后才发请求", () => {
  test("合规的预览部署：请求发往 <origin>/api/health?deep=1，redirect 为 manual、有超时信号，返回 ok", async () => {
    const w = world();
    assert.equal(await run(w), "ok");
    assert.equal(w.calls.fetch.length, 1);
    assert.equal(w.calls.fetch[0].url, PREVIEW_URL + "/api/health?deep=1");
    assert.equal(w.calls.fetch[0].init.redirect, "manual");
    assert.ok(w.calls.fetch[0].init.signal instanceof AbortSignal);
    assert.match(w.calls.gh[0], /^pr view 7 --json headRefOid,state,isCrossRepository$/);
  });

  test("PR 头不等于给定提交 → unavailable，假 fetch 零调用（含 PR 已关闭、来自别的仓库）", async () => {
    for (const pr of [
      { headRefOid: "b".repeat(40), state: "OPEN", isCrossRepository: false },
      { headRefOid: SHA, state: "CLOSED", isCrossRepository: false },
      { headRefOid: SHA, state: "MERGED", isCrossRepository: false },
      { headRefOid: SHA, state: "OPEN", isCrossRepository: true },
      { headRefOid: SHA, state: "OPEN" },
    ]) {
      const w = world({ pr });
      assert.equal(await run(w, ENV), "unavailable", JSON.stringify(pr));
      assert.equal(w.calls.fetch.length, 0);
    }
  });

  test("同一提交另有一个更新的生产部署和一个合规预览 → 请求发往预览，不发往生产", async () => {
    const production = goodDeployment({ id: 12, production_environment: true });
    const w = world({
      deployments: [goodDeployment({ id: 11 }), production],
      statuses: { 11: [goodStatus({ id: 21 })], 12: [goodStatus({ id: 22, environment_url: OTHER_URL, target_url: OTHER_URL, log_url: OTHER_URL })] },
    });
    assert.equal(await run(w, ENV), "ok");
    assert.equal(w.calls.fetch.length, 1);
    assert.equal(w.calls.fetch[0].url, PREVIEW_URL + "/api/health?deep=1");
  });

  test("只有不合规的部署（生产、别的创建者、分支别名、不是这个提交）→ unavailable 且零请求，放行密钥不外发", async () => {
    const alias = "https://shop-git-module-shop-acme-team.vercel.app";
    for (const [name, deployment, status] of [
      ["生产部署", goodDeployment({ production_environment: true }), goodStatus()],
      ["创建者不符", goodDeployment({ creator: { id: 999 } }), goodStatus()],
      ["分支别名地址", goodDeployment(), goodStatus({ environment_url: alias, target_url: alias, log_url: alias })],
      ["部署是别的提交", goodDeployment({ sha: "c".repeat(40) }), goodStatus()],
      ["地址等于生产来源", goodDeployment(), goodStatus({ environment_url: GOOD_URL })],
    ]) {
      const env = { ...ENV, ...(name === "地址等于生产来源" ? { CEZ_PRODUCTION_ORIGIN: GOOD_URL } : {}) };
      const w = world({ deployments: [deployment], statuses: { 11: [status] } });
      assert.equal(await run(w, env), "unavailable", name);
      assert.equal(w.calls.fetch.length, 0, name);
    }
  });

  test("部署的最新 success 状态才算；没有 success 状态的部署跳过", async () => {
    const w = world({
      deployments: [goodDeployment({ id: 12 }), goodDeployment({ id: 11 })],
      statuses: { 12: [goodStatus({ id: 30, state: "failure" }), goodStatus({ id: 29, state: "pending" })], 11: [goodStatus({ id: 21 })] },
    });
    assert.equal(await run(w), "ok");
    assert.equal(w.calls.fetch.length, 1);
    assert.equal((await run(world({ deployments: [], statuses: {} }))), "unavailable");
  });

  test("响应是 302 → unavailable；401、404、非 JSON、超时（fetch 抛错）→ unavailable", async () => {
    for (const answer of [
      { status: 302, text: '{"status":"ok"}' }, { status: 401, text: "<html></html>" }, { status: 404, text: "{}" }, { status: 200, text: "<html>" },
    ]) {
      assert.equal(await run(world({ answer })), "unavailable", JSON.stringify(answer));
    }
    assert.equal(await run(world({ fetchError: new Error("timeout") })), "unavailable");
  });

  test("503 db_quota → db_quota；503 db_unreachable → db_unreachable", async () => {
    assert.equal(await run(world({ answer: { status: 503, text: '{"status":"db_quota"}' } })), "db_quota");
    assert.equal(await run(world({ answer: { status: 503, text: '{"status":"db_unreachable"}' } })), "db_unreachable");
  });

  test("放行密钥只来自 io.secret（密钥文件）：没有密钥、空串 → 请求头里没有放行头；有才带，且只发给核验过的地址", async () => {
    for (const secret of [null, ""]) {
      const none = world({ secret });
      assert.equal(await run(none), "ok");
      assert.equal(Object.keys(none.calls.fetch[0].init.headers).some((key) => /bypass/i.test(key)), false, String(secret));
    }
    const given = world();
    await run(given);
    assert.equal(given.calls.fetch[0].init.headers["x-vercel-protection-bypass"], SECRET);
    assert.ok(given.calls.fetch[0].url.startsWith(PREVIEW_URL + "/"));
    // io.secret 抛错 → 不带放行头，不抛
    const broken = world();
    broken.io.secret = () => { throw new Error("unreadable"); };
    assert.equal(await run(broken), "ok");
    assert.equal(Object.keys(broken.calls.fetch[0].init.headers).some((key) => /bypass/i.test(key)), false);
  });

  test("环境变量 VERCEL_AUTOMATION_BYPASS_SECRET 一律不读：就算有值、io.secret 没有密钥，请求头里也没有放行头", async () => {
    const w = world({ secret: null });
    assert.equal(await probe(7, SHA, { io: w.io, env: { ...ENV, VERCEL_AUTOMATION_BYPASS_SECRET: SECRET } }), "ok");
    assert.equal(w.calls.fetch.length, 1);
    assert.equal(Object.keys(w.calls.fetch[0].init.headers).some((key) => /bypass/i.test(key)), false);
    assert.equal(JSON.stringify(w.calls.fetch[0]).includes(SECRET), false);
  });

  test("放行密钥只发往核验通过的地址：每次带放行头的请求都发往预览，核验没过的情形密钥不出进程；密钥不进 gh 的参数", async () => {
    const production = goodDeployment({ id: 12, production_environment: true });
    const mixed = world({
      deployments: [goodDeployment({ id: 11 }), production],
      statuses: { 11: [goodStatus({ id: 21 })], 12: [goodStatus({ id: 22, environment_url: OTHER_URL, target_url: OTHER_URL, log_url: OTHER_URL })] },
    });
    await run(mixed);
    for (const call of mixed.calls.fetch) {
      if (call.init.headers["x-vercel-protection-bypass"]) assert.ok(call.url.startsWith(PREVIEW_URL + "/"), call.url);
    }
    assert.equal(mixed.calls.gh.some((line) => line.includes(SECRET)), false);
    const bad = world({ deployments: [goodDeployment({ production_environment: true })] });
    assert.equal(await run(bad), "unavailable");
    assert.equal(bad.calls.fetch.length, 0);
    assert.equal(bad.calls.gh.some((line) => line.includes(SECRET)), false);
  });

  test("缺任何一项必填配置（尤其 CEZ_PREVIEW_SUFFIX）→ unavailable，零请求（gh 也零调用）", async () => {
    for (const key of ["CEZ_PREVIEW_PROJECT_ID", "CEZ_PREVIEW_ENV", "CEZ_PREVIEW_ACTOR_ID", "CEZ_PREVIEW_SLUG", "CEZ_PREVIEW_SUFFIX"]) {
      const env = { ...ENV };
      delete env[key];
      const w = world();
      assert.equal(await run(w, env), "unavailable", key);
      assert.equal(w.calls.fetch.length, 0, key);
      assert.equal(w.calls.gh.length, 0, key);
      assert.equal(configFromEnv(env), null, key);
    }
    assert.equal(configFromEnv({ ...ENV, CEZ_PREVIEW_SUFFIX: "" }), null);
  });

  test("CEZ_PRODUCTION_ORIGIN 可选：不设也能探测", async () => {
    const env = { ...ENV };
    delete env.CEZ_PRODUCTION_ORIGIN;
    assert.equal(await run(world(), env), "ok");
  });

  test("参数不合法（PR 号、提交号）、gh 抛错、返回不是数组 → unavailable，从不抛错", async () => {
    for (const [pr, sha] of [[0, SHA], ["x", SHA], [7, "abc"], [7, "A".repeat(40)], [7, undefined]]) {
      const w = world();
      assert.equal(await probe(pr, sha, { io: w.io, env: ENV }), "unavailable");
      assert.equal(w.calls.fetch.length, 0);
    }
    assert.equal(await run(world({ ghError: new Error("gh failed") })), "unavailable");
    assert.equal(await run(world({ deployments: { not: "an array" } })), "unavailable");
  });
});

describe("HP-4 命令行：永远退出 0，只打印一个词", () => {
  test("没有配置：打印 unavailable、退出 0，不输出密钥或地址", () => {
    const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, VERCEL_AUTOMATION_BYPASS_SECRET: SECRET, CEZ_PROBE_SECRET_FILE: join(dirname(script), "no-such-secret-file") };
    const result = spawnSync(process.execPath, [script, "7", SHA], { encoding: "utf8", env });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "unavailable\n");
    assert.equal((result.stdout + result.stderr).includes(SECRET), false);
  });
  test("参数不对：同样打印 unavailable、退出 0", () => {
    const result = spawnSync(process.execPath, [script], { encoding: "utf8", env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot } });
    assert.equal(result.status, 0);
    assert.equal(result.stdout, "unavailable\n");
  });
});

describe("HP-5 放行密钥的隔离：gh 子进程的环境、密钥文件的读取", () => {
  test("scrubbedEnv 去掉名字带 BYPASS_SECRET 或 PROBE_SECRET 的变量，其余原样保留，不改原对象", () => {
    const env = { PATH: "/bin", CEZ_PREVIEW_SLUG: "shop", VERCEL_AUTOMATION_BYPASS_SECRET: SECRET, vercel_automation_bypass_secret: SECRET, CEZ_PROBE_SECRET_FILE: "/x/y" };
    const out = scrubbedEnv(env);
    assert.deepEqual(Object.keys(out).sort(), ["CEZ_PREVIEW_SLUG", "PATH"]);
    assert.equal(Object.keys(env).length, 5);
  });

  test("defaultIo 的 gh 显式传一份不含放行密钥的环境（就算进程环境里有），参数里也没有密钥；非密钥配置照常传", () => {
    const seen = [];
    const exec = (file, args, options) => { seen.push({ file, args, options }); return "{}"; };
    const env = { PATH: "/bin", ...ENV, VERCEL_AUTOMATION_BYPASS_SECRET: SECRET, CEZ_PROBE_SECRET_FILE: "/x/probe-secret" };
    defaultIo({ exec, env }).gh(["pr", "view", "7"]);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].file, "gh");
    assert.ok(seen[0].options.env, "必须显式传 env，不能继承");
    assert.equal(JSON.stringify(seen[0]).includes(SECRET), false);
    assert.equal("VERCEL_AUTOMATION_BYPASS_SECRET" in seen[0].options.env, false);
    assert.equal("CEZ_PROBE_SECRET_FILE" in seen[0].options.env, false);
    assert.equal(seen[0].options.env.CEZ_PREVIEW_SLUG, "shop");
  });

  test("secretFilePath：CEZ_PROBE_SECRET_FILE 优先，缺省 <home>/.config/cezar/probe-secret", () => {
    assert.equal(secretFilePath({ CEZ_PROBE_SECRET_FILE: "/custom/file" }, "/home/u"), "/custom/file");
    assert.match(secretFilePath({}, "/home/u").replaceAll("\\", "/"), /^\/home\/u\/\.config\/cezar\/probe-secret$|[/]home[/]u[/]\.config[/]cezar[/]probe-secret$/);
  });

  const stat = (over = {}) => ({ isFile: () => true, isSymbolicLink: () => false, size: 25, uid: 1000, mode: 0o100600, ...over });
  test("secretFileOk：非 Windows 要普通文件、不是符号链接、属主是本人、组和其他人没有权限位、1 到 4096 字节", () => {
    const posix = { platform: "linux", uid: 1000 };
    assert.equal(secretFileOk(stat(), posix), true);
    assert.equal(secretFileOk(stat({ mode: 0o100400 }), posix), true);
    for (const [name, bad] of [
      ["组可读", stat({ mode: 0o100640 })], ["其他人可读", stat({ mode: 0o100604 })], ["组可写", stat({ mode: 0o100620 })],
      ["别人的文件", stat({ uid: 0 })], ["符号链接", stat({ isSymbolicLink: () => true })], ["不是普通文件", stat({ isFile: () => false })],
      ["空文件", stat({ size: 0 })], ["太大", stat({ size: 4097 })], ["没有元数据", null],
    ]) assert.equal(secretFileOk(bad, posix), false, name);
  });

  test("secretFileOk：Windows 读不到权限位，只查普通文件、非符号链接、大小", () => {
    assert.equal(secretFileOk(stat({ mode: 0o100666, uid: 0 }), { platform: "win32", uid: null }), true);
    assert.equal(secretFileOk(stat({ isSymbolicLink: () => true }), { platform: "win32", uid: null }), false);
    assert.equal(secretFileOk(stat({ size: 0 }), { platform: "win32", uid: null }), false);
  });

  test("readProbeSecret（注入文件系统）：合格文件 → 去掉首尾空白的内容；任何不合格 → null，不抛错", () => {
    const env = { CEZ_PROBE_SECRET_FILE: "/secrets/probe" };
    const posix = { platform: "linux", uid: 1000 };
    const read = (text, statOver = {}) => readProbeSecret({ env, ...posix, lstat: () => stat(statOver), readFile: () => text });
    assert.equal(read(SECRET + "\n"), SECRET);
    assert.equal(read("  " + SECRET + "\r\n"), SECRET);
    for (const [name, text] of [["中间有空白", "a b"], ["多行", "a\nb"], ["空", "  \n"], ["含中文", "密钥"], ["含控制字符", "a\u0001b"], ["太长", "x".repeat(513)]]) {
      assert.equal(read(text), null, name);
    }
    assert.equal(read(SECRET, { mode: 0o100644 }), null, "权限太宽就不用");
    assert.equal(readProbeSecret({ env, ...posix, lstat: () => { throw new Error("ENOENT"); }, readFile: () => SECRET }), null);
    assert.equal(readProbeSecret({ env, ...posix, lstat: () => stat(), readFile: () => { throw new Error("EACCES"); } }), null);
  });

  test("readProbeSecret（真实文件）：合格的文件读得到；不存在、符号链接 → null；非 Windows 上权限太宽 → null", () => {
    const dir = makeFixtureDir("hp-secret-file");
    try {
      const file = join(dir, "probe-secret");
      writeFileSync(file, SECRET + "\n");
      chmodSync(file, 0o600);
      const env = { CEZ_PROBE_SECRET_FILE: file };
      assert.equal(readProbeSecret({ env }), SECRET);
      assert.equal(readProbeSecret({ env: { CEZ_PROBE_SECRET_FILE: join(dir, "missing") } }), null);
      if (process.platform !== "win32") {
        chmodSync(file, 0o644);
        assert.equal(readProbeSecret({ env }), null);
        chmodSync(file, 0o600);
        const link = join(dir, "link");
        try {
          symlinkSync(file, link);
          assert.equal(readProbeSecret({ env: { CEZ_PROBE_SECRET_FILE: link } }), null);
        } catch (error) {
          if (error.code !== "EPERM") throw error;
        }
      }
    } finally {
      removeFixtureDir(dir);
    }
  });
});
