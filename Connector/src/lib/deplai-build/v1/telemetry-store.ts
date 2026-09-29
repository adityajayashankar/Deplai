import { query } from '@/lib/db';
import type { V1EvaluationRecord, V1TaskRecord } from './pipeline';

/**
 * Durable V1 telemetry. Task rows hold prompt/skill/context hashes and outcomes, never
 * prompt text. Evaluation rows hold findings and bounded evidence; screenshots live in
 * execution artifacts and are referenced by name.
 */

const stamp = () => new Date().toISOString().slice(0, 23).replace('T', ' ');

export function taskTelemetryRecorder(executionId: string) {
  const attempts = new Map<string, number>();
  return async (record: V1TaskRecord) => {
    const attempt = (attempts.get(record.taskId) ?? 0) + 1;
    attempts.set(record.taskId, attempt);
    const telemetry = {
      bundle: record.bundle,
      skills: record.skills,
      contextSections: record.contextSections,
      limits: record.limits,
      usage: record.usage,
      checks: record.checks,
      repairRounds: record.repairRounds,
      changedPaths: record.changedPaths.slice(0, 200),
      revisionId: record.revisionId,
      code: record.code,
      tools: record.tools,
      crash: record.crash ? { code: record.crash.code, exitCode: record.crash.exitCode } : null,
    };
    await query(
      `INSERT INTO agent_task_telemetry (execution_id, task_id, attempt, bundle_id, model, telemetry_json, outcome, duration_ms, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE telemetry_json = VALUES(telemetry_json), outcome = VALUES(outcome), duration_ms = VALUES(duration_ms)`,
      [executionId, record.taskId, attempt, record.bundle.bundleId, record.bundle.model, JSON.stringify(telemetry), record.status === 'completed' ? 'completed' : record.code.slice(0, 32), Math.min(record.durationMs, 4_294_967_295), stamp()],
    );
  };
}

export function evaluationRecorder(executionId: string) {
  return async ({ epoch, revisionId, evaluation }: V1EvaluationRecord) => {
    const rows: Array<{ evaluator: string; model: string | null; status: string; findings: unknown; evidence: unknown }> = [
      {
        evaluator: 'browser',
        model: null,
        status: evaluation.incomplete ? 'incomplete' : 'completed',
        findings: evaluation.findings.filter(item => item.source === 'runtime' || item.source === 'layout'),
        evidence: {
          homeRendered: evaluation.homeRendered,
          snapshots: evaluation.snapshots.map(item => ({ route: item.route, viewport: item.viewport, status: item.status, finalUrl: item.finalUrl, title: item.title.slice(0, 120), overflowPx: item.layout.horizontalOverflowPx, issues: item.layout.issues.length, pageErrors: item.pageErrors.slice(0, 3), screenshot: item.screenshotArtifact })),
          incomplete: evaluation.incomplete,
        },
      },
      {
        evaluator: 'journey',
        model: null,
        status: 'completed',
        findings: evaluation.findings.filter(item => item.source === 'journey'),
        evidence: { journeys: evaluation.journeys.map(item => ({ id: item.journeyId, status: item.status, reason: item.reason, claim: item.claim, postconditions: item.postconditions, steps: item.steps.slice(-20), modelCalls: item.modelCalls, attempts: item.attempts ?? 1, screenshot: item.screenshotArtifact })) },
      },
      ...evaluation.evaluations.map(item => ({
        evaluator: item.evaluator,
        model: item.model,
        status: item.status,
        findings: item.findings,
        evidence: { reason: item.reason, rejected: item.rejected, usage: item.usage, durationMs: item.durationMs },
      })),
    ];
    for (const row of rows) {
      await query(
        `INSERT INTO agent_browser_evaluations (execution_id, epoch, revision_id, evaluator, model, status, findings_json, evidence_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE revision_id = VALUES(revision_id), model = VALUES(model), status = VALUES(status), findings_json = VALUES(findings_json), evidence_json = VALUES(evidence_json), created_at = VALUES(created_at)`,
        [executionId, epoch, revisionId, row.evaluator, row.model, row.status, JSON.stringify(row.findings), JSON.stringify(row.evidence), stamp()],
      );
    }
  };
}

export async function readTaskTelemetry(executionId: string) {
  return query<Array<{ task_id: string; attempt: number; bundle_id: string; model: string; telemetry_json: unknown; outcome: string; duration_ms: number; created_at: Date }>>(
    'SELECT task_id, attempt, bundle_id, model, telemetry_json, outcome, duration_ms, created_at FROM agent_task_telemetry WHERE execution_id = ? ORDER BY created_at, task_id, attempt',
    [executionId],
  );
}

export async function readEvaluations(executionId: string) {
  return query<Array<{ epoch: number; revision_id: string; evaluator: string; model: string | null; status: string; findings_json: unknown; evidence_json: unknown; created_at: Date }>>(
    'SELECT epoch, revision_id, evaluator, model, status, findings_json, evidence_json, created_at FROM agent_browser_evaluations WHERE execution_id = ? ORDER BY epoch, evaluator',
    [executionId],
  );
}
