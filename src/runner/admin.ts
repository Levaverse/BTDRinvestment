import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createAdapters } from "@/lib/adapters";
import { easternDate } from "@/lib/calendar";
import { PrivyUserId } from "@/lib/contracts/common";
import type { Queryable } from "@/lib/db/types";
import { loadState, transition } from "@/lib/state/system-state";
import { shortReason } from "@/lib/runner/run-cycle";
import { LIVE, system } from "./context";
import { cleanShadowDays, readDelivered } from "./evidence";
import { activeAuthorizations, FOLLOW_SWITCHES, followGate, modeGate, MODES, type Attestations, type FollowSwitch, type GateEvidence, type Mode } from "./gates";

// 发起人在服务器上用的管理命令（由 scripts/runner/set-mode.sh、set-follow.sh、set-pause.sh、deploy.sh 以 runner 用户调用）。
// 核对记录（evidence.json）由外层脚本以 root 读出后从标准输入传进来；这里不读密钥文件，也不打印任何连接串或密钥。
const PRODUCED_BY = "foundation.operator";
const ROOT = process.cwd();

async function stdinJson(): Promise<Attestations & { migration?: string }> {
  if (process.stdin.isTTY) return {};
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) return {};
  const parsed = JSON.parse(text) as Record<string, unknown>;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(parsed)) if (typeof v === "string" && /^\d{4}-\d{2}-\d{2}$|^[0-9a-f]{40}$/.test(v)) out[k] = v;
  return out;
}

async function latestJob(db: Queryable, job: string): Promise<{ status: string; finished_at: Date | null } | undefined> {
  return (await db.query<{ status: string; finished_at: Date | null }>("select status, finished_at from job_runs where scope = $1 and job = $2 and finished_at is not null order by finished_at desc limit 1", [LIVE, job])).rows[0];
}

async function evidence(opts: { firstStart: boolean; isolationOk: boolean; attest: Attestations & { migration?: string }; heartbeatNow: boolean }): Promise<GateEvidence> {
  const now = new Date();
  const fromDb = await system(async (db) => {
    const state = await loadState(db, LIVE, PRODUCED_BY);
    const hb = await latestJob(db, "notify.heartbeat");
    const reconcile = await latestJob(db, "trading.reconcile");
    const trial = (await db.query<{ status: string }>("select status from trial_runs where scope = $1", [LIVE])).rows[0];
    return {
      mode: state.mode as Mode,
      heartbeatGreen: !!hb && hb.status === "ok" && !!hb.finished_at && now.getTime() - new Date(hb.finished_at).getTime() < 2 * 3600_000,
      shadowDays: await cleanShadowDays(db, LIVE, now),
      trial: { status: trial?.status ?? null, ledgerMatches: reconcile?.status === "ok" },
    };
  });
  let heartbeatGreen = fromDb.heartbeatGreen;
  if (!heartbeatGreen && opts.heartbeatNow) heartbeatGreen = (await createAdapters({ env: process.env }).heartbeat.ping("ok")).delivered;
  let auth = { "P16-1": false, "P16-2": false, "P16-3": false, "P16-4": false };
  try {
    auth = activeAuthorizations(readFileSync(join(ROOT, "docs/ops/authorizations.md"), "utf8"), easternDate(now));
  } catch {
    // 读不到授权清单就当作没有授权（AGENTS.md 第 5 节）。
  }
  return {
    currentMode: opts.firstStart ? "none" : fromDb.mode,
    delivered: readDelivered(join(ROOT, "e2e/acceptance/delivered")),
    productionMigrated: !!process.env.RUNNER_REVISION && opts.attest.migration === process.env.RUNNER_REVISION,
    heartbeatGreen,
    cleanShadowDays: fromDb.shadowDays,
    isolationPassed: opts.isolationOk,
    tradeKeysPresent: !!process.env.BINANCE_TRADE_KEY && !!process.env.BINANCE_TRADE_SECRET,
    authorizations: auth,
    attestations: opts.attest,
    trial: fromDb.trial,
    followTestAccount: PrivyUserId.safeParse(process.env.FOLLOW_TEST_PRIVY_USER_ID ?? "").success,
  };
}

