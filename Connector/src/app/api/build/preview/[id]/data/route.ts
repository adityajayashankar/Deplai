import { NextRequest, NextResponse } from 'next/server';
import { getAuthenticatedUser } from '@/lib/auth';
import { readPreview, writePreview } from '@/lib/deplai-build/preview-app';

export const runtime = 'nodejs';
const reply = (body: unknown, status = 200) => NextResponse.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

export async function GET(_request: NextRequest, context: { params: Promise<{ id: string }> }) {
  const user = await getAuthenticatedUser();
  if (!user) return reply({ error: 'Authentication required' }, 401);
  const { id } = await context.params;
  const data = readPreview(id, user.id);
  return data ? reply(data) : reply({ error: 'Preview not found' }, 404);
}

export async function POST(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  const user = await getAuthenticatedUser();
  if (!user) return reply({ error: 'Authentication required' }, 401);
  const { id } = await context.params;
  try {
    const body = await request.json() as { name?: unknown };
    if (typeof body.name !== 'string') return reply({ error: 'Enter a name for this preview record.' }, 400);
    const row = writePreview(id, user.id, body.name);
    return row ? reply({ row }, 201) : reply({ error: 'Preview not found' }, 404);
  } catch (error) {
    return reply({ error: error instanceof Error ? error.message : 'The preview record was not saved.' }, 400);
  }
}
