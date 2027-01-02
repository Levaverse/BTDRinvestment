-- 地基修订 8（follow 审查 r1 F11，plan 1.2"动钱的操作（登记跟投、赎回签名）还要通行密钥或验证器，不接受短信"）：本次操作认证的一次性挑战。
-- 每条挑战绑定这位跟投人（follower_id、privy_user_id）、发起它的会话（session_ref，会话编号的摘要）、操作（action）和方式（method：passkey 或 totp，没有 sms、email）；
-- 5 分钟内有效（表上限 10 分钟），消费时在写登记或赎回的同一事务里把 used_at 记成那条语句执行时的数据库时间（clock_timestamp()，不是事务开始时间）、
-- proof_digest 记成这次凭证的摘要：用过的挑战不能再用；同一位跟投人的同一个通行密钥签名只认一次（唯一索引）；
-- 同一个验证器动态码只在 5 分钟内去重（由 src/lib/auth/step-up.ts#consumeActionAuth 在咨询锁下查，索引 action_auth_totp_recent 供它查），
-- 过了这段时间碰巧再生成同样的 6 位码照常收下（地基修订 8 返修 F4）。写法见 src/lib/auth/step-up.ts。
-- 行级权限照地基迁移的写法，策略同时看 scope 与 current_user：网页只读写本人（app.follower_id）的行（发起人、system 身份也不例外，返修第 3 轮 F3）；live 上只许以数据库时间新建、
-- 只许把按语句执行时刻仍未过期、未用的行记成已用（used_at 落在事务开始与此刻之间，且早于到期）；
-- 网页角色只能改 used_at、proof_digest 两列；测试与预览网页角色对本人的 e2e- 行可读写可删（删也限定本人，返修第 4 轮 F3）；后台只读（读不到 proof_digest 列）、只在 e2e- 上删（清理）。

create table action_auth_challenges (
  id uuid primary key default gen_random_uuid(),
  scope text not null,
  produced_by text not null,
  created_at timestamptz not null default now(),
  follower_id uuid not null,
  privy_user_id text not null,
  session_ref text not null,
  action text not null,
  method text not null,
  challenge text not null,
  issued_at timestamptz not null default now(),
  expires_at timestamptz not null,
  used_at timestamptz,
  proof_digest text,
  check (scope = 'live' or scope like 'e2e-%'),
  check (action in ('follow-claim', 'follow-redeem')),
  check (method in ('passkey', 'totp')),
  check (length(challenge) >= 16 and length(session_ref) >= 16),
  check (expires_at > issued_at and expires_at <= issued_at + interval '10 minutes'),
  check ((used_at is null) = (proof_digest is null)),
  check (used_at is null or (used_at >= issued_at and used_at <= expires_at)),
  unique (scope, challenge)
);
create unique index action_auth_passkey_once on action_auth_challenges (scope, follower_id, proof_digest) where method = 'passkey' and proof_digest is not null;
create index action_auth_totp_recent on action_auth_challenges (scope, follower_id, proof_digest, used_at) where method = 'totp' and proof_digest is not null;
create index action_auth_by_session on action_auth_challenges (scope, follower_id, session_ref, action);

alter table action_auth_challenges enable row level security;
-- 地基修订 8 返修第 2 轮 F5：proof_digest 只给网页事务去重用（本人的行）；验证器动态码只有百万种，摘要等于明文。
-- 后台角色的 select 只授不含 proof_digest 的列，读不到生产记录里的摘要，调试读回（src/lib/debug/run.ts，后台身份）也不选这一列。
grant select, insert, delete on action_auth_challenges to :"web_role";
grant select (id, scope, produced_by, created_at, follower_id, privy_user_id, session_ref, action, method, challenge, issued_at, expires_at, used_at) on action_auth_challenges to :"worker_role";
grant insert, delete on action_auth_challenges to :"worker_role";
grant update (used_at, proof_digest) on action_auth_challenges to :"web_role";

-- 地基修订 8 返修第 3 轮 F3：网页角色只读得到会话绑定的这位跟投人自己的挑战（消费时按本人查去重，src/lib/auth/step-up.ts#consumeActionAuth），
-- 以发起人（app.viewer = owner）或 system 身份都读不到任何人的行，live、e2e- 一样；没有"看全部"的分支。
-- PR 预览里后台连接也是 preview_web，调试入口的清理（src/lib/debug/run.ts#cleanupRun）按这个范围的每位跟投人逐个绑定身份再删。
create policy action_auth_challenges_web_read on action_auth_challenges for select to :"web_role"
  using ((scope = 'live' or (scope like 'e2e-%' and current_user in ('test_web', 'preview_web'))) and follower_id::text = current_setting('app.follower_id', true));
create policy action_auth_challenges_web_insert on action_auth_challenges for insert to :"web_role"
  with check ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')) and follower_id::text = current_setting('app.follower_id', true) and used_at is null and proof_digest is null);
create policy action_auth_challenges_web_update on action_auth_challenges for update to :"web_role"
  using ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')) and follower_id::text = current_setting('app.follower_id', true))
  with check ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')) and follower_id::text = current_setting('app.follower_id', true));
-- 地基修订 8 返修第 4 轮 F3：删除也只删本人的（delete 不带 where 之外的 select 时，读策略不替它把关，这里自己看 follower_id）；
-- 调试入口的清理本来就按每位跟投人逐个绑定身份再删（src/lib/debug/run.ts#deleteScopedRows）。
create policy action_auth_challenges_web_delete on action_auth_challenges for delete to :"web_role"
  using ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')) and follower_id::text = current_setting('app.follower_id', true));
create policy action_auth_challenges_web_issue_live on action_auth_challenges for insert to :"web_role"
  with check (scope = 'live' and follower_id::text = current_setting('app.follower_id', true) and issued_at = now() and expires_at <= now() + interval '5 minutes' and used_at is null and proof_digest is null);
create policy action_auth_challenges_web_consume_live on action_auth_challenges for update to :"web_role"
  using (scope = 'live' and follower_id::text = current_setting('app.follower_id', true) and used_at is null and expires_at > clock_timestamp())
  with check (scope = 'live' and follower_id::text = current_setting('app.follower_id', true) and used_at >= now() and used_at <= clock_timestamp() and used_at < expires_at and proof_digest is not null);
create policy action_auth_challenges_worker_read on action_auth_challenges for select to :"worker_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy action_auth_challenges_worker_insert on action_auth_challenges for insert to :"worker_role"
  with check ((scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy action_auth_challenges_worker_delete on action_auth_challenges for delete to :"worker_role"
  using ((scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy action_auth_challenges_scope_fixed on action_auth_challenges as restrictive for update to :"web_role", :"worker_role"
  with check (scope = (select old_scope from action_auth_challenges as prior (old_id, old_scope) where old_id = id));
