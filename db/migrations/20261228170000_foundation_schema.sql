-- 地基第一份迁移（交接前唯一的 _foundation_schema）。docs/plan.md 3.1"数据库"。
-- 角色占位 :"web_role"、:"worker_role" 由迁移工具按范围换成 test_web/test_worker、preview_web/preview_worker 或 prod_web/prod_worker。
-- 每张表：scope 只许 live 或 e2e- 开头；produced_by 写 fixture 或产生它的任务名；行级权限同时看 scope 与 current_user（生产角色碰不到 e2e- 行，测试角色对 e2e- 行有完整权限）。
-- 跟投相关表另按事务里绑定的 app.viewer、app.follower_id 隔开（只有 src/lib/auth/session.ts 设这两个值）。

create table disclosures (
  id uuid primary key default gen_random_uuid(),
  scope text not null,
  produced_by text not null,
  created_at timestamptz not null default now(),
  accession text not null,
  form text not null,
  filed_at timestamptz,
  accepted_raw text,
  url text,
  source_hash text,
  complete boolean not null default false,
  fetched_at timestamptz,
  unknown_form boolean not null default false,
  check (scope = 'live' or scope like 'e2e-%'),
  unique (scope, accession)
);
create table disclosure_documents (
  id uuid primary key default gen_random_uuid(),
  scope text not null,
  produced_by text not null,
  created_at timestamptz not null default now(),
  accession text not null,
  name text not null,
  content_type text,
  bytes integer,
  sha256 text,
  body text,
  complete boolean not null default false,
  check (scope = 'live' or scope like 'e2e-%'),
  unique (scope, accession, name)
);
create table facts (
  id uuid primary key default gen_random_uuid(),
  scope text not null,
  produced_by text not null,
  created_at timestamptz not null default now(),
  fact_key text not null,
  value text,
  unit text,
  period text not null,
  as_of date,
  accession text not null,
  quote text,
  method text not null,
  status text not null check (status in ('confirmed', 'pending', 'void')),
  reason text,
  first_seen_at timestamptz not null default now(),
  check (scope = 'live' or scope like 'e2e-%'),
  unique (scope, fact_key, period, accession)
);
create table model_calls (
  id uuid primary key default gen_random_uuid(),
  scope text not null,
  produced_by text not null,
  created_at timestamptz not null default now(),
  accession text not null,
  provider text not null check (provider in ('claude', 'codex')),
  attempt integer not null check (attempt >= 1),
  status text not null check (status in ('reserved', 'ok', 'failed', 'unknown')),
  model text,
  reserve_usd numeric(30, 6),
  cost_usd numeric(30, 6),
  usage jsonb,
  reason text,
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  check (scope = 'live' or scope like 'e2e-%'),
  unique (scope, accession, provider, attempt)
);
create table decisions (
  id uuid primary key default gen_random_uuid(),
  scope text not null,
  produced_by text not null,
  created_at timestamptz not null default now(),
  decision_date date not null,
  rule_version text not null,
  results jsonb not null,
  condition_states jsonb not null,
  red_flags text[] not null default '{}',
  conclusion text not null,
  tier text,
  tranche integer,
  ratio numeric(30, 6),
  valid_until date,
  chase_cap numeric(30, 6),
  check (scope = 'live' or scope like 'e2e-%'),
  unique (scope, decision_date)
);
create table buy_rounds (
  id uuid primary key default gen_random_uuid(),
  scope text not null,
  produced_by text not null,
  created_at timestamptz not null default now(),
  tier text not null,
  tranche integer not null default 1,
  opened_on date not null,
  expires_on date not null,
  status text not null check (status in ('open', 'expired', 'filled', 'void')),
  decision_id uuid,
  event_close numeric(30, 6),
  breakout numeric(30, 6),
  check (scope = 'live' or scope like 'e2e-%'),
  unique (scope, tier, tranche, opened_on)
);
create table red_flags (
  id uuid primary key default gen_random_uuid(),
  scope text not null,
  produced_by text not null,
  created_at timestamptz not null default now(),
  code text not null check (code in ('R1', 'R2', 'R3', 'R4')),
  basis text not null,
  detected_on date not null,
  acknowledged_at timestamptz,
  ack_command_id uuid,
  check (scope = 'live' or scope like 'e2e-%'),
  unique (scope, code, basis)
);
create table sell_proposals (
  id uuid primary key default gen_random_uuid(),
  scope text not null,
  produced_by text not null,
  created_at timestamptz not null default now(),
  source text not null check (source in ('rules', 'manual')),
  tier text not null,
  shares numeric(30, 8) not null check (shares > 0),
  reason text not null,
  reason_key text not null,
  price_floor numeric(30, 6),
  confirmed_price numeric(30, 6),
  valid_until timestamptz not null,
  status text not null check (status in ('open', 'later', 'rejected', 'confirmed', 'used', 'expired', 'void')),
  remind_after timestamptz,
  command_id uuid,
  check (scope = 'live' or scope like 'e2e-%')
);
create table commands (
  id uuid primary key default gen_random_uuid(),
  scope text not null,
  produced_by text not null,
  created_at timestamptz not null default now(),
  kind text not null,
  target text,
  payload jsonb not null default '{}',
  submitted_at timestamptz not null default now(),
  verify_status text not null default 'pending' check (verify_status in ('pending', 'verified', 'failed', 'expired', 'locked')),
  exec_status text not null default 'pending' check (exec_status in ('pending', 'done', 'failed', 'skipped')),
  verified_at timestamptz,
  executed_at timestamptz,
  reason text,
  check (scope = 'live' or scope like 'e2e-%')
);
create table order_intents (
  id uuid primary key default gen_random_uuid(),
  scope text not null,
  produced_by text not null,
  created_at timestamptz not null default now(),
  intent_key text not null,
  attempt integer not null check (attempt >= 1),
  client_order_id text not null,
  side text not null check (side in ('BUY', 'SELL')),
  purpose text not null check (purpose in ('buy', 'sell', 'trial-buy', 'trial-sell', 'redeem-sell')),
  limit_price numeric(30, 6) not null,
  quantity numeric(30, 8) not null check (quantity > 0),
  reserved_usdc numeric(30, 6) not null default 0,
  status text not null check (status in ('reserved', 'sent', 'accepted', 'filled', 'partial_canceled', 'canceled', 'rejected', 'expired', 'unknown')),
  exchange_order_id text,
  decision_id uuid,
  proposal_id uuid,
  redemption_id uuid,
  fee numeric(30, 6),
  lock_version integer,
  status_at timestamptz not null default now(),
  reason text,
  check (scope = 'live' or scope like 'e2e-%'),
  unique (scope, intent_key, attempt),
  unique (scope, client_order_id)
);
create table fills (
  id uuid primary key default gen_random_uuid(),
  scope text not null,
  produced_by text not null,
  created_at timestamptz not null default now(),
  execution_id text not null,
  order_intent_id uuid not null,
  client_order_id text not null,
  quantity numeric(30, 8) not null check (quantity > 0),
  price numeric(30, 6) not null check (price > 0),
  filled_at timestamptz not null,
  check (scope = 'live' or scope like 'e2e-%'),
  unique (scope, execution_id)
);
create table account_snapshots (
  id uuid primary key default gen_random_uuid(),
  scope text not null,
  produced_by text not null,
  created_at timestamptz not null default now(),
  taken_at timestamptz not null,
  usdc_free numeric(30, 6),
  usdc_locked numeric(30, 6),
  usdc_pending numeric(30, 6),
  usdc_settled numeric(30, 6),
  shares numeric(30, 8),
  source text not null,
  raw jsonb,
  check (scope = 'live' or scope like 'e2e-%')
);
create table corp_actions (
  id uuid primary key default gen_random_uuid(),
  scope text not null,
  produced_by text not null,
  created_at timestamptz not null default now(),
  external_id text not null,
  symbol text not null,
  kind text not null,
  effective_on date,
  raw jsonb,
  acknowledged_at timestamptz,
  check (scope = 'live' or scope like 'e2e-%'),
  unique (scope, external_id)
);
create table system_state (
  id uuid primary key default gen_random_uuid(),
  scope text not null,
  produced_by text not null,
  created_at timestamptz not null default now(),
  mode text not null default 'watch' check (mode in ('watch', 'shadow', 'trial', 'live')),
  pause_level text not null default 'none' check (pause_level in ('none', 'buy', 'all')),
  pause_reasons jsonb not null default '[]',
  acknowledged_flags jsonb not null default '[]',
  follow_switch text not null default 'off' check (follow_switch in ('off', 'test', 'on')),
  follow_ever_on boolean not null default false,
  updated_at timestamptz not null default now(),
  updated_by text not null,
  check (scope = 'live' or scope like 'e2e-%'),
  unique (scope)
);
create table state_events (
  id uuid primary key default gen_random_uuid(),
  scope text not null,
  produced_by text not null,
  created_at timestamptz not null default now(),
  kind text not null,
  from_value text,
  to_value text not null,
  reason text not null,
  actor text not null,
  command_id uuid,
  at timestamptz not null default now(),
  check (scope = 'live' or scope like 'e2e-%')
);
create table notifications (
  id uuid primary key default gen_random_uuid(),
  scope text not null,
  produced_by text not null,
  created_at timestamptz not null default now(),
  event_key text not null,
  level text not null check (level in ('immediate', 'digest', 'status')),
  template text not null,
  params jsonb not null default '{}',
  recipient text not null default 'owner',
  status text not null default 'pending' check (status in ('pending', 'sent', 'failed', 'given_up', 'merged', 'refused')),
  attempts integer not null default 0,
  status_reason text,
  check (scope = 'live' or scope like 'e2e-%'),
  unique (scope, event_key)
);
create table delivery_attempts (
  id uuid primary key default gen_random_uuid(),
  scope text not null,
  produced_by text not null,
  created_at timestamptz not null default now(),
  notification_id uuid not null,
  channel text not null,
  attempt integer not null check (attempt >= 1),
  outcome text not null check (outcome in ('started', 'sent', 'failed', 'unknown')),
  detail text,
  at timestamptz not null default now(),
  check (scope = 'live' or scope like 'e2e-%'),
  unique (scope, notification_id, channel, attempt)
);
create table command_secrets (
  id uuid primary key default gen_random_uuid(),
  scope text not null,
  produced_by text not null,
  created_at timestamptz not null default now(),
  command_id uuid not null,
  code text not null,
  check (scope = 'live' or scope like 'e2e-%'),
  unique (scope, command_id)
);
create table totp_uses (
  id uuid primary key default gen_random_uuid(),
  scope text not null,
  produced_by text not null,
  created_at timestamptz not null default now(),
  period bigint not null,
  command_id uuid not null,
  used_at timestamptz not null default now(),
  check (scope = 'live' or scope like 'e2e-%'),
  unique (scope, period)
);
create table totp_locks (
  id uuid primary key default gen_random_uuid(),
  scope text not null,
  produced_by text not null,
  created_at timestamptz not null default now(),
  failures integer not null default 0 check (failures >= 0),
  last_failure_at timestamptz,
  locked_until timestamptz,
  updated_at timestamptz not null default now(),
  check (scope = 'live' or scope like 'e2e-%'),
  unique (scope)
);
create table job_runs (
  id uuid primary key default gen_random_uuid(),
  scope text not null,
  produced_by text not null,
  created_at timestamptz not null default now(),
  cycle_id text not null,
  job text not null,
  expected boolean not null default true,
  status text not null check (status in ('pending', 'ok', 'failed', 'skipped', 'deferred', 'crashed')),
  reason text,
  details jsonb not null default '{}',
  started_at timestamptz,
  finished_at timestamptz,
  check (scope = 'live' or scope like 'e2e-%'),
  unique (scope, cycle_id, job)
);
create table scan_receipts (
  id uuid primary key default gen_random_uuid(),
  scope text not null,
  produced_by text not null,
  created_at timestamptz not null default now(),
  scanned_at timestamptz not null,
  complete boolean not null,
  latest_accession text,
  all_judged boolean not null default false,
  unread_accessions text[] not null default '{}',
  check (scope = 'live' or scope like 'e2e-%')
);
create table trial_runs (
  id uuid primary key default gen_random_uuid(),
  scope text not null,
  produced_by text not null,
  created_at timestamptz not null default now(),
  status text not null check (status in ('not_started', 'buying', 'selling', 'awaiting_settlement', 'passed', 'failed')),
  bought_shares numeric(30, 8) not null default 0,
  sold_shares numeric(30, 8) not null default 0,
  loss_usdc numeric(30, 6),
  buy_days integer not null default 0,
  sell_days integer not null default 0,
  started_on date,
  updated_at timestamptz not null default now(),
  reason text,
  check (scope = 'live' or scope like 'e2e-%'),
  unique (scope)
);
create table trade_reviews (
  id uuid primary key default gen_random_uuid(),
  scope text not null,
  produced_by text not null,
  created_at timestamptz not null default now(),
  order_intent_id uuid,
  decision_id uuid,
  summary text not null,
  check (scope = 'live' or scope like 'e2e-%')
);
create table real_chain_records (
  id uuid primary key default gen_random_uuid(),
  scope text not null,
  produced_by text not null,
  created_at timestamptz not null default now(),
  run_id text not null,
  kind text not null check (kind in ('callback', 'upload', 'failure', 'external')),
  external_ref text,
  status text not null check (status in ('ok', 'failed')),
  reason text,
  record_count integer not null default 0,
  bytes integer,
  check (scope = 'live' or scope like 'e2e-%'),
  unique (scope, run_id, kind)
);
create table e2e_runs (
  id uuid primary key default gen_random_uuid(),
  scope text not null,
  produced_by text not null,
  created_at timestamptz not null default now(),
  status text not null default 'active' check (status in ('active', 'cleaning', 'cleaned')),
  seeded jsonb not null default '[]',
  refs jsonb not null default '{}',
  mock_log jsonb not null default '[]',
  cleanup_progress jsonb not null default '[]',
  cleaned_at timestamptz,
  check (scope = 'live' or scope like 'e2e-%'),
  unique (scope)
);
create table followers (
  id uuid primary key default gen_random_uuid(),
  scope text not null,
  produced_by text not null,
  created_at timestamptz not null default now(),
  privy_user_id text not null,
  signer_address text not null,
  email text not null,
  approved_at timestamptz not null,
  status text not null check (status in ('approved', 'revoked')),
  revoked_at timestamptz,
  command_id uuid,
  test_account boolean not null default false,
  check (scope = 'live' or scope like 'e2e-%'),
  unique (scope, privy_user_id)
);
create table follow_claims (
  id uuid primary key default gen_random_uuid(),
  scope text not null,
  produced_by text not null,
  created_at timestamptz not null default now(),
  follower_id uuid not null,
  chain_id integer not null,
  amount numeric(30, 6) not null check (amount > 0),
  payout_address text not null,
  registered_at timestamptz not null default now(),
  window_start timestamptz,
  window_end timestamptz,
  tx_hash text,
  block_time timestamptz,
  status text not null check (status in ('searching', 'seen', 'pending_review', 'confirmed', 'moved_in', 'refunded')),
  candidates jsonb not null default '[]',
  reason text,
  reminded_at timestamptz,
  check (scope = 'live' or scope like 'e2e-%')
);
create table follow_deposits (
  id uuid primary key default gen_random_uuid(),
  scope text not null,
  produced_by text not null,
  created_at timestamptz not null default now(),
  claim_id uuid not null,
  follower_id uuid not null,
  binance_deposit_id text not null,
  credited_amount numeric(30, 6),
  credited_at timestamptz,
  status text not null check (status in ('credited', 'pending_review', 'refunded')),
  reason text,
  check (scope = 'live' or scope like 'e2e-%'),
  unique (scope, binance_deposit_id)
);
create table follow_locks (
  id uuid primary key default gen_random_uuid(),
  scope text not null,
  produced_by text not null,
  created_at timestamptz not null default now(),
  version integer not null check (version >= 1),
  is_current boolean not null default true,
  state text not null check (state in ('open', 'closed', 'frozen', 'ended')),
  closed_at timestamptz,
  frozen_at timestamptz,
  decision_id uuid,
  owner_principal numeric(30, 6),
  total_principal numeric(30, 6),
  shares jsonb not null default '[]',
  check (scope = 'live' or scope like 'e2e-%'),
  unique (scope, version)
);
create table follow_allocations (
  id uuid primary key default gen_random_uuid(),
  scope text not null,
  produced_by text not null,
  created_at timestamptz not null default now(),
  fill_id text not null,
  holder text not null,
  shares numeric(30, 8) not null,
  amount numeric(30, 6) not null,
  fee numeric(30, 6) not null,
  lock_version integer not null,
  check (scope = 'live' or scope like 'e2e-%'),
  unique (scope, fill_id, holder)
);
create table redemptions (
  id uuid primary key default gen_random_uuid(),
  scope text not null,
  produced_by text not null,
  created_at timestamptz not null default now(),
  follower_id uuid not null,
  trigger_kind text not null check (trigger_kind in ('self', 'cleared', 'expiry', 'end_follow')),
  signature text,
  typed_message jsonb,
  app_id text,
  chain_id integer,
  nonce text,
  signed_at timestamptz,
  submitted_at timestamptz not null default now(),
  verify_status text not null default 'pending' check (verify_status in ('pending', 'verified', 'rejected')),
  exec_status text not null default 'pending' check (exec_status in ('pending', 'selling', 'payable', 'paid', 'stopped', 'done')),
  sold_shares numeric(30, 8) not null default 0,
  sell_days integer not null default 0,
  reason text,
  check (scope = 'live' or scope like 'e2e-%')
);
create table redeem_nonces (
  id uuid primary key default gen_random_uuid(),
  scope text not null,
  produced_by text not null,
  created_at timestamptz not null default now(),
  follower_id uuid not null,
  nonce text not null,
  used_at timestamptz not null default now(),
  check (scope = 'live' or scope like 'e2e-%'),
  unique (scope, nonce)
);
create table payouts (
  id uuid primary key default gen_random_uuid(),
  scope text not null,
  produced_by text not null,
  created_at timestamptz not null default now(),
  version integer not null default 1 check (version >= 1),
  previous_id uuid,
  void_reason text,
  follower_id uuid,
  redemption_id uuid,
  refund_deposit_id uuid,
  refund_claim_id uuid,
  payout_address text not null,
  chain_id integer not null,
  usdc_contract text not null,
  amount numeric(30, 6) not null check (amount > 0),
  status text not null check (status in ('pending', 'awaiting_chain', 'paid', 'mismatch', 'overpaid', 'frozen', 'void', 'settled')),
  tx_hash text,
  kind text not null default 'redemption' check (kind in ('redemption', 'refund', 'topup')),
  -- 第六轮审查 F1（计划 4.8 follow:payout-verify、2.9 Q8）："金额不符"带原因：少付（short）核销了这笔转账、按差额生成补付单；
  -- 收款地址、链、币种不对，转账早于付款单，金额或时间读不出，也是"金额不符"，但不核销、不生成补付单，交易编号不记在付款单上。
  mismatch_reason text check (mismatch_reason in ('short', 'wrong-address', 'wrong-chain', 'wrong-token', 'before-sheet', 'unreadable')),
  check ((status = 'mismatch') = (mismatch_reason is not null)),
  check (mismatch_reason is null or mismatch_reason = 'short' or tx_hash is null),
  check (scope = 'live' or scope like 'e2e-%')
);
create table chain_checks (
  id uuid primary key default gen_random_uuid(),
  scope text not null,
  produced_by text not null,
  created_at timestamptz not null default now(),
  chain_id integer not null,
  available boolean not null,
  reason text,
  checked_at timestamptz not null default now(),
  check (scope = 'live' or scope like 'e2e-%'),
  unique (scope, chain_id)
);
create table holder_ledger (
  id uuid primary key default gen_random_uuid(),
  scope text not null,
  produced_by text not null,
  created_at timestamptz not null default now(),
  holder text not null,
  available numeric(30, 6) not null default 0 check (available >= 0),
  reserved numeric(30, 6) not null default 0 check (reserved >= 0),
  payable numeric(30, 6) not null default 0 check (payable >= 0),
  pending_review numeric(30, 6) not null default 0 check (pending_review >= 0),
  paid_out numeric(30, 6) not null default 0 check (paid_out >= 0),
  shares numeric(30, 8) not null default 0 check (shares >= 0),
  lock_version integer,
  updated_at timestamptz not null default now(),
  check (scope = 'live' or scope like 'e2e-%'),
  unique (scope, holder)
);
create table holder_ledger_moves (
  id uuid primary key default gen_random_uuid(),
  scope text not null,
  produced_by text not null,
  created_at timestamptz not null default now(),
  holder text not null,
  kind text not null check (kind in ('credit', 'reserve', 'settle', 'release', 'move_to_payable', 'pay_out', 'review')),
  ref text not null,
  amount numeric(30, 6) not null default 0,
  shares numeric(30, 8) not null default 0,
  reason text not null,
  lock_version integer,
  check (scope = 'live' or scope like 'e2e-%'),
  unique (scope, holder, kind, ref)
);
create table privy_accounts (
  id uuid primary key default gen_random_uuid(),
  scope text not null,
  produced_by text not null,
  created_at timestamptz not null default now(),
  privy_user_id text not null,
  first_seen_at timestamptz not null default now(),
  check (scope = 'live' or scope like 'e2e-%'),
  unique (scope, privy_user_id)
);

