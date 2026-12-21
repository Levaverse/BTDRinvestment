// migrate.yml 的生产写入步骤（2.3a 阶段 4 修复 2，第二轮审查中 6、9）：把工作流里真实的 run 脚本取出来，用 bash 运行，PATH 最前放假的 git、node、supabase、tar。
// 不是文本形状的检查：复核命令返回什么上限，迁移器进程拿到的 PRODUCTION_FILE_CAP 就必须是什么；复核失败（命令出错、取不到 main）时迁移器根本没有启动；
// 只读令牌只出现在"取 main"与"复核"这两条命令里，迁移器拿不到。真实的 jq、base64、cmp 照常用（Windows 上是 Git Bash）。
// 找不到可用的 bash 或缺 jq 等命令时整组 skip 并打印原因（与 automerge-cases.mjs 一致）。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { after, describe, test } from "node:test";
import { createRepo } from "./helpers/fake-repo.mjs";
import { makeFixtureDir, removeFixtureDir } from "./helpers/fixture-root.mjs";

const workflow = readFileSync(new URL("../../workflows/migrate.yml", import.meta.url), "utf8");
const posix = (path) => path.replaceAll("\\", "/");

function probeBash() {
  const probe = spawnSync("bash", ["-c", 'for c in jq base64 tar cmp; do command -v "$c" >/dev/null || { echo "missing $c"; exit 1; }; done; echo ok'], { encoding: "utf8" });
  if (probe.error) return "找不到 bash（" + probe.error.code + "），migrate.yml 生产写入步骤的用例没有运行";
  if (probe.status !== 0 || probe.stdout.trim() !== "ok") return "bash 缺少需要的命令（" + (probe.stdout || probe.stderr).trim() + "），migrate.yml 生产写入步骤的用例没有运行";
  return false;
}
const skipReason = probeBash();
if (skipReason) console.log("# 跳过 migrate-step-cases：" + skipReason);

// 工作流里含迁移器调用的那个 run 脚本（去掉缩进）。
function productionScript() {
  const lines = workflow.split("\n");
  const at = lines.findIndex((line) => line.includes('migrate-schema.mjs "$target"'));
  assert.notEqual(at, -1, "找不到生产写入脚本");
  let start = at;
  while (!/^\s*run: \|\s*$/.test(lines[start])) start -= 1;
  const indent = lines[start + 1].match(/^ */)[0].length;
  const body = [];
  for (let i = start + 1; i < lines.length && (lines[i].trim() === "" || lines[i].startsWith(" ".repeat(indent))); i += 1) body.push(lines[i].slice(indent));
  return body.join("\n");
}

const FAKE_MAIN_SHA = "c".repeat(40);
const FAKE_GIT = `#!/bin/sh
echo "git $*" >> "$FAKE_LOG"
case "$1" in
  show-ref) echo "$FAKE_MAIN_SHA refs/remotes/origin/main" ;;
  cat-file) echo commit ;;
esac
case " $* " in
  *" fetch "*)
    echo "fetch-config: $1 $2" >> "$FAKE_LOG"
    [ "$FAKE_FETCH_FAIL" = 1 ] && { echo "fatal: could not read from remote" >&2; exit 128; }
    ;;
esac
exit 0
`;
const FAKE_TAR = `#!/bin/sh
cat > /dev/null
`;
const FAKE_NODE = `#!/bin/sh
case "$*" in
  *production-recheck*)
    echo "RECHECK args=$* GH_TOKEN=\${GH_TOKEN-unset}" >> "$FAKE_LOG"
    echo "MARKER=$(cat "$RUNNER_TEMP/trusted-main/.github/scripts/marker.txt" 2>/dev/null)" >> "$FAKE_LOG"
    if [ "$FAKE_RECHECK_FAIL" = 1 ]; then echo "refused by the recheck" >&2; exit 1; fi
    printf '%s\\n' "$FAKE_RECHECK_JSON"
    ;;
  *migrate-schema.mjs*)
    echo "MIGRATOR args=$* PRODUCTION_ACTOR=\${PRODUCTION_ACTOR-unset} PRODUCTION_FILE_CAP=\${PRODUCTION_FILE_CAP-unset} GIT_READ_TOKEN=\${GIT_READ_TOKEN-unset} GH_TOKEN=\${GH_TOKEN-unset}" >> "$FAKE_LOG"
    echo "CERT extra=\${NODE_EXTRA_CA_CERTS-unset} pgssl=\${PGSSLROOTCERT-unset} content=$(cat "$NODE_EXTRA_CA_CERTS" 2>/dev/null)" >> "$FAKE_LOG"
    : > database.types.ts
    ;;
  *normalize-cli-types.mjs*)
    : > verified-cli.ts
    ;;
esac
exit 0
`;
const FAKE_SUPABASE = `#!/bin/sh
echo "-- generated"
`;

