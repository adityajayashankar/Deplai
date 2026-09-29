import { restorePreviewSession, type PreviewBinding } from './preview-app';
import { createConversationService } from './conversation-service';
import { createMysqlConversationDatabase } from './conversation-mysql';
import type { CodeFile, ExecutionRecord } from './conversation-types';
import { deleteUserCodebase, hasUserCodebase, readUserCodebase, writeUserCodebase } from './user-codebase';
import { productionRevisionStore } from './revision-store';

function readFiles(userId: string, codebaseId: string): CodeFile[] {
  try {
    return readUserCodebase(userId, codebaseId);
  } catch {
    return [];
  }
}

function writeFiles(userId: string, codebaseId: string, files: CodeFile[]) {
  writeUserCodebase(userId, codebaseId, Object.fromEntries(files.map((file) => [file.path, file.contents])));
}

export function previewHtmlFromFiles(files: CodeFile[]) {
  return files.find((file) => file.path === '.deplai/preview.html')?.contents
    || files.find((file) => file.path === 'apps/web/index.html' && /<html[\s>]/i.test(file.contents))?.contents
    || '';
}

function restoreExecutionPreview(userId: string, execution: ExecutionRecord, files: CodeFile[]) {
  if (!execution.previewId) return;
  const html = previewHtmlFromFiles(files);
  if (!html) return;
  const binding: PreviewBinding = {
    buildSpecId: execution.specId,
    buildSpecVersion: execution.specVersion,
    executionId: execution.id,
    interviewId: execution.clarificationId,
    conversationId: execution.conversationId,
  };
  restorePreviewSession(execution.previewId, userId, html, binding);
}

const revisions = productionRevisionStore();

const service = createConversationService(createMysqlConversationDatabase(), {
  readFiles,
  hasFiles: hasUserCodebase,
  writeFiles,
  onFiles: restoreExecutionPreview,
  revisions,
  onDelete: async (plan) => {
    await revisions.deleteConversation(plan.userId, plan.conversationId, plan.executions.map((execution) => execution.id));
    for (const codebaseId of plan.exclusiveCodebases) deleteUserCodebase(plan.userId, codebaseId);
  },
});

export function agentConversations() {
  return service;
}
