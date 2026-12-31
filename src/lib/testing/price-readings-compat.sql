-- W-05 兼容表（E1b G-g4-01、G-g6-10、G-g7-02；发起人 E1b 答复照推荐）：只装进一次性测试库，供 E1c 跑参考验收、E2 演练 W-05 占位读回。
-- 正式的 price_readings 由 prices 自己的迁移交付（plan 3.1、4.1），这份文件不进 db/migrations，也不许装进共享测试库或生产库：
-- 共享测试库里有了它，prices 的迁移就建不了表。装之前先确认目标是一次性库；用完用 drop 那一段删掉（scripts/w05-compat.mjs --drop）。
-- 列照 src/lib/contracts/price-reading.ts 开头列的最小集合；行级权限照地基迁移的写法，策略同时看 scope 与 current_user，
-- 测试角色对 e2e- 行可读写可删（S-04 的口径），live 行网页只读、后台可读写不能删。角色占位 :"web_role"、:"worker_role" 由调用方替换。
do $$
begin
  if to_regclass('price_readings') is not null then
    raise exception 'price_readings 已存在：这个库已有 prices 的正式表（或已装过兼容表），不再装';
  end if;
  if current_schema() like '%prod%' or current_user like 'prod\_%' then
    raise exception '兼容表只给一次性测试库，不装进生产 schema';
  end if;
end $$;

create table price_readings (
  id uuid primary key default gen_random_uuid(),
  scope text not null,
  produced_by text not null,
  created_at timestamptz not null default now(),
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
alter table price_readings enable row level security;
grant select, insert, update, delete on price_readings to :"web_role", :"worker_role";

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
-- 兼容表的标记（E1b 第二轮 G2-g7-07）：scripts/w05-compat.mjs --drop 只删带这个标记的 price_readings，prices 的正式表没有它。
comment on table price_readings is 'btdr:w05-compat';
