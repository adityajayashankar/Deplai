import { createHash, randomUUID } from 'node:crypto';
import { readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { GovernanceError, ModelBudgetTracker, type KillSwitchController } from './governance';
import { AgentPolicyError, validateManifest, type AgentBudgetTrace, type AgentEvent, type AgentManifest, type AgentRunResult, type AgentToolName, type CompactionObservation, type ProgressObservation, type SpecialistLifecycleTrace } from './agent-contract';
import { normalizeFinishReason, type AgentModel, type AgentModelMessage, type AgentToolCall } from './agent-model';
import { composeSystemPrompt, createHandoff, handoffInstruction, renderCompact, renderContext, selectContext, skillPromptReport, validateCompact, type AgentHandoff, type CompactState, type ProjectIntelligence, type PromptSectionReport, type SkillPromptReport, type SkillSelectionQuery } from './agent-context';
import { executeTool, openWorktree, runAllowlistedVerification, snapshotWorktree, ToolResultError, TOOL_SCHEMAS, type RuntimeStatus } from './agent-tools';
import { beginVerificationRun, boundedVerificationSummary, buildVerificationRecords, finishVerificationRun, finishVerificationSkip, syncVerificationFreshness, verificationBlockReason, verificationFailureBody, verificationTrace, worktreeRevision, BROWSER_VERIFICATION_SKIP_REASON, UNAVAILABLE_VERIFICATION_SKIP_REASON, isBrowserVerificationCommand, type VerificationRecord, type VerificationRunRecord, type VerificationSkipPolicy } from './verification-state';
import { resolveOutputBudget, type OutputBudgetDecision } from '../ai-platform/output-budget';
import { projectRelativePath, type RuntimeActivityEvent } from './execution-progress';
import { findProductionPersistenceFallback } from './persistence-policy';
import { contractCoverageSummary, renderTaskState } from './task-state';
import { affectedPaths, ARTIFACT_VERIFICATION_BLOCKED, emptyWorkingSet, extractSymbols, FAILURE_MESSAGE_LIMIT, failureDigest, FINALIZING_PROSE_LIMIT, IMPLEMENTATION_ISSUE_CLASSIFICATIONS, missingArtifactGuidance, nextLifecycleAction, runnerLabel, normalizeDiscoveryPath, normalizeDiscoveryQuery, phaseAllowsTool, preservedImplementationMessage, renderWorkingSet, shouldAutoVerify, summarizeSource, toolsForPhase, unchangedDiscoveryMessage, unchangedReadMessage, unchangedSearchMessage, verificationFailedMessage, verificationPassedMessage, type AgentExecutionPhase, type ImplementationIssueClassification, type RepairEpoch, type WorkingSet } from './specialist-lifecycle';
import type { ChatTool } from '../ai-platform/types';
import { createPiSpecialistRuntime } from './pi-specialist-runtime';

export const LENGTH_CONTINUATION_MESSAGE = [
  'LENGTH_TRUNCATED',
  'Your previous response was cut off by the output limit.',
  'Continue the unfinished task.',
  'Do not repeat completed work.',
  'Use tools if more repository changes are required.',
  'Do not declare completion until verification is satisfied.',
].join('\n');

export const COMPLETION_NUDGE_MESSAGE = [
  'Task has not been explicitly completed.',
  'Continue work or call complete_task once acceptance and verification are satisfied.',
].join('\n');

export const NON_PROGRESS_POLICY = { warnAt: 3, recoverAt: 6, stopAt: 8 };

export const NON_PROGRESS_WARNING = [
  'NON_PROGRESS_DETECTED',
  'You have repeated the same operation without changing task state.',
  'Choose a different recovery strategy.',
].join('\n');

export const NON_PROGRESS_READ_WARNING = [
  'NON_PROGRESS_WARNING',
  'You have repeatedly inspected the same unchanged artifact.',
  'Either modify it, inspect a dependency, run verification, or attempt task completion.',
].join('\n');

export const NON_PROGRESS_RECOVERY = [
  'NON_PROGRESS_RECOVERY',
  'Repeated actions still have not advanced the task.',
  'Change strategy now: edit an artifact, run verification, or call complete_task.',
].join('\n');

export const REPAIR_BATCH_UNCHANGED = [
  'REPAIR_BATCH_UNCHANGED',
  'This repair turn did not change the worktree, so the same verification was not run again.',
  'Inspect a dependency that explains the current failure, or edit the code that failed.',
].join('\n');

export const VERIFICATION_EVIDENCE_INVALID = 'VERIFICATION_EVIDENCE_INVALID';

export const REPORT_VERIFICATION_ISSUE = 'report_verification_issue';

export const REPORT_IMPLEMENTATION_ISSUE = 'report_implementation_issue';

export const IMPLEMENTATION_DECISION_REQUIRED = [
  'IMPLEMENTATION_DECISION_REQUIRED',
  'Required artifacts are still missing and recent turns changed no files.',
  'The next turn is the final implementation decision turn.',
  'Allowed in that turn: a targeted read or grep, edit or write, and report_implementation_issue.',
  'Start that turn by writing or editing a missing artifact. Do not open it with a read or grep of a contract or file already inspected.',
  'Create or edit a missing artifact in that turn. A read or grep alone does not count and stops this task.',
  'If a contract or repository file makes the artifact impossible, call report_implementation_issue with the missing artifact, a classification, an exact quote, and the file that contains that quote.',
  'A vague claim without that quote is rejected.',
].join('\n');

export const REPAIR_DECISION_REQUIRED = [
  'REPAIR_DECISION_REQUIRED',
  'A second repair turn changed no files. The next turn is the final repair decision turn.',
  'Allowed in that turn: a targeted read or grep, edit or write, and report_verification_issue.',
  'Make the edit in that turn. A read or grep alone does not count and stops this repair.',
  'If the verifier itself is wrong, call report_verification_issue with the failing runner, an exact quote of its output, and the reason. That stops repair without changing generated files.',
].join('\n');

const DECISION_TOOLS = new Set(['read', 'grep', 'edit', 'write']);
const DECISION_FILE_LIMIT = 10_000;
const DECISION_PACKET_LIMIT = 14_000;

function reportsInvalidEvidence(args: Record<string, unknown>): boolean {
  const raw = Array.isArray(args.verificationEvidence) ? args.verificationEvidence : [];
  return raw.some(item => typeof item === 'string' && item.includes(VERIFICATION_EVIDENCE_INVALID));
}

function checkVerificationReport(session: Session, args: Record<string, unknown>): { ok: boolean; message: string } {
  const text = (value: unknown) => (typeof value === 'string' ? value.trim() : '');
  const runner = text(args.runner).slice(0, 120);
  const evidence = text(args.evidence);
  const reason = text(args.reason);
  if (!runner || !reason || evidence.length < 8 || evidence.length > 1_000 || reason.length > 1_000) {
    return { ok: false, message: 'report_verification_issue needs the failing runner, an exact quote of its output, and a reason.' };
  }
  const record = session.verification.find(item => item.state === 'failed' && (runnerLabel(item.command) === runner || item.command.join(' ') === runner || item.command[0] === runner));
  if (!record) return { ok: false, message: `report_verification_issue named ${runner}, which is not a currently failing verifier.` };
  const normalize = (value: string) => value.replace(/\s+/g, ' ').trim();
  if (!normalize(record.summary ?? '').includes(normalize(evidence))) {
    return { ok: false, message: `report_verification_issue evidence is not a quote of the current ${runnerLabel(record.command)} output.` };
  }
  return { ok: true, message: `Verifier issue reported for ${runnerLabel(record.command)}: ${reason.slice(0, 400)} Evidence: "${evidence.slice(0, 400)}". Generated files were not changed.` };
}

async function repairDecisionMessage(session: Session): Promise<string> {
  const failure = session.verification
    .filter(record => record.state === 'failed')
    .map(record => `${record.command.join(' ')}:\n${failureDigest(record.summary ?? 'failed', 1_200)}`)
    .join('\n') || session.workingSet.currentFailure || 'see the current verification failure';
  const writable = (relative: string) => session.manifest.writePaths.some(root => relative === root || relative.startsWith(`${root}/`));
  const implicated = affectedPaths(failure).filter(writable);
  const bodies: string[] = [];
  let used = 0;
  for (const relative of implicated.slice(0, 3)) {
    if (!(await artifactExists(session.root, relative))) continue;
    let source = '';
    try { source = await readFile(path.join(session.root, ...relative.split('/')), 'utf8'); } catch { continue; }
    if (source.length > DECISION_FILE_LIMIT || used + source.length > DECISION_PACKET_LIMIT) {
      bodies.push(`--- ${relative} (not inlined: ${source.length} characters; use a targeted grep or read)`);
      continue;
    }
    used += source.length;
    bodies.push(`--- ${relative} (contentHash: ${hashText(source).slice(0, 12)})\n${source}`);
  }
  return [
    REPAIR_DECISION_REQUIRED,
    'Current failure:',
    failure.slice(0, 3_000),
    ...(bodies.length ? ['Current contents of the implicated files:', ...bodies] : []),
  ].join('\n');
}

async function implementationDecisionMessage(session: Session): Promise<string> {
  const checklist = await artifactChecklist(session);
  const missing = checklist.filter(item => !item.exists).map(item => item.path);
  return [
    IMPLEMENTATION_DECISION_REQUIRED,
    'Expected artifacts:',
    ...(checklist.length ? checklist.map(item => `${item.exists ? '✓' : '✗'} ${item.path}`) : ['none']),
    'Verification:',
    ARTIFACT_VERIFICATION_BLOCKED,
    missingArtifactGuidance({
      missing,
      verificationPlan: session.completion?.verificationPlan ?? session.ledger.verification_plan,
      commands: session.verification.map(record => record.command),
      acceptance: session.completion?.acceptanceCriteria ?? session.ledger.acceptance,
      contracts: session.completion?.contracts ?? session.ledger.contracts,
    }),
  ].join('\n');
}

function containsQuote(source: string, evidence: string): boolean {
  const normalize = (value: string) => value.replace(/\s+/g, ' ').trim();
  return normalize(source).includes(normalize(evidence));
}

async function readContainedText(root: string, relative: string): Promise<string | null> {
  if (!relative || relative.includes('..') || relative.startsWith('/') || relative.includes('\\') || relative.length > 180) return null;
  const full = path.resolve(root, ...relative.split('/'));
  const rootReal = await realpath(root).catch(() => path.resolve(root));
  let fileReal: string;
  try { fileReal = await realpath(full); } catch { return null; }
  const comparedRoot = process.platform === 'win32' ? rootReal.toLowerCase() : rootReal;
  const comparedFile = process.platform === 'win32' ? fileReal.toLowerCase() : fileReal;
  const prefix = comparedRoot.endsWith(path.sep) ? comparedRoot : `${comparedRoot}${path.sep}`;
  if (comparedFile !== comparedRoot && !comparedFile.startsWith(prefix)) return null;
  const info = await stat(fileReal);
  if (!info.isFile() || info.size > 200_000) return null;
  return readFile(fileReal, 'utf8');
}

async function checkImplementationReport(session: Session, args: Record<string, unknown>): Promise<{ ok: true; message: string; report: { artifact: string; classification: ImplementationIssueClassification } } | { ok: false; message: string }> {
  const text = (value: unknown) => (typeof value === 'string' ? value.trim() : '');
  const artifact = text(args.artifact).replace(/\\/g, '/').slice(0, 180);
  const classification = text(args.classification);
  const evidence = text(args.evidence);
  const blockingContract = text(args.blockingContract).replace(/\\/g, '/').slice(0, 180);
  const allowed = new Set<string>(IMPLEMENTATION_ISSUE_CLASSIFICATIONS);
  if (!artifact || !allowed.has(classification) || evidence.length < 24 || evidence.length > 800 || !blockingContract) {
    return { ok: false, message: 'report_implementation_issue needs the missing artifact, a classification, an exact quote from a contract or repository file, and that file path.' };
  }
  const missing = await missingExpectedArtifacts(session);
  if (!missing.includes(artifact)) return { ok: false, message: `report_implementation_issue named ${artifact}, which is not a missing expected artifact.` };
  const contracts = session.completion?.contracts ?? session.ledger.contracts;
  const readable = contracts.includes(blockingContract) || session.manifest.readPaths.some(root => blockingContract === root || blockingContract.startsWith(`${root}/`));
  if (!readable || blockingContract.includes('..') || blockingContract.startsWith('/')) {
    return { ok: false, message: 'report_implementation_issue must quote a task contract or a file inside the read boundary.' };
  }
  const source = await readContainedText(session.root, blockingContract);
  if (!source || !containsQuote(source, evidence)) {
    return { ok: false, message: 'report_implementation_issue evidence is not a quote of the named contract or repository file.' };
  }
  const kind = classification as ImplementationIssueClassification;
  return {
    ok: true,
    report: { artifact, classification: kind },
    message: [
      'IMPLEMENTATION_BLOCKED',
      `artifact: ${artifact}`,
      `classification: ${kind}`,
      `blockingContract: ${blockingContract}`,
      `evidence: ${evidence.slice(0, 400)}`,
      'The task is blocked. This report did not change generated files and does not complete the task.',
    ].join('\n'),
  };
}

function dismissImplementationReports(session: Session, reports: AgentToolCall[], emit: (session: Session, event: AgentEvent) => void, message: string): void {
  for (const report of reports) {
    emit(session, { type: 'TOOL_STARTED', sessionId: session.id, tool: report.name, risk: 'READ' });
    session.messages.push({ role: 'tool', content: JSON.stringify({ ok: false, code: 'REPORT_REJECTED', message }), toolCallId: report.id });
    emit(session, { type: 'TOOL_COMPLETED', sessionId: session.id, tool: report.name, risk: 'READ', status: 'ok' });
  }
}

async function applyImplementationGate(session: Session, input: {
  readyBefore: boolean;
  mutated: boolean;
  reports: AgentToolCall[];
  emit: (session: Session, event: AgentEvent) => void;
}): Promise<{ verified: boolean; finished: AgentRunResult | null }> {
  const expected = session.completion?.expectedArtifacts ?? [];
  if (session.phase !== 'implementing' || !expected.length) {
    dismissImplementationReports(session, input.reports, input.emit, 'report_implementation_issue is only available while a required artifact is missing.');
    return { verified: false, finished: null };
  }
  const readyAfter = await expectedArtifactsReady(session);
  if (!input.readyBefore && readyAfter) {
    dismissImplementationReports(session, input.reports, input.emit, 'The missing artifact was created, so the implementation issue was not filed.');
    noteArtifactSetComplete(session);
    session.implementationDecisionPending = false;
    session.implementationNoEditStreak = 0;
    if (verificationNeedsRun(session)) {
      await runOwnedVerification(session, 'automatic');
      return { verified: true, finished: null };
    }
    return { verified: false, finished: null };
  }
  if (input.mutated || readyAfter) {
    dismissImplementationReports(session, input.reports, input.emit, 'A file changed or the artifact set is already complete, so the implementation issue was not filed.');
    if (input.mutated) {
      session.implementationDecisionPending = false;
      session.implementationNoEditStreak = 0;
    }
    return { verified: false, finished: null };
  }
  session.implementationNoEditStreak += 1;
  session.implementationNoEditTurns += 1;
  const report = input.reports[0];
  if (report) {
    input.emit(session, { type: 'TOOL_STARTED', sessionId: session.id, tool: report.name, risk: 'READ' });
    const verdict = await checkImplementationReport(session, report.arguments);
    input.emit(session, { type: 'TOOL_COMPLETED', sessionId: session.id, tool: report.name, risk: 'READ', status: 'ok' });
    if (verdict.ok) {
      session.implementationIssueReports = [...session.implementationIssueReports, verdict.report].slice(-8);
      return { verified: false, finished: finish(session, 'failed', 'IMPLEMENTATION_BLOCKED', verdict.message) };
    }
    session.messages.push({ role: 'tool', content: JSON.stringify({ ok: false, code: 'REPORT_REJECTED', message: verdict.message }), toolCallId: report.id });
    if (session.implementationDecisionPending) {
      return { verified: false, finished: finish(session, 'failed', 'IMPLEMENTATION_DECISION_REQUIRED', verdict.message) };
    }
  }
  if (session.implementationDecisionPending) {
    return { verified: false, finished: finish(session, 'failed', 'IMPLEMENTATION_DECISION_REQUIRED', 'The final implementation decision turn made no edit and filed no evidence-backed implementation issue.') };
  }
  if (session.implementationNoEditStreak >= 2) {
    session.implementationDecisionPending = true;
    session.implementationDecisionCount += 1;
    const message = await implementationDecisionMessage(session);
    session.implementationDecisionMessage = message;
    session.messages.push({ role: 'user', content: message });
  }
  return { verified: false, finished: null };
}

export type CompletionRequirements = {
  expectedArtifacts: string[];
  acceptanceCriteria: string[];
  verificationCommands: string[];
  verificationArgv?: string[][];
  verificationSkipPolicy?: VerificationSkipPolicy;
  verificationPlan?: string[];
  contracts?: string[];
  persistence?: 'postgres' | null;
};

/** Loop that drives one specialist task. Deplai verification stays authoritative in every kind. */
export type SpecialistRuntimeKind = 'legacy' | 'pi';

export type SpecialistRuntimeDeps = {
  model: AgentModel;
  killSwitch?: KillSwitchController;
  sessionLimit?: number;
  compactionBytes?: number;
  outputTokenBudget?: number;
  providerMaxOutputTokens?: number | null;
  completion?: CompletionRequirements;
  onPrompt?: (meta: { sections: PromptSectionReport[]; skills?: SkillPromptReport }) => void;
  onActivity?: (event: RuntimeActivityEvent) => void;
  runtimeStatus?: (manifest: AgentManifest) => RuntimeStatus;
  signal?: AbortSignal;
  resumeExisting?: boolean;
  resumeFailure?: string;
};

export interface SpecialistAgentRuntime {
  readonly runtimeKind: SpecialistRuntimeKind | 'stub';
  createSession(manifest: AgentManifest, project?: ProjectIntelligence): Promise<string>;
  executeTask(sessionId: string, instruction: string): Promise<AgentRunResult>;
  steer(sessionId: string, text: string): Promise<void>;
  followUp(sessionId: string, text: string): Promise<AgentRunResult>;
  cancel(sessionId: string): Promise<void>;
  subscribe(sessionId: string, listener: (event: AgentEvent) => void): () => void;
  compact(sessionId: string): Promise<CompactState>;
  fork(sessionId: string): Promise<string>;
  destroy(sessionId: string): Promise<void>;
  handoff(sessionId: string): Promise<AgentHandoff>;
}

type Session = {
  id: string;
  manifest: AgentManifest;
  project?: ProjectIntelligence;
  root: string;
  baseline: Map<string, string>;
  messages: AgentModelMessage[];
  ledger: CompactState;
  listeners: Set<(event: AgentEvent) => void>;
  abort: AbortController;
  budget: ModelBudgetTracker;
  status: 'idle' | 'running' | 'completed' | 'failed' | 'cancelled' | 'destroyed';
  steerQueue: string[];
  compactionBytes: number;
  retainedBytes: number;
  runtimeStatus: RuntimeStatus;
  outputTokenBudget: number;
  outputDecision: OutputBudgetDecision;
  completion?: CompletionRequirements;
  verification: VerificationRecord[];
  worktreeGeneration: number;
  completionRejectionReasons: string[];
  staleInvalidations: number;
  modelCalls: number;
  inputTokens: number;
  outputTokens: number;
  toolCallCount: number;
  filesRead: string[];
  promptSections: PromptSectionReport[];
  iterationsUsed: number;
  finishReasons: string[];
  lengthTruncations: number;
  completionToolCalls: number;
  completionRejections: number;
  startedAt: number;
  progressCounts: Map<string, number>;
  repeatedActionFingerprints: string[];
  progressObservations: ProgressObservation[];
  compactions: CompactionObservation[];
  cachedTokens: number;
  notify?: (event: RuntimeActivityEvent) => void;
  readRevisions: Map<string, { hash: string; turn: number }>;
  artifactsReadyTurn: number | null;
  lastMaterialTurn: number;
  convergenceNudged: boolean;
  lateTurnNudged: boolean;
  phase: AgentExecutionPhase;
  phaseTransitions: string[];
  automaticVerificationCount: number;
  unverifiedEditTurns: number;
  manualVerificationCount: number;
  verificationFailures: number;
  verificationPasses: number;
  duplicateReadSuppressions: number;
  duplicateGrepSuppressions: number;
  workingSet: WorkingSet;
  turnFirstArtifactComplete: number | null;
  turnFirstVerification: number | null;
  turnCompletion: number | null;
  idleTurns: number;
  finalizingProseTurns: number;
  resumeExisting: boolean;
  resumeFailure: string;
  discovery: Map<string, { hash: string; turn: number; preview: string }>;
  repairEpoch: RepairEpoch | null;
  repairEpochs: RepairEpoch[];
  repairNoEditTurns: number;
  repairDecisionPending: boolean;
  lastFailureMessage: string;
  verificationRuns: VerificationRunRecord[];
  implementationNoEditStreak: number;
  implementationNoEditTurns: number;
  implementationDecisionPending: boolean;
  implementationDecisionCount: number;
  implementationDecisionMessage: string;
  implementationIssueReports: Array<{ artifact: string; classification: string }>;
  missingArtifactsByTurn: Array<{ turn: number; missing: string[] }>;
  artifactSetCompleteAtTurn: number | null;
  artifactSetCompleteGeneration: number | null;
};

const EMPTY_PROJECT: ProjectIntelligence = { repositoryMap: {}, currentArchitecture: '', desiredArchitecture: '', userConstraints: [], runtimeManifest: '', apiMap: [], dbSchemaSummary: '', symbolSummaries: [], recentChanges: [], task: '', acceptance: [], logs: [], fileBodies: {} };

export function createStubAgentRuntime(): SpecialistAgentRuntime {
  const sessions = new Map<string, { manifest: AgentManifest; listeners: Set<(event: AgentEvent) => void>; status: Session['status']; ledger: CompactState }>();
  const emit = (session: { listeners: Set<(event: AgentEvent) => void> }, event: AgentEvent) => { for (const listener of session.listeners) listener(event); };
  const requireSession = (id: string) => {
    const session = sessions.get(id);
    if (!session || session.status === 'destroyed') throw new Error('Agent session is not active');
    return session;
  };
  return {
    runtimeKind: 'stub',
    async createSession(manifest) {
      const valid = validateManifest(manifest);
      const id = randomUUID();
      sessions.set(id, { manifest: valid, listeners: new Set(), status: 'idle', ledger: ledgerFrom(valid, valid.taskId) });
      return id;
    },
    async executeTask(sessionId, instruction) {
      const session = requireSession(sessionId);
      session.status = 'running';
      emit(session, { type: 'AGENT_STARTED', sessionId, taskId: session.manifest.taskId });
      emit(session, { type: 'MESSAGE_DELTA', sessionId, text: 'Stub runtime acknowledged the task without a provider call.' });
      session.ledger.objective = instruction;
      session.ledger.next_step = instruction;
      session.status = 'completed';
      emit(session, { type: 'AGENT_COMPLETED', sessionId, text: 'acknowledged' });
      return { status: 'completed', text: 'acknowledged' };
    },
    async steer(sessionId, text) {
      const session = requireSession(sessionId);
      if (!text || text.length > 4000) throw new Error('Invalid steer message');
      session.ledger.next_step = text;
    },
    async followUp(sessionId, text) { return this.executeTask(sessionId, text); },
    async cancel(sessionId) {
      const session = requireSession(sessionId);
      session.status = 'cancelled';
      emit(session, { type: 'AGENT_CANCELLED', sessionId });
    },
    subscribe(sessionId, listener) {
      const session = requireSession(sessionId);
      session.listeners.add(listener);
      return () => session.listeners.delete(listener);
    },
    async compact(sessionId) { return validateCompact(requireSession(sessionId).ledger); },
    async fork(sessionId) {
      const session = requireSession(sessionId);
      const id = randomUUID();
      sessions.set(id, { manifest: { ...session.manifest, taskId: `${session.manifest.taskId}-fork`.slice(0, 80) }, listeners: new Set(), status: 'idle', ledger: { ...session.ledger, files_changed: [...session.ledger.files_changed], tests_run: [...session.ledger.tests_run] } });
      return id;
    },
    async destroy(sessionId) {
      const session = requireSession(sessionId);
      session.status = 'destroyed';
    },
    async handoff(sessionId) {
      const session = requireSession(sessionId);
      return createHandoff({ sessionId, role: session.manifest.role, skills: session.manifest.skills, readPaths: session.manifest.readPaths, writePaths: session.manifest.writePaths, compact: session.ledger });
    },
  };
}

export function createLegacyAgentRuntime(deps: SpecialistRuntimeDeps): SpecialistAgentRuntime {
  const sessions = new Map<string, Session>();
  const limit = deps.sessionLimit ?? 4;
  const emit = (session: Session, event: AgentEvent) => { for (const listener of session.listeners) listener(event); };
  const requireSession = (id: string) => {
    const session = sessions.get(id);
    if (!session || session.status === 'destroyed') throw new Error('Agent session is not active');
    return session;
  };
  const runtime: SpecialistAgentRuntime = {
    runtimeKind: 'legacy',
    async createSession(manifest, project) {
      const active = [...sessions.values()].filter(session => session.status !== 'destroyed').length;
      if (active >= limit) throw new GovernanceError('CONCURRENT_AGENTS_EXCEEDED', 'Agent session limit reached');
      const valid = validateManifest(manifest);
      const root = await openWorktree(valid.worktreeRoot);
      const id = randomUUID();
      const session: Session = {
        id, manifest: { ...valid, worktreeRoot: root }, project, root, baseline: await snapshotWorktree(root), messages: [],
        ledger: ledgerFrom(valid, project?.task || valid.taskId, project, deps.completion), listeners: new Set(), abort: new AbortController(),
        budget: new ModelBudgetTracker({ taskId: valid.taskId, maxTokens: valid.tokenBudget, maxToolCalls: valid.toolBudget }),
        status: 'idle', steerQueue: [], compactionBytes: deps.compactionBytes ?? 24_000, retainedBytes: 0,
        runtimeStatus: deps.runtimeStatus?.(valid) ?? { revision: valid.revision, services: [] },
        outputTokenBudget: deps.outputTokenBudget ?? 4096,
        outputDecision: resolveOutputBudget({
          taskRequested: deps.outputTokenBudget,
          providerMax: deps.providerMaxOutputTokens,
          unknownProviderPolicy: 'defer',
        }),
        completion: deps.completion,
        verification: buildVerificationRecords(deps.completion),
        worktreeGeneration: 0,
        completionRejectionReasons: [],
        staleInvalidations: 0,
        modelCalls: 0, inputTokens: 0, outputTokens: 0, toolCallCount: 0, filesRead: [], promptSections: [],
        iterationsUsed: 0, finishReasons: [], lengthTruncations: 0, completionToolCalls: 0, completionRejections: 0, startedAt: Date.now(),
        progressCounts: new Map(), repeatedActionFingerprints: [], progressObservations: [], compactions: [], cachedTokens: 0,
        notify: deps.onActivity,
        readRevisions: new Map(), artifactsReadyTurn: null, lastMaterialTurn: 0, convergenceNudged: false, lateTurnNudged: false,
        phase: 'implementing', phaseTransitions: ['implementing'], automaticVerificationCount: 0, unverifiedEditTurns: 0, manualVerificationCount: 0,
        verificationFailures: 0, verificationPasses: 0, duplicateReadSuppressions: 0, duplicateGrepSuppressions: 0,
        workingSet: emptyWorkingSet(), turnFirstArtifactComplete: null, turnFirstVerification: null, turnCompletion: null,
        idleTurns: 0, finalizingProseTurns: 0, resumeExisting: Boolean(deps.resumeExisting), resumeFailure: deps.resumeFailure ?? '',
        discovery: new Map(), repairEpoch: null, repairEpochs: [], repairNoEditTurns: 0, repairDecisionPending: false, lastFailureMessage: '', verificationRuns: [],
        implementationNoEditStreak: 0, implementationNoEditTurns: 0, implementationDecisionPending: false, implementationDecisionCount: 0, implementationDecisionMessage: '',
        implementationIssueReports: [], missingArtifactsByTurn: [], artifactSetCompleteAtTurn: null, artifactSetCompleteGeneration: null,
      };
      sessions.set(id, session);
      deps.killSwitch?.registerTask(valid.scope, id, session.abort);
      return id;
    },
    async executeTask(sessionId, instruction) {
      const session = requireSession(sessionId);
      if (session.status === 'running') throw new Error('Agent session is already running');
      session.status = 'running';
      session.abort = new AbortController();
      linkExternalAbort(deps.signal, session.abort);
      deps.killSwitch?.registerTask(session.manifest.scope, sessionId, session.abort);
      if (session.iterationsUsed === 0) session.ledger.objective = instruction;
      session.ledger.next_step = 'Continue the task.';
      const context = renderContext(selectContext({ ...EMPTY_PROJECT, ...session.project, task: instruction }, session.manifest.readPaths));
      session.messages.push({ role: 'user', content: instruction });
      emit(session, { type: 'AGENT_STARTED', sessionId, taskId: session.manifest.taskId });
      const started = Date.now();
      session.startedAt = started;
      try {
        if (session.iterationsUsed > 0 && session.phase === 'finalizing') enterPhase(session, 'implementing');
        if (session.resumeExisting && session.iterationsUsed === 0) await beginFromExistingWork(session);
        // One iteration is one model turn. Tool calls in that turn use the tool
        // budget and do not each become another iteration.
        for (let iteration = 0; iteration < session.manifest.maxIterations; iteration += 1) {
          if (session.abort.signal.aborted || deps.killSwitch?.isTaskCancelled(sessionId)) return finish(session, 'cancelled', 'AGENT_CANCELLED', 'cancelled');
          if (Date.now() - started > session.manifest.timeoutMs) return finish(session, 'failed', 'TIMEOUT', 'Agent timed out');
          while (session.steerQueue.length) session.messages.push({ role: 'user', content: session.steerQueue.shift()! });
          await publishWorkingSet(session);
          await noteMissingArtifacts(session);
          if (JSON.stringify(session.messages).length > session.compactionBytes + session.retainedBytes) {
            const before = JSON.stringify(session.messages).length;
            const missing = session.missingArtifactsByTurn.at(-1)?.missing ?? [];
            const retainReads = session.phase === 'implementing' && missing.length > 0;
            if (retainReads) session.ledger.next_step = `Write the missing artifacts: ${missing.join(', ')}. Do not reread contracts already summarized in the objective.`;
            session.messages = [{ role: 'user', content: renderCompact(session.ledger) }];
            // A missing-artifact implementation still has those contracts in the objective.
            // Keeping discovery makes a repeated contract read ALREADY_INSPECTED instead of another full read.
            // Contract files are immutable for this task and summarized in its objective.
            // Keep their read fingerprints across compaction so rotating reads of the
            // same three contracts cannot consume the whole model budget.
            // Source reads may refresh because the model can edit those files.
            if (!retainReads) {
              for (const key of session.discovery.keys()) {
                if (!key.includes('|.deplai/contracts/')) session.discovery.delete(key);
              }
            }
            // Dropping the body of a file the task must edit makes the model reread it every turn.
            const retained = retainReads ? '' : await retainedArtifactMessage(session);
            session.retainedBytes = retained.length;
            if (retained) session.messages.push({ role: 'user', content: retained });
            if (session.phase === 'repairing' && session.lastFailureMessage) session.messages.push({ role: 'user', content: session.lastFailureMessage });
            if (session.implementationDecisionPending && session.implementationDecisionMessage) session.messages.push({ role: 'user', content: session.implementationDecisionMessage });
            if (retainReads) {
              session.messages.push({
                role: 'user',
                content: `Missing artifacts: ${missing.join(', ')}. Write them on this turn. Contract rules remain in the objective. A repeated read of an unchanged contract does not create these files.`,
              });
            }
            session.compactions.push({ turn: session.iterationsUsed, before, after: session.messages[0]?.content.length ?? 0, ledgerVersion: session.ledger.files_changed.length });
          }
          if (await verificationDue(session)) await runOwnedVerification(session, 'automatic');
          session.budget.assertWithinBudget();
          const remaining = Math.max(1, session.manifest.timeoutMs - (Date.now() - started));
          let timedOut = false;
          const timer = setTimeout(() => { timedOut = true; session.abort.abort(); }, remaining);
          let turn;
          try {
            const skillQuery = skillQueryFor(session);
            const skillReport = session.manifest.skills.length ? await skillPromptReport(session.manifest.skills, 20_000, skillQuery) : undefined;
            const prompt = composeSystemPrompt({
              role: session.manifest.role,
              tools: toolsForPhase(session.phase, session.manifest.allowedTools),
              readPaths: session.manifest.readPaths,
              writePaths: session.manifest.writePaths,
              task: session.ledger.objective,
              acceptance: session.ledger.acceptance,
              constraints: session.ledger.build_constraints.length ? session.ledger.build_constraints : session.ledger.user_constraints,
              architecture: session.project?.desiredArchitecture || session.ledger.architectural_decisions.join('\n'),
              skills: skillReport?.text ?? '',
              verification: session.project?.verificationCommands ?? [],
              repositoryContext: context,
              history: session.ledger.implementation_state,
              taskState: await taskStateFor(session),
            });
            session.promptSections = prompt.sections;
            deps.onPrompt?.({ sections: prompt.sections, skills: skillReport });
            session.notify?.({ kind: 'model', phase: session.phase });
            turn = await deps.model.complete({
              model: session.manifest.model,
              messages: [{ role: 'system', content: prompt.text }, ...session.messages],
              signal: session.abort.signal,
              timeoutMs: remaining,
              maxTokens: session.outputDecision.effectiveOutputTokens,
              tools: toolDefinitions(session),
              onDelta: text => emit(session, { type: 'MESSAGE_DELTA', sessionId, text }),
              onAttempt: (attempt, limit) => { if (attempt > 1) session.notify?.({ kind: 'retry', attempt, attemptLimit: limit }); },
            });
            session.notify?.({ kind: 'model_done' });
          } catch (error) {
            if (timedOut) return finish(session, 'failed', 'TIMEOUT', 'Agent timed out');
            throw error;
          } finally { clearTimeout(timer); }
          if (timedOut) return finish(session, 'failed', 'TIMEOUT', 'Agent timed out');
          session.iterationsUsed += 1;
          session.modelCalls += 1;
          session.inputTokens += turn.usage.inputTokens;
          session.outputTokens += turn.usage.outputTokens;
          session.cachedTokens += turn.usage.cachedTokens ?? 0;
          session.toolCallCount += turn.toolCalls.length;
          session.budget.recordInvocation({ model: session.manifest.model, input_tokens: turn.usage.inputTokens, output_tokens: turn.usage.outputTokens, cached_tokens: turn.usage.cachedTokens, latency_ms: 0, task_id: session.manifest.taskId, tool_call_count: turn.toolCalls.length, timestamp: Date.now() });
          const normalized = normalizeFinishReason(turn.finishReason);
          const observedReason = (normalized === 'stop' || normalized === 'unknown') && turn.toolCalls.length
            ? 'tool_calls'
            : normalized === 'unknown' ? 'stop' : normalized;
          session.finishReasons.push(observedReason);
          if (session.budget.totalTokens > session.manifest.tokenBudget) return finish(session, 'failed', 'TOKEN_BUDGET_EXCEEDED', 'Agent token budget exhausted');
          if (turn.toolCalls.length && session.budget.totalToolCalls > session.manifest.toolBudget) return finish(session, 'failed', 'TOOL_CALL_LIMIT_EXCEEDED', 'Agent tool budget exhausted');
          if (observedReason === 'content_filter') return finish(session, 'failed', 'CONTENT_FILTER', 'Model output was stopped by a content filter');
          if (observedReason === 'error') return finish(session, 'failed', 'MODEL_ERROR', turn.text || 'Model provider failed');
          const truncated = observedReason === 'length';
          if (truncated) session.lengthTruncations += 1;
          if (turn.text) session.messages.push({ role: 'assistant', content: turn.text });
          const workCalls = turn.toolCalls.filter(call => call.name !== 'complete_task' && call.name !== 'verify_task' && call.name !== REPORT_VERIFICATION_ISSUE && call.name !== REPORT_IMPLEMENTATION_ISSUE);
          const verifyCalls = truncated ? [] : turn.toolCalls.filter(call => call.name === 'verify_task');
          const completionCalls = truncated ? [] : turn.toolCalls.filter(call => call.name === 'complete_task');
          const reportCalls = truncated ? [] : turn.toolCalls.filter(call => call.name === REPORT_VERIFICATION_ISSUE);
          const implementationReports = truncated ? [] : turn.toolCalls.filter(call => call.name === REPORT_IMPLEMENTATION_ISSUE);
          let mutated = false;
          let verifyNow = false;
          const changedPaths: string[] = [];
          const readyBeforeTurn = await expectedArtifactsReady(session);
          for (const call of workCalls) {
            const progress = await runToolCall(session, call, emit);
            if (progress === 'changed') {
              mutated = true;
              const target = toolTarget(call.arguments);
              if (target) changedPaths.push(target);
            }
            if (progress === 'verify') verifyNow = true;
            if (progress === 'stop') return finish(session, 'failed', 'AGENT_NON_PROGRESS', 'Repeated the same action without changing the task.');
          }
          if (mutated) session.idleTurns = 0;
          else if (await expectedArtifactsReady(session)) session.idleTurns += 1;
          if (mutated && readyBeforeTurn && session.phase === 'implementing') session.unverifiedEditTurns += 1;
          const implementation = await applyImplementationGate(session, { readyBefore: readyBeforeTurn, mutated, reports: implementationReports, emit });
          if (implementation.finished) return implementation.finished;
          const verifiedThisTurn = implementation.verified;
          if (session.phase === 'repairing' && !verifiedThisTurn) noteRepairTurn(session, changedPaths);
          if (session.phase === 'repairing' && !verifiedThisTurn && mutated) {
            session.repairNoEditTurns = 0;
            session.repairDecisionPending = false;
          } else if (session.phase === 'repairing' && !verifiedThisTurn) {
            session.repairNoEditTurns += 1;
            const report = reportCalls[0];
            if (report) {
              emit(session, { type: 'TOOL_STARTED', sessionId, tool: report.name, risk: 'READ' });
              const verdict = checkVerificationReport(session, report.arguments);
              emit(session, { type: 'TOOL_COMPLETED', sessionId, tool: report.name, risk: 'READ', status: 'ok' });
              if (verdict.ok || session.repairDecisionPending) return finish(session, 'failed', verdict.ok ? VERIFICATION_EVIDENCE_INVALID : 'REPAIR_DECISION_REQUIRED', verdict.message);
              session.messages.push({ role: 'tool', content: JSON.stringify({ ok: false, code: 'REPORT_REJECTED', message: verdict.message }), toolCallId: report.id });
            }
            const legacyReport = completionCalls.some(call => reportsInvalidEvidence(call.arguments));
            if (legacyReport && (session.repairDecisionPending || session.repairNoEditTurns >= 2)) {
              session.completionToolCalls += 1;
              return finish(session, 'failed', VERIFICATION_EVIDENCE_INVALID, 'The specialist reported the current verification evidence as invalid. Generated files were not changed.');
            }
            if (session.repairDecisionPending) {
              return finish(session, 'failed', 'REPAIR_DECISION_REQUIRED', 'The final repair decision turn made no edit and filed no verifier report.');
            }
            if (session.repairNoEditTurns >= 2) {
              session.repairDecisionPending = true;
              session.discovery.clear();
              session.messages.push({ role: 'user', content: await repairDecisionMessage(session) });
            } else if (workCalls.length) session.messages.push({ role: 'user', content: REPAIR_BATCH_UNCHANGED });
          }
          // One repair model turn is one batch. Verify a material edit before the next model turn.
          // An artifact-set completion in this same turn was already verified.
          if (session.phase === 'repairing' && mutated && !verifiedThisTurn) await runOwnedVerification(session, 'automatic');
          else if (verifyNow && !verifiedThisTurn) await runOwnedVerification(session, 'automatic');
          if (truncated) {
            for (const call of turn.toolCalls.filter(call => call.name === 'complete_task')) {
              session.completionToolCalls += 1;
              session.completionRejections += 1;
              session.completionRejectionReasons.push('truncated_completion');
              session.messages.push({
                role: 'tool',
                content: JSON.stringify({ ok: false, code: 'COMPLETION_REJECTED', message: 'The completion call was cut off by the output limit. Continue the task and call complete_task again after the work is finished.' }),
                toolCallId: call.id,
              });
            }
            session.messages.push({ role: 'user', content: LENGTH_CONTINUATION_MESSAGE });
            continue;
          }
          for (const call of verifyCalls) {
            const progress = await runVerifyCall(session, call, emit);
            if (progress === 'stop') return finish(session, 'failed', 'AGENT_NON_PROGRESS', 'Repeated the same action without changing the task.');
          }
          let completionSummary: string | null = null;
          for (const call of completionCalls) {
            session.completionToolCalls += 1;
            emit(session, { type: 'TOOL_STARTED', sessionId, tool: call.name, risk: 'READ' });
            const verdict = await evaluateCompletion(session, call.arguments);
            if (verdict.ok) {
              completionSummary = verdict.summary;
              session.turnCompletion = session.iterationsUsed;
              emit(session, { type: 'TOOL_COMPLETED', sessionId, tool: call.name, risk: 'READ', status: 'ok' });
            } else {
              session.completionRejections += 1;
              session.completionRejectionReasons.push(verdict.reason);
              session.messages.push({ role: 'tool', content: JSON.stringify(verdict.body), toolCallId: call.id });
              emit(session, { type: 'TOOL_COMPLETED', sessionId, tool: call.name, risk: 'READ', status: 'ok' });
              const progress = await applyProgress(session, call.name, call.arguments, verdict.reason, session.worktreeGeneration, false);
              if (progress === 'verify') await runOwnedVerification(session, 'automatic');
              if (progress === 'stop') return finish(session, 'failed', 'AGENT_NON_PROGRESS', 'Repeated the same action without changing the task.');
              if (verdict.terminal) return finish(session, 'failed', verdict.code, verdict.message);
            }
          }
          if (completionSummary) return finish(session, 'completed', 'AGENT_COMPLETED', completionSummary);
          if (!workCalls.length && !completionCalls.length && !verifyCalls.length) {
            session.finalizingProseTurns = session.phase === 'finalizing' ? session.finalizingProseTurns + 1 : 0;
            if (session.phase === 'finalizing' && session.finalizingProseTurns >= FINALIZING_PROSE_LIMIT) {
              return finish(session, 'failed', 'AGENT_NON_PROGRESS', 'Finalizing continued without complete_task.');
            }
            if (!(session.phase === 'repairing' && session.repairNoEditTurns >= 2) && !session.implementationDecisionPending) session.messages.push({ role: 'user', content: COMPLETION_NUDGE_MESSAGE });
          } else session.finalizingProseTurns = 0;
        }
        return finish(session, 'failed', 'ITERATION_LIMIT', 'Agent iteration limit reached');
      } catch (error) {
        const code = (error as { code?: string }).code;
        if (code === 'CANCELLED' || session.abort.signal.aborted) return finish(session, 'cancelled', 'AGENT_CANCELLED', 'cancelled');
        const failure = error instanceof GovernanceError ? error.code : code || 'MODEL_ERROR';
        const message = error instanceof Error && error.message ? error.message : failure;
        return finish(session, 'failed', failure, message.slice(0, 500));
      }
    },
    async steer(sessionId, text) {
      const session = requireSession(sessionId);
      if (typeof text !== 'string' || !text || text.length > 4000) throw new Error('Invalid steer message');
      session.steerQueue.push(text);
      session.ledger.user_constraints = [...session.ledger.user_constraints, text].slice(-12);
      session.ledger.build_constraints = [...session.ledger.build_constraints, text].slice(-12);
    },
    async followUp(sessionId, text) {
      const session = requireSession(sessionId);
      if (session.status === 'running') throw new Error('Agent session is already running');
      return runtime.executeTask(sessionId, text);
    },
    async cancel(sessionId) {
      const session = requireSession(sessionId);
      session.abort.abort();
      deps.killSwitch?.cancelAgentTask(session.manifest.scope.owner_user_id, session.manifest.scope, sessionId);
      if (session.status === 'running') return;
      session.status = 'cancelled';
      emit(session, { type: 'AGENT_CANCELLED', sessionId });
    },
    subscribe(sessionId, listener) {
      const session = requireSession(sessionId);
      session.listeners.add(listener);
      return () => session.listeners.delete(listener);
    },
    async compact(sessionId) {
      const session = requireSession(sessionId);
      const compact = validateCompact(session.ledger);
      session.messages = [{ role: 'user', content: renderCompact(compact) }];
      session.discovery.clear();
      return compact;
    },
    async fork(sessionId) {
      const session = requireSession(sessionId);
      const compact = await runtime.compact(sessionId);
      const forkedManifest = { ...session.manifest, taskId: `${session.manifest.taskId}-fork`.slice(0, 80) };
      const id = await runtime.createSession(forkedManifest, session.project);
      const child = requireSession(id);
      child.ledger = { ...compact, files_changed: [...compact.files_changed], tests_run: [...compact.tests_run], architectural_decisions: [...compact.architectural_decisions], user_constraints: [...compact.user_constraints], unresolved_errors: [...compact.unresolved_errors], acceptance: [...compact.acceptance], active_skills: [...compact.active_skills], build_constraints: [...compact.build_constraints], verification_failures: [...compact.verification_failures], expected_artifacts: [...compact.expected_artifacts], verification_plan: [...compact.verification_plan], contracts: [...compact.contracts] };
      child.messages = [{ role: 'user', content: handoffInstruction(createHandoff({ sessionId, role: session.manifest.role, skills: session.manifest.skills, readPaths: session.manifest.readPaths, writePaths: session.manifest.writePaths, compact })) }];
      child.baseline = new Map(session.baseline);
      return id;
    },
    async destroy(sessionId) {
      const session = requireSession(sessionId);
      session.abort.abort();
      session.status = 'destroyed';
    },
    async handoff(sessionId) {
      const session = requireSession(sessionId);
      return createHandoff({ sessionId, role: session.manifest.role, skills: session.manifest.skills, readPaths: session.manifest.readPaths, writePaths: session.manifest.writePaths, compact: await runtime.compact(sessionId) });
    },
  };
  return runtime;
}

export async function resumeFromHandoff(runtime: SpecialistAgentRuntime, manifest: AgentManifest, handoff: AgentHandoff): Promise<AgentRunResult> {
  if (handoff.schema_version !== 1 || handoff.revision !== manifest.revision) throw new Error('Handoff does not match the session revision');
  if (handoff.read_paths.some(path => !manifest.readPaths.includes(path)) || handoff.write_paths.some(path => !manifest.writePaths.includes(path))) throw new Error('Handoff cannot widen agent permissions');
  const skills = manifest.skills.length ? [...manifest.skills] : [...handoff.skills];
  const id = await runtime.createSession({ ...manifest, skills });
  return runtime.executeTask(id, handoffInstruction(handoff, skills));
}

export function assertProductionRuntime(runtime: SpecialistAgentRuntime): void {
  if (runtime.runtimeKind !== 'legacy' && runtime.runtimeKind !== 'pi') throw new Error('Production builds cannot use the stub agent runtime');
}

/** `DEPLAI_AGENT_RUNTIME_PI_SPECIALISTS` narrows `pi` to the listed specialists; the rest stay on legacy. */
export function resolveSpecialistRuntimeKind(env: Record<string, string | undefined> = process.env, specialist?: string): SpecialistRuntimeKind {
  const raw = (env.DEPLAI_AGENT_RUNTIME ?? '').trim().toLowerCase();
  if (!raw || raw === 'legacy') return 'legacy';
  if (raw !== 'pi') throw Object.assign(new Error('DEPLAI_AGENT_RUNTIME must be legacy or pi.'), { code: 'AGENT_RUNTIME_INVALID' });
  const listed = (env.DEPLAI_AGENT_RUNTIME_PI_SPECIALISTS ?? '').split(',').map(item => item.trim().toLowerCase()).filter(Boolean);
  if (listed.some(item => !/^[a-z][a-z-]{1,39}$/.test(item))) {
    throw Object.assign(new Error('DEPLAI_AGENT_RUNTIME_PI_SPECIALISTS must list specialist ids.'), { code: 'AGENT_RUNTIME_INVALID' });
  }
  return !listed.length || (specialist !== undefined && listed.includes(specialist)) ? 'pi' : 'legacy';
}

function linkExternalAbort(signal: AbortSignal | undefined, abort: AbortController) {
  if (!signal) return;
  const stop = () => { if (!abort.signal.aborted) abort.abort(); };
  if (signal.aborted) stop();
  else signal.addEventListener('abort', stop, { once: true });
}

export function createProductionAgentRuntime(deps: Omit<SpecialistRuntimeDeps, 'model'> & { model?: AgentModel | null; runtimeKind?: SpecialistRuntimeKind }): SpecialistAgentRuntime {
  if (!deps.model) throw new Error('Production build requires the skill-capable agent runtime');
  const { runtimeKind, ...rest } = deps;
  const kind = runtimeKind ?? resolveSpecialistRuntimeKind();
  const runtime = kind === 'pi'
    ? createPiSpecialistRuntime({ ...rest, model: deps.model })
    : createLegacyAgentRuntime({ ...rest, model: deps.model });
  assertProductionRuntime(runtime);
  return runtime;
}

function finish(session: Session, status: 'completed' | 'failed' | 'cancelled', code: string, text: string): AgentRunResult {
  session.status = status;
  if (status === 'completed' && session.phaseTransitions.at(-1) !== 'completed') session.phaseTransitions.push('completed');
  session.ledger.next_step = status === 'completed' ? 'await next instruction' : session.ledger.next_step;
  const event: AgentEvent = status === 'completed' ? { type: 'AGENT_COMPLETED', sessionId: session.id, text } : status === 'cancelled' ? { type: 'AGENT_CANCELLED', sessionId: session.id } : { type: 'AGENT_FAILED', sessionId: session.id, code };
  for (const listener of session.listeners) listener(event);
  const totalTokens = session.inputTokens + session.outputTokens;
  const budget: AgentBudgetTrace = {
    requestedOutputTokens: session.outputDecision.requestedOutputTokens,
    providerMaxOutputTokens: session.outputDecision.providerMaxOutputTokens,
    internalMaxOutputTokens: session.outputDecision.internalMaxOutputTokens,
    effectiveOutputTokens: session.outputDecision.effectiveOutputTokens,
    capSource: session.outputDecision.capSource,
    maxIterations: session.manifest.maxIterations,
    iterationsUsed: session.iterationsUsed,
    toolBudget: session.manifest.toolBudget,
    toolCallsUsed: session.toolCallCount,
    taskTokenBudget: session.manifest.tokenBudget,
    inputTokens: session.inputTokens,
    outputTokens: session.outputTokens,
    totalTokens,
    remainingTokens: Math.max(0, session.manifest.tokenBudget - totalTokens),
    timeoutMs: session.manifest.timeoutMs,
    durationMs: Math.max(0, Date.now() - session.startedAt),
    finishReasonsSeen: [...session.finishReasons],
    lengthTruncations: session.lengthTruncations,
    completionToolCalls: session.completionToolCalls,
    completionRejections: session.completionRejections,
  };
  return {
    status,
    text,
    code: status === 'completed' ? undefined : code,
    verification: verificationTrace(session.verification),
    completionRejectionReasons: [...session.completionRejectionReasons],
    staleInvalidations: session.staleInvalidations,
    repeatedActionFingerprints: [...session.repeatedActionFingerprints],
    progressObservations: session.progressObservations.slice(-40),
    compactions: [...session.compactions],
    lifecycle: lifecycleTrace(session),
    usage: {
      modelCalls: session.modelCalls,
      inputTokens: session.inputTokens,
      outputTokens: session.outputTokens,
      cachedTokens: session.cachedTokens,
      toolCalls: session.toolCallCount,
      filesRead: [...session.filesRead],
      filesChanged: [...session.ledger.files_changed],
    },
    budget,
  };
}

function skillQueryFor(session: Session): SkillSelectionQuery {
  const architecture = [session.project?.currentArchitecture, session.project?.desiredArchitecture].filter((item): item is string => Boolean(item));
  return {
    objective: session.ledger.objective,
    specialist: session.manifest.role,
    architecture: [...new Set(architecture)].join('\n'),
    failure: [...session.ledger.verification_failures, ...session.ledger.unresolved_errors].join('\n'),
    acceptance: session.ledger.acceptance,
  };
}

async function taskStateFor(session: Session): Promise<string> {
  const remaining = Math.max(0, session.manifest.maxIterations - session.iterationsUsed);
  await publishWorkingSet(session);
  return renderTaskState({
    expectedArtifacts: session.completion?.expectedArtifacts ?? session.ledger.expected_artifacts,
    acceptanceCriteria: session.completion?.acceptanceCriteria ?? session.ledger.acceptance,
    verification: session.verification,
    filesChanged: session.ledger.files_changed,
    contracts: session.completion?.contracts ?? session.ledger.contracts,
    verificationPlan: session.completion?.verificationPlan ?? session.ledger.verification_plan,
    remainingIterations: remaining,
    toolCallsUsed: session.toolCallCount,
    toolBudget: session.manifest.toolBudget,
    timeoutMs: session.manifest.timeoutMs,
    completionRequested: session.completionToolCalls > 0,
    root: session.root,
    checkpoint: false,
    lateTurn: false,
    phase: session.phase,
    phaseTransitions: session.phaseTransitions,
    workingSet: renderWorkingSet(session.workingSet),
    nextAction: session.workingSet.nextLifecycleAction,
  });
}

async function expectedArtifactsReady(session: Session): Promise<boolean> {
  const expected = session.completion?.expectedArtifacts ?? [];
  if (!expected.length) return session.resumeExisting && session.worktreeGeneration > 0;
  for (const relative of expected) {
    if (!(await artifactExists(session.root, relative))) return false;
  }
  return true;
}

async function missingExpectedArtifacts(session: Session): Promise<string[]> {
  const expected = session.completion?.expectedArtifacts ?? [];
  const missing: string[] = [];
  for (const relative of expected) {
    if (!(await artifactExists(session.root, relative))) missing.push(relative);
  }
  return missing;
}

function noteArtifactSetComplete(session: Session): void {
  if (!(session.completion?.expectedArtifacts.length) || session.artifactSetCompleteAtTurn != null) return;
  session.artifactSetCompleteAtTurn = session.iterationsUsed;
  session.artifactSetCompleteGeneration = session.worktreeGeneration;
  if (session.turnFirstArtifactComplete == null) session.turnFirstArtifactComplete = session.iterationsUsed;
}

async function noteMissingArtifacts(session: Session): Promise<void> {
  const expected = session.completion?.expectedArtifacts ?? [];
  if (session.phase !== 'implementing' || !expected.length) return;
  session.missingArtifactsByTurn.push({ turn: session.iterationsUsed + 1, missing: await missingExpectedArtifacts(session) });
  if (session.missingArtifactsByTurn.length > 24) session.missingArtifactsByTurn.splice(0, session.missingArtifactsByTurn.length - 24);
}

function verificationNeedsRun(session: Session): boolean {
  if (!session.verification.length) return false;
  const reason = verificationBlockReason(session.verification, worktreeRevision(session.worktreeGeneration));
  return reason === 'pending' || reason === 'stale';
}

function ledgerFrom(manifest: AgentManifest, objective: string, project?: ProjectIntelligence, completion?: CompletionRequirements): CompactState {
  return {
    schema_version: 1,
    objective,
    architectural_decisions: project?.desiredArchitecture ? [project.desiredArchitecture] : [],
    user_constraints: project?.userConstraints ? [...project.userConstraints] : [],
    files_changed: [],
    tests_run: [],
    unresolved_errors: [],
    active_revision: manifest.revision,
    runtime_status: project?.runtimeManifest || 'not observed',
    next_step: objective,
    acceptance: project?.acceptance ? [...project.acceptance] : [],
    active_skills: [...manifest.skills],
    build_constraints: project?.userConstraints ? [...project.userConstraints] : [],
    implementation_state: project?.recentChanges?.length ? project.recentChanges.join('; ') : 'no edits yet',
    verification_failures: [],
    expected_artifacts: [...(completion?.expectedArtifacts ?? [])],
    verification_plan: [...(completion?.verificationPlan ?? [])],
    contracts: [...(completion?.contracts ?? [])],
    completion_protocol: 'verify_task, then complete_task',
    specialist_phase: 'implementing',
    working_set: '',
  };
}

function toolDefinitions(session: Session): ChatTool[] {
  const schemas = TOOL_SCHEMAS;
  const verify: ChatTool = {
    name: 'verify_task',
    description: 'Run this task\'s required verification commands and return the result. Does not modify files and does not finish the task. Call it after implementation, then repair failures and call it again. Call complete_task only after verification passes.',
    parameters: { type: 'object', properties: {} },
  };
  const completion: ChatTool = {
    name: 'complete_task',
    description: 'Signal that this task is finished. Does not modify files. The runtime accepts it only when required artifacts exist and required verification has actually run and passed. verify_task does not finish the task. Pending verification is not a pass.',
    parameters: {
      type: 'object',
      properties: {
        summary: { type: 'string' },
        verificationEvidence: { type: 'array', items: { type: 'string' } },
      },
      required: ['summary', 'verificationEvidence'],
    },
  };
  const names = toolsForPhase(session.phase, session.manifest.allowedTools) as AgentToolName[];
  if (session.implementationDecisionPending) {
    const report: ChatTool = {
      name: REPORT_IMPLEMENTATION_ISSUE,
      description: 'Report that a missing expected artifact cannot be created. Quote a task contract or repository file exactly. This blocks the task and does not complete it.',
      parameters: {
        type: 'object',
        properties: {
          artifact: { type: 'string', description: 'Missing expected artifact path.' },
          classification: { type: 'string', description: 'contract-insufficient, architecture-contradiction, required-input-missing, unsupported-runtime, or other-evidence-backed.' },
          evidence: { type: 'string', description: 'Exact quote from the named contract or repository file.' },
          blockingContract: { type: 'string', description: 'Path of the file that contains the quote.' },
        },
        required: ['artifact', 'classification', 'evidence', 'blockingContract'],
      },
    };
    return [...names.filter(tool => DECISION_TOOLS.has(tool)).map(tool => schemas[tool]), report];
  }
  if (session.repairDecisionPending) {
    const report: ChatTool = {
      name: REPORT_VERIFICATION_ISSUE,
      description: 'Report that the verifier, not the generated code, is wrong. Quote the failing verifier output exactly. This stops repair without changing generated files.',
      parameters: {
        type: 'object',
        properties: {
          runner: { type: 'string', description: 'Failing runner, for example pytest or postgres-api.' },
          evidence: { type: 'string', description: 'Exact quote from that runner\'s current output.' },
          reason: { type: 'string', description: 'Why this output is not a defect in the generated code.' },
        },
        required: ['runner', 'evidence', 'reason'],
      },
    };
    return [...names.filter(tool => DECISION_TOOLS.has(tool)).map(tool => schemas[tool]), report];
  }
  const visible = names.map(tool => schemas[tool]);
  if (session.phase === 'finalizing') return [...visible, completion];
  return [...visible, verify, completion];
}

async function runToolCall(session: Session, call: AgentToolCall, emit: (session: Session, event: AgentEvent) => void): Promise<ProgressDecision> {
  const target = toolTarget(call.arguments);
  session.notify?.({ kind: 'tool', tool: call.name, target, phase: session.phase });
  emit(session, { type: 'TOOL_STARTED', sessionId: session.id, tool: call.name, risk: call.name === 'shell' ? 'DESTRUCTIVE' : 'READ' });
  const generation = session.worktreeGeneration;
  const decisionLabel = session.repairDecisionPending ? 'the final repair decision turn' : session.implementationDecisionPending ? 'the final implementation decision turn' : '';
  const decisionDenied = Boolean(decisionLabel) && !DECISION_TOOLS.has(call.name);
  if (decisionDenied || !phaseAllowsTool(session.phase, call.name, session.manifest.allowedTools)) {
    const content = JSON.stringify({ ok: false, code: 'READ_DENIED', message: `DENIED_BY_POLICY ${call.name} is not available during ${decisionLabel || session.phase}` });
    session.messages.push({ role: 'tool', content, toolCallId: call.id });
    emit(session, { type: 'TOOL_COMPLETED', sessionId: session.id, tool: call.name, risk: 'READ', status: 'DENIED_BY_POLICY' });
    return applyProgress(session, call.name, call.arguments, 'READ_DENIED', generation, false);
  }
  try {
    const result = await executeTool(phaseManifest(session), session.root, session.baseline, call.name, call.arguments, session.abort.signal, () => session.runtimeStatus);
    if (result.changed) {
      session.ledger.files_changed = [...new Set([...session.ledger.files_changed, result.changed])];
      session.ledger.implementation_state = session.ledger.files_changed.join(', ');
      session.lastMaterialTurn = session.iterationsUsed;
      session.idleTurns = 0;
      session.worktreeGeneration += 1;
      session.staleInvalidations += syncVerificationFreshness(session.verification, worktreeRevision(session.worktreeGeneration));
      emit(session, { type: 'FILE_CHANGED', sessionId: session.id, path: result.changed });
      session.notify?.({ kind: 'file', tool: call.name, target: result.changed, phase: session.phase });
      await rememberChangedFile(session, result.changed);
    }
    if ((call.name === 'read' || call.name === 'grep' || call.name === 'find' || call.name === 'list') && typeof call.arguments.path === 'string' && call.arguments.path) {
      session.filesRead = [...new Set([...session.filesRead, call.arguments.path])];
    }
    if (result.test) {
      session.ledger.tests_run = [...session.ledger.tests_run, result.test].slice(-20);
      const failure = `${result.test.command} failed`;
      if (result.test.status === 'failed') {
        session.ledger.unresolved_errors = [...session.ledger.unresolved_errors, failure].slice(-20);
      } else {
        session.ledger.unresolved_errors = session.ledger.unresolved_errors.filter(item => item !== failure);
      }
      session.ledger.verification_failures = [...session.ledger.unresolved_errors];
    }
    if (call.name === 'runtime_status') session.ledger.runtime_status = result.text.slice(0, 500);
    const discovery = shapeDiscovery(session, call.name, call.arguments, result.text);
    if (discovery?.suppressed && call.name === 'read') session.duplicateReadSuppressions += 1;
    if (discovery?.suppressed && call.name === 'grep') session.duplicateGrepSuppressions += 1;
    if (call.name === 'read' && !discovery?.suppressed && target) rememberSource(session, target, result.text, 'read');
    const text = discovery?.text ?? result.text;
    session.messages.push({ role: 'tool', content: text, toolCallId: call.id });
    emit(session, { type: 'TOOL_COMPLETED', sessionId: session.id, tool: call.name, risk: result.risk, status: 'ok' });
    const decision = await applyProgress(session, call.name, call.arguments, discovery ? `discovery:${discovery.hash}` : 'ok', generation, Boolean(result.changed), discovery?.hash);
    return result.changed ? 'changed' : decision;
  } catch (error) {
    if (session.abort.signal.aborted) throw error;
    const policy = error instanceof AgentPolicyError;
    const content = recoverableToolResult(error);
    session.messages.push({ role: 'tool', content, toolCallId: call.id });
    emit(session, { type: 'TOOL_COMPLETED', sessionId: session.id, tool: call.name, risk: policy ? error.risk : 'READ', status: policy ? 'DENIED_BY_POLICY' : 'ok' });
    return applyProgress(session, call.name, call.arguments, resultCodeFrom(content), generation, false);
  }
}

type ProgressDecision = 'continue' | 'warn' | 'recover' | 'stop' | 'verify' | 'changed';

async function applyProgress(session: Session, tool: string, args: Record<string, unknown>, resultCode: string, generation: number, changed: boolean, discoveryHash?: string): Promise<ProgressDecision> {
  const decision = observeProgress(session, tool, args, discoveryHash ? `discovery:${discoveryHash}` : resultCode, generation, changed);
  if ((decision === 'recover' || decision === 'stop') && await shouldDivertToVerification(session)) return 'verify';
  const successfulRead = isSuccessfulRead(tool, resultCode, changed) || Boolean(discoveryHash);
  if (decision === 'warn') session.messages.push({ role: 'user', content: successfulRead ? NON_PROGRESS_READ_WARNING : NON_PROGRESS_WARNING });
  if (decision === 'recover') session.messages.push({ role: 'user', content: NON_PROGRESS_RECOVERY });
  return decision;
}

function observeProgress(session: Session, tool: string, args: Record<string, unknown>, resultCode: string, generation: number, changed: boolean): ProgressDecision {
  const fingerprint = actionFingerprint(tool, args, resultCode, generation, changed, verificationSignature(session));
  const count = (session.progressCounts.get(fingerprint) ?? 0) + 1;
  session.progressCounts.set(fingerprint, count);
  if (count >= NON_PROGRESS_POLICY.warnAt && !session.repeatedActionFingerprints.includes(fingerprint)) session.repeatedActionFingerprints.push(fingerprint);
  session.progressObservations.push({
    turn: session.iterationsUsed,
    tool,
    target: toolTarget(args),
    result: (resultCode.startsWith('discovery:') ? 'ok' : resultCode).slice(0, 80),
    worktreeGeneration: generation,
    verificationState: verificationSignature(session).slice(0, 200),
    compacted: session.compactions.length > 0,
    toolResultChars: resultCode.length,
  });
  if (session.progressObservations.length > 80) session.progressObservations.splice(0, session.progressObservations.length - 80);
  if (changed) return 'continue';
  if (count >= NON_PROGRESS_POLICY.stopAt) return 'stop';
  if (count === NON_PROGRESS_POLICY.recoverAt) return 'recover';
  if (count === NON_PROGRESS_POLICY.warnAt) return 'warn';
  return 'continue';
}

function isSuccessfulRead(tool: string, resultCode: string, changed: boolean): boolean {
  return !changed && (resultCode === 'ok' || resultCode.startsWith('discovery:')) && (tool === 'read' || tool === 'grep' || tool === 'find' || tool === 'list');
}

function actionFingerprint(tool: string, args: Record<string, unknown>, resultCode: string, generation: number, changed: boolean, verification: string): string {
  return [tool, hashText(JSON.stringify(normalizeArgs(args))), resultCode, String(generation), changed ? 'changed' : 'unchanged', hashText(verification)].join('|');
}

function normalizeArgs(args: Record<string, unknown>): Record<string, unknown> {
  const normalized: Record<string, unknown> = {};
  for (const key of Object.keys(args).sort()) {
    const value = args[key];
    normalized[key] = typeof value === 'string' && value.length > 160 ? `hash:${hashText(value)}` : value;
  }
  return normalized;
}

function hashText(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 16);
}

