import type { Locator, Page } from "@playwright/test";
import { labels, type LabelKey } from "./labels";

// 按名称表取控件：角色是 text 的按可见文字找（完全一致），其余按角色和可访问名称找（完全一致）。
type Root = Page | Locator;
type AriaRole = Parameters<Page["getByRole"]>[0];

export function ui(root: Root, key: LabelKey): Locator {
  const entry = labels[key];
  const name = entry.name.zh;
  if (entry.role === "text") return root.getByText(name, { exact: true });
  return root.getByRole(entry.role as AriaRole, { name, exact: true });
}

export const nameOf = (key: LabelKey): string => labels[key].name.zh;