const dirs = [];
after(() => dirs.forEach(removeFixtureDir));

// realRepo 给了就用真实的 git 与 tar，在这个仓库里运行（它自己当自己的 origin）；否则放假的 git、tar。
function run(name, { recheckJson, recheckFail = false, fetchFail = false, mode = "production", cert, realRepo = null } = {}) {
  const dir = realRepo ? realRepo.dir : makeFixtureDir("ms-" + name);
  const bin = makeFixtureDir("ms-" + name + "-bin");
  const temp = realRepo ? makeFixtureDir("ms-" + name + "-temp") : dir;
  dirs.push(dir, bin, temp);
  for (const [file, text] of [["git", FAKE_GIT], ["tar", FAKE_TAR], ["node", FAKE_NODE], ["supabase", FAKE_SUPABASE]].filter(([file]) => !realRepo || !["git", "tar"].includes(file))) {
    writeFileSync(join(bin, file), text);
    chmodSync(join(bin, file), 0o755);
  }
  writeFileSync(join(dir, "expected-cli.ts"), "");
  writeFileSync(join(dir, "verified-context.json"), "{}");
  writeFileSync(join(dir, "step.sh"), productionScript());
  const log = join(realRepo ? bin : dir, "calls.log");
  writeFileSync(log, "");
  const env = { ...process.env };
  const pathKey = Object.keys(env).find((key) => key.toLowerCase() === "path") ?? "PATH";
  env[pathKey] = bin + delimiter + (env[pathKey] ?? "");
  Object.assign(env, {
    MODE: mode, FAKE_LOG: posix(log), RUNNER_TEMP: posix(temp), GITHUB_SERVER_URL: "https://github.com", GIT_READ_TOKEN: mode === "production" ? "read-only-secret" : "",
    SCHEMA_DATABASE_URL: "postgresql://prod", TEST_MIGRATOR_DATABASE_URL: "postgresql://test", DATABASE_CA_CERT_BASE64: cert ?? (mode === "production" ? "" : Buffer.from("fake certificate").toString("base64")),
    FAKE_RECHECK_JSON: recheckJson ?? "", FAKE_RECHECK_FAIL: recheckFail ? "1" : "", FAKE_FETCH_FAIL: fetchFail ? "1" : "", FAKE_MAIN_SHA,
  });
  // Actions 的 run 步骤默认是 bash -e。
  const result = spawnSync("bash", ["-e", "step.sh"], { cwd: dir, env, encoding: "utf8", timeout: 60000 });
  const lines = readFileSync(log, "utf8").split("\n").filter(Boolean);
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, lines, migrator: lines.find((line) => line.startsWith("MIGRATOR ")), recheck: lines.find((line) => line.startsWith("RECHECK ")), cert: lines.find((line) => line.startsWith("CERT ")) };
}

