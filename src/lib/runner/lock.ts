import { Client } from "pg";

// 同一时间只允许一个 runner 进程（plan 1.4）：用直连（WORKER_LOCK_DATABASE_URL）取会话级咨询锁，取不到就退出。
// 池化连接不支持会话级咨询锁（NE-02），所以主机名带 -pooler 的连接串在启动时就拒绝。每次发单前确认锁还在；断线就停发。
export const RUNNER_LOCK_KEY = "btdr-runner";

export function lockUrlProblem(url: string | undefined): string | null {
  if (!url) return "WORKER_LOCK_DATABASE_URL 没有配置";
  let host = "";
  try {
    host = new URL(url).hostname;
  } catch {
    return "WORKER_LOCK_DATABASE_URL 不是合法的连接串";
  }
  return host.includes("-pooler") ? "取锁要用直连主机（不带 -pooler）" : null;
}

export type RunnerLock = { held(): Promise<boolean>; release(): Promise<void> };

export async function acquireRunnerLock(url: string | undefined): Promise<RunnerLock | null> {
  const problem = lockUrlProblem(url);
  if (problem) throw new Error(problem);
  const client = new Client({ connectionString: url, connectionTimeoutMillis: 15_000 });
  let alive = true;
  client.on("error", () => (alive = false));
  client.on("end", () => (alive = false));
  await client.connect();
  const got = (await client.query<{ ok: boolean }>("select pg_try_advisory_lock(hashtextextended($1, 0)) as ok", [RUNNER_LOCK_KEY])).rows[0]?.ok === true;
  if (!got) {
    await client.end();
    return null;
  }
  return {
    async held() {
      if (!alive) return false;
      try {
        const r = await client.query<{ n: string }>(
          "select count(*)::text as n from pg_locks where locktype = 'advisory' and pid = pg_backend_pid() and granted",
        );
        return Number(r.rows[0]?.n ?? "0") > 0;
      } catch {
        return false;
      }
    },
    async release() {
      await client.query("select pg_advisory_unlock_all()").catch(() => undefined);
      await client.end().catch(() => undefined);
    },
  };
}
