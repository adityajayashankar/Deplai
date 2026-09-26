const retained = new Map<string, Promise<unknown>>();

export function retainConversationRun<T>(conversationId: string, work: Promise<T>): Promise<T> {
  const current = work.finally(() => {
    if (retained.get(conversationId) === current) retained.delete(conversationId);
  });
  retained.set(conversationId, current);
  return current;
}

export function retainedConversationRun(conversationId: string) {
  return retained.get(conversationId) ?? null;
}
