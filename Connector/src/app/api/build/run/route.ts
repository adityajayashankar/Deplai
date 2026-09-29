import { NextRequest, NextResponse } from 'next/server';
import { getAuthenticatedUser } from '@/lib/auth';
import { denyUnlessPlanFeature } from '@/lib/billing/plan-access-guard';
import { presentBuild } from '@/lib/deplai-build/build-run';
import { BuildBlocked, BuildPaused } from '@/lib/deplai-build/build-pipeline';
import { executeBuild, executeModify } from '@/lib/deplai-build/conversation-build';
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
  const denied = await denyUnlessPlanFeature(request, user, 'deplai_agent');
  if (denied) return denied;
  try {
    const body = await request.json() as { request?: unknown; interviewId?: unknown; answers?: unknown; conversationId?: unknown; retry?: unknown; fixOf?: unknown; modifyOf?: unknown };
    if (body.modifyOf !== undefined) {
      const modifyOf = body.modifyOf && typeof body.modifyOf === 'object' ? body.modifyOf as { executionId?: unknown; request?: unknown } : {};
      if (typeof body.conversationId !== 'string' || !isConversationId(body.conversationId)) {
        return NextResponse.json({ error: 'Choose a conversation before changing a build.' }, { status: 400 });
      }
      if (typeof modifyOf.executionId !== 'string' || !isConversationId(modifyOf.executionId)) {
        return NextResponse.json({ error: 'Choose the finished build to change.' }, { status: 400 });
      }
      if (typeof modifyOf.request !== 'string') return NextResponse.json({ error: 'Describe the change.' }, { status: 400 });
      const conversationId = body.conversationId.toLowerCase();
      const result = await retainConversationRun(conversationId, executeModify(user.id, conversationId, modifyOf.executionId.toLowerCase(), modifyOf.request));
      return NextResponse.json(result.body, { status: result.status, headers: { 'Cache-Control': 'no-store' } });
    }
    if (typeof body.interviewId === 'string') {
      if (typeof body.conversationId !== 'string' || !isConversationId(body.conversationId)) {
        return NextResponse.json({ error: 'Choose a conversation before building.' }, { status: 400 });
      }
      if (body.retry !== undefined && typeof body.retry !== 'boolean') {
        return NextResponse.json({ error: 'Retry must be true or false.' }, { status: 400 });
      }
      const fixOf = body.fixOf && typeof body.fixOf === 'object' ? (body.fixOf as { executionId?: unknown }).executionId : undefined;
      if (body.fixOf !== undefined && (typeof fixOf !== 'string' || !isConversationId(fixOf))) {
        return NextResponse.json({ error: 'Choose the failed build to fix.' }, { status: 400 });
      }
      const conversationId = body.conversationId.toLowerCase();
      const retry = body.retry === true;
      const answers = retry || fixOf ? [] : Array.isArray(body.answers) ? body.answers.filter(isAnswer) : [];
      const result = await retainConversationRun(conversationId, executeBuild(user.id, conversationId, body.interviewId, answers, { retry, fixOf: typeof fixOf === 'string' ? fixOf.toLowerCase() : undefined }));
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
