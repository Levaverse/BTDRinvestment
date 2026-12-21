// 最小真实链路的模拟应用（M4A 2.1b）：只监听 127.0.0.1 的随机端口，按 flags 模拟各种坏应用。
// 路由：POST /cb（x-sig 是 HMAC-SHA256(固定测试密钥, 原始请求体) 才收下）、POST /upload、POST /fail、POST /ext、GET /read、GET /redirect、
// GET /api/debug/real-chain（?op=revision|lookup|echo，令牌固定 tok）。requests 记录每个请求的方法、路径、请求头与请求体文本。
import { createHmac } from "node:crypto";
import { createServer, request as httpRequest } from "node:http";

export const MOCK_TOKEN = "tok";
export const MOCK_SIGNING_SECRET = "cb-secret";
const ALLOWED_FORWARDED_HOST = "branch-abc.vercel.app";
const SCHEME = "https" + "://";

export async function startMockApp(flags = {}) {
  const requests = [];
  const callbacks = new Map();
  const uploads = new Map();
  const failures = new Map();
  const externals = new Map();
  let uploadCounter = 0;
  const visible = (record) => record && Date.now() >= record.visibleAt;
  const create = (extra) => ({ visibleAt: Date.now() + (flags.lateMs ?? 0), ...extra });
  const cookieOf = (request) => /(?:^|;\s*)sid=([^;]+)/.exec(request.headers.cookie ?? "")?.[1];

  const server = createServer((request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      const raw = Buffer.concat(chunks);
      const url = new URL(request.url, "http://127.0.0.1");
      requests.push({ method: request.method, path: request.url, headers: { ...request.headers }, body: raw.length > 4096 ? "<" + raw.length + " bytes>" : raw.toString("utf8") });
      const send = (status, body, headers = {}) => {
        const text = typeof body === "string" ? body : JSON.stringify(body);
        response.writeHead(status, { "content-type": typeof body === "string" ? "text/html" : "application/json", ...headers });
        response.end(text);
      };

      if (url.pathname === "/redirect") return send(302, "", { location: "/read?kind=callback&id=x" });

      if (url.pathname === "/api/debug/real-chain") {
        if (flags.protectedHtml) return send(401, "<html>Authentication Required</html>");
        if (!flags.openEndpoint && request.headers["x-real-chain-token"] !== MOCK_TOKEN) return send(401, { error: "unauthorized" });
        const op = url.searchParams.get("op");
        if (op === "revision") return send(200, { revision: flags.revision });
        if (op === "echo") {
          if (flags.echo) return send(200, flags.echo);
          const forwarded = request.headers["x-forwarded-host"];
          const host = forwarded === ALLOWED_FORWARDED_HOST ? forwarded : request.headers.host;
          return send(200, { host, origin: SCHEME + host, trusted: forwarded === undefined || forwarded === ALLOWED_FORWARDED_HOST, callbackOrigin: SCHEME + host, cookieDomain: host });
        }
        if (op === "lookup") {
          const kind = url.searchParams.get("kind");
          const id = url.searchParams.get("id");
          const table = { callback: callbacks, upload: uploads, failure: failures, external: externals }[kind];
          if (!table) return send(400, { error: "kind" });
          const record = table.get(id);
          if (flags.lookupAlwaysTrue) return send(200, { found: true, count: 1, status: "failed", reason: "x", bytes: 0 });
          if (!visible(record)) return send(200, { found: false, count: 0, status: null, reason: null, bytes: null });
          return send(200, { found: true, count: record.count ?? 1, status: record.status ?? null, reason: record.reason ?? null, bytes: record.bytes ?? null });
        }
        return send(400, { error: "op" });
      }

      if (url.pathname === "/cb" && request.method === "POST") {
        const expected = createHmac("sha256", MOCK_SIGNING_SECRET).update(raw).digest("hex");
        const valid = request.headers["x-sig"] === expected;
        if (!valid && !flags.acceptBadSignature) return send(401, { error: "bad signature" });
        let eventId;
        try {
          eventId = JSON.parse(raw.toString("utf8")).eventId;
        } catch {
          return send(400, { error: "body" });
        }
        const existing = callbacks.get(eventId);
        if (existing && !flags.noDedupe) return send(200, { duplicate: true });
        if (existing) existing.count += 1;
        else callbacks.set(eventId, create({ count: 1, sid: "s-" + callbacks.size }));
        return send(200, { ok: true }, { "set-cookie": "sid=" + callbacks.get(eventId).sid + "; Path=/" });
      }

      if (url.pathname === "/upload" && request.method === "POST") {
        if (flags.rejectUpload) return send(500, { error: "broken" });
        if (raw.length < 1048576) return send(413, { error: "too small" });
        uploadCounter += 1;
        const id = "up-" + uploadCounter;
        uploads.set(id, create({ bytes: flags.storeTruncated ? Math.floor(raw.length / 2) : raw.length, sid: "u-" + uploadCounter }));
        return send(200, { id }, { "set-cookie": "sid=" + uploads.get(id).sid + "; Path=/" });
      }

      if (url.pathname === "/fail" && request.method === "POST") {
        const id = "fail-" + (failures.size + 1);
        failures.set(id, create({ status: "failed", reason: flags.failureWithoutReason ? "" : "quota exceeded at step 2" }));
        return send(200, { id });
      }

      if (url.pathname === "/ext" && request.method === "POST") {
        if (!flags.noRecordExternal) externals.set("sandbox-0001", create({}));
        return send(200, { ok: true, ref: "sandbox-0001" });
      }

      if (url.pathname === "/read" && request.method === "GET") {
        const kind = url.searchParams.get("kind");
        const id = url.searchParams.get("id");
        const table = { callback: callbacks, upload: uploads }[kind];
        const record = table?.get(id);
        if (!visible(record)) return send(200, { found: false });
        if (flags.forgetOnNewSession && cookieOf(request) !== record.sid) return send(200, { found: false });
        return send(200, { found: true });
      }

      return send(404, "<html>not found</html>");
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: "http://127.0.0.1:" + server.address().port,
    requests,
    close: () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); }),
  };
}

// 模拟中转（M4A 2.11）：只监听 127.0.0.1 的随机端口，把请求原样转给 target（应用地址），再并上 add 里的请求头；requests 记录中转收到的请求头。
export async function startRelay({ target, add = {} }) {
  const requests = [];
  const server = createServer((request, response) => {
    requests.push({ method: request.method, path: request.url, headers: { ...request.headers } });
    const upstream = new URL(request.url, target);
    const headers = { ...request.headers, ...add };
    delete headers.host;
    const forwarded = httpRequest(upstream, { method: request.method, headers }, (reply) => {
      response.writeHead(reply.statusCode, reply.headers);
      reply.pipe(response);
    });
    forwarded.on("error", () => {
      response.writeHead(502);
      response.end();
    });
    request.pipe(forwarded);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: "http://127.0.0.1:" + server.address().port,
    requests,
    close: () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); }),
  };
}