function verificationSignature(session: Session): string {
  return session.verification.map(record => `${record.command.join(' ')}:${record.state}:${record.revision ?? ''}`).join(';');
}

function resultCodeFrom(text: string): string {
  try {
    const parsed = JSON.parse(text) as { code?: unknown };
    return typeof parsed.code === 'string' ? parsed.code : 'COMMAND_FAILED';
  } catch {
    return 'COMMAND_FAILED';
  }
}

function toolTarget(args: Record<string, unknown>): string | null {
  const raw = typeof args.path === 'string' ? args.path : typeof args.file === 'string' ? args.file : null;
  return projectRelativePath(raw);
}

function recoverableToolResult(error: unknown): string {
  if (error instanceof AgentPolicyError) {
    const code = error.risk === 'WRITE' ? 'WRITE_DENIED' : error.risk === 'DESTRUCTIVE' || error.risk === 'EXTERNAL' ? 'COMMAND_FAILED' : 'READ_DENIED';
    return JSON.stringify({ ok: false, code, message: `DENIED_BY_POLICY ${error.message}` });
  }
  if (error instanceof ToolResultError) return JSON.stringify({ ok: false, code: error.code, message: error.message });
  const message = error instanceof Error && error.message ? error.message : 'Tool failed';
  return JSON.stringify({ ok: false, code: 'COMMAND_FAILED', message });
}

