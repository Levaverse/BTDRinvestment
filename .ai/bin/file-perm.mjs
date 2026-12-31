// 核对或锁定"只有你能读"的文件（典型：本机 .env.local）。清单里 smoke 类型为 file_perm 的项用它，不要自己用 stat 或 ls 判断。只用 Node 标准库。
//   node .ai/bin/file-perm.mjs check <路径> [--mode 600]    核对
//   node .ai/bin/file-perm.mjs lock  <路径>                  锁定成只有你能读（锁完自动复检一次）
// Linux、macOS：看权限位，必须正好等于 --mode（缺省 600）；lock 就是 chmod 600。
// Windows（NTFS 没有这套权限位）：用 icacls 看访问控制表，只允许当前用户、NT AUTHORITY\SYSTEM、BUILTIN\Administrators；
//   出现 Everyone、Users、Authenticated Users 或其他任何账号都算不通过。Windows 上只支持"组和其他人都没有权限"的 mode（如 600、400）。
//   lock 运行 icacls <文件> /inheritance:r /grant:r "<当前用户>:F"：去掉继承来的权限，只留当前用户。
// 退出码：0 通过（或已锁定并复检通过）；1 不通过（或锁定失败），说明原因；2 用法错误；3 查不了（文件不存在、没有 icacls、读不懂输出等）。
// 为测试可注入：platform、run（起子进程）、user（当前用户和域名）、statMode、chmod。导入本文件没有副作用。
// Windows 上非英文系统的内置账号显示名可能不同；认不出的账号一律按"不通过"处理，lock 之后只剩当前用户，所以仍然安全【待验证】。
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, statSync } from "node:fs";
import os from "node:os";
import { basename, dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const BUILTIN = ["nt authority\\system", "builtin\\administrators", "s-1-5-18", "s-1-5-32-544", "*s-1-5-18", "*s-1-5-32-544"];

export function normalizePath(input, { platform = process.platform, home = os.homedir() } = {}) {
  let p = String(input ?? "");
  if (p === "~" || p.startsWith("~/")) p = home + p.slice(1);
  if (platform === "win32") {
    const m = /^\/([a-zA-Z])(\/.*)?$/.exec(p);
    if (m) p = m[1].toUpperCase() + ":" + (m[2] ?? "\\").replaceAll("/", "\\");
  }
  return resolve(p);
}

export function currentUser(env = process.env) {
  let name = env.USERNAME ?? "";
  try {
    name = name || os.userInfo().username;
  } catch {
    // 读不到就用环境变量里的
  }
  const domains = [env.USERDOMAIN, env.COMPUTERNAME].filter(Boolean);
  return { name, domains };
}

// 解析 icacls 的输出：返回账号列表（去掉文件名前缀）。第一行以文件名开头；空行之后是汇总，不看。
export function parseIcacls(stdout, fileName) {
  const accounts = [];
  const lines = String(stdout).replace(/\r/g, "").split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    let line = lines[i];
    if (line.trim() === "") break;
    if (i === 0) {
      const at = line.toLowerCase().indexOf(fileName.toLowerCase());
      if (at >= 0) line = line.slice(at + fileName.length);
    }
    const m = /^\s*(.+?):\(/.exec(line);
    if (m) accounts.push(m[1].trim());
  }
  return accounts;
}

function isAllowed(account, user) {
  const a = account.toLowerCase();
  if (BUILTIN.includes(a)) return true;
  const me = user.name.toLowerCase();
  if (me === "") return false;
  if (a === me) return true;
  const cut = a.lastIndexOf("\\");
  if (cut < 0 || a.slice(cut + 1) !== me) return false;
  const domain = a.slice(0, cut);
  return domain === "." || user.domains.some((d) => d.toLowerCase() === domain);
}

// 返回 { ok, code, message }：code 0 通过，1 不通过，3 查不了。
export function checkFile(input, { mode = "600", platform = process.platform, run = spawnSync, user = currentUser(), statMode, env = process.env } = {}) {
  const file = normalizePath(input, { platform });
  if (!existsSync(file)) return { ok: false, code: 3, message: "文件不存在：" + file };
  if (!/^[0-7]{3,4}$/.test(mode)) return { ok: false, code: 2, message: "--mode 要写成 600 这样的八进制数" };
  if (platform !== "win32") {
    const actual = (statMode ?? ((f) => statSync(f).mode & 0o777))(file);
    const want = parseInt(mode, 8) & 0o777;
    if (actual === want) return { ok: true, code: 0, message: "权限位是 " + actual.toString(8) };
    return { ok: false, code: 1, message: "权限位是 " + actual.toString(8) + "，应该是 " + mode.slice(-3) + "：别的用户可能读得到这个文件" };
  }
  if ((parseInt(mode, 8) & 0o077) !== 0) return { ok: false, code: 3, message: "Windows 上只能核对 600、400 这类只有本人有权限的模式，查不了 " + mode };
  const result = run(env.FILE_PERM_ICACLS || "icacls.exe", [basename(file)], { cwd: dirname(file), encoding: "utf8", timeout: 20000, windowsHide: true });
  if (result.error) return { ok: false, code: 3, message: "找不到 icacls，查不了这个文件的访问权限：" + result.error.message };
  if (result.status !== 0) return { ok: false, code: 3, message: "icacls 没跑成（退出码 " + String(result.status) + "），查不了访问权限" };
  const accounts = parseIcacls(result.stdout, basename(file));
  if (accounts.length === 0) return { ok: false, code: 3, message: "读不懂 icacls 的输出，查不了访问权限" };
  const extra = accounts.filter((a) => !isAllowed(a, user));
  if (extra.length > 0) {
    const names = extra.map((a) => (/^\*?S-1-/i.test(a) ? "未识别的账号" : a));
    return { ok: false, code: 1, message: "除了你自己，还有别的账号能访问这个文件：" + [...new Set(names)].join("、") };
  }
  return { ok: true, code: 0, message: "只有你自己、系统和管理员能访问" };
}

// 返回 { ok, code, message }：先锁，再复检一次。
export function lockFile(input, { platform = process.platform, run = spawnSync, user = currentUser(), chmod = chmodSync, env = process.env, statMode } = {}) {
  const file = normalizePath(input, { platform });
  if (!existsSync(file)) return { ok: false, code: 3, message: "文件不存在：" + file };
  if (platform !== "win32") {
    try {
      chmod(file, 0o600);
    } catch (error) {
      return { ok: false, code: 1, message: "没能把权限改成 600：" + error.message };
    }
    return checkFile(input, { mode: "600", platform, run, user, env, statMode });
  }
  if (user.name === "") return { ok: false, code: 1, message: "读不到当前用户名，没法锁定" };
  const who = (user.domains[0] ? user.domains[0] + "\\" : "") + user.name;
  const result = run(env.FILE_PERM_ICACLS || "icacls.exe", [basename(file), "/inheritance:r", "/grant:r", who + ":F"], { cwd: dirname(file), encoding: "utf8", timeout: 20000, windowsHide: true });
  if (result.error) return { ok: false, code: 3, message: "找不到 icacls，没法锁定：" + result.error.message };
  if (result.status !== 0) return { ok: false, code: 1, message: "icacls 锁定没成功（退出码 " + String(result.status) + "）" };
  return checkFile(input, { mode: "600", platform, run, user, env });
}

function main() {
  const args = process.argv.slice(2);
  const usage = "用法：node .ai/bin/file-perm.mjs check <路径> [--mode 600] | lock <路径>";
  const [action, target, ...rest] = args;
  if (!["check", "lock"].includes(action) || !target || target.startsWith("-")) {
    console.error(usage);
    process.exit(2);
  }
  let mode = "600";
  if (action === "check" && rest.length === 2 && rest[0] === "--mode") mode = rest[1];
  else if (rest.length > 0) {
    console.error(usage);
    process.exit(2);
  }
  const result = action === "check" ? checkFile(target, { mode }) : lockFile(target);
  const label = result.code === 0 ? (action === "lock" ? "已锁定：" : "通过：") : result.code === 1 ? "不通过：" : "没查成：";
  (result.ok ? console.log : console.error)(label + result.message);
  process.exit(result.code);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
