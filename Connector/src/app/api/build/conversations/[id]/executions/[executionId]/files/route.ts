import { NextRequest, NextResponse } from 'next/server';
import { getAuthenticatedUser } from '@/lib/auth';
import { agentConversations } from '@/lib/deplai-build/agent-conversations';
import { readExecutionFile } from '@/lib/deplai-build/revision-http';

export const runtime = 'nodejs';

export async function GET(request: NextRequest, context: { params: Promise<{ id: string; executionId: string }> }) {
  const user = await getAuthenticatedUser();
  const { id, executionId } = await context.params;
  const result = await readExecutionFile(
    agentConversations(),
    user?.id ?? null,
    id,
    executionId,
    request.nextUrl.searchParams.get('revision') ?? '',
    request.nextUrl.searchParams.get('path') ?? '',
    request.nextUrl.searchParams.get('base') === '1',
  );
  return NextResponse.json(result.body, { status: result.status, headers: { 'Cache-Control': 'no-store' } });
}
