"use client";

import { useRouter } from "next/navigation";
import { createContext, useContext, useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import { text, type LabelKey } from "@/lib/ui/labels";
import { txUse, type Occupied } from "../tx-use";
import styles from "./code.module.css";

// 控制台的提交表单：都经 W-36 POST /api/commands（application/json，成功 202）写一条指令，成功后刷新页面，
// 由服务端从数据库读出这条指令的状态显示"已提交，等待核验"（docs/decisions/console.md C1）。
// 这里只做页面上的即时校验（格式、超过持仓、没填码不能提交）和防连点；真正的校验在服务端（src/features/console/submit.ts）。
export const COMMANDS_URL = "/api/commands";
const CODE = /^\d{6}$/;

type Body = { kind: string; target: string | null; payload?: Record<string, string>; code?: string };

/** 服务端拒绝原因（{"reason": "..."}）对应的提示。只给原因代码，不回显内容和动态码。 */
const REJECTION_TEXT: Record<string, string> = {
  "code-format": "动态码要填 6 位数字。",
  "proposal-invalid": "这条建议已失效，不能再处理。",
  "proposal-no-floor": "这条建议没有价格下限，不能确认。",
  "floor-changed": "报价变了，价格下限已更新，请看过新的价格下限再确认。",
  "pause-changed": "暂停原因或红线有变化，页面已刷新，请看过最新的内容再恢复。",
  "no-state-row": "系统状态读不出，不能恢复。",
  "pause-pending": "有一条暂停指令还在等后台处理，处理完再恢复。",
  "snapshot-unstable": "数据正在更新，没有提交，请稍后再试。",
  "tx-in-flight": "这个交易编号已经提交过，正在等待核对，请等结果。",
  "too-many-requests": "提交太频繁，请过一分钟再试。",
  "exceeds-position": text("manualSell.tooMany"),
  "no-confirm-quote": "后台还没有确认报价，暂时不能确认卖出，请稍后再试。",
  "quote-stale": "报价超过 2 分钟，请稍后再试。",
  "quote-future": "报价时间不对，请稍后再试。",
  "follower-has-claims": "这位跟投人已经登记过跟投或已有本金，不能撤销批准。",
  "follower-not-approved": "这位跟投人不在批准名单里。",
  "follower-mismatch": "撤销对象和名单里的记录对不上，页面已刷新，请看过最新的名单再操作。",
  "not-a-candidate": "所选交易不是这条登记的候选转账。",
  "bad-tx-hash": "交易编号格式不对。",
  "claim-unavailable": "这条登记现在不能指定归属。",
  "account-format": text("followers.badFormat"),
  "tx-already-used": "这个交易编号已经出现在付款历史里，不能再提交。",
  "payout-not-found": "找不到这张付款单。",
  "payout-changed": "这张付款单的状态或版本变了，页面已刷新，请看过最新的再操作。",
  "address-format": "地址格式不对。",
  "run-not-active": "这次测试运行已经结束，不能再提交。",
  forbidden: text("login.denied"),
  unauthenticated: "登录已失效，请重新登录。",
  // 网络出错时不知道服务端收没收到（审查 r4 F1"读不出不诱导重复"）：请先刷新看提交记录；付款凭证重复提交会被查重挡下，不会重复付款。
  network: "网络出错，不确定有没有提交成功。请刷新页面，看过提交记录再决定要不要重新提交。",
};
export const rejectionText = (reason: unknown): string =>
  reason === "network" ? (REJECTION_TEXT.network ?? "") : `没有提交：${(typeof reason === "string" && REJECTION_TEXT[reason]) || "内容不完整或格式不对。"}`;

/**
 * 发一条指令。同一个表单在请求返回之前不会再发第二条（连点只算一次）；成功之后也不再发，直到调用方 rearm（例如改了动态码）。
 * 成功时刷新服务端渲染的页面（指令状态从数据库读）。
 */
function useCommand() {
  const router = useRouter();
  const locked = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const send = async (body: Body): Promise<boolean> => {
    if (locked.current) return false;
    locked.current = true;
    setBusy(true);
    setError(null);
    let ok = false;
    try {
      const res = await fetch(COMMANDS_URL, {
        method: "POST",
        headers: { "content-type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({ kind: body.kind, target: body.target, payload: body.payload ?? {}, ...(body.code !== undefined ? { code: body.code } : {}) }),
      });
      if (res.status === 202) {
        ok = true;
        router.refresh();
      } else {
        const j = (await res.json().catch(() => null)) as { reason?: unknown } | null;
        setError(rejectionText(j?.reason));
        // 对象的状态和页面上看到的不一样了：刷新页面，让发起人看到最新的再决定。
        if (res.status === 409) router.refresh();
      }
    } catch {
      setError(rejectionText("network"));
    } finally {
      setBusy(false);
      if (!ok) locked.current = false;
    }
    return ok;
  };
  return { send, busy, error, rearm: () => (locked.current = false) };
}

function Rejected({ error }: { error: string | null }) {
  return error ? (
    <p role="alert" className="text-destructive">
      {error}
    </p>
  ) : null;
}

/** 动态码输入框：显示成圆点，截图、录屏里看不到码（docs/decisions/console.md C12 F5）；角色仍是 textbox，不用 type="password"。 */
function CodeField({ labelKey, value, onChange }: { labelKey: LabelKey; value: string; onChange: (v: string) => void }) {
  const id = useId();
  return (
    <div className="flex flex-col gap-1">
      <Label htmlFor={id}>{text(labelKey)}</Label>
      <Input id={id} name="code" inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={value} onChange={(e) => onChange(e.target.value.trim())} className={styles.masked} />
    </div>
  );
}

function TextField({ label, name, value, onChange, placeholder }: { label: string; name: string; value: string; onChange: (v: string) => void; placeholder?: string }) {
  const id = useId();
  return (
    <div className="flex flex-col gap-1">
      <Label htmlFor={id}>{label}</Label>
      <Input id={id} name={name} autoComplete="off" spellCheck={false} placeholder={placeholder} value={value} onChange={(e) => onChange(e.target.value.trim())} />
    </div>
  );
}

/** 动态码输入：不论提交成功还是被拒都清空（调用方在 send 之后调第三个函数）；改码时重新允许提交（上一次成功后锁住，防止同一个码再发一次）。 */
function useCode(rearm: () => void): [string, (v: string) => void, () => void] {
  const [code, setCode] = useState("");
  return [
    code,
    (v: string) => {
      rearm();
      setCode(v);
    },
    () => setCode(""),
  ];
}

const submitWith = (fn: () => void) => (e: FormEvent<HTMLFormElement>) => {
  e.preventDefault();
  fn();
};

// ---------- 卖出确认页 ----------
/** seenFloor：建议没有价格下限时，页面按确认报价列出的候选下限；随提交带回，服务端核对没变才算确认。 */
export function ApproveSellForm({ proposalId, seenFloor }: { proposalId: string; seenFloor?: string }) {
  const cmd = useCommand();
  const [code, setCode, clear] = useCode(cmd.rearm);
  const go = () => {
    if (!CODE.test(code)) return;
    void cmd.send({ kind: "sell", target: proposalId, payload: { proposalId, ...(seenFloor ? { priceFloor: seenFloor } : {}) }, code }).then(clear);
  };
  return (
    <form onSubmit={submitWith(go)} className="flex flex-col gap-3">
      <CodeField labelKey="sell.code" value={code} onChange={setCode} />
      <Rejected error={cmd.error} />
      <Button type="submit" disabled={!CODE.test(code) || cmd.busy}>
        {text("sell.approve")}
      </Button>
    </form>
  );
}

/** 不要动态码的指令（稍后、拒绝、暂停全部交易，W-36 免码指令）。 */
export function NoCodeButton({ kind, target, labelKey, variant = "outline" }: { kind: "later" | "reject" | "pause"; target: string | null; labelKey: LabelKey; variant?: "outline" | "ghost" | "destructive" }) {
  const cmd = useCommand();
  return (
    <div className="flex flex-col gap-2">
      <Button type="button" variant={variant} disabled={cmd.busy} onClick={() => void cmd.send({ kind, target, payload: target ? { proposalId: target } : {} })}>
        {text(labelKey)}
      </Button>
      <Rejected error={cmd.error} />
    </div>
  );
}

// ---------- 主动卖出 ----------
/** floor：页面上展示的价格下限（按确认报价算），随提交带回；服务端这一刻的下限低于它就 409、刷新页面（审查 r1 F2）。 */
export function ManualSellForm({ positions, reference, floor }: { positions: Array<{ tier: string; label: string; shares: string }>; reference: string | null; floor: string | null }) {
  const cmd = useCommand();
  const [tier, setTier] = useState(positions[0]?.tier ?? "");
  const [shares, setShares] = useState("");
  const [code, setCode, clear] = useCode(cmd.rearm);
  const tierId = useId();
  const sharesId = useId();
  const held = Number(positions.find((p) => p.tier === tier)?.shares ?? "0");
  const n = Number(shares);
  const valid = shares !== "" && Number.isFinite(n) && n > 0;
  const tooMany = valid && n > held;
  const ready = valid && !tooMany && CODE.test(code) && tier !== "" && reference !== null && floor !== null && !cmd.busy;
  const go = () => {
    if (!ready || floor === null) return;
    void cmd.send({ kind: "manual-sell", target: null, payload: { tier, shares, priceFloor: floor }, code }).then(clear);
  };
  return (
    <form onSubmit={submitWith(go)} className="flex flex-col gap-3">
      <div className="flex flex-col gap-1">
        <Label htmlFor={tierId}>{text("manualSell.tier")}</Label>
        <Select
          id={tierId}
          name="tier"
          value={tier}
          onChange={(e) => {
            cmd.rearm();
            setTier(e.target.value);
          }}
        >
          {positions.map((p) => (
            <option key={p.tier} value={p.tier}>
              {p.label}（{p.tier}，持仓 {p.shares} 股）
            </option>
          ))}
        </Select>
      </div>
      <div className="flex flex-col gap-1">
        <Label htmlFor={sharesId}>{text("manualSell.shares")}</Label>
        <Input
          id={sharesId}
          name="shares"
          type="number"
          min={1}
          step={1}
          inputMode="numeric"
          value={shares}
          onChange={(e) => {
            cmd.rearm();
            setShares(e.target.value);
          }}
        />
      </div>
      {tooMany ? (
        <p role="alert" className="text-destructive">
          {text("manualSell.tooMany")}
        </p>
      ) : null}
      {reference === null || floor === null ? <p className="text-sm text-muted-foreground">后台还没有两分钟内的确认报价，确认时价格定不下来，暂时不能提交主动卖出，请稍后再试。</p> : null}
      <CodeField labelKey="sell.code" value={code} onChange={setCode} />
      <Rejected error={cmd.error} />
      <Button type="submit" disabled={!ready}>
        {text("manualSell.submit")}
      </Button>
    </form>
  );
}

// ---------- 暂停与恢复 ----------
export function ResumeForm({ pauseSnapshot }: { pauseSnapshot: string }) {
  const cmd = useCommand();
  const [code, setCode, clear] = useCode(cmd.rearm);
  const go = () => {
    if (!CODE.test(code)) return;
    void cmd.send({ kind: "resume", target: null, payload: { pauseSnapshot }, code }).then(clear);
  };
  return (
    <form onSubmit={submitWith(go)} className="flex flex-col gap-3">
      <CodeField labelKey="controls.code" value={code} onChange={setCode} />
      <Rejected error={cmd.error} />
      <Button type="submit" variant="outline" disabled={!CODE.test(code) || cmd.busy}>
        {text("controls.resume")}
      </Button>
    </form>
  );
}

// ---------- 跟投人页 ----------
// 一页上有好几项要动态码的操作。开始填某一项后，别的项的动态码框收起，免得把码填进别的操作；页面重新打开后都展开。
const ActiveContext = createContext<{ active: string | null; setActive: (id: string | null) => void }>({ active: null, setActive: () => {} });

export function ActiveForms({ children }: { children: ReactNode }) {
  const [active, setActive] = useState<string | null>(null);
  return <ActiveContext.Provider value={{ active, setActive }}>{children}</ActiveContext.Provider>;
}

function useActive(id: string) {
  const { active, setActive } = useContext(ActiveContext);
  return { open: active === null || active === id, activate: () => setActive(id) };
}

function FollowerCommandForm({
  id,
  kind,
  target,
  payload,
  ready,
  submitKey,
  onDone,
  children,
}: {
  id: string;
  kind: string;
  target: string | null;
  payload: Record<string, string>;
  ready: boolean;
  submitKey: LabelKey;
  onDone?: () => void;
  children?: ReactNode;
}) {
  const cmd = useCommand();
  const [code, setCode, clear] = useCode(cmd.rearm);
  const { open, activate } = useActive(id);
  const can = open && CODE.test(code) && ready && !cmd.busy;
  const go = () => {
    if (!can) return;
    void cmd.send({ kind, target, payload, code }).then((ok) => {
      clear();
      if (ok) onDone?.();
    });
  };
  return (
    <form onSubmit={submitWith(go)} onChange={activate} onFocus={activate} className="flex flex-col gap-2">
      {children}
      {open ? (
        <CodeField labelKey="followers.code" value={code} onChange={setCode} />
      ) : (
        <Button type="button" variant="ghost" size="sm" onClick={activate}>
          改为处理这一项
        </Button>
      )}
      <Rejected error={cmd.error} />
      <Button type="submit" variant="outline" disabled={!can}>
        {text(submitKey)}
      </Button>
    </form>
  );
}

const PRIVY_ID = /^did:privy:[a-z0-9]{25}$/;

export function ApproveFollowerForm() {
  const [account, setAccount] = useState("");
  const accountId = useId();
  const bad = account !== "" && !PRIVY_ID.test(account);
  return (
    <FollowerCommandForm id="approve" kind="approve-follower" target={account} payload={{ privyUserId: account }} ready={PRIVY_ID.test(account)} submitKey="followers.approve">
      <div className="flex flex-col gap-1">
        <Label htmlFor={accountId}>{text("followers.account")}</Label>
        <Input id={accountId} name="privyUserId" autoComplete="off" spellCheck={false} placeholder="did:privy:…" value={account} onChange={(e) => setAccount(e.target.value.trim())} />
      </div>
      {bad ? (
        <p role="alert" className="text-destructive">
          {text("followers.badFormat")}
        </p>
      ) : null}
    </FollowerCommandForm>
  );
}

// 撤销批准只带跟投人编号（审查 r4 F4）：Privy 账号编号由服务端从已校验的跟投人记录生成，不从页面带。
export function RevokeFollowerForm({ followerId }: { followerId: string }) {
  return <FollowerCommandForm id={`revoke-${followerId}`} kind="revoke-follower" target={followerId} payload={{ followerId }} ready submitKey="followers.revoke" />;
}

const TX = /^0x[0-9a-fA-F]{64}$/;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

export function AssignTransferForm({ claimId, candidates }: { claimId: string; candidates: Array<{ txHash: string; text: string }> }) {
  const [tx, setTx] = useState("");
  const name = useId();
  // 有候选时只能选候选；没有候选时按交易编号指定（W-31 assignmentPath，G2-g2-01）。
  return (
    <FollowerCommandForm id={`assign-${claimId}`} kind="assign-transfer" target={claimId} payload={{ claimId, txHash: tx }} ready={TX.test(tx)} submitKey="followers.assign">
      {candidates.length > 0 ? (
        <fieldset className="flex flex-col gap-1">
          <legend className="text-sm font-medium">候选的链上转账</legend>
          {candidates.map((c) => {
            const id = `${name}-${c.txHash}`;
            return (
              <div key={c.txHash} className="flex items-start gap-2">
                <input id={id} type="radio" name="txHash" value={c.txHash} checked={tx === c.txHash} onChange={() => setTx(c.txHash)} className="mt-1" />
                <label htmlFor={id} className="flex min-w-0 flex-col text-sm">
                  <span className="break-all font-mono">{c.txHash}</span>
                  <span className="text-muted-foreground">{c.text}</span>
                </label>
              </div>
            );
          })}
        </fieldset>
      ) : (
        <TextField label="没有候选转账，填这笔转账的交易编号" name="txHash" value={tx} placeholder="0x…" onChange={setTx} />
      )}
    </FollowerCommandForm>
  );
}

export function MovedInForm({ claimId }: { claimId: string }) {
  const [tx, setTx] = useState("");
  return (
    <FollowerCommandForm id={`moved-${claimId}`} kind="moved-in" target={claimId} payload={{ claimId, binanceTxId: tx }} ready={tx !== ""} submitKey="followers.movedIn">
      <TextField label={text("followers.binanceTx")} name="binanceTxId" value={tx} onChange={setTx} />
    </FollowerCommandForm>
  );
}

export function EndFollowForm({ affected }: { affected: number }) {
  const [shown, setShown] = useState(false);
  const { activate } = useActive("end");
  return (
    <div className="flex flex-col gap-3">
      {!shown ? (
        <Button
          type="button"
          variant="destructive"
          onClick={() => {
            activate();
            setShown(true);
          }}
        >
          {text("followers.end")}
        </Button>
      ) : null}
      {shown ? (
        <>
          <p>受影响的跟投人：{affected} 位</p>
          <p className="font-medium">{text("followers.endWarning")}</p>
          <FollowerCommandForm id="end" kind="end-follow" target={null} payload={{}} ready submitKey="followers.end" />
        </>
      ) : null}
    </div>
  );
}

// ---------- 付款单 ----------
export function MarkPaidForm({ payoutId, chainId, occupied }: { payoutId: string; chainId: number; occupied: Occupied }) {
  const cmd = useCommand();
  const [tx, setTx] = useState("");
  const [code, setCode, clear] = useCode(cmd.rearm);
  const [error, setError] = useState<string | null>(null);
  const go = () => {
    if (!TX.test(tx) || !CODE.test(code)) return;
    // 已经出现在付款历史里的交易编号，页面直接拒绝，不写指令（plan 4.6 console:payout-mark）；服务端再拦一次。
    const use = txUse(chainId, tx, occupied);
    if (use !== "free") {
      setError(rejectionText(use === "used" ? "tx-already-used" : "tx-in-flight"));
      clear();
      return;
    }
    void cmd.send({ kind: "payout-proof", target: payoutId, payload: { payoutId, txHash: tx }, code }).then(clear);
  };
  return (
    <form onSubmit={submitWith(go)} className="flex flex-col gap-2">
      <TextField
        label={text("payouts.txid")}
        name="txHash"
        value={tx}
        placeholder="0x…"
        onChange={(v) => {
          cmd.rearm();
          setTx(v);
          setError(null);
        }}
      />
      <Rejected error={error ?? cmd.error} />
      <CodeField labelKey="payouts.code" value={code} onChange={setCode} />
      <Button type="submit" variant="outline" disabled={!TX.test(tx) || !CODE.test(code) || cmd.busy}>
        {text("payouts.markPaid")}
      </Button>
    </form>
  );
}

export function ReaddressForm({ payoutId }: { payoutId: string }) {
  const cmd = useCommand();
  const [address, setAddress] = useState("");
  const [code, setCode, clear] = useCode(cmd.rearm);
  const go = () => {
    if (!ADDRESS.test(address) || !CODE.test(code)) return;
    void cmd.send({ kind: "payout-readdress", target: payoutId, payload: { payoutId, newAddress: address }, code }).then(clear);
  };
  return (
    <form onSubmit={submitWith(go)} className="flex flex-col gap-2">
      <TextField label="新收款地址" name="newAddress" value={address} placeholder="0x…" onChange={setAddress} />
      <CodeField labelKey="payouts.code" value={code} onChange={setCode} />
      <Rejected error={cmd.error} />
      <Button type="submit" variant="outline" disabled={!ADDRESS.test(address) || !CODE.test(code) || cmd.busy}>
        {text("payouts.readdress")}
      </Button>
    </form>
  );
}

export function SettleForm({ payoutId }: { payoutId: string }) {
  const cmd = useCommand();
  const reasonId = useId();
  const [reason, setReason] = useState("");
  const [code, setCode, clear] = useCode(cmd.rearm);
  const go = () => {
    if (reason.trim() === "" || !CODE.test(code)) return;
    void cmd.send({ kind: "settle-manually", target: payoutId, payload: { payoutId, reason: reason.trim() }, code }).then(clear);
  };
  return (
    <form onSubmit={submitWith(go)} className="flex flex-col gap-2">
      {/* plan 2.9"写明原因"：由发起人自己写，不预填（C7）。 */}
      <div className="flex flex-col gap-1">
        <Label htmlFor={reasonId}>{text("payouts.settleReason")}</Label>
        <Input id={reasonId} name="reason" autoComplete="off" maxLength={200} value={reason} onChange={(e) => setReason(e.target.value)} />
      </div>
      <CodeField labelKey="payouts.code" value={code} onChange={setCode} />
      <Rejected error={cmd.error} />
      <Button type="submit" variant="outline" disabled={reason.trim() === "" || !CODE.test(code) || cmd.busy}>
        {text("payouts.settleManually")}
      </Button>
    </form>
  );
}
