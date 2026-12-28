import { labels } from "../../../e2e/support/labels";

// 界面上的固定文字只从名称表取（e2e/support/labels.md，由计划第 14 节冻结），页面与锁定用例用的是同一份。
export type LabelKey = keyof typeof labels;

export function text(key: LabelKey): string {
  return labels[key].name.zh;
}
