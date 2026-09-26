import { NextRequest, NextResponse } from 'next/server';
import { getAuthenticatedUser } from '@/lib/auth';
import { agentConversations } from '@/lib/deplai-build/agent-conversations';
import { conversationErrorResponse } from '@/lib/deplai-build/conversation-http';

export const runtime = 'nodejs';

export async function POST(request: NextRequest) {
  const user = await getAuthenticatedUser();
  if (!user) return NextResponse.json({ error: 'Authentication required' }, { status: 401 });
  try {
    const body = await request.json() as { sessions?: unknown };
    const result = await agentConversations().importLegacy(user.id, body.sessions);
    return NextResponse.json(result, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return conversationErrorResponse(error, 'Unable to import conversations.');
  }
}