create unique index order_intents_one_open on order_intents (scope) where status in ('reserved', 'sent', 'accepted', 'unknown');
create unique index sell_proposals_one_open_reason on sell_proposals (scope, reason_key) where status in ('open', 'later');
-- 第六轮审查 F2（plan 2.6 第 4 项"确认已核验、没用过"、2.7 第 1 步）：一条卖出指令只能确认一条建议；createProposal 先查，并发时由这个索引挡下后一个。
create unique index sell_proposals_command_once on sell_proposals (scope, command_id) where command_id is not null;
create unique index follow_claims_tx_once on follow_claims (scope, chain_id, tx_hash) where tx_hash is not null;
create unique index follow_locks_one_current on follow_locks (scope) where is_current;
create unique index redemptions_one_open on redemptions (scope, follower_id) where exec_status in ('pending', 'selling', 'payable');
-- a4 审计 F4（原追加迁移 20261229082335，2026-12-29 并回引导迁移）：plan 2.9 Q8"一笔链上转账只能核销一张付款单"。少付（mismatch）时这笔转账已经核销了部分金额
-- （另生成补付单补差额），所以少付的 mismatch 也算"已核销"：awaiting_chain（核对中，占着）、paid、mismatch、overpaid、settled。第六轮审查 F1 改正（照计划 4.8）：
-- 收款地址或链不对、转账早于付款单等核对没通过的凭证也记 mismatch（mismatch_reason 不是 short），但不核销——表上的检查保证它们不记 tx_hash，所以不占这个唯一索引。
create unique index payouts_tx_applied_once on payouts (scope, chain_id, tx_hash) where tx_hash is not null and status in ('awaiting_chain', 'paid', 'mismatch', 'overpaid', 'settled');
create unique index payouts_one_current on payouts (scope, coalesce(redemption_id, refund_deposit_id, refund_claim_id), kind, version);
create index commands_pending on commands (scope, kind, exec_status);
create index job_runs_cycle on job_runs (scope, cycle_id);
create index fills_intent on fills (scope, order_intent_id);

