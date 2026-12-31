import { describe, expect, it } from "vitest";
import { loadRules, ruleRevision } from "./rules";
import { CIRCLE_NATIVE_USDC, enabledChains, enabledChainsFor, judgeChains, receiveConfig, receiveConfigFor } from "./receive";

describe("交易规则文件", () => {
  it("能读，版本为 rules.v1，没有 V-13 记录，授权到 2030-01-01", () => {
    const r = loadRules();
    expect(r.version).toBe("rules.v1");
    expect(r.v13).toBeNull();
    expect(r.authorization.expiresAt.startsWith("2030-01-01")).toBe(true);
    expect(r.tiers.map((t) => t.ratio)).toEqual(["0.10", "0.10", "0.40", "0.40"]);
  });
  it("V-13 记录要有完成日期、披露编号和 field-notes 的条目", () => {
    expect(() => loadRules({ v13: { completedOn: "2027-05-01", accession: "x", fieldNote: "" } })).toThrow();
    expect(loadRules({ v13: { completedOn: "2027-05-01", accession: "0000000000-27-000009", fieldNote: "第五节 V-13" } }).v13).not.toBeNull();
  });
  it("发起人决定（2026-12-29，报告第 1 条）：修订号从 V-13 记录派生，版本号仍是 rules.v1；覆盖值写不进修订号", () => {
    expect(loadRules().revision).toBe("rules.v1");
    const v13 = { completedOn: "2027-05-01", accession: "0001899123-27-000021", fieldNote: "第五节 V-13" };
    const withV13 = loadRules({ v13 });
    expect(withV13.version).toBe("rules.v1");
    expect(withV13.revision).toBe("rules.v1+v13-0001899123-27-000021");
    expect(ruleRevision({ version: "rules.v1", v13: null })).toBe("rules.v1");
    expect(loadRules({ revision: "rules.v9" } as never).revision).toBe("rules.v1");
  });
});

const owner = "0x00000000000000000000000000000000000000b0";
const good = { version: "receive-addresses.v1", chains: [
  { name: "Base", chainId: 8453, usdc: CIRCLE_NATIVE_USDC[8453], receiveAddress: owner, open: true, finalityMinutes: 30 },
  { name: "Arbitrum One", chainId: 42161, usdc: CIRCLE_NATIVE_USDC[42161], receiveAddress: owner, open: true, finalityMinutes: 17 },
] };
const ok = [{ chainId: 8453, available: true }, { chainId: 42161, available: true }];

describe("收款配置（W-25）", () => {
  it("仓库里的配置能读，地址还没填所以一条都不开放", () => {
    expect(receiveConfig().chains.length).toBeGreaterThan(0);
    expect(enabledChains(ok)).toEqual([]);
  });
  it("live 读受保护的配置，e2e- 范围读合成配置", () => {
    expect(enabledChainsFor("live", ok)).toEqual([]);
    expect(enabledChainsFor("e2e-x-001", ok).map((c) => c.chainId)).toEqual([8453, 42161]);
  });
  it("合规时列出开放的链", () => {
    expect(enabledChains(ok, good).map((c) => c.chainId)).toEqual([8453, 42161]);
  });
  it("收款地址不同、USDC 不是 Circle 原生、chain_checks 不可用，这条链都不在列表里", () => {
    const differ = { ...good, chains: [good.chains[0], { ...good.chains[1], receiveAddress: "0x00000000000000000000000000000000000000b1" }] };
    expect(enabledChains(ok, differ)).toEqual([]);
    expect(judgeChains(differ, ok).map((v) => v.reason)).toEqual(["receive-address-differs", "receive-address-differs"]);
    const fake = { ...good, chains: [{ ...good.chains[0], usdc: "0x00000000000000000000000000000000000000ff" }, good.chains[1]] };
    expect(enabledChains(ok, fake).map((c) => c.chainId)).toEqual([42161]);
    expect(enabledChains([{ chainId: 8453, available: true }], good).map((c) => c.chainId)).toEqual([8453]);
  });
  it("预计最终确认时间不是 1 到 120 的整数，整份配置拒绝", () => {
    expect(enabledChains(ok, { ...good, chains: [{ ...good.chains[0], finalityMinutes: 0 }] })).toEqual([]);
    expect(enabledChains(ok, { ...good, chains: [{ ...good.chains[0], finalityMinutes: 1.5 }] })).toEqual([]);
  });
});

describe("地基返修 a3：收款配置与 V-13 记录", () => {
  it("F1 同一个链编号写了两条：整份配置拒绝，不会把关掉的、合约不对的那条列进开放列表", () => {
    const c = good.chains[0] as (typeof good.chains)[number];
    const dup = { ...good, chains: [c, { ...c, usdc: "0x" + "2".repeat(40), open: false }] };
    expect(enabledChains(ok, dup)).toEqual([]);
    expect(judgeChains(dup, ok)).toEqual([]);
    expect(() => receiveConfigFor("e2e-x-001")).not.toThrow();
  });
  it("F20 V-13 完成日期要是真实的日历日，披露编号要是 EDGAR 编号的写法", () => {
    const fieldNote = "docs/field-notes.md 第五节 V-13";
    expect(() => loadRules({ v13: { completedOn: "2027-02-31", accession: "0000000001-27-000001", fieldNote } })).toThrow();
    expect(() => loadRules({ v13: { completedOn: "2027-02-29", accession: "0000000001-27-000001", fieldNote } })).toThrow();
    expect(() => loadRules({ v13: { completedOn: "2027-01-04", accession: "x", fieldNote } })).toThrow();
    expect(() => loadRules({ v13: { completedOn: "2027-01-04", accession: "0000000001-27-000001", fieldNote: "  " } })).toThrow();
    expect(loadRules({ v13: { completedOn: "2028-02-29", accession: "0001899123-27-000021", fieldNote } }).v13).not.toBeNull();
  });
});
