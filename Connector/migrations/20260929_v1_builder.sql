-- Deplai V1 fixed-stack builder. Requires 20260928_agent_revision_store.sql.
-- Additive only: legacy executions keep working with these tables empty.

CREATE TABLE IF NOT EXISTS build_worker_capability_calls (
  capability_key VARCHAR(160) NOT NULL,
  execution_id CHAR(36) NOT NULL,
  calls INT UNSIGNED NOT NULL DEFAULT 0,
  PRIMARY KEY (capability_key),
  INDEX build_worker_capability_calls_execution (execution_id)
);

-- Prompt and context hashes only. Prompt text is never stored here.
CREATE TABLE IF NOT EXISTS agent_task_telemetry (
  execution_id CHAR(36) NOT NULL,
  task_id VARCHAR(64) NOT NULL,
  attempt INT UNSIGNED NOT NULL,
  bundle_id CHAR(64) CHARACTER SET ascii NOT NULL,
  model VARCHAR(128) NOT NULL,
  telemetry_json JSON NOT NULL,
  outcome VARCHAR(32) NOT NULL,
  duration_ms INT UNSIGNED NOT NULL,
  created_at DATETIME(3) NOT NULL,
  PRIMARY KEY (execution_id, task_id, attempt)
);

CREATE TABLE IF NOT EXISTS agent_browser_evaluations (
  execution_id CHAR(36) NOT NULL,
  epoch INT UNSIGNED NOT NULL,
  revision_id CHAR(64) CHARACTER SET ascii NOT NULL,
  evaluator VARCHAR(32) NOT NULL,
  model VARCHAR(128) NULL,
  status VARCHAR(16) NOT NULL,
  findings_json JSON NOT NULL,
  evidence_json JSON NOT NULL,
  created_at DATETIME(3) NOT NULL,
  PRIMARY KEY (execution_id, epoch, evaluator)
);