describe("migrate.yml 的生产写入步骤（真实的 run 脚本 + 假命令）：复核返回的上限原样传到迁移器；复核失败时迁移器没有启动（审查中 6）", { skip: skipReason }, () => {
  test("机器账号：复核返回的 cap（0、2、1000000）逐个传到迁移器的 PRODUCTION_FILE_CAP，PRODUCTION_ACTOR 是 machine；迁移器收到的参数是生产目标", () => {
    for (const cap of [0, 2, 1000000]) {
      const got = run("cap-" + cap, { recheckJson: JSON.stringify({ actor: "machine", tier: "standard", cap }) });
      assert.equal(got.status, 0, got.stderr);
      assert.ok(got.migrator, "迁移器启动了");
      assert.match(got.migrator, new RegExp(" PRODUCTION_ACTOR=machine PRODUCTION_FILE_CAP=" + cap + " "), got.migrator);
      assert.match(got.migrator, /args=.*migrate-schema\.mjs production verified-releases\.json database\.types\.ts expected\.ts /);
    }
  });
  test("维护者：cap 为 null，迁移器收到 PRODUCTION_ACTOR=maintainer、PRODUCTION_FILE_CAP 为空（不限）", () => {
    const got = run("maintainer", { recheckJson: JSON.stringify({ actor: "maintainer", tier: "standard", cap: null }) });
    assert.equal(got.status, 0, got.stderr);
    assert.match(got.migrator, / PRODUCTION_ACTOR=maintainer PRODUCTION_FILE_CAP= /);
  });
  test("复核命令出错：脚本以非 0 退出，迁移器没有启动，没有生成类型的调用；错误输出带着复核的原话", () => {
    const got = run("recheck-fails", { recheckFail: true, recheckJson: JSON.stringify({ actor: "machine", tier: "standard", cap: 5 }) });
    assert.notEqual(got.status, 0);
    assert.equal(got.migrator, undefined, "迁移器没有启动");
    assert.match(got.stderr, /refused by the recheck/);
  });
  test("取不到 main（fetch 失败）：脚本以非 0 退出，复核与迁移器都没有启动", () => {
    const got = run("fetch-fails", { fetchFail: true, recheckJson: JSON.stringify({ actor: "maintainer", tier: "standard", cap: null }) });
    assert.notEqual(got.status, 0);
    assert.equal(got.recheck, undefined);
    assert.equal(got.migrator, undefined);
  });
  test("复核没有输出可用的结果（空输出、不是 JSON、没有 actor）：脚本失败，迁移器没有启动", () => {
    for (const [name, recheckJson] of [["empty", ""], ["text", "not json"], ["noactor", "{}"]]) {
      const got = run("bad-" + name, { recheckJson });
      assert.notEqual(got.status, 0, name);
      assert.equal(got.migrator, undefined, name);
    }
  });
  test("机器账号的复核结果里没有 cap：步骤不替它补默认值（传空），由迁移器的 productionCap 拒绝", () => {
    const got = run("machine-nocap", { recheckJson: JSON.stringify({ actor: "machine", tier: "standard" }) });
    assert.equal(got.status, 0, got.stderr);
    assert.match(got.migrator, / PRODUCTION_ACTOR=machine PRODUCTION_FILE_CAP= /, "步骤不替它补一个数；迁移器看到机器账号没有合法的数就拒绝（productionCap）");
  });
  test("bootstrap-test 模式：不做生产复核，不取 main，迁移器拿不到 PRODUCTION_ACTOR 与令牌", () => {
    const got = run("bootstrap", { mode: "bootstrap-test" });
    assert.equal(got.status, 0, got.stderr);
    assert.equal(got.recheck, undefined);
    assert.ok(!got.lines.some((line) => line.startsWith("git ")), "没有任何 git 调用");
    assert.match(got.migrator, /args=.*migrate-schema\.mjs test /);
    assert.match(got.migrator, / PRODUCTION_ACTOR=unset PRODUCTION_FILE_CAP=unset GIT_READ_TOKEN= GH_TOKEN=unset/);
  });
});

describe("migrate.yml 的生产写入步骤：只读令牌的范围（审查中 9）", { skip: skipReason }, () => {
  test("取 main 的 fetch 带 -c http.<服务器>/.extraheader（令牌的 base64）；复核只在自己这一条命令的环境里有 GH_TOKEN；迁移器拿不到 GIT_READ_TOKEN 与 GH_TOKEN", () => {
    const got = run("token", { recheckJson: JSON.stringify({ actor: "machine", tier: "standard", cap: 1 }) });
    assert.equal(got.status, 0, got.stderr);
    const header = "AUTHORIZATION: basic " + Buffer.from("x-access-token:read-only-secret").toString("base64");
    assert.ok(got.lines.includes("git -c http.https://github.com/.extraheader=" + header + " fetch --no-tags origin +refs/heads/main:refs/remotes/origin/main"), got.lines.join("\n"));
    assert.ok(got.lines.includes("fetch-config: -c http.https://github.com/.extraheader=" + header));
    assert.ok(got.stdout.includes("::add-mask::" + header), "请求头在日志里被遮住");
    // 固定这次抓取的提交：精确读 refs/remotes/origin/main、核对是提交，解包只用提交号（不写简写 origin/main）
    assert.ok(got.lines.includes("git show-ref --verify refs/remotes/origin/main"));
    assert.ok(got.lines.includes("git cat-file -t " + FAKE_MAIN_SHA));
    assert.ok(got.lines.includes("git archive " + FAKE_MAIN_SHA + " .github/scripts .ai/bin/batch-state.mjs"), got.lines.join("\n"));
    assert.ok(!got.lines.some((line) => line.startsWith("git archive origin/main")), "没有用简写");
    assert.match(got.recheck, / GH_TOKEN=read-only-secret$/);
    assert.match(got.recheck, /production-recheck verified-context\.json /);
    assert.match(got.migrator, / GIT_READ_TOKEN=unset GH_TOKEN=unset$/, "迁移器进程里没有令牌");
    assert.ok(!got.lines.filter((line) => line.startsWith("git ") && !line.includes(" fetch ")).some((line) => line.includes("extraheader")), "别的 git 命令不带凭据");
  });
});

