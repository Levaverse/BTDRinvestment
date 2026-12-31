import type { Metadata, Viewport } from "next";
import { connection } from "next/server";
import type { ReactNode } from "react";
import { MainNav } from "@/components/shell/nav";
import { Providers } from "./providers";
import "./globals.css";

export const metadata: Metadata = { title: "BTDR 纪律投资", robots: { index: false, follow: false } };
export const viewport: Viewport = { width: "device-width", initialScale: 1 };

// 页面的内容安全策略带每个请求的 nonce（src/proxy.ts），Next.js 只在请求时渲染才加得上 nonce，所以全部页面都动态渲染。
export default async function RootLayout({ children }: { children: ReactNode }) {
  await connection();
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
