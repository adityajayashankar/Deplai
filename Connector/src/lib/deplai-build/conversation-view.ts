import type { ClarificationRecord, ConversationWorkspace, MessageRecord } from './conversation-types';

export function conversationTitle(text: string) {
  const cleaned = text.replace(/\s+/g, ' ').trim();
  if (!cleaned) return 'New conversation';
  return cleaned.length > 56 ? `${cleaned.slice(0, 53)}…` : cleaned;
}

export function shouldApplyHydration(activeId: string, responseId: string, requestGeneration: number, currentGeneration: number) {
  return Boolean(activeId) && activeId === responseId && requestGeneration === currentGeneration;
}

export function shouldRenderStream(activeId: string, event: { conversationId: string }) {
  return Boolean(activeId) && activeId === event.conversationId;
}

export function streamConversationId(event: { conversationId: string; executionId?: string | null }) {
  return event.conversationId;
}

export type HydrationKind = 'loading' | 'error' | 'denied' | 'empty' | 'ready';

export function hydrationKind(input: { phase: 'loading' | 'error' | 'denied' | 'ready'; messageCount: number }): HydrationKind {
  if (input.phase === 'loading') return 'loading';
  if (input.phase === 'error') return 'error';
  if (input.phase === 'denied') return 'denied';
  if (input.messageCount === 0) return 'empty';
  return 'ready';
}

export type TranscriptRow = {
  type: 'request' | 'questions' | 'files' | 'error' | 'notice';
  id: string;
  refId: string | null;
};

export function visibleTranscript(messages: Array<Pick<MessageRecord, 'id' | 'kind' | 'refId'>>): TranscriptRow[] {
  const clarificationRefs = new Set(messages.filter((message) => message.kind === 'clarification' && message.refId).map((message) => message.refId));
  const rows: TranscriptRow[] = [];
  for (const message of messages) {
    if (message.kind === 'request' || message.kind === 'change') rows.push({ type: 'request', id: message.id, refId: message.refId });
    else if (message.kind === 'understanding') {
      if (message.refId && clarificationRefs.has(message.refId)) continue;
      rows.push({ type: 'questions', id: message.id, refId: message.refId });
    } else if (message.kind === 'clarification') rows.push({ type: 'questions', id: message.id, refId: message.refId });
    else if (message.kind === 'files') rows.push({ type: 'files', id: message.id, refId: message.refId });
    else if (message.kind === 'error') rows.push({ type: 'error', id: message.id, refId: message.refId });
    else if (message.kind === 'notice') rows.push({ type: 'notice', id: message.id, refId: message.refId });
  }
  return rows;
}

export function latestExecution(workspace: ConversationWorkspace) {
  return [...workspace.executions].sort(byTime).at(-1) ?? null;
}

export type VisibleLifecycle = 'blocked' | 'paused' | 'building' | 'reviewing' | 'waiting' | 'clarifying' | 'ready';

export function openClarification(workspace: Pick<ConversationWorkspace, 'clarifications'>) {
  return [...workspace.clarifications].reverse().find((item) => item.status === 'open' && item.questions.length > 0) ?? null;
}

export function unansweredQuestionCount(workspace: Pick<ConversationWorkspace, 'clarifications'>): number {
  return openClarification(workspace)?.questions.length ?? 0;
}

export function conversationLifecycle(workspace: Pick<ConversationWorkspace, 'conversation' | 'clarifications'>): VisibleLifecycle {
  switch (workspace.conversation.status) {
    case 'blocked': return 'blocked';
    case 'paused': return 'paused';
    case 'writing': return 'building';
    case 'done': return 'reviewing';
    case 'preparing': return 'clarifying';
    case 'asking': return unansweredQuestionCount(workspace) > 0 ? 'waiting' : 'ready';
    default: return 'ready';
  }
}

export function showWaitingForAnswers(workspace: Pick<ConversationWorkspace, 'conversation' | 'clarifications'>): boolean {
  return conversationLifecycle(workspace) === 'waiting';
}

export function clarificationReadyForBuild(workspace: Pick<ConversationWorkspace, 'conversation' | 'clarifications'>): ClarificationRecord | null {
  const status = workspace.conversation.status;
  if (status !== 'idle' && status !== 'asking') return null;
  const latest = [...workspace.clarifications].reverse()[0];
  if (!latest || latest.questions.length > 0) return null;
  if (latest.status !== 'accepted' && latest.status !== 'open') return null;
  return latest;
}

/** A retry rebuilds the accepted specification; answers come from the stored clarification, never the client. */
export function acceptedAnswers(clarification: Pick<ClarificationRecord, 'questions' | 'choices' | 'custom'>): Array<{ questionId: string; choice: string }> {
  return clarification.questions.map((question) => {
    const custom = clarification.custom[question.id]?.trim();
    return { questionId: question.id, choice: custom ? `custom:${custom}` : clarification.choices[question.id] || question.recommendationId };
  });
}

export function activeSpec(workspace: ConversationWorkspace) {
  const execution = latestExecution(workspace);
  if (execution) {
    return workspace.specs.find((spec) => spec.specId === execution.specId && spec.version === execution.specVersion) ?? null;
  }
  return [...workspace.specs].sort(byTime).at(-1) ?? null;
}

export function preferWorkspace<T extends { conversation: { id: string; updatedAt: string }; messages: unknown[] }>(fetched: T, published: T | null) {
  if (!published || published.conversation.id !== fetched.conversation.id) return fetched;
  if (published.conversation.updatedAt > fetched.conversation.updatedAt) return published;
  if (published.conversation.updatedAt === fetched.conversation.updatedAt && published.messages.length > fetched.messages.length) return published;
  return fetched;
}

export function nextConversationPath(conversations: Array<{ id: string; updatedAt: string }>, deletedId: string, activeId?: string) {
  if (!activeId || activeId !== deletedId) return null;
  const remaining = conversations
    .filter((item) => item.id !== deletedId)
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt) || right.id.localeCompare(left.id));
  return remaining[0] ? `/dashboard/agents/${remaining[0].id}` : '/dashboard/agents';
}

export function shouldIgnoreDeletedConversation(deletedIds: readonly string[], conversationId: string) {
  return deletedIds.includes(conversationId);
}

export function conversationStatusLabel(status: string) {
  switch (status) {
    case 'preparing': return 'Preparing questions';
    case 'asking': return 'Clarifying';
    case 'writing': return 'Building';
    case 'done': return 'Ready';
    case 'blocked': return 'Blocked';
    case 'paused': return 'Paused';
    default: return '';
  }
}

function byTime<T extends { createdAt: string; id?: string; specId?: string }>(left: T, right: T) {
  const time = left.createdAt.localeCompare(right.createdAt);
  if (time !== 0) return time;
  return (left.id || left.specId || '').localeCompare(right.id || right.specId || '');
}
