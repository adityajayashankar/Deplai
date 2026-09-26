export type ProgressSnapshot = {
  projectId: string;
  conversationId: string;
  executionId: string;
  taskId?: string;
  specialist?: string;
  stage: string;
};

export function formatProgressSse(snapshot: ProgressSnapshot, eventId: number): string {
  const data = JSON.stringify({
    projectId: snapshot.projectId,
    conversationId: snapshot.conversationId,
    executionId: snapshot.executionId,
    taskId: snapshot.taskId ?? null,
    specialist: snapshot.specialist ?? null,
    stage: snapshot.stage,
  });
  return `id: ${eventId}\nevent: progress\ndata: ${data}\n\n`;
}
