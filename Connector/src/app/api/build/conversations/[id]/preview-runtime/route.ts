import { NextRequest, NextResponse } from 'next/server';
import { getAuthenticatedUser } from '@/lib/auth';
import { isConversationId } from '@/lib/deplai-build/conversation-http';
import { PreviewRuntimeManager } from '@/lib/deplai-build/preview-runtime';
import { toRuntimeView } from '@/lib/deplai-build/runtime-view';
import { productionRevisionStore } from '@/lib/deplai-build/revision-store';
import { getV1PreviewByExecution } from '@/lib/deplai-build/v1/preview';
import type { GateResult } from '@/lib/deplai-build/v1/ready-gate';
import { v1RuntimeStatus } from '@/lib/deplai-build/v1/runtime-status';

export const runtime = 'nodejs';

const reply = (body: unknown, status = 200) => NextResponse.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

/** Read-only view of the preview runtime this Connector process holds for one execution. */
export async function GET(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  const user = await getAuthenticatedUser();
  if (!user) return reply({ error: 'Authentication required' }, 401);
  const { id } = await context.params;
  const executionId = request.nextUrl.searchParams.get('execution') ?? '';
  if (!isConversationId(id) || !isConversationId(executionId)) return reply({ error: 'Runtime not found' }, 404);
  const conversationId = id.toLowerCase();
  const v1 = getV1PreviewByExecution(executionId.toLowerCase());
  if (v1) {
    if (v1.userId !== user.id || v1.conversationId.toLowerCase() !== conversationId) return reply({ runtime: null });
    const gate = parseGate(await productionRevisionStore().readArtifact(user.id, v1.executionId, 'ready-gate.json').catch(() => null));
    const mapped = v1RuntimeStatus(v1, gate);
    return reply({ runtime: toRuntimeView(mapped.status, mapped.logs) });
  }
  const manager = new PreviewRuntimeManager();
  const status = manager.status(executionId.toLowerCase(), { userId: user.id });
  if (!status || status.conversationId !== conversationId) return reply({ runtime: null });
  return reply({ runtime: toRuntimeView(status, manager.logs(status.executionId, { userId: user.id })) });
}

function parseGate(raw: string | null): GateResult | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as { gate?: GateResult };
    return value.gate && Array.isArray(value.gate.checks) ? value.gate : null;
  } catch {
    return null;
  }
}
