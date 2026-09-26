import { NextRequest, NextResponse } from 'next/server';
import { getAuthenticatedUser } from '@/lib/auth';
import { isAllowedBrowserOrigin } from '@/lib/agentic-websocket';
import { assertIdentifier } from '@/lib/deplai-build/contracts';
import { CONTROL_ACTIONS, requestPreviewControl, type PreviewControlAction } from '@/lib/deplai-build/preview-workspace';

export const runtime = 'nodejs';
const reply = (body: unknown, status = 200) => NextResponse.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

async function requestJson(request: NextRequest): Promise<Record<string, unknown> | null> {
  if (!request.headers.get('content-type')?.startsWith('application/json')) return null;
  const reader = request.body?.getReader(); if (!reader) return null;
  const chunks: Uint8Array[] = []; let size = 0;
  while (true) {
    const value = await reader.read(); if (value.done) break;
    size += value.value.byteLength;
    if (size > 4096) { await reader.cancel(); return null; }
    chunks.push(value.value);
  }
  const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
}

export async function POST(request: NextRequest) {
  const user = await getAuthenticatedUser();
  if (!user) return reply({ error: 'Authentication required' }, 401);
  const origin = request.headers.get('origin');
  if (!origin || !isAllowedBrowserOrigin(origin, { hostHeader: request.headers.get('host'), forwardedHost: request.headers.get('x-forwarded-host'), forwardedProto: request.headers.get('x-forwarded-proto'), requestOrigin: request.nextUrl.origin })) return reply({ error: 'Invalid request origin' }, 403);
  try {
    const body = await requestJson(request);
    if (!body || Object.keys(body).some(key => !['session_id', 'action', 'service_id', 'confirm_reset'].includes(key)) || typeof body.session_id !== 'string' || typeof body.action !== 'string' || (body.service_id !== undefined && typeof body.service_id !== 'string') || (body.confirm_reset !== undefined && typeof body.confirm_reset !== 'boolean')) return reply({ error: 'Invalid preview control request' }, 400);
    assertIdentifier(body.session_id);
    if (body.service_id) assertIdentifier(body.service_id);
    if (!CONTROL_ACTIONS.includes(body.action as PreviewControlAction)) return reply({ error: 'Unsupported preview control' }, 400);
    const control = await requestPreviewControl(user.id, body.session_id, body.action as PreviewControlAction, body.service_id as string | undefined, body.confirm_reset === true);
    // A request is not an outcome: the runtime must report completion separately.
    return reply({ control }, 202);
  } catch (error) {
    const message = error instanceof Error && error.message === 'Preview data reset requires confirmation' ? error.message : 'Preview control was not requested. Verify the active preview and service selection.';
    return reply({ error: message }, 400);
  }
}
