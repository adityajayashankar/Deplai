import { NextRequest, NextResponse } from 'next/server';
import { getAuthenticatedUser } from '@/lib/auth';
import { agentConversations } from '@/lib/deplai-build/agent-conversations';
import { readExecutionArchive } from '@/lib/deplai-build/revision-http';

export const runtime = 'nodejs';

export async function GET(request: NextRequest, context: { params: Promise<{ id: string; executionId: string }> }) {
  const user = await getAuthenticatedUser();
  const { id, executionId } = await context.params;
  const result = await readExecutionArchive(agentConversations(), user?.id ?? null, id, executionId, request.nextUrl.searchParams.get('revision'));
  if (!('zip' in result)) return NextResponse.json(result.body, { status: result.status, headers: { 'Cache-Control': 'no-store' } });
  return new Response(new Uint8Array(result.zip), {
    status: 200,
    headers: {
      'Content-Type': 'application/zip',
      'Content-Disposition': `attachment; filename="${result.filename}"`,
      'Content-Length': String(result.zip.length),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}
