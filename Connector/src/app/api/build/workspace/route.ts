import { NextRequest, NextResponse } from 'next/server';
import { getAuthenticatedUser } from '@/lib/auth';
import { assertIdentifier } from '@/lib/deplai-build/contracts';
import { getBuildWorkspace, listBuildWorkspaces } from '@/lib/deplai-build/preview-workspace';

export const runtime = 'nodejs';
const reply = (body: unknown, status = 200) => NextResponse.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

export async function GET(request: NextRequest) {
  const user = await getAuthenticatedUser();
  if (!user) return reply({ error: 'Authentication required' }, 401);
  try {
    const sessionId = request.nextUrl.searchParams.get('session_id');
    if (!sessionId) return reply({ sessions: await listBuildWorkspaces(user.id) });
    assertIdentifier(sessionId);
    const workspace = await getBuildWorkspace(user.id, sessionId);
    return workspace ? reply({ workspace }) : reply({ error: 'BuildSession not found' }, 404);
  } catch {
    return reply({ error: 'Build workspace is unavailable. Verify your session access and retry.' }, 400);
  }
}
