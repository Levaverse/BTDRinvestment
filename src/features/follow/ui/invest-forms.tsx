"use client";

import { useId, useRef, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Muted } from "@/components/ui/page";
import { Select } from "@/components/ui/select";
import { text } from "@/lib/ui/labels";
import { PrivyProvider, useSignTypedData } from "@privy-io/react-auth";
import { redeemTypedData } from "@/lib/follow/eip712";
import { prepareRedeem, signRedeemMock, type SignedRedeem } from "../sign-action";
import { actionAuthFor } from "./action-auth";

// 跟投页上的两个提交：登记跟投（W-35）和赎回（W-37）。页面上只做防连点和即时格式提示，校验都在接口里。

const AMOUNT = /^\d+(\.\d{1,2})?$/;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

/** 验证器动态码（只在 Privy 登录时显示）：填了用验证器，不填用通行密钥。 */
function CodeInput({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const id = useId();
  return (
    <div className="flex flex-col gap-1">
      <Label htmlFor={id}>{text("sell.code")}</Label>
      <Input id={id} inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={value} onChange={(e) => onChange(e.target.value.trim())} />
    </div>
  );
}

async function reasonOf(res: Response): Promise<string> {
  try {
    const body = (await res.json()) as { reason?: unknown };
    return typeof body.reason === "string" ? body.reason : String(res.status);
  } catch {
    return String(res.status);
  }
}

export function ClaimForm({ chains, showCode }: { chains: Array<{ chainId: number; name: string }>; showCode: boolean }) {
  const [code, setCode] = useState("");
  const router = useRouter();
  const ids = { chain: useId(), amount: useId(), payout: useId() };
  const [chainId, setChainId] = useState(String(chains[0]?.chainId ?? ""));
  const [amount, setAmount] = useState("");
  const [payout, setPayout] = useState("");
  const [error, setError] = useState<string | null>(null);
  const sending = useRef(false);
  const [busy, setBusy] = useState(false);
  const ready = chainId !== "" && AMOUNT.test(amount) && Number(amount) > 0 && ADDRESS.test(payout);

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!ready || sending.current) return;
    sending.current = true;
    setBusy(true);
    setError(null);
    try {
      const auth = await actionAuthFor("follow-claim", code);
      if (!auth.ok) {
        setError(auth.reason);
        return;
      }
      setCode("");
      const res = await fetch("/api/follow/claims", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ chainId: Number(chainId), amount, payoutAddress: payout, actionAuth: auth.actionAuth }),
      });
      if (res.status === 201) {
        setAmount("");
        router.refresh();
      } else {
        setError(await reasonOf(res));
      }
    } catch {
      setError("network");
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} className="flex flex-col gap-3">
      <div className="flex flex-col gap-1">
        <Label htmlFor={ids.chain}>{text("invest.chain")}</Label>
        <Select id={ids.chain} value={chainId} onChange={(e) => setChainId(e.target.value)}>
          {chains.map((c) => (
            <option key={c.chainId} value={String(c.chainId)}>
              {c.name}
            </option>
          ))}
        </Select>
      </div>
      <div className="flex flex-col gap-1">
        <Label htmlFor={ids.amount}>{text("invest.amount")}</Label>
        <Input id={ids.amount} inputMode="decimal" autoComplete="off" value={amount} onChange={(e) => setAmount(e.target.value.trim())} />
      </div>
      <div className="flex flex-col gap-1">
        <Label htmlFor={ids.payout}>{text("invest.payoutAddress")}</Label>
        <Input id={ids.payout} autoComplete="off" spellCheck={false} value={payout} onChange={(e) => setPayout(e.target.value.trim())} />
      </div>
      {showCode ? <CodeInput value={code} onChange={setCode} /> : null}
      <Button type="submit" disabled={!ready || busy}>
        {text("invest.claim")}
      </Button>
      {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
    </form>
  );
}

type RedeemState = { step: "idle" } | { step: "confirm" } | { step: "sending" } | { step: "accepted" } | { step: "processing" } | { step: "error"; reason: string };

type Signer = () => Promise<SignedRedeem>;

/** 赎回签名：Mock 登录由服务端用公开测试私钥代签；Privy 登录用他的 Privy 签名专用钱包在浏览器里签（plan 2.9"签名"）。 */
export function RedeemPanel({ privyAppId }: { privyAppId?: string | null }) {
  if (!privyAppId) return <RedeemFlow sign={signRedeemMock} showCode={false} />;
  return (
    <PrivyProvider appId={privyAppId} config={{ loginMethods: ["email"], embeddedWallets: { ethereum: { createOnLogin: "all-users" } } }}>
      <PrivyRedeem />
    </PrivyProvider>
  );
}

function PrivyRedeem() {
  const { signTypedData } = useSignTypedData();
  const sign: Signer = async () => {
    const prepared = await prepareRedeem();
    if (!prepared.ok) return prepared;
    const typed = redeemTypedData(prepared.chainId, prepared.message);
    const { signature } = await signTypedData(
      { domain: typed.domain, types: { Redeem: [...typed.types.Redeem] }, primaryType: typed.primaryType, message: typed.message },
      { address: prepared.message.signer },
    );
    return { ok: true, body: { chainId: prepared.chainId, message: prepared.message, signature } };
  };
  return <RedeemFlow sign={sign} showCode />;
}

function RedeemFlow({ sign, showCode }: { sign: Signer; showCode: boolean }) {
  const [code, setCode] = useState("");
  const [state, setState] = useState<RedeemState>({ step: "idle" });
  const sending = useRef(false);

  async function confirm() {
    if (sending.current) return;
    sending.current = true;
    setState({ step: "sending" });
    try {
      // 先做本次操作认证，再签名：签名时间离提交越近越好（超过 5 分钟会被拒）。
      const auth = await actionAuthFor("follow-redeem", code);
      if (!auth.ok) {
        setState({ step: "error", reason: auth.reason });
        return;
      }
      setCode("");
      const signed = await sign();
      if (!signed.ok) {
        setState({ step: "error", reason: signed.reason });
        return;
      }
      const res = await fetch("/api/follow/redemptions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...signed.body, actionAuth: auth.actionAuth }) });
      if (res.status === 201) setState({ step: "accepted" });
      else if (res.status === 409) setState({ step: "processing" });
      else setState({ step: "error", reason: await reasonOf(res) });
    } catch {
      setState({ step: "error", reason: "network" });
    } finally {
      sending.current = false;
    }
  }

  if (state.step === "accepted") return <p className="font-medium">{text("invest.accepted")}</p>;
  if (state.step === "processing") return <p className="font-medium">{text("invest.processing")}</p>;
  if (state.step === "idle") {
    return (
      <Button variant="outline" onClick={() => setState({ step: "confirm" })}>
        {text("invest.redeem")}
      </Button>
    );
  }
  return (
    <div className="flex flex-col gap-3">
      <Muted>{text("invest.confirmHint")}</Muted>
      {showCode ? <CodeInput value={code} onChange={setCode} /> : null}
      <div className="flex flex-wrap gap-2">
        <Button variant="destructive" disabled={state.step === "sending"} onClick={confirm}>
          {text("invest.confirmRedeem")}
        </Button>
      </div>
      {state.step === "error" ? <p role="alert" className="text-sm text-destructive">{state.reason}</p> : null}
    </div>
  );
}
