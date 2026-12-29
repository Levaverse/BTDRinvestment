-- a4 审计 F3：scope 一经写入就不能改。原来的 UPDATE 策略分别核对改前（USING）和改后（WITH CHECK）的范围，
-- test_worker 对 live 和 e2e- 都能写，所以能把一行 live 改成 e2e-（落进可删的范围），反过来也行；plan 3.1 的权限表与 6.1 S-04 的删除边界就被绕开了。
-- 已有迁移不改、追加迁移只许加法（模板 migration-sql.mjs 的白名单），所以每张表加一条限制性 UPDATE 策略：
-- 改后的 scope 必须等于同一编号的行在这条语句开始时的 scope（策略里的子查询看的是语句开始时的快照，即改前的行）。
-- 白名单不许写带点的限定名，子查询用列别名 prior (old_id, old_scope) 给表的前两列（每张表都是 id、scope）改名，
-- 于是不带限定的 id 指向正在更新的那一行。改了 id 的更新找不到改前的行，同样被拒。
-- 只限制，不放开：和原来的放行策略同时满足才能更新。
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

-- a4 审计 F4：plan 2.9 Q8"一笔链上转账只能核销一张付款单"。原来的 payouts_tx_once 不含 mismatch（少付），
-- 少付时这笔转账已经核销了部分金额（另生成补付单补差额），同链同交易编号却还能再记到另一张已付单上。
-- 新的唯一索引把 mismatch 也算作"已核销"：awaiting_chain（核对中，占着）、paid、mismatch、overpaid、settled。
-- 核对没通过、不核销的凭证（收款地址、链、币种对不上，转账早于付款单等）不记 mismatch：付款单回到 pending，
-- 这笔交易编号不被占用；mismatch 只表示金额少付（plan 2.9"少付：显示'金额不符'"）。旧索引是新索引的子集，留着不删。
create unique index payouts_tx_applied_once on payouts (scope, chain_id, tx_hash) where tx_hash is not null and status in ('awaiting_chain', 'paid', 'mismatch', 'overpaid', 'settled');