-- 展示页只读这张视图：只有条件状态、结论和日期，没有金额、股数、地址列（W-32）。
create view showcase_view with (security_invoker = true) as
  select scope, decision_date, rule_version, conclusion, condition_states, created_at from decisions;

alter table disclosures enable row level security;
alter table disclosure_documents enable row level security;
alter table facts enable row level security;
alter table model_calls enable row level security;
alter table decisions enable row level security;
alter table buy_rounds enable row level security;
alter table red_flags enable row level security;
alter table sell_proposals enable row level security;
alter table commands enable row level security;
alter table order_intents enable row level security;
alter table fills enable row level security;
alter table account_snapshots enable row level security;
alter table corp_actions enable row level security;
alter table system_state enable row level security;
alter table state_events enable row level security;
alter table notifications enable row level security;
alter table delivery_attempts enable row level security;
alter table command_secrets enable row level security;
alter table totp_uses enable row level security;
alter table totp_locks enable row level security;
alter table job_runs enable row level security;
alter table scan_receipts enable row level security;
alter table trial_runs enable row level security;
alter table trade_reviews enable row level security;
alter table real_chain_records enable row level security;
alter table e2e_runs enable row level security;
alter table followers enable row level security;
alter table follow_claims enable row level security;
alter table follow_deposits enable row level security;
alter table follow_locks enable row level security;
alter table follow_allocations enable row level security;
alter table redemptions enable row level security;
alter table redeem_nonces enable row level security;
alter table payouts enable row level security;
alter table chain_checks enable row level security;
alter table holder_ledger enable row level security;
alter table holder_ledger_moves enable row level security;
alter table privy_accounts enable row level security;

grant select, insert, update, delete on disclosures, disclosure_documents, facts, model_calls, decisions, buy_rounds, red_flags, sell_proposals to :"web_role", :"worker_role";
grant select, insert, update, delete on commands, order_intents, fills, account_snapshots, corp_actions, system_state, state_events, notifications to :"web_role", :"worker_role";
grant select, insert, update, delete on delivery_attempts, command_secrets, totp_uses, totp_locks, job_runs, scan_receipts, trial_runs, trade_reviews to :"web_role", :"worker_role";
grant select, insert, update, delete on real_chain_records, e2e_runs, followers, follow_claims, follow_deposits, follow_locks, follow_allocations, redemptions to :"web_role", :"worker_role";
grant select, insert, update, delete on redeem_nonces, payouts, chain_checks, holder_ledger, holder_ledger_moves, privy_accounts to :"web_role", :"worker_role";
grant select on showcase_view to :"web_role", :"worker_role";

