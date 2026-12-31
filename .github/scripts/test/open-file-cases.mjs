// open-file.mjs：自动打开要使用者阅读或填写的文件。OF-1 到 OF-12。
// 不真的打开任何程序：用注入的假 spawn 记录调用；真实 CLI 只测会被拒绝的情况（拒绝发生在起子进程之前）。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { checkTarget, msysToWindows, openCommand, openFile } from "../../../.ai/bin/open-file.mjs";
import { makeFixtureDir, removeFixtureDir } from "./helpers/fixture-root.mjs";

const script = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", ".ai", "bin", "open-file.mjs");
const dir = makeFixtureDir("open-file");
after(() => removeFixtureDir(dir));

const root = join(dir, "项目 一");
const outside = join(dir, "别处");
mkdirSync(join(root, "docs"), { recursive: true });
mkdirSync(outside, { recursive: true });
writeFileSync(join(root, "docs", "questionnaire.md"), "# q\n");
writeFileSync(join(root, "docs", "plan.TXT"), "plan\n");
writeFileSync(join(root, "docs", "page.html"), "<p>x</p>\n");
writeFileSync(join(root, "docs", "run.sh"), "echo hi\n");
writeFileSync(join(root, "docs", "tool.exe"), "MZ\n");
writeFileSync(join(root, "docs", "noext"), "x\n");
writeFileSync(join(root, "docs", "a&b.md"), "x\n");
writeFileSync(join(outside, "secret.md"), "outside\n");
mkdirSync(join(root, "docs", "dir.md"));
let linkOk = true;
try {
  symlinkSync(join(outside, "secret.md"), join(root, "docs", "link.md"));
} catch {
  linkOk = false; // Windows 上没有权限建符号链接时跳过这一条
}

function fakeSpawn(result = { status: 0 }) {
  const calls = [];
  const fn = (command, args, options) => {
    calls.push({ command, args, options });
    if (result instanceof Error) throw result;
    return result;
  };
  fn.calls = calls;
  return fn;
}
const q = join(root, "docs", "questionnaire.md");

describe("路径核对", () => {
  test("OF-1 项目内的 .md、.txt（大小写不论）、.html 通过，返回真实绝对路径", () => {
    for (const name of ["questionnaire.md", "plan.TXT", "page.html"]) {
      const r = checkTarget(join(root, "docs", name), { root, cwd: root });
      assert.equal(r.ok, true, name);
    }
  });

  test("OF-2 相对路径按当前目录算", () => {
    assert.equal(checkTarget("docs/questionnaire.md", { root, cwd: root }).ok, true);
    assert.equal(checkTarget("questionnaire.md", { root, cwd: join(root, "docs") }).ok, true);
  });

  test("OF-3 扩展名不对、没有扩展名、目录、不存在的一律拒绝", () => {
    for (const name of ["run.sh", "tool.exe", "noext", "dir.md", "nope.md"]) {
      const r = checkTarget(join(root, "docs", name), { root, cwd: root });
      assert.equal(r.ok, false, name);
    }
    assert.equal(checkTarget("", { root, cwd: root }).ok, false);
  });

  test("OF-4 项目目录之外的文件拒绝，用 .. 绕出去也拒绝", () => {
    assert.equal(checkTarget(join(outside, "secret.md"), { root, cwd: root }).ok, false);
    assert.equal(checkTarget("../别处/secret.md", { root, cwd: root }).ok, false);
  });

  test("OF-5 指向项目外的符号链接拒绝", { skip: linkOk ? false : "没有权限建符号链接" }, () => {
    const r = checkTarget(join(root, "docs", "link.md"), { root, cwd: root });
    assert.equal(r.ok, false);
  });

  test("OF-6 Windows：路径含 & 等 cmd 特殊字符拒绝；别的平台不拒", () => {
    const file = join(root, "docs", "a&b.md");
    assert.equal(checkTarget(file, { root, cwd: root, platform: "win32" }).ok, false);
    assert.equal(checkTarget(file, { root, cwd: root, platform: "linux" }).ok, true);
  });

  test("OF-7 Git Bash 的 /e/x 在 Windows 上换成 E:\\x，别的平台不动", () => {
    assert.equal(msysToWindows("/e/Projects/a b/c.md", "win32"), "E:\\Projects\\a b\\c.md");
    assert.equal(msysToWindows("/e", "win32"), "E:\\");
    assert.equal(msysToWindows("/e/Projects/c.md", "linux"), "/e/Projects/c.md");
    assert.equal(msysToWindows("docs/c.md", "win32"), "docs/c.md");
  });
});

