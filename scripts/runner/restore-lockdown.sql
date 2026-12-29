-- restore.sh 在灌回备份之后、提交之前执行（同一个事务）：plan 第 11 节"以全停状态启动"，有差异时"跟投开关保持关闭"。
-- 备份里的 system_state 可能是 live、未暂停、跟投 on；这里一律改成全停、跟投关闭，并记一条暂停原因和状态事件（第四次审查 F13）。
-- 恢复由发起人在核对完成交、挂单、余额和跟投往来之后，用动态码在网页上做（plan 1.5）；打开跟投仍要 set-follow.sh 的门槛。
-- pg_restore 的输出会把 search_path 设成空；restore.sh 在这段之前按备份里那些表所在的 schema 设好 search_path，这里不写 schema 名。
insert into system_state (scope, produced_by, updated_by, pause_level, follow_switch, pause_reasons)
values (
  'live', 'foundation.restore', 'foundation.restore', 'all', 'off',
  jsonb_build_array(jsonb_build_object('level', 'all', 'reason', 'restored-from-backup', 'at', to_char(now() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), 'flag', null, 'basis', null))
)
on conflict (scope) do update set
  pause_level = 'all',
  follow_switch = 'off',
  pause_reasons = system_state.pause_reasons || excluded.pause_reasons,
  updated_at = now(),
  updated_by = 'foundation.restore';
insert into state_events (scope, produced_by, kind, to_value, reason, actor)
values
  ('live', 'foundation.restore', 'pause', 'all', 'restored-from-backup', 'operator'),
  ('live', 'foundation.restore', 'follow-switch', 'off', 'restored-from-backup', 'operator');
