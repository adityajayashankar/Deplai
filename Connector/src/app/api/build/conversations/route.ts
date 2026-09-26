import { NextResponse } from 'next/server';
import { getAuthenticatedUser } from '@/lib/auth';
import { agentConversations } from '@/lib/deplai-build/agent-conversations';
import { conversationErrorResponse } from '@/lib/deplai-build/conversation-http';

export const runtime = 'nodejs';

export async function GET() {
  const user = await getAuthenticatedUser();
  if (!user) return NextResponse.json({ error: 'Authentication required' }, { status: 401 });
  try {
    const conversations = await agentConversations().list(user.id);
    return NextResponse.json({ conversations }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return conversationErrorResponse(error, 'Unable to load conversations.');
  }
}

export async function POST() {
  const user = await getAuthenticatedUser();
  if (!user) return NextResponse.json({ error: 'Authentication required' }, { status: 401 });
  try {
    const conversation = await agentConversations().create(user.id);
    return NextResponse.json({ conversation }, { status: 201, headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return conversationErrorResponse(error, 'Unable to create a conversation.');
  }
}
