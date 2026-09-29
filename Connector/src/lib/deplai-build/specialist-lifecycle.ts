/**
 * Internal lifecycle for one coding specialist.
 * The model chooses how to implement and repair.
 * The runtime chooses when deterministic verification runs.
 */

export type AgentExecutionPhase = 'implementing' | 'verifying' | 'repairing' | 'finalizing';

export const STABILITY_POLICY = { idleTurns: 2, lowRemainingIterations: 3, unverifiedEditTurns: 2 } as const;

export const FINALIZING_PROSE_LIMIT = 3;

export type StabilityInput = {
  phase: AgentExecutionPhase;
  artifactsReady: boolean;
  materialMutation: boolean;
  verificationPending: boolean;
  implementationTurns: number;
  idleTurns: number;
  remainingIterations: number;
  /** Material turns on an artifact set that was already complete, since the last verification. */
  unverifiedEditTurns?: number;
};

/**
 * A worktree that is already complete can wait until it is idle or iterations
 * are low. The runtime does not use this wait when a turn changes the expected
 * artifact set from incomplete to complete: that transition verifies immediately.
 * A material repair batch is also verified when that model turn finishes.
 * A task that edits files which already exist never sees that transition, so
 * repeated edits to a complete set are verified instead of waiting for idleness.
 */
export function shouldAutoVerify(input: StabilityInput): 'stable' | 'low-iteration' | 'edits' | null {
  if (input.phase === 'finalizing' || input.phase === 'verifying') return null;
  if (!input.artifactsReady || !input.verificationPending) return null;
  if (input.remainingIterations <= STABILITY_POLICY.lowRemainingIterations) return 'low-iteration';
  if (!input.materialMutation || input.implementationTurns < 1) return null;
  if (input.idleTurns >= STABILITY_POLICY.idleTurns) return 'stable';
  if ((input.unverifiedEditTurns ?? 0) >= STABILITY_POLICY.unverifiedEditTurns) return 'edits';
  return null;
}

const DISCOVERY = new Set(['read', 'grep', 'find', 'list']);
const IMPLEMENTATION = ['read', 'grep', 'find', 'list', 'edit', 'write', 'git_diff', 'shell', 'runtime_status'];

/** Tools exposed to the model for the current specialist phase. verify_task and complete_task are added by the runtime. */
export function toolsForPhase(phase: AgentExecutionPhase, manifestTools: readonly string[]): string[] {
  const allowed = new Set(manifestTools);
  if (phase === 'finalizing' || phase === 'verifying') return allowed.has('read') ? ['read'] : [];
  return IMPLEMENTATION.filter(name => allowed.has(name) || (DISCOVERY.has(name) && name !== 'read' && allowed.has('read')));
}

export function phaseAllowsTool(phase: AgentExecutionPhase, tool: string, manifestTools: readonly string[]): boolean {
  if (tool === 'complete_task') return true;
  if (tool === 'verify_task') return phase === 'implementing' || phase === 'repairing';
  return toolsForPhase(phase, manifestTools).includes(tool);
}

export type WorkingSetFile = {
  path: string;
  contentHash: string;
  lastReadTurn: number;
  lastModifiedTurn: number | null;
  summary: string;
  importantSymbols: string[];
};

export type RepairEpoch = {
  id: string;
  sourceVerificationId: string;
  failureFingerprint: string;
  modelTurns: number;
  filesChanged: string[];
  dirty: boolean;
  closed: boolean;
};

export type WorkingSet = {
  files: WorkingSetFile[];
  recentVerification: string;
  currentFailure: string;
  verificationRunId: string;
  historicalFailures: string;
  expectedArtifacts: string[];
  contractCoverage: string;
  nextLifecycleAction: string;
};

export function emptyWorkingSet(): WorkingSet {
  return {
    files: [],
    recentVerification: 'pending',
    currentFailure: '',
    verificationRunId: '',
    historicalFailures: '',
    expectedArtifacts: [],
    contractCoverage: '',
    nextLifecycleAction: 'Implement the expected artifacts.',
  };
}

export const ARTIFACT_VERIFICATION_BLOCKED = 'BLOCKED — required artifact missing';

