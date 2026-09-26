-- Additive project, revision, and build-job records.
-- Existing conversations remain valid. A project link is optional and lives in a new table.

CREATE TABLE IF NOT EXISTS agent_projects (
  id CHAR(36) NOT NULL,
  user_id VARCHAR(36) NOT NULL,
  name VARCHAR(255) NOT NULL,
  canonical_revision_id CHAR(64) NULL,
  created_at DATETIME(3) NOT NULL,
  updated_at DATETIME(3) NOT NULL,
  PRIMARY KEY (id),
  INDEX agent_projects_user_updated (user_id, updated_at),
  CONSTRAINT agent_projects_user_fk FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS agent_project_conversations (
  project_id CHAR(36) NOT NULL,
  conversation_id CHAR(36) NOT NULL,
  created_at DATETIME(3) NOT NULL,
  PRIMARY KEY (project_id, conversation_id),
  CONSTRAINT agent_project_conversation_project_fk FOREIGN KEY (project_id) REFERENCES agent_projects(id) ON DELETE CASCADE,
  CONSTRAINT agent_project_conversation_conversation_fk FOREIGN KEY (conversation_id) REFERENCES agent_conversations(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS agent_project_revisions (
  id CHAR(64) NOT NULL,
  project_id CHAR(36) NOT NULL,
  parent_revision_id CHAR(64) NULL,
  execution_id CHAR(36) NOT NULL,
  kind VARCHAR(32) NOT NULL,
  verification_state VARCHAR(32) NOT NULL,
  created_at DATETIME(3) NOT NULL,
  PRIMARY KEY (id),
  INDEX agent_revision_project (project_id, created_at),
  CONSTRAINT agent_revision_project_fk FOREIGN KEY (project_id) REFERENCES agent_projects(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS agent_build_jobs (
  id CHAR(36) NOT NULL,
  project_id CHAR(36) NOT NULL,
  conversation_id CHAR(36) NOT NULL,
  execution_id CHAR(36) NOT NULL,
  status VARCHAR(32) NOT NULL,
  lease_owner VARCHAR(128) NULL,
  lease_expires_at DATETIME(3) NULL,
  attempt INT UNSIGNED NOT NULL,
  cancel_requested TINYINT(1) NOT NULL DEFAULT 0,
  created_at DATETIME(3) NOT NULL,
  started_at DATETIME(3) NULL,
  finished_at DATETIME(3) NULL,
  PRIMARY KEY (id),
  INDEX agent_build_jobs_status_lease (status, lease_expires_at),
  CONSTRAINT agent_build_jobs_project_fk FOREIGN KEY (project_id) REFERENCES agent_projects(id) ON DELETE CASCADE,
  CONSTRAINT agent_build_jobs_conversation_fk FOREIGN KEY (conversation_id) REFERENCES agent_conversations(id) ON DELETE CASCADE
);
