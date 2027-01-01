// 服务器上的可信入口（.ai/bin/trust-entry.sh，装成 /usr/local/bin/cezar-trust）：静态核对它只做三件事、令牌不出现在输出和参数里；
// 有 GNU bash 和 getent（Linux）时，用一个临时"家目录"真跑参数与令牌文件的检查（这时入口以当前用户运行，不经 sudo）。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../../../.ai/bin/trust-entry.sh", import.meta.url));
const text = readFileSync(script, "utf8");
const dirs = [];
after(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

describe("可信入口：静态核对", () => {
  test("只认 has、check、dispatch-review、merge 四个动作，仓库名和 PR 编号严格校验；用法错误退出 2", () => {
    assert.match(text, /^\s+has\) \[\[ -f "\$token_file"/m);
    assert.match(text, /^\s+check\|dispatch-review\|merge\) ;;$/m);
    assert.match(text, /\^\[A-Za-z0-9_\.-\]\{1,100\}\/\[A-Za-z0-9_\.-\]\{1,100\}\$/);
    assert.match(text, /\[\[ \$# -eq 3 && "\$pr" =~ \^\[1-9\]\[0-9\]\{0,8\}\$ \]\]/);
    assert.match(text, /fail "\$usage" 2/);
  });
  test("merge：在自己的副本里停在 origin/main，照常跑 origin/main 的 trusted-run.sh merge-pr.sh；令牌经 gh 取凭据，不写进远端地址；带 CEZAR_TRUST_INSIDE 防止转回入口", () => {
    assert.match(text, /helper='!\/usr\/bin\/gh auth git-credential'/);
    assert.match(text, /clone -q "https:\/\/github\.com\/\$repo\.git"/);
    assert.match(text, /git checkout -q -f --detach refs\/remotes\/origin\/main/);
    assert.match(text, /flock -w 900 9/, "同一个仓库同时只跑一次");
    assert.match(text, /refuse guardrail-change .* 6$/m, "改护栏文件的 PR 提前拦下，退出 6");
    assert.match(text, /MSYS_NO_PATHCONV=1 git show refs\/remotes\/origin\/main:\.ai\/bin\/trusted-run\.sh > "\$runner"/);
    assert.match(text, /CEZAR_TRUST_INSIDE=1 bash "\$runner" merge-pr\.sh "\$pr"/);
  });
  test("令牌只从本用户家目录的 600 文件读、只交给 gh 的环境，不打印、不写日志、不进命令行参数；先清掉会影响 gh 的环境变量", () => {
    assert.match(text, /unset GH_TOKEN GITHUB_TOKEN GH_HOST GH_REPO GH_CONFIG_DIR/);
    assert.match(text, /\[\[ "\$\(stat -c '%U %a' "\$token_file"\)" == "\$\(id -un\) 600" \]\]/);
    assert.match(text, /export GH_TOKEN="\$token"\nunset token/);
    assert.ok(!/printf[^\n]*\$(?:GH_TOKEN|token)\b/.test(text), "不打印令牌");
    assert.ok(!/gh [^\n]*\$(?:GH_TOKEN|token)\b/.test(text), "令牌不进 gh 的参数");
  });
  test("dispatch-review 只转发形状合格的回执载荷，固定触发 independent-review.yml --ref main", () => {
    assert.match(text, /keys == \["nonce", "pr", "receipt"\]/);
    assert.match(text, /jq -es 'length == 1 and/, "整段输入恰好一份 JSON");
    assert.match(text, /key=\$\{key,,\}/, "令牌目录名一律小写");
    assert.match(text, /^cd "\$home"$/m, "先切到自己的家目录");
    assert.match(text, /test\("\^\[0-9a-f\]\{16\}\$"\)/);
    assert.match(text, /gh workflow run independent-review\.yml -R "\$repo" --ref main --json/);
    const code = text.split("\n").filter((line) => !line.trimStart().startsWith("#")).join("\n");
    const calls = code.match(/\bgh (?:workflow|api|pr|repo|auth|secret|variable) \S+/g) ?? [];
    assert.deepEqual(calls.sort(), ["gh api --paginate", "gh api user", "gh auth git-credential'", "gh workflow run"], "只读 PR 的文件、读账号、触发签发工作流，加上 git 取凭据用的 gh auth git-credential");
  });
});

const bash = spawnSync("bash", ["-c", "command -v getent && command -v stat && command -v jq"], { encoding: "utf8" });
const linux = process.platform !== "win32" && bash.status === 0;
describe("可信入口：在 Linux 上真跑（不经 sudo，以当前用户）", { skip: linux ? false : "需要 Linux 上的 bash、getent、stat、jq" }, () => {
  const run = (args, input = "") => spawnSync("bash", [script, ...args], { input, encoding: "utf8" });
  test("参数不对退出 2；这个仓库没有令牌时 has 退出 3、check 退出 3", () => {
    assert.equal(run(["has"]).status, 2);
    assert.equal(run(["has", "../x"]).status, 2);
    assert.equal(run(["push", "o/r"]).status, 2);
    assert.equal(run(["has", "nobody-here/none-" + process.pid]).status, 3);
    assert.equal(run(["check", "nobody-here/none-" + process.pid]).status, 3);
  });
  test("令牌文件权限不是 600、内容不像令牌：退出 3，不调用 gh", () => {
    const home = spawnSync("bash", ["-c", "getent passwd \"$(id -un)\" | cut -d: -f6"], { encoding: "utf8" }).stdout.trim();
    const repo = "trust-case/r" + process.pid;
    const dir = join(home, "tokens", repo.replace("/", "__"));
    mkdirSync(dir, { recursive: true });
    dirs.push(dir);
    const file = join(dir, "machine-token");
    writeFileSync(file, "github_pat_" + "a".repeat(40) + "\n");
    chmodSync(file, 0o644);
    assert.equal(run(["check", repo]).status, 3);
    chmodSync(file, 0o600);
    writeFileSync(file, "not a token\n");
    assert.equal(run(["check", repo]).status, 3);
    assert.equal(run(["dispatch-review", repo], "{}").status, 3);
  });
});
