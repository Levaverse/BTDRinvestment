// 用系统默认程序打开一个要你阅读或填写的文件（问卷、档位记录、方案、计划、接入清单等）。只用 Node 标准库。
//   node .ai/bin/open-file.mjs <路径>
// 只允许：项目目录内的普通文件，扩展名是 .md、.txt、.html（不区分大小写）。其余一律拒绝，不会去运行可执行文件或脚本。
// 按平台调起：win32 用 cmd /c start ""，darwin 用 open，linux 用 xdg-open；参数一律用数组传给子进程，不经 shell 拼接。
// 退出码：0 已发起打开；1 路径不允许（越出项目目录、扩展名不对、不是普通文件、不存在、含 cmd 特殊字符）；
//         2 用法错误；3 打开失败或没有图形界面（会打印文件的完整绝对路径，请原样转告使用者，让他自己打开）。
// 相对路径按当前目录算。为测试可注入：spawn（起子进程）、platform、env、root（项目目录）、cwd。导入本文件没有副作用。
// 另导出 windowsDownloadsDir()：只读注册表里 Windows"下载"文件夹的真实位置，给 questionnaire-html.mjs 写回时找下载的填写文件用。
import { spawnSync } from "node:child_process";
import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const ALLOWED_EXTENSIONS = [".md", ".txt", ".html"];
// win32 上经 cmd 解释的特殊字符：含它们的路径一律拒绝，不去想怎么转义。
const CMD_UNSAFE = /[&|<>^%!"\r\n]/;

// Git Bash 里的 /e/Projects/x 在 Windows 的 Node 里要写成 E:\Projects\x。
export function msysToWindows(path, platform = process.platform) {
  if (platform !== "win32") return path;
  const m = /^\/([a-zA-Z])(\/.*)?$/.exec(path);
  return m ? m[1].toUpperCase() + ":" + (m[2] ?? "\\").replaceAll("/", "\\") : path;
}

function inside(parent, child) {
  const rel = relative(parent, child);
  return rel !== "" && rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel);
}

// Windows 的"下载"文件夹可以被挪到别的盘，真实位置记在注册表 User Shell Folders 的 {374DE290-…} 一项里。
// 只读这一项（reg query），读不到返回 ""。输出可能是 UTF-8，也可能是中文系统的 GBK：UTF-8 解出乱码就改用 GBK。
export const DOWNLOADS_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\User Shell Folders";
export const DOWNLOADS_GUID = "{374DE290-123F-4565-9164-39C4925E467B}";
export function windowsDownloadsDir({ env = process.env, spawn = spawnSync } = {}) {
  try {
    const r = spawn("reg", ["query", DOWNLOADS_KEY, "/v", DOWNLOADS_GUID], { windowsHide: true, timeout: 5000 });
    if (!r || r.status !== 0 || !r.stdout) return "";
    const buf = Buffer.isBuffer(r.stdout) ? r.stdout : Buffer.from(String(r.stdout));
    let out = buf.toString("utf8");
    if (out.includes("\ufffd")) {
      try {
        out = new TextDecoder("gbk").decode(buf);
      } catch {
        // 没有 GBK 解码器就用原样
      }
    }
    const m = /REG_(?:EXPAND_)?SZ[ \t]+(.+?)[ \t]*\r?$/m.exec(out);
    if (!m) return "";
    return m[1].replace(/%([^%]+)%/g, (all, k) => {
      const key = Object.keys(env).find((x) => x.toLowerCase() === k.toLowerCase());
      return key ? env[key] : all;
    });
  } catch {
    return "";
  }
}

// 核对路径；通过返回 { ok: true, file }（file 是真实绝对路径），不通过返回 { ok: false, reason }。
export function checkTarget(input, { root, cwd = process.cwd(), platform = process.platform } = {}) {
  if (typeof input !== "string" || input.trim() === "") return { ok: false, reason: "没有给路径" };
  let file;
  let base;
  try {
    base = realpathSync(root);
    file = resolve(cwd, msysToWindows(input, platform));
  } catch (error) {
    return { ok: false, reason: "项目目录读不到：" + error.message };
  }
  const ext = file.slice(file.lastIndexOf(".")).toLowerCase();
  if (!ALLOWED_EXTENSIONS.includes(ext) || basename(file) === ext) {
    return { ok: false, reason: "只允许打开 " + ALLOWED_EXTENSIONS.join("、") + " 文件" };
  }
  let stat;
  try {
    stat = lstatSync(file);
  } catch {
    return { ok: false, reason: "文件不存在" };
  }
  if (!stat.isFile()) return { ok: false, reason: "不是普通文件（符号链接和目录都不打开）" };
  let real;
  try {
    real = realpathSync(file);
  } catch (error) {
    return { ok: false, reason: "文件读不到：" + error.message };
  }
  if (!inside(base, real)) return { ok: false, reason: "文件不在项目目录内" };
  if (platform === "win32" && CMD_UNSAFE.test(real)) return { ok: false, reason: "路径里有 & ^ % ! 等特殊字符，换个文件名" };
  return { ok: true, file: real };
}

// 按平台给出命令和参数。linux 没有图形界面（没有 DISPLAY 也没有 WAYLAND_DISPLAY）时返回 null。
export function openCommand(file, { platform = process.platform, env = process.env } = {}) {
  if (platform === "win32") return { command: "cmd", args: ["/c", "start", "", file] };
  if (platform === "darwin") return { command: "open", args: [file] };
  if (!env.DISPLAY && !env.WAYLAND_DISPLAY) return null;
  return { command: "xdg-open", args: [file] };
}

// 返回 { code, file?, message }；不打印、不退出，调用方决定。
export function openFile(input, { root, cwd = process.cwd(), platform = process.platform, env = process.env, spawn = spawnSync } = {}) {
  const target = checkTarget(input, { root, cwd, platform });
  if (!target.ok) return { code: 1, message: "不打开：" + target.reason };
  const cmd = openCommand(target.file, { platform, env });
  if (cmd === null) return { code: 3, file: target.file, message: "没有图形界面，打不开" };
  let result;
  try {
    result = spawn(cmd.command, cmd.args, { stdio: "ignore", timeout: 15000, windowsHide: true });
  } catch (error) {
    return { code: 3, file: target.file, message: "打不开：" + error.message };
  }
  if (result?.error) return { code: 3, file: target.file, message: "打不开：" + result.error.message };
  if (result?.status !== 0) return { code: 3, file: target.file, message: "打不开：系统返回 " + String(result?.status) };
  return { code: 0, file: target.file, message: "已打开：" + basename(target.file) };
}

function main() {
  const args = process.argv.slice(2);
  if (args.length !== 1 || args[0].startsWith("-")) {
    console.error("用法：node .ai/bin/open-file.mjs <路径>");
    process.exit(2);
  }
  const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
  const result = openFile(args[0], { root });
  if (result.code === 0) {
    console.log(result.message);
  } else {
    console.error(result.message);
    if (result.file) console.log("请自己打开，完整路径：" + result.file);
  }
  process.exit(result.code);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
