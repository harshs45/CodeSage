import { Suspense } from "react";
import {
  OverviewDashboard,
  OverviewDashboardSkeleton,
} from "@/components/overview-dashboard";
import { getDemoOverviewData } from "@/lib/demo-dashboard";
import { resolveDashboardMode, type DashboardMode } from "@/lib/dashboard-mode";
import { demoBranchDashboard } from "@/lib/demo-branches";
import { fetchDashboardOverview, type OverviewFetchResult } from "@/lib/overview-api";

async function OverviewLoader() {
  const mode: DashboardMode = resolveDashboardMode();
  const result: OverviewFetchResult = mode === "demo"
    ? { ok: true, mode, data: getDemoOverviewData(10) }
    : await fetchDashboardOverview(10);
  const branchDashboard = mode === "demo" ? demoBranchDashboard : null;
  return <OverviewDashboard result={result} branchDashboard={branchDashboard} />;
}

export default function OverviewPage() {
  return (
    <Suspense fallback={<OverviewDashboardSkeleton />}>
      <OverviewLoader />
    </Suspense>
  );
}
