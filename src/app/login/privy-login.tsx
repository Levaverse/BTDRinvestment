"use client";

import { PrivyProvider, usePrivy } from "@privy-io/react-auth";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { Button } from "@/components/ui/button";

// 生产与 manual-test 用 Privy 邮箱验证码登录：拿到访问令牌后交给服务端核验，服务端写 HttpOnly Cookie。
function Inner({ label }: { label: string }) {
  const { ready, authenticated, login, getAccessToken } = usePrivy();
  const router = useRouter();
  const [state, setState] = useState<"idle" | "busy" | "failed" | "closed">("idle");

  async function finish() {
    setState("busy");
    const token = await getAccessToken();
    const response = await fetch("/api/auth/privy", { method: "POST", headers: { authorization: `Bearer ${token ?? ""}` } });
    if (response.ok) router.push("/");
    else setState(response.status === 423 ? "closed" : "failed");
  }

  return (
    <div className="flex flex-col gap-2">
      <Button disabled={!ready || state === "busy"} onClick={() => (authenticated ? void finish() : login())}>
        {label}
      </Button>
      {authenticated && state === "idle" ? (
        <Button variant="outline" onClick={() => void finish()}>
          继续
        </Button>
      ) : null}
      {state === "failed" ? <p className="text-destructive">登录没有通过核验。</p> : null}
      {state === "closed" ? <p className="text-destructive">暂停注册</p> : null}
    </div>
  );
}

export function PrivyLogin({ appId, label }: { appId: string; label: string }) {
  return (
    <PrivyProvider appId={appId} config={{ loginMethods: ["email"], embeddedWallets: { ethereum: { createOnLogin: "all-users" } } }}>
      <Inner label={label} />
    </PrivyProvider>
  );
}
