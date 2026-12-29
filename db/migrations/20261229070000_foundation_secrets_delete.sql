-- 第二次审查 F3：command_secrets 的 live 行只有生产后台角色 prod_worker 能删（plan 3.1 权限表、S-04 的唯一例外）。
-- 原来的删除策略对 live 不看角色，test_worker、preview_worker 也能删 live 行。已有迁移不改、追加迁移只许加法，
-- 所以加一条限制性策略（和原来的放行策略同时满足才能删）：不是 live 的行照旧，live 行只有 prod_worker。
create policy command_secrets_worker_delete_live_prod on command_secrets as restrictive for delete to :"worker_role"
  using (scope <> 'live' or current_user = 'prod_worker');
