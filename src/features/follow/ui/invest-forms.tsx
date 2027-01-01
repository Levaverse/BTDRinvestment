"use client";

import { useId, useRef, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Muted } from "@/components/ui/page";
import { Select } from "@/components/ui/select";
import { text } from "@/lib/ui/labels";
import { signRedeemMock } from "../sign-action";

// 跟投页上的两个提交：登记跟投（W-35）和赎回（W-37）。页面上只做防连点和即时格式提示，校验都在接口里。

const AMOUNT = /^\d+(\.\d{1,2})?$/;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

async function reasonOf(res: Response): Promise<string> {
  try {
    const body = (await res.json()) as { reason?: unknown };
    return typeof body.reason === "string" ? body.reason : String(res.status);
  } catch {
    return String(res.status);
  }
}

export function ClaimForm({ chains }: { chains: Array<{ chainId: number; name: string }> }) {
  const router = useRouter();
  const ids = { chain: useId(), amount: useId(), payout: useId() };
  const [chainId, setChainId] = useState(String(chains[0]?.chainId ?? ""));
  const [amount, setAmount] = useState("");
  const [payout, setPayout] = useState("");
  const [error, setError] = useState<string | null>(null);
  const sending = useRef(false);
  const ready = chainId !== "" && AMOUNT.test(amount) && Number(amount) > 0 && ADDRESS.test(payout);

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!ready || sending.current) return;
    sending.current = true;
    setError(null);
    try {
      const res = await fetch("/api/follow/claims", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ chainId: Number(chainId), amount, payoutAddress: payout }),
      });
      if (res.status === 201) {
        setAmount("");
        router.refresh();
      } else {
        setError(await reasonOf(res));
      }
    } finally {
      sending.current = false;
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
      <Button type="submit" disabled={!ready}>
        {text("invest.claim")}
      </Button>
      {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
    </form>
  );
}

type RedeemState = { step: "idle" } | { step: "confirm" } | { step: "sending" } | { step: "accepted" } | { step: "processing" } | { step: "error"; reason: string };

export function RedeemPanel() {
  const [state, setState] = useState<RedeemState>({ step: "idle" });
  const sending = useRef(false);

  async function confirm() {
    if (sending.current) return;
    sending.current = true;
    setState({ step: "sending" });
    try {
      const signed = await signRedeemMock();
      if (!signed.ok) {
        setState({ step: "error", reason: signed.reason });
        return;
      }
      const res = await fetch("/api/follow/redemptions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(signed.body) });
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
      <div className="flex flex-wrap gap-2">
        <Button variant="destructive" disabled={state.step === "sending"} onClick={confirm}>
          {text("invest.confirmRedeem")}
        </Button>
      </div>
      {state.step === "error" ? <p role="alert" className="text-sm text-destructive">{state.reason}</p> : null}
    </div>
  );
}
