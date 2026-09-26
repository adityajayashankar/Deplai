import { NextRequest, NextResponse } from 'next/server';
import { getAuthenticatedUser } from '@/lib/auth';
import { previewBinding, previewDocument } from '@/lib/deplai-build/preview-app';

export const runtime = 'nodejs';

export async function GET(_request: NextRequest, context: { params: Promise<{ id: string }> }) {
  const user = await getAuthenticatedUser();
  if (!user) return NextResponse.json({ error: 'Authentication required' }, { status: 401 });
  const { id } = await context.params;
  const html = previewDocument(id, user.id);
  if (!html) return NextResponse.json({ error: 'Preview not found' }, { status: 404 });
  const binding = previewBinding(id, user.id);
  return new NextResponse(html, { headers: {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store, max-age=0',
    'Pragma': 'no-cache',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'",
    ...(binding ? { 'X-Deplai-Build-Spec': `${binding.buildSpecId}@${binding.buildSpecVersion}`, 'X-Deplai-Execution': binding.executionId, 'X-Deplai-Conversation': binding.conversationId } : {}),
  } });
}
