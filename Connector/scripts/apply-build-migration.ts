import fs from 'node:fs';
import path from 'node:path';
import { loadEnvConfig } from '@next/env';
import mysql from 'mysql2/promise';

loadEnvConfig(path.resolve(__dirname, '..'));

const FILES = [
  '20260920_build_sessions.sql',
  '20260920_build_secrets.sql',
  '20260922_build_preview_workspace.sql',
  '20260926_agent_conversations.sql',
  '20260926_agent_conversation_tombstones.sql',
  '20260926_agent_projects_v2.sql',
];

const EXECUTION_COLUMNS: Array<[string, string]> = [
  ['diagnostics_json', 'ADD COLUMN diagnostics_json JSON NULL AFTER decisions_json'],
  ['progress_json', 'ADD COLUMN progress_json JSON NULL AFTER diagnostics_json'],
  ['project_id', 'ADD COLUMN project_id CHAR(36) NULL AFTER codebase_id'],
  ['head_revision_id', 'ADD COLUMN head_revision_id CHAR(64) NULL AFTER project_id'],
  ['parent_execution_id', 'ADD COLUMN parent_execution_id CHAR(36) NULL AFTER head_revision_id'],
  ['seed_revision_id', 'ADD COLUMN seed_revision_id CHAR(64) NULL AFTER parent_execution_id'],
];

const REVISION_COLUMNS: Array<[string, string]> = [
  ['conversation_id', 'ADD COLUMN conversation_id CHAR(36) NULL AFTER project_id'],
  ['file_count', 'ADD COLUMN file_count INT UNSIGNED NOT NULL DEFAULT 0 AFTER verification_state'],
  ['total_bytes', 'ADD COLUMN total_bytes BIGINT UNSIGNED NOT NULL DEFAULT 0 AFTER file_count'],
];

async function applyFile(connection: mysql.Connection, file: string) {
  const sql = fs.readFileSync(path.resolve(__dirname, '../migrations', file), 'utf8');
  for (const statement of sql.replace(/^\s*--.*$/gm, '').split(';').map(s => s.trim()).filter(Boolean)) {
    await connection.query(statement);
  }
}

async function columns(connection: mysql.Connection, table: string): Promise<Set<string>> {
  const [rows] = await connection.query<mysql.RowDataPacket[]>(
    'SELECT COLUMN_NAME AS name FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?',
    [table],
  );
  return new Set(rows.map(row => String(row.name)));
}

async function addMissing(connection: mysql.Connection, table: string, wanted: Array<[string, string]>) {
  const present = await columns(connection, table);
  for (const [name, clause] of wanted) {
    if (!present.has(name)) await connection.query(`ALTER TABLE ${table} ${clause}`);
  }
}

async function main() {
  const connection = await mysql.createConnection({
    host: process.env.DB_HOST || 'localhost', port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER || 'root', password: process.env.DB_PASSWORD || '',
    database: process.env.DB_NAME || 'deplai', multipleStatements: false,
  });
  let acquired = false;
  try {
    const [rows] = await connection.query<mysql.RowDataPacket[]>("SELECT GET_LOCK('deplai-build-migration-v1', 30) AS acquired");
    acquired = Number(rows[0]?.acquired) === 1;
    if (!acquired) throw new Error('Migration lock unavailable');
    for (const file of FILES) await applyFile(connection, file);
    await addMissing(connection, 'agent_executions', EXECUTION_COLUMNS);
    await addMissing(connection, 'agent_project_revisions', REVISION_COLUMNS);
    const [keys] = await connection.query<mysql.RowDataPacket[]>(
      `SELECT COLUMN_NAME AS name FROM information_schema.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'agent_project_revisions' AND CONSTRAINT_NAME = 'PRIMARY' ORDER BY ORDINAL_POSITION`,
    );
    // Identical source in two projects must not collide, so the digest is scoped by project.
    if (keys.map(row => String(row.name)).join(',') !== 'project_id,id') {
      await connection.query('ALTER TABLE agent_project_revisions DROP PRIMARY KEY, ADD PRIMARY KEY (project_id, id)');
    }
    await applyFile(connection, '20260928_agent_revision_store.sql');
    await applyFile(connection, '20260929_v1_builder.sql');
    console.log('Build session migration applied. User code execution remains disabled.');
  } finally {
    if (acquired) await connection.query("SELECT RELEASE_LOCK('deplai-build-migration-v1')");
    await connection.end();
  }
}
main().catch(() => {
  // Driver messages can contain connection information; never print raw errors.
  console.error('Build migration failed. Check database connectivity, schema prerequisites and migration permissions.');
  process.exitCode = 1;
});