// 真实的 git 与 tar：同名的标签、本地分支顶替不了刚抓取的 main。简写 origin/main 先匹配 refs/tags/origin/main、refs/heads/origin/main，再匹配远端跟踪引用；
// 解包若还写简写，生产复核用的"可信副本"就是 decoy 提交上的代码（假 node 在复核时把解包出来的 marker.txt 记进日志，real 是 main 上的，decoy 是顶替者的）。
describe("migrate.yml 的生产写入步骤：解包的是刚抓取的那个提交，同名的标签、本地分支顶替不了", { skip: skipReason }, () => {
  const recheckJson = JSON.stringify({ actor: "maintainer", tier: "standard", cap: null });
  for (const kind of ["tag", "branch"]) {
    test("同名" + (kind === "tag" ? "标签" : "本地分支") + " origin/main 指向 decoy 提交：复核运行的可信副本取自 main 的提交（marker=real），不是 decoy", () => {
      const repo = createRepo("ms-decoy-" + kind);
      const files = (marker) => ({ ".github/scripts/marker.txt": marker + "\n", ".ai/bin/batch-state.mjs": "// state\n" });
      const main = repo.commit(files("real"), "main", "main");
      const decoy = repo.commit(files("decoy"), "decoy", "decoy");
      repo.git("remote", "add", "origin", repo.dir);
      if (kind === "tag") repo.git("tag", "origin/main", decoy);
      else repo.branch("origin/main", decoy);
      assert.equal(repo.rev("origin/main"), decoy, "前提：简写确实被顶替了，否则本例什么也没证明");
      const got = run("decoy-" + kind, { recheckJson, realRepo: repo });
      assert.equal(got.status, 0, got.stderr);
      assert.deepEqual(got.lines.filter((line) => line.startsWith("MARKER=")), ["MARKER=real"], got.lines.join("\n"));
      assert.equal(repo.rev("refs/remotes/origin/main"), main, "刚抓取的就是 main");
      assert.ok(got.migrator, "迁移器启动了");
    });
  }
  test("远端跟踪引用抓不到（fetch 失败）而同名标签在：不退回标签，步骤失败，复核与迁移器都没有启动", () => {
    const repo = createRepo("ms-decoy-fetch");
    repo.commit({ ".github/scripts/marker.txt": "real\n", ".ai/bin/batch-state.mjs": "// state\n" }, "main", "main");
    const decoy = repo.commit({ ".github/scripts/marker.txt": "decoy\n", ".ai/bin/batch-state.mjs": "// state\n" }, "decoy", "decoy");
    repo.git("remote", "add", "origin", join(repo.dir, "does-not-exist"));
    repo.git("tag", "origin/main", decoy);
    const got = run("decoy-fetch", { recheckJson, realRepo: repo });
    assert.notEqual(got.status, 0);
    assert.equal(got.recheck, undefined);
    assert.equal(got.migrator, undefined);
  });
});

describe("migrate.yml 的证书步骤：证书按需（M7A 1.7b-1）：只有配了 DATABASE_CA_CERT_BASE64 才把证书交给迁移器，没配照常运行", { skip: skipReason }, () => {
  const fake = Buffer.from("fake certificate").toString("base64");
  test("测试模式没配证书：脚本成功，迁移器启动，NODE_EXTRA_CA_CERTS 与 PGSSLROOTCERT 都没有（公共 CA 不要证书，证书也不再是测试模式的必填项）", () => {
    const got = run("cert-none-test", { mode: "bootstrap-test", cert: "" });
    assert.equal(got.status, 0, got.stderr);
    assert.ok(got.migrator, "迁移器启动了");
    assert.match(got.cert, /^CERT extra=unset pgssl=unset content=$/);
  });
  test("测试模式配了证书：解码写成文件，两个变量都指向它，内容就是配置的证书", () => {
    const got = run("cert-test", { mode: "bootstrap-test", cert: fake });
    assert.equal(got.status, 0, got.stderr);
    assert.match(got.cert, /^CERT extra=\S+\/database-ca\.pem pgssl=\S+\/database-ca\.pem content=fake certificate$/);
    const [, extra, pgssl] = /extra=(\S+) pgssl=(\S+)/.exec(got.cert);
    assert.equal(extra, pgssl);
  });
  test("生产模式：没配证书不设，配了就设；复核照常先于迁移器", () => {
    const recheckJson = JSON.stringify({ actor: "maintainer", tier: "standard", cap: null });
    assert.match(run("cert-none-prod", { recheckJson }).cert, /^CERT extra=unset pgssl=unset content=$/);
    const got = run("cert-prod", { recheckJson, cert: fake });
    assert.equal(got.status, 0, got.stderr);
    assert.match(got.cert, /^CERT extra=\S+\/database-ca\.pem pgssl=\S+\/database-ca\.pem content=fake certificate$/);
  });
  test("配了但不是合法的 base64：脚本失败，迁移器没有启动（不会带着一个坏证书去连库）", () => {
    const got = run("cert-bad", { mode: "bootstrap-test", cert: "%%%not base64%%%" });
    assert.notEqual(got.status, 0);
    assert.equal(got.migrator, undefined);
  });
});
