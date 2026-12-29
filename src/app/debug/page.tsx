import { readdirSync } from "node:fs";
import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Card, CardTitle } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { Muted, PageBody, PageTitle } from "@/components/ui/page";
import { Select } from "@/components/ui/select";
import { sameSecret } from "@/lib/auth/cookie";
import { bindViewer, currentViewer, isOwner } from "@/lib/auth/session";
import { withWorkerTransaction } from "@/lib/db/admin";
import { debugAccess } from "@/lib/debug/access";
import { listScenarios, SCENARIO_DIR } from "@/lib/debug/scenario";
import { isProduction } from "@/lib/runtime";
import { text } from "@/lib/ui/labels";
import { cleanupAction, runScenarioAction } from "./actions";

export const dynamic = "force-dynamic";

// 调试页（plan 3.1、CR-001）：非生产环境且带令牌（请求头）或签名 Cookie 里记着"可看调试页"才可见；
// manual-test 上用 Privy 登录的发起人只读看真实链路记录（"最小真实链路"的读回，src/lib/debug/access.ts）；其余返回 404。
// 只显示任务编号、时间、状态、简短原因和 PREVIEW_SCOPE_MARKER；不显示原文和完整入参。
const STATUS: Record<string, string> = { ok: text("debug.done"), failed: "失败", skipped: "跳过", deferred: "推迟", pending: "待跑", crashed: "中断" };

type JobRow = { cycle_id: string; job: string; status: string; reason: string | null; finished_at: Date | string | null };
type ChainRow = { run_id: string; kind: string; external_ref: string | null; status: string; reason: string | null; produced_by: string };

export default async function DebugPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  if (isProduction()) notFound();
  const hdrs = await headers();
  const viewer = await currentViewer();
  const byHeader = sameSecret(hdrs.get("x-debug-token"), process.env.DEBUG_TOKEN);
  const access = debugAccess({ production: isProduction(), byHeader, viewer, owner: !!viewer && isOwner(viewer), env: { VERCEL_ENV: process.env.VERCEL_ENV, REAL_CHAIN_ENABLED: process.env.REAL_CHAIN_ENABLED } });
  if (access.kind === "none") notFound();
  const params = await searchParams;
  const scope = access.kind === "session" ? access.scope : null;
  let jobs: JobRow[] = [];
  let chain: ChainRow[] = [];
  if (scope) {
    [jobs, chain] = await withWorkerTransaction(
      async (db) => [
        (await db.query<JobRow>("select cycle_id, job, status, reason, finished_at from job_runs where scope = $1 order by finished_at desc nulls last, job limit 50", [scope])).rows,
        (await db.query<ChainRow>("select run_id, kind, external_ref, status, reason, produced_by from real_chain_records where scope = $1 order by created_at desc limit 20", [scope])).rows,
      ] as const,
      { readOnly: true, prepare: (db) => bindViewer(db, { kind: "system" }) },
    );
  } else if (access.kind === "real-chain-owner") {
    chain = await withWorkerTransaction(
      async (db) => (await db.query<ChainRow>("select run_id, kind, external_ref, status, reason, produced_by from real_chain_records where scope like 'e2e-%' order by created_at desc limit 20")).rows,
      { readOnly: true, prepare: (db) => bindViewer(db, { kind: "system" }) },
    );
  }
  const scenarios = listScenarios(readdirSync(SCENARIO_DIR).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5)).sort());
  const latest = chain.find((c) => c.kind === "external" && c.status === "ok");
  const marker = process.env.PREVIEW_SCOPE_MARKER || "无";
  const note = typeof params.note === "string" ? params.note : null;
  return (
    <PageBody>
      <PageTitle>调试</PageTitle>
      <Muted>
        范围：{scope ?? (access.kind === "real-chain-owner" ? "（真实链路记录，只读）" : "（用请求头打开，没有会话范围）")}　标记：<span data-testid="scope-marker">{marker}</span>
      </Muted>
      {note ? <Muted>上一次操作：{note}</Muted> : null}
      {scope ? (
        <Card>
          <form action={runScenarioAction} className="flex flex-col gap-3 md:flex-row md:items-end">
            <div className="flex flex-1 flex-col gap-1">
              <Label htmlFor="scenario">{text("debug.scenario")}</Label>
              <Select id="scenario" name="scenario" defaultValue="foundation-self-check">
                {scenarios.map((s) => (
                  <option key={s.name} value={s.name}>
                    {s.label}
                  </option>
                ))}
              </Select>
            </div>
            <Button type="submit">{text("debug.run")}</Button>
          </form>
          <form action={cleanupAction} className="mt-3">
            <Button type="submit" variant="outline">
              {text("debug.cleanup")}
            </Button>
          </form>
        </Card>
      ) : null}
      <Card>
        <CardTitle>最新一份披露</CardTitle>
        <p data-testid="latest-accession">{latest?.external_ref ?? "无"}</p>
        <ul className="text-sm text-muted-foreground">
          {chain.map((c) => (
            <li key={`${c.run_id}:${c.kind}`} data-real-chain-run={c.run_id} data-kind={c.kind}>
              {c.run_id} · {c.kind} · {STATUS[c.status] ?? c.status}
              {c.reason ? ` · ${c.reason.slice(0, 80)}` : ""} · {c.produced_by}
            </li>
          ))}
        </ul>
      </Card>
      <Card>
        <CardTitle>任务记录</CardTitle>
        {jobs.length === 0 ? (
          <Muted>还没有任务记录。</Muted>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead>
                <tr>
                  <th className="py-1 pr-2">任务</th>
                  <th className="py-1 pr-2">时间</th>
                  <th className="py-1 pr-2">状态</th>
                  <th className="py-1 pr-2">原因</th>
                </tr>
              </thead>
              <tbody>
                {jobs.map((j) => (
                  <tr key={`${j.cycle_id}:${j.job}`} data-job={j.job}>
                    <td className="py-1 pr-2">{j.job}</td>
                    <td className="py-1 pr-2">{j.finished_at ? new Date(j.finished_at).toISOString() : "—"}</td>
                    <td className="py-1 pr-2">{STATUS[j.status] ?? j.status}</td>
                    <td className="py-1 pr-2">{j.reason ? j.reason.slice(0, 80) : "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </PageBody>
  );
}
