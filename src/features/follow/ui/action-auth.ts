// 本次操作认证的浏览器一半（plan 1.2"登记跟投、赎回签名还要通行密钥或验证器"）：向 /api/follow/auth 要一条挑战，
// 默认用通行密钥；填了动态码就用验证器。Mock 登录时挑战里带 mockProof（服务端代做认证器）。核验都在服务端。

export type ActionAuth = { challengeId: string; method: "passkey" | "totp"; credential?: unknown; code?: string };
export type ActionAuthResult = { ok: true; actionAuth: ActionAuth } | { ok: false; reason: string };

type Descriptor = { id: string; type: string; transports?: string[] };
type Options = { challenge: string; rp_id?: string; rpId?: string; allow_credentials?: Descriptor[]; allowCredentials?: Descriptor[]; timeout?: number; user_verification?: string };
type Challenge = { challengeId: string; method: "passkey" | "totp"; options: Options | null; mockProof?: { method: "passkey" | "totp"; credential?: unknown; code?: string } };

const fromB64url = (x: string) => Uint8Array.from(atob(x.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
const toB64url = (x: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(x))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

async function passkeyAssertion(options: Options) {
  const got = (await navigator.credentials.get({
    publicKey: {
      challenge: fromB64url(options.challenge),
      rpId: options.rp_id ?? options.rpId,
      allowCredentials: (options.allow_credentials ?? options.allowCredentials ?? []).map((c) => ({ id: fromB64url(c.id), type: "public-key" as const, transports: c.transports as AuthenticatorTransport[] | undefined })),
      timeout: options.timeout,
      userVerification: (options.user_verification as UserVerificationRequirement | undefined) ?? "required",
    },
  })) as PublicKeyCredential | null;
  if (!got) return null;
  const response = got.response as AuthenticatorAssertionResponse;
  return {
    id: got.id,
    raw_id: toB64url(got.rawId),
    type: "public-key",
    response: {
      authenticator_data: toB64url(response.authenticatorData),
      client_data_json: toB64url(response.clientDataJSON),
      signature: toB64url(response.signature),
      ...(response.userHandle ? { user_handle: toB64url(response.userHandle) } : {}),
    },
    client_extension_results: got.getClientExtensionResults(),
    ...(got.authenticatorAttachment ? { authenticator_attachment: got.authenticatorAttachment } : {}),
  };
}

export async function actionAuthFor(action: "follow-claim" | "follow-redeem", code: string): Promise<ActionAuthResult> {
  const res = await fetch("/api/follow/auth", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action, method: code ? "totp" : "passkey", relyingParty: window.location.origin }),
  });
  if (res.status !== 201) {
    const body = (await res.json().catch(() => ({}))) as { reason?: unknown };
    return { ok: false, reason: typeof body.reason === "string" ? body.reason : String(res.status) };
  }
  const c = (await res.json()) as Challenge;
  if (c.mockProof) return { ok: true, actionAuth: { challengeId: c.challengeId, ...c.mockProof } };
  if (c.method === "totp") return { ok: true, actionAuth: { challengeId: c.challengeId, method: "totp", code } };
  if (!c.options) return { ok: false, reason: "step-up-unavailable" };
  const credential = await passkeyAssertion(c.options).catch(() => null);
  return credential ? { ok: true, actionAuth: { challengeId: c.challengeId, method: "passkey", credential } } : { ok: false, reason: "step-up-required" };
}
