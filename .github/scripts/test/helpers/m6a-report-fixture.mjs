// 总报告事实表（2.18）的夹具：两份云端台账 a.json、b.json 与 R-1 共用同一份数据。
//   node helpers/m6a-report-fixture.mjs <目录>   在 <目录>/repo 建夹具仓库（含 origin）、写 a.json、b.json，在 <目录>/bin 写假 gh，
//                                                打印要放进 PATH 的目录。命令在夹具里运行，不碰开发仓库。
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { makeLedger, sha } from "./m6a-ledger.mjs";

export const MERGE = sha("a");
export const EARLY = "2026-12-01T00:00:00.000Z";
export const LATE = "2026-12-02T00:00:00.000Z";

// A：较早的批次，shop 第 1 次尝试熔断；B：较晚，shop 第 2 次尝试已合并（PR #12，合并提交 MERGE）。
export function reportLedgers() {
  const a = makeLedger({ deps: { shop: [] }, batch: "a", now: EARLY });
  Object.assign(a.modules[0], { status: "blocked", prNumber: 5, reason: "Verify failed three times" });
  a.updatedAt = EARLY;
  const b = makeLedger({ deps: { shop: [], blog: [] }, batch: "b", now: LATE });
  Object.assign(b.modules[0], { status: "merged", attempt: 2, key: "Cezar batch p/b module shop attempt 2", prNumber: 12, mergeSha: MERGE });
  b.updatedAt = LATE;
  return { a, b };
}

export const REPORT_PRS = { 12: { state: "MERGED", mergeSha: MERGE }, 5: { state: "CLOSED", mergeSha: null } };

const FAKE_GH = `#!/usr/bin/env bash
case "$1 $2 $3" in
  "pr view 12") printf '%s\\n' '{"state":"MERGED","mergeCommit":{"oid":"${MERGE}"}}' ;;
  "pr view 5") printf '%s\\n' '{"state":"CLOSED","mergeCommit":null}' ;;
  *) exit 1 ;;
esac
`;

export function buildFixture(dir) {
  const root = resolve(dir);
  const flags = ["-c", "user.name=test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false"];
  const git = (cwd, ...args) => execFileSync("git", [...flags, ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const origin = join(root, "origin.git");
  const repo = join(root, "repo");
  const bin = join(root, "bin");
  mkdirSync(root, { recursive: true });
  git(root, "init", "-q", "--bare", "-b", "main", origin);
  git(root, "clone", "-q", origin, repo);
  mkdirSync(join(repo, "docs"), { recursive: true });
  writeFileSync(join(repo, "docs", "modules.json"), JSON.stringify({ modules: [{ id: "foundation" }, { id: "shop" }, { id: "blog" }] }));
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "plan");
  git(repo, "push", "-q", "origin", "HEAD:main");
  const { a, b } = reportLedgers();
  a.planSha = b.planSha = git(repo, "rev-parse", "HEAD").trim();
  writeFileSync(join(repo, "a.json"), JSON.stringify(a, null, 2));
  writeFileSync(join(repo, "b.json"), JSON.stringify(b, null, 2));
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "gh"), FAKE_GH);
  chmodSync(join(bin, "gh"), 0o755);
  return { repo, bin, origin };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.stdout.write(buildFixture(process.argv[2]).bin + "\n");
}
