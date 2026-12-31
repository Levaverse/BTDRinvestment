import Link from "next/link";
import { Muted, PageBody, PageTitle } from "@/components/ui/page";

export default function NotFound() {
  return (
    <PageBody>
      <PageTitle>页面不存在</PageTitle>
      <Muted>
        <Link href="/" className="underline underline-offset-4">
          回到状态页
        </Link>
      </Muted>
    </PageBody>
  );
}
