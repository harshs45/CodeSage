"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { createContext, useContext, useMemo, useState } from "react";
import {
  Activity,
  BarChart3,
  Bell,
  Bot,
  BriefcaseBusiness,
  ChevronDown,
  GitPullRequest,
  LayoutDashboard,
  Menu,
  RefreshCw,
  Search,
  Settings,
  X,
} from "lucide-react";

export type ConnectionBannerMode = "demo" | "live" | "disconnected" | "connecting";

export interface ConnectionBannerState {
  mode: ConnectionBannerMode;
  label: string;
  detail: string;
}

const DEFAULT_DEMO_BANNER: ConnectionBannerState = {
  mode: "demo",
  label: "DEMO DATA",
  detail: "Mock infrastructure · No live connections",
};

const DEFAULT_LIVE_CONNECTING_BANNER: ConnectionBannerState = {
  mode: "connecting",
  label: "CONNECTING",
  detail: "Fetching live telemetry from local CodeSage API...",
};

interface BannerContextValue {
  setBanner: (state: ConnectionBannerState) => void;
  resetBanner: () => void;
}

const ConnectionBannerContext = createContext<BannerContextValue | null>(null);

export function useConnectionBanner(): BannerContextValue {
  const ctx = useContext(ConnectionBannerContext);
  if (!ctx) {
    return { setBanner: () => {}, resetBanner: () => {} };
  }
  return ctx;
}

const navigation = [
  { name: "Overview", href: "/", icon: LayoutDashboard },
  { name: "Pull Requests", href: "/pull-requests", icon: GitPullRequest },
  { name: "Job Queue", href: "/jobs", icon: BriefcaseBusiness },
  { name: "AI Agents", href: "/agents", icon: Bot },
  { name: "System Monitoring", href: "/monitoring", icon: Activity },
  { name: "Analytics", href: "/analytics", icon: BarChart3 },
  { name: "Settings", href: "/settings", icon: Settings },
];

const titles: Record<string, string> = {
  "/": "Overview",
  "/pull-requests": "Pull Requests",
  "/jobs": "Job Queue",
  "/agents": "AI Agents",
  "/monitoring": "System Monitoring",
  "/analytics": "Analytics",
  "/settings": "Settings",
};

const bannerDotClass: Record<ConnectionBannerMode, string> = {
  live: "bg-[#68b88a]",
  disconnected: "bg-[#df8b95]",
  connecting: "bg-[#ddb96b]",
  demo: "bg-[#9b8df2]",
};

