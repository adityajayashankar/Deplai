import { createHash } from 'node:crypto';
import type { AgentModel } from '../agent-model';
import { runJourney, type JourneyResult } from '../browser/journey';
import { BrowserRuntime, type BrowserSnapshot, type ViewportName } from '../browser/runtime';
import { snapshotFindings } from '../critics/deterministic';
import { runProductCritic, runVisualEvaluation, type EvaluationOutcome, type EvaluatorModel } from '../critics/evaluators';
import { dedupeFindings, makeFinding, type Finding } from '../critics/findings';
import type { V1Preview } from './preview';
import { coreJourneys, type ProductSpec } from './product-spec';
import type { EpochEvaluation } from './self-heal';

export const MAX_EVALUATED_ROUTES = 6;
export const MAX_JOURNEYS = 4;

export type SnapshotRecord = Omit<BrowserSnapshot, 'screenshot'> & { screenshotArtifact: string | null; screenshotBytes: number; screenshotSha256: string };

export type BrowserEvaluation = EpochEvaluation & {
  snapshots: SnapshotRecord[];
  journeys: Array<Omit<JourneyResult, 'screenshot'> & { screenshotArtifact: string | null }>;
  evaluations: EvaluationOutcome[];
  homeRendered: { desktop: boolean; mobile: boolean };
};

export type EvaluateDeps = {
  spec: ProductSpec;
  preview: V1Preview;
  epoch: number;
  journeyModel: AgentModel;
  journeyModelId: string;
  evaluator: EvaluatorModel;
  visualModelId?: string;
  /** Stores screenshot bytes durably; returns the artifact name. */
  storeScreenshot?: (name: string, png: Buffer) => Promise<string | null>;
  signal?: AbortSignal;
  openBrowser?: (origin: string) => Promise<BrowserRuntime>;
};

/** Static, evaluable routes from the spec: home first, dynamic segments skipped. */
export function evaluationRoutes(spec: ProductSpec): string[] {
  const routes = ['/', ...spec.pages.map(page => page.route)].filter(route => !route.includes('['));
  return [...new Set(routes)].slice(0, MAX_EVALUATED_ROUTES);
}

function slug(route: string): string {
  return route === '/' ? 'home' : route.replace(/^\//, '').replace(/[^A-Za-z0-9]+/g, '-').slice(0, 40) || 'page';
}

export async function evaluatePreview(deps: EvaluateDeps): Promise<BrowserEvaluation> {
  const empty = (reason: string): BrowserEvaluation => ({ findings: [], incomplete: reason, evidence: { reason }, snapshots: [], journeys: [], evaluations: [], homeRendered: { desktop: false, mobile: false } });
  if (!deps.preview.origin) return empty('The preview has no origin to evaluate.');
  let runtime: BrowserRuntime;
  try {
    runtime = await (deps.openBrowser ?? BrowserRuntime.open)(deps.preview.origin);
  } catch (error) {
    return empty(`The browser runtime could not start: ${error instanceof Error ? error.message.slice(0, 200) : 'unknown error'}`);
  }
  try {
    const snapshots: BrowserSnapshot[] = [];
    for (const route of evaluationRoutes(deps.spec)) {
      for (const viewport of ['desktop', 'mobile'] as ViewportName[]) {
        if (deps.signal?.aborted) return empty('cancelled');
        snapshots.push(await runtime.snapshot(route, viewport));
      }
    }
    const findings: Finding[] = snapshots.flatMap(snapshotFindings);
    const journeys: JourneyResult[] = [];
    for (const journey of coreJourneys(deps.spec).slice(0, MAX_JOURNEYS)) {
      if (deps.signal?.aborted) return empty('cancelled');
      const run = () => runJourney({ runtime, journey, accounts: deps.preview.accounts, model: deps.journeyModel, modelId: deps.journeyModelId, signal: deps.signal });
      let outcome = { ...await run(), attempts: 1 };
      // Only the agent's own judgement (step limit or a declared fail) is rerun; a failed postcondition is deterministic evidence.
      if (outcome.status === 'failed' && outcome.postconditions.length === 0 && !deps.signal?.aborted) {
        const second = await run();
        outcome = { ...second, attempts: 2, modelCalls: outcome.modelCalls + second.modelCalls, reason: second.status === 'failed' ? `${second.reason ?? 'failed'} (failed on both attempts)` : second.reason };
      }
      journeys.push(outcome);
      if (outcome.status === 'failed') {
        findings.push(makeFinding('journey', {
          severity: 'BLOCKING',
          category: 'broken-workflow',
          page: outcome.finalUrl ? new URL(outcome.finalUrl).pathname : '/',
          viewport: 'desktop',
          evidence: `${outcome.reason ?? 'failed'}. Steps: ${outcome.steps.map(step => `${step.action} ${step.detail}${step.ok ? '' : ' [failed]'}`).slice(-8).join(' > ')}`.slice(0, 1_200),
          description: `Core journey "${outcome.title}" cannot be completed.`,
          suggestedOutcome: journey.outcome,
        }));
      }
    }
    const visualSet = snapshots.filter(item => item.status !== null && item.status < 400).slice(0, 6);
    const evaluations = [
      await runVisualEvaluation({ spec: deps.spec, snapshots: visualSet, model: deps.evaluator, modelId: deps.visualModelId, signal: deps.signal }),
      await runProductCritic({ spec: deps.spec, snapshots, journeys, model: deps.evaluator, signal: deps.signal }),
    ];
    for (const evaluation of evaluations) findings.push(...evaluation.findings);
    const records: SnapshotRecord[] = [];
    for (const snapshot of snapshots) {
      const name = `e${deps.epoch}-${slug(snapshot.route)}-${snapshot.viewport}.png`;
      const stored = deps.storeScreenshot ? await deps.storeScreenshot(name, snapshot.screenshot).catch(() => null) : null;
      const { screenshot, ...rest } = snapshot;
      records.push({ ...rest, screenshotArtifact: stored, screenshotBytes: screenshot.length, screenshotSha256: createHash('sha256').update(screenshot).digest('hex') });
    }
    const journeyRecords: BrowserEvaluation['journeys'] = [];
    for (const journey of journeys) {
      const { screenshot, ...rest } = journey;
      const stored = screenshot && deps.storeScreenshot ? await deps.storeScreenshot(`e${deps.epoch}-journey-${journey.journeyId}.png`, screenshot).catch(() => null) : null;
      journeyRecords.push({ ...rest, screenshotArtifact: stored });
    }
    const home = (viewport: ViewportName) => snapshots.some(item => item.route === '/' && item.viewport === viewport && item.status !== null && item.status < 400 && !item.layout.issues.some(issue => issue.kind === 'empty-page'));
    const blockedJourney = journeys.find(item => item.status === 'blocked');
    const deduped = dedupeFindings(findings);
    return {
      findings: deduped,
      incomplete: blockedJourney ? `Journey ${blockedJourney.journeyId} could not run: ${blockedJourney.reason}` : null,
      evidence: {
        routes: [...new Set(snapshots.map(item => item.route))],
        journeys: journeys.map(item => ({ id: item.journeyId, status: item.status, reason: item.reason, postconditions: item.postconditions })),
        evaluators: evaluations.map(item => ({ evaluator: item.evaluator, model: item.model, status: item.status, reason: item.reason, findings: item.findings.length })),
      },
      snapshots: records,
      journeys: journeyRecords,
      evaluations,
      homeRendered: { desktop: home('desktop'), mobile: home('mobile') },
    };
  } finally {
    await runtime.close();
  }
}
