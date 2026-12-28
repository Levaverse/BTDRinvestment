"use client";

import { Button } from "@/components/ui/button";
import { Muted, PageBody, PageTitle } from "@/components/ui/page";

// 错误页只显示简短说明，不显示原文、堆栈和入参。
export default function ErrorPage({ reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <PageBody>
      <PageTitle>出错了</PageTitle>
      <Muted>这一页暂时打不开。稍后再试；一直这样就看状态页的异常。</Muted>
      <div>
        <Button variant="outline" onClick={() => reset()}>
          重试
        </Button>
      </div>
    </PageBody>
  );
}
