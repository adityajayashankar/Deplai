-- Phase 9 preview-workspace observations and commands. Additive and scoped to BuildSession.
-- Values are written by the trusted preview controller, never by browser requests.
CREATE TABLE IF NOT EXISTS build_preview_snapshots (
  session_id VARCHAR(64) NOT NULL,
  preview_id VARCHAR(64) NOT NULL,
  source_revision VARCHAR(64) NOT NULL,
  worktree_id VARCHAR(64) NOT NULL,
  state VARCHAR(32) NOT NULL,
  health_state VARCHAR(32) NOT NULL,
  preview_origin VARCHAR(2048) NULL,
  failure_stage VARCHAR(64) NULL,
  failure_code VARCHAR(64) NULL,
  idle_expires_at DATETIME(3) NULL,
  observed_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (session_id),
  UNIQUE KEY build_preview_snapshot_id (preview_id),
  CONSTRAINT build_preview_snapshot_session_fk FOREIGN KEY (session_id) REFERENCES build_sessions(session_id) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS build_preview_services (
  session_id VARCHAR(64) NOT NULL,
  preview_id VARCHAR(64) NOT NULL,
  service_id VARCHAR(64) NOT NULL,
  resource_type VARCHAR(64) NOT NULL,
  state VARCHAR(32) NOT NULL,
  health_state VARCHAR(32) NOT NULL,
  internal_port SMALLINT UNSIGNED NULL,
  internal_route VARCHAR(255) NULL,
  revision VARCHAR(64) NULL,
  restart_count INT UNSIGNED NOT NULL DEFAULT 0,
  metrics_json JSON NULL,
  observed_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (session_id, service_id),
  CONSTRAINT build_preview_service_session_fk FOREIGN KEY (session_id) REFERENCES build_sessions(session_id) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS build_preview_logs (
  session_id VARCHAR(64) NOT NULL,
  preview_id VARCHAR(64) NOT NULL,
  service_id VARCHAR(64) NOT NULL,
  sequence BIGINT UNSIGNED NOT NULL,
  level VARCHAR(16) NOT NULL,
  message VARCHAR(4096) NOT NULL,
  observed_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (session_id, service_id, sequence),
  INDEX build_preview_log_session_observed (session_id, observed_at)
);

CREATE TABLE IF NOT EXISTS build_preview_control_requests (
  request_id VARCHAR(64) PRIMARY KEY,
  session_id VARCHAR(64) NOT NULL,
  preview_id VARCHAR(64) NULL,
  requester_user_id VARCHAR(36) NOT NULL,
  action VARCHAR(32) NOT NULL,
  service_id VARCHAR(64) NULL,
  state VARCHAR(32) NOT NULL DEFAULT 'REQUESTED',
  requested_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  observed_at DATETIME(3) NULL,
  failure_code VARCHAR(64) NULL,
  CONSTRAINT build_preview_control_session_fk FOREIGN KEY (session_id) REFERENCES build_sessions(session_id) ON DELETE RESTRICT,
  CONSTRAINT build_preview_control_user_fk FOREIGN KEY (requester_user_id) REFERENCES users(id) ON DELETE RESTRICT,
  INDEX build_preview_control_pending (session_id, state, requested_at)
);