function refuse(unmet: string[]): number {
  console.error("拒绝：");
  for (const u of unmet) console.error(`  - ${u}`);
  return 3;
}

async function main(argv: string[]): Promise<number> {
  const [cmd, arg, ...rest] = argv;
  const isolationOk = rest.includes("--isolation-ok") || argv.includes("--isolation-ok");
  const reason = rest.filter((x) => !x.startsWith("--")).join(" ").slice(0, 200) || "operator";
  if (cmd === "first-start-check") {
    const e = await evidence({ firstStart: true, isolationOk, attest: await stdinJson(), heartbeatNow: true });
    const unmet = modeGate("watch", e);
    if (unmet.length) return refuse(unmet);
    console.log("可以以 watch 启动");
    return 0;
  }
  if (cmd === "set-mode") {
    if (!MODES.includes(arg as Mode)) return refuse([`模式只能是 ${MODES.join("、")}`]);
    const e = await evidence({ firstStart: false, isolationOk, attest: await stdinJson(), heartbeatNow: false });
    const unmet = modeGate(arg as Mode, e);
    if (unmet.length) return refuse(unmet);
    const r = await system((db) => transition(db, { kind: "mode", scope: LIVE, to: arg as Mode, actor: "operator", reason, producedBy: PRODUCED_BY, now: new Date() }));
    if (!r.ok) return refuse([r.reason]);
    console.log(`模式：${e.currentMode} → ${r.state.mode}`);
    return 0;
  }
  if (cmd === "set-follow") {
    if (!FOLLOW_SWITCHES.includes(arg as FollowSwitch)) return refuse([`跟投开关只能是 ${FOLLOW_SWITCHES.join("、")}`]);
    const e = await evidence({ firstStart: false, isolationOk, attest: await stdinJson(), heartbeatNow: false });
    const unmet = followGate(arg as FollowSwitch, e);
    if (unmet.length) return refuse(unmet);
    const r = await system((db) => transition(db, { kind: "follow-switch", scope: LIVE, to: arg as FollowSwitch, actor: "operator", reason, producedBy: PRODUCED_BY, now: new Date() }));
    if (!r.ok) return refuse([r.reason]);
    console.log(`跟投开关：${r.state.followSwitch}`);
    return 0;
  }
  if (cmd === "set-pause") {
    if (arg !== "buy" && arg !== "all") return refuse(["暂停级别只能是 buy 或 all"]);
    const r = await system((db) => transition(db, { kind: "pause", scope: LIVE, level: arg, reason: `operator: ${reason}`, actor: "operator", producedBy: PRODUCED_BY, now: new Date() }));
    if (!r.ok) return refuse([r.reason]);
    console.log(`暂停级别：${r.state.pauseLevel}（只能升级；恢复要在网页上用动态码）`);
    return 0;
  }
  if (cmd === "status") {
    const e = await evidence({ firstStart: false, isolationOk: false, attest: await stdinJson(), heartbeatNow: false });
    const s = await system((db) => loadState(db, LIVE, PRODUCED_BY));
    console.log(JSON.stringify({ mode: s.mode, pause: s.pauseLevel, follow: s.followSwitch, revision: process.env.RUNNER_REVISION ?? null, heartbeatGreen: e.heartbeatGreen, cleanShadowDays: e.cleanShadowDays, trial: e.trial }, null, 2));
    return 0;
  }
  console.error("用法：admin.ts first-start-check | set-mode <watch|shadow|trial|live> [理由] | set-follow <off|test|on> [理由] | set-pause <buy|all> <理由> | status");
  return 2;
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (error: unknown) => {
    console.error(`失败：${shortReason(error)}`);
    process.exit(1);
  },
);
