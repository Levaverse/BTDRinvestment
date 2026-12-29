import { describe, expect, it } from "vitest";
import { cleanupAll } from "./run";

// 地基返修（a5 F6）：公共夹具的清理要看状态码并读回确认，任何一个运行出问题都让用例失败，但其余运行照样清。
type Tables = Record<string, Array<Record<string, unknown>>>;
function fakeRun(scope: string, opts: { status?: number; throws?: boolean; after?: string; tables?: Tables } = {}) {
  const calls: string[] = [];
  return {
    scope,
    calls,
    async cleanup() {
      calls.push("cleanup");
      if (opts.throws) throw new Error("socket hang up");
      return { status: () => opts.status ?? 200 };
    },
    async read() {
      calls.push("read");
      return { status: opts.after ?? "cleaned", tables: opts.tables ?? { job_runs: [], commands: [] } };
    },
  };
}

describe("cleanupAll", () => {
  it("都返回 200、读回已清理且为空：通过", async () => {
    const a = fakeRun("e2e-a");
    const b = fakeRun("e2e-b");
    await expect(cleanupAll([a, b])).resolves.toBeUndefined();
    expect([a.calls, b.calls]).toEqual([["cleanup", "read"], ["cleanup", "read"]]);
  });

  it("清理接口返回 500：失败（原来的夹具不看状态码，用例照样绿）", async () => {
    await expect(cleanupAll([fakeRun("e2e-a", { status: 500 })])).rejects.toThrow("e2e-a：清理接口返回 500");
  });

  it("前一个抛错或失败，后面的运行照样清，最后一起报出", async () => {
    const first = fakeRun("e2e-child", { throws: true });
    const second = fakeRun("e2e-parent", { status: 500 });
    const third = fakeRun("e2e-other");
    await expect(cleanupAll([first, second, third])).rejects.toThrow(/e2e-child：清理时出错（socket hang up）；e2e-parent：清理接口返回 500/);
    expect(third.calls).toEqual(["cleanup", "read"]);
  });

  it("返回 200 但读回还有行、或登记没标 cleaned：失败", async () => {
    await expect(cleanupAll([fakeRun("e2e-a", { tables: { job_runs: [{ id: 1 }], fills: [] } })])).rejects.toThrow("e2e-a：清理后还有数据：job_runs");
    await expect(cleanupAll([fakeRun("e2e-b", { after: "cleaning" })])).rejects.toThrow("e2e-b：清理后登记状态是 cleaning");
  });
});
