-- Harmless E2E fixture for Phase 3 Database specialist verification (unused by runtime).

ALTER TABLE audit_logs ADD COLUMN org_id BIGINT NOT NULL;

SELECT id, event_type, created_at
FROM audit_logs
WHERE org_id = $1
ORDER BY created_at DESC;
