-- Durable generated-source revisions. Worktrees are disposable; a revision is the
-- durable record of generated source for a project, and an execution references an
-- ordered chain of revisions. Requires 20260926_agent_projects_v2.sql and the guarded
-- alters in scripts/apply-build-migration.ts (revision primary key (project_id, id)).

CREATE TABLE IF NOT EXISTS agent_revision_objects (
  user_id VARCHAR(36) NOT NULL,
  sha256 CHAR(64) CHARACTER SET ascii NOT NULL,
  size_bytes INT UNSIGNED NOT NULL,
  encoding VARCHAR(16) NOT NULL,
  content MEDIUMBLOB NOT NULL,
  created_at DATETIME(3) NOT NULL,
  PRIMARY KEY (user_id, sha256),
  CONSTRAINT agent_revision_objects_user_fk FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS agent_revision_files (
  project_id CHAR(36) CHARACTER SET ascii NOT NULL,
  revision_id CHAR(64) CHARACTER SET ascii NOT NULL,
  path VARCHAR(512) NOT NULL,
  sha256 CHAR(64) CHARACTER SET ascii NOT NULL,
  size_bytes INT UNSIGNED NOT NULL,
  PRIMARY KEY (project_id, revision_id, path),
  INDEX agent_revision_files_object (sha256)
);

CREATE TABLE IF NOT EXISTS agent_execution_revisions (
  execution_id CHAR(36) NOT NULL,
  sequence_no INT UNSIGNED NOT NULL,
  project_id CHAR(36) NOT NULL,
  revision_id CHAR(64) NOT NULL,
  kind VARCHAR(16) NOT NULL,
  task_id VARCHAR(64) NULL,
  created_at DATETIME(3) NOT NULL,
  PRIMARY KEY (execution_id, sequence_no),
  INDEX agent_execution_revisions_revision (project_id, revision_id)
);

CREATE TABLE IF NOT EXISTS agent_execution_artifacts (
  execution_id CHAR(36) NOT NULL,
  name VARCHAR(128) NOT NULL,
  user_id VARCHAR(36) NOT NULL,
  sha256 CHAR(64) CHARACTER SET ascii NOT NULL,
  size_bytes INT UNSIGNED NOT NULL,
  revision_id CHAR(64) NULL,
  created_at DATETIME(3) NOT NULL,
  PRIMARY KEY (execution_id, name),
  INDEX agent_execution_artifacts_object (user_id, sha256)
);
