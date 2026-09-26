import { randomUUID } from 'node:crypto';
import type { ProductArtifact } from './product-analyst';

export const BROWSER_TOOLS = ['navigate', 'click', 'type', 'select', 'upload', 'scroll', 'viewport', 'accessibility', 'screenshot', 'console', 'network', 'trace', 'cookie'] as const;
export type BrowserTool = typeof BROWSER_TOOLS[number];
export type BrowserStep = { id: string; tool: BrowserTool; target: string; expected: string };
export type BrowserEvidence = { console: string[]; network: Array<{ url: string; status: number; body: string }>; snapshot: string; screenshot: string };
export type BrowserDriver = { open(input: { origin: string; revision: string; contextId: string }): void; perform(step: BrowserStep): { actual: string; evidence: BrowserEvidence } };

const inviteFlow: BrowserStep[] = [
  { id: '1', tool: 'navigate', target: '/login', expected: 'log in as org admin' },
  { id: '2', tool: 'navigate', target: '/team', expected: 'open team page' },
  { id: '3', tool: 'type', target: 'email', expected: 'invite email' },
  { id: '4', tool: 'click', target: 'invite', expected: 'assert pending invite' },
  { id: '5', tool: 'navigate', target: '/invite/accept', expected: 'accept invite as invitee' },
  { id: '6', tool: 'click', target: 'membership', expected: 'assert membership and default role' },
];

export function flowsFromAcceptance(product: ProductArtifact) {
  return product.acceptance_criteria.map(criterion => ({
    acceptanceId: criterion.id,
    steps: criterion.id === 'AC-ORG-INVITE-001' ? inviteFlow.map(step => ({ ...step })) : [
      { id: '1', tool: 'navigate' as const, target: `/${criterion.id.toLowerCase()}`, expected: criterion.description },
      { id: '2', tool: 'click' as const, target: 'primary-action', expected: criterion.description },
    ],
  }));
}

export function inspectCookie(value: string) {
  return value.replace(/=.*/u, '=[redacted]');
}

export function runBrowserQa(input: { product: ProductArtifact; origin: string; revision: string; observedRevision?: string; driver: BrowserDriver }) {
  const origin = new URL(input.origin);
  if (origin.protocol !== 'https:' || origin.username || origin.password || origin.pathname !== '/' || !/^[a-f0-9]{40}$/.test(input.revision)) throw new Error('Browser QA requires the frozen HTTPS preview and revision');
  const contextId = `qa-${randomUUID()}`;
  if (input.observedRevision && input.observedRevision !== input.revision) return { status: 'INVALID_REVISION' as const, contextId, revision: input.revision, writes: [] as string[], failures: [] as Array<{ acceptanceId: string; step: string; expected: string; actual: string; evidence: BrowserEvidence }> };
  input.driver.open({ origin: origin.origin, revision: input.revision, contextId });
  const failures = [];
  for (const flow of flowsFromAcceptance(input.product)) {
    for (const step of flow.steps) {
      if (!BROWSER_TOOLS.includes(step.tool)) throw new Error('Browser tool is not available');
      const result = input.driver.perform(step);
      if (result.actual === step.expected) continue;
      failures.push({ acceptanceId: flow.acceptanceId, step: step.id, expected: step.expected, actual: result.actual, evidence: { ...result.evidence, network: result.evidence.network.map(entry => ({ ...entry, body: excerpt(entry.body) })), console: result.evidence.console.map(excerpt) } });
      break;
    }
  }
  return { status: failures.length ? 'FAILED' as const : 'PASSED' as const, contextId, revision: input.revision, writes: [] as string[], failures };
}

function excerpt(value: string) {
  return value.slice(0, 180).replace(/\b(secret|password|token)\s*=\s*\S+/gi, '$1=[redacted]');
}
