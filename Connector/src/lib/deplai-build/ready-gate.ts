import type { AppSpec } from './app-spec';
import type { BuildTask } from './task-graph';

export type QualityDimensions = {
  intent: boolean;
  architecture: boolean;
  contract: boolean;
  database: boolean;
  backend: boolean;
  frontend: boolean;
  auth: boolean;
  runtime: boolean;
  behavior: boolean;
  visual: boolean;
  responsive: boolean;
  accessibility: boolean;
  security: boolean;
  code: boolean;
  previewIdentity: boolean;
};

export type RuntimeHealth = {
  database?: boolean;
  backend?: boolean;
  frontend?: boolean;
  revisionId?: string;
  executionId?: string;
  migrationPassed?: boolean;
  browserPassed?: boolean;
  desktopScreenshot?: boolean;
  mobileScreenshot?: boolean;
  staticHtml?: boolean;
  revisionMatches?: boolean;
};

export function evaluateReadyGate(input: {
  app: AppSpec;
  files: Record<string, string>;
  health: RuntimeHealth | null;
  behaviorPassed: boolean;
  visualCaptured: boolean;
  visualPassed: boolean;
  accessibilityPassed?: boolean;
  securityPassed?: boolean;
  codePassed: boolean;
  previewMatches: boolean;
  criticBlockers: string[];
}): { ready: boolean; dimensions: QualityDimensions; reasons: string[] } {
  const corpus = Object.values(input.files).join('\n');
  const seed = /DEPLAI_SEED_UNRESOLVED/.test(corpus);
  const backendFile = input.files['apps/api/main.py'] ?? '';
  const frontendFile = [input.files['apps/web/page.tsx'], input.files['apps/web/app/page.tsx'], input.files['apps/web/index.html']].filter(Boolean).join('\n');
  const schema = input.files['database/schema.sql'] ?? '';
  const applicationRuntime = input.app.profile !== 'application' || applicationRuntimeGaps({
    profile: 'application',
    health: input.health,
    migrationPassed: input.health?.migrationPassed,
    browserPassed: input.health?.browserPassed,
    desktopScreenshot: input.health?.desktopScreenshot,
    mobileScreenshot: input.health?.mobileScreenshot,
    staticHtml: input.health?.staticHtml,
    revisionMatches: input.health?.revisionMatches,
  }).length === 0;
  const dimensions: QualityDimensions = {
    intent: !seed && input.app.acceptanceCriteria.every(item => item.id !== 'AC-ORG-INVITE-001' || /\binvite\b/i.test(input.app.sourceProvenance.request)),
    architecture: input.app.stack.backend.value !== 'fastapi' || /fastapi/i.test(backendFile),
    contract: Boolean(input.files['.deplai/contracts/api.openapi.json'] && input.files['.deplai/contracts/auth.json']),
    database: input.app.stack.database.value !== 'postgres' || /create\s+table/i.test(schema),
    backend: input.app.stack.backend.value !== 'fastapi' || /FastAPI\(/.test(backendFile),
    frontend: /next|export default|function /i.test(frontendFile),
    auth: !input.app.auth.required || /role|admin|member/i.test(corpus),
    runtime: Boolean(input.health?.database && input.health.backend && input.health.frontend) && !seed && applicationRuntime,
    behavior: input.behaviorPassed && !seed,
    visual: input.visualCaptured && input.visualPassed,
    responsive: input.app.responsiveRequirements.length === 0 || /@media|mobile/i.test(corpus),
    accessibility: input.app.profile === 'application' ? input.accessibilityPassed === true : /label|aria-|button/i.test(frontendFile),
    security: input.app.profile === 'application' ? input.securityPassed === true : true,
    code: input.codePassed && !seed,
    previewIdentity: input.previewMatches && input.health?.executionId !== 'stale',
  };
  const reasons = Object.entries(dimensions).filter(([, pass]) => !pass).map(([name]) => `${name} is not verified`);
  if (seed) reasons.push('Unresolved seed content cannot be Ready.');
  if (input.criticBlockers.length) reasons.push(...input.criticBlockers);
  const ready = reasons.length === 0 && Object.values(dimensions).every(Boolean);
  return { ready, dimensions, reasons };
}

export function parseRuntimeHealth(raw: string | undefined): RuntimeHealth | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as RuntimeHealth;
    if (!parsed || typeof parsed !== 'object') return null;
    return parsed;
  } catch {
    return null;
  }
}

