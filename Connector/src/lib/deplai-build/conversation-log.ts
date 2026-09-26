const EVENTS = new Set([
  'conversation.created',
  'conversation.selected',
  'conversation.hydration.started',
  'conversation.hydration.completed',
  'conversation.hydration.failed',
  'message.persisted',
  'execution.attached',
  'execution.opened',
  'execution.blocked',
  'execution.completed',
  'execution.diagnostics.persist_failed',
  'conversation.stream.attached',
  'conversation.stream.detached',
  'conversation.delete.started',
  'conversation.delete.completed',
  'conversation.delete.failed',
]);

export function conversationEvent(event: string, fields: Record<string, string | number | null> = {}) {
  if (!EVENTS.has(event)) return;
  const payload: Record<string, string | number | null> = { source: 'agent-conversation', event };
  for (const [key, value] of Object.entries(fields)) {
    if (key === 'body' || key === 'prompt' || key === 'reasoning' || key === 'contents') continue;
    if (typeof value === 'string' || typeof value === 'number' || value === null) payload[key] = value;
  }
  console.info(JSON.stringify(payload));
}
