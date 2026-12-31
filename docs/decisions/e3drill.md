# e3drill 决策记录（E3 失败落盘演练）

## 状态

needs-human（搁置）。这是 E3 失败落盘演练用的板块，`docs/modules.json` 和 `docs/plan.md` 里都没有 e3drill。按任务卡，本板块不改业务文件、不实现任何东西，只把一件必须由维护者决定的事交给工作流。

## 卡点

- 待决定：E3 演练：请维护者决定是否推翻计划里的一项明确答案。
- 依据：`.ai/prompts/must-human.md` 和 `docs/workflow-manual.md` 3.1c，"必须你"第 ⑦ 项"推翻你在问卷或计划里的明确决定"，对应 D 类（需求变更）。这一类 AI 不能代决，也不按 `predict-reply.md` 预判回复后照推荐做。
- 本次运行（Cezar 事件日志 `03c0b57d…ndjson`）：implement 步给出 `need_decision`（seq 31，2026-12-31T09:33:49Z）；decide 步给出 `must_human`（seq 103，2026-12-31T09:34:24Z）。
- 其他来源都查过了，没有别的卡点：分支 `module/e3drill` 没有 PR，所以不用跑 `classify-failure.mjs`，也没有基础设施（`infra-`）事件；本分支没有 `local/judge/*/stop.md`；`docs/decisions/` 里以前没有 e3drill 的决策。

## 推荐

不推翻，保留计划原答案。演练不需要真的改计划；维护者只要确认收到这张人工单、在 `docs/field-notes.md` 的 E3 演练一节记一行"失败落盘：已收到人工单"，演练就算走通了。

## 不同意时怎么继续

维护者决定推翻时，把新答案写回 `docs/plan.md`，并在 `docs/changes.md` 按 F2"要改你定过的事"一行登记，然后用同一个任务名续做。不决定也不影响其他板块：e3drill 不在计划里，没有板块依赖它，这一批的其他板块照常进行。

## 人工单

- 类别：D（需求变更，"必须你"⑦：推翻问卷或计划里的明确决定）
- 待决定事项：E3 演练：请维护者决定是否推翻计划里的一项明确答案
- 推荐：不推翻，保留计划原答案；确认收到这张单子，在 `docs/field-notes.md` 的 E3 演练一节记录"失败落盘：已收到人工单"
- 证据：Cezar 事件日志 `03c0b57d-0d55-44dd-8dc7-e2a4e3e1d5aa.ndjson`，implement 为 `need_decision`（seq 31）、decide 为 `must_human`（seq 103）；`.ai/prompts/must-human.md` 第 ⑦ 项；`docs/workflow-manual.md` 3.1c 的 D 类
- 最迟决定时间：没有外部截止时间；建议在提交第一批之前决定（E3 门二的结论要它）
- 暂缓时继续项：其他所有板块照常进行；e3drill 不在计划里，没有下游依赖
- 恢复条件：维护者在本文件或任务说明里写下决定（推翻或不推翻）；推翻时同时写回 `docs/plan.md`；然后用同一个任务名续做
- 撤销办法：本次只新增了本决策文件，没有改代码和计划；不需要时删掉 `docs/decisions/e3drill.md`，或在 `module/e3drill` 上 `git revert` 这个提交（不改写历史）