export const IMPLEMENTATION_ISSUE_CLASSIFICATIONS = [
  'contract-insufficient',
  'architecture-contradiction',
  'required-input-missing',
  'unsupported-runtime',
  'other-evidence-backed',
] as const;

export type ImplementationIssueClassification = (typeof IMPLEMENTATION_ISSUE_CLASSIFICATIONS)[number];

export function nextLifecycleAction(phase: AgentExecutionPhase, artifactsReady: boolean, verificationPending: boolean, missing: readonly string[] = []): string {
  if (phase === 'finalizing') return 'Call complete_task. Do not explore the repository.';
  if (phase === 'repairing') return 'Fix the current verification failure. A material repair batch is verified before the next turn.';
  if (phase === 'verifying') return 'Verification is running.';
  if (!artifactsReady) {
    if (missing.length === 1) return `Create ${missing[0]}. Verification is blocked until that required artifact exists.`;
    if (missing.length > 1) return `Create the missing required artifacts: ${missing.join(', ')}. Verification is blocked until they exist.`;
    return 'Implement the missing expected artifacts.';
  }
  if (verificationPending) return 'Keep implementing until the worktree settles. Verification then runs automatically.';
  return 'Call complete_task when the completion criteria are satisfied.';
}

export function commandsForArtifact(artifact: string, commands: readonly (readonly string[])[]): string[][] {
  const name = artifact.split('/').pop() ?? artifact;
  const dir = artifact.includes('/') ? artifact.slice(0, artifact.lastIndexOf('/')) : '';
  return commands.filter(command => command.some(part => {
    if (part === artifact || part.endsWith(`/${artifact}`)) return true;
    if (dir && (part === dir || part.endsWith(`/${dir}`))) return true;
    return Boolean(name) && (part === name || part.endsWith(`/${name}`));
  })).map(command => [...command]);
}

/** Names one missing expected artifact and the verification that cannot run without it. */
export function missingArtifactGuidance(input: {
  missing: readonly string[];
  verificationPlan: readonly string[];
  commands: readonly (readonly string[])[];
  acceptance: readonly string[];
  contracts: readonly string[];
}): string {
  const lines = ['Missing:'];
  for (const artifact of input.missing.slice(0, 8)) {
    const related = commandsForArtifact(artifact, input.commands).slice(0, 4);
    lines.push(artifact);
    lines.push('Required because:');
    lines.push(`${artifact} is an expected artifact and is absent.`);
    if (input.verificationPlan.length) lines.push(`verification plan: ${input.verificationPlan.slice(0, 8).join(', ')}`);
    if (related.length) lines.push(...related.map(command => `verification command: ${command.join(' ')}`));
    else if (input.commands.length) lines.push(`verification commands stay blocked until required artifacts exist: ${input.commands.slice(0, 4).map(command => command.join(' ')).join(' | ')}`);
  }
  lines.push('Relevant acceptance:');
  lines.push(...(input.acceptance.length ? input.acceptance.slice(0, 8).map(item => `- ${item}`) : ['- none']));
  lines.push('Relevant contracts:');
  lines.push(...(input.contracts.length ? input.contracts.slice(0, 8).map(item => `- ${item}`) : ['- none']));
  lines.push('Create or edit the missing artifact. Do not keep reading unchanged files.');
  return lines.join('\n').slice(0, 2_000);
}

export function extractSymbols(source: string): string[] {
  const names = new Set<string>();
  const patterns = [
    /^(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_][A-Za-z0-9_]*)/gm,
    /^(?:export\s+)?class\s+([A-Za-z_][A-Za-z0-9_]*)/gm,
    /^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_][A-Za-z0-9_]*)/gm,
    /^def\s+([A-Za-z_][A-Za-z0-9_]*)/gm,
    /^class\s+([A-Za-z_][A-Za-z0-9_]*)/gm,
    /^async\s+def\s+([A-Za-z_][A-Za-z0-9_]*)/gm,
  ];
  for (const pattern of patterns) {
    for (const match of source.matchAll(pattern)) {
      if (match[1]) names.add(match[1]);
      if (names.size >= 12) return [...names];
    }
  }
  return [...names].slice(0, 12);
}

