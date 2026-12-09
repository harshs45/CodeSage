"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";
import {
  Activity,
  AlertTriangle,
  Database,
  GitPullRequest,
  MonitorCog,
  RefreshCw,
  ScanSearch,
  Server,
} from "lucide-react";
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { useConnectionBanner } from "@/components/app-shell";
import { StatusBadge } from "@/components/status";
import type { DashboardMode } from "@/lib/dashboard-mode";
import type { DemoBranchDashboard } from "@/lib/demo-branches";
import type {
  OverviewApiResponse,
  OverviewFetchResult,
  OverviewSpecialistCount,
} from "@/lib/overview-api";

const SPECIALIST_DISPLAY_ORDER: Array<{
  id: OverviewSpecialistCount["agentId"];
  label: string;
}> = [
  { id: "security", label: "Security" },
  { id: "logic-bug", label: "Logic" },
  { id: "database", label: "Database" },
  { id: "accessibility", label: "A11y" },
  { id: "performance", label: "Performance" },
  { id: "code-quality", label: "Quality" },
];

function formatDayLabel(isoDate: string): string {
  const parsed = new Date(`${isoDate}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime())) {
    return isoDate;
  }
  return parsed.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });
}

function formatActivityTime(isoTimestamp: string): string {
  const parsed = new Date(isoTimestamp);
  if (Number.isNaN(parsed.getTime())) {
    return isoTimestamp;
  }
  return parsed.toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function getInfraDisplay(data: OverviewApiResponse, mode: DashboardMode) {
  const { infrastructure, summary } = data;
  if (mode === "demo") {
    return [
      {
        name: "API Server",
        icon: Server,
        status: "Demo mode",
        tone: "neutral" as const,
        detail: "Simulated overview metrics (no backend API)",
      },
      {
        name: "PostgreSQL",
        icon: Database,
        status: "Not connected",
        tone: "neutral" as const,
        detail: `${summary.totalReviewRuns} simulated review run(s)`,
      },
      {
        name: "Redis",
        icon: Activity,
        status: "Not connected",
        tone: "neutral" as const,
        detail: "Simulated queue metrics only",
      },
      {
        name: "Windows Worker",
        icon: MonitorCog,
        status: "Simulated",
        tone: "neutral" as const,
        detail: "Not connected in hosted demo",
      },
    ];
  }

  return [
    {
      name: "Local API",
      icon: Server,
      status: infrastructure.api === "ok" ? "Healthy" : "Unavailable",
      tone: infrastructure.api === "ok" ? "good" : "bad",
      detail: "Local loopback overview endpoint",
    },
    {
      name: "PostgreSQL",
      icon: Database,
      status:
        infrastructure.postgresql === "connected" ? "Connected" : "Unavailable",
      tone: infrastructure.postgresql === "connected" ? "good" : "bad",
      detail: `${summary.totalReviewRuns} durable review run(s)`,
    },
    {
      name: "Redis",
      icon: Activity,
      status:
        infrastructure.redis === "connected" ? "Connected" : "Unavailable",
      tone: infrastructure.redis === "connected" ? "good" : "bad",
      detail: "BullMQ queue & distributed state",
    },
    {
      name: "Windows Worker",
      icon: MonitorCog,
      status:
        infrastructure.worker === "online"
          ? "Online"
          : infrastructure.worker === "offline"
            ? "Offline"
            : "Unknown",
      tone:
        infrastructure.worker === "online"
          ? "good"
          : infrastructure.worker === "offline"
            ? "warn"
            : "neutral",
      detail: "Heartbeat probe via Redis",
    },
  ] as const;
}

const dotClassByTone = {
  good: "bg-[#68b88a]",
  warn: "bg-[#ddb96b]",
  bad: "bg-[#df8b95]",
  neutral: "bg-[#858b99]",
};

const statusTextByTone = {
  good: "text-[#79c99a]",
  warn: "text-[#ddb96b]",
  bad: "text-[#df8b95]",
  neutral: "text-[#adb4c2]",
};

export function OverviewDashboardSkeleton() {
  return (
    <main aria-busy="true" aria-label="Loading overview">
      <div className="mb-5">
        <h2 className="text-xl font-semibold">Overview</h2>
        <p className="mt-1 text-xs text-[#858b99]">
          Loading live review operations telemetry...
        </p>
      </div>
      <section className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        {Array.from({ length: 4 }).map((_, idx) => (
          <div
            key={idx}
            className="h-24 animate-pulse rounded-lg border border-[#282e3a] bg-[#151923] p-4"
          />
        ))}
      </section>
      <section className="mt-6 grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        {Array.from({ length: 4 }).map((_, idx) => (
          <div
            key={idx}
            className="h-24 animate-pulse rounded-lg border border-[#282e3a] bg-[#151923] p-4"
          />
        ))}
      </section>
      <section className="mt-6 grid gap-3 xl:grid-cols-3">
        <div className="h-72 animate-pulse rounded-lg border border-[#282e3a] bg-[#151923] p-4 xl:col-span-2" />
        <div className="h-72 animate-pulse rounded-lg border border-[#282e3a] bg-[#151923] p-4" />
      </section>
    </main>
  );
}

export function OverviewDashboard({
  result,
  branchDashboard,
}: Readonly<{ result: OverviewFetchResult; branchDashboard?: DemoBranchDashboard | null }>) {
  const router = useRouter();
  const { setBanner } = useConnectionBanner();

  useEffect(() => {
    if (result.ok) {
      if (result.mode === "demo") {
        setBanner({
          mode: "demo",
          label: "DEMO DATA",
          detail:
            "Hosted demo mode · Simulated data (PostgreSQL, Redis, and worker not connected)",
        });
      } else {
        setBanner({
          mode: "live",
          label: "LIVE",
          detail: `Connected to local API · PostgreSQL backed · Updated ${formatActivityTime(result.data.generatedAt)}`,
        });
      }
    } else {
      setBanner({
        mode: "disconnected",
        label: "DISCONNECTED",
        detail: "Local overview API unavailable · Showing no mock data",
      });
    }
  }, [result, setBanner]);

  const branchPanel = branchDashboard && (
    <section className="mt-6 overflow-hidden rounded-lg border border-[#282e3a] bg-[#151923]">
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-[#282e3a] p-4">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-sm font-semibold">Branches · {branchDashboard.repository}</h3>
            <span className="rounded border border-[#4a3e1f] bg-[#2a2415] px-2 py-0.5 text-[10px] font-medium tracking-wider text-[#ddb96b]">
              DEMONSTRATION DATA
            </span>
          </div>
          <p className="mt-1 text-[10px] text-[#858b99]">
            Snapshot provided for {branchDashboard.displayName} (@{branchDashboard.githubOwner}); these values were not freshly synchronized from GitHub.
          </p>
        </div>
        <a href={`https://github.com/${branchDashboard.repository}`} target="_blank" rel="noreferrer" className="text-[11px] text-[#a99ff4] hover:text-white">
          Open repository ↗
        </a>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[720px] text-left text-xs">
          <thead className="bg-[#10131a] text-[10px] uppercase tracking-wide text-[#858b99]">
            <tr>
              <th className="px-4 py-3 font-medium">Branch</th>
              <th className="px-4 py-3 font-medium">Updated</th>
              <th className="px-4 py-3 font-medium">Behind</th>
              <th className="px-4 py-3 font-medium">Ahead</th>
              <th className="px-4 py-3 font-medium">Pull request</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[#282e3a]">
            {branchDashboard.branches.map((branch) => (
              <tr key={branch.name} className="hover:bg-[#1a1f2a]">
                <td className="px-4 py-3 font-mono"><a href={branch.branchUrl} target="_blank" rel="noreferrer" className="text-[#c4bdfb] hover:text-white">{branch.name}</a></td>
                <td className="px-4 py-3 text-[#b7bdc8]">{branch.updated}</td>
                <td className="px-4 py-3 text-[#b7bdc8]">{branch.behind ?? "Not available"}</td>
                <td className="px-4 py-3 text-[#b7bdc8]">{branch.ahead ?? "Not available"}</td>
                <td className="px-4 py-3">{branch.pullRequestUrl && branch.pullRequest ? <a href={branch.pullRequestUrl} target="_blank" rel="noreferrer" className="text-[#a99ff4] hover:text-white">#{branch.pullRequest} ↗</a> : <span className="text-[#858b99]">None</span>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );

  if (!result.ok) {
    return (
      <main>
        <div className="mb-5">
          <h2 className="text-xl font-semibold">Overview</h2>
          <p className="mt-1 text-xs text-[#858b99]">
            AI-powered review operations at a glance
          </p>
        </div>

        <section
          role="alert"
          className="rounded-lg border border-[#57343a] bg-[#28191d] p-6"
        >
          <div className="flex items-start gap-3">
            <AlertTriangle size={20} className="mt-0.5 shrink-0 text-[#df8b95]" />
            <div className="min-w-0 flex-1">
              <h3 className="text-sm font-semibold text-[#f4f6fa]">
                Local Backend Overview Unavailable
              </h3>
              <p className="mt-2 text-xs leading-5 text-[#df8b95]">
                {result.error}
              </p>
              <p className="mt-2 text-[11px] text-[#bfc5d0]">
                Start the local API with{" "}
                <code className="rounded bg-[#151923] px-1.5 py-0.5 font-mono">
                  DASHBOARD_API_ENABLED=true
                </code>{" "}
                on a loopback host with valid PostgreSQL connectivity, then refresh.
              </p>
              <button
                type="button"
                onClick={() => router.refresh()}
                className="mt-4 inline-flex items-center gap-2 rounded-md border border-[#57343a] bg-[#151923] px-3 py-1.5 text-xs font-medium text-[#f4f6fa] hover:border-[#8177d8]"
              >
                <RefreshCw size={13} />
                Retry connection
              </button>
            </div>
          </div>
        </section>
        {branchPanel}
      </main>
    );
  }

  const { data } = result;
  const { summary } = data;

  const kpiCards = [
    {
      label: "Total PR Reviews",
      value: summary.totalReviewRuns.toLocaleString(),
      change: `${summary.completedReviews} completed`,
      icon: GitPullRequest,
    },
    {
      label: "Total Findings",
      value: summary.totalFindings.toLocaleString(),
      change: `${summary.severityCounts.critical} critical · ${summary.severityCounts.high} high`,
      icon: ScanSearch,
    },
    {
      label: "In-Progress Reviews",
      value: summary.inProgressReviews.toLocaleString(),
      change: "Running in worker",
      icon: Activity,
    },
    {
      label: "Failed Reviews",
      value: summary.failedReviews.toLocaleString(),
      change:
        summary.failedReviews === 0 ? "0 failures recorded" : "Check runs failed",
      icon: AlertTriangle,
    },
  ];

  const isDemoMode = result.mode === "demo";
  const infraCards = getInfraDisplay(data, result.mode);

  const reviewVolumeData = data.dailyReviews.map((entry) => ({
    day: formatDayLabel(entry.date),
    reviews: entry.count,
  }));

  const severityData = [
    { name: "Critical", value: summary.severityCounts.critical },
    { name: "High", value: summary.severityCounts.high },
    { name: "Medium", value: summary.severityCounts.medium },
    { name: "Low", value: summary.severityCounts.low },
  ];

  const specialistLookup = new Map(
    data.findingsBySpecialist.map((item) => [item.agentId, item.count])
  );
  const specialistChartData = SPECIALIST_DISPLAY_ORDER.map((spec) => ({
    name: spec.label,
    value: specialistLookup.get(spec.id) ?? 0,
  }));

  return (
    <main>
      <div className="mb-5 flex flex-wrap items-end justify-between gap-3">
        <div>
          <div className="flex items-center gap-2.5">
            <h2 className="text-xl font-semibold">Overview</h2>
            {isDemoMode && (
              <span className="rounded border border-[#4a3e1f] bg-[#2a2415] px-2 py-0.5 text-[10px] font-medium tracking-wider text-[#ddb96b]">
                DEMO DATA
              </span>
            )}
          </div>
          <p className="mt-1 text-xs text-[#858b99]">
            {isDemoMode
              ? "Hosted demo operations overview using simulated review metrics"
              : "AI-powered review operations at a glance"}
          </p>
        </div>
      </div>

      <section className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        {kpiCards.map((item) => {
          const Icon = item.icon;
          return (
            <article
              key={item.label}
              className="rounded-lg border border-[#282e3a] bg-[#151923] p-4"
            >
              <div className="flex items-center justify-between">
                <span className="text-xs text-[#a1a7b4]">{item.label}</span>
                <Icon size={16} className="text-[#8177d8]" />
              </div>
              <div className="mt-3 flex items-end justify-between">
                <strong className="text-2xl">{item.value}</strong>
                <span className="text-[10px] text-[#79c99a]">
                  {item.change}
                </span>
              </div>
            </article>
          );
        })}
      </section>

      {branchPanel}

      <section className="mt-6">
        <div className="mb-3 flex items-center justify-between">
          <h3 className="text-sm font-semibold">Infrastructure status</h3>
          <span
            className={`text-[10px] ${
              isDemoMode ? "text-[#ddb96b]" : "text-[#79c99a]"
            }`}
          >
            {isDemoMode ? "Simulated (not connected)" : "Live probes"}
          </span>
        </div>
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
          {infraCards.map((item) => {
            const Icon = item.icon;
            return (
              <article
                key={item.name}
                className="rounded-lg border border-[#282e3a] bg-[#151923] p-4"
              >
                <div className="flex items-center gap-3">
                  <Icon size={17} className="text-[#8177d8]" />
                  <span className="text-xs font-medium">{item.name}</span>
                  <span
                    className={`ml-auto size-2 rounded-full ${dotClassByTone[item.tone]}`}
                  />
                </div>
                <div className={`mt-3 text-sm ${statusTextByTone[item.tone]}`}>
                  {item.status}
                </div>
                <div className="mt-1 text-[10px] text-[#858b99]">
                  {item.detail}
                </div>
              </article>
            );
          })}
        </div>
      </section>

      <section className="mt-6 grid gap-3 xl:grid-cols-3">
        <article className="rounded-lg border border-[#282e3a] bg-[#151923] p-4 xl:col-span-2">
          <h3 className="text-sm font-semibold">PR reviews over time</h3>
          <p className="mt-1 text-[10px] text-[#858b99]">Last 7 days (UTC)</p>
          <div className="mt-4 h-56">
            <ResponsiveContainer width="100%" height="100%">
              <AreaChart data={reviewVolumeData}>
                <CartesianGrid stroke="#282e3a" strokeDasharray="3 3" />
                <XAxis
                  dataKey="day"
                  stroke="#858b99"
                  tick={{ fontSize: 10 }}
                />
                <YAxis
                  allowDecimals={false}
                  stroke="#858b99"
                  tick={{ fontSize: 10 }}
                />
                <Tooltip
                  contentStyle={{
                    background: "#1b202b",
                    border: "1px solid #343b49",
                    fontSize: 12,
                  }}
                />
                <Area
                  type="monotone"
                  dataKey="reviews"
                  stroke="#8177d8"
                  fill="#8177d8"
                  fillOpacity={0.12}
                />
              </AreaChart>
            </ResponsiveContainer>
          </div>
        </article>

        <article className="rounded-lg border border-[#282e3a] bg-[#151923] p-4">
          <h3 className="text-sm font-semibold">Findings by severity</h3>
          <p className="mt-1 text-[10px] text-[#858b99]">
            Consolidated PostgreSQL findings
          </p>
          <div className="mt-4 h-56">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={severityData}>
                <CartesianGrid stroke="#282e3a" strokeDasharray="3 3" />
                <XAxis
                  dataKey="name"
                  stroke="#858b99"
                  tick={{ fontSize: 10 }}
                />
                <YAxis
                  allowDecimals={false}
                  stroke="#858b99"
                  tick={{ fontSize: 10 }}
                />
                <Tooltip
                  contentStyle={{
                    background: "#1b202b",
                    border: "1px solid #343b49",
                    fontSize: 12,
                  }}
                />
                <Bar dataKey="value" fill="#8177d8" radius={[3, 3, 0, 0]} />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </article>
      </section>

      <section className="mt-3 grid gap-3 xl:grid-cols-3">
        <article className="rounded-lg border border-[#282e3a] bg-[#151923] p-4">
          <h3 className="text-sm font-semibold">Findings by specialist</h3>
          <div className="mt-4 h-52">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={specialistChartData} layout="vertical">
                <CartesianGrid stroke="#282e3a" strokeDasharray="3 3" />
                <XAxis
                  type="number"
                  allowDecimals={false}
                  stroke="#858b99"
                  tick={{ fontSize: 10 }}
                />
                <YAxis
                  type="category"
                  dataKey="name"
                  stroke="#858b99"
                  tick={{ fontSize: 9 }}
                  width={62}
                />
                <Tooltip
                  contentStyle={{
                    background: "#1b202b",
                    border: "1px solid #343b49",
                    fontSize: 12,
                  }}
                />
                <Bar dataKey="value" fill="#5f769e" radius={[0, 3, 3, 0]} />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </article>

        <article className="rounded-lg border border-[#282e3a] bg-[#151923] p-4 xl:col-span-2">
          <h3 className="text-sm font-semibold">Recent activity</h3>
          {data.recentActivity.length === 0 ? (
            <div className="mt-6 rounded-md border border-[#282e3a] bg-[#10131a] p-6 text-center text-xs text-[#858b99]">
              No review runs recorded in PostgreSQL yet.
            </div>
          ) : (
            <div className="mt-3 divide-y divide-[#282e3a]">
              {data.recentActivity.map((event, index) => (
                <div
                  key={event.reviewRunId}
                  className="flex items-center gap-3 py-3"
                >
                  <div className="grid size-7 shrink-0 place-items-center rounded-full border border-[#39465e] bg-[#1a2030] text-[10px] text-[#86a0ca]">
                    {index + 1}
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2 text-xs font-medium">
                      <span>
                        {event.repository} #{event.prNumber}
                      </span>
                      <StatusBadge status={event.status} />
                      {event.coverageStatus && (
                        <StatusBadge status={event.coverageStatus} />
                      )}
                    </div>
                    <div className="mt-0.5 truncate text-[10px] text-[#858b99]">
                      <span className="font-mono">{event.headSha}</span> ·{" "}
                      {event.findingsCount} finding(s) · conclusion:{" "}
                      {event.conclusion ?? "pending"}
                    </div>
                  </div>
                  <time className="shrink-0 text-[10px] text-[#858b99]">
                    {formatActivityTime(event.timestamp)}
                  </time>
                </div>
              ))}
            </div>
          )}
        </article>
      </section>
    </main>
  );
}
