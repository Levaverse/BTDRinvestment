import type { HTMLAttributes } from "react";
import { cn } from "@/lib/utils";

/** 页面主体：居中、手机单列。 */
export function PageBody({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
  return <div className={cn("mx-auto flex w-full max-w-5xl flex-col gap-4 px-4 py-6", className)} {...props} />;
}

export function PageTitle({ className, ...props }: HTMLAttributes<HTMLHeadingElement>) {
  return <h1 className={cn("font-heading text-2xl font-semibold", className)} {...props} />;
}

export function Muted({ className, ...props }: HTMLAttributes<HTMLParagraphElement>) {
  return <p className={cn("text-muted-foreground", className)} {...props} />;
}
