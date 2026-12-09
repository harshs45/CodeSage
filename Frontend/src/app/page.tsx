import { Suspense } from "react";
import {
  OverviewDashboard,
  OverviewDashboardSkeleton,
} from "@/components/overview-dashboard";
import { fetchDashboardOverview } from "@/lib/overview-api";

async function OverviewLoader() {
  const result = await fetchDashboardOverview(10);
  return <OverviewDashboard result={result} />;
}

export default function OverviewPage() {
  return (
    <Suspense fallback={<OverviewDashboardSkeleton />}>
      <OverviewLoader />
    </Suspense>
  );
}