export function criticFindsMaterialGap(app: AppSpec, preview: string): string[] {
  const text = preview.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
  const findings: string[] = [];
  if (/DEPLAI_SEED_UNRESOLVED/.test(preview)) findings.push('The preview is still unresolved seed content.');
  const generic = /<h1[\s>]/i.test(preview) && /<button\b/i.test(preview) && !app.workflows.some(workflow => text.toLowerCase().includes(workflow.object.split(/\s+/)[0]));
  if (app.profile === 'application' && generic) findings.push('The page has a heading and a button but does not show the requested workflows.');
  if (app.stack.backend.locked && app.stack.backend.value === 'fastapi' && /apps\/api\/route\.ts/.test(preview)) findings.push('The preview describes a Next.js route instead of FastAPI.');
  return findings;
}

export function repairTaskFor(findings: string[], attempt: number): Pick<BuildTask, 'id' | 'specialist' | 'objective' | 'acceptance_criteria'> | null {
  if (!findings.length || attempt > 2) return null;
  return {
    id: `task-repair-${attempt}`,
    specialist: 'debug-repair',
    objective: `Repair these findings and re-run verification: ${findings.join(' ')}`,
    acceptance_criteria: ['repair-keeps-the-approved-product'],
  };
}

export function applicationRuntimeGaps(input: {
  profile: string;
  health: RuntimeHealth | null;
  migrationPassed?: boolean;
  browserPassed?: boolean;
  desktopScreenshot?: boolean;
  mobileScreenshot?: boolean;
  staticHtml?: boolean;
  revisionMatches?: boolean;
}): string[] {
  if (input.profile !== 'application') return [];
  const reasons: string[] = [];
  if (!input.health?.database || !input.health.backend || !input.health.frontend) reasons.push('Full-stack preview health is missing.');
  if (input.migrationPassed !== true) reasons.push('Database migration did not pass.');
  if (input.browserPassed !== true) reasons.push('Browser acceptance did not pass.');
  if (input.desktopScreenshot !== true) reasons.push('Desktop screenshot is missing.');
  if (input.mobileScreenshot !== true) reasons.push('Mobile screenshot is missing.');
  if (input.staticHtml !== false) reasons.push('Static HTML cannot satisfy an application runtime.');
  if (input.revisionMatches !== true) reasons.push('Preview revision does not match the build.');
  return reasons;
}

export function reviewRuntimeEvidence(app: AppSpec, evidence: {
  executionId: string;
  acceptance?: Array<{ flow: string; status: string }>;
  health?: RuntimeHealth | null;
  screenshots?: Array<{ executionId: string; viewport: string }>;
}): string[] {
  if (app.profile !== 'application') return [];
  const findings: string[] = [];
  for (const step of evidence.acceptance ?? []) {
    if (step.status !== 'passed') findings.push(`Acceptance step ${step.flow} did not pass.`);
  }
  if (!evidence.health?.database || !evidence.health.backend || !evidence.health.frontend) findings.push('Runtime health is incomplete.');
  if ((evidence.screenshots ?? []).some(shot => shot.executionId !== evidence.executionId)) findings.push('A screenshot belongs to another execution.');
  return findings;
}

export function visualReviewAllowed(shots: { desktop?: boolean; mobile?: boolean }): { pass: boolean; reason: string } {
  if (!shots.desktop || !shots.mobile) return { pass: false, reason: 'Visual review requires captured desktop and mobile pixels.' };
  return { pass: true, reason: 'Pixels were captured for desktop and mobile.' };
}

// Case-sensitive and comment-anchored: "todo" is a common task status value, not an unfinished marker.
const UNFINISHED_MARKER = /(?:#|\/\/|\/\*|<!--|--)\s*(?:TODO|FIXME)\b|\bTODO:/;
const PLACEHOLDER_COPY = /placeholder data|lorem ipsum|DEPLAI_ACCEPTANCE_HACK|fake persistence/i;

export function codeReview(app: AppSpec, files: Record<string, string>): string[] {
  const findings: string[] = [];
  const corpus = Object.entries(files).filter(([name]) => /^(apps|database)\//.test(name)).map(([, contents]) => contents).join('\n');
  const backend = files['apps/api/main.py'] ?? '';
  const route = files['apps/api/route.ts'] ?? '';
  const webPackage = files['apps/web/package.json'] ?? '';
  if (app.stack.backend.value === 'fastapi' && route && !backend) findings.push('Backend is a Next.js route file while FastAPI is locked.');
  if (app.auth.required && backend && !/role|Depends|HTTPException/i.test(backend)) findings.push('FastAPI source does not show a role or auth check.');
  if (app.stack.database.value === 'postgres' && backend && !/\b(psycopg|sqlalchemy|asyncpg)\b/.test(backend)) findings.push('PostgreSQL is locked but FastAPI does not use a database driver.');
  if (app.stack.frontend.value === 'nextjs' && webPackage && !/"next"/.test(webPackage)) findings.push('Next.js is locked but package.json does not depend on it.');
  if (UNFINISHED_MARKER.test(corpus) || PLACEHOLDER_COPY.test(corpus)) findings.push('Placeholder or unfinished copy remains.');
  return findings;
}