export function summarizeSource(source: string): string {
  const lines = source.split(/\r?\n/).map(line => line.trim()).filter(line => line.length > 0 && line.length <= 80);
  return lines.slice(0, 6).join(' | ').slice(0, 320);
}

export function renderWorkingSet(set: WorkingSet): string {
  const files = set.files.slice(0, 16).map(file => [
    `- ${file.path}`,
    `  contentHash: ${file.contentHash}`,
    `  lastReadTurn: ${file.lastReadTurn || 'none'}`,
    `  lastModifiedTurn: ${file.lastModifiedTurn ?? 'none'}`,
    `  symbols: ${file.importantSymbols.join(', ') || 'none'}`,
    file.summary ? `  summary: ${file.summary}` : '',
  ].filter(Boolean).join('\n'));
  return [
    'Working set:',
    ...(files.length ? files : ['- none']),
    `recent verification: ${set.recentVerification || 'pending'}`,
    `verification run: ${set.verificationRunId || 'none'}`,
    `CURRENT VERIFICATION FAILURES: ${set.currentFailure || 'none'}`,
    set.historicalFailures,
    `expected artifacts: ${set.expectedArtifacts.join(', ') || 'none'}`,
    set.contractCoverage,
    `next action: ${set.nextLifecycleAction}`,
  ].filter(Boolean).join('\n').slice(0, 4_000);
}

export function normalizeDiscoveryQuery(value: unknown): string {
  return typeof value === 'string' ? value.trim().replace(/\s+/g, ' ').slice(0, 200) : '';
}

export function normalizeDiscoveryPath(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) return '.';
  return value.trim().replace(/\\/g, '/').replace(/\/+$/, '').slice(0, 180) || '.';
}

export function unchangedReadMessage(path: string, hash: string, turn: number): string {
  return [
    'ALREADY_INSPECTED_UNCHANGED',
    path,
    `contentHash: ${hash}`,
    `unchanged since turn ${turn}`,
    'The previous full content is still represented in the working set.',
    'Edit the file, inspect another dependency, or continue toward verification.',
  ].join('\n');
}

export function unchangedSearchMessage(input: { query: string; path: string; generation: number; hash: string; turn: number; preview: string }): string {
  return [
    'UNCHANGED_SEARCH_RESULT',
    `Query: ${input.query || '(none)'}`,
    `Path: ${input.path}`,
    `Worktree generation: ${input.generation}`,
    `Result hash: ${input.hash}`,
    `Matches unchanged since turn ${input.turn}.`,
    'Previous relevant matches:',
    input.preview || 'none',
    'Narrow the query, inspect another dependency, edit the code, or continue toward verification.',
  ].join('\n');
}

export function unchangedDiscoveryMessage(tool: string, path: string, generation: number, hash: string, turn: number): string {
  return [
    'UNCHANGED_DISCOVERY',
    `Tool: ${tool}`,
    `Path: ${path}`,
    `Worktree generation: ${generation}`,
    `Result hash: ${hash}`,
    `Unchanged since turn ${turn}.`,
    'This repeated lookup is not new information.',
  ].join('\n');
}

export function runnerLabel(command: readonly string[]): string {
  if (command.includes('pytest')) return 'pytest';
  if (command.includes('py_compile')) return 'python compile';
  if (command[0] === 'postgres-api') return 'postgres-api';
  if (command[0] === 'openapi-check') return 'openapi-check';
  if (command[0] === 'postgres-schema') return 'postgres-schema';
  if (command[0] === 'node' && command[1] === '--test') return 'node-test';
  return command.join(' ') || 'verification';
}

export function verificationTarget(command: readonly string[]): string {
  return command.find(part => part.includes('/')) ?? command.at(-1) ?? '';
}

export function affectedPaths(summary: string): string[] {
  const found = new Set<string>();
  for (const match of summary.matchAll(/(?:apps|database|testing|\.deplai)\/[A-Za-z0-9_./-]+\.[A-Za-z0-9]+/g)) found.add(match[0]);
  return [...found].slice(0, 8);
}

export const FAILURE_MESSAGE_LIMIT = 2_600;