export function AppShell({
  children,
  isDemoMode = false,
}: Readonly<{ children: React.ReactNode; isDemoMode?: boolean }>) {
  const pathname = usePathname();
  const router = useRouter();
  const [mobileOpen, setMobileOpen] = useState(false);
  const [notificationsOpen, setNotificationsOpen] = useState(false);
  const [bannerOverride, setBannerOverride] = useState<{
    pathname: string;
    state: ConnectionBannerState;
  } | null>(null);

  const title =
    titles[pathname] ??
    (pathname.startsWith("/pull-requests") ? "Pull Request" : "CodeSage");

  const isLiveConnectedRoute =
    pathname === "/" || pathname.startsWith("/pull-requests");

  const activeBanner =
    bannerOverride && bannerOverride.pathname === pathname
      ? bannerOverride.state
      : isLiveConnectedRoute
        ? DEFAULT_LIVE_CONNECTING_BANNER
        : DEFAULT_DEMO_BANNER;

  const bannerCtx = useMemo<BannerContextValue>(
    () => ({
      setBanner: (state) => setBannerOverride({ pathname, state }),
      resetBanner: () => setBannerOverride(null),
    }),
    [pathname]
  );

  return (
    <ConnectionBannerContext.Provider value={bannerCtx}>
      <div className="min-h-screen bg-[#0b0d12] text-[#f4f6fa]">
        {mobileOpen && (
          <button
            className="fixed inset-0 z-40 bg-black/60 md:hidden"
            aria-label="Close navigation"
            onClick={() => setMobileOpen(false)}
          />
        )}
        <aside
          className={`fixed inset-y-0 left-0 z-50 flex w-[244px] flex-col border-r border-[#242936] bg-[#10131a] transition-transform md:translate-x-0 ${
            mobileOpen ? "translate-x-0" : "-translate-x-full"
          }`}
        >
          <div className="flex h-16 items-center justify-between px-5">
            <Link href="/" className="flex items-center gap-3">
              <div className="grid size-8 place-items-center rounded-lg bg-[#7c6ee6] font-bold text-white">
                C
              </div>
              <div>
                <div className="text-sm font-semibold">CodeSage</div>
                <div className="text-[10px] text-[#858b99]">
                  AI CODE REVIEW PLATFORM
                </div>
              </div>
            </Link>
            <button
              className="md:hidden"
              onClick={() => setMobileOpen(false)}
              aria-label="Close sidebar"
            >
              <X size={18} />
            </button>
          </div>
          <nav className="flex-1 space-y-1 px-3 py-4">
            {navigation.map((item) => {
              const active =
                item.href === "/"
                  ? pathname === "/"
                  : pathname.startsWith(item.href);
              const Icon = item.icon;
              return (
                <Link
                  key={item.href}
                  href={item.href}
                  onClick={() => setMobileOpen(false)}
                  className={`flex h-10 items-center gap-3 rounded-md px-3 text-sm transition ${
                    active
                      ? "bg-[#20253a] text-white"
                      : "text-[#a1a7b4] hover:bg-[#171b24] hover:text-white"
                  }`}
                >
                  <Icon size={17} />
                  {item.name}
                </Link>
              );
            })}
          </nav>
          <div className="border-t border-[#242936] p-3">
            <button
              className="flex w-full items-center gap-3 rounded-md px-2 py-2 text-left hover:bg-[#171b24]"
              aria-label="Profile"
            >
              <div className="grid size-8 place-items-center rounded-full bg-[#262b39] text-xs">
                {isDemoMode ? "AV" : "HS"}
              </div>
              <div className="min-w-0 flex-1">
                <div className="text-xs font-medium">
                  {isDemoMode ? "Avani" : "Harsh Sharma"}
                </div>
                <div className="truncate text-[11px] text-[#858b99]">
                  Local workspace
                </div>
              </div>
              <ChevronDown size={14} />
            </button>
          </div>
        </aside>

        <div className="md:pl-[244px]">
          <header className="sticky top-0 z-30 flex h-16 items-center border-b border-[#242936] bg-[#0b0d12]/95 px-4 backdrop-blur md:px-6">
            <button
              className="mr-3 md:hidden"
              onClick={() => setMobileOpen(true)}
              aria-label="Open navigation"
            >
              <Menu size={20} />
            </button>
            <div className="min-w-0 flex-1">
              <div className="text-[11px] text-[#858b99]">
                CodeSage / {title}
              </div>
              <h1 className="truncate text-sm font-semibold">{title}</h1>
            </div>
            <div className="hidden w-[260px] items-center gap-2 rounded-md border border-[#282e3a] bg-[#11141b] px-3 py-2 text-xs text-[#858b99] lg:flex">
              <Search size={14} />
              <span>Search reviews, jobs...</span>
              <kbd className="ml-auto rounded border border-[#343b49] px-1.5 py-0.5">
                ⌘K
              </kbd>
            </div>
            <button
              className="ml-3 grid size-9 place-items-center rounded-md border border-[#282e3a] text-[#a1a7b4] hover:text-white"
              aria-label="Refresh"
              onClick={() => router.refresh()}
            >
              <RefreshCw size={15} />
            </button>
            <div className="relative">
              <button
                className="ml-2 grid size-9 place-items-center rounded-md border border-[#282e3a] text-[#a1a7b4] hover:text-white"
                aria-label="Notifications"
                onClick={() => setNotificationsOpen(!notificationsOpen)}
              >
                <Bell size={15} />
              </button>
              {notificationsOpen && (
                <div className="absolute right-0 top-11 w-72 rounded-lg border border-[#282e3a] bg-[#151923] p-3 shadow-xl">
                  <div className="mb-2 text-xs font-semibold">
                    Notifications
                  </div>
                  <div className="rounded-md bg-[#1b202b] p-3 text-xs text-[#b7bdc8]">
                    {activeBanner.mode === "live"
                      ? "Connected to local PostgreSQL & Redis overview API."
                      : "Switch to Overview to inspect live local review telemetry."}
                  </div>
                </div>
              )}
            </div>
          </header>
          <div className="mx-auto max-w-[1500px] p-4 md:p-6">
            <div
              className={`mb-5 flex items-center justify-between rounded-md border px-3 py-2 text-[11px] ${
                activeBanner.mode === "disconnected"
                  ? "border-[#57343a] bg-[#28191d] text-[#df8b95]"
                  : "border-[#282e3a] bg-[#151923] text-[#a1a7b4]"
              }`}
            >
              <span>
                <span
                  className={`mr-2 inline-block size-1.5 rounded-full ${bannerDotClass[activeBanner.mode]}`}
                />
                {activeBanner.label}
              </span>
              <span className="hidden sm:inline">{activeBanner.detail}</span>
            </div>
            {children}
          </div>
        </div>
      </div>
    </ConnectionBannerContext.Provider>
  );
}
