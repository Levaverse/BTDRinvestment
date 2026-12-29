import { readFileSync, readdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { activeAuthorizations, deployGate, followGate, modeGate, type GateEvidence } from "./gates";

const all = { foundation: true, prices: true, disclosures: true, facts: true, rules: true, notify: true, console: true, trading: true, follow: true };
const ready = (over: Partial<GateEvidence> = {}): GateEvidence => ({
  currentMode: "watch",
  delivered: all,
  productionMigrated: true,
  heartbeatGreen: true,
  cleanShadowDays: 3,
  isolationPassed: true,
  tradeKeysPresent: true,
  authorizations: { "P16-1": true, "P16-2": true, "P16-3": true, "P16-4": true },
  attestations: { "V-2": "2027-01-04", "replay-and-scenarios": "2027-01-05", "restore-drill": "2027-01-05", "heartbeat-drill": "2027-01-05", "V-11": "2027-02-01" },
  trial: { status: "passed", ledgerMatches: true },
  followTestAccount: true,
  ...over,
});

describe("set-mode 的门槛（plan 1.3）", () => {
  it("条件齐备时一级一级往上切", () => {
    expect(modeGate("shadow", ready())).toEqual([]);
    expect(modeGate("trial", ready({ currentMode: "shadow" }))).toEqual([]);
    expect(modeGate("live", ready({ currentMode: "trial" }))).toEqual([]);
  });
  it("跳级被拒；往下切不设门槛", () => {
    expect(modeGate("live", ready())).toHaveLength(1);
    expect(modeGate("watch", ready({ currentMode: "live", isolationPassed: false, delivered: {} }))).toEqual([]);
  });
  it("首次启动（进 watch）要六个板块交付、迁移完成、心跳为绿", () => {
    expect(modeGate("watch", ready({ currentMode: "none" }))).toEqual([]);
    expect(modeGate("watch", ready({ currentMode: "none", delivered: { ...all, console: false }, productionMigrated: false, heartbeatGreen: false }))).toEqual(["console 还没交付", "生产库迁移没有完成", "心跳不是绿的"]);
    expect(modeGate("shadow", ready({ currentMode: "none" }))).toHaveLength(1);
  });
  it("进 shadow 缺 trading 或 V-2 都拒绝", () => {
    expect(modeGate("shadow", ready({ delivered: { ...all, trading: false } }))).toContain("trading 还没交付");
    expect(modeGate("shadow", ready({ attestations: {} }))).toContain("币安只读核对（V-2）没有通过记录");
  });
  it("进 trial 每一条都单独会拒绝", () => {
    const base = ready({ currentMode: "shadow" });
    const cases: Array<Partial<GateEvidence>> = [
      { cleanShadowDays: 2 },
      { attestations: { ...base.attestations, "replay-and-scenarios": undefined } },
      { attestations: { ...base.attestations, "restore-drill": undefined } },
      { attestations: { ...base.attestations, "heartbeat-drill": undefined } },
      { isolationPassed: false },
      { tradeKeysPresent: false },
      { authorizations: { ...base.authorizations, "P16-2": false } },
    ];
    for (const over of cases) expect(modeGate("trial", { ...base, ...over }), JSON.stringify(over)).toHaveLength(1);
  });
  it("进 live 要试单通过且账实一致", () => {
    expect(modeGate("live", ready({ currentMode: "trial", trial: { status: "awaiting_settlement", ledgerMatches: true } }))).toEqual(["试单状态不是通过"]);
    expect(modeGate("live", ready({ currentMode: "trial", trial: { status: "passed", ledgerMatches: false } }))).toEqual(["账本与余额不一致"]);
  });
});

describe("set-follow 的门槛（plan 1.3，CR-002）", () => {
  it("关闭永远可以", () => {
    expect(followGate("off", ready({ currentMode: "watch", attestations: {} }))).toEqual([]);
  });
  it("打开要 live、V-11 通过、授权第 3、4 行；缺任一条都拒绝", () => {
    expect(followGate("on", ready({ currentMode: "live" }))).toEqual([]);
    expect(followGate("on", ready({ currentMode: "trial" }))).toEqual(["模式是 trial，不是 live"]);
    expect(followGate("on", ready({ currentMode: "live", attestations: {} }))).toEqual(["跟投主网全链路（V-11）没有通过记录"]);
    expect(followGate("on", ready({ currentMode: "live", authorizations: { "P16-1": true, "P16-2": true, "P16-3": false, "P16-4": true } }))).toHaveLength(1);
  });
  // test 只在 V-11 还没有通过记录时才开（第四次审查 F6），所以这几条的输入去掉 V-11 的通过记录。
  const beforeV11 = { ...ready().attestations, "V-11": undefined };
  it("test 要登记了唯一的测试账号；没登记就拒绝（第二次审查 F10）", () => {
    expect(followGate("test", ready({ currentMode: "live", followTestAccount: false, attestations: beforeV11 }))).toEqual(["runner.env 里没有登记跟投测试账号（FOLLOW_TEST_PRIVY_USER_ID）"]);
    expect(followGate("test", { ...ready({ currentMode: "live", attestations: beforeV11 }), followTestAccount: undefined })).toHaveLength(1);
    expect(followGate("on", ready({ currentMode: "live", followTestAccount: false }))).toEqual([]);
  });
  it("test 只为 V-11：要 live 和授权第 4 行，不要求 V-11 已通过", () => {
    expect(followGate("test", ready({ currentMode: "live", attestations: {} }))).toEqual([]);
    expect(followGate("test", ready({ currentMode: "live", attestations: beforeV11, authorizations: { "P16-1": true, "P16-2": true, "P16-3": true, "P16-4": false } }))).toHaveLength(1);
  });
  it("V-11 已有通过记录：test 不再打开，只能 off 或 on（第四次审查 F6）", () => {
    expect(followGate("test", ready({ currentMode: "live", attestations: { ...beforeV11, "V-11": "2026-12-29" } }))).toEqual(["V-11 已有通过记录：只跑一次，不再打开 test"]);
    expect(followGate("test", ready({ currentMode: "live", attestations: beforeV11 }))).toEqual([]);
    expect(followGate("on", ready({ currentMode: "live" }))).toEqual([]);
  });
});

describe("deploy.sh 启动前的门槛（第四次审查 F10）", () => {
  it("每次部署都要六个板块交付、这个提交的迁移收据；不看当前模式", () => {
    expect(deployGate(ready({ currentMode: "live" }))).toEqual([]);
    expect(deployGate(ready({ currentMode: "watch", productionMigrated: false }))).toEqual(["这次部署的提交没有生产迁移收据（evidence.json 的 migration 不是这个提交号）"]);
    expect(deployGate(ready({ delivered: { ...all, notify: false } }))).toEqual(["notify 还没交付"]);
  });
});

describe("授权清单", () => {
  it("只认编号 P16-n 且撤销日期为空的行", () => {
    const md = [
      "| 编号 | 操作 | 授权对象 | 资源范围 | 所需最小权限 | 上限 | 生效日期 | 到期日 | 撤销日期 | 写入人与日期 |",
      "|---|---|---|---|---|---|---|---|---|---|",
      "| P16-1 | 自动买入 | runner | BTDR | 交易密钥 | 1000 | 2027-01-01 | 2030-01-01 | | 发起人 |",
      "| P16-2 | 试单 | runner | BTDR | 交易密钥 | 30 | 2027-01-01 | 2030-01-01 | 2027-02-01 | 发起人 |",
      "| 例 1 | 真实资金 | x | x | x | x | x | x | | x |",
    ].join("\n");
    expect(activeAuthorizations(md, "2027-03-01")).toEqual({ "P16-1": true, "P16-2": false, "P16-3": false, "P16-4": false });
  });
  it("编号对、内容却不是计划第 16 节那一行的不算（第三次审查 F1）", () => {
    const today = "2026-12-29";
    const md = (cells: string) => `| P16-2 | ${cells} | 2026-01-01 | 2027-01-01 | | 维护者 |`;
    expect(activeAuthorizations(md("只读核对 | 只读探针 | 测试库 | 只读 | 0"), today)["P16-2"]).toBe(false);
    expect(activeAuthorizations(md("试单 | runner | BTDR | 交易密钥 | 30"), today)["P16-2"]).toBe(true);
    expect(activeAuthorizations(md("试单 | runner | BTDR | 交易密钥 | 300"), today)["P16-2"]).toBe(false);
    expect(activeAuthorizations(md("试单 | runner | BTDR 测试库 | 交易密钥 | 30"), today)["P16-2"]).toBe(false);
    expect(activeAuthorizations(md("试单 | 维护者 | BTDR | 交易密钥 | 30"), today)["P16-2"]).toBe(false);
    expect(activeAuthorizations(md("试单 | runner | BTDR | 只读密钥 | 30"), today)["P16-2"]).toBe(false);
    expect(activeAuthorizations("| P16-1 | 试单 | runner | BTDR | 交易密钥 | 30 | 2026-01-01 | 2027-01-01 | | 维护者 |", today)["P16-1"]).toBe(false);
    expect(activeAuthorizations("| P16-4 | V-11 跟投主网全链路 | runner | BTDR 子账户 | 交易密钥 | 30 | 2026-01-01 | 2027-01-01 | | 维护者 |", today)["P16-4"]).toBe(true);
  });
  it("上限一格里先写次数再写金额：金额超过 30 的试单、V-11 不算（第四次审查 F1）", () => {
    const today = "2026-12-29";
    const row = (id: string, op: string, limit: string) => `| ${id} | ${op} | runner | BTDR | 交易密钥 | ${limit} | 2026-01-01 | 2030-01-01 | | 发起人 |`;
    for (const [id, op] of [["P16-2", "试单"], ["P16-4", "V-11"]] as const) {
      expect(activeAuthorizations(row(id, op, "1 次，含费上限 300 USDC"), today)[id], id).toBe(false);
      expect(activeAuthorizations(row(id, op, "1 次，含费上限 30 USDC"), today)[id], id).toBe(true);
      expect(activeAuthorizations(row(id, op, "含费 25 USDC，最多 31 USDC"), today)[id], id).toBe(false);
      expect(activeAuthorizations(row(id, op, "1 次"), today)[id], id).toBe(false);
    }
    expect(activeAuthorizations(row("P16-1", "自动买入", "1 次 1000 美元等值"), today)["P16-1"]).toBe(true);
    expect(activeAuthorizations(row("P16-1", "自动买入", "0"), today)["P16-1"]).toBe(false);
  });
  it("未到生效日、已到或过了到期日、日期不合法、缺内容、仍是模板占位的行都不算（审查返修 R1-F2/R2-F1）", () => {
    const row = (id: string, from: string, until: string, over: Partial<Record<"op" | "limit", string>> = {}) =>
      `| ${id} | ${over.op ?? "自动买入"} | runner | BTDR | 交易密钥 | ${over.limit ?? "1000"} | ${from} | ${until} | | 发起人 |`;
    const md = [
      row("P16-1", "2020-01-01", "2021-01-01"),
      row("P16-2", "2027-06-01", "2030-01-01"),
      row("P16-3", "2027-01-01", "2027-03-01"),
      row("P16-4", "2027-01-01", "2030-13-01"),
    ].join("\n");
    expect(activeAuthorizations(md, "2027-03-01")).toEqual({ "P16-1": false, "P16-2": false, "P16-3": false, "P16-4": false });
    expect(activeAuthorizations(row("P16-1", "2027-01-01", "2030-01-01", { op: "" }), "2027-03-01")["P16-1"]).toBe(false);
    expect(activeAuthorizations(row("P16-1", "2027-01-01", "2030-01-01", { limit: "[金额]" }), "2027-03-01")["P16-1"]).toBe(false);
    expect(activeAuthorizations(row("P16-1", "2027-01-01", "2030-01-01"), "2029-12-31")["P16-1"]).toBe(true);
    expect(activeAuthorizations(row("P16-1", "2027-01-01", "2030-01-01"), "bad")["P16-1"]).toBe(false);
  });
});

describe("scripts/runner 的脚本", () => {
  const dir = join(process.cwd(), "scripts/runner");
  const shells = readdirSync(dir).filter((f) => f.endsWith(".sh"));
  it("每个脚本语法正确，第一句是 set -euo pipefail，不含密钥字面量", () => {
    expect(shells.length).toBeGreaterThanOrEqual(10);
    for (const f of shells) {
      const text = readFileSync(join(dir, f), "utf8");
      const firstStatement = text.split("\n").find((l) => l.trim() !== "" && !l.trim().startsWith("#"));
      expect(firstStatement, f).toBe("set -euo pipefail");
      expect(spawnSync("bash", ["-n", join(dir, f)]).status, f).toBe(0);
      expect(text, f).not.toMatch(/postgres(ql)?:\/\/[^\s"$]+@/);
    }
  });
});
