// 豁免检查的夹具（M6A 2.33b）：在 <dir> 下建一个裸仓库 origin.git 和它的克隆 repo。
//   node helpers/m6a-waivers-fixture.mjs <dir> [open|closed|pending|no-file|no-main]
//     open     origin/main 上 docs/waivers.md 有一条 W-001，到期条件 F1 开跑前，状态 生效（默认；与 WV-6 同一份数据）
//     closed   同一条，状态 已关闭
//     pending  同一条，状态 待批准
//     no-file  origin/main 上没有 docs/waivers.md
//     no-main  远端还没有 main 分支
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export const HEADER = "| 编号 | 被豁免的门项 | 影响范围 | 理由 | 补偿措施 | 风险 | 到期条件 | 批准人与日期 | 状态 |";

export function waiverRow(id, expiry, status) {
  return "| " + [id, "E3：真实大小素材上传", "首批避开 gallery 板块", "存储服务还没开通", "首批结束前用真实素材补验", "大文件问题晚发现", expiry, "你，2027-01-05", status].join(" | ") + " |";
}

export function waiverText(rows = []) {
  return [
    "# waivers.md：豁免登记", "", "## 豁免表", "", HEADER, "|---|---|---|---|---|---|---|---|---|", ...rows, "",
    "## 关闭记录", "", "| 编号 | 关闭日期 | 原因与证据 |", "|---|---|---|", "",
  ].join("\n");
}

const VARIANTS = {
  open: () => waiverText([waiverRow("W-001", "F1 开跑前", "生效")]),
  closed: () => waiverText([waiverRow("W-001", "F1 开跑前", "已关闭")]),
  pending: () => waiverText([waiverRow("W-001", "F1 开跑前", "待批准")]),
  "no-file": () => null,
  "no-main": () => null,
};

// docs/modules.json of the fixture: foundation plus three modules (the E3 exception compares --only with this plan).
export const FIXTURE_MODULES = ["foundation", "shop", "cart", "admin"];
const PLAN = JSON.stringify({ modules: FIXTURE_MODULES.map((id) => ({ id, dependsOn: id === "foundation" ? [] : ["foundation"], writablePaths: ["src/" + id] })) }, null, 2) + "\n";

const GIT = ["-c", "user.name=test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false"];

function git(cwd, ...args) {
  return execFileSync("git", [...GIT, ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

// → { dir, repo, origin }; `waivers` overrides the file text of the "open" variant (string), null means no file.
export function makeWaiversWorld(dir, variant = "open", waivers) {
  if (!(variant in VARIANTS)) throw new Error("Unknown variant: " + variant);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const origin = join(dir, "origin.git");
  const repo = join(dir, "repo");
  const seed = join(dir, "seed");
  git(dir, "init", "--bare", "-b", "main", origin);
  mkdirSync(repo, { recursive: true });
  git(repo, "init", "-b", "work");
  git(repo, "remote", "add", "origin", origin);
  if (variant !== "no-main") {
    mkdirSync(join(seed, "docs"), { recursive: true });
    git(seed, "init", "-b", "main");
    writeFileSync(join(seed, "README.md"), "fixture\n");
    writeFileSync(join(seed, "docs", "modules.json"), PLAN);
    const text = waivers === undefined ? VARIANTS[variant]() : waivers;
    if (text !== null) writeFileSync(join(seed, "docs", "waivers.md"), text);
    else writeFileSync(join(seed, "docs", "other.md"), "other\n");
    git(seed, "add", "-A");
    git(seed, "commit", "-m", "seed");
    git(seed, "remote", "add", "origin", origin);
    git(seed, "push", "origin", "main");
    rmSync(seed, { recursive: true, force: true });
  }
  return { dir, repo, origin };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dir = process.argv[2];
  if (!dir) throw new Error("Usage: m6a-waivers-fixture.mjs <dir> [variant]");
  makeWaiversWorld(dir, process.argv[3] ?? "open");
}
