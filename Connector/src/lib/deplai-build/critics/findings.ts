import { createHash } from 'node:crypto';
import { z } from 'zod';

/**
 * One schema for every observation about a running preview, whether it came from a
 * deterministic browser check, the journey agent, the visual evaluator or the product
 * critic. Only BLOCKING and MAJOR findings drive self-healing.
 */

export const FINDING_SEVERITIES = ['BLOCKING', 'MAJOR', 'MINOR'] as const;
export type FindingSeverity = typeof FINDING_SEVERITIES[number];

export const FINDING_SOURCES = ['runtime', 'layout', 'journey', 'visual', 'product'] as const;
export type FindingSource = typeof FINDING_SOURCES[number];

export const findingSchema = z.object({
  severity: z.enum(FINDING_SEVERITIES),
  category: z.string().regex(/^[a-z-]{2,32}$/),
  page: z.string().max(200).default('/'),
  viewport: z.enum(['desktop', 'mobile', 'both']).default('both'),
  evidence: z.string().min(3).max(1_200),
  description: z.string().min(3).max(600),
  suggestedOutcome: z.string().max(600).default(''),
});

export type FindingInput = z.input<typeof findingSchema>;

export type Finding = z.infer<typeof findingSchema> & {
  id: string;
  source: FindingSource;
  /** Stable across epochs so a repeated issue is recognisable. */
  fingerprint: string;
};

export function normalizePage(page: string): string {
  const trimmed = page.trim() || '/';
  try {
    const url = new URL(trimmed, 'http://preview.local');
    return url.pathname.replace(/\/+$/, '') || '/';
  } catch {
    return trimmed.startsWith('/') ? trimmed.slice(0, 200) : `/${trimmed.slice(0, 199)}`;
  }
}

export function fingerprintOf(source: FindingSource, category: string, page: string, description: string): string {
  const words = description.toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').split(/\s+/).filter(word => word.length > 3).slice(0, 8).sort().join(' ');
  return createHash('sha256').update(`${source}|${category}|${normalizePage(page)}|${words}`).digest('hex').slice(0, 16);
}

export function makeFinding(source: FindingSource, input: FindingInput): Finding {
  const parsed = findingSchema.parse({ ...input, page: normalizePage(input.page ?? '/') });
  const fingerprint = fingerprintOf(source, parsed.category, parsed.page, parsed.description);
  return { ...parsed, source, fingerprint, id: `${source}-${fingerprint}` };
}

/** Parses evaluator JSON output. Invalid entries are dropped, never repaired into findings. */
export function parseFindings(source: FindingSource, output: string): { findings: Finding[]; rejected: number } {
  const text = output.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('Evaluator output did not contain a JSON object.');
  const value = JSON.parse(text.slice(start, end + 1)) as { findings?: unknown };
  if (!Array.isArray(value.findings)) throw new Error('Evaluator output has no findings array.');
  const findings: Finding[] = [];
  let rejected = 0;
  for (const item of value.findings.slice(0, 40)) {
    try {
      findings.push(makeFinding(source, item as FindingInput));
    } catch {
      rejected += 1;
    }
  }
  return { findings, rejected };
}

export function dedupeFindings(findings: Finding[]): Finding[] {
  const rank = (severity: FindingSeverity) => FINDING_SEVERITIES.indexOf(severity);
  const byPrint = new Map<string, Finding>();
  for (const finding of findings) {
    const existing = byPrint.get(finding.fingerprint);
    if (!existing || rank(finding.severity) < rank(existing.severity)) byPrint.set(finding.fingerprint, finding);
  }
  return [...byPrint.values()].sort((a, b) => rank(a.severity) - rank(b.severity) || a.page.localeCompare(b.page));
}

export function actionable(findings: Finding[]): Finding[] {
  return findings.filter(finding => finding.severity === 'BLOCKING' || finding.severity === 'MAJOR');
}

/** Rendered for a repair prompt. Evidence is observed preview output, so it stays untrusted. */
export function renderFindings(findings: Finding[]): string {
  return findings.map((finding, index) => [
    `${index + 1}. [${finding.severity}] ${finding.category} on ${finding.page} (${finding.viewport}, ${finding.source})`,
    `   Problem: ${finding.description}`,
    `   Evidence: ${finding.evidence}`,
    finding.suggestedOutcome ? `   Expected: ${finding.suggestedOutcome}` : '',
  ].filter(Boolean).join('\n')).join('\n');
}