type CompletionVerdict =
  | { ok: true; summary: string }
  | { ok: false; code: string; reason: string; message: string; terminal?: boolean; body: Record<string, unknown> };

function rejectCompletion(code: string, reason: string, message: string, body?: Record<string, unknown>, terminal = false): CompletionVerdict {
  return { ok: false, code, reason, message, terminal, body: body ?? { ok: false, code, message } };
}

function lifecycleTrace(session: Session): SpecialistLifecycleTrace {
  return {
    phaseTransitions: [...session.phaseTransitions],
    automaticVerificationCount: session.automaticVerificationCount,
    manualVerificationCount: session.manualVerificationCount,
    verificationFailures: session.verificationFailures,
    verificationPasses: session.verificationPasses,
    duplicateReadSuppressions: session.duplicateReadSuppressions,
    duplicateGrepSuppressions: session.duplicateGrepSuppressions,
    compactionCount: session.compactions.length,
    workingSetSize: session.workingSet.files.length,
    turnFirstArtifactComplete: session.turnFirstArtifactComplete,
    turnFirstVerification: session.turnFirstVerification,
    turnCompletion: session.turnCompletion,
    repairEpochs: session.repairEpochs.map(epoch => ({ ...epoch, filesChanged: [...epoch.filesChanged] })),
    verificationRunCount: session.verificationRuns.length,
    expectedArtifacts: [...(session.completion?.expectedArtifacts ?? [])],
    missingArtifactsByTurn: session.missingArtifactsByTurn.map(item => ({ turn: item.turn, missing: [...item.missing] })),
    artifactSetCompleteAtTurn: session.artifactSetCompleteAtTurn,
    artifactSetCompleteGeneration: session.artifactSetCompleteGeneration,
    implementationDecisionCount: session.implementationDecisionCount,
    implementationNoEditTurns: session.implementationNoEditTurns,
    implementationIssueReports: session.implementationIssueReports.map(item => ({ ...item })),
  };
}

