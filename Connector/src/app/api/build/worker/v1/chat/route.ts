import type { NextRequest } from 'next/server';
import { query, withNamedLock } from '@/lib/db';
import { executeChat } from '@/lib/ai-platform/gateway';
import { createGatewayAgentModel } from '@/lib/deplai-build/agent-model';
import { verifyWorkerCapability, WorkerCapabilityError } from '@/lib/deplai-build/worker/capability';
import type { ModelRequest } from '@/lib/deplai-build/worker/protocol';

export const dynamic = 'force-dynamic';

/**
 * Model gateway for coding workers running in http transport mode. The bearer token is an
 * execution-scoped capability signed by Deplai; it allows one GLM model, one task and a
 * bounded number of calls. No provider key ever leaves the control plane.
 */
export async function POST(request: NextRequest) {
  let scope;
  try {
    scope = verifyWorkerCapability((request.headers.get('authorization') || '').replace(/^Bearer\s+/i, ''), process.env.DEPLAI_SERVICE_KEY);
  } catch (error) {
    const code = error instanceof WorkerCapabilityError ? error.code : 'CAPABILITY_INVALID';
    return Response.json({ error: 'Unauthorized worker capability', code }, { status: 401 });
  }
  const body = await request.json().catch(() => null) as Partial<ModelRequest> | null;
  if (!body || !Array.isArray(body.messages) || body.messages.length > 400) return Response.json({ error: 'Invalid model request', code: 'INVALID_REQUEST' }, { status: 400 });
  if (body.model !== scope.model) return Response.json({ error: 'This capability does not allow that model', code: 'CAPABILITY_SCOPE' }, { status: 403 });
  const key = `${scope.execution}:${scope.task}`;
  const allowed = await withNamedLock(`build-worker-capability:${key}`, 5, async () => {
    const rows = await query<Array<{ calls: number }>>('SELECT calls FROM build_worker_capability_calls WHERE capability_key = ?', [key]);
    if ((rows[0]?.calls ?? 0) >= scope.maxCalls) return false;
    await query('INSERT INTO build_worker_capability_calls (capability_key, execution_id, calls) VALUES (?, ?, 1) ON DUPLICATE KEY UPDATE calls = calls + 1', [key, scope.execution]);
    return true;
  });
  if (!allowed) return Response.json({ error: 'Model call budget for this task is exhausted', code: 'CAPABILITY_SCOPE' }, { status: 429 });
  const model = createGatewayAgentModel(executeChat, { userId: scope.user, organizationId: scope.org, ...(scope.project ? { projectId: scope.project } : {}), source: 'internal' });
  try {
    const turn = await model.complete({
      model: scope.model,
      messages: body.messages,
      tools: Array.isArray(body.tools) ? body.tools : [],
      maxTokens: Math.min(Math.max(256, Number(body.maxTokens) || scope.maxOutputTokens), scope.maxOutputTokens),
      timeoutMs: Math.min(Math.max(5_000, Number(body.timeoutMs) || 120_000), 600_000),
      signal: request.signal,
      maxAttempts: 1,
    });
    return Response.json({ turn });
  } catch (error) {
    const code = (error as { code?: string }).code || 'MODEL_ERROR';
    return Response.json({ error: error instanceof Error ? error.message.slice(0, 500) : 'Model call failed', code }, { status: code === 'RATE_LIMIT' ? 429 : 502 });
  }
}
