import { Suspense } from "react";
import {
  PullRequestDetail,
  PullRequestDetailSkeleton,
} from "@/components/pull-request-detail";
import { fetchPullRequestDetail } from "@/lib/pull-requests-api";

async function PullRequestDetailLoader({
  paramsPromise,
}: {
  paramsPromise: Promise<{ id: string }>;
}) {
  const { id } = await paramsPromise;
  const result = await fetchPullRequestDetail(id);
  return <PullRequestDetail result={result} />;
}

export default function PullRequestDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  return (
    <Suspense fallback={<PullRequestDetailSkeleton />}>
      <PullRequestDetailLoader paramsPromise={params} />
    </Suspense>
  );
}
