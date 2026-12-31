-- prices 板块的两张表（plan 3.1、4.1）：price_bars（两源日线，按最近一次运行时的复权口径）与 price_readings（每个交易日一条读数，W-05）。
-- 列照 src/lib/contracts/price-reading.ts 开头的最小集合；行级权限照地基迁移的写法，策略同时看 scope 与 current_user：
-- 测试角色对 e2e- 行可读写可删（S-04 的口径），live 行网页只读、后台可读写不能删。拆合股后整体改写用 upsert，不需要删 live 行。

create table price_bars (
  id uuid primary key default gen_random_uuid(),
  scope text not null,
  produced_by text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  trading_day date not null,
  source text not null,
  close numeric,
  adj_close numeric not null,
  check (scope = 'live' or scope like 'e2e-%'),
  check (source in ('tiingo', 'alpaca')),
  check (adj_close > 0 and (close is null or close > 0)),
  unique (scope, source, trading_day)
);

create table price_readings (
  id uuid primary key default gen_random_uuid(),
  scope text not null,
  produced_by text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  trading_day date not null,
  close_primary numeric,
  close_secondary numeric,
  source_primary text not null default '',
  source_secondary text not null default '',
  usable boolean not null default false,
  high_13w numeric,
  ma_10w numeric,
  ma_10m numeric,
  breakout numeric,
  weekly_signal boolean not null default false,
  monthly_signal boolean not null default false,
  reason text,
  check (scope = 'live' or scope like 'e2e-%'),
  unique (scope, trading_day)
);

alter table price_bars enable row level security;
alter table price_readings enable row level security;
grant select, insert, update, delete on price_bars, price_readings to :"web_role", :"worker_role";

-- price_bars
create policy price_bars_web_read on price_bars for select to :"web_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy price_bars_web_insert on price_bars for insert to :"web_role"
  with check ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy price_bars_web_update on price_bars for update to :"web_role"
  using ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')))
  with check ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy price_bars_web_delete on price_bars for delete to :"web_role"
  using ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy price_bars_worker_read on price_bars for select to :"worker_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy price_bars_worker_insert on price_bars for insert to :"worker_role"
  with check (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy price_bars_worker_update on price_bars for update to :"worker_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')))
  with check (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy price_bars_worker_delete on price_bars for delete to :"worker_role"
  using ((scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy price_bars_scope_fixed on price_bars as restrictive for update to :"web_role", :"worker_role"
  with check (scope = (select old_scope from price_bars as prior (old_id, old_scope) where old_id = id));

-- price_readings
create policy price_readings_web_read on price_readings for select to :"web_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy price_readings_web_insert on price_readings for insert to :"web_role"
  with check ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy price_readings_web_update on price_readings for update to :"web_role"
  using ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')))
  with check ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy price_readings_web_delete on price_readings for delete to :"web_role"
  using ((scope like 'e2e-%' and current_user in ('test_web', 'preview_web')));
create policy price_readings_worker_read on price_readings for select to :"worker_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy price_readings_worker_insert on price_readings for insert to :"worker_role"
  with check (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy price_readings_worker_update on price_readings for update to :"worker_role"
  using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')))
  with check (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy price_readings_worker_delete on price_readings for delete to :"worker_role"
  using ((scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
create policy price_readings_scope_fixed on price_readings as restrictive for update to :"web_role", :"worker_role"
  with check (scope = (select old_scope from price_readings as prior (old_id, old_scope) where old_id = id));
