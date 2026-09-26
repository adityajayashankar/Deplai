import { ConversationAccessError } from './conversation-types';
import type {
  ClarificationRecord,
  ConversationRecord,
  ExecutionRecord,
  MessageRecord,
  SpecRecord,
} from './conversation-types';

export type ConversationResidue = {
  conversations: number;
  messages: number;
  clarifications: number;
  specs: number;
  executions: number;
};

export interface ConversationTx {
  lock(id: string): Promise<ConversationRecord | null>;
  insertConversation(row: ConversationRecord): Promise<void>;
  updateConversation(row: ConversationRecord): Promise<void>;
  messages(conversationId: string): Promise<MessageRecord[]>;
  insertMessage(row: MessageRecord): Promise<void>;
  clarifications(conversationId: string): Promise<ClarificationRecord[]>;
  insertClarification(row: ClarificationRecord): Promise<void>;
  updateClarification(row: ClarificationRecord): Promise<void>;
  specs(conversationId: string): Promise<SpecRecord[]>;
  insertSpec(row: SpecRecord): Promise<void>;
  executions(conversationId: string): Promise<ExecutionRecord[]>;
  insertExecution(row: ExecutionRecord): Promise<void>;
  updateExecution(row: ExecutionRecord): Promise<void>;
  findExecution(id: string): Promise<ExecutionRecord | null>;
  codebaseShared(codebaseId: string, conversationId: string): Promise<boolean>;
  purge(conversationId: string, userId: string): Promise<boolean>;
}

export interface ConversationDatabase {
  transaction<T>(work: (tx: ConversationTx) => Promise<T>): Promise<T>;
  list(userId: string): Promise<ConversationRecord[]>;
  find(id: string): Promise<ConversationRecord | null>;
  seal(id: string): void;
  sealed(id: string): boolean;
  residue(conversationId: string): Promise<ConversationResidue>;
}

type MemoryState = {
  conversations: ConversationRecord[];
  messages: MessageRecord[];
  clarifications: ClarificationRecord[];
  specs: SpecRecord[];
  executions: ExecutionRecord[];
};

function clone<T>(value: T): T {
  return structuredClone(value);
}

export function createMemoryConversationDatabase(): ConversationDatabase {
  let state: MemoryState = { conversations: [], messages: [], clarifications: [], specs: [], executions: [] };
  const sealed = new Set<string>();

  function withoutSealed(source: MemoryState): MemoryState {
    return {
      conversations: source.conversations.filter((row) => !sealed.has(row.id)),
      messages: source.messages.filter((row) => !sealed.has(row.conversationId)),
      clarifications: source.clarifications.filter((row) => !sealed.has(row.conversationId)),
      specs: source.specs.filter((row) => !sealed.has(row.conversationId)),
      executions: source.executions.filter((row) => !sealed.has(row.conversationId)),
    };
  }

  function guard(conversationId: string) {
    if (sealed.has(conversationId)) throw new ConversationAccessError(404);
  }

  function tx(): ConversationTx {
    return {
      async lock(id) {
        return clone(state.conversations.find((row) => row.id === id) ?? null);
      },
      async insertConversation(row) {
        guard(row.id);
        if (state.conversations.some((item) => item.id === row.id)) throw new Error('Conversation already exists');
        state.conversations.push(clone(row));
      },
      async updateConversation(row) {
        guard(row.id);
        const index = state.conversations.findIndex((item) => item.id === row.id && item.userId === row.userId);
        if (index < 0) throw new Error('Conversation not found');
        state.conversations[index] = clone(row);
      },
      async messages(conversationId) {
        return state.messages.filter((row) => row.conversationId === conversationId).sort((a, b) => a.sequence - b.sequence).map(clone);
      },
      async insertMessage(row) {
        guard(row.conversationId);
        if (state.messages.some((item) => item.conversationId === row.conversationId && item.sequence === row.sequence)) throw new Error('Duplicate message sequence');
        state.messages.push(clone(row));
      },
      async clarifications(conversationId) {
        return state.clarifications.filter((row) => row.conversationId === conversationId).sort((a, b) => a.createdAt.localeCompare(b.createdAt)).map(clone);
      },
      async insertClarification(row) {
        guard(row.conversationId);
        if (state.clarifications.some((item) => item.id === row.id)) throw new Error('Clarification already exists');
        state.clarifications.push(clone(row));
      },
      async updateClarification(row) {
        guard(row.conversationId);
        const index = state.clarifications.findIndex((item) => item.id === row.id && item.userId === row.userId);
        if (index < 0) throw new Error('Clarification not found');
        state.clarifications[index] = clone(row);
      },
      async specs(conversationId) {
        return state.specs.filter((row) => row.conversationId === conversationId).sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.version - b.version).map(clone);
      },
      async insertSpec(row) {
        guard(row.conversationId);
        if (state.specs.some((item) => item.specId === row.specId && item.version === row.version)) throw new Error('Specification version already exists');
        state.specs.push(clone(row));
      },
      async executions(conversationId) {
        return state.executions.filter((row) => row.conversationId === conversationId).sort((a, b) => a.createdAt.localeCompare(b.createdAt)).map(clone);
      },
      async insertExecution(row) {
        guard(row.conversationId);
        if (state.executions.some((item) => item.id === row.id)) throw new Error('Execution already exists');
        state.executions.push(clone(row));
      },
      async updateExecution(row) {
        guard(row.conversationId);
        const index = state.executions.findIndex((item) => item.id === row.id && item.userId === row.userId);
        if (index < 0) throw new Error('Execution not found');
        state.executions[index] = clone(row);
      },
      async findExecution(id) {
        return clone(state.executions.find((row) => row.id === id) ?? null);
      },
      async codebaseShared(codebaseId, conversationId) {
        return state.executions.some((row) => row.codebaseId === codebaseId && row.conversationId !== conversationId);
      },
      async purge(conversationId, userId) {
        const row = state.conversations.find((item) => item.id === conversationId);
        if (!row) return false;
        if (row.userId !== userId) throw new ConversationAccessError(403);
        sealed.add(conversationId);
        state = {
          conversations: state.conversations.filter((item) => item.id !== conversationId),
          messages: state.messages.filter((item) => item.conversationId !== conversationId),
          clarifications: state.clarifications.filter((item) => item.conversationId !== conversationId),
          specs: state.specs.filter((item) => item.conversationId !== conversationId),
          executions: state.executions.filter((item) => item.conversationId !== conversationId),
        };
        return true;
      },
    };
  }

  return {
    async transaction(work) {
      const snapshot = clone(state);
      try {
        return await work(tx());
      } catch (error) {
        state = withoutSealed(snapshot);
        throw error;
      }
    },
    async list(userId) {
      return state.conversations
        .filter((row) => row.userId === userId)
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.id.localeCompare(a.id))
        .slice(0, 50)
        .map(clone);
    },
    async find(id) {
      return clone(state.conversations.find((row) => row.id === id) ?? null);
    },
    seal(id) {
      sealed.add(id);
    },
    sealed(id) {
      return sealed.has(id);
    },
    async residue(conversationId) {
      return {
        conversations: state.conversations.filter((row) => row.id === conversationId).length,
        messages: state.messages.filter((row) => row.conversationId === conversationId).length,
        clarifications: state.clarifications.filter((row) => row.conversationId === conversationId).length,
        specs: state.specs.filter((row) => row.conversationId === conversationId).length,
        executions: state.executions.filter((row) => row.conversationId === conversationId).length,
      };
    },
  };
}
