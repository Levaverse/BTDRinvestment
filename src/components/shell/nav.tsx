import Link from "next/link";
import { text, type LabelKey } from "@/lib/ui/labels";

const ITEMS: Array<{ key: LabelKey; href: string }> = [
  { key: "nav.home", href: "/" },
  { key: "nav.sell", href: "/sell" },
  { key: "nav.controls", href: "/controls" },
  { key: "nav.followers", href: "/followers" },
  { key: "nav.payouts", href: "/payouts" },
  { key: "nav.strategy", href: "/strategy" },
  { key: "nav.invest", href: "/invest" },
];

export function MainNav() {
  return (
    <nav aria-label="主导航" className="border-b border-border bg-card">
      <ul className="mx-auto flex w-full max-w-5xl flex-wrap gap-x-4 gap-y-2 px-4 py-3">
        {ITEMS.map((item) => (
          <li key={item.key}>
            <Link href={item.href} className="text-foreground underline-offset-4 hover:underline">
              {text(item.key)}
            </Link>
          </li>
        ))}
      </ul>
    </nav>
  );
}
