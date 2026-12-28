# 板块 foundation 的决策记录

## 需要地基变更：`.ai/bin/review-run.mjs` 可信自检误把注释当依赖（2026-12-28）

- 现象：`node .ai/bin/review-run.mjs review --local-commit --author anthropic` 退出码 20，`review-run: trusted-missing .ai/bin/x 不在固定的 main 提交上，无法确认审查脚本可信`（`origin/main` = `a2f09db`）。
- 原因：`main` 上第 236 行注释举例写了 `import "./x"`，`localImports()` 的正则不跳过注释，`dependencyClosure()` 去 `main` 上找 `.ai/bin/x` 找不到。缺陷从 `c104f34`（安装模板）起就在。
- 为什么不在本分支修：自检读的是 `main` 上的文本；`.ai/` 是受保护路径。设 `REVIEW_RUN_TRUSTED` 跳过自检等于绕过守卫，没做。
- 最小补丁（只改注释，不改行为）与重跑步骤：见 `docs/stage0-report.md` 第 8.4、8.5 节。
- 状态：搁置，等维护者把补丁合进 `main`。
