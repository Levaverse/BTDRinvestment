// file-perm.mjs：核对和锁定"只有你能读"的文件。FP-1 到 FP-16。
// Windows 的访问权限用假的 icacls（注入的 run）覆盖：合格、含 Everyone、含陌生账号、icacls 不存在、锁定成功与失败；
// 不依赖真实 Windows 权限。Linux、macOS 用注入的权限位，在非 Windows 上再用真文件和真 chmod 验一遍。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { checkFile, lockFile, normalizePath, parseIcacls } from "../../../.ai/bin/file-perm.mjs";
import { makeFixtureDir, removeFixtureDir } from "./helpers/fixture-root.mjs";

const script = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", ".ai", "bin", "file-perm.mjs");
const dir = makeFixtureDir("file-perm");
after(() => removeFixtureDir(dir));
mkdirSync(join(dir, "项目 一"), { recursive: true });
const envFile = join(dir, "项目 一", ".env.local");
writeFileSync(envFile, "A=1\n");

const user = { name: "tester", domains: ["BOX01"] };

// 假 icacls 的输出：第一行以文件名开头，后面缩进对齐，空行后是汇总，和真实 icacls 的版式一致。
function icaclsOutput(name, entries) {
  const lines = entries.map((e, i) => (i === 0 ? name + " " : " ".repeat(name.length + 1)) + e);
  return lines.join("\r\n") + "\r\n\r\nSuccessfully processed 1 files; Failed processing 0 files\r\n";
}
const GOOD = ["NT AUTHORITY\\SYSTEM:(F)", "BUILTIN\\Administrators:(F)", "BOX01\\tester:(F)"];

// 假的 run：按调用的参数返回；记录每次调用。
function fakeRun({ list = GOOD, status = 0, lockStatus = 0, missing = false, afterLock } = {}) {
  const calls = [];
  const fn = (command, args, options) => {
    calls.push({ command, args, options });
    if (missing) return { status: null, error: Object.assign(new Error("spawn icacls ENOENT"), { code: "ENOENT" }) };
    if (args.includes("/inheritance:r")) return { status: lockStatus, stdout: "", stderr: "" };
    const locked = calls.some((c) => c.args.includes("/inheritance:r"));
    return { status, stdout: icaclsOutput(args[0], locked && afterLock ? afterLock : list), stderr: "" };
  };
  fn.calls = calls;
  return fn;
}
const win = (extra = {}) => ({ platform: "win32", user, env: {}, ...extra });

describe("Windows：用 icacls 核对", () => {
  test("FP-1 只有本人、SYSTEM、Administrators：通过；调用的是 icacls <文件名>，在文件所在目录里运行", () => {
    const run = fakeRun();
    const r = checkFile(envFile, win({ run }));
    assert.equal(r.code, 0, r.message);
    assert.equal(run.calls.length, 1);
    assert.equal(run.calls[0].command, "icacls.exe");
    assert.deepEqual(run.calls[0].args, [".env.local"]);
    assert.equal(run.calls[0].options.cwd, dirname(envFile));
  });

  test("FP-2 本人写成 用户名 或 域名\\用户名 都认，大小写不论", () => {
    for (const me of ["tester:(F)", "BOX01\\TESTER:(F)", "box01\\tester:(R)", ".\\tester:(F)"]) {
      const r = checkFile(envFile, win({ run: fakeRun({ list: ["NT AUTHORITY\\SYSTEM:(F)", me] }) }));
      assert.equal(r.code, 0, me + " " + r.message);
    }
  });

  test("FP-3 多出 Everyone、Users、Authenticated Users 任何一个：不通过，说出是谁", () => {
    for (const bad of ["Everyone:(R)", "BUILTIN\\Users:(I)(RX)", "NT AUTHORITY\\Authenticated Users:(M)"]) {
      const r = checkFile(envFile, win({ run: fakeRun({ list: [...GOOD, bad] }) }));
      assert.equal(r.code, 1, bad);
      assert.ok(r.message.includes(bad.split(":")[0]), r.message);
    }
  });

  test("FP-4 陌生账号（别的用户、别的域的同名用户）：不通过", () => {
    const stranger = checkFile(envFile, win({ run: fakeRun({ list: [...GOOD, "BOX01\\someone:(F)"] }) }));
    assert.equal(stranger.code, 1);
    const otherDomain = checkFile(envFile, win({ run: fakeRun({ list: ["NT AUTHORITY\\SYSTEM:(F)", "OTHER\\tester:(F)"] }) }));
    assert.equal(otherDomain.code, 1);
  });

  test("FP-5 icacls 不存在或没跑成：退出码 3（查不了），不假装通过", () => {
    assert.equal(checkFile(envFile, win({ run: fakeRun({ missing: true }) })).code, 3);
    assert.equal(checkFile(envFile, win({ run: fakeRun({ status: 5 }) })).code, 3);
    const unreadable = checkFile(envFile, win({ run: () => ({ status: 0, stdout: "garbage\r\n", stderr: "" }) }));
    assert.equal(unreadable.code, 3);
  });

  test("FP-6 文件不存在：退出码 3；mode 带了组或其他人的位（如 644）：Windows 上查不了，退出码 3", () => {
    assert.equal(checkFile(join(dir, "没有.env.local"), win({ run: fakeRun() })).code, 3);
    assert.equal(checkFile(envFile, win({ run: fakeRun(), mode: "644" })).code, 3);
    assert.equal(checkFile(envFile, win({ run: fakeRun(), mode: "400" })).code, 0);
  });

  test("FP-7 解析：路径含空格和中文、icacls 把完整路径打在第一行也能认", () => {
    assert.deepEqual(parseIcacls(icaclsOutput(".env.local", GOOD), ".env.local"), ["NT AUTHORITY\\SYSTEM", "BUILTIN\\Administrators", "BOX01\\tester"]);
    const full = "E:\\Projects\\项目 一\\.env.local NT AUTHORITY\\SYSTEM:(F)\r\n                       BOX01\\tester:(F)\r\n\r\nSuccessfully processed 1 files; Failed processing 0 files\r\n";
    assert.deepEqual(parseIcacls(full, ".env.local"), ["NT AUTHORITY\\SYSTEM", "BOX01\\tester"]);
  });
});

