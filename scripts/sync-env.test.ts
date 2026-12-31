import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";

// sync-env.mjs（第四次审查 F27）：只往工作树同步 Mock 用的测试值。脚本是纯 JS、没有类型声明：按路径动态导入，再标注用到的签名。
type Filtered = { text: string; names: string[]; dropped: string[] };
const SCRIPT = "./sync-env.mjs";
let filter: (text: string) => Filtered;
beforeAll(async () => {
  filter = ((await import(/* @vite-ignore */ SCRIPT)) as { filterEnv: (text: string) => Filtered }).filterEnv;
});

describe("filterEnv", () => {
  it("ADAPTER_MODE、AUTH_ADAPTER 不是 mock 的不同步，只报变量名", () => {
    const r = filter("ADAPTER_MODE=sandbox\nAUTH_ADAPTER=privy\nDEBUG_TOKEN=x\n");
    expect(r.text).not.toContain("sandbox");
    expect(r.text).not.toContain("privy");
    expect(r.names).toEqual(["DEBUG_TOKEN"]);
    expect(r.dropped).toEqual(["ADAPTER_MODE", "AUTH_ADAPTER"]);
  });
  it("mock、空值、带引号的 mock 照常同步；名单外的变量不同步", () => {
    const r = filter('export ADAPTER_MODE="mock"\nAUTH_ADAPTER=\nPRIVY_APP_SECRET=s\nTOTP_SECRET=t\n');
    expect(r.names).toEqual(["ADAPTER_MODE", "AUTH_ADAPTER", "TOTP_SECRET"]);
    expect(r.text).toBe('ADAPTER_MODE="mock"\nAUTH_ADAPTER=\nTOTP_SECRET=t\n');
  });
  it("G2-g7-05 测试项目的预期主机 EXPECTED_DATABASE_HOST 照常同步（S-81 的 identityProblems 缺了它整轮中止）", () => {
    const r = filter("EXPECTED_DATABASE_HOST=ep-fixture.example.invalid\nDEBUG_TOKEN=x\n");
    expect(r.names).toEqual(["EXPECTED_DATABASE_HOST", "DEBUG_TOKEN"]);
    expect(r.text).toContain("EXPECTED_DATABASE_HOST=ep-fixture.example.invalid\n");
  });
  it("G2-g7-05 名单里每个变量都在 .env.example 里、都不是只给 runner 的；e2e 本机预检读的测试变量都在名单里", async () => {
    const { SYNCED } = (await import(/* @vite-ignore */ SCRIPT)) as { SYNCED: string[] };
    const example = readFileSync(".env.example", "utf8");
    for (const name of SYNCED) {
      const line = example.split("\n").find((l) => l.startsWith(`# ${name}：`));
      expect(line, name).toBeDefined();
      expect(line, name).not.toMatch(/\[runner-only\]|\[never-in-tests\]/);
    }
    // 本机跑 e2e 时 preflight.ts、global-setup.ts 读的变量里，只有这几个要从主副本带过来（其余是 CI 才给的、或 Playwright 自己定的）。
    for (const name of ["DEBUG_TOKEN", "EXPECTED_DATABASE_HOST", "PORT"]) expect(SYNCED).toContain(name);
  });
});

describe("main：写入前过 check-stage0.mjs", () => {
  const script = join(process.cwd(), "scripts/sync-env.mjs");
  const setup = (envText: string) => {
    const root = mkdtempSync(join(tmpdir(), "sync-env-"));
    const source = join(root, "main");
    const target = join(root, "tree");
    for (const d of [source, target]) spawnSync("mkdir", ["-p", d]);
    writeFileSync(join(source, ".env.local"), envText);
    spawnSync("git", ["init", "-q", target]);
    writeFileSync(join(target, ".gitignore"), ".env.local\n");
    writeFileSync(join(target, ".env.example"), readFileSync(join(process.cwd(), ".env.example"), "utf8"));
    return { root, source, target };
  };
  it("测试值合格：写入，没有 sandbox", () => {
    const { root, source, target } = setup(`ADAPTER_MODE=sandbox\nDEBUG_TOKEN=${"d".repeat(16)}\nMOCK_SESSION_SECRET=${"m".repeat(32)}\n`);
    try {
      const r = spawnSync(process.execPath, [script, source, target], { encoding: "utf8" });
      expect(r.status, r.stdout + r.stderr).toBe(0);
      expect(readFileSync(join(target, ".env.local"), "utf8")).not.toContain("sandbox");
      expect(r.stdout).toContain("dropped-non-mock=ADAPTER_MODE");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it("G2-g7-05 合成的主副本配置带 EXPECTED_DATABASE_HOST：写进工作树，过得了 check-stage0.mjs", () => {
    const { root, source, target } = setup(`DEBUG_TOKEN=${"d".repeat(16)}\nMOCK_SESSION_SECRET=${"m".repeat(32)}\nEXPECTED_DATABASE_HOST=ep-fixture.example.invalid\n`);
    try {
      const r = spawnSync(process.execPath, [script, source, target], { encoding: "utf8" });
      expect(r.status, r.stdout + r.stderr).toBe(0);
      expect(readFileSync(join(target, ".env.local"), "utf8")).toContain("EXPECTED_DATABASE_HOST=ep-fixture.example.invalid\n");
      expect(r.stdout).toContain("EXPECTED_DATABASE_HOST");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it("没过检查（调试口令太短）：不写入", () => {
    const { root, source, target } = setup("DEBUG_TOKEN=short\n");
    try {
      const r = spawnSync(process.execPath, [script, source, target], { encoding: "utf8" });
      expect(r.status).toBe(1);
      expect(existsSync(join(target, ".env.local"))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
