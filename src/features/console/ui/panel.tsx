import type { ReactNode } from "react";
import { Card } from "@/components/ui/card";

/** 控制台的一块：Card 自带内边距，内容的纵向间距放在里面的普通容器上（DESIGN.md 第 3 节）。 */
export function Panel({ children }: { children: ReactNode }) {
  return (
    <Card>
      <div className="flex flex-col gap-3">{children}</div>
    </Card>
  );
}
