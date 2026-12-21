// 导入无副作用（2.3a 第 7 项，接口审查 XMOD 收尾）：导入 trusted-release.mjs（连同它导入的 guard.mjs、change-classes.mjs、
// path-pattern.mjs、.ai/bin/batch-state.mjs）本身不得起子进程、发网络请求、读写任何文件，也不读 GITHUB_* 与 MAINTAINER_GITHUB_LOGIN，
// 不设置 process.exitCode。M6-A 的 merge-evidence.mjs、本模块的 merge-gate.mjs、release-preview.mjs 都直接导入它。
// 做法：子进程用 Node 的权限模型（--permission）起，只放行读三个目录；没给 --allow-child-process，所以 git、gh 起不来；
// 白名单以外的文件一读就抛 ERR_ACCESS_DENIED；网络请求被预加载文件拦住。三种副作用都会让子进程非 0 退出。
// 子进程的工作目录是夹具根下的空目录，里面放着诱饵文件 secret.txt 与 .github/release-approvals.json，环境变量只给 PATH（没有任何 GITHUB_*）。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { makeFixtureDir, removeFixtureDir } from "./helpers/fixture-root.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const scripts = dirname(here);
const aiBin = join(scripts, "..", "..", ".ai", "bin");
const helpers = join(here, "helpers");
const preload = pathToFileURL(join(helpers, "no-network-preload.mjs")).href;

const [major, minor] = process.versions.node.split(".").map(Number);
// 权限模型开关在 22.13 之前叫 --experimental-permission。
const supported = major > 22 || (major === 22 && minor >= 13);

const dirs = [];
after(() => dirs.forEach(removeFixtureDir));

function sandbox(name) {
  const dir = makeFixtureDir("import-pure-" + name);
  dirs.push(dir);
  writeFileSync(join(dir, "secret.txt"), "do not read\n");
  mkdirSync(join(dir, ".github"));
  writeFileSync(join(dir, ".github", "release-approvals.json"), '{"approvals": []}\n');
  return dir;
}

// 在权限模型下跑一段模块脚本。
function underPermission(dir, script) {
  return spawnSync(process.execPath, [
    "--permission", "--allow-fs-read=" + scripts, "--allow-fs-read=" + aiBin, "--allow-fs-read=" + helpers,
    "--import", preload, "--input-type=module", "-e", script,
  ], { cwd: dir, encoding: "utf8", env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot } });
}

const importing = (file) => "const m = await import(" + JSON.stringify(pathToFileURL(join(scripts, file)).href + "") + ");\n";

describe("导入无副作用", { skip: supported ? false : "Node 低于 22.13，没有 --permission 开关" }, () => {
  test("trusted-release.mjs：只读白名单、无子进程权限、网络被拦的子进程里导入，退出 0、标准错误为空、导出名含 checkEvidence 等", () => {
    const result = underPermission(sandbox("trusted-release"), importing("trusted-release.mjs") + "console.log(Object.keys(m).sort().join(','));");
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
    const names = result.stdout.trim().split(",");
    for (const name of ["checkEvidence", "releasesThrough", "hasTrustedSchemaStatus", "verifyE2e", "manual", "defaultIo"]) {
      assert.ok(names.includes(name), name + " 应在导出里：" + result.stdout);
    }
  });

  for (const file of ["release-preview.mjs", "guard.mjs", "change-classes.mjs", "path-pattern.mjs", "migrate-schema.mjs", "migration-sql.mjs", "preview-slots.mjs", "preview-slots-db.mjs", "preview-slots-entry.mjs", "preview-evidence.mjs"]) {
    test(file + "：同样的子进程里导入，退出 0、标准错误为空，process.exitCode 没有被设置", () => {
      const result = underPermission(sandbox(file.replace(/\W/g, "-")), importing(file) + "console.log(process.exitCode ?? 'unset');");
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stderr, "");
      assert.equal(result.stdout.trim(), "unset");
    });
  }

  // 下面三例证明夹具本身在起作用：没有它们，上面的"退出 0"可能只是因为什么都没拦住。
  test("夹具在工作：白名单以外的文件读不了（ERR_ACCESS_DENIED）", () => {
    const result = underPermission(sandbox("denied-read"), "import { readFileSync } from 'node:fs'; readFileSync('secret.txt', 'utf8');");
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /ERR_ACCESS_DENIED/);
  });
  test("夹具在工作：起子进程被拒（ERR_ACCESS_DENIED）", () => {
    const result = underPermission(sandbox("denied-child"), "import { execFileSync } from 'node:child_process'; execFileSync('git', ['--version']);");
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /ERR_ACCESS_DENIED/);
  });
  test("夹具在工作：网络请求被预加载文件拦住（network-at-import）", () => {
    const result = underPermission(sandbox("denied-network"), "await fetch('http://blocked.invalid/');");
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /network-at-import/);
  });
});