function enterPhase(session: Session, phase: AgentExecutionPhase): void {
  session.phase = phase;
  if (session.phaseTransitions.at(-1) !== phase) session.phaseTransitions.push(phase);
  session.ledger.specialist_phase = phase;
  session.notify?.({ kind: 'phase', phase });
}

function resetProgress(session: Session): void {
  session.progressCounts.clear();
}

function phaseManifest(session: Session): AgentManifest {
  return { ...session.manifest, allowedTools: toolsForPhase(session.phase, session.manifest.allowedTools) as AgentToolName[] };
}

async function shouldDivertToVerification(session: Session): Promise<boolean> {
  if (session.phase !== 'implementing' && session.phase !== 'repairing') return false;
  if (!verificationNeedsRun(session)) return false;
  return expectedArtifactsReady(session);
}

async function verificationDue(session: Session): Promise<boolean> {
  const ready = await expectedArtifactsReady(session);
  if (ready) noteArtifactSetComplete(session);
  if (ready && session.turnFirstArtifactComplete == null) session.turnFirstArtifactComplete = session.iterationsUsed;
  if (ready && session.artifactsReadyTurn == null) session.artifactsReadyTurn = session.iterationsUsed;
  return shouldAutoVerify({
    phase: session.phase,
    artifactsReady: ready,
    materialMutation: session.ledger.files_changed.length > 0 || session.worktreeGeneration > 0,
    verificationPending: verificationNeedsRun(session),
    implementationTurns: session.iterationsUsed,
    idleTurns: session.idleTurns,
    remainingIterations: Math.max(0, session.manifest.maxIterations - session.iterationsUsed),
    unverifiedEditTurns: session.unverifiedEditTurns,
  }) != null;
}

