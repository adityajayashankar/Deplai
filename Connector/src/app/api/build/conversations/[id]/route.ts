import { NextRequest, NextResponse } from 'next/server';
import { getAuthenticatedUser } from '@/lib/auth';
import { agentConversations } from '@/lib/deplai-build/agent-conversations';
import { conversationErrorResponse, isConversationId } from '@/lib/deplai-build/conversation-http';

export const runtime = 'nodejs';

export async function PATCH(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  const user = await getAuthenticatedUser();
  if (!user) return NextResponse.json({ error: 'Authentication required' }, { status: 401 });
  const { id } = await context.params;
  if (!isConversationId(id)) return NextResponse.json({ error: 'Conversation not found' }, { status: 404 });
  const conversationId = id.toLowerCase();
  try {
    const body = await request.json() as { action?: unknown; clarificationId?: unknown; choices?: unknown; custom?: unknown };
    const service = agentConversations();
    if (body.action === 'cancel') {
      await service.cancel(user.id, conversationId);
      const workspace = await service.workspace(user.id, conversationId);
      return NextResponse.json({ workspace }, { headers: { 'Cache-Control': 'no-store' } });
    }
    if (body.action === 'choices' && typeof body.clarificationId === 'string' && isRecord(body.choices) && isRecord(body.custom)) {
      await service.saveChoices(user.id, conversationId, body.clarificationId, body.choices, body.custom);
      return NextResponse.json({ ok: true }, { headers: { 'Cache-Control': 'no-store' } });
    }
    return NextResponse.json({ error: 'Unsupported conversation update.' }, { status: 400 });
  } catch (error) {
    return conversationErrorResponse(error, 'Unable to update the conversation.');
  }
}

export async function DELETE(_request: NextRequest, context: { params: Promise<{ id: string }> }) {
  const user = await getAuthenticatedUser();
  if (!user) return NextResponse.json({ error: 'Authentication required' }, { status: 401 });
  const { id } = await context.params;
  if (!isConversationId(id)) return NextResponse.json({ error: 'Conversation not found' }, { status: 404 });
  try {
    const result = await agentConversations().remove(user.id, id.toLowerCase());
    return NextResponse.json(result, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return conversationErrorResponse(error, 'Could not delete conversation.');
  }
}

function isRecord(value: unknown): value is Record<string, string> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value) && Object.values(value as Record<string, unknown>).every((item) => typeof item === 'string');
}