describe("Windows：用 icacls 锁定", () => {
  test("FP-8 锁定成功：运行 icacls <文件名> /inheritance:r /grant:r 域名\\用户:F，然后复检通过", () => {
    const run = fakeRun({ list: [...GOOD, "Everyone:(R)"], afterLock: ["BOX01\\tester:(F)"] });
    assert.equal(checkFile(envFile, win({ run })).code, 1, "锁之前不通过");
    const r = lockFile(envFile, win({ run }));
    assert.equal(r.code, 0, r.message);
    const lock = run.calls.find((c) => c.args.includes("/inheritance:r"));
    assert.deepEqual(lock.args, [".env.local", "/inheritance:r", "/grant:r", "BOX01\\tester:F"]);
    assert.equal(lock.command, "icacls.exe");
  });

  test("FP-9 锁定失败（icacls 返回非 0）：退出码 1，不复检", () => {
    const run = fakeRun({ lockStatus: 5 });
    const r = lockFile(envFile, win({ run }));
    assert.equal(r.code, 1);
    assert.equal(run.calls.length, 1);
  });

  test("FP-10 锁定命令成功但复检仍不通过：退出码 1", () => {
    const run = fakeRun({ afterLock: ["BOX01\\tester:(F)", "Everyone:(R)"] });
    const r = lockFile(envFile, win({ run }));
    assert.equal(r.code, 1);
    assert.ok(r.message.includes("Everyone"), r.message);
  });

  test("FP-11 icacls 不存在：退出码 3；文件不存在：退出码 3；读不到用户名：退出码 1", () => {
    assert.equal(lockFile(envFile, win({ run: fakeRun({ missing: true }) })).code, 3);
    assert.equal(lockFile(join(dir, "没有"), win({ run: fakeRun() })).code, 3);
    assert.equal(lockFile(envFile, win({ run: fakeRun(), user: { name: "", domains: [] } })).code, 1);
  });
});

describe("Linux、macOS：仍然查权限位", () => {
  test("FP-12 权限位正好是 600 通过，其他值不通过并说出实际值", () => {
    const ok = checkFile(envFile, { platform: "linux", statMode: () => 0o600 });
    assert.equal(ok.code, 0);
    const open = checkFile(envFile, { platform: "darwin", statMode: () => 0o644 });
    assert.equal(open.code, 1);
    assert.ok(open.message.includes("644"), open.message);
    assert.equal(checkFile(envFile, { platform: "linux", mode: "644", statMode: () => 0o644 }).code, 0);
  });

  test("FP-13 lock 在这些系统上是 chmod 600，再复检", () => {
    let mode = 0o644;
    const chmod = (_file, m) => { mode = m; };
    const r = lockFile(envFile, { platform: "linux", chmod, statMode: () => mode });
    assert.equal(r.code, 0, r.message);
    assert.equal(mode, 0o600);
    const failing = lockFile(envFile, { platform: "linux", chmod: () => { throw new Error("denied"); } });
    assert.equal(failing.code, 1);
  });

  test("FP-14 真文件：chmod 后 check 通过（Windows 上没有权限位，跳过）", { skip: process.platform === "win32" ? "Windows 没有权限位" : false }, () => {
    const real = join(dir, "real.env");
    writeFileSync(real, "x\n");
    chmodSync(real, 0o644);
    assert.equal(checkFile(real, {}).code, 1);
    assert.equal(lockFile(real, {}).code, 0);
    assert.equal(checkFile(real, {}).code, 0);
  });
});

describe("路径和命令行", () => {
  test("FP-15 ~/ 展开成家目录；Git Bash 的 /e/x 在 Windows 上换成 E:\\x", () => {
    assert.equal(normalizePath("~/p/.env.local", { platform: "linux", home: "/home/u" }), normalizePath("/home/u/p/.env.local", { platform: "linux" }));
    assert.equal(normalizePath("/e/Projects/x/.env.local", { platform: "win32" }).toLowerCase(), "e:\\projects\\x\\.env.local");
  });

  test("FP-16 命令行：参数不对退出 2；文件不存在退出 3", () => {
    const run = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });
    assert.equal(run().status, 2);
    assert.equal(run("check").status, 2);
    assert.equal(run("remove", envFile).status, 2);
    assert.equal(run("check", envFile, "--mode").status, 2);
    assert.equal(run("check", join(dir, "没有这个文件")).status, 3);
  });
});
