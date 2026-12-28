import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// 交付核对（附录 B.4，plan 3.1 更严）：对每个交付开关为 true 的板块，登记里它的**每一个**锁定编号，
// 在 desktop、mobile 两个视口都要有一条通过记录（status expected 且最后一次 passed）；缺一条、跳过、只在重试后通过都算红。
// 用法：corepack pnpm exec tsx e2e/support/check-delivered.ts [报告路径，默认 test-results/results.json]
// 输出每个板块一行：部署提交号、板块、通过数、跳过数、缺的编号；退出码 0 全部通过，1 有缺口，2 读不到文件。
type Spec = { title?: string; tests?: Array<{ projectName?: string; status?: string; results?: Array<{ status?: string }> }> };
type Suite = { specs?: Spec[]; suites?: Suite[] };

const VIEWPORTS = ["desktop", "mobile"] as const;

export function collect(report: { suites?: Suite[] }): Map<string, { status: string; last: string | null }[]> {
  const out = new Map<string, { status: string; last: string | null }[]>();
  const visit = (s: Suite) => {
    for (const spec of s.specs ?? []) {
      const id = String(spec.title ?? "").trim().split(/\s+/)[0] ?? "";
      for (const t of spec.tests ?? []) {
        const results = t.results ?? [];
        const key = `${id}@${t.projectName ?? ""}`;
        const list = out.get(key) ?? [];
        list.push({ status: String(t.status ?? ""), last: results.length ? String(results[results.length - 1]?.status ?? "") : null });
        out.set(key, list);
      }
    }
    for (const child of s.suites ?? []) visit(child);
  };
  for (const s of report.suites ?? []) visit(s);
  return out;
}

export function checkDelivered(input: { report: { suites?: Suite[] }; registry: { cases: Array<{ id: string; module: string }> }; delivered: Record<string, boolean>; sha: string }) {
  const results = collect(input.report);
  const lines: string[] = [];
  let failed = false;
  for (const [module, on] of Object.entries(input.delivered).sort()) {
    if (!on) continue;
    const ids = input.registry.cases.filter((c) => c.module === module).map((c) => c.id);
    let pass = 0;
    let skipped = 0;
    const missing: string[] = [];
    for (const id of ids) {
      for (const vp of VIEWPORTS) {
        const entries = results.get(`${id}@${vp}`) ?? [];
        const ok = entries.length === 1 && entries[0]?.status === "expected" && entries[0]?.last === "passed";
        if (ok) pass += 1;
        else {
          if (entries.some((e) => e.status === "skipped" || e.last === "skipped")) skipped += 1;
          missing.push(`${id}@${vp}`);
        }
      }
    }
    if (ids.length === 0 || missing.length) failed = true;
    lines.push(`CHECK-DELIVERED sha=${input.sha.slice(0, 12) || "-"} module=${module} cases=${ids.length} pass=${pass} skipped=${skipped} missing=${missing.join(",") || "-"}`);
  }
  return { lines, code: failed ? 1 : 0 };
}

function main(): number {
  const reportPath = process.argv[2] ?? "test-results/results.json";
  const dir = "e2e/acceptance/delivered";
  if (!existsSync(reportPath) || !existsSync("e2e/support/required-tests.json") || !existsSync(dir)) {
    console.error("CHECK-DELIVERED 读不到报告、验收登记或交付开关");
    return 2;
  }
  const delivered: Record<string, boolean> = {};
  for (const f of readdirSync(dir).filter((x) => x.endsWith(".json"))) delivered[f.slice(0, -5)] = (JSON.parse(readFileSync(join(dir, f), "utf8")) as { delivered?: unknown }).delivered === true;
  const { lines, code } = checkDelivered({
    report: JSON.parse(readFileSync(reportPath, "utf8")) as { suites?: Suite[] },
    registry: JSON.parse(readFileSync("e2e/support/required-tests.json", "utf8")) as { cases: Array<{ id: string; module: string }> },
    delivered,
    sha: process.env.DEPLOYMENT_SHA ?? "",
  });
  for (const l of lines) console.log(l);
  return code;
}

if (process.argv[1] && /check-delivered\.ts$/.test(process.argv[1])) process.exitCode = main();
