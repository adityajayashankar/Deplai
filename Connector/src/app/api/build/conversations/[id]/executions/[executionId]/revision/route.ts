import { NextRequest, NextResponse } from 'next/server';
import { getAuthenticatedUser } from '@/lib/auth';
import { agentConversations } from '@/lib/deplai-build/agent-conversations';
import { readExecutionRevision } from '@/lib/deplai-build/revision-http';

export const runtime = 'nodejs';

export async function GET(request: NextRequest, context: { params: Promise<{ id: string; executionId: string }> }) {
  const user = await getAuthenticatedUser();
  const { id, executionId } = await context.params;
  const result = await readExecutionRevision(agentConversations(), user?.id ?? null, id, executionId, request.nextUrl.searchParams.get('revision'));
  return NextResponse.json(result.body, { status: result.status, headers: { 'Cache-Control': 'no-store' } });
}