-- disclosures
create policy disclosures_web_read on disclosures for select to :"web_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy disclosures_web_insert on disclosures for insert to :"web_role"
  with check ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy disclosures_web_update on disclosures for update to :"web_role"
  using ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')))
  with check ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy disclosures_web_delete on disclosures for delete to :"web_role"
  using ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy disclosures_worker_read on disclosures for select to :"worker_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy disclosures_worker_insert on disclosures for insert to :"worker_role"
  with check (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy disclosures_worker_update on disclosures for update to :"worker_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')))
  with check (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy disclosures_worker_delete on disclosures for delete to :"worker_role"
  using ((scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
-- disclosure_documents
create policy disclosure_documents_web_read on disclosure_documents for select to :"web_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy disclosure_documents_web_insert on disclosure_documents for insert to :"web_role"
  with check ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy disclosure_documents_web_update on disclosure_documents for update to :"web_role"
  using ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')))
  with check ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy disclosure_documents_web_delete on disclosure_documents for delete to :"web_role"
  using ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy disclosure_documents_worker_read on disclosure_documents for select to :"worker_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy disclosure_documents_worker_insert on disclosure_documents for insert to :"worker_role"
  with check (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy disclosure_documents_worker_update on disclosure_documents for update to :"worker_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')))
  with check (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy disclosure_documents_worker_delete on disclosure_documents for delete to :"worker_role"
  using ((scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
-- facts
create policy facts_web_read on facts for select to :"web_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy facts_web_insert on facts for insert to :"web_role"
  with check ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy facts_web_update on facts for update to :"web_role"
  using ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')))
  with check ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy facts_web_delete on facts for delete to :"web_role"
  using ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy facts_worker_read on facts for select to :"worker_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy facts_worker_insert on facts for insert to :"worker_role"
  with check (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy facts_worker_update on facts for update to :"worker_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')))
  with check (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy facts_worker_delete on facts for delete to :"worker_role"
  using ((scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
-- model_calls
create policy model_calls_web_read on model_calls for select to :"web_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy model_calls_web_insert on model_calls for insert to :"web_role"
  with check ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy model_calls_web_update on model_calls for update to :"web_role"
  using ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')))
  with check ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy model_calls_web_delete on model_calls for delete to :"web_role"
  using ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy model_calls_worker_read on model_calls for select to :"worker_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy model_calls_worker_insert on model_calls for insert to :"worker_role"
  with check (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy model_calls_worker_update on model_calls for update to :"worker_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')))
  with check (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy model_calls_worker_delete on model_calls for delete to :"worker_role"
  using ((scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
-- decisions
create policy decisions_web_read on decisions for select to :"web_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy decisions_web_insert on decisions for insert to :"web_role"
  with check ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy decisions_web_update on decisions for update to :"web_role"
  using ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')))
  with check ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy decisions_web_delete on decisions for delete to :"web_role"
  using ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy decisions_worker_read on decisions for select to :"worker_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy decisions_worker_insert on decisions for insert to :"worker_role"
  with check (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy decisions_worker_update on decisions for update to :"worker_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')))
  with check (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy decisions_worker_delete on decisions for delete to :"worker_role"
  using ((scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
-- buy_rounds
create policy buy_rounds_web_read on buy_rounds for select to :"web_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy buy_rounds_web_insert on buy_rounds for insert to :"web_role"
  with check ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy buy_rounds_web_update on buy_rounds for update to :"web_role"
  using ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')))
  with check ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy buy_rounds_web_delete on buy_rounds for delete to :"web_role"
  using ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy buy_rounds_worker_read on buy_rounds for select to :"worker_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy buy_rounds_worker_insert on buy_rounds for insert to :"worker_role"
  with check (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy buy_rounds_worker_update on buy_rounds for update to :"worker_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')))
  with check (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy buy_rounds_worker_delete on buy_rounds for delete to :"worker_role"
  using ((scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
-- red_flags
create policy red_flags_web_read on red_flags for select to :"web_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy red_flags_web_insert on red_flags for insert to :"web_role"
  with check ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy red_flags_web_update on red_flags for update to :"web_role"
  using ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')))
  with check ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy red_flags_web_delete on red_flags for delete to :"web_role"
  using ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy red_flags_worker_read on red_flags for select to :"worker_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy red_flags_worker_insert on red_flags for insert to :"worker_role"
  with check (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy red_flags_worker_update on red_flags for update to :"worker_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')))
  with check (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy red_flags_worker_delete on red_flags for delete to :"worker_role"
  using ((scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
-- sell_proposals
create policy sell_proposals_web_read on sell_proposals for select to :"web_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy sell_proposals_web_insert on sell_proposals for insert to :"web_role"
  with check ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy sell_proposals_web_update on sell_proposals for update to :"web_role"
  using ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')))
  with check ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy sell_proposals_web_delete on sell_proposals for delete to :"web_role"
  using ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy sell_proposals_worker_read on sell_proposals for select to :"worker_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy sell_proposals_worker_insert on sell_proposals for insert to :"worker_role"
  with check (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy sell_proposals_worker_update on sell_proposals for update to :"worker_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')))
  with check (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy sell_proposals_worker_delete on sell_proposals for delete to :"worker_role"
  using ((scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
-- commands
create policy commands_web_read on commands for select to :"web_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy commands_web_insert on commands for insert to :"web_role"
  with check ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy commands_web_update on commands for update to :"web_role"
  using ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')))
  with check ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy commands_web_delete on commands for delete to :"web_role"
  using ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy commands_web_submit_live on commands for insert to :"web_role"
  with check (scope = 'live' and submitted_at = now() and verify_status = 'pending' and exec_status = 'pending' and verified_at is null and executed_at is null and reason is null);
create policy commands_worker_read on commands for select to :"worker_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy commands_worker_insert on commands for insert to :"worker_role"
  with check (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy commands_worker_update on commands for update to :"worker_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')))
  with check (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy commands_worker_delete on commands for delete to :"worker_role"
  using ((scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
-- order_intents
create policy order_intents_web_read on order_intents for select to :"web_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy order_intents_web_insert on order_intents for insert to :"web_role"
  with check ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy order_intents_web_update on order_intents for update to :"web_role"
  using ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')))
  with check ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy order_intents_web_delete on order_intents for delete to :"web_role"
  using ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy order_intents_worker_read on order_intents for select to :"worker_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy order_intents_worker_insert on order_intents for insert to :"worker_role"
  with check (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy order_intents_worker_update on order_intents for update to :"worker_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')))
  with check (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy order_intents_worker_delete on order_intents for delete to :"worker_role"
  using ((scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
-- fills
create policy fills_web_read on fills for select to :"web_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy fills_web_insert on fills for insert to :"web_role"
  with check ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy fills_web_update on fills for update to :"web_role"
  using ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')))
  with check ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy fills_web_delete on fills for delete to :"web_role"
  using ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy fills_worker_read on fills for select to :"worker_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy fills_worker_insert on fills for insert to :"worker_role"
  with check (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy fills_worker_update on fills for update to :"worker_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')))
  with check (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy fills_worker_delete on fills for delete to :"worker_role"
  using ((scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
-- account_snapshots
create policy account_snapshots_web_read on account_snapshots for select to :"web_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy account_snapshots_web_insert on account_snapshots for insert to :"web_role"
  with check ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy account_snapshots_web_update on account_snapshots for update to :"web_role"
  using ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')))
  with check ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy account_snapshots_web_delete on account_snapshots for delete to :"web_role"
  using ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy account_snapshots_worker_read on account_snapshots for select to :"worker_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy account_snapshots_worker_insert on account_snapshots for insert to :"worker_role"
  with check (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy account_snapshots_worker_update on account_snapshots for update to :"worker_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')))
  with check (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy account_snapshots_worker_delete on account_snapshots for delete to :"worker_role"
  using ((scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
-- corp_actions
create policy corp_actions_web_read on corp_actions for select to :"web_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy corp_actions_web_insert on corp_actions for insert to :"web_role"
  with check ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy corp_actions_web_update on corp_actions for update to :"web_role"
  using ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')))
  with check ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy corp_actions_web_delete on corp_actions for delete to :"web_role"
  using ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy corp_actions_worker_read on corp_actions for select to :"worker_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy corp_actions_worker_insert on corp_actions for insert to :"worker_role"
  with check (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy corp_actions_worker_update on corp_actions for update to :"worker_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')))
  with check (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy corp_actions_worker_delete on corp_actions for delete to :"worker_role"
  using ((scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
-- system_state
create policy system_state_web_read on system_state for select to :"web_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy system_state_web_insert on system_state for insert to :"web_role"
  with check ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy system_state_web_update on system_state for update to :"web_role"
  using ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')))
  with check ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy system_state_web_delete on system_state for delete to :"web_role"
  using ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy system_state_worker_read on system_state for select to :"worker_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy system_state_worker_insert on system_state for insert to :"worker_role"
  with check (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy system_state_worker_update on system_state for update to :"worker_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')))
  with check (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy system_state_worker_delete on system_state for delete to :"worker_role"
  using ((scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
-- state_events
create policy state_events_web_read on state_events for select to :"web_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy state_events_web_insert on state_events for insert to :"web_role"
  with check ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy state_events_web_update on state_events for update to :"web_role"
  using ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')))
  with check ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy state_events_web_delete on state_events for delete to :"web_role"
  using ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy state_events_worker_read on state_events for select to :"worker_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy state_events_worker_insert on state_events for insert to :"worker_role"
  with check (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy state_events_worker_update on state_events for update to :"worker_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')))
  with check (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy state_events_worker_delete on state_events for delete to :"worker_role"
  using ((scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
-- notifications
create policy notifications_web_read on notifications for select to :"web_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy notifications_web_insert on notifications for insert to :"web_role"
  with check ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy notifications_web_update on notifications for update to :"web_role"
  using ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')))
  with check ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy notifications_web_delete on notifications for delete to :"web_role"
  using ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy notifications_worker_read on notifications for select to :"worker_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy notifications_worker_insert on notifications for insert to :"worker_role"
  with check (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy notifications_worker_update on notifications for update to :"worker_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')))
  with check (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy notifications_worker_delete on notifications for delete to :"worker_role"
  using ((scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
-- delivery_attempts
create policy delivery_attempts_web_read on delivery_attempts for select to :"web_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy delivery_attempts_web_insert on delivery_attempts for insert to :"web_role"
  with check ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy delivery_attempts_web_update on delivery_attempts for update to :"web_role"
  using ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')))
  with check ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy delivery_attempts_web_delete on delivery_attempts for delete to :"web_role"
  using ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy delivery_attempts_worker_read on delivery_attempts for select to :"worker_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy delivery_attempts_worker_insert on delivery_attempts for insert to :"worker_role"
  with check (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy delivery_attempts_worker_update on delivery_attempts for update to :"worker_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')))
  with check (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy delivery_attempts_worker_delete on delivery_attempts for delete to :"worker_role"
  using ((scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
-- command_secrets
create policy command_secrets_web_read on command_secrets for select to :"web_role"
  using ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy command_secrets_web_insert on command_secrets for insert to :"web_role"
  with check ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy command_secrets_web_update on command_secrets for update to :"web_role"
  using ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')))
  with check ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy command_secrets_web_delete on command_secrets for delete to :"web_role"
  using ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy command_secrets_web_submit_live on command_secrets for insert to :"web_role"
  with check (scope = 'live');
create policy command_secrets_worker_read on command_secrets for select to :"worker_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy command_secrets_worker_insert on command_secrets for insert to :"worker_role"
  with check (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy command_secrets_worker_update on command_secrets for update to :"worker_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')))
  with check (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
-- 第二次审查 F3（原追加迁移 20261229070000，2026-12-29 并回引导迁移）：live 的动态码只有生产后台角色 prod_worker 能删（plan 3.1 权限表、S-04 的唯一例外）。
create policy command_secrets_worker_delete on command_secrets for delete to :"worker_role"
  using ((scope = 'live' and current_user = 'prod_worker') or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
-- totp_uses
create policy totp_uses_web_read on totp_uses for select to :"web_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy totp_uses_web_insert on totp_uses for insert to :"web_role"
  with check ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy totp_uses_web_update on totp_uses for update to :"web_role"
  using ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')))
  with check ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy totp_uses_web_delete on totp_uses for delete to :"web_role"
  using ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy totp_uses_worker_read on totp_uses for select to :"worker_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy totp_uses_worker_insert on totp_uses for insert to :"worker_role"
  with check (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy totp_uses_worker_update on totp_uses for update to :"worker_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')))
  with check (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy totp_uses_worker_delete on totp_uses for delete to :"worker_role"
  using ((scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
-- totp_locks
create policy totp_locks_web_read on totp_locks for select to :"web_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy totp_locks_web_insert on totp_locks for insert to :"web_role"
  with check ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy totp_locks_web_update on totp_locks for update to :"web_role"
  using ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')))
  with check ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy totp_locks_web_delete on totp_locks for delete to :"web_role"
  using ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy totp_locks_worker_read on totp_locks for select to :"worker_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy totp_locks_worker_insert on totp_locks for insert to :"worker_role"
  with check (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy totp_locks_worker_update on totp_locks for update to :"worker_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')))
  with check (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy totp_locks_worker_delete on totp_locks for delete to :"worker_role"
  using ((scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
-- job_runs
create policy job_runs_web_read on job_runs for select to :"web_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy job_runs_web_insert on job_runs for insert to :"web_role"
  with check ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy job_runs_web_update on job_runs for update to :"web_role"
  using ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')))
  with check ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy job_runs_web_delete on job_runs for delete to :"web_role"
  using ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy job_runs_worker_read on job_runs for select to :"worker_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy job_runs_worker_insert on job_runs for insert to :"worker_role"
  with check (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy job_runs_worker_update on job_runs for update to :"worker_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')))
  with check (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy job_runs_worker_delete on job_runs for delete to :"worker_role"
  using ((scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
-- scan_receipts
create policy scan_receipts_web_read on scan_receipts for select to :"web_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy scan_receipts_web_insert on scan_receipts for insert to :"web_role"
  with check ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy scan_receipts_web_update on scan_receipts for update to :"web_role"
  using ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')))
  with check ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy scan_receipts_web_delete on scan_receipts for delete to :"web_role"
  using ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy scan_receipts_worker_read on scan_receipts for select to :"worker_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy scan_receipts_worker_insert on scan_receipts for insert to :"worker_role"
  with check (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy scan_receipts_worker_update on scan_receipts for update to :"worker_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')))
  with check (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy scan_receipts_worker_delete on scan_receipts for delete to :"worker_role"
  using ((scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
-- trial_runs
create policy trial_runs_web_read on trial_runs for select to :"web_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy trial_runs_web_insert on trial_runs for insert to :"web_role"
  with check ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy trial_runs_web_update on trial_runs for update to :"web_role"
  using ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')))
  with check ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy trial_runs_web_delete on trial_runs for delete to :"web_role"
  using ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy trial_runs_worker_read on trial_runs for select to :"worker_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy trial_runs_worker_insert on trial_runs for insert to :"worker_role"
  with check (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy trial_runs_worker_update on trial_runs for update to :"worker_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')))
  with check (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy trial_runs_worker_delete on trial_runs for delete to :"worker_role"
  using ((scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
-- trade_reviews
create policy trade_reviews_web_read on trade_reviews for select to :"web_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy trade_reviews_web_insert on trade_reviews for insert to :"web_role"
  with check ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy trade_reviews_web_update on trade_reviews for update to :"web_role"
  using ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')))
  with check ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy trade_reviews_web_delete on trade_reviews for delete to :"web_role"
  using ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy trade_reviews_worker_read on trade_reviews for select to :"worker_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy trade_reviews_worker_insert on trade_reviews for insert to :"worker_role"
  with check (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy trade_reviews_worker_update on trade_reviews for update to :"worker_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')))
  with check (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy trade_reviews_worker_delete on trade_reviews for delete to :"worker_role"
  using ((scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
-- real_chain_records
create policy real_chain_records_web_read on real_chain_records for select to :"web_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy real_chain_records_web_insert on real_chain_records for insert to :"web_role"
  with check ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy real_chain_records_web_update on real_chain_records for update to :"web_role"
  using ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')))
  with check ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy real_chain_records_web_delete on real_chain_records for delete to :"web_role"
  using ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy real_chain_records_worker_read on real_chain_records for select to :"worker_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy real_chain_records_worker_insert on real_chain_records for insert to :"worker_role"
  with check (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy real_chain_records_worker_update on real_chain_records for update to :"worker_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')))
  with check (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy real_chain_records_worker_delete on real_chain_records for delete to :"worker_role"
  using ((scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
-- e2e_runs
create policy e2e_runs_web_read on e2e_runs for select to :"web_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy e2e_runs_web_insert on e2e_runs for insert to :"web_role"
  with check ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy e2e_runs_web_update on e2e_runs for update to :"web_role"
  using ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')))
  with check ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy e2e_runs_web_delete on e2e_runs for delete to :"web_role"
  using ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy e2e_runs_worker_read on e2e_runs for select to :"worker_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy e2e_runs_worker_insert on e2e_runs for insert to :"worker_role"
  with check (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy e2e_runs_worker_update on e2e_runs for update to :"worker_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')))
  with check (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy e2e_runs_worker_delete on e2e_runs for delete to :"worker_role"
  using ((scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
-- followers
create policy followers_web_read on followers for select to :"web_role"
  using ((scope = 'live' or (scope like 'e2e-%' and current_user in ('test_web', 'preview_web'))) and (current_setting('app.viewer', true) in ('owner', 'system') or id::text = current_setting('app.follower_id', true)));
create policy followers_web_insert on followers for insert to :"web_role"
  with check ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')) and (current_setting('app.viewer', true) in ('owner', 'system') or id::text = current_setting('app.follower_id', true)));
create policy followers_web_update on followers for update to :"web_role"
  using ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')) and (current_setting('app.viewer', true) in ('owner', 'system') or id::text = current_setting('app.follower_id', true)))
  with check ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')) and (current_setting('app.viewer', true) in ('owner', 'system') or id::text = current_setting('app.follower_id', true)));
create policy followers_web_delete on followers for delete to :"web_role"
  using ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')) and (current_setting('app.viewer', true) in ('owner', 'system') or id::text = current_setting('app.follower_id', true)));
create policy followers_worker_read on followers for select to :"worker_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy followers_worker_insert on followers for insert to :"worker_role"
  with check (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy followers_worker_update on followers for update to :"worker_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')))
  with check (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy followers_worker_delete on followers for delete to :"worker_role"
  using ((scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
-- follow_claims
create policy follow_claims_web_read on follow_claims for select to :"web_role"
  using ((scope = 'live' or (scope like 'e2e-%' and current_user in ('test_web', 'preview_web'))) and (current_setting('app.viewer', true) in ('owner', 'system') or follower_id::text = current_setting('app.follower_id', true)));
create policy follow_claims_web_insert on follow_claims for insert to :"web_role"
  with check ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')) and (current_setting('app.viewer', true) in ('owner', 'system') or follower_id::text = current_setting('app.follower_id', true)));
create policy follow_claims_web_update on follow_claims for update to :"web_role"
  using ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')) and (current_setting('app.viewer', true) in ('owner', 'system') or follower_id::text = current_setting('app.follower_id', true)))
  with check ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')) and (current_setting('app.viewer', true) in ('owner', 'system') or follower_id::text = current_setting('app.follower_id', true)));
create policy follow_claims_web_delete on follow_claims for delete to :"web_role"
  using ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')) and (current_setting('app.viewer', true) in ('owner', 'system') or follower_id::text = current_setting('app.follower_id', true)));
create policy follow_claims_web_submit_live on follow_claims for insert to :"web_role"
  with check (scope = 'live' and follower_id::text = current_setting('app.follower_id', true) and registered_at = now() and status = 'searching' and tx_hash is null and block_time is null and reason is null);
create policy follow_claims_worker_read on follow_claims for select to :"worker_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy follow_claims_worker_insert on follow_claims for insert to :"worker_role"
  with check (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy follow_claims_worker_update on follow_claims for update to :"worker_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')))
  with check (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy follow_claims_worker_delete on follow_claims for delete to :"worker_role"
  using ((scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
-- follow_deposits
create policy follow_deposits_web_read on follow_deposits for select to :"web_role"
  using ((scope = 'live' or (scope like 'e2e-%' and current_user in ('test_web', 'preview_web'))) and (current_setting('app.viewer', true) in ('owner', 'system') or follower_id::text = current_setting('app.follower_id', true)));
create policy follow_deposits_web_insert on follow_deposits for insert to :"web_role"
  with check ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')) and (current_setting('app.viewer', true) in ('owner', 'system') or follower_id::text = current_setting('app.follower_id', true)));
create policy follow_deposits_web_update on follow_deposits for update to :"web_role"
  using ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')) and (current_setting('app.viewer', true) in ('owner', 'system') or follower_id::text = current_setting('app.follower_id', true)))
  with check ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')) and (current_setting('app.viewer', true) in ('owner', 'system') or follower_id::text = current_setting('app.follower_id', true)));
create policy follow_deposits_web_delete on follow_deposits for delete to :"web_role"
  using ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')) and (current_setting('app.viewer', true) in ('owner', 'system') or follower_id::text = current_setting('app.follower_id', true)));
create policy follow_deposits_worker_read on follow_deposits for select to :"worker_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy follow_deposits_worker_insert on follow_deposits for insert to :"worker_role"
  with check (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy follow_deposits_worker_update on follow_deposits for update to :"worker_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')))
  with check (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy follow_deposits_worker_delete on follow_deposits for delete to :"worker_role"
  using ((scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
-- follow_locks
create policy follow_locks_web_read on follow_locks for select to :"web_role"
  using ((scope = 'live' or (scope like 'e2e-%' and current_user in ('test_web', 'preview_web'))) and current_setting('app.viewer', true) in ('owner', 'system'));
create policy follow_locks_web_insert on follow_locks for insert to :"web_role"
  with check ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')) and current_setting('app.viewer', true) in ('owner', 'system'));
create policy follow_locks_web_update on follow_locks for update to :"web_role"
  using ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')) and current_setting('app.viewer', true) in ('owner', 'system'))
  with check ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')) and current_setting('app.viewer', true) in ('owner', 'system'));
create policy follow_locks_web_delete on follow_locks for delete to :"web_role"
  using ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')) and current_setting('app.viewer', true) in ('owner', 'system'));
create policy follow_locks_worker_read on follow_locks for select to :"worker_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy follow_locks_worker_insert on follow_locks for insert to :"worker_role"
  with check (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy follow_locks_worker_update on follow_locks for update to :"worker_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')))
  with check (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy follow_locks_worker_delete on follow_locks for delete to :"worker_role"
  using ((scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
-- follow_allocations
create policy follow_allocations_web_read on follow_allocations for select to :"web_role"
  using ((scope = 'live' or (scope like 'e2e-%' and current_user in ('test_web', 'preview_web'))) and (current_setting('app.viewer', true) in ('owner', 'system') or holder = current_setting('app.follower_id', true)));
create policy follow_allocations_web_insert on follow_allocations for insert to :"web_role"
  with check ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')) and (current_setting('app.viewer', true) in ('owner', 'system') or holder = current_setting('app.follower_id', true)));
create policy follow_allocations_web_update on follow_allocations for update to :"web_role"
  using ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')) and (current_setting('app.viewer', true) in ('owner', 'system') or holder = current_setting('app.follower_id', true)))
  with check ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')) and (current_setting('app.viewer', true) in ('owner', 'system') or holder = current_setting('app.follower_id', true)));
create policy follow_allocations_web_delete on follow_allocations for delete to :"web_role"
  using ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')) and (current_setting('app.viewer', true) in ('owner', 'system') or holder = current_setting('app.follower_id', true)));
create policy follow_allocations_worker_read on follow_allocations for select to :"worker_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy follow_allocations_worker_insert on follow_allocations for insert to :"worker_role"
  with check (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy follow_allocations_worker_update on follow_allocations for update to :"worker_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')))
  with check (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy follow_allocations_worker_delete on follow_allocations for delete to :"worker_role"
  using ((scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
-- redemptions
create policy redemptions_web_read on redemptions for select to :"web_role"
  using ((scope = 'live' or (scope like 'e2e-%' and current_user in ('test_web', 'preview_web'))) and (current_setting('app.viewer', true) in ('owner', 'system') or follower_id::text = current_setting('app.follower_id', true)));
create policy redemptions_web_insert on redemptions for insert to :"web_role"
  with check ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')) and (current_setting('app.viewer', true) in ('owner', 'system') or follower_id::text = current_setting('app.follower_id', true)));
create policy redemptions_web_update on redemptions for update to :"web_role"
  using ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')) and (current_setting('app.viewer', true) in ('owner', 'system') or follower_id::text = current_setting('app.follower_id', true)))
  with check ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')) and (current_setting('app.viewer', true) in ('owner', 'system') or follower_id::text = current_setting('app.follower_id', true)));
create policy redemptions_web_delete on redemptions for delete to :"web_role"
  using ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')) and (current_setting('app.viewer', true) in ('owner', 'system') or follower_id::text = current_setting('app.follower_id', true)));
create policy redemptions_web_submit_live on redemptions for insert to :"web_role"
  with check (scope = 'live' and follower_id::text = current_setting('app.follower_id', true) and trigger_kind = 'self' and submitted_at = now() and verify_status = 'pending' and exec_status = 'pending' and sold_shares = 0 and sell_days = 0);
create policy redemptions_worker_read on redemptions for select to :"worker_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy redemptions_worker_insert on redemptions for insert to :"worker_role"
  with check (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy redemptions_worker_update on redemptions for update to :"worker_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')))
  with check (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy redemptions_worker_delete on redemptions for delete to :"worker_role"
  using ((scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
-- redeem_nonces
create policy redeem_nonces_web_read on redeem_nonces for select to :"web_role"
  using ((scope = 'live' or (scope like 'e2e-%' and current_user in ('test_web', 'preview_web'))) and (current_setting('app.viewer', true) in ('owner', 'system') or follower_id::text = current_setting('app.follower_id', true)));
create policy redeem_nonces_web_insert on redeem_nonces for insert to :"web_role"
  with check ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')) and (current_setting('app.viewer', true) in ('owner', 'system') or follower_id::text = current_setting('app.follower_id', true)));
create policy redeem_nonces_web_update on redeem_nonces for update to :"web_role"
  using ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')) and (current_setting('app.viewer', true) in ('owner', 'system') or follower_id::text = current_setting('app.follower_id', true)))
  with check ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')) and (current_setting('app.viewer', true) in ('owner', 'system') or follower_id::text = current_setting('app.follower_id', true)));
create policy redeem_nonces_web_delete on redeem_nonces for delete to :"web_role"
  using ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')) and (current_setting('app.viewer', true) in ('owner', 'system') or follower_id::text = current_setting('app.follower_id', true)));
create policy redeem_nonces_web_submit_live on redeem_nonces for insert to :"web_role"
  with check (scope = 'live' and follower_id::text = current_setting('app.follower_id', true) and used_at = now());
create policy redeem_nonces_worker_read on redeem_nonces for select to :"worker_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy redeem_nonces_worker_insert on redeem_nonces for insert to :"worker_role"
  with check (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy redeem_nonces_worker_update on redeem_nonces for update to :"worker_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')))
  with check (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy redeem_nonces_worker_delete on redeem_nonces for delete to :"worker_role"
  using ((scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
-- payouts
create policy payouts_web_read on payouts for select to :"web_role"
  using ((scope = 'live' or (scope like 'e2e-%' and current_user in ('test_web', 'preview_web'))) and (current_setting('app.viewer', true) in ('owner', 'system') or follower_id::text = current_setting('app.follower_id', true)));
create policy payouts_web_insert on payouts for insert to :"web_role"
  with check ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')) and (current_setting('app.viewer', true) in ('owner', 'system') or follower_id::text = current_setting('app.follower_id', true)));
create policy payouts_web_update on payouts for update to :"web_role"
  using ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')) and (current_setting('app.viewer', true) in ('owner', 'system') or follower_id::text = current_setting('app.follower_id', true)))
  with check ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')) and (current_setting('app.viewer', true) in ('owner', 'system') or follower_id::text = current_setting('app.follower_id', true)));
create policy payouts_web_delete on payouts for delete to :"web_role"
  using ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')) and (current_setting('app.viewer', true) in ('owner', 'system') or follower_id::text = current_setting('app.follower_id', true)));
create policy payouts_worker_read on payouts for select to :"worker_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy payouts_worker_insert on payouts for insert to :"worker_role"
  with check (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy payouts_worker_update on payouts for update to :"worker_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')))
  with check (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy payouts_worker_delete on payouts for delete to :"worker_role"
  using ((scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
-- chain_checks
create policy chain_checks_web_read on chain_checks for select to :"web_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy chain_checks_web_insert on chain_checks for insert to :"web_role"
  with check ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy chain_checks_web_update on chain_checks for update to :"web_role"
  using ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')))
  with check ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy chain_checks_web_delete on chain_checks for delete to :"web_role"
  using ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy chain_checks_worker_read on chain_checks for select to :"worker_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy chain_checks_worker_insert on chain_checks for insert to :"worker_role"
  with check (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy chain_checks_worker_update on chain_checks for update to :"worker_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')))
  with check (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy chain_checks_worker_delete on chain_checks for delete to :"worker_role"
  using ((scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
-- holder_ledger
create policy holder_ledger_web_read on holder_ledger for select to :"web_role"
  using ((scope = 'live' or (scope like 'e2e-%' and current_user in ('test_web', 'preview_web'))) and (current_setting('app.viewer', true) in ('owner', 'system') or holder = current_setting('app.follower_id', true)));
create policy holder_ledger_web_insert on holder_ledger for insert to :"web_role"
  with check ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')) and (current_setting('app.viewer', true) in ('owner', 'system') or holder = current_setting('app.follower_id', true)));
create policy holder_ledger_web_update on holder_ledger for update to :"web_role"
  using ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')) and (current_setting('app.viewer', true) in ('owner', 'system') or holder = current_setting('app.follower_id', true)))
  with check ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')) and (current_setting('app.viewer', true) in ('owner', 'system') or holder = current_setting('app.follower_id', true)));
create policy holder_ledger_web_delete on holder_ledger for delete to :"web_role"
  using ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')) and (current_setting('app.viewer', true) in ('owner', 'system') or holder = current_setting('app.follower_id', true)));
create policy holder_ledger_worker_read on holder_ledger for select to :"worker_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy holder_ledger_worker_insert on holder_ledger for insert to :"worker_role"
  with check (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy holder_ledger_worker_update on holder_ledger for update to :"worker_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')))
  with check (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy holder_ledger_worker_delete on holder_ledger for delete to :"worker_role"
  using ((scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
-- holder_ledger_moves
create policy holder_ledger_moves_web_read on holder_ledger_moves for select to :"web_role"
  using ((scope = 'live' or (scope like 'e2e-%' and current_user in ('test_web', 'preview_web'))) and (current_setting('app.viewer', true) in ('owner', 'system') or holder = current_setting('app.follower_id', true)));
create policy holder_ledger_moves_web_insert on holder_ledger_moves for insert to :"web_role"
  with check ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')) and (current_setting('app.viewer', true) in ('owner', 'system') or holder = current_setting('app.follower_id', true)));
create policy holder_ledger_moves_web_update on holder_ledger_moves for update to :"web_role"
  using ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')) and (current_setting('app.viewer', true) in ('owner', 'system') or holder = current_setting('app.follower_id', true)))
  with check ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')) and (current_setting('app.viewer', true) in ('owner', 'system') or holder = current_setting('app.follower_id', true)));
create policy holder_ledger_moves_web_delete on holder_ledger_moves for delete to :"web_role"
  using ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')) and (current_setting('app.viewer', true) in ('owner', 'system') or holder = current_setting('app.follower_id', true)));
create policy holder_ledger_moves_worker_read on holder_ledger_moves for select to :"worker_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy holder_ledger_moves_worker_insert on holder_ledger_moves for insert to :"worker_role"
  with check (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy holder_ledger_moves_worker_update on holder_ledger_moves for update to :"worker_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')))
  with check (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy holder_ledger_moves_worker_delete on holder_ledger_moves for delete to :"worker_role"
  using ((scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
-- privy_accounts
create policy privy_accounts_web_read on privy_accounts for select to :"web_role"
  using ((scope = 'live' or (scope like 'e2e-%' and current_user in ('test_web', 'preview_web'))) and current_setting('app.viewer', true) in ('owner', 'system'));
create policy privy_accounts_web_insert on privy_accounts for insert to :"web_role"
  with check ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')) and current_setting('app.viewer', true) in ('owner', 'system'));
create policy privy_accounts_web_update on privy_accounts for update to :"web_role"
  using ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')) and current_setting('app.viewer', true) in ('owner', 'system'))
  with check ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')) and current_setting('app.viewer', true) in ('owner', 'system'));
create policy privy_accounts_web_delete on privy_accounts for delete to :"web_role"
  using ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')) and current_setting('app.viewer', true) in ('owner', 'system'));
create policy privy_accounts_web_submit_live on privy_accounts for insert to :"web_role"
  with check (scope = 'live' and current_setting('app.viewer', true) = 'system');
create policy privy_accounts_worker_read on privy_accounts for select to :"worker_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy privy_accounts_worker_insert on privy_accounts for insert to :"worker_role"
  with check (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy privy_accounts_worker_update on privy_accounts for update to :"worker_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')))
  with check (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy privy_accounts_worker_delete on privy_accounts for delete to :"worker_role"
  using ((scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));

-- scope 一经写入就不能改（a4 审计 F3，原追加迁移 20261229082335，2026-12-29 并回引导迁移）。上面的 UPDATE 放行策略分别核对改前（USING）和改后（WITH CHECK）的范围，
-- test_worker 对 live 和 e2e- 都能写，单靠它们能把一行 live 改成 e2e-（落进可删的范围），反过来也行，plan 3.1 的权限表与 6.1 S-04 的删除边界就被绕开了。
-- 所以每张表另加一条限制性 UPDATE 策略：改后的 scope 必须等于同一编号的行在这条语句开始时的 scope（策略里的子查询看的是语句开始时的快照，即改前的行）。
-- 子查询用列别名 prior (old_id, old_scope) 给表的前两列（每张表都是 id、scope）改名，于是不带限定的 id 指向正在更新的那一行；改了 id 的更新找不到改前的行，同样被拒。
-- 只限制，不放开：和放行策略同时满足才能更新。
create policy disclosures_scope_fixed on disclosures as restrictive for update to :"web_role", :"worker_role"
  with check (scope = (select old_scope from disclosures as prior (old_id, old_scope) where old_id = id));
create policy disclosure_documents_scope_fixed on disclosure_documents as restrictive for update to :"web_role", :"worker_role"
  with check (scope = (select old_scope from disclosure_documents as prior (old_id, old_scope) where old_id = id));
create policy facts_scope_fixed on facts as restrictive for update to :"web_role", :"worker_role"
  with check (scope = (select old_scope from facts as prior (old_id, old_scope) where old_id = id));
create policy model_calls_scope_fixed on model_calls as restrictive for update to :"web_role", :"worker_role"
  with check (scope = (select old_scope from model_calls as prior (old_id, old_scope) where old_id = id));
create policy decisions_scope_fixed on decisions as restrictive for update to :"web_role", :"worker_role"
  with check (scope = (select old_scope from decisions as prior (old_id, old_scope) where old_id = id));
create policy buy_rounds_scope_fixed on buy_rounds as restrictive for update to :"web_role", :"worker_role"
  with check (scope = (select old_scope from buy_rounds as prior (old_id, old_scope) where old_id = id));
create policy red_flags_scope_fixed on red_flags as restrictive for update to :"web_role", :"worker_role"
  with check (scope = (select old_scope from red_flags as prior (old_id, old_scope) where old_id = id));
create policy sell_proposals_scope_fixed on sell_proposals as restrictive for update to :"web_role", :"worker_role"
  with check (scope = (select old_scope from sell_proposals as prior (old_id, old_scope) where old_id = id));
create policy commands_scope_fixed on commands as restrictive for update to :"web_role", :"worker_role"
  with check (scope = (select old_scope from commands as prior (old_id, old_scope) where old_id = id));
create policy order_intents_scope_fixed on order_intents as restrictive for update to :"web_role", :"worker_role"
  with check (scope = (select old_scope from order_intents as prior (old_id, old_scope) where old_id = id));
create policy fills_scope_fixed on fills as restrictive for update to :"web_role", :"worker_role"
  with check (scope = (select old_scope from fills as prior (old_id, old_scope) where old_id = id));
create policy account_snapshots_scope_fixed on account_snapshots as restrictive for update to :"web_role", :"worker_role"
  with check (scope = (select old_scope from account_snapshots as prior (old_id, old_scope) where old_id = id));
create policy corp_actions_scope_fixed on corp_actions as restrictive for update to :"web_role", :"worker_role"
  with check (scope = (select old_scope from corp_actions as prior (old_id, old_scope) where old_id = id));
create policy system_state_scope_fixed on system_state as restrictive for update to :"web_role", :"worker_role"
  with check (scope = (select old_scope from system_state as prior (old_id, old_scope) where old_id = id));
create policy state_events_scope_fixed on state_events as restrictive for update to :"web_role", :"worker_role"
  with check (scope = (select old_scope from state_events as prior (old_id, old_scope) where old_id = id));
create policy notifications_scope_fixed on notifications as restrictive for update to :"web_role", :"worker_role"
  with check (scope = (select old_scope from notifications as prior (old_id, old_scope) where old_id = id));
create policy delivery_attempts_scope_fixed on delivery_attempts as restrictive for update to :"web_role", :"worker_role"
  with check (scope = (select old_scope from delivery_attempts as prior (old_id, old_scope) where old_id = id));
create policy command_secrets_scope_fixed on command_secrets as restrictive for update to :"web_role", :"worker_role"
  with check (scope = (select old_scope from command_secrets as prior (old_id, old_scope) where old_id = id));
create policy totp_uses_scope_fixed on totp_uses as restrictive for update to :"web_role", :"worker_role"
  with check (scope = (select old_scope from totp_uses as prior (old_id, old_scope) where old_id = id));
create policy totp_locks_scope_fixed on totp_locks as restrictive for update to :"web_role", :"worker_role"
  with check (scope = (select old_scope from totp_locks as prior (old_id, old_scope) where old_id = id));
create policy job_runs_scope_fixed on job_runs as restrictive for update to :"web_role", :"worker_role"
  with check (scope = (select old_scope from job_runs as prior (old_id, old_scope) where old_id = id));
create policy scan_receipts_scope_fixed on scan_receipts as restrictive for update to :"web_role", :"worker_role"
  with check (scope = (select old_scope from scan_receipts as prior (old_id, old_scope) where old_id = id));
create policy trial_runs_scope_fixed on trial_runs as restrictive for update to :"web_role", :"worker_role"
  with check (scope = (select old_scope from trial_runs as prior (old_id, old_scope) where old_id = id));
create policy trade_reviews_scope_fixed on trade_reviews as restrictive for update to :"web_role", :"worker_role"
  with check (scope = (select old_scope from trade_reviews as prior (old_id, old_scope) where old_id = id));
create policy real_chain_records_scope_fixed on real_chain_records as restrictive for update to :"web_role", :"worker_role"
  with check (scope = (select old_scope from real_chain_records as prior (old_id, old_scope) where old_id = id));
create policy e2e_runs_scope_fixed on e2e_runs as restrictive for update to :"web_role", :"worker_role"
  with check (scope = (select old_scope from e2e_runs as prior (old_id, old_scope) where old_id = id));
create policy followers_scope_fixed on followers as restrictive for update to :"web_role", :"worker_role"
  with check (scope = (select old_scope from followers as prior (old_id, old_scope) where old_id = id));
create policy follow_claims_scope_fixed on follow_claims as restrictive for update to :"web_role", :"worker_role"
  with check (scope = (select old_scope from follow_claims as prior (old_id, old_scope) where old_id = id));
create policy follow_deposits_scope_fixed on follow_deposits as restrictive for update to :"web_role", :"worker_role"
  with check (scope = (select old_scope from follow_deposits as prior (old_id, old_scope) where old_id = id));
create policy follow_locks_scope_fixed on follow_locks as restrictive for update to :"web_role", :"worker_role"
  with check (scope = (select old_scope from follow_locks as prior (old_id, old_scope) where old_id = id));
create policy follow_allocations_scope_fixed on follow_allocations as restrictive for update to :"web_role", :"worker_role"
  with check (scope = (select old_scope from follow_allocations as prior (old_id, old_scope) where old_id = id));
create policy redemptions_scope_fixed on redemptions as restrictive for update to :"web_role", :"worker_role"
  with check (scope = (select old_scope from redemptions as prior (old_id, old_scope) where old_id = id));
create policy redeem_nonces_scope_fixed on redeem_nonces as restrictive for update to :"web_role", :"worker_role"
  with check (scope = (select old_scope from redeem_nonces as prior (old_id, old_scope) where old_id = id));
create policy payouts_scope_fixed on payouts as restrictive for update to :"web_role", :"worker_role"
  with check (scope = (select old_scope from payouts as prior (old_id, old_scope) where old_id = id));
create policy chain_checks_scope_fixed on chain_checks as restrictive for update to :"web_role", :"worker_role"
  with check (scope = (select old_scope from chain_checks as prior (old_id, old_scope) where old_id = id));
create policy holder_ledger_scope_fixed on holder_ledger as restrictive for update to :"web_role", :"worker_role"
  with check (scope = (select old_scope from holder_ledger as prior (old_id, old_scope) where old_id = id));
create policy holder_ledger_moves_scope_fixed on holder_ledger_moves as restrictive for update to :"web_role", :"worker_role"
  with check (scope = (select old_scope from holder_ledger_moves as prior (old_id, old_scope) where old_id = id));
create policy privy_accounts_scope_fixed on privy_accounts as restrictive for update to :"web_role", :"worker_role"
  with check (scope = (select old_scope from privy_accounts as prior (old_id, old_scope) where old_id = id));
