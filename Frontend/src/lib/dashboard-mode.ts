export type DashboardMode = "live" | "demo";

/**
 * Resolves the server-side dashboard data mode.
 * Never runs in browser JS. Live mode never silently falls back to demo data.
 */
export function resolveDashboardMode(): DashboardMode {
  if (typeof window !== "undefined") {
    throw new Error("resolveDashboardMode must only execute on the server.");
  }
  const raw = process.env.DASHBOARD_MODE?.trim().toLowerCase();
  if (raw === "demo" || raw === "live") {
    return raw;
  }
  // A local Next.js development server should work without an API or database.
  // Deployments remain live by default unless explicitly configured for demo.
  if (process.env.NODE_ENV === "development") {
    return "demo";
  }
  return "live";
}
