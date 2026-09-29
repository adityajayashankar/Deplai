import { readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { ARTIFACT_VERIFICATION_BLOCKED, missingArtifactGuidance } from './specialist-lifecycle';
import type { VerificationRecord } from './verification-state';

export const COMPLETION_PROTOCOL = 'Call verify_task to run required verification. Repair failures and call verify_task again. Call complete_task only after artifacts exist and verification has passed. verify_task does not finish the task.';

export const IMPLEMENTATION_CHECKPOINT_MESSAGE = [
  'IMPLEMENTATION_CHECKPOINT',
  'Expected artifacts now exist.',
  'Before continuing exploratory inspection:',
  '- review acceptance criteria',
  '- run verify_task for the required verification',
  '- repair failures',
  '- call complete_task when verification has passed',
  'This is not completion. Do not skip verification.',
].join('\n');

export function lateTurnMessage(remaining: number): string {
  return [
    `remaining iterations: ${remaining}`,
    'Prioritize verification and completion. Do not continue rereading unchanged files unless you have identified a concrete defect.',
  ].join('\n');
}

export async function renderTaskState(input: {
  expectedArtifacts: readonly string[];
  acceptanceCriteria: readonly string[];
  verification: readonly VerificationRecord[];
  filesChanged: readonly string[];
  contracts: readonly string[];
  verificationPlan: readonly string[];
  remainingIterations: number;
  toolCallsUsed: number;
  toolBudget: number;
  timeoutMs: number;
  completionRequested: boolean;
  root: string;
  checkpoint: boolean;
  lateTurn: boolean;
  phase?: string;
  phaseTransitions?: readonly string[];
  workingSet?: string;
  nextAction?: string;
}): Promise<string> {
  const artifactState = input.expectedArtifacts.length
    ? await Promise.all(input.expectedArtifacts.map(async artifact => ({ path: artifact, exists: await fileExists(input.root, artifact) })))
    : [];
  const missing = artifactState.filter(item => !item.exists).map(item => item.path);
  const artifactLines = artifactState.length
    ? artifactState.map(item => `${item.exists ? '✓' : '✗'} ${item.path}`)
    : ['  none'];
  const verificationLines = input.verification.length
    ? input.verification.map(record => `  ${record.command.join(' ')}  ${record.state}${record.summary ? ` ${record.summary.replace(/\s+/g, ' ').slice(0, 500)}` : ''}`)
    : ['  none'];
  const passed = input.verification.length > 0 && input.verification.every(record => record.state === 'passed');
  const verified = passed ? input.acceptanceCriteria.length : 0;
  const lines = [
    'Task state:',
    `phase: ${input.phase || 'implementing'}`,
    `phase transitions: ${(input.phaseTransitions ?? ['implementing']).join(' -> ')}`,
    'expected artifacts:',
    ...artifactLines,
    ...(missing.length ? [
      'Verification:',
      ARTIFACT_VERIFICATION_BLOCKED,
      missingArtifactGuidance({
        missing,
        verificationPlan: input.verificationPlan,
        commands: input.verification.map(record => record.command),
        acceptance: input.acceptanceCriteria,
        contracts: input.contracts,
      }),
    ] : input.expectedArtifacts.length ? [
      'Verification:',
      passed ? 'passed' : 'pending — artifact set complete',
    ] : []),
    'verification:',
    ...verificationLines,
    'acceptance:',
    `  ${verified}/${input.acceptanceCriteria.length} verified`,
    'files changed:',
    ...(input.filesChanged.length ? input.filesChanged.map(file => `  ${file}`) : ['  none']),
    `remaining iterations: ${input.remainingIterations}`,
    `tool calls: ${input.toolCallsUsed} / ${input.toolBudget}`,
    `timeout budget ms: ${input.timeoutMs}`,
    `completion: ${input.completionRequested ? 'requested' : 'not requested'}`,
  ];
  if (input.contracts.length) lines.push(`contracts: ${input.contracts.join(', ')}`);
  if (input.verificationPlan.length) lines.push(`verification plan: ${input.verificationPlan.join(' | ')}`);
  lines.push(`completion protocol: ${COMPLETION_PROTOCOL}`);
  const coverage = await contractCoverageSummary(input.root, input.contracts);
  if (coverage) lines.push(coverage);
  if (input.workingSet) lines.push(input.workingSet);
  if (input.nextAction) lines.push(`next lifecycle action: ${input.nextAction}`);
  if (input.checkpoint) lines.push(IMPLEMENTATION_CHECKPOINT_MESSAGE);
  if (input.lateTurn) lines.push(lateTurnMessage(input.remainingIterations));
  return lines.join('\n');
}

export async function contractCoverageSummary(root: string, contracts: readonly string[]): Promise<string> {
  const openapiPath = contracts.find(item => item.endsWith('api.openapi.json'));
  const lines: string[] = [];
  if (openapiPath && !openapiPath.includes('..')) {
    try {
      const raw = await readFile(path.join(root, ...openapiPath.split('/')), 'utf8');
      const parsed = JSON.parse(raw) as { paths?: Record<string, unknown> };
      const paths = parsed.paths ?? {};
      const source = await readImplementationSource(root);
      const operations: string[] = [];
      for (const [route, methods] of Object.entries(paths)) {
        if (!methods || typeof methods !== 'object') continue;
        for (const method of Object.keys(methods)) {
          if (method.startsWith('x-') || method === 'parameters') continue;
          const present = route === '/health' || source.includes(route.split('/{')[0]);
          operations.push(`${present ? '✓' : '?'} ${method.toUpperCase()} ${route}`);
        }
      }
      lines.push('OpenAPI contract:');
      lines.push(...(operations.length ? operations.slice(0, 16) : ['? contract has no paths']));
    } catch {
      lines.push('contract coverage: OpenAPI contract is not readable yet');
    }
  }
  const databasePath = contracts.find(item => item.endsWith('database.json'));
  if (databasePath && !databasePath.includes('..')) {
    try {
      const parsed = JSON.parse(await readFile(path.join(root, ...databasePath.split('/')), 'utf8')) as { tables?: Array<{ name?: string }> };
      const source = await readImplementationSource(root);
      const tables = (parsed.tables ?? []).map(table => table.name).filter((name): name is string => Boolean(name)).slice(0, 12);
      lines.push('DB:');
      lines.push(...(tables.length ? tables.map(name => `${source.includes(name) ? '✓' : '?'} ${name}`) : ['? no tables']));
    } catch {
      lines.push('DB: contract is not readable yet');
    }
  }
  const authPath = contracts.find(item => item.endsWith('auth.json'));
  if (authPath && !authPath.includes('..')) {
    try {
      const parsed = JSON.parse(await readFile(path.join(root, ...authPath.split('/')), 'utf8')) as { roles?: string[] };
      const source = await readImplementationSource(root);
      const roles = (parsed.roles ?? []).filter(role => typeof role === 'string').slice(0, 8);
      lines.push('Auth:');
      lines.push(...(roles.length ? roles.map(role => `${source.toLowerCase().includes(role.toLowerCase()) ? '✓' : '?'} ${role}`) : ['? no roles']));
    } catch {
      lines.push('Auth: contract is not readable yet');
    }
  }
  return lines.join('\n');
}

async function fileExists(root: string, relative: string): Promise<boolean> {
  if (!relative || relative.includes('..') || relative.startsWith('/') || relative.includes('\\')) return false;
  try {
    const info = await stat(path.join(root, ...relative.split('/')));
    return info.isFile();
  } catch {
    return false;
  }
}

async function readImplementationSource(root: string): Promise<string> {
  const chunks: string[] = [];
  const dir = path.join(root, 'apps', 'api');
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return '';
  }
  for (const entry of entries) {
    if (!entry.isFile() || !/\.(?:py|ts|js)$/.test(entry.name) || chunks.length >= 8) continue;
    try {
      const text = await readFile(path.join(dir, entry.name), 'utf8');
      chunks.push(text.slice(0, 40_000));
    } catch { /* unreadable source is omitted from the coverage summary */ }
  }
  return chunks.join('\n');
}