async function publishWorkingSet(session: Session): Promise<void> {
  const ready = await expectedArtifactsReady(session);
  const missing = ready ? [] : await missingExpectedArtifacts(session);
  const contracts = session.completion?.contracts ?? session.ledger.contracts;
  session.workingSet.expectedArtifacts = [...(session.completion?.expectedArtifacts ?? session.ledger.expected_artifacts)];
  session.workingSet.contractCoverage = await contractCoverageSummary(session.root, contracts);
  const gateVerified = ready && session.phase === 'implementing' && !(session.completion?.verificationArgv?.length) && Boolean(session.completion?.expectedArtifacts.length);
  session.workingSet.nextLifecycleAction = gateVerified ? GATE_VERIFIED_ACTION : nextLifecycleAction(session.phase, ready, verificationNeedsRun(session), missing);
  session.workingSet.recentVerification = session.verification.map(record => `${record.command.join(' ')} ${record.state}`).join('; ') || 'pending';
  const latestRun = session.verificationRuns.at(-1);
  session.workingSet.verificationRunId = latestRun?.id ?? '';
  const historical = session.verificationRuns.filter(run => run.status === 'failed').length - (session.verification.some(record => record.state === 'failed') ? 1 : 0);
  session.workingSet.historicalFailures = historical > 0 ? `Historical verification runs: ${historical}. They are not active blockers.` : '';
  session.ledger.specialist_phase = session.phase;
  session.ledger.working_set = renderWorkingSet(session.workingSet).slice(0, 900);
}

