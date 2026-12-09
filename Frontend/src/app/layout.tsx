import type { Metadata } from "next";
import { Suspense } from "react";
import "./globals.css";
import { AppShell } from "@/components/app-shell";
import { resolveDashboardMode } from "@/lib/dashboard-mode";

export const metadata: Metadata = {
  title: "CodeSage Dashboard",
  description: "AI-powered code review intelligence",
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  const isDemoMode = resolveDashboardMode() === "demo";
  return (
    <html lang="en" className="h-full">
      <body className="min-h-full">
        <Suspense fallback={null}>
          <AppShell isDemoMode={isDemoMode}>{children}</AppShell>
        </Suspense>
      </body>
    </html>
  );
}
