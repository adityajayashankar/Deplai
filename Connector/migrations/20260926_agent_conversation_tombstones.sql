-- Prevents a deleted conversation id from being inserted again.
-- Child rows are removed with the conversation; this row stays so a late writer
-- cannot recreate that conversation.
CREATE TABLE IF NOT EXISTS agent_conversation_tombstones (
  id CHAR(36) NOT NULL,
  user_id VARCHAR(36) NOT NULL,
  deleted_at DATETIME(3) NOT NULL,
  PRIMARY KEY (id),
  INDEX agent_conversation_tombstones_user (user_id),
  CONSTRAINT agent_conversation_tombstone_user_fk FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
