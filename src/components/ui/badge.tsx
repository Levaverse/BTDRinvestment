import type { HTMLAttributes } from "react";
import { cn } from "@/lib/utils";

type Tone = "neutral" | "strong" | "danger";
const tones: Record<Tone, string> = {
  neutral: "bg-muted text-foreground",
  strong: "bg-primary text-primary-foreground",
  danger: "bg-destructive text-destructive-foreground",
};

export function Badge({ tone = "neutral", className, ...props }: HTMLAttributes<HTMLSpanElement> & { tone?: Tone }) {
  return <span className={cn("inline-flex items-center rounded-md px-2 py-0.5 text-sm font-medium", tones[tone], className)} {...props} />;
}
