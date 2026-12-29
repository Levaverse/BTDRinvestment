import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ENV_VARS } from "@/lib/env/spec";

// scripts/runner 的行为测试（审查返修）。只跑 lib.sh 里的纯函数，不碰 systemd、数据库和 root 权限。
const DIR = join(process.cwd(), "scripts/runner");
const LIB = join(DIR, "lib.sh");
const read = (f: string) => readFileSync(join(DIR, f), "utf8");
const libCall = (script: string, ...args: string[]) => spawnSync("bash", ["-c", `. "${LIB}"; ${script}`, "_", ...args], { encoding: "utf8" });
const mode = (p: string) => (statSync(p).mode & 0o777).toString(8);

describe("deploy.sh 的发布目录权限（R1-F12/R2-F4）", () => {
  it("mktemp -d 建出的 700 目录经 release_perms 后 runner 能进入和读，谁都不能写", () => {
    const root = mkdtempSync(join(tmpdir(), "release-"));
    try {
      const tmp = join(root, ".tmp.x");
      mkdirSync(tmp, { mode: 0o700 });
      mkdirSync(join(tmp, "src"), { mode: 0o700 });
      writeFileSync(join(tmp, "src/a.ts"), "x", { mode: 0o600 });
      writeFileSync(join(tmp, "run"), "#!/bin/sh\n", { mode: 0o700 });
      chmodSync(tmp, 0o700);
      expect(libCall('release_perms "$1"', tmp).status).toBe(0);
      expect([mode(tmp), mode(join(tmp, "src")), mode(join(tmp, "src/a.ts")), mode(join(tmp, "run"))]).toEqual(["755", "755", "644", "755"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it("deploy.sh 在 chown 之后、移进 releases 之前调用 release_perms", () => {
    const text = read("deploy.sh");
    const chown = text.indexOf('chown -R root:root "$tmp"');
    const perms = text.indexOf('release_perms "$tmp"');
    const mv = text.indexOf('mv "$tmp" "$release"');
    expect(chown).toBeGreaterThan(0);
    expect(perms).toBeGreaterThan(chown);
    expect(mv).toBeGreaterThan(perms);
  });
});

describe("restore.sh 的隔离库判断（R1-F14/R2-F5）", () => {
  it("只有目标带 isolated 标记、正式库读得到且不带标记才放行", () => {
    const ok = (t: string, p: string) => libCall('isolation_markers_ok "$1" "$2"', t, p).status === 0;
    expect(ok("isolated", "")).toBe(true);
    // 同一个库的直连与池化地址：两边读到的标记相同，一律拒绝。
    expect(ok("", "")).toBe(false);
    expect(ok("isolated", "isolated")).toBe(false);
    expect(ok("Isolated", "")).toBe(false);
  });
  it("不再按主机名判断；恢复前先读两边的标记", () => {
    const text = read("restore.sh");
    expect(text).not.toMatch(/host_of/);
    const check = text.indexOf("isolation_markers_ok");
    expect(check).toBeGreaterThan(0);
    expect(text.indexOf("age -d")).toBeGreaterThan(check);
    expect(text).toMatch(/WORKER_LOCK_DATABASE_URL/);
  });
});

describe("systemd 单元（R1-F13）", () => {
  it("runner 单元放行 runner 与 Codex 用户的数据目录（Codex 子进程继承只读挂载）", () => {
    const lib = readFileSync(LIB, "utf8");
    const def = (name: string) => new RegExp(`${name}="\\$\\{${name}:-([^}]+)\\}"`).exec(lib)?.[1];
    const unit = read("systemd/btdr-runner.service");
    const paths = (/^ReadWritePaths=(.*)$/m.exec(unit)?.[1] ?? "").split(/\s+/);
    expect(paths).toEqual(expect.arrayContaining([def("STATE_DIR"), def("CODEX_HOME_DIR")]));
    expect(unit).toMatch(/^ProtectSystem=strict$/m);
  });
});

describe("runner.env 的变量清单（R1-F15）", () => {
  it("spec.ts 里给 runner 的变量，运行手册第 6 节都列出了；Privy 应用编号也给 runner", () => {
    expect(ENV_VARS.find((v) => v.name === "NEXT_PUBLIC_PRIVY_APP_ID")?.where).toContain("runner");
    const runbook = readFileSync(join(process.cwd(), "docs/ops/runner-runbook.md"), "utf8");
    const section = runbook.slice(runbook.indexOf("## 6."), runbook.indexOf("换一个密钥"));
    const maintained = new Set(["RUNNER_ENV", "RUNNER_REVISION", "CODEX_LAUNCHER"]);
    const missing = ENV_VARS.filter((v) => v.where.includes("runner") && !maintained.has(v.name) && !section.includes(`\`${v.name}`)).map((v) => v.name);
    expect(missing).toEqual([]);
  });
});
