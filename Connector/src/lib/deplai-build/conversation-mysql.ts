import { query, withTransaction } from '../db';
import type { ConversationDatabase, ConversationResidue, ConversationTx } from './conversation-memory';
import { parseExecutionProgress } from './execution-progress';
import type {
  ClarificationRecord,
  ConversationRecord,
  ConversationStatus,
  ExecutionDiagnostics,
  ExecutionRecord,
  MessageKind,
  MessageRecord,
  SpecRecord,
} from './conversation-types';
import { CONVERSATION_STATUSES, ConversationAccessError } from './conversation-types';

type ConversationSql = <T>(sql: string, params?: unknown[]) => Promise<T>;

const STAMP = (column: string) => `CONCAT(DATE_FORMAT(${column}, '%Y-%m-%dT%H:%i:%s.'), LPAD(MICROSECOND(${column}) DIV 1000, 3, '0'), 'Z')`;
const EXECUTION_COLUMNS = `id, conversation_id, spec_id, spec_version, clarification_id, user_id, preview_id, preview_url, codebase_id, status, note, summary, quality_json, events_json, decisions_json, diagnostics_json, progress_json, ${STAMP('created_at')} AS created_at, ${STAMP('updated_at')} AS updated_at`;

function sqlTime(iso: string) {
  return new Date(iso).toISOString().slice(0, 23).replace('T', ' ');
}

function jsonValue<T>(value: unknown, fallback: T): T {
  if (value == null) return fallback;
  if (typeof value === 'string') {
    try { return JSON.parse(value) as T; } catch { return fallback; }
  }
  return value as T;
}

function statusOf(value: string): ConversationStatus {
  return CONVERSATION_STATUSES.includes(value as ConversationStatus) ? value as ConversationStatus : 'idle';
}

function mapConversation(row: { id: string; user_id: string; title: string; status: string; created_at: string; updated_at: string }): ConversationRecord {
  return { id: row.id, userId: row.user_id, title: row.title, status: statusOf(row.status), createdAt: row.created_at, updatedAt: row.updated_at };
}

function conversationSelect(alias = '') {
  const prefix = alias ? `${alias}.` : '';
  return `${prefix}id, ${prefix}user_id, ${prefix}title, ${prefix}status, ${STAMP(`${prefix}created_at`)} AS created_at, ${STAMP(`${prefix}updated_at`)} AS updated_at`;
}

