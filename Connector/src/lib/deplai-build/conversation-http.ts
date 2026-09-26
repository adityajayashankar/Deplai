import { NextResponse } from 'next/server';
import { ConversationAccessError, ConversationRequestError } from './conversation-types';

export function conversationError(error: unknown, fallback: string) {
  if (error instanceof ConversationAccessError || error instanceof ConversationRequestError) {
    return { status: error.status, error: error.message };
  }
  const code = typeof (error as { code?: unknown }).code === 'string' ? (error as { code: string }).code : '';
  if (code) {
    console.info(JSON.stringify({ source: 'agent-conversation', event: 'conversation.hydration.failed', code }));
    return { status: 503, error: fallback };
  }
  const message = error instanceof Error && error.message && error.message.length < 240 ? error.message : fallback;
  return { status: 400, error: message };
}

export function conversationErrorResponse(error: unknown, fallback: string) {
  const body = conversationError(error, fallback);
  return NextResponse.json({ error: body.error }, { status: body.status, headers: { 'Cache-Control': 'no-store' } });
}

export function isConversationId(value: string) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}
