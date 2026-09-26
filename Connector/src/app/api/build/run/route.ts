import { NextRequest, NextResponse } from 'next/server';
import { getAuthenticatedUser } from '@/lib/auth';
import { presentBuild } from '@/lib/deplai-build/build-run';
import { BuildBlocked, BuildPaused } from '@/lib/deplai-build/build-pipeline';
import { executeBuild } from '@/lib/deplai-build/conversation-build';
import { isConversationId } from '@/lib/deplai-build/conversation-http';
import { retainConversationRun } from '@/lib/deplai-build/conversation-runs';
import type { InterviewAnswer } from '@/lib/deplai-build/product-interview';

export const runtime = 'nodejs';

function isAnswer(value: unknown): value is InterviewAnswer {
  if (!value || typeof value !== 'object') return false;
  const answer = value as { questionId?: unknown; choice?: unknown };
  return typeof answer.questionId === 'string' && typeof answer.choice === 'string';
}

export async function POST(request: NextRequest) {
  const user = await getAuthenticatedUser();
  if (!user) return NextResponse.json({ error: 'Authentication required' }, { status: 401 });
  try {
    const body = await request.json() as { request?: unknown; interviewId?: unknown; answers?: unknown; conversationId?: unknown };
    if (typeof body.interviewId === 'string') {
      if (typeof body.conversationId !== 'string' || !isConversationId(body.conversationId)) {
        return NextResponse.json({ error: 'Choose a conversation before building.' }, { status: 400 });
      }
      const conversationId = body.conversationId.toLowerCase();
      const answers = Array.isArray(body.answers) ? body.answers.filter(isAnswer) : [];
      const result = await retainConversationRun(conversationId, executeBuild(user.id, conversationId, body.interviewId, answers));
      return NextResponse.json(result.body, { status: result.status, headers: { 'Cache-Control': 'no-store' } });
    }
    if (typeof body.request !== 'string') return NextResponse.json({ error: 'Describe the product you want built.' }, { status: 400 });
    return NextResponse.json({ build: presentBuild(body.request, user.id) }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'The build could not be planned.';
    const status = error instanceof BuildPaused ? 409 : 400;
    const state = error instanceof BuildPaused ? 'paused' : error instanceof BuildBlocked ? 'blocked' : undefined;
    return NextResponse.json(state ? { error: message, status: state } : { error: message }, { status, headers: { 'Cache-Control': 'no-store' } });
  }
}