export function createMysqlConversationDatabase(io?: { query: ConversationSql; transaction: <T>(work: (exec: ConversationSql) => Promise<T>) => Promise<T> }): ConversationDatabase {
  const runQuery = io?.query ?? (query as ConversationSql);
  const transaction = io?.transaction ?? (<T>(work: (exec: ConversationSql) => Promise<T>) => withTransaction((exec) => work(exec as ConversationSql)));
  const sealed = new Set<string>();

  function guard(conversationId: string) {
    if (sealed.has(conversationId)) throw new ConversationAccessError(404);
  }

  function bind(exec: ConversationSql): ConversationTx {
    return {
      async lock(id) {
        const rows = await exec<Array<{ id: string; user_id: string; title: string; status: string; created_at: string; updated_at: string }>>(
          `SELECT ${conversationSelect()} FROM agent_conversations WHERE id = ? FOR UPDATE`,
          [id],
        );
        return rows[0] ? mapConversation(rows[0]) : null;
      },
      async insertConversation(row) {
        guard(row.id);
        const tombstones = await exec<Array<{ id: string }>>(
          `SELECT id FROM agent_conversation_tombstones WHERE id = ? LIMIT 1`,
          [row.id],
        );
        if (tombstones.length) throw new ConversationAccessError(404);
        await exec(
          `INSERT INTO agent_conversations (id, user_id, title, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`,
          [row.id, row.userId, row.title, row.status, sqlTime(row.createdAt), sqlTime(row.updatedAt)],
        );
      },
      async updateConversation(row) {
        guard(row.id);
        await exec(
          `UPDATE agent_conversations SET title = ?, status = ?, updated_at = ? WHERE id = ? AND user_id = ?`,
          [row.title, row.status, sqlTime(row.updatedAt), row.id, row.userId],
        );
      },
      async messages(conversationId) {
        const rows = await exec<Array<{ id: string; conversation_id: string; sequence_no: number; role: 'user' | 'assistant'; kind: MessageKind; body: string; ref_id: string | null; created_at: string }>>(
          `SELECT id, conversation_id, sequence_no, role, kind, body, ref_id, ${STAMP('created_at')} AS created_at FROM agent_conversation_messages WHERE conversation_id = ? ORDER BY sequence_no ASC`,
          [conversationId],
        );
        return rows.map((row) => ({
          id: row.id,
          conversationId: row.conversation_id,
          sequence: Number(row.sequence_no),
          role: row.role,
          kind: row.kind,
          body: row.body,
          refId: row.ref_id,
          createdAt: row.created_at,
        }));
      },
      async insertMessage(row: MessageRecord) {
        guard(row.conversationId);
        await exec(
          `INSERT INTO agent_conversation_messages (id, conversation_id, sequence_no, role, kind, body, ref_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          [row.id, row.conversationId, row.sequence, row.role, row.kind, row.body, row.refId, sqlTime(row.createdAt)],
        );
      },
      async clarifications(conversationId) {
        const rows = await exec<Array<Record<string, unknown>>>(
          `SELECT id, conversation_id, user_id, request_text, understanding, questions_json, choices_json, custom_json, status, ${STAMP('created_at')} AS created_at, ${STAMP('updated_at')} AS updated_at FROM agent_clarifications WHERE conversation_id = ? ORDER BY created_at ASC`,
          [conversationId],
        );
        return rows.map(mapClarification);
      },
      async insertClarification(row: ClarificationRecord) {
        guard(row.conversationId);
        await exec(
          `INSERT INTO agent_clarifications (id, conversation_id, user_id, request_text, understanding, questions_json, choices_json, custom_json, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [row.id, row.conversationId, row.userId, row.requestText, row.understanding, JSON.stringify(row.questions), JSON.stringify(row.choices), JSON.stringify(row.custom), row.status, sqlTime(row.createdAt), sqlTime(row.updatedAt)],
        );
      },
      async updateClarification(row: ClarificationRecord) {
        guard(row.conversationId);
        await exec(
          `UPDATE agent_clarifications SET questions_json = ?, choices_json = ?, custom_json = ?, status = ?, updated_at = ? WHERE id = ? AND user_id = ?`,
          [JSON.stringify(row.questions), JSON.stringify(row.choices), JSON.stringify(row.custom), row.status, sqlTime(row.updatedAt), row.id, row.userId],
        );
      },
      async specs(conversationId) {
        const rows = await exec<Array<Record<string, unknown>>>(
          `SELECT spec_id, version, conversation_id, clarification_id, user_id, original_request, spec_json, ${STAMP('created_at')} AS created_at FROM agent_build_specs WHERE conversation_id = ? ORDER BY created_at ASC, version ASC`,
          [conversationId],
        );
        return rows.map(mapSpec);
      },
      async insertSpec(row: SpecRecord) {
        guard(row.conversationId);
        await exec(
          `INSERT INTO agent_build_specs (spec_id, version, conversation_id, clarification_id, user_id, original_request, spec_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          [row.specId, row.version, row.conversationId, row.clarificationId, row.userId, row.originalRequest, JSON.stringify(row.spec), sqlTime(row.createdAt)],
        );
      },
      async executions(conversationId) {
        const rows = await exec<Array<Record<string, unknown>>>(
          `SELECT ${EXECUTION_COLUMNS} FROM agent_executions WHERE conversation_id = ? ORDER BY created_at ASC`,
          [conversationId],
        );
        return rows.map(mapExecution);
      },
      async insertExecution(row: ExecutionRecord) {
        guard(row.conversationId);
        await exec(
          `INSERT INTO agent_executions (id, conversation_id, spec_id, spec_version, clarification_id, user_id, preview_id, preview_url, codebase_id, status, note, summary, quality_json, events_json, decisions_json, diagnostics_json, progress_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          executionParams(row),
        );
      },
      async updateExecution(row: ExecutionRecord) {
        guard(row.conversationId);
        await exec(
          `UPDATE agent_executions SET spec_id = ?, spec_version = ?, clarification_id = ?, preview_id = ?, preview_url = ?, codebase_id = ?, status = ?, note = ?, summary = ?, quality_json = ?, events_json = ?, decisions_json = ?, diagnostics_json = ?, progress_json = ?, updated_at = ? WHERE id = ? AND user_id = ?`,
          [row.specId, row.specVersion, row.clarificationId, row.previewId, row.previewUrl, row.codebaseId, row.status, row.note, row.summary, row.quality ? JSON.stringify(row.quality) : null, JSON.stringify(row.events), JSON.stringify(row.decisions), row.diagnostics ? JSON.stringify(row.diagnostics) : null, row.progress ? JSON.stringify(row.progress) : null, sqlTime(row.updatedAt), row.id, row.userId],
        );
      },
      async findExecution(executionId) {
        const rows = await exec<Array<Record<string, unknown>>>(
          `SELECT ${EXECUTION_COLUMNS} FROM agent_executions WHERE id = ? LIMIT 1`,
          [executionId],
        );
        return rows[0] ? mapExecution(rows[0]) : null;
      },
      async codebaseShared(codebaseId, conversationId) {
        const rows = await exec<Array<{ conversation_id: string }>>(
          `SELECT conversation_id FROM agent_executions WHERE codebase_id = ? AND conversation_id <> ? LIMIT 1`,
          [codebaseId, conversationId],
        );
        return rows.length > 0;
      },
      async purge(conversationId, userId) {
        const rows = await exec<Array<{ id: string; user_id: string }>>(
          `SELECT id, user_id FROM agent_conversations WHERE id = ? LIMIT 1`,
          [conversationId],
        );
        const row = rows[0];
        if (!row) return false;
        if (row.user_id !== userId) throw new ConversationAccessError(403);
        sealed.add(conversationId);
        await exec(`DELETE FROM agent_conversation_messages WHERE conversation_id = ?`, [conversationId]);
        await exec(`DELETE FROM agent_clarifications WHERE conversation_id = ?`, [conversationId]);
        await exec(`DELETE FROM agent_build_specs WHERE conversation_id = ?`, [conversationId]);
        await exec(`DELETE FROM agent_executions WHERE conversation_id = ?`, [conversationId]);
        await exec(
          `INSERT INTO agent_conversation_tombstones (id, user_id, deleted_at) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE deleted_at = VALUES(deleted_at), user_id = VALUES(user_id)`,
          [conversationId, userId, sqlTime(new Date().toISOString())],
        );
        await exec(`DELETE FROM agent_conversations WHERE id = ? AND user_id = ?`, [conversationId, userId]);
        return true;
      },
    };
  }

  return {
    transaction<T>(work: (tx: ConversationTx) => Promise<T>) {
      return transaction((exec) => work(bind(exec)));
    },
    async list(userId) {
      const rows = await runQuery<Array<{ id: string; user_id: string; title: string; status: string; created_at: string; updated_at: string }>>(
        `SELECT ${conversationSelect()} FROM agent_conversations WHERE user_id = ? ORDER BY updated_at DESC LIMIT 50`,
        [userId],
      );
      return rows.map(mapConversation);
    },
    async find(id) {
      const rows = await runQuery<Array<{ id: string; user_id: string; title: string; status: string; created_at: string; updated_at: string }>>(
        `SELECT ${conversationSelect()} FROM agent_conversations WHERE id = ? LIMIT 1`,
        [id],
      );
      return rows[0] ? mapConversation(rows[0]) : null;
    },
    seal(id) {
      sealed.add(id);
    },
    sealed(id) {
      return sealed.has(id);
    },
    async residue(conversationId): Promise<ConversationResidue> {
      const rows = await runQuery<Array<ConversationResidue>>(
        `SELECT
          (SELECT COUNT(*) FROM agent_conversations WHERE id = ?) AS conversations,
          (SELECT COUNT(*) FROM agent_conversation_messages WHERE conversation_id = ?) AS messages,
          (SELECT COUNT(*) FROM agent_clarifications WHERE conversation_id = ?) AS clarifications,
          (SELECT COUNT(*) FROM agent_build_specs WHERE conversation_id = ?) AS specs,
          (SELECT COUNT(*) FROM agent_executions WHERE conversation_id = ?) AS executions`,
        [conversationId, conversationId, conversationId, conversationId, conversationId],
      );
      const row = rows[0];
      return {
        conversations: Number(row?.conversations ?? 0),
        messages: Number(row?.messages ?? 0),
        clarifications: Number(row?.clarifications ?? 0),
        specs: Number(row?.specs ?? 0),
        executions: Number(row?.executions ?? 0),
      };
    },
  };
}

function mapClarification(row: Record<string, unknown>): ClarificationRecord {
  const questions = jsonValue<ClarificationRecord['questions']>(row.questions_json, []);
  const choices = jsonValue<Record<string, string>>(row.choices_json, {});
  const custom = jsonValue<Record<string, string>>(row.custom_json, {});
  return {
    id: String(row.id),
    conversationId: String(row.conversation_id),
    userId: String(row.user_id),
    requestText: String(row.request_text ?? ''),
    understanding: String(row.understanding ?? ''),
    questions: Array.isArray(questions) ? questions : [],
    choices: choices && typeof choices === 'object' ? choices : {},
    custom: custom && typeof custom === 'object' ? custom : {},
    status: row.status === 'accepted' ? 'accepted' : 'open',
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function mapSpec(row: Record<string, unknown>): SpecRecord {
  const spec = jsonValue<Record<string, unknown>>(row.spec_json, {});
  return {
    specId: String(row.spec_id),
    version: Number(row.version),
    conversationId: String(row.conversation_id),
    clarificationId: String(row.clarification_id),
    userId: String(row.user_id),
    originalRequest: String(row.original_request ?? ''),
    spec: spec && typeof spec === 'object' && !Array.isArray(spec) ? spec : {},
    createdAt: String(row.created_at),
  };
}

function mapExecution(row: Record<string, unknown>): ExecutionRecord {
  const quality = jsonValue<Record<string, boolean> | null>(row.quality_json, null);
  const events = jsonValue<string[]>(row.events_json, []);
  const decisions = jsonValue<Array<{ question: string; answer: string }>>(row.decisions_json, []);
  const status = row.status === 'ready' || row.status === 'blocked' || row.status === 'paused' || row.status === 'failed' || row.status === 'running' ? row.status : 'failed';
  return {
    id: String(row.id),
    conversationId: String(row.conversation_id),
    specId: String(row.spec_id),
    specVersion: Number(row.spec_version),
    clarificationId: String(row.clarification_id),
    userId: String(row.user_id),
    previewId: row.preview_id ? String(row.preview_id) : null,
    previewUrl: row.preview_url ? String(row.preview_url) : null,
    codebaseId: String(row.codebase_id),
    status,
    note: String(row.note ?? ''),
    summary: String(row.summary ?? ''),
    quality: quality && typeof quality === 'object' && !Array.isArray(quality) ? quality : null,
    events: Array.isArray(events) ? events.filter((item): item is string => typeof item === 'string') : [],
    decisions: Array.isArray(decisions) ? decisions.filter((item) => item && typeof item.question === 'string' && typeof item.answer === 'string') : [],
    diagnostics: storedDiagnostics(row.diagnostics_json),
    progress: parseExecutionProgress(jsonValue(row.progress_json, null)),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function executionParams(row: ExecutionRecord) {
  return [row.id, row.conversationId, row.specId, row.specVersion, row.clarificationId, row.userId, row.previewId, row.previewUrl, row.codebaseId, row.status, row.note, row.summary, row.quality ? JSON.stringify(row.quality) : null, JSON.stringify(row.events), JSON.stringify(row.decisions), row.diagnostics ? JSON.stringify(row.diagnostics) : null, row.progress ? JSON.stringify(row.progress) : null, sqlTime(row.createdAt), sqlTime(row.updatedAt)];
}

function storedDiagnostics(value: unknown): ExecutionDiagnostics | null {
  const parsed = jsonValue<ExecutionDiagnostics | null>(value, null);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !Array.isArray(parsed.agentTraces)) return null;
  return parsed;
}
