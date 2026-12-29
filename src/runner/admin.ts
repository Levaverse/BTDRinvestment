import { join } from "node:path";
import { easternDate } from "@/lib/calendar";
import { PrivyUserId } from "@/lib/contracts/common";
import { loadState, transition } from "@/lib/state/system-state";
import { shortReason } from "@/lib/runner/run-cycle";
import { LIVE, system } from "./context";
import { cleanShadowDays, heartbeatSince, parseAdminInput, readDelivered, trialEvidence, type AdminInput } from "./evidence";
import { activeAuthorizations, deployGate, FOLLOW_SWITCHES, followGate, modeGate, MODES, type FollowSwitch, type GateEvidence, type Mode } from "./gates";

// 发起人在服务器上用的管理命令（由 scripts/runner/set-mode.sh、set-follow.sh、set-pause.sh、deploy.sh 以 runner 用户调用）。
// 核对记录（evidence.json）和 origin/main 上的授权清单由外层脚本以 root 读出后从标准输入传进来（evidence.ts#parseAdminInput）；
// 这里不读密钥文件，也不读发布目录里的授权清单副本，不打印任何连接串或密钥。
const PRODUCED_BY = "foundation.operator";
const ROOT = process.cwd();
const NO_AUTH = { "P16-1": false, "P16-2": false, "P16-3": false, "P16-4": false };

async function stdinInput(): Promise<AdminInput> {
  if (process.stdin.isTTY) return { attest: {}, authorizationsMain: null };
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return parseAdminInput(Buffer.concat(chunks).toString("utf8"));
}

async function evidence(opts: { isolationOk: boolean; input: AdminInput }): Promise<GateEvidence> {
  const now = new Date();
  const fromDb = await system(async (db) => {
    const state = await loadState(db, LIVE, PRODUCED_BY);
    return {
      mode: state.mode as Mode,
      // 最近 2 小时里有一次成功的心跳任务（只读记录，不在这里发心跳，第四次审查 F7）。
      heartbeatGreen: await heartbeatSince(db, LIVE, new Date(now.getTime() - 2 * 3600_000)),
      shadowDays: await cleanShadowDays(db, LIVE, now),
      trial: await trialEvidence(db, LIVE),
    };
  });
  // 授权只认外层脚本刚从 origin/main 取到的那一份；没取到就当作没有授权（AGENTS.md 第 5 节，第四次审查 F2）。
  const auth = opts.input.authorizationsMain === null ? NO_AUTH : activeAuthorizations(opts.input.authorizationsMain, easternDate(now));
  const attest = opts.input.attest;
  return {
    currentMode: fromDb.mode,
    delivered: readDelivered(join(ROOT, "e2e/acceptance/delivered")),
    productionMigrated: !!process.env.RUNNER_REVISION && attest.migration === process.env.RUNNER_REVISION,
    heartbeatGreen: fromDb.heartbeatGreen,
    cleanShadowDays: fromDb.shadowDays,
    isolationPassed: opts.isolationOk,
    tradeKeysPresent: !!process.env.BINANCE_TRADE_KEY && !!process.env.BINANCE_TRADE_SECRET,
    authorizations: auth,
    attestations: attest,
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
  if (cmd === "deploy-check") {
    // deploy.sh 启动 runner 之前：交付与这次提交的迁移收据（gates.ts#deployGate）。arg 是要部署的提交号，必须就是 RUNNER_REVISION。
    if (!/^[0-9a-f]{40}$/.test(arg ?? "") || arg !== process.env.RUNNER_REVISION) return refuse(["部署的提交号和 RUNNER_REVISION 不一致"]);
    const e = await evidence({ isolationOk, input: await stdinInput() });
    const unmet = deployGate(e);
    if (unmet.length) return refuse(unmet);
    console.log("可以启动 runner（以 watch）");
    return 0;
  }
  if (cmd === "heartbeat-since") {
    // deploy.sh 启动之后等心跳变绿：arg 之后有一次成功的心跳任务就退出 0，否则退出 3。
    const since = new Date(arg ?? "");
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(arg ?? "") || Number.isNaN(since.getTime())) return refuse(["时间要写成 YYYY-MM-DDTHH:MM:SSZ"]);
    const green = await system((db) => heartbeatSince(db, LIVE, since), { readOnly: true });
    if (!green) return refuse([`${arg} 之后还没有成功的心跳`]);
    console.log("心跳已变绿");
    return 0;
  }
  if (cmd === "set-mode") {
    if (!MODES.includes(arg as Mode)) return refuse([`模式只能是 ${MODES.join("、")}`]);
    const e = await evidence({ isolationOk, input: await stdinInput() });
    const unmet = modeGate(arg as Mode, e);
    if (unmet.length) return refuse(unmet);
    const r = await system((db) => transition(db, { kind: "mode", scope: LIVE, to: arg as Mode, actor: "operator", reason, producedBy: PRODUCED_BY, now: new Date() }));
    if (!r.ok) return refuse([r.reason]);
    console.log(`模式：${e.currentMode} → ${r.state.mode}`);
    return 0;
  }
  if (cmd === "set-follow") {
    if (!FOLLOW_SWITCHES.includes(arg as FollowSwitch)) return refuse([`跟投开关只能是 ${FOLLOW_SWITCHES.join("、")}`]);
    const e = await evidence({ isolationOk, input: await stdinInput() });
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
    const e = await evidence({ isolationOk: false, input: await stdinInput() });
    const s = await system((db) => loadState(db, LIVE, PRODUCED_BY));
    console.log(JSON.stringify({ mode: s.mode, pause: s.pauseLevel, follow: s.followSwitch, revision: process.env.RUNNER_REVISION ?? null, heartbeatGreen: e.heartbeatGreen, cleanShadowDays: e.cleanShadowDays, trial: e.trial }, null, 2));
    return 0;
  }
  console.error("用法：admin.ts deploy-check <提交号> | heartbeat-since <时间> | set-mode <watch|shadow|trial|live> [理由] | set-follow <off|test|on> [理由] | set-pause <buy|all> <理由> | status");
  return 2;
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (error: unknown) => {
    console.error(`失败：${shortReason(error)}`);
    process.exit(1);
  },
);
