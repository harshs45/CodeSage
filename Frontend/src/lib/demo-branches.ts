export interface DemoBranch {
  name: string;
  updated: string;
  behind: number | null;
  ahead: number | null;
  pullRequest: number | null;
  branchUrl: string;
  pullRequestUrl: string | null;
}

export interface DemoBranchDashboard {
  displayName: string;
  githubOwner: string;
  repository: string;
  branches: DemoBranch[];
}

const repository = "harshs45/CodeSage";
const branches: Omit<DemoBranch, "branchUrl" | "pullRequestUrl">[] = [
  {
    name: "test/phase3-rate-limit-fix-e2e",
    updated: "2 hours ago",
    behind: 13,
    ahead: 2,
    pullRequest: 4,
  },
  {
    name: "test/phase4-code-quality-annotation",
    updated: "Yesterday",
    behind: 1,
    ahead: 1,
    pullRequest: 6,
  },
  {
    name: "test/phase4-production-smoke",
    updated: "Yesterday",
    behind: 1,
    ahead: 1,
    pullRequest: 5,
  },
  {
    name: "phase4/hybrid-local-worker",
    updated: "Yesterday",
    behind: 1,
    ahead: 0,
    pullRequest: null,
  },
  {
    name: "test/phase3-reliability-e2e",
    updated: "4 days ago",
    behind: 14,
    ahead: 1,
    pullRequest: 3,
  },
  {
    name: "test/phase3-multi-agent-e2e",
    updated: "4 days ago",
    behind: 15,
    ahead: 1,
    pullRequest: 2,
  },
  {
    name: "test-codesage",
    updated: "Not available",
    behind: null,
    ahead: null,
    pullRequest: null,
  },
];

export const demoBranchDashboard: DemoBranchDashboard = {
  displayName: "Avani",
  githubOwner: "a-123vani",
  repository,
  branches: branches.map((branch) => ({
    ...branch,
    branchUrl: `https://github.com/${repository}/tree/${branch.name}`,
    pullRequestUrl: branch.pullRequest
      ? `https://github.com/${repository}/pull/${branch.pullRequest}`
      : null,
  })),
};