const GATE_VERIFIED_ACTION = 'This task has no task-level checks. After complete_task, the production build, browser, accessibility, and critic gates verify it. Call complete_task once the acceptance criteria are implemented; create any file your code imports instead of searching for it.';

const RETAINED_ARTIFACT_LIMIT = 40_000;

function artifactKey(relative: string): string {
  return path.posix.normalize(relative.replace(/\\/g, '/')).replace(/^\.\//, '');
}

async function retainedArtifactMessage(session: Session): Promise<string> {
  const read = new Set(session.filesRead.map(artifactKey));
  const expected = session.completion?.expectedArtifacts ?? session.ledger.expected_artifacts;
  const root = await realpath(session.root).catch(() => null);
  if (!root) return '';
  const sections: string[] = [];
  let used = 0;
  for (const relative of expected) {
    if (!read.has(artifactKey(relative))) continue;
    const absolute = await realpath(path.resolve(root, relative)).catch(() => null);
    if (!absolute) continue;
    const contained = path.relative(root, absolute);
    if (!contained || contained.startsWith('..') || path.isAbsolute(contained)) continue;
    const text = await readFile(absolute, 'utf8').catch(() => null);
    if (text === null || used + text.length > RETAINED_ARTIFACT_LIMIT) continue;
    used += text.length;
    sections.push(`--- ${artifactKey(relative)} ---\n${text}`);
  }
  if (!sections.length) return '';
  return `Current content of the files this task edits, kept across context compaction. Edit them directly; rereading returns this same text.\n${sections.join('\n')}`;
}

async function beginFromExistingWork(session: Session): Promise<void> {
  const expected = session.completion?.expectedArtifacts ?? [];
  const present: string[] = [];
  const missing: string[] = [];
  for (const relative of expected) {
    if (await artifactExists(session.root, relative)) present.push(relative);
    else missing.push(relative);
  }
  if (present.length && session.ledger.files_changed.length === 0) {
    session.ledger.files_changed = [...present];
    session.ledger.implementation_state = present.join(', ');
    session.worktreeGeneration = Math.max(session.worktreeGeneration, 1);
  }
  if (!missing.length && expected.length) noteArtifactSetComplete(session);
  if (!expected.length) {
    session.messages.push({ role: 'user', content: `The existing application source is present. Repair the reported failure with a material edit inside the write boundary. Deplai will run the live deterministic check after this task. Previous failure: ${session.resumeFailure || 'see the task objective'}.` });
    return;
  }
  if (missing.length) {
    session.messages.push({ role: 'user', content: preservedImplementationMessage({
      present,
      missing,
      verification: 'not run',
      failures: [],
      previousFailure: session.resumeFailure,
      remaining: 'Create the missing artifacts. Do not rebuild files that already exist.',
    }) });
    return;
  }
  const outcome = await runOwnedVerification(session, 'automatic');
  const failures = session.verification.filter(record => record.state === 'failed').map(record => `${record.command.join(' ')}: ${failureDigest(record.summary ?? '', 400)}`);
  session.messages.push({ role: 'user', content: preservedImplementationMessage({
    present,
    missing,
    verification: outcome,
    failures,
    previousFailure: session.resumeFailure,
    remaining: outcome === 'passed' ? 'Call complete_task. Do not rebuild the implementation.' : 'Repair the verified failure. Do not rebuild unrelated code.',
  }) });
}

async function runVerifyCall(session: Session, call: AgentToolCall, emit: (session: Session, event: AgentEvent) => void): Promise<ProgressDecision> {
  emit(session, { type: 'TOOL_STARTED', sessionId: session.id, tool: call.name, risk: 'READ' });
  const expected = session.completion?.expectedArtifacts ?? [];
  if (expected.length && !(await expectedArtifactsReady(session))) {
    const missing = await missingExpectedArtifacts(session);
    const message = [
      'Verification:',
      ARTIFACT_VERIFICATION_BLOCKED,
      missingArtifactGuidance({
        missing,
        verificationPlan: session.completion?.verificationPlan ?? session.ledger.verification_plan,
        commands: session.verification.map(record => record.command),
        acceptance: session.completion?.acceptanceCriteria ?? session.ledger.acceptance,
        contracts: session.completion?.contracts ?? session.ledger.contracts,
      }),
    ].join('\n');
    session.messages.push({ role: 'tool', content: JSON.stringify({ ok: false, code: 'ARTIFACTS_MISSING', message }), toolCallId: call.id });
    emit(session, { type: 'TOOL_COMPLETED', sessionId: session.id, tool: call.name, risk: 'READ', status: 'ok' });
    return 'continue';
  }
  if (!phaseAllowsTool(session.phase, call.name, session.manifest.allowedTools)) {
    session.messages.push({ role: 'tool', content: JSON.stringify({ ok: false, code: 'READ_DENIED', message: 'verify_task is not available while finalizing. Call complete_task.' }), toolCallId: call.id });
    emit(session, { type: 'TOOL_COMPLETED', sessionId: session.id, tool: call.name, risk: 'READ', status: 'DENIED_BY_POLICY' });
    return 'continue';
  }
  const before = verificationSignature(session);
  await runOwnedVerification(session, 'manual', call.id);
  if (verificationSignature(session) !== before) resetProgress(session);
  emit(session, { type: 'TOOL_COMPLETED', sessionId: session.id, tool: call.name, risk: 'READ', status: 'ok' });
  return applyProgress(session, call.name, call.arguments, verificationNeedsRun(session) ? 'VERIFICATION_FAILED' : 'VERIFICATION_PASSED', session.worktreeGeneration, false);
}

async function runOwnedVerification(session: Session, source: 'automatic' | 'manual', toolCallId?: string): Promise<'passed' | 'failed'> {
  const before = verificationSignature(session);
  enterPhase(session, 'verifying');
  session.unverifiedEditTurns = 0;
  if (source === 'automatic') session.automaticVerificationCount += 1;
  else session.manualVerificationCount += 1;
  if (session.turnFirstVerification == null) session.turnFirstVerification = session.iterationsUsed;
  const generation = worktreeRevision(session.worktreeGeneration);
  session.staleInvalidations += syncVerificationFreshness(session.verification, generation);
  if (source === 'manual') {
    for (const record of session.verification) if (record.state === 'failed') record.state = 'pending';
  }
  let unavailable: string | null = null;
  try {
    const pending = await runPendingVerification(session, generation);
    if (pending.infrastructure) {
      session.verificationFailures += 1;
      const error = new Error(pending.infrastructure);
      (error as Error & { code: string }).code = 'VERIFICATION_INFRASTRUCTURE_FAILURE';
      throw error;
    }
    unavailable = pending.unavailable;
  } catch (error) {
    if (session.abort.signal.aborted || (error as { code?: string }).code === 'VERIFICATION_INFRASTRUCTURE_FAILURE') throw error;
    unavailable = error instanceof Error ? error.message : 'Verification failed to start';
  }
  const persistence = session.completion?.persistence === 'postgres'
    ? await findProductionPersistenceFallback(session.root, session.manifest.writePaths)
    : null;
  syncLedgerVerification(session);
  const failedRecord = session.verification.find(record => record.state === 'failed');
  const failed = session.verification.some(record => record.state === 'failed') || Boolean(persistence) || Boolean(unavailable);
  const artifacts = await artifactChecklist(session);
  const failedRecords = session.verification.filter(record => record.state === 'failed');
  const share = Math.max(400, Math.floor((FAILURE_MESSAGE_LIMIT - 200) / Math.max(1, failedRecords.length)));
  const failedSummaries = failedRecords
    .map(record => `${record.command.join(' ')}:\n${failureDigest(record.summary ?? 'failed', share)}`)
    .join('\n');
  const summary = [persistence, unavailable, failedSummaries].filter((item): item is string => Boolean(item)).join('\n');
  const run = session.verificationRuns.at(-1);
  const historicalRuns = Math.max(0, session.verificationRuns.filter(item => item.status === 'failed').length - (failed ? 1 : 0));
  const text = failed
    ? `${verificationFailedMessage({ command: failedRecord?.command ?? session.verification[0]?.command ?? ['verification'], summary, artifacts, revision: generation, runId: run?.id, historicalRuns })}\ncode: VERIFICATION_FAILED`
    : `${verificationPassedMessage({ artifacts, acceptance: session.completion?.acceptanceCriteria ?? session.ledger.acceptance, commands: session.verification.map(record => ({ command: record.command, state: record.state })), runId: run?.id, revision: generation })}\ncode: VERIFICATION_PASSED`;
  if (failed) {
    session.verificationFailures += 1;
    session.workingSet.currentFailure = summary.slice(0, 800);
    session.lastFailureMessage = text;
    openRepairEpoch(session, summary);
    enterPhase(session, 'repairing');
  } else {
    session.verificationPasses += 1;
    session.workingSet.currentFailure = '';
    session.lastFailureMessage = '';
    closeRepairEpoch(session);
    enterPhase(session, 'finalizing');
    session.finalizingProseTurns = 0;
  }
  if (verificationSignature(session) !== before || Boolean(persistence)) resetProgress(session);
  if (toolCallId) session.messages.push({ role: 'tool', content: text, toolCallId });
  else session.messages.push({ role: 'user', content: text });
  session.notify?.({ kind: 'verification', verification: failed ? 'failed' : 'passed', phase: session.phase });
  return failed ? 'failed' : 'passed';
}

async function artifactChecklist(session: Session): Promise<Array<{ path: string; exists: boolean }>> {
  const expected = session.completion?.expectedArtifacts ?? [];
  const items: Array<{ path: string; exists: boolean }> = [];
  for (const relative of expected) items.push({ path: relative, exists: await artifactExists(session.root, relative) });
  return items;
}

function shapeDiscovery(session: Session, tool: string, args: Record<string, unknown>, text: string): { text: string; hash: string; suppressed: boolean } | null {
  if (tool !== 'read' && tool !== 'grep' && tool !== 'find' && tool !== 'list') return null;
  const hash = hashText(text).slice(0, 12);
  const query = normalizeDiscoveryQuery(args.query);
  const target = normalizeDiscoveryPath(typeof args.path === 'string' ? args.path : toolTarget(args) ?? '.');
  const key = `${tool}|${query}|${target}|${session.worktreeGeneration}`;
  const previous = session.discovery.get(key);
  if (previous?.hash === hash) {
    const compact = tool === 'read'
      ? unchangedReadMessage(target, hash, previous.turn)
      : tool === 'grep'
        ? unchangedSearchMessage({ query, path: target, generation: session.worktreeGeneration, hash, turn: previous.turn, preview: previous.preview })
        : unchangedDiscoveryMessage(tool, target, session.worktreeGeneration, hash, previous.turn);
    return { text: compact, hash, suppressed: true };
  }
  const preview = text.split(/\r?\n/).slice(0, 8).join('\n').slice(0, 500);
  session.discovery.set(key, { hash, turn: session.iterationsUsed, preview });
  if (session.discovery.size > 80) {
    const oldest = session.discovery.keys().next().value;
    if (oldest) session.discovery.delete(oldest);
  }
  const marked = tool === 'read' ? `${text}\ncontentHash: ${hash}` : text;
  return { text: marked, hash, suppressed: false };
}

function rememberSource(session: Session, relative: string, source: string, kind: 'read' | 'write'): void {
  const hash = hashText(source).slice(0, 12);
  const previous = session.workingSet.files.find(file => file.path === relative);
  const next: WorkingSet['files'][number] = {
    path: relative,
    contentHash: hash,
    lastReadTurn: kind === 'read' ? session.iterationsUsed : previous?.lastReadTurn ?? 0,
    lastModifiedTurn: kind === 'write' ? session.iterationsUsed : previous?.lastModifiedTurn ?? null,
    summary: summarizeSource(source),
    importantSymbols: extractSymbols(source),
  };
  session.workingSet.files = [next, ...session.workingSet.files.filter(file => file.path !== relative)].slice(0, 16);
}

async function rememberChangedFile(session: Session, relative: string): Promise<void> {
  try {
    const source = await readFile(path.join(session.root, ...relative.split('/')), 'utf8');
    if (source.length > 80_000) return;
    rememberSource(session, relative, source, 'write');
  } catch { /* a changed path can be unreadable text; the ledger still records it */ }
}

async function evaluateCompletion(session: Session, args: Record<string, unknown>): Promise<CompletionVerdict> {
  const summary = typeof args.summary === 'string' ? args.summary.trim() : '';
  const rawEvidence = Array.isArray(args.verificationEvidence) ? args.verificationEvidence : Array.isArray(args.verification) ? args.verification : [];
  const evidence = rawEvidence.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
  if (!summary || summary.length > 2_000) return rejectCompletion('COMPLETION_REJECTED', 'invalid_completion', 'complete_task requires a summary of the finished work');
  if (!evidence.length) return rejectCompletion('COMPLETION_REJECTED', 'invalid_completion', 'complete_task requires verification evidence');
  const missing: string[] = [];
  for (const relative of session.completion?.expectedArtifacts ?? []) {
    if (!(await artifactExists(session.root, relative))) missing.push(relative);
  }
  if (missing.length) return rejectCompletion('COMPLETION_REJECTED', 'missing_artifact', `${missing.join(', ')} does not exist`);
  const generation = worktreeRevision(session.worktreeGeneration);
  session.staleInvalidations += syncVerificationFreshness(session.verification, generation);
  const runsBefore = session.verification.reduce((sum, record) => sum + record.rerunCount, 0);
  if (verificationNeedsRun(session)) enterPhase(session, 'verifying');
  const pending = await runPendingVerification(session, generation);
  if (pending.infrastructure) {
    enterPhase(session, 'verifying');
    return rejectCompletion('VERIFICATION_INFRASTRUCTURE_FAILURE', 'verification_infrastructure', pending.infrastructure, {
      ok: false,
      code: 'VERIFICATION_INFRASTRUCTURE_FAILURE',
      message: pending.infrastructure,
    }, true);
  }
  const unavailable = pending.unavailable;
  const ran = session.verification.reduce((sum, record) => sum + record.rerunCount, 0) > runsBefore;
  if (ran) {
    session.manualVerificationCount += 1;
    if (session.turnFirstVerification == null) session.turnFirstVerification = session.iterationsUsed;
  }
  syncLedgerVerification(session);
  if (unavailable) {
    if (ran) {
      session.verificationFailures += 1;
      resetProgress(session);
    }
    enterPhase(session, 'repairing');
    const record = session.verification.find(item => item.state === 'failed' && item.exitCode == null);
    return rejectCompletion('VERIFICATION_UNAVAILABLE', 'verification_unavailable', unavailable, {
      ok: false,
      code: 'VERIFICATION_UNAVAILABLE',
      message: unavailable,
      verification: {
        command: record?.command ?? [],
        exitCode: null,
        summary: boundedVerificationSummary(record?.summary || unavailable),
      },
    }, true);
  }
  const blocked = verificationBlockReason(session.verification, generation);
  if (blocked === 'failed') {
    if (ran) {
      session.verificationFailures += 1;
      resetProgress(session);
    }
    enterPhase(session, 'repairing');
    return rejectCompletion('VERIFICATION_FAILED', 'failed_verification', 'Required verification failed', verificationFailureBody(session.verification));
  }
  if (blocked === 'pending' || blocked === 'running') return rejectCompletion('COMPLETION_REJECTED', 'pending_verification', 'Required verification has not run');
  if (blocked === 'stale') return rejectCompletion('COMPLETION_REJECTED', 'stale_verification', 'Required verification is stale and must run again');
  if (blocked === 'skipped') return rejectCompletion('VERIFICATION_UNAVAILABLE', 'verification_unavailable', 'Required verification was skipped without an allowed reason', undefined, true);
  if (session.ledger.unresolved_errors.length) {
    return rejectCompletion('COMPLETION_REJECTED', 'failed_verification', `verification is still failing: ${session.ledger.unresolved_errors.slice(0, 5).join('; ')}`);
  }
  if (session.completion?.persistence === 'postgres') {
    const persistence = await findProductionPersistenceFallback(session.root, session.manifest.writePaths);
    if (persistence) {
      enterPhase(session, 'repairing');
      session.workingSet.currentFailure = persistence.slice(0, 500);
      return rejectCompletion('COMPLETION_REJECTED', 'persistence_fallback', persistence);
    }
  }
  if (ran) {
    session.verificationPasses += 1;
    resetProgress(session);
  }
  if (session.phase !== 'finalizing') enterPhase(session, 'finalizing');
  return { ok: true, summary };
}

async function runPendingVerification(session: Session, generation: string): Promise<{ unavailable: string | null; infrastructure: string | null }> {
  const runnable = session.verification.some(record => record.state === 'pending');
  const run = runnable ? startVerificationRun(session, generation) : null;
  try {
    for (const record of session.verification) {
      if (record.state !== 'pending') continue;
      session.notify?.({ kind: 'verification', verification: 'running' });
      const startedMs = Date.now();
      beginVerificationRun(record);
      let result;
      try {
        result = await runAllowlistedVerification(session.root, record.command, session.abort.signal);
      } catch (error) {
        if (session.abort.signal.aborted) throw error;
        result = { disposition: 'unavailable' as const, ok: false, exitCode: null, summary: error instanceof Error ? error.message : 'Verification command failed to start', failureClass: undefined };
      }
      if (result.failureClass === 'infrastructure') {
        finishVerificationRun(record, { ok: false, exitCode: result.exitCode, summary: result.summary }, generation, startedMs);
        finishVerificationBatch(session, 'failed');
        return { unavailable: null, infrastructure: result.summary || 'Verification infrastructure failed' };
      }
      if (result.disposition === 'unavailable') {
        if (record.skipAllowed) {
          const reason = isBrowserVerificationCommand(record.command) ? BROWSER_VERIFICATION_SKIP_REASON : UNAVAILABLE_VERIFICATION_SKIP_REASON;
          finishVerificationSkip(record, reason, generation);
          session.ledger.tests_run = [...session.ledger.tests_run, { command: record.command.join(' '), status: 'skipped' }].slice(-20);
          continue;
        }
        finishVerificationRun(record, { ok: false, exitCode: null, summary: result.summary }, generation, startedMs);
        finishVerificationBatch(session, 'failed');
        return { unavailable: result.summary || 'Required verification could not run', infrastructure: null };
      }
      finishVerificationRun(record, result, generation, startedMs);
      session.notify?.({ kind: 'verification', verification: result.ok ? 'passed' : 'failed' });
      session.ledger.tests_run = [...session.ledger.tests_run, { command: record.command.join(' '), status: result.ok ? 'passed' : 'failed' }].slice(-20);
    }
    if (run) finishVerificationBatch(session, session.verification.some(record => record.state === 'failed') ? 'failed' : 'passed');
    return { unavailable: null, infrastructure: null };
  } catch (error) {
    if (run && run.status === 'running') finishVerificationBatch(session, session.abort.signal.aborted ? 'cancelled' : 'failed');
    throw error;
  }
}

function syncLedgerVerification(session: Session): void {
  const failed = session.verification.filter(record => record.state === 'failed').map(record => `${record.command.join(' ')} failed`);
  session.ledger.verification_failures = failed.slice(-20);
}

function startVerificationRun(session: Session, generation: string): VerificationRunRecord {
  const run: VerificationRunRecord = {
    id: `verify-${session.verificationRuns.length + 1}`,
    worktreeGeneration: generation,
    startedAt: new Date().toISOString(),
    status: 'running',
    runnerResults: [],
  };
  session.verificationRuns.push(run);
  return run;
}

function finishVerificationBatch(session: Session, status: VerificationRunRecord['status']): void {
  const run = [...session.verificationRuns].reverse().find(item => item.status === 'running');
  if (!run) return;
  run.status = status;
  run.finishedAt = new Date().toISOString();
  run.runnerResults = session.verification.map(record => ({
    id: record.id,
    command: [...record.command],
    state: record.state,
    exitCode: record.exitCode ?? null,
    summary: (record.summary ?? '').slice(0, 500),
  }));
}

function noteRepairTurn(session: Session, paths: string[]): void {
  if (!session.repairEpoch || session.repairEpoch.closed) openRepairEpoch(session, session.workingSet.currentFailure || 'repair');
  const epoch = session.repairEpoch;
  if (!epoch) return;
  epoch.modelTurns += 1;
  if (paths.length) {
    epoch.dirty = true;
    epoch.filesChanged = [...new Set([...epoch.filesChanged, ...paths])].slice(0, 32);
  }
}

function openRepairEpoch(session: Session, fingerprintSource: string): void {
  closeRepairEpoch(session);
  const epoch: RepairEpoch = {
    id: `repair-${session.repairEpochs.length + 1}`,
    sourceVerificationId: session.verificationRuns.at(-1)?.id ?? '',
    failureFingerprint: hashText(fingerprintSource).slice(0, 16),
    modelTurns: 0,
    filesChanged: [],
    dirty: false,
    closed: false,
  };
  session.repairEpochs.push(epoch);
  session.repairEpoch = epoch;
  session.repairNoEditTurns = 0;
  session.repairDecisionPending = false;
}

function closeRepairEpoch(session: Session): void {
  session.repairDecisionPending = false;
  if (!session.repairEpoch || session.repairEpoch.closed) return;
  session.repairEpoch.closed = true;
  session.repairEpoch.dirty = false;
}

async function artifactExists(root: string, relative: string): Promise<boolean> {
  if (!relative || relative.includes('..') || relative.startsWith('/') || relative.includes('\\')) return false;
  try {
    const info = await stat(path.join(root, ...relative.split('/')));
    return info.isFile();
  } catch {
    return false;
  }
}