describe("按平台调起", () => {
  test("OF-8 win32：cmd /c start \"\" <路径>，参数是数组，路径整体一个参数", () => {
    const c = openCommand("E:\\项目 一\\a.md", { platform: "win32", env: {} });
    assert.deepEqual(c, { command: "cmd", args: ["/c", "start", "", "E:\\项目 一\\a.md"] });
  });

  test("OF-9 darwin 用 open，linux 用 xdg-open；linux 没有 DISPLAY 和 WAYLAND_DISPLAY 时不调起", () => {
    assert.deepEqual(openCommand("/x/a.md", { platform: "darwin", env: {} }), { command: "open", args: ["/x/a.md"] });
    assert.deepEqual(openCommand("/x/a.md", { platform: "linux", env: { DISPLAY: ":0" } }), { command: "xdg-open", args: ["/x/a.md"] });
    assert.deepEqual(openCommand("/x/a.md", { platform: "linux", env: { WAYLAND_DISPLAY: "w0" } }), { command: "xdg-open", args: ["/x/a.md"] });
    assert.equal(openCommand("/x/a.md", { platform: "linux", env: {} }), null);
  });
});

describe("打开", () => {
  test("OF-10 成功：退出码 0，只说文件名；用注入的 spawn、不经 shell", () => {
    const spawn = fakeSpawn();
    const r = openFile(q, { root, cwd: root, platform: "darwin", env: {}, spawn });
    assert.equal(r.code, 0);
    assert.equal(r.message, "已打开：questionnaire.md");
    assert.equal(spawn.calls.length, 1);
    assert.equal(spawn.calls[0].command, "open");
    assert.equal(spawn.calls[0].args.length, 1);
    assert.notEqual(spawn.calls[0].options.shell, true);
  });

  test("OF-11 失败：命令不存在、系统返回非 0、spawn 抛错、没有图形界面，都退出码 3 并带完整绝对路径", () => {
    const cases = [
      fakeSpawn({ status: null, error: new Error("spawn xdg-open ENOENT") }),
      fakeSpawn({ status: 4 }),
      fakeSpawn(new Error("boom")),
    ];
    for (const spawn of cases) {
      const r = openFile(q, { root, cwd: root, platform: "linux", env: { DISPLAY: ":0" }, spawn });
      assert.equal(r.code, 3);
      assert.ok(r.file.endsWith("questionnaire.md") && r.file.includes("docs"), r.file);
    }
    const spawn = fakeSpawn();
    const headless = openFile(q, { root, cwd: root, platform: "linux", env: {}, spawn });
    assert.equal(headless.code, 3);
    assert.equal(spawn.calls.length, 0, "没有图形界面时不起子进程");
    assert.ok(headless.file.endsWith("questionnaire.md"));
  });

  test("OF-12 路径被拒：退出码 1，不起子进程", () => {
    const spawn = fakeSpawn();
    const r = openFile(join(root, "docs", "run.sh"), { root, cwd: root, platform: "darwin", env: {}, spawn });
    assert.equal(r.code, 1);
    assert.equal(spawn.calls.length, 0);
  });
});

describe("命令行", () => {
  test("OF-13 没有参数或参数多余：退出 2；被拒的文件（项目目录外）：退出 1 且不打印路径", () => {
    assert.equal(spawnSync(process.execPath, [script], { encoding: "utf8" }).status, 2);
    assert.equal(spawnSync(process.execPath, [script, "a.md", "b.md"], { encoding: "utf8" }).status, 2);
    // 命令行把脚本所在仓库当项目目录；夹具建在仓库内的 local/test-fixtures/ 下，"别处"也在这个仓库里。
    // 装进项目后用仓库里的脚本就测不到拒绝，所以复制一份到夹具项目里跑（脚本只用标准库）。
    const copy = join(root, ".ai", "bin", "open-file.mjs");
    mkdirSync(dirname(copy), { recursive: true });
    copyFileSync(script, copy);
    const r = spawnSync(process.execPath, [copy, join(outside, "secret.md")], { encoding: "utf8" });
    assert.equal(r.status, 1);
    assert.ok(!r.stdout.includes("secret.md"), r.stdout);
  });
});
