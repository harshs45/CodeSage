"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { AlertTriangle, ArrowLeft, RefreshCw } from "lucide-react";
import { useConnectionBanner } from "@/components/app-shell";
import { StatusBadge } from "@/components/status";
import type {
  PullRequestApiFetchResult,
  PullRequestReviewDetailResponse,
} from "@/lib/pull-requests-api";

const AGENT_DISPLAY_NAME: Record<string, string> = {
  security: "Security",
  "logic-bug": "Logic & Bugs",
  database: "Database",
  accessibility: "Accessibility",
  performance: "Performance",
  "code-quality": "Code Quality",
};

function formatTimestamp(iso: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

export function PullRequestDetailSkeleton() {
  return (
    <main aria-busy="true" aria-label="Loading pull request review">
      <div className="mb-5 h-16 animate-pulse rounded-lg border border-[#282e3a] bg-[#151923]" />
      <section className="grid grid-cols-2 gap-3 sm:grid-cols-3 xl:grid-cols-6">
        {Array.from({ length: 6 }).map((_, idx) => (
          <div
            key={idx}
            className="h-20 animate-pulse rounded-lg border border-[#282e3a] bg-[#151923]"
          />
        ))}
      </section>
      <div className="mt-5 h-80 animate-pulse rounded-lg border border-[#282e3a] bg-[#151923]" />
    </main>
  );
}

export function PullRequestDetail({
  result,
}: Readonly<{
  result: PullRequestApiFetchResult<PullRequestReviewDetailResponse>;
}>) {
  const router = useRouter();
  const { setBanner } = useConnectionBanner();
  const [severity, setSeverity] = useState("all");

  useEffect(() => {
    if (result.ok) {
      if (result.mode === "demo") {
        setBanner({
          mode: "demo",
          label: "DEMO DATA",
          detail: `Hosted demo mode · ${result.data.review.repository} #${result.data.review.prNumber} (simulated review)`,
        });
      } else {
        setBanner({
          mode: "live",
          label: "LIVE",
          detail: `${result.data.review.repository} #${result.data.review.prNumber} · PostgreSQL provenance`,
        });
      }
    } else if (result.notFound) {
      if (result.mode === "demo") {
        setBanner({
          mode: "demo",
          label: "DEMO DATA",
          detail: "Hosted demo mode · Requested demo review not found",
        });
      } else {
        setBanner({
          mode: "live",
          label: "LIVE",
          detail: "Connected to local API · Requested review run not found",
        });
      }
    } else {
      setBanner({
        mode: "disconnected",
        label: "DISCONNECTED",
        detail: "Local Pull Requests API unavailable · Showing no mock data",
      });
    }
  }, [result, setBanner]);

  const isDemoMode = result.mode === "demo";

  if (!result.ok) {
    return (
      <main>
        <div className="mb-4 flex items-center justify-between gap-3">
          <Link
            href="/pull-requests"
            className="inline-flex items-center gap-1.5 text-xs text-[#a1a7b4] hover:text-white"
          >
            <ArrowLeft size={14} />
            Back to Pull Requests
          </Link>
          {isDemoMode && (
            <span className="rounded border border-[#4a3e1f] bg-[#2a2415] px-2 py-0.5 text-[10px] font-medium tracking-wider text-[#ddb96b]">
              DEMO DATA
            </span>
          )}
        </div>
        <section
          role="alert"
          className={`rounded-lg border p-6 ${
            result.notFound
              ? "border-[#282e3a] bg-[#151923]"
              : "border-[#57343a] bg-[#28191d]"
          }`}
        >
          <div className="flex items-start gap-3">
            <AlertTriangle
              size={20}
              className={`mt-0.5 shrink-0 ${
                result.notFound ? "text-[#ddb96b]" : "text-[#df8b95]"
              }`}
            />
            <div>
              <h2 className="text-sm font-semibold text-[#f4f6fa]">
                {result.notFound
                  ? "Pull Request Review Not Found"
                  : "Unable to Load Pull Request Detail"}
              </h2>
              <p className="mt-2 text-xs leading-5 text-[#bfc5d0]">
                {result.error}
              </p>
              <div className="mt-4 flex flex-wrap gap-2">
                {!result.notFound && (
                  <button
                    type="button"
                    onClick={() => router.refresh()}
                    className="inline-flex items-center gap-2 rounded-md border border-[#57343a] bg-[#151923] px-3 py-1.5 text-xs font-medium text-[#f4f6fa] hover:border-[#8177d8]"
                  >
                    <RefreshCw size={13} />
                    Retry
                  </button>
                )}
                <Link
                  href="/pull-requests"
                  className="inline-flex items-center rounded-md border border-[#282e3a] bg-[#10131a] px-3 py-1.5 text-xs text-[#f4f6fa] hover:border-[#8177d8]"
                >
                  View all Pull Requests
                </Link>
              </div>
            </div>
          </div>
        </section>
      </main>
    );
  }

  const { review, findings, agentRuns } = result.data;
  const filteredFindings = findings.filter(
    (finding) => severity === "all" || finding.severity === severity
  );

  return (
    <main>
      <div className="mb-3">
        <Link
          href="/pull-requests"
          className="inline-flex items-center gap-1.5 text-xs text-[#a1a7b4] hover:text-white"
        >
          <ArrowLeft size={14} />
          Back to Pull Requests
        </Link>
      </div>

      <div className="mb-5 flex flex-col justify-between gap-3 sm:flex-row sm:items-end">
        <div>
          <div className="text-xs text-[#858b99]">
            {review.repository} · PR state: {review.prState}
          </div>
          <h2 className="mt-1 text-xl font-semibold">
            Pull Request #{review.prNumber}
          </h2>
          <div className="mt-2 flex flex-wrap items-center gap-2 text-[10px] text-[#858b99]">
            <span className="font-mono">{review.headSha.slice(0, 12)}</span>
            <span>·</span>
            <span>Model: {review.model}</span>
            <span>·</span>
            <span>Tokens: {review.totalTokens.toLocaleString()}</span>
          </div>
        </div>
        <div className="flex items-center gap-2">
          {isDemoMode && (
            <span className="rounded border border-[#4a3e1f] bg-[#2a2415] px-2 py-0.5 text-[10px] font-medium tracking-wider text-[#ddb96b]">
              DEMO DATA
            </span>
          )}
          <StatusBadge status={review.status} />
          {review.conclusion && <StatusBadge status={review.conclusion} />}
        </div>
      </div>

      <section className="grid grid-cols-2 gap-3 sm:grid-cols-3 xl:grid-cols-6">
        {(
          [
            ["Total findings", review.findingsCount],
            ["Critical", review.severityCounts.critical],
            ["High", review.severityCounts.high],
            ["Medium / Low", `${review.severityCounts.medium} / ${review.severityCounts.low}`],
            ["Coverage", review.coverageStatus ?? "N/A"],
            [
              "Files reviewed",
              `${review.filesReviewed} / ${review.filesReceived}`,
            ],
          ] as const
        ).map(([label, value]) => (
          <article
            key={label}
            className="rounded-lg border border-[#282e3a] bg-[#151923] p-3"
          >
            <div className="text-[10px] text-[#858b99]">{label}</div>
            <div className="mt-2 text-lg font-semibold">{value}</div>
          </article>
        ))}
      </section>

      {review.safeErrorMessage && (
        <section className="mt-4 rounded-lg border border-[#57343a] bg-[#28191d] p-4 text-xs text-[#df8b95]">
          <strong className="font-semibold">
            {review.errorCode ?? "ERROR"}:
          </strong>{" "}
          {review.safeErrorMessage}
        </section>
      )}

      <section className="mt-5 grid gap-3 xl:grid-cols-[1fr_360px]">
        <article className="rounded-lg border border-[#282e3a] bg-[#151923] p-4">
          <div className="mb-3 flex items-center justify-between gap-2">
            <h3 className="text-sm font-semibold">
              Findings explorer ({filteredFindings.length})
            </h3>
            <select
              value={severity}
              onChange={(e) => setSeverity(e.target.value)}
              className="rounded-md border border-[#282e3a] bg-[#1b202b] px-2 py-1 text-[10px]"
              aria-label="Filter findings by severity"
            >
              <option value="all">All severities</option>
              <option value="critical">Critical</option>
              <option value="high">High</option>
              <option value="medium">Medium</option>
              <option value="low">Low</option>
              <option value="info">Info</option>
            </select>
          </div>

          {filteredFindings.length === 0 ? (
            <div className="rounded-md border border-[#282e3a] bg-[#10131a] p-6 text-center text-xs text-[#858b99]">
              {findings.length === 0
                ? "Zero consolidated findings recorded for this review run."
                : "No findings match the selected severity filter."}
            </div>
          ) : (
            <div className="space-y-3">
              {filteredFindings.map((finding, idx) => (
                <div
                  key={`${finding.sortOrder}-${finding.filename}-${idx}`}
                  className="rounded-md border border-[#282e3a] p-3"
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <StatusBadge status={finding.severity} />
                    <span className="rounded border border-[#303646] bg-[#191c25] px-1.5 py-0.5 text-[10px] text-[#adb4c2]">
                      {finding.category}
                    </span>
                    <span className="text-[10px] text-[#858b99]">
                      confidence: {finding.confidence}
                    </span>
                    <span className="text-[10px] text-[#858b99]">
                      {finding.isAnchored ? "anchored" : "unanchored"}
                    </span>
                    {finding.agreementCount > 1 && (
                      <span className="rounded border border-[#315541] bg-[#17251f] px-1.5 py-0.5 text-[10px] text-[#79c99a]">
                        {finding.agreementCount} agents agreed
                      </span>
                    )}
                    {finding.hasConflict && (
                      <span className="rounded border border-[#5c5031] bg-[#292316] px-1.5 py-0.5 text-[10px] text-[#ddb96b]">
                        Conflict
                      </span>
                    )}
                  </div>

                  <p className="mt-2 text-xs leading-5 text-[#e4e8f0]">
                    {finding.message}
                  </p>

                  {finding.hasConflict && finding.conflictNote && (
                    <div className="mt-2 rounded border border-[#5c5031] bg-[#292316] px-2.5 py-1.5 text-[10px] text-[#ddb96b]">
                      {finding.conflictNote}
                    </div>
                  )}

                  <div className="mt-2 flex flex-wrap gap-2 text-[10px] text-[#858b99]">
                    <code className="font-mono text-[#bfc5d0]">
                      {finding.filename}:
                      {finding.line !== null ? finding.line : "unanchored"}
                    </code>
                    <span>
                      Primary agent:{" "}
                      {AGENT_DISPLAY_NAME[finding.primaryAgentId] ??
                        finding.primaryAgentId}
                    </span>
                    {finding.supportingAgents.length > 0 && (
                      <span>
                        Supporting:{" "}
                        {finding.supportingAgents
                          .map((a) => AGENT_DISPLAY_NAME[a] ?? a)
                          .join(", ")}
                      </span>
                    )}
                  </div>

                  <div className="mt-3 rounded-md bg-[#10131a] p-2.5 text-[11px] leading-5 text-[#bfc5d0]">
                    <span className="font-medium text-[#8177d8]">
                      Suggested fix:
                    </span>{" "}
                    {finding.suggestion}
                  </div>

                  {finding.sources.length > 0 && (
                    <div className="mt-2.5 border-t border-[#282e3a] pt-2">
                      <div className="text-[10px] font-medium text-[#858b99]">
                        Provenance ({finding.sources.length} source record
                        {finding.sources.length === 1 ? "" : "s"})
                      </div>
                      <div className="mt-1.5 space-y-1">
                        {finding.sources.map((src, sIdx) => (
                          <div
                            key={`${src.agentId}-${src.promptVersion}-${sIdx}`}
                            className="flex flex-wrap items-center justify-between gap-2 rounded bg-[#10131a] px-2 py-1 text-[10px] text-[#858b99]"
                          >
                            <span>
                              <strong className="text-[#bfc5d0]">
                                {AGENT_DISPLAY_NAME[src.agentId] ?? src.agentId}
                              </strong>{" "}
                              ({src.promptVersion})
                            </span>
                            <span>
                              {src.severity} · conf: {src.confidence} ·{" "}
                              {src.category} · line{" "}
                              {src.line !== null ? src.line : "unanchored"}
                            </span>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </article>

        <aside className="space-y-3">
          <article className="rounded-lg border border-[#282e3a] bg-[#151923] p-4">
            <h3 className="text-sm font-semibold">Agent results</h3>
            {agentRuns.length === 0 ? (
              <div className="mt-3 text-xs text-[#858b99]">
                No specialist execution rows recorded.
              </div>
            ) : (
              <div className="mt-3 space-y-2">
                {agentRuns.map((agent) => (
                  <div
                    key={agent.agentId}
                    className="border-b border-[#282e3a] py-2 last:border-b-0"
                  >
                    <div className="flex items-center justify-between gap-2 text-[11px]">
                      <span className="font-medium">
                        {AGENT_DISPLAY_NAME[agent.agentId] ?? agent.agentId}
                      </span>
                      <StatusBadge status={agent.status} />
                    </div>
                    <div className="mt-1 flex flex-wrap justify-between gap-2 text-[10px] text-[#858b99]">
                      <span>
                        {agent.findingsCount} finding(s) ·{" "}
                        {agent.totalTokens.toLocaleString()} tokens
                      </span>
                      <span>
                        {agent.attemptCount} attempt
                        {agent.attemptCount === 1 ? "" : "s"}
                      </span>
                    </div>
                    {agent.safeMessage && (
                      <div className="mt-1 text-[10px] text-[#df8b95]">
                        {agent.safeMessage}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </article>

          <article className="rounded-lg border border-[#282e3a] bg-[#151923] p-4">
            <h3 className="text-sm font-semibold">
              GitHub Check Run &amp; Persistence
            </h3>
            <div className="mt-3 space-y-2 text-[11px]">
              <div className="flex items-center justify-between">
                <span className="text-[#858b99]">Check Run ID</span>
                <span className="font-mono">
                  {review.checkRunId !== null ? `#${review.checkRunId}` : "—"}
                </span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-[#858b99]">Conclusion</span>
                {review.conclusion ? (
                  <StatusBadge status={review.conclusion} />
                ) : (
                  <span className="text-[#858b99]">pending</span>
                )}
              </div>
              <div className="flex items-center justify-between">
                <span className="text-[#858b99]">Anchored / Unanchored</span>
                <span>
                  {review.anchoredCount} / {review.unanchoredCount}
                </span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-[#858b99]">Conflicts / Filtered</span>
                <span>
                  {review.conflictFindingsCount} /{" "}
                  {review.filteredFindingsCount}
                </span>
              </div>
              <div className="flex items-center justify-between gap-3">
                <span className="text-[#858b99]">Findings persisted</span>
                <span className="text-right text-[10px]">
                  {formatTimestamp(review.findingsPersistedAt)}
                </span>
              </div>
              <div className="flex items-center justify-between gap-3">
                <span className="text-[#858b99]">Check Run completed</span>
                <span className="text-right text-[10px]">
                  {formatTimestamp(review.checkRunCompletedAt)}
                </span>
              </div>
            </div>
          </article>
        </aside>
      </section>
    </main>
  );
}
