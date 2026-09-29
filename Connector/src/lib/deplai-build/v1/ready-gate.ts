import type { JourneyResult } from '../browser/journey';
import type { EvaluationOutcome } from '../critics/evaluators';
import type { Finding } from '../critics/findings';
import type { V1Preview } from './preview';

/**
 * Minimal Preview Ready gate for nextjs-v1. Required: a durable revision, a healthy preview
 * built from exactly that revision, both viewports rendering, every core journey passing
 * and no BLOCKING finding. Visual/product evaluator availability, remaining MAJOR/MINOR
 * findings and the legacy axe/security/schemathesis checks are advisory for this stack.
 */

export type GateCheck = { id: string; required: boolean; ok: boolean; detail: string };
export type GateResult = { ready: boolean; checks: GateCheck[]; blocking: string[]; advisories: string[] };

export type GateInput = {
  revisionId: string | null;
  durable: boolean;
  preview: V1Preview | null;
  homeRendered: { desktop: boolean; mobile: boolean };
  coreJourneyIds: string[];
  journeys: Array<Pick<JourneyResult, 'journeyId' | 'status' | 'reason'>>;
  findings: Finding[];
  evaluations: EvaluationOutcome[];
  evaluationIncomplete: string | null;
};

export function evaluateReadyGate(input: GateInput): GateResult {
  const checks: GateCheck[] = [];
  const add = (id: string, required: boolean, ok: boolean, detail: string) => checks.push({ id, required, ok, detail });
  add('durable-revision', true, input.durable && Boolean(input.revisionId), input.revisionId ? `revision ${input.revisionId.slice(0, 12)}` : 'no revision captured');
  add('preview-healthy', true, input.preview?.status === 'healthy', input.preview ? `${input.preview.status}${input.preview.failure ? `: ${input.preview.failure.code}` : ''}` : 'no preview');
  add('preview-revision', true, Boolean(input.preview && input.revisionId && input.preview.revisionId === input.revisionId), input.preview ? `preview built from ${input.preview.revisionId.slice(0, 12)}` : 'no preview');
  add('desktop-render', true, input.homeRendered.desktop, input.homeRendered.desktop ? '1440x900 rendered' : 'home page did not render at 1440x900');
  add('mobile-render', true, input.homeRendered.mobile, input.homeRendered.mobile ? '390x844 rendered' : 'home page did not render at 390x844');
  add('evaluation-complete', true, !input.evaluationIncomplete, input.evaluationIncomplete ?? 'browser evaluation ran');
  for (const id of input.coreJourneyIds) {
    const journey = input.journeys.find(item => item.journeyId === id);
    add(`journey:${id}`, true, journey?.status === 'passed', journey ? `${journey.status}${journey.reason ? `: ${journey.reason}` : ''}` : 'did not run');
  }
  const blocking = input.findings.filter(item => item.severity === 'BLOCKING');
  add('no-blocking-findings', true, blocking.length === 0, blocking.length ? blocking.slice(0, 3).map(item => `${item.page}: ${item.description}`).join(' | ') : 'none');
  const major = input.findings.filter(item => item.severity === 'MAJOR');
  add('major-findings', false, major.length === 0, major.length ? `${major.length} MAJOR finding(s) remain` : 'none');
  for (const evaluation of input.evaluations) add(`${evaluation.evaluator}-evaluator`, false, evaluation.status === 'completed', evaluation.status === 'completed' ? `${evaluation.model}: ${evaluation.findings.length} finding(s)` : `${evaluation.model} ${evaluation.status}: ${evaluation.reason ?? ''}`);
  add('legacy-checks', false, true, 'axe, security baseline and schemathesis are advisory for nextjs-v1 and not run by the Ready gate');
  const failedRequired = checks.filter(item => item.required && !item.ok);
  return {
    ready: failedRequired.length === 0,
    checks,
    blocking: failedRequired.map(item => `${item.id}: ${item.detail}`),
    advisories: checks.filter(item => !item.required && !item.ok).map(item => `${item.id}: ${item.detail}`),
  };
}
