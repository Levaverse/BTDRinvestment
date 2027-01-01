// 子任务图（foundation-revision.yaml）推送前的核对：node .ai/bin/child-scope.mjs
// 这个分支（fix/foundation-<n>）相对交付分支的改动，要恰好是提交服务派发时定的那一种（说明卡 <公共 git 目录>/cezar-child/fix-foundation-<n>.json），
// 改动的形状由 park-policy.mjs 的 changeShape 判定（地基修订只许 main 上 docs/modules.json 里 foundation 的可写路径和 docs/decisions/foundation.md，
// 类型同步只许类型文件，勘误只许改 1～3 个已有的锁定用例）。策略表只在派发时看：已开的子任务，表里的格子后来改成"关"也照常做完。
// 退出码：0 合规；1 不合规或读不到（原因打印在标准错误）。导入本文件没有副作用，外部调用经可注入的 io。
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { matchesPathPattern } from "../../.github/scripts/path-pattern.mjs";
import { changeShape, foundationPathsOf } from "./park-policy.mjs";
import { pinOriginMain } from "./delivery-base.mjs";

const BRANCH = /^fix\/foundation-[1-9][0-9]*$/;
const NAMES = { repair: "地基修订", erratum: "锁定用例勘误", "type-sync": "类型同步" };

// → { ok: true, kind } 或 { ok: false, reason }
export function checkChildScope(io) {
  const branch = io.git("branch", "--show-current").trim();
  if (!BRANCH.test(branch) || (io.env.CEZ_BRANCH && io.env.CEZ_BRANCH !== branch)) return { ok: false, reason: "这不是子任务的分支（fix/foundation-<n>）：" + branch };
  const base = String(io.env.CEZ_BASE ?? "").replace(/^origin\//, "");
  if (base !== "integration" && base !== "main") return { ok: false, reason: "不知道交付分支（CEZ_BASE）" };
  let card;
  try {
    card = JSON.parse(io.readFile(join(resolve(io.root, io.git("rev-parse", "--git-common-dir").trim()), "cezar-child", branch.replace("/", "-") + ".json")));
  } catch {
    return { ok: false, reason: "没有提交服务写的子任务说明卡：子任务只由提交服务派发" };
  }
  let main;
  try {
    main = pinOriginMain(io);
    io.git("fetch", "-q", "--no-tags", "origin", "+refs/heads/" + base + ":refs/remotes/origin/" + base);
  } catch {
    return { ok: false, reason: "取不到最新的 main 或交付分支" };
  }
  const show = (path) => {
    try {
      return io.git("show", main + ":" + path);
    } catch {
      return null;
    }
  };
  const changes = io.git("diff", "--name-status", "--no-renames", "refs/remotes/origin/" + base + "...HEAD").split(/\r?\n/).filter(Boolean)
    .map((line) => {
      const [status, ...rest] = line.split("\t");
      return { status: status.charAt(0), path: rest.join("\t") };
    });
  const shape = changeShape(changes, foundationPathsOf(show("docs/modules.json")), matchesPathPattern);
  if (shape.kind !== card.kind) {
    return { ok: false, reason: "改动不是" + (NAMES[card.kind] ?? card.kind) + "这一种" + (shape.path ? "（" + shape.path + " 不在允许的范围里）" : shape.kind ? "（看起来是" + NAMES[shape.kind] + "）" : "（没有改动）") + "：撤回多出来的改动，要做别的就停下说明" };
  }
  return { ok: true, kind: card.kind };
}

function defaultIo() {
  return {
    root: process.cwd(),
    env: process.env,
    git: (...args) => execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 60000, maxBuffer: 16 * 1024 * 1024 }),
    readFile: (path) => readFileSync(path, "utf8"),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const result = checkChildScope(defaultIo());
  if (result.ok) {
    console.log("child scope ok: " + result.kind);
  } else {
    console.error(result.reason);
    process.exitCode = 1;
  }
}
