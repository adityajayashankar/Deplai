import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadEnvConfig } from '@next/env';

/**
 * nextjs-v1 benchmark. Runs products from benchmarks/v1-products.json through the real product
 * path (conversation service -> executeBuild -> Pi worker -> preview -> browser -> Ready gate)
 * and writes a record derived only from stored evidence.
 *
 *   npx tsx --conditions=react-server scripts/benchmark-v1.ts [--product shopping | --all] [--modify] [--proofs] [--label text] [--out dir]
 *
 * --modify  also applies the product's change request to the finished build (child revision, new preview).
 * --proofs  after a Ready build: worker containers/volume destroyed, Files and Download served from the
 *           revision, and the preview recreated from the stored revision alone.
 * --collect <conversationId>  rewrite the record for the conversation's latest build from stored evidence; builds nothing.
 *           With --proofs, also runs the proofs against that build whatever its status.
 */

loadEnvConfig(process.cwd(), true);

type Product = { id: string; request: string; modify: string };
type Query = <T>(sql: string, params?: unknown[]) => Promise<T>;

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(`--${name}`);
const option = (name: string) => { const index = args.indexOf(`--${name}`); return index >= 0 ? args[index + 1] : undefined; };

function scrub(text: string): string {
  return text.replace(/postgresql:\/\/\S+/gi, 'postgresql://[redacted]').replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, '[redacted]');
}

async function resolveUserId(query: Query): Promise<string> {
  const rows = await query<Array<{ user_id: string }>>(`SELECT user_id FROM organization_memberships WHERE status = 'ACTIVE' ORDER BY created_at ASC LIMIT 1`);
  if (!rows[0]?.user_id) throw new Error('No active organization membership is available for the benchmark user.');
  return rows[0].user_id;
}

async function usageSince(query: Query, userId: string, since: Date) {
  const rows = await query<Array<{ model_id: string; input_tokens: number; output_tokens: number }>>(
    'SELECT model_id, input_tokens, output_tokens FROM ai_usage WHERE user_id = ? AND created_at >= ? ORDER BY created_at ASC',
    [userId, since],
  );
  return rows.map(row => ({ model: row.model_id, inputTokens: Number(row.input_tokens), outputTokens: Number(row.output_tokens) }));
}

const parse = (value: unknown) => (typeof value === 'string' ? JSON.parse(value) as unknown : value);