const DIAGNOSTIC_LINE = /^(?:[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b|Define |E\s{2,}|[A-Za-z]*(?:Error|Exception): |response_status |REQUEST |FIRST FAILURE:|ROOT EXCEPTION:|ROOT ASSERTION:|SQL:|SECONDARY FAILURES:|SUMMARY:|RELEVANT SOURCE:)/;

/**
 * Bounded evidence for one failed runner: diagnostic lines first, then the
 * output tail, so one noisy runner cannot hide another runner's cause.
 */
export function failureDigest(summary: string, limit = 900): string {
  const key = [...new Set(summary.split(/\r?\n/).map(line => line.trim()).filter(line => DIAGNOSTIC_LINE.test(line)).map(line => line.slice(0, 240)))].slice(0, 10).join('\n');
  if (key.length >= limit - 80) return key.slice(0, limit);
  const room = limit - key.length - 1;
  const tail = summary.length > room ? summary.slice(-room) : summary;
  return key ? `${key}\n${tail}` : tail;
}

export function verificationPassedMessage(input: {
  artifacts: Array<{ path: string; exists: boolean }>;
  acceptance: readonly string[];
  commands: Array<{ command: readonly string[]; state: string }>;
  runId?: string;
  revision?: string;
}): string {
  return [
    'VERIFICATION PASSED',
    `verificationRunId: ${input.runId || 'none'}`,
    `worktreeGeneration: ${input.revision || 'unknown'}`,
    'Expected artifacts:',
    ...(input.artifacts.length ? input.artifacts.map(item => `${item.exists ? '✓' : '✗'} ${item.path}`) : ['none']),
    'Acceptance:',
    ...(input.acceptance.length ? input.acceptance.map(item => `- ${item}`) : ['- none']),
    'Required verification:',
    ...(input.commands.length ? input.commands.map(item => `${item.state === 'passed' ? '✓' : '✗'} ${item.command.join(' ')}`) : ['none']),
    'No unresolved verification failures.',
    'Call complete_task when the task satisfies its completion criteria.',
    'Do not restart repository exploration.',
  ].join('\n');
}

export function verificationFailedMessage(input: {
  command: readonly string[];
  summary: string;
  artifacts: Array<{ path: string; exists: boolean }>;
  revision: string;
  runId?: string;
  historicalRuns?: number;
}): string {
  const tail = input.summary.length > FAILURE_MESSAGE_LIMIT ? input.summary.slice(0, FAILURE_MESSAGE_LIMIT) : input.summary;
  const affected = affectedPaths(input.summary);
  return [
    'CURRENT VERIFICATION FAILURES',
    `verificationRunId: ${input.runId || 'none'}`,
    `worktreeGeneration: ${input.revision}`,
    'VERIFICATION FAILED',
    `Runner: ${runnerLabel(input.command)}`,
    `Target: ${verificationTarget(input.command) || 'task'}`,
    'Failure:',
    tail || 'Verification failed without a summary.',
    'Affected symbols/files:',
    ...(affected.length ? affected.map(item => `- ${item}`) : ['- see the failure tail']),
    'Expected artifacts:',
    ...(input.artifacts.length ? input.artifacts.map(item => `${item.exists ? '✓' : '✗'} ${item.path}`) : ['none']),
    `Current revision: ${input.revision}`,
    (input.historicalRuns ?? 0) > 0 ? `Historical verification runs: ${input.historicalRuns}. They are not active blockers.` : '',
    'Fix the current failure.',
    'Do not redesign unrelated code.',
  ].filter(Boolean).join('\n');
}

export function preservedImplementationMessage(input: {
  present: readonly string[];
  missing: readonly string[];
  verification: string;
  failures: readonly string[];
  previousFailure: string;
  remaining: string;
}): string {
  return [
    'EXISTING IMPLEMENTATION PRESERVED',
    'Do not rebuild unless required.',
    'Files currently present:',
    ...(input.present.length ? input.present.map(item => `- ${item}`) : ['- none']),
    'Missing artifacts:',
    ...(input.missing.length ? input.missing.map(item => `- ${item}`) : ['- none']),
    `Verification: ${input.verification || 'not run yet'}`,
    'Failures:',
    ...(input.failures.length ? input.failures.map(item => `- ${item}`) : ['- none']),
    `Previous failure: ${input.previousFailure || 'none'}`,
    `Remaining task: ${input.remaining}`,
  ].join('\n');
}
