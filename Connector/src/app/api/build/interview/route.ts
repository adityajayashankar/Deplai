import { NextRequest, NextResponse } from 'next/server';
import { getAuthenticatedUser } from '@/lib/auth';
import { agentConversations } from '@/lib/deplai-build/agent-conversations';
import { harnessQuestions } from '@/lib/deplai-build/build-harness';
import { completeHarness } from '@/lib/deplai-build/build-harness-service';
import { beginConversationWork, rejectIfClosed } from '@/lib/deplai-build/conversation-activity';
import { continueResolvedBuild } from '@/lib/deplai-build/conversation-build';
import { conversationError, isConversationId } from '@/lib/deplai-build/conversation-http';
import { retainConversationRun } from '@/lib/deplai-build/conversation-runs';
import { ConversationAccessError, ConversationRequestError } from '@/lib/deplai-build/conversation-types';
import { clarificationReadyForBuild } from '@/lib/deplai-build/conversation-view';
import { acceptInterview } from '@/lib/deplai-build/product-interview';

export const runtime = 'nodejs';

export async function POST(request: NextRequest) {
  const user = await getAuthenticatedUser();
  if (!user) return NextResponse.json({ error: 'Authentication required' }, { status: 401 });
  const service = agentConversations();
  let conversationId = '';
  let started = false;
  try {
    const body = await request.json() as { request?: unknown; conversationId?: unknown };
    if (typeof body.conversationId !== 'string' || !isConversationId(body.conversationId) || typeof body.request !== 'string') {
      return NextResponse.json({ error: 'Describe the product you want built.' }, { status: 400 });
    }
    conversationId = body.conversationId.toLowerCase();
    const requestText = body.request;
    const work = beginConversationWork(conversationId);
    const result = await retainConversationRun(conversationId, (async () => {
      try {
      if (work.signal.aborted) throw new ConversationAccessError(404);
      await service.beginRequest(user.id, conversationId, requestText);
      started = true;
      const draft = await rejectIfClosed(conversationId, work.signal, harnessQuestions(requestText, (call) => completeHarness(user.id, call)));
      const interview = acceptInterview(user.id, requestText, JSON.stringify(draft));
      const saved = await service.saveClarification(user.id, conversationId, interview, requestText);
      const ready = clarificationReadyForBuild(saved);
      if (ready) {
        const begun = await service.beginRun(user.id, conversationId, ready.id, []);
        continueResolvedBuild(user.id, conversationId, ready.id, [], begun);
      }
      const workspace = await service.workspace(user.id, conversationId);
      return { interview: workspace.conversation.status === 'asking' ? interview : null, workspace, model: 'z-ai/glm-5.3-flash' };
      } finally {
        work.release();
      }
    })());
    return NextResponse.json(result, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    if (started && conversationId && !(error instanceof ConversationAccessError) && !(error instanceof ConversationRequestError && error.status === 409)) {
      const message = error instanceof Error ? error.message : 'The questions could not be prepared.';
      await service.failRequest(user.id, conversationId, message).catch(() => undefined);
    }
    const workspace = started ? await service.workspace(user.id, conversationId).catch(() => null) : null;
    const body = conversationError(error, 'The questions could not be prepared.');
    return NextResponse.json(workspace ? { error: body.error, workspace } : { error: body.error }, { status: body.status, headers: { 'Cache-Control': 'no-store' } });
  }
}
