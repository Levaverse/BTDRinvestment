import type { Clock } from "@/lib/runner/types";
import { createChain, type ChainAdapter } from "./chain";
import { systemClock } from "./clock";
import { createEdgar, type EdgarAdapter } from "./edgar";
import { createExchange, type ExchangeAdapter } from "./exchange";
import { createHeartbeat, type HeartbeatAdapter } from "./heartbeat";
import { createMockInbox, createRealInbox, type InboxAdapter, type InboxMessage } from "./inbox";
import { createLlm, mockCodexRunner, realCodexRunner, type LlmAdapter } from "./llm";
import type { CodexRun } from "./llm/parse";
import { createMockMailer, createRealMailer, type MailerAdapter, type MailMessage, type MailOutcome } from "./mailer";
import { createMarket, type MarketAdapter } from "./market";
import { effectiveMode } from "./mode";
import { createPrivy, type PrivyAdapter } from "./privy";
import { mockTransport, realTransport, type Script } from "./transport";

// 外部服务适配器的集合（plan 3.1"适配器"）。每个适配器都有 Mock 与真实实现，由 ADAPTER_MODE 选择，默认 Mock。
// Mock 用场景脚本（e2e/fixtures/scenarios/*.json 的 mocks）返回与真实接口同形状的原始响应，再走同一套解析。
export type Adapters = {
  exchange: ExchangeAdapter;
  edgar: EdgarAdapter;
  inbox: InboxAdapter;
  market: MarketAdapter;
  llm: LlmAdapter;
  mailer: MailerAdapter;
  heartbeat: HeartbeatAdapter;
  clock: Clock;
  privy: PrivyAdapter;
  chain: ChainAdapter;
};

export type MockSpec = {
  exchange?: Script;
  edgar?: Script;
  market?: Script;
  claude?: Script;
  codex?: Array<CodexRun & { elapsedMs?: number; match?: string }>;
  mailer?: MailOutcome[];
  heartbeat?: Script;
  privy?: Script;
  chain?: Record<string, Script>;
  inbox?: InboxMessage[];
};

/** Mock 运行里每次请求都记下来（请求键与正文），给 /api/debug/run 读回与断言用。 */
export type MockLog = { requests: Array<{ adapter: string; key: string; body?: string }>; codex: string[][]; mail: MailMessage[] };

/** GET 请求没有正文；Mock 记录与 match 都用它的查询串（例如 clientOrderId=…），好让验收核对查的是哪一单。 */
export function queryOf(url: string): string | undefined {
  const i = url.indexOf("?");
  return i < 0 ? undefined : url.slice(i + 1);
}

export function createAdapters(opts: { mocks?: MockSpec; clock?: Clock; env?: Record<string, string | undefined>; log?: MockLog } = {}): Adapters {
  const env = opts.env ?? process.env;
  const clock = opts.clock ?? systemClock;
  const mocks = opts.mocks ?? {};
  const log: MockLog = opts.log ?? { requests: [], codex: [], mail: [] };
  const real = (name: Parameters<typeof effectiveMode>[0]) => effectiveMode(name, env) === "real";
  const mock = (adapter: string, script: Script | undefined) => {
    const calls: Array<{ key: string; body?: string }> = [];
    const t = mockTransport(script ?? {}, () => clock.now(), calls);
    return async (req: Parameters<typeof t>[0]) => {
      log.requests.push({ adapter, key: req.key, body: req.body ?? queryOf(req.url) });
      return t(req);
    };
  };
  let chainUrls: Record<string, string> = {};
  try {
    chainUrls = env.CHAIN_RPC_URLS ? (JSON.parse(env.CHAIN_RPC_URLS) as Record<string, string>) : {};
  } catch {
    chainUrls = {};
  }
  return {
    exchange: createExchange(real("exchange") ? realTransport("exchange") : mock("exchange", mocks.exchange), {
      real: real("exchange"),
      keys: { readKey: env.BINANCE_READ_KEY, readSecret: env.BINANCE_READ_SECRET, tradeKey: env.BINANCE_TRADE_KEY, tradeSecret: env.BINANCE_TRADE_SECRET },
      now: () => clock.now().getTime(),
    }),
    edgar: createEdgar(real("edgar") ? realTransport("edgar") : mock("edgar", mocks.edgar), { real: real("edgar"), contactEmail: env.SEC_CONTACT_EMAIL }),
    inbox: real("inbox") ? createRealInbox({ user: env.MAIL_USER, password: env.MAIL_APP_PASSWORD }) : createMockInbox(mocks.inbox ?? []),
    market: createMarket(real("market") ? realTransport("market") : mock("market", mocks.market), {
      real: real("market"), tiingoToken: env.TIINGO_TOKEN, alpacaKey: env.ALPACA_KEY, alpacaSecret: env.ALPACA_SECRET,
    }),
    llm: createLlm({
      real: real("llm"),
      claude: real("llm") ? realTransport("llm") : mock("claude", mocks.claude),
      anthropicKey: env.ANTHROPIC_API_KEY,
      codex: real("llm") ? realCodexRunner(env.CODEX_LAUNCHER) : mockCodexRunner(mocks.codex ?? [], log.codex),
    }),
    mailer: real("mailer") ? createRealMailer({ user: env.MAIL_USER, password: env.MAIL_APP_PASSWORD }) : createMockMailer(mocks.mailer ?? [{ outcome: "sent", detail: "mock" }], log.mail),
    heartbeat: createHeartbeat(real("heartbeat") ? realTransport("heartbeat") : mock("heartbeat", mocks.heartbeat), { real: real("heartbeat"), url: env.HEARTBEAT_URL }),
    clock,
    privy: createPrivy(real("privy") ? realTransport("privy") : mock("privy", mocks.privy), {
      real: real("privy"), appId: env.NEXT_PUBLIC_PRIVY_APP_ID, appSecret: env.PRIVY_APP_SECRET, verificationKey: env.PRIVY_VERIFICATION_KEY,
    }),
    chain: createChain((chainId) => (real("chain") ? realTransport("chain") : mock(`chain:${chainId}`, mocks.chain?.[String(chainId)])), { real: real("chain"), endpoints: chainUrls }),
  };
}
