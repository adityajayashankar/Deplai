import { NextRequest, NextResponse } from 'next/server';
import { getAuthenticatedUser } from '@/lib/auth';
import { agentConversations } from '@/lib/deplai-build/agent-conversations';
import { conversationErrorResponse, isConversationId } from '@/lib/deplai-build/conversation-http';

export const runtime = 'nodejs';

export async function GET(_request: NextRequest, context: { params: Promise<{ id: string }> }) {
  const user = await getAuthenticatedUser();
  if (!user) return NextResponse.json({ error: 'Authentication required' }, { status: 401 });
  const { id } = await context.params;
  if (!isConversationId(id)) return NextResponse.json({ error: 'Conversation not found' }, { status: 404 });
  try {
    const workspace = await agentConversations().workspace(user.id, id.toLowerCase());
    return NextResponse.json({ workspace }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return conversationErrorResponse(error, 'Unable to load conversation.');
  }
}
