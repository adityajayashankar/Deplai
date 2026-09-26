-- Durable DeplAI Agent conversations. A conversation owns messages, clarifications,
-- specification versions, and executions. Execution files stay in the codebase store.
CREATE TABLE IF NOT EXISTS agent_conversations (
  id CHAR(36) NOT NULL,
  user_id VARCHAR(36) NOT NULL,
  title VARCHAR(255) NOT NULL,
  status VARCHAR(32) NOT NULL,
  created_at DATETIME(3) NOT NULL,
  updated_at DATETIME(3) NOT NULL,
  PRIMARY KEY (id),
  INDEX agent_conversations_user_updated (user_id, updated_at),
  CONSTRAINT agent_conversations_user_fk FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS agent_conversation_messages (
  id CHAR(36) NOT NULL,
  conversation_id CHAR(36) NOT NULL,
  sequence_no INT UNSIGNED NOT NULL,
  role VARCHAR(16) NOT NULL,
  kind VARCHAR(32) NOT NULL,
  body TEXT NOT NULL,
  ref_id CHAR(36) NULL,
  created_at DATETIME(3) NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY agent_message_order (conversation_id, sequence_no),
  INDEX agent_message_ref (conversation_id, ref_id),
  CONSTRAINT agent_message_conversation_fk FOREIGN KEY (conversation_id) REFERENCES agent_conversations(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS agent_clarifications (
  id CHAR(36) NOT NULL,
  conversation_id CHAR(36) NOT NULL,
  user_id VARCHAR(36) NOT NULL,
  request_text TEXT NOT NULL,
  understanding TEXT NOT NULL,
  questions_json JSON NOT NULL,
  choices_json JSON NOT NULL,
  custom_json JSON NOT NULL,
  status VARCHAR(16) NOT NULL,
  created_at DATETIME(3) NOT NULL,
  updated_at DATETIME(3) NOT NULL,
  PRIMARY KEY (id),
  INDEX agent_clarification_conversation (conversation_id, created_at),
  CONSTRAINT agent_clarification_conversation_fk FOREIGN KEY (conversation_id) REFERENCES agent_conversations(id) ON DELETE CASCADE,
  CONSTRAINT agent_clarification_user_fk FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS agent_build_specs (
  spec_id CHAR(36) NOT NULL,
  version INT UNSIGNED NOT NULL,
  conversation_id CHAR(36) NOT NULL,
  clarification_id CHAR(36) NOT NULL,
  user_id VARCHAR(36) NOT NULL,
  original_request TEXT NOT NULL,
  spec_json JSON NOT NULL,
  created_at DATETIME(3) NOT NULL,
  PRIMARY KEY (spec_id, version),
  INDEX agent_spec_conversation (conversation_id, created_at),
  CONSTRAINT agent_spec_conversation_fk FOREIGN KEY (conversation_id) REFERENCES agent_conversations(id) ON DELETE CASCADE,
  CONSTRAINT agent_spec_user_fk FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS agent_executions (
  id CHAR(36) NOT NULL,
  conversation_id CHAR(36) NOT NULL,
  spec_id CHAR(36) NOT NULL,
  spec_version INT UNSIGNED NOT NULL,
  clarification_id CHAR(36) NOT NULL,
  user_id VARCHAR(36) NOT NULL,
  preview_id CHAR(36) NULL,
  preview_url VARCHAR(255) NULL,
  codebase_id CHAR(36) NOT NULL,
  status VARCHAR(16) NOT NULL,
  note TEXT NOT NULL,
  summary TEXT NOT NULL,
  quality_json JSON NULL,
  events_json JSON NOT NULL,
  decisions_json JSON NOT NULL,
  diagnostics_json JSON NULL,
  progress_json JSON NULL,
  created_at DATETIME(3) NOT NULL,
  updated_at DATETIME(3) NOT NULL,
  PRIMARY KEY (id),
  INDEX agent_execution_conversation (conversation_id, created_at),
  CONSTRAINT agent_execution_conversation_fk FOREIGN KEY (conversation_id) REFERENCES agent_conversations(id) ON DELETE CASCADE,
  CONSTRAINT agent_execution_user_fk FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
