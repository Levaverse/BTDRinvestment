import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { toSystemState } from "@/lib/contracts/system-state";
import { ENV_VARS } from "@/lib/env/spec";
import { createTestDb, type TestDb } from "@/lib/testing/pglite";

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
  it("限速冷却的状态文件写明在单元里，并且落在 runner 可写的状态目录下（a2 F8、a1 F25）", () => {
    const lib = readFileSync(LIB, "utf8");
    const stateDir = new RegExp(`STATE_DIR="\\$\\{STATE_DIR:-([^}]+)\\}"`).exec(lib)?.[1];
    const unit = read("systemd/btdr-runner.service");
    const file = /^Environment=RATE_LIMIT_STATE_FILE=(.+)$/m.exec(unit)?.[1];
    expect(file).toBe("/var/lib/btdr-runner/rate-limits.json");
    expect(stateDir).toBeTruthy();
    expect(file?.startsWith(`${stateDir}/`)).toBe(true);
    const paths = (/^ReadWritePaths=(.*)$/m.exec(unit)?.[1] ?? "").split(/\s+/);
    expect(paths).toContain(stateDir);
    // 和 http.ts 里生产 runner 的默认路径一致：单元没设时行为也一样。
    expect(readFileSync(join(process.cwd(), "src/lib/adapters/http.ts"), "utf8")).toContain(`"${file}"`);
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

// ---- 第四次审查（a1-result.md）返修 ----

/** 一个假的 systemctl：stop 的退出码、两个单元的 is-active 输出由环境变量给。 */
function fakeSystemctl(): string {
  const bin = mkdtempSync(join(tmpdir(), "fake-systemctl-"));
  writeFileSync(
    join(bin, "systemctl"),
    `#!/bin/sh
case "$1" in
  stop) echo "stop $*" >> "$FAKE_LOG"; exit "\${FAKE_STOP_EXIT:-0}" ;;
  is-active) case "$2" in *.timer) s="\${FAKE_TIMER:-inactive}" ;; *) s="\${FAKE_SERVICE:-inactive}" ;; esac
    [ "$s" = "error" ] && exit 1
    echo "$s"; [ "$s" = active ] && exit 0; exit 3 ;;
esac
exit 0
`,
    { mode: 0o755 },
  );
  return bin;
}
const withEnv = (script: string, env: Record<string, string>, ...args: string[]) =>
  spawnSync("bash", ["-c", `. "${LIB}"; ${script}`, "_", ...args], { encoding: "utf8", env: { ...process.env, ...env } });

describe("停 runner：停不下来或没确认停下就拒绝（第四次审查 F8、F11）", () => {
  const bin = fakeSystemctl();
  const log = join(bin, "log");
  const env = (over: Record<string, string> = {}) => ({ PATH: `${bin}:${process.env.PATH}`, FAKE_LOG: log, ...over });
  it("两个单元都是 inactive 或 failed 才算已停；deactivating、activating、查询出错都不算", () => {
    expect(withEnv("runner_stopped", env()).status).toBe(0);
    expect(withEnv("runner_stopped", env({ FAKE_SERVICE: "failed" })).status).toBe(0);
    const bads: Array<Record<string, string>> = [{ FAKE_SERVICE: "deactivating" }, { FAKE_TIMER: "active" }, { FAKE_SERVICE: "activating" }, { FAKE_SERVICE: "error" }];
    for (const bad of bads) {
      expect(withEnv("runner_stopped", env(bad)).status, JSON.stringify(bad)).not.toBe(0);
    }
  });
  it("stop_runner：systemctl stop 失败、或停完还在 deactivating，都以拒绝退出，不往下执行", () => {
    expect(withEnv("stop_runner; echo after", env()).stdout).toContain("after");
    const failed = withEnv("stop_runner; echo after", env({ FAKE_STOP_EXIT: "1" }));
    expect(failed.status).toBe(3);
    expect(failed.stdout).not.toContain("after");
    const lingering = withEnv("stop_runner; echo after", env({ FAKE_SERVICE: "deactivating" }));
    expect(lingering.status).toBe(3);
    expect(lingering.stdout).not.toContain("after");
  });
  it("deploy.sh、rollback.sh 不再吞掉停机失败，停 runner 在切发布链接之前；restore.sh 覆盖正式库前要已停的正面证据", () => {
    for (const f of ["deploy.sh", "rollback.sh"]) {
      const text = read(f);
      expect(text, f).not.toMatch(/systemctl stop .*\|\| true/);
      expect(text.indexOf("stop_runner"), f).toBeGreaterThan(0);
      expect(text.indexOf("stop_runner"), f).toBeLessThan(text.indexOf('ln -sfn'));
    }
    const restore = read("restore.sh");
    expect(restore).not.toMatch(/systemctl is-active --quiet .* && die/);
    expect(restore.indexOf("runner_stopped")).toBeGreaterThan(0);
    expect(restore.indexOf("runner_stopped")).toBeLessThan(restore.indexOf("age -d"));
  });
});

describe("跟投回退下限：部署和回退同一个检查（第四次审查 F9）", () => {
  const repo = () => {
    const base = mkdtempSync(join(tmpdir(), "floor-"));
    const r = join(base, "repo");
    const git = (...a: string[]) => spawnSync("git", ["-C", r, ...a], { encoding: "utf8" });
    mkdirSync(r);
    git("init", "-q");
    const commit = (msg: string) => {
      git("-c", "user.email=t@example.invalid", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", msg);
      return git("rev-parse", "HEAD").stdout.trim();
    };
    const etc = join(base, "etc");
    mkdirSync(etc);
    return { base, etc, commit, env: { BASE_DIR: base, ETC_DIR: etc } };
  };
  it("配了下限：早于下限的提交被拒，包含下限的放行；下限写错也拒绝；没配不检查", () => {
    const r = repo();
    try {
      const old = r.commit("old");
      const floor = r.commit("floor");
      const next = r.commit("next");
      const check = (sha: string) => withEnv('check_rollback_floor "$1"', r.env, sha);
      writeFileSync(join(r.etc, "runner.env"), "");
      expect(check(old).status).toBe(0);
      writeFileSync(join(r.etc, "runner.env"), `FOLLOW_ROLLBACK_FLOOR=${floor}\n`);
      expect(check(old).status).toBe(3);
      expect(check(floor).status).toBe(0);
      expect(check(next).status).toBe(0);
      writeFileSync(join(r.etc, "runner.env"), "FOLLOW_ROLLBACK_FLOOR=main\n");
      expect(check(next).status).toBe(3);
      writeFileSync(join(r.etc, "runner.env"), `FOLLOW_ROLLBACK_FLOOR=${"f".repeat(40)}\n`);
      expect(check(next).status).toBe(3);
    } finally {
      rmSync(r.base, { recursive: true, force: true });
    }
  });
  it("deploy.sh 在停 runner、切链接之前检查下限；rollback.sh 用同一个函数", () => {
    const deploy = read("deploy.sh");
    expect(deploy.indexOf("check_rollback_floor")).toBeGreaterThan(0);
    expect(deploy.indexOf("check_rollback_floor")).toBeLessThan(deploy.indexOf("stop_runner"));
    expect(read("rollback.sh")).toMatch(/check_rollback_floor "\$sha"/);
  });
});

describe("deploy.sh：每次部署都核对、启动后等真正的心跳（第四次审查 F7、F10）", () => {
  it("不按 --first-start 分支；先 deploy-check（交付与这个提交的迁移收据），再启动，再等 heartbeat-since", () => {
    const text = read("deploy.sh");
    expect(text).not.toMatch(/if \[ "\$first" = "--first-start" \]/);
    expect(text).not.toMatch(/first-start-check/);
    const check = text.indexOf('admin deploy-check "$sha"');
    const start = text.indexOf("systemctl enable --now");
    const wait = text.indexOf('admin heartbeat-since "$started"');
    expect(check).toBeGreaterThan(0);
    expect(start).toBeGreaterThan(check);
    expect(wait).toBeGreaterThan(start);
    // 超时就停 runner 并拒绝。
    expect(text.slice(wait)).toMatch(/stop_runner\n\s+die/);
  });
});

describe("授权清单只认 origin/main（第四次审查 F2）", () => {
  it("fetch 成功读 main 上的最新一份（含撤销）；fetch 失败什么都不输出、返回非 0，不退回旧的 origin/main", () => {
    const base = mkdtempSync(join(tmpdir(), "auth-"));
    try {
      const upstream = join(base, "upstream");
      const git = (dir: string, ...a: string[]) => spawnSync("git", ["-C", dir, "-c", "user.email=t@example.invalid", "-c", "user.name=t", ...a], { encoding: "utf8" });
      mkdirSync(join(upstream, "docs/ops"), { recursive: true });
      git(upstream, "init", "-q", "-b", "main");
      writeFileSync(join(upstream, "docs/ops/authorizations.md"), "| P16-1 | v1 |\n");
      git(upstream, "add", ".");
      git(upstream, "commit", "-q", "-m", "v1");
      spawnSync("git", ["clone", "-q", upstream, join(base, "repo")]);
      writeFileSync(join(upstream, "docs/ops/authorizations.md"), "| P16-1 | revoked |\n");
      git(upstream, "commit", "-q", "-am", "revoke");
      const r = withEnv("main_authorizations", { BASE_DIR: base });
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("revoked");
      rmSync(upstream, { recursive: true, force: true });
      const offline = withEnv("main_authorizations", { BASE_DIR: base });
      expect(offline.status).not.toBe(0);
      expect(offline.stdout).toBe("");
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
  it("admin() 只给 set-mode、set-follow 接上标记行和授权清单；标记与 admin.ts 读的是同一个", async () => {
    const lib = readFileSync(LIB, "utf8");
    const { AUTH_MARKER } = await import("@/runner/evidence");
    expect(lib).toContain(`AUTH_MARKER="${AUTH_MARKER}"`);
    expect(lib).toMatch(/set-mode\|set-follow\) auth="\$\(main_authorizations\)" \|\| auth=""/);
  });
});

describe("sudo 规则按完整输出判断（第四次审查 F17）", () => {
  const head = "Matching Defaults entries for u on host:\n    env_reset, !setenv\n\n";
  const may = (u: string, ...rules: string[]) => `${head}User ${u} may run the following commands on host:\n${rules.map((r) => `    ${r}`).join("\n")}\n`;
  const none = (out: string) => withEnv('sudo_none "$1"', {}, out).status === 0;
  const only = (out: string) => withEnv('sudo_only_codex "$1"', {}, out).status === 0;
  it("agent：只有\"不允许\"或一条规则都没有才过；非 root 的规则也不过", () => {
    expect(none("User agent is not allowed to run sudo on host.\n")).toBe(true);
    expect(none(may("agent"))).toBe(true);
    expect(none(may("agent", "(btdr-runner) NOPASSWD: /usr/bin/env"))).toBe(false);
    expect(none(may("agent", "(ALL : ALL) ALL"))).toBe(false);
    expect(none("sudo: unable to resolve host\n")).toBe(false);
    expect(none("")).toBe(false);
  });
  it("runner：正好只有以 Codex 用户免密码运行内层脚本那一条；多一条要密码的、同一行带出别的命令都不过", () => {
    expect(only(may("btdr-runner", "(btdr-codex) NOPASSWD: /usr/local/libexec/btdr-codex-inner"))).toBe(true);
    expect(only(may("btdr-runner", "(btdr-codex) NOPASSWD: /usr/local/libexec/btdr-codex-inner", "(root) /usr/bin/systemctl"))).toBe(false);
    expect(only(may("btdr-runner", "(btdr-codex) NOPASSWD: /usr/local/libexec/btdr-codex-inner, /bin/sh"))).toBe(false);
    expect(only(may("btdr-runner", "(root) NOPASSWD: /usr/local/libexec/btdr-codex-inner"))).toBe(false);
    expect(only("User btdr-runner is not allowed to run sudo on host.\n")).toBe(false);
  });
  it("check-isolation.sh 用这两个函数，不再只搜 ALL/root、只数 NOPASSWD", () => {
    const text = read("check-isolation.sh");
    expect(text).toMatch(/sudo_none "\$agent_sudo"/);
    expect(text).toMatch(/sudo_only_codex "\$runner_sudo"/);
    expect(text).not.toMatch(/grep -c NOPASSWD/);
  });
});

describe("连接串不上命令行（第四次审查 F16）", () => {
  type PgEnv = { pgEnv: (url: string) => Record<string, string>; childEnv: (parent: Record<string, string | undefined>, name: string) => Record<string, string> };
  const load = async () => (await import(/* @vite-ignore */ join(DIR, "pg-env.mjs"))) as PgEnv;
  it("连接串拆成 PG* 变量；不认识的参数、不是 postgres 的地址都拒绝", async () => {
    const { pgEnv, childEnv } = await load();
    expect(pgEnv("postgresql://prod_worker:pw%40fixture@ep-fixture.invalid:5433/neondb?sslmode=require&channel_binding=require")).toEqual({
      PGHOST: "ep-fixture.invalid", PGPORT: "5433", PGUSER: "prod_worker", PGPASSWORD: "pw@fixture", PGDATABASE: "neondb", PGSSLMODE: "require", PGCHANNELBINDING: "require",
    });
    expect(() => pgEnv("postgresql://u@h/db?host=/tmp")).toThrow(/不认识的参数 host/);
    expect(() => pgEnv("mysql://u@h/db")).toThrow();
    expect(() => pgEnv("postgresql://u@h/")).toThrow();
    const env = childEnv({ X_URL: "postgres://u:pw@h/db", PGPASSWORD: "stale", HOME: "/h" }, "X_URL");
    expect(env).toEqual({ HOME: "/h", PGHOST: "h", PGDATABASE: "db", PGUSER: "u", PGPASSWORD: "pw" });
  });
  it("子进程的命令行里没有连接串，连接信息只在环境变量里", () => {
    const probe = "console.log(JSON.stringify({argv: process.argv.slice(1), host: process.env.PGHOST, url: process.env.X_URL ?? null}))";
    const r = spawnSync(process.execPath, [join(DIR, "pg-env.mjs"), "X_URL", "--", process.execPath, "-e", probe], { encoding: "utf8", env: { ...process.env, X_URL: "postgres://u:pw-fixture@ep-probe.invalid/db" } });
    expect(r.status, r.stderr).toBe(0);
    const out = JSON.parse(r.stdout) as { argv: string[]; host: string; url: string | null };
    expect(out).toEqual({ argv: [], host: "ep-probe.invalid", url: null });
    expect(r.stdout + r.stderr).not.toContain("pw-fixture");
  });
  it("脚本里不再把连接串变量展开成 pg_dump、psql 的参数", () => {
    for (const f of readdirSync(DIR).filter((x) => x.endsWith(".sh"))) {
      const text = read(f);
      expect(text, f).not.toMatch(/--dbname=/);
      expect(text, f).not.toMatch(/psql "\$/);
      expect(text, f).not.toMatch(/pg_dump [^\n]*\$[A-Z_]*URL/);
    }
    expect(read("backup.sh")).toMatch(/pg-env\.mjs" WORKER_LOCK_DATABASE_URL -- \\\n\s+pg_dump/);
  });
});

describe("备份范围与目录（第四次审查 F14、F15）", () => {
  it("只导出业务 schema，排除迁移工具的两张账本", () => {
    const text = read("backup.sh");
    expect(text).toMatch(/--schema="\$PROD_SCHEMA"/);
    expect(text).toMatch(/--exclude-table="\$PROD_SCHEMA\._business_migrations"/);
    expect(text).toMatch(/--exclude-table="\$PROD_SCHEMA\._business_releases"/);
    expect(libCall('printf %s "$PROD_SCHEMA"').stdout).toBe("business_prod");
  });
  it("备份目录不在 runner 可写的状态目录下；隔离检查核对它和每一级上级都归 root", () => {
    const dirs = libCall('printf "%s\\n%s" "$BACKUP_DIR" "$STATE_DIR"').stdout.split("\n");
    expect(dirs[0]?.startsWith(`${dirs[1]}/`)).toBe(false);
    expect(read("install.sh")).toMatch(/"\$STATE_DIR"\/\*\) die "BACKUP_DIR 不能放在/);
    expect(read("check-isolation.sh")).toMatch(/check "备份目录及其上级归 root、\$RUNNER_USER 写不了" backup_chain_root_only/);
  });
});

describe("覆盖正式库（第四次审查 F12、F13）", () => {
  it("目标库要和 runner 配置的正式库身份相同（库名、oid、实例启动时间），不只比库名", () => {
    const text = read("restore.sh");
    const overwrite = text.slice(text.indexOf('if [ "$mode" = "--overwrite-production" ]'), text.indexOf("else"));
    expect(overwrite).toMatch(/target_id="\$\(target_sql "\$IDENTITY_SQL"\)"/);
    expect(overwrite).toMatch(/prod_id="\$\(production_sql "\$IDENTITY_SQL"\)"/);
    expect(overwrite).toMatch(/\[ "\$target_id" = "\$prod_id" \]/);
    expect(text).toMatch(/production_sql\(\) \{ as_runner node "\$CURRENT_LINK\/scripts\/runner\/pg-env\.mjs" WORKER_LOCK_DATABASE_URL/);
    expect(libCall('printf %s "$IDENTITY_SQL"').stdout).toMatch(/current_database\(\).*pg_database.*pg_postmaster_start_time/);
  });
  it("锁定语句在灌回数据之后、提交之前，同一个事务", () => {
    const text = read("restore.sh");
    const restore = text.indexOf("pg_restore --data-only");
    const lockdown = text.indexOf('cat "$lockdown"');
    const commit = text.indexOf("printf 'commit;");
    expect(restore).toBeGreaterThan(0);
    expect(lockdown).toBeGreaterThan(restore);
    expect(commit).toBeGreaterThan(lockdown);
  });
});

describe("restore-lockdown.sql（第四次审查 F13）", () => {
  let db: TestDb;
  beforeAll(async () => {
    db = await createTestDb("test");
  }, 120_000);
  afterAll(() => db.close());
  const lockdown = () => readFileSync(join(DIR, "restore-lockdown.sql"), "utf8").split(/;\s*\n/).map((x) => x.trim()).filter((x) => x && !/^(--[^\n]*\n?)*$/.test(x));
  const apply = () => db.as("test_migrator", async (q) => {
    await q.query("select set_config('search_path', '', true)");
    await q.query(`select set_config('search_path', '${db.schema}, pg_catalog', true)`);
    for (const stmt of lockdown()) await q.query(stmt);
  });
  it("备份里是 live、未暂停、跟投 on：恢复后同一个事务里变成全停、跟投关闭，记下原因和事件", async () => {
    await db.as("test_migrator", (q) => q.query("delete from system_state where scope = 'live'"));
    await db.as("test_migrator", (q) =>
      q.query("insert into system_state (scope, produced_by, updated_by, mode, pause_level, follow_switch, follow_ever_on) values ('live', 'fixture', 'fixture', 'live', 'none', 'on', true)"),
    );
    await apply();
    const row = await db.as("test_migrator", async (q) => (await q.query<Record<string, unknown>>("select * from system_state where scope = 'live'")).rows[0]);
    const state = toSystemState("live", row ?? {});
    expect(state).toMatchObject({ mode: "live", pauseLevel: "all", followSwitch: "off", followEverOn: true, updatedBy: "foundation.restore" });
    expect(state.pauseReasons.map((r) => [r.level, r.reason])).toEqual([["all", "restored-from-backup"]]);
    const events = await db.as("test_migrator", async (q) => (await q.query<{ kind: string; to_value: string }>("select kind, to_value from state_events where scope = 'live' and produced_by = 'foundation.restore' order by kind")).rows);
    expect(events).toEqual([{ kind: "follow-switch", to_value: "off" }, { kind: "pause", to_value: "all" }]);
  });
  it("备份里没有 live 的状态行：建一行全停、跟投关闭（不会落回默认的不暂停）", async () => {
    await db.as("test_migrator", (q) => q.query("delete from system_state where scope = 'live'"));
    await apply();
    const row = await db.as("test_migrator", async (q) => (await q.query<Record<string, unknown>>("select pause_level, follow_switch from system_state where scope = 'live'")).rows[0]);
    expect(row).toEqual({ pause_level: "all", follow_switch: "off" });
  });
});

describe("Codex 子进程自己限时（第四次审查 F18）", () => {
  it("内层脚本用 timeout 结束 codex 和它的子进程，总时长早于适配器的 5 分钟；外层 exec sudo，不留孤立的 shell", () => {
    const inner = read("codex-inner.sh");
    const m = /timeout --signal=TERM --kill-after=(\d+) (\d+) \\\n\s+"\$home\/\.local\/bin\/codex" exec/.exec(inner);
    expect(m).not.toBeNull();
    expect(Number(m?.[1]) + Number(m?.[2])).toBeLessThan(300);
    expect(read("codex-exec.sh")).toMatch(/^exec sudo -n -u "\$CODEX_USER" "\$INNER"/m);
  });
});

describe("定时器（第四次审查 F24）", () => {
  it("停机期间错过的触发在下次启动时补一次；main.ts 每轮先登记错过的时刻", () => {
    expect(read("systemd/btdr-runner.timer")).toMatch(/^Persistent=true$/m);
    const main = readFileSync(join(process.cwd(), "src/runner/main.ts"), "utf8");
    expect(main.indexOf("recordMissedSlots")).toBeGreaterThan(0);
    expect(main.indexOf("recordMissedSlots")).toBeLessThan(main.indexOf("runCycle({ ctx, jobs })"));
  });
});