async function main() {
  if (!process.env.OPENROUTER_API_KEY?.trim()) {
    console.error('OPENROUTER_API_KEY is not set in the Connector environment, so the benchmark did not run.');
    process.exit(2);
  }
  if (process.env.DEPLAI_BUILD_STACK === 'legacy') {
    console.error('DEPLAI_BUILD_STACK=legacy selects the previous builder; unset it to benchmark nextjs-v1.');
    process.exit(2);
  }
  const catalog = JSON.parse(await readFile(path.resolve(__dirname, '../benchmarks/v1-products.json'), 'utf8')) as { products: Product[] };
  const wanted = flag('all') ? catalog.products : catalog.products.filter(item => item.id === (option('product') ?? 'shopping'));
  if (!wanted.length) throw new Error(`Unknown product. Choose one of: ${catalog.products.map(item => item.id).join(', ')}`);
  const outRoot = path.resolve(option('out') ?? path.join(tmpdir(), 'deplai-v1-benchmark'));
  const label = option('label') ?? 'default';

  const { query } = await import('../src/lib/db');
  const { agentConversations } = await import('../src/lib/deplai-build/agent-conversations');
  const { harnessQuestions } = await import('../src/lib/deplai-build/build-harness');
  const { completeHarness } = await import('../src/lib/deplai-build/build-harness-service');
  const { executeBuild, executeModify } = await import('../src/lib/deplai-build/conversation-build');
  const { acceptInterview } = await import('../src/lib/deplai-build/product-interview');
  const { productionRevisionStore } = await import('../src/lib/deplai-build/revision-store');
  const { readExecutionArchive } = await import('../src/lib/deplai-build/revision-http');
  const { readEvaluations, readTaskTelemetry } = await import('../src/lib/deplai-build/v1/telemetry-store');
  const { v1BenchmarkRecord, v1ReadyGaps } = await import('../src/lib/deplai-build/v1/benchmark');
  const { startV1Preview, stopV1PreviewsForExecution } = await import('../src/lib/deplai-build/v1/preview');
  const { dockerText, nodeModulesVolume } = await import('../src/lib/deplai-build/worker/coding-worker');

  const userId = await resolveUserId(query);
  const service = agentConversations();
  const store = productionRevisionStore();

  const collect = async (productId: string, prompt: string, conversationId: string, since: Date, wallMs: number, dir: string) => {
    const workspace = await service.workspace(userId, conversationId);
    const execution = [...workspace.executions].sort((a, b) => a.createdAt.localeCompare(b.createdAt)).at(-1) ?? null;
    if (!execution) throw new Error(`${productId}: no execution was recorded.`);
    const telemetry = await readTaskTelemetry(execution.id);
    const evaluations = await readEvaluations(execution.id);
    const gateRaw = await store.readArtifact(userId, execution.id, 'ready-gate.json');
    const gate = gateRaw ? (JSON.parse(gateRaw) as { gate: Parameters<typeof v1BenchmarkRecord>[0]['gate'] }).gate : null;
    const chain = await store.chain(execution.id);
    const record = v1BenchmarkRecord({
      productId,
      prompt,
      conversationId,
      executionId: execution.id,
      executionStatus: execution.status,
      startedAt: execution.createdAt,
      readyAt: execution.status === 'ready' ? execution.updatedAt : null,
      durationMs: wallMs,
      tasks: telemetry.map(row => {
        const data = parse(row.telemetry_json) as { usage?: never; repairRounds?: number; checks?: Array<{ id: string; ok: boolean }>; tools?: never };
        return { taskId: row.task_id, attempt: row.attempt, bundleId: row.bundle_id, model: row.model, outcome: row.outcome, durationMs: Number(row.duration_ms), usage: data.usage ?? null, repairRounds: data.repairRounds ?? 0, checks: data.checks ?? [], tools: data.tools ?? null };
      }),
      gate,
      evaluations: evaluations.map(row => ({ epoch: row.epoch, evaluator: row.evaluator, status: row.status, findings: (parse(row.findings_json) as Array<{ severity?: unknown }>) ?? [], evidence: parse(row.evidence_json) })),
      revisions: chain.map(item => ({ kind: item.kind, taskId: item.taskId, revisionId: item.revisionId })),
      usage: await usageSince(query, userId, since),
    });
    await mkdir(dir, { recursive: true });
    for (const artifact of await store.artifacts(execution.id)) {
      if (!artifact.name.endsWith('.png.b64')) continue;
      const data = await store.readArtifact(userId, execution.id, artifact.name);
      if (data) await writeFile(path.join(dir, artifact.name.replace(/\.b64$/, '')), Buffer.from(data, 'base64'));
    }
    const gaps = v1ReadyGaps(record);
    await writeFile(path.join(dir, 'benchmark-record.json'), `${JSON.stringify({ label, record, readyGaps: gaps, gate }, null, 2)}\n`, 'utf8');
    console.log(JSON.stringify({ event: 'benchmark.record', product: productId, executionId: execution.id, status: execution.status, previewReady: record.previewReady, readyGaps: gaps, dir }));
    return { execution, record, gaps };
  };

  const proofs = async (conversationId: string, executionId: string) => {
    const result: Record<string, unknown> = {};
    const containers = (await dockerText(['ps', '-aq', '--filter', 'label=deplai.coding-worker=true', '--filter', `label=deplai.execution=${executionId}`])).text.trim();
    const volume = await dockerText(['volume', 'inspect', nodeModulesVolume(executionId)]);
    result.workerDestroyed = containers === '' && !volume.ok;
    const view = await service.executionRevision(userId, conversationId, executionId);
    const head = view.selected?.revisionId ?? null;
    const page = head ? await service.executionFile(userId, conversationId, executionId, head, 'app/page.tsx') : null;
    result.filesFromRevision = { head, files: view.files.length, homePageBytes: page?.size ?? 0 };
    const archive = await readExecutionArchive(service, userId, conversationId, executionId, null);
    result.download = 'zip' in archive ? { filename: archive.filename, bytes: archive.zip.length } : { error: archive.body.error };
    await stopV1PreviewsForExecution(executionId);
    const chain = await store.chain(executionId);
    const tip = chain.at(-1);
    if (tip) {
      const source = await mkdtemp(path.join(tmpdir(), 'deplai-bench-recreate-'));
      try {
        await store.materialize(userId, tip.projectId, tip.revisionId, source);
        const preview = await startV1Preview({ userId, executionId, conversationId, revisionId: tip.revisionId, source });
        const health = preview.origin ? await fetch(`${preview.origin}/api/health`).then(response => response.json()).catch(() => null) : null;
        result.previewRecreated = { status: preview.status, revisionId: preview.revisionId === tip.revisionId, health };
      } finally {
        await stopV1PreviewsForExecution(executionId);
        await rm(source, { recursive: true, force: true });
      }
    }
    return result;
  };

  const recollect = option('collect');
  if (recollect) {
    const product = wanted[0];
    const workspace = await service.workspace(userId, recollect);
    const executions = [...workspace.executions].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    const first = executions[0];
    if (!first) throw new Error('That conversation has no execution.');
    const record = await collect(product.id, product.request, recollect, new Date(Date.parse(first.createdAt) - 5_000), Date.parse(first.updatedAt) - Date.parse(first.createdAt), path.join(outRoot, product.id, recollect));
    const proven = flag('proofs') ? await proofs(recollect, record.execution.id) : undefined;
    console.log(JSON.stringify({ event: 'benchmark.recollected', executionId: record.execution.id, status: record.execution.status, readyGaps: record.gaps, proofs: proven }));
    process.exit(0);
  }

  const summary: unknown[] = [];
  for (const product of wanted) {
    const since = new Date(Date.now() - 5_000);
    const started = Date.now();
    const conversation = await service.create(userId);
    const dir = path.join(outRoot, product.id, conversation.id);
    console.log(JSON.stringify({ event: 'benchmark.start', product: product.id, conversationId: conversation.id, label }));
    await service.beginRequest(userId, conversation.id, product.request);
    const draft = await harnessQuestions(product.request, call => completeHarness(userId, call));
    const interview = acceptInterview(userId, product.request, JSON.stringify(draft));
    await service.saveClarification(userId, conversation.id, interview, product.request);
    const answers = interview.questions.map(question => ({ questionId: question.id, choice: question.recommendationId }));
    const built = await executeBuild(userId, conversation.id, interview.id, answers);
    const first = await collect(product.id, product.request, conversation.id, since, Date.now() - started, dir);
    const entry: Record<string, unknown> = { product: product.id, httpStatus: built.status, error: 'error' in built.body ? built.body.error : null, record: first.record, readyGaps: first.gaps };
    if (flag('proofs') && first.execution.status === 'ready') entry.proofs = await proofs(conversation.id, first.execution.id);
    if (flag('modify') && first.execution.status === 'ready') {
      const modifySince = new Date(Date.now() - 5_000);
      const modifyStarted = Date.now();
      const modified = await executeModify(userId, conversation.id, first.execution.id, product.modify);
      const second = await collect(`${product.id}:modify`, product.modify, conversation.id, modifySince, Date.now() - modifyStarted, path.join(dir, 'modify'));
      const lineage = await store.lineage(second.execution.id);
      entry.modify = {
        httpStatus: modified.status,
        error: 'error' in modified.body ? modified.body.error : null,
        record: second.record,
        readyGaps: second.gaps,
        lineage,
        childRevision: lineage.parentExecutionId === first.execution.id && second.record.headRevisionId !== first.record.headRevisionId,
        newPreview: Boolean(second.execution.previewUrl && second.execution.previewUrl !== first.execution.previewUrl),
      };
    }
    summary.push(entry);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'summary.json'), `${JSON.stringify(entry, null, 2)}\n`, 'utf8');
  }
  await mkdir(outRoot, { recursive: true });
  await writeFile(path.join(outRoot, `summary-${label}-${Date.now()}.json`), `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
  console.log(JSON.stringify({ event: 'benchmark.done', out: outRoot }));
  process.exit(0);
}

main().catch(error => {
  console.error(scrub(error instanceof Error ? error.stack ?? error.message : 'Benchmark failed.'));
  process.exit(1);
});
