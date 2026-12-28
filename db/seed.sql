-- 测试库种子（只给 business_test；生产不灌种子）。只用字面量和可重跑的 INSERT … ON CONFLICT … DO NOTHING（附录 B.5）。
-- 测试库里 live 范围的初始状态：watch 模式、没有暂停、跟投开关关闭。manual-test 用 Privy 真实登录时读这一行。
insert into system_state (scope, produced_by, mode, pause_level, follow_switch, updated_by) values ('live', 'fixture', 'watch', 'none', 'off', 'seed') on conflict (scope) do nothing;
