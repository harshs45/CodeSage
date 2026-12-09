-- CodeSage Phase 5 Initial Schema
-- Stores durable tenant-scoped review history, per-agent provenance, consolidated findings,
-- and finding source attributions. Never stores diffs, source code snippets, tokens, or secrets.

CREATE TABLE IF NOT EXISTS installations (
  installation_id BIGINT PRIMARY KEY CHECK (installation_id > 0),
  account_login TEXT,
  account_type TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended', 'deleted')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS repositories (
  installation_id BIGINT NOT NULL REFERENCES installations(installation_id) ON DELETE CASCADE,
  repository_id BIGINT NOT NULL CHECK (repository_id > 0),
  owner TEXT NOT NULL CHECK (length(owner) > 0),
  name TEXT NOT NULL CHECK (length(name) > 0),
  full_name TEXT NOT NULL CHECK (length(full_name) > 0),
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (installation_id, repository_id)
);

CREATE TABLE IF NOT EXISTS pull_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  installation_id BIGINT NOT NULL,
  repository_id BIGINT NOT NULL,
  pr_number INTEGER NOT NULL CHECK (pr_number > 0),
  head_sha TEXT NOT NULL CHECK (head_sha ~ '^[0-9a-fA-F]{40,64}$'),
  state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'closed', 'merged')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (installation_id, repository_id, pr_number),
  UNIQUE (installation_id, id),
  FOREIGN KEY (installation_id, repository_id)
    REFERENCES repositories(installation_id, repository_id)
    ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS review_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  installation_id BIGINT NOT NULL,
  repository_id BIGINT NOT NULL,
  pull_request_id UUID NOT NULL,
  pr_number INTEGER NOT NULL CHECK (pr_number > 0),
  head_sha TEXT NOT NULL CHECK (head_sha ~ '^[0-9a-fA-F]{40,64}$'),
  bullmq_job_id TEXT NOT NULL CHECK (length(bullmq_job_id) > 0),
  delivery_id TEXT NOT NULL CHECK (length(delivery_id) > 0),
  correlation_id TEXT,
  status TEXT NOT NULL CHECK (
    status IN ('in_progress', 'completed', 'failed', 'superseded', 'interrupted', 'closed_pr', 'expired')
  ),
  coverage_status TEXT CHECK (coverage_status IN ('FULL', 'PARTIAL')),
  conclusion TEXT CHECK (conclusion IN ('success', 'neutral', 'cancelled', 'failure')),
  model TEXT NOT NULL CHECK (length(model) > 0),
  check_run_id BIGINT,
  files_received INTEGER NOT NULL DEFAULT 0 CHECK (files_received >= 0),
  files_reviewed INTEGER NOT NULL DEFAULT 0 CHECK (files_reviewed >= 0),
  files_excluded_by_policy INTEGER NOT NULL DEFAULT 0 CHECK (files_excluded_by_policy >= 0),
  files_skipped_by_limits INTEGER NOT NULL DEFAULT 0 CHECK (files_skipped_by_limits >= 0),
  files_truncated INTEGER NOT NULL DEFAULT 0 CHECK (files_truncated >= 0),
  unparseable_files INTEGER NOT NULL DEFAULT 0 CHECK (unparseable_files >= 0),
  hit_file_listing_cap BOOLEAN NOT NULL DEFAULT FALSE,
  prompt_tokens INTEGER NOT NULL DEFAULT 0 CHECK (prompt_tokens >= 0),
  completion_tokens INTEGER NOT NULL DEFAULT 0 CHECK (completion_tokens >= 0),
  total_tokens INTEGER NOT NULL DEFAULT 0 CHECK (total_tokens >= 0),
  estimated_cost_usd DOUBLE PRECISION NOT NULL DEFAULT 0 CHECK (estimated_cost_usd >= 0),
  filtered_findings_count INTEGER NOT NULL DEFAULT 0 CHECK (filtered_findings_count >= 0),
  revalidated_unanchored_count INTEGER NOT NULL DEFAULT 0 CHECK (revalidated_unanchored_count >= 0),
  conflict_findings_count INTEGER NOT NULL DEFAULT 0 CHECK (conflict_findings_count >= 0),
  error_code TEXT,
  safe_error_message TEXT,
  summary_markdown TEXT,
  findings_persisted_at TIMESTAMPTZ,
  check_run_completed_at TIMESTAMPTZ,
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (installation_id, repository_id, pr_number, head_sha),
  UNIQUE (installation_id, id),
  FOREIGN KEY (installation_id, pull_request_id)
    REFERENCES pull_requests(installation_id, id)
    ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS agent_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  installation_id BIGINT NOT NULL,
  review_run_id UUID NOT NULL,
  agent_id TEXT NOT NULL CHECK (
    agent_id IN ('security', 'logic-bug', 'performance', 'code-quality', 'database', 'accessibility')
  ),
  prompt_version TEXT NOT NULL CHECK (length(prompt_version) > 0),
  model TEXT NOT NULL CHECK (length(model) > 0),
  status TEXT NOT NULL CHECK (
    status IN ('succeeded', 'failed', 'budget_skipped', 'not_applicable', 'aborted')
  ),
  attempt_count INTEGER NOT NULL DEFAULT 1 CHECK (attempt_count >= 1),
  files_routed INTEGER NOT NULL DEFAULT 0 CHECK (files_routed >= 0),
  batches_planned INTEGER NOT NULL DEFAULT 0 CHECK (batches_planned >= 0),
  batches_executed INTEGER NOT NULL DEFAULT 0 CHECK (batches_executed >= 0),
  findings_count INTEGER NOT NULL DEFAULT 0 CHECK (findings_count >= 0),
  estimated_tokens INTEGER NOT NULL DEFAULT 0 CHECK (estimated_tokens >= 0),
  prompt_tokens INTEGER NOT NULL DEFAULT 0 CHECK (prompt_tokens >= 0),
  completion_tokens INTEGER NOT NULL DEFAULT 0 CHECK (completion_tokens >= 0),
  total_tokens INTEGER NOT NULL DEFAULT 0 CHECK (total_tokens >= 0),
  error_code TEXT,
  safe_message TEXT,
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (installation_id, review_run_id, agent_id),
  UNIQUE (installation_id, id),
  FOREIGN KEY (installation_id, review_run_id)
    REFERENCES review_runs(installation_id, id)
    ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS agent_findings (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  installation_id BIGINT NOT NULL,
  review_run_id UUID NOT NULL,
  agent_run_id UUID NOT NULL,
  agent_id TEXT NOT NULL CHECK (
    agent_id IN ('security', 'logic-bug', 'performance', 'code-quality', 'database', 'accessibility')
  ),
  prompt_version TEXT NOT NULL CHECK (length(prompt_version) > 0),
  finding_fingerprint TEXT NOT NULL CHECK (length(finding_fingerprint) > 0),
  is_anchored BOOLEAN NOT NULL,
  filename TEXT NOT NULL CHECK (length(filename) > 0),
  line_number INTEGER CHECK (line_number IS NULL OR line_number >= 1),
  severity TEXT NOT NULL CHECK (severity IN ('critical', 'high', 'medium', 'low', 'info')),
  category TEXT NOT NULL CHECK (
    category IN ('security', 'bug', 'logic', 'performance', 'maintainability', 'database', 'accessibility')
  ),
  confidence TEXT NOT NULL CHECK (confidence IN ('low', 'medium', 'high')),
  message TEXT NOT NULL CHECK (length(message) <= 2000),
  suggestion TEXT NOT NULL CHECK (length(suggestion) <= 2000),
  was_filtered BOOLEAN NOT NULL DEFAULT FALSE,
  filter_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (installation_id, agent_run_id, finding_fingerprint),
  UNIQUE (installation_id, id),
  FOREIGN KEY (installation_id, agent_run_id)
    REFERENCES agent_runs(installation_id, id)
    ON DELETE CASCADE,
  FOREIGN KEY (installation_id, review_run_id)
    REFERENCES review_runs(installation_id, id)
    ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS findings (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  installation_id BIGINT NOT NULL,
  review_run_id UUID NOT NULL,
  consolidated_key TEXT NOT NULL CHECK (length(consolidated_key) > 0),
  sort_order INTEGER NOT NULL CHECK (sort_order >= 0),
  is_anchored BOOLEAN NOT NULL,
  filename TEXT NOT NULL CHECK (length(filename) > 0),
  line_number INTEGER CHECK (line_number IS NULL OR line_number >= 1),
  severity TEXT NOT NULL CHECK (severity IN ('critical', 'high', 'medium', 'low', 'info')),
  category TEXT NOT NULL CHECK (
    category IN ('security', 'bug', 'logic', 'performance', 'maintainability', 'database', 'accessibility')
  ),
  confidence TEXT NOT NULL CHECK (confidence IN ('low', 'medium', 'high')),
  primary_agent_id TEXT NOT NULL CHECK (
    primary_agent_id IN ('security', 'logic-bug', 'performance', 'code-quality', 'database', 'accessibility')
  ),
  supporting_agents JSONB NOT NULL DEFAULT '[]'::jsonb,
  agreement_count INTEGER NOT NULL DEFAULT 1 CHECK (agreement_count >= 1),
  has_conflict BOOLEAN NOT NULL DEFAULT FALSE,
  conflict_note TEXT,
  message TEXT NOT NULL CHECK (length(message) <= 2000),
  suggestion TEXT NOT NULL CHECK (length(suggestion) <= 2000),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (installation_id, review_run_id, consolidated_key),
  UNIQUE (installation_id, id),
  FOREIGN KEY (installation_id, review_run_id)
    REFERENCES review_runs(installation_id, id)
    ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS finding_sources (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  installation_id BIGINT NOT NULL,
  review_run_id UUID NOT NULL,
  finding_id UUID NOT NULL,
  agent_finding_id UUID NOT NULL,
  agent_run_id UUID NOT NULL,
  agent_id TEXT NOT NULL CHECK (
    agent_id IN ('security', 'logic-bug', 'performance', 'code-quality', 'database', 'accessibility')
  ),
  prompt_version TEXT NOT NULL CHECK (length(prompt_version) > 0),
  original_severity TEXT NOT NULL CHECK (original_severity IN ('critical', 'high', 'medium', 'low', 'info')),
  original_confidence TEXT NOT NULL CHECK (original_confidence IN ('low', 'medium', 'high')),
  original_category TEXT NOT NULL CHECK (
    original_category IN ('security', 'bug', 'logic', 'performance', 'maintainability', 'database', 'accessibility')
  ),
  original_line INTEGER CHECK (original_line IS NULL OR original_line >= 1),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (installation_id, finding_id, agent_finding_id),
  FOREIGN KEY (installation_id, finding_id)
    REFERENCES findings(installation_id, id)
    ON DELETE CASCADE,
  FOREIGN KEY (installation_id, agent_finding_id)
    REFERENCES agent_findings(installation_id, id)
    ON DELETE CASCADE,
  FOREIGN KEY (installation_id, agent_run_id)
    REFERENCES agent_runs(installation_id, id)
    ON DELETE CASCADE,
  FOREIGN KEY (installation_id, review_run_id)
    REFERENCES review_runs(installation_id, id)
    ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_repositories_tenant_full_name
  ON repositories (installation_id, full_name);

CREATE INDEX IF NOT EXISTS idx_pull_requests_tenant_repo_pr
  ON pull_requests (installation_id, repository_id, pr_number, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_review_runs_tenant_pr_started
  ON review_runs (installation_id, repository_id, pr_number, started_at DESC);

CREATE INDEX IF NOT EXISTS idx_review_runs_tenant_head_sha
  ON review_runs (installation_id, head_sha);

CREATE INDEX IF NOT EXISTS idx_review_runs_tenant_delivery
  ON review_runs (installation_id, delivery_id);

CREATE INDEX IF NOT EXISTS idx_review_runs_tenant_job
  ON review_runs (installation_id, bullmq_job_id);

CREATE INDEX IF NOT EXISTS idx_agent_runs_tenant_review
  ON agent_runs (installation_id, review_run_id, agent_id);

CREATE INDEX IF NOT EXISTS idx_agent_findings_tenant_review
  ON agent_findings (installation_id, review_run_id, agent_id);

CREATE INDEX IF NOT EXISTS idx_findings_tenant_review_order
  ON findings (installation_id, review_run_id, is_anchored DESC, sort_order ASC);

CREATE INDEX IF NOT EXISTS idx_findings_tenant_severity
  ON findings (installation_id, review_run_id, severity);

CREATE INDEX IF NOT EXISTS idx_finding_sources_tenant_finding
  ON finding_sources (installation_id, finding_id);
