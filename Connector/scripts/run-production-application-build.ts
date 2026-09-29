import { mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadEnvConfig } from '@next/env';
import type { AppSpec } from '../src/lib/deplai-build/app-spec';

loadEnvConfig(process.cwd(), true);

const REQUEST = 'Build a project management application for small software teams. Use Next.js for the frontend, FastAPI for the backend, PostgreSQL for persistence, and authentication with admin and member roles. Users should be able to create projects, create and assign tasks, change task status, filter tasks, and view a simple project dashboard. Make the UI responsive and production-quality.';

function scrub(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(scrub);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (/password|secret|token|api[_-]?key|authorization|database_url|connection_string/i.test(key)) continue;
      out[key] = scrub(item);
    }
    return out;
  }
  if (typeof value === 'string') {
    return value
      .replace(/postgresql:\/\/\S+/gi, 'postgresql://[redacted]')
      .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, '[redacted]');
  }
  return value;
}

function fileMap(files: Array<{ path: string; contents: string }>): Record<string, string> {
  return Object.fromEntries(files.map(file => [file.path, file.contents]));
}

function readJson(files: Record<string, string>, relative: string): unknown {
  const raw = files[relative];
  if (!raw) return null;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

async function resolveUserId(query: <T>(sql: string, params?: unknown[]) => Promise<T>): Promise<string> {
  const preferred = 'ae85e45b-e371-487c-afb8-e3c1b8cd1289';
  const preferredRows = await query<Array<{ user_id: string }>>(
    `SELECT user_id FROM organization_memberships WHERE user_id = ? AND status = 'ACTIVE' LIMIT 1`,
    [preferred],
  );
  if (preferredRows[0]?.user_id) return preferredRows[0].user_id;
  const rows = await query<Array<{ user_id: string }>>(
    `SELECT user_id FROM organization_memberships WHERE status = 'ACTIVE' ORDER BY created_at ASC LIMIT 1`,
  );
  const userId = rows[0]?.user_id;
  if (!userId) throw new Error('No active organization membership is available for the live model build.');
  return userId;
}

async function usageSince(query: <T>(sql: string, params?: unknown[]) => Promise<T>, userId: string, startedAt: Date) {
  const rows = await query<Array<{
    model_id: string;
    input_tokens: number;
    output_tokens: number;
    cached_tokens: number;
    reasoning_tokens: number;
    tool_calls: number;
    provider_cost_usd: string | number | null;
    created_at: string | Date;
  }>>(
    `SELECT u.model_id, u.input_tokens, u.output_tokens, u.cached_tokens, u.reasoning_tokens, u.tool_calls,
            c.provider_cost_usd, u.created_at
     FROM ai_usage u
     LEFT JOIN ai_costs c ON c.request_id = u.request_id AND c.user_id = u.user_id
     WHERE u.user_id = ? AND u.created_at >= ?
     ORDER BY u.created_at ASC`,
    [userId, startedAt],
  );
  return rows.map(row => ({
    model: row.model_id,
    inputTokens: Number(row.input_tokens),
    outputTokens: Number(row.output_tokens),
    cachedTokens: Number(row.cached_tokens),
    reasoningTokens: Number(row.reasoning_tokens),
    toolCalls: Number(row.tool_calls),
    providerCostUsd: row.provider_cost_usd == null ? null : Number(row.provider_cost_usd),
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
  }));
}

async function main() {
  if (!process.env.OPENROUTER_API_KEY?.trim()) {
    console.error('OPENROUTER_API_KEY is not set in the Connector environment, so the live model build did not run.');
    process.exit(2);
  }
  const started = Date.now();
  const startedAt = new Date(started - 5_000);
  const { query } = await import('../src/lib/db');
  const { agentConversations } = await import('../src/lib/deplai-build/agent-conversations');
  const { harnessQuestions } = await import('../src/lib/deplai-build/build-harness');
  const { completeHarness } = await import('../src/lib/deplai-build/build-harness-service');
  const { executeBuild } = await import('../src/lib/deplai-build/conversation-build');
  const { executionShots } = await import('../src/lib/deplai-build/preview-browser');
  const { acceptInterview } = await import('../src/lib/deplai-build/product-interview');
  const { compileImplementationPlan } = await import('../src/lib/deplai-build/task-compiler');
  const userId = await resolveUserId(query);
  const service = agentConversations();
  const conversation = await service.create(userId);
  console.log(JSON.stringify({ event: 'live-build.conversation', conversationId: conversation.id }));
  await service.beginRequest(userId, conversation.id, REQUEST);
  const draft = await harnessQuestions(REQUEST, call => completeHarness(userId, call));
  const interview = acceptInterview(userId, REQUEST, JSON.stringify(draft));
  await service.saveClarification(userId, conversation.id, interview, REQUEST);
  const answers = interview.questions.map(question => ({ questionId: question.id, choice: question.recommendationId }));
  console.log(JSON.stringify({
    event: 'live-build.interview',
    interviewId: interview.id,
    understanding: interview.understanding,
    questions: interview.questions.map(question => ({ id: question.id, field: question.field, prompt: question.prompt, choice: question.recommendationId })),
  }));
  const result = await executeBuild(userId, conversation.id, interview.id, answers);
  const evidenceDir = path.join(tmpdir(), 'deplai-live-build', conversation.id);
  await mkdir(evidenceDir, { recursive: true });
  const body = result.body as {
    error?: string;
    status?: string;
    codebase?: {
      status: string;
      note: string;
      quality: Record<string, boolean>;
      preview: { url: string; id: string; executionId: string; buildSpecId: string; buildSpecVersion: number };
      files: Array<{ path: string; contents: string }>;
      diagnostics: {
        executionId: string;
        buildSpecId: string;
        version: number;
        repairCount: number;
        visualEvidence: string;
        plannerSummary: string;
        events: string[];
        agentTraces: Array<Record<string, unknown>>;
        dimensions?: Record<string, boolean>;
        screenshots: Array<Record<string, unknown>>;
      };
    };
    workspace?: {
      conversation: { id: string; status: string };
      executions: Array<{ id: string; specId: string; specVersion: number; status: string; progress: unknown; diagnostics: unknown; previewUrl: string | null }>;
      specs: Array<{ specId: string; version: number; spec: Record<string, unknown> }>;
    };
  };
  const codebase = body.codebase;
  const files = codebase ? fileMap(codebase.files) : {};
  const product = readJson(files, '.deplai/contracts/product.json') as AppSpec | null;
  const architecture = readJson(files, '.deplai/contracts/architecture.json');
  const design = readJson(files, '.deplai/contracts/design.json');
  const health = readJson(files, '.deplai/runtime-health.json');
  const acceptance = readJson(files, '.deplai/acceptance-report.json');
  const plan = product ? compileImplementationPlan(product) : null;
  const shots = codebase ? executionShots(codebase.diagnostics.executionId) : [];
  const shotFiles: string[] = [];
  for (const shot of shots) {
    const name = `${shot.viewport}.png`;
    await writeFile(path.join(evidenceDir, name), shot.png);
    shotFiles.push(name);
  }
  const usage = await usageSince(query, userId, startedAt).catch(error => ({ error: error instanceof Error ? error.message : 'usage query failed' }));
  const { productionRevisionStore } = await import('../src/lib/deplai-build/revision-store');
  const { RUNTIME_GATE_ARTIFACT, parseGateEvidence } = await import('../src/lib/deplai-build/runtime-gate-evidence');
  const executionId = codebase?.diagnostics.executionId ?? body.workspace?.executions.at(-1)?.id ?? null;
  const store = productionRevisionStore();
  const revisions = executionId ? await store.chain(executionId).catch(() => []) : [];
  const gateRaw = executionId ? await store.readArtifact(userId, executionId, RUNTIME_GATE_ARTIFACT).catch(() => null) : null;
  const runtimeGate = gateRaw ? parseGateEvidence(gateRaw) : null;
  const evidence = scrub({
    status: result.status,
    error: body.error ?? null,
    conversationStatus: body.workspace?.conversation.status ?? null,
    conversationId: conversation.id,
    projectId: null,
    runtimeProjectId: conversation.id,
    interview: {
      id: interview.id,
      understanding: interview.understanding,
      questions: interview.questions.map(question => ({ field: question.field, prompt: question.prompt, choice: question.recommendationId })),
    },
    executionId: codebase?.diagnostics.executionId ?? body.workspace?.executions.at(-1)?.id ?? null,
    specId: codebase?.diagnostics.buildSpecId ?? body.workspace?.specs.at(-1)?.specId ?? null,
    specVersion: codebase?.diagnostics.version ?? body.workspace?.specs.at(-1)?.version ?? null,
    revisionId: typeof health === 'object' && health && 'revisionId' in health ? (health as { revisionId?: string }).revisionId ?? null : null,
    previewUrl: codebase?.preview.url ?? body.workspace?.executions.at(-1)?.previewUrl ?? null,
    note: codebase?.note ?? null,
    quality: codebase?.quality ?? null,
    dimensions: codebase?.diagnostics.dimensions ?? null,
    repairCount: codebase?.diagnostics.repairCount ?? null,
    visualEvidence: codebase?.diagnostics.visualEvidence ?? null,
    events: codebase?.diagnostics.events ?? null,
    appSpec: product,
    architecture,
    design,
    taskDag: plan ? plan.tasks.map(task => ({
      id: task.id,
      title: task.title,
      specialist: task.specialist,
      dependencies: task.dependencies,
      skills: task.required_skills,
      verification: task.verification_commands,
    })) : null,
    blockedPlan: plan?.blocked ?? null,
    traces: codebase?.diagnostics.agentTraces ?? body.workspace?.executions.at(-1)?.diagnostics ?? null,
    progress: body.workspace?.executions.at(-1)?.progress ?? null,
    executionStatus: body.workspace?.executions.at(-1)?.status ?? null,
    health,
    acceptance,
    screenshots: shotFiles,
    fileTree: Object.keys(files).sort(),
    openRouter: usage,
    durationMs: Date.now() - started,
    revisions,
    headRevisionId: revisions.at(-1)?.revisionId ?? null,
    runtimeGate: runtimeGate ? { ...runtimeGate, logs: undefined } : null,
  });
  await writeFile(path.join(evidenceDir, 'evidence.json'), `${JSON.stringify(evidence, null, 2)}\n`, 'utf8');
  const { benchmarkRecord, readyGaps } = await import('../src/lib/deplai-build/benchmark-record');
  const record = benchmarkRecord(evidence as Parameters<typeof benchmarkRecord>[0], REQUEST);
  await writeFile(path.join(evidenceDir, 'benchmark-record.json'), `${JSON.stringify(record, null, 2)}\n`, 'utf8');
  console.log(JSON.stringify({ event: 'live-build.record', readyGaps: readyGaps(record) }));
  console.log(JSON.stringify({ event: 'live-build.evidence', path: evidenceDir, httpStatus: result.status, buildStatus: codebase?.status ?? body.status ?? 'unknown', durationMs: Date.now() - started }));
  process.exit(result.status === 200 && codebase?.status === 'ready' ? 0 : 1);
}

main().catch(error => {
  const message = error instanceof Error ? error.message : 'Live build failed.';
  console.error(message.replace(/postgresql:\/\/\S+/gi, 'postgresql://[redacted]').replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, '[redacted]'));
  process.exit(1);
});
