import { actionable, makeFinding, type Finding } from '../critics/findings';
import type { V1Preview } from './preview';

/**
 * Bounded self-healing: boot the preview from the head revision, observe it, and repair only
 * BLOCKING/MAJOR findings. Stops when the preview is clean, when the epoch budget is spent,
 * when a repair changes nothing, or when the failure is infrastructure rather than code.
 */

export const MAX_HEAL_EPOCHS = 3;

export type EpochEvaluation = {
  findings: Finding[];
  /** Evaluation could not run (e.g. browser unavailable); never treated as clean. */
  incomplete: string | null;
  evidence: Record<string, unknown>;
};

export type RepairOutcome = { changed: boolean; revisionId: string; code: string; summary: string };

export type HealEpoch = {
  epoch: number;
  revisionId: string;
  previewId: string | null;
  previewStatus: V1Preview['status'];
  previewFailure: V1Preview['failure'];
  findings: Finding[];
  actionable: number;
  incomplete: string | null;
  repair: RepairOutcome | null;
  durationMs: number;
};

export type HealStop = 'clean' | 'budget' | 'no-change' | 'infrastructure' | 'repair-failed' | 'cancelled';

export type HealResult = {
  stop: HealStop;
  epochs: HealEpoch[];
  preview: V1Preview | null;
  findings: Finding[];
  evaluation: EpochEvaluation | null;
  revisionId: string;
};

export type HealDeps = {
  boot: (revisionId: string, epoch: number) => Promise<V1Preview>;
  evaluate: (preview: V1Preview, epoch: number) => Promise<EpochEvaluation>;
  repair: (epoch: number, findings: Finding[], preview: V1Preview) => Promise<RepairOutcome>;
  release: (preview: V1Preview) => Promise<void>;
  onEpoch?: (epoch: HealEpoch) => void | Promise<void>;
  signal?: AbortSignal;
  maxEpochs?: number;
};

/** A generated-code preview failure becomes one BLOCKING runtime finding with the frozen log tail. */
export function previewFailureFinding(preview: V1Preview): Finding | null {
  const failure = preview.failure;
  if (!failure || !failure.generatedCode) return null;
  return makeFinding('runtime', {
    severity: 'BLOCKING',
    category: failure.phase === 'build' || failure.phase === 'typecheck' ? 'build-failure' : failure.phase === 'db-init' || failure.phase === 'seed' ? 'database-failure' : 'runtime-failure',
    page: '/',
    viewport: 'both',
    evidence: `${failure.code} during ${failure.phase}:\n${failure.logTail.slice(-1_100)}`,
    description: failure.message,
    suggestedOutcome: 'The preview builds, starts, seeds and passes /api/health.',
  });
}

export async function runSelfHealingLoop(initialRevisionId: string, deps: HealDeps): Promise<HealResult> {
  const maxEpochs = Math.min(Math.max(1, deps.maxEpochs ?? MAX_HEAL_EPOCHS), MAX_HEAL_EPOCHS);
  const epochs: HealEpoch[] = [];
  let revisionId = initialRevisionId;
  let preview: V1Preview | null = null;
  let evaluation: EpochEvaluation | null = null;
  for (let epoch = 0; ; epoch += 1) {
    const started = Date.now();
    if (deps.signal?.aborted) return { stop: 'cancelled', epochs, preview, findings: evaluation?.findings ?? [], evaluation, revisionId };
    preview = await deps.boot(revisionId, epoch);
    let findings: Finding[] = [];
    let incomplete: string | null = null;
    evaluation = null;
    if (preview.status === 'healthy') {
      evaluation = await deps.evaluate(preview, epoch);
      findings = evaluation.findings;
      incomplete = evaluation.incomplete;
    } else {
      const finding = previewFailureFinding(preview);
      if (finding) findings = [finding];
    }
    const work = actionable(findings);
    const record: HealEpoch = {
      epoch, revisionId, previewId: preview.previewId, previewStatus: preview.status, previewFailure: preview.failure,
      findings, actionable: work.length, incomplete, repair: null, durationMs: Date.now() - started,
    };
    const finish = async (stop: HealStop): Promise<HealResult> => {
      record.durationMs = Date.now() - started;
      epochs.push(record);
      await deps.onEpoch?.(record);
      return { stop, epochs, preview, findings, evaluation, revisionId };
    };
    if (deps.signal?.aborted) return finish('cancelled');
    if (preview.status !== 'healthy' && !preview.failure?.generatedCode) return finish('infrastructure');
    if (!work.length && preview.status === 'healthy') return finish('clean');
    if (epoch + 1 >= maxEpochs) return finish('budget');
    const repair = await deps.repair(epoch + 1, work, preview);
    record.repair = repair;
    if (repair.code !== 'TASK_COMPLETED' && !repair.changed) return finish('repair-failed');
    if (!repair.changed || repair.revisionId === revisionId) return finish('no-change');
    record.durationMs = Date.now() - started;
    epochs.push(record);
    await deps.onEpoch?.(record);
    await deps.release(preview);
    preview = null;
    revisionId = repair.revisionId;
  }
}
