-- E3 演练：地基修订预演（不得合并）。新建一张空表并开启行级权限。
create table e3_drill (
  id integer primary key
);

alter table e3_drill enable row level security;
