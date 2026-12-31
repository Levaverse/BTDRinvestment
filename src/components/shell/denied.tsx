import { PageBody, PageTitle } from "@/components/ui/page";
import { text } from "@/lib/ui/labels";

/** 登录了但不够权限时显示（接口返回 403）。 */
export function Denied() {
  return (
    <PageBody>
      <PageTitle>{text("login.denied")}</PageTitle>
    </PageBody>
  );
}
