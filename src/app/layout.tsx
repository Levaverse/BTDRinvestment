import type { Metadata, Viewport } from "next";
import type { ReactNode } from "react";
import { MainNav } from "@/components/shell/nav";
import { Providers } from "./providers";
import "./globals.css";

export const metadata: Metadata = { title: "BTDR 纪律投资", robots: { index: false, follow: false } };
export const viewport: Viewport = { width: "device-width", initialScale: 1 };

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="zh-CN">
      <body className="min-h-screen bg-background font-sans text-foreground antialiased">
        <Providers>
          <header>
            <MainNav />
          </header>
          <main>{children}</main>
        </Providers>
      </body>
    </html>
  );
}
