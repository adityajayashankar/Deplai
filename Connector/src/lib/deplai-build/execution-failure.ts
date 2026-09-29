/** Specialist and pipeline stop codes already produced by the build runtime. */
export const EXECUTION_FAILURE_CODES = [
  'ITERATION_LIMIT',
  'AGENT_NON_PROGRESS',
  'TOKEN_BUDGET_EXCEEDED',
  'TOOL_CALL_LIMIT_EXCEEDED',
  'TIMEOUT',
  'VERIFICATION_FAILED',
  'VERIFICATION_UNAVAILABLE',
  'VERIFICATION_EVIDENCE_INVALID',
  'REPAIR_DECISION_REQUIRED',
  'IMPLEMENTATION_DECISION_REQUIRED',
  'IMPLEMENTATION_BLOCKED',
  'VERIFICATION_REQUIRED',
  'PROVIDER_UNAVAILABLE',
  'CONTENT_FILTER',
  'MODEL_ERROR',
  'UNKNOWN_SKILL',
  'SKILL_LIMIT',
  'SKILL_LOAD',
  'INVALID_TASK',
  'INVALID_TOOLS',
  'TASK_CYCLE',
  'MISSING_PREVIEW',
  'MISSING_ARTIFACT',
  'NO_IMPLEMENTATION',
  'AGENT_FAILED',
  'AGENT_CANCELLED',
  'BUILD_BLOCKED',
] as const;

export function failureCodeFromMessage(message: string): string {
  return EXECUTION_FAILURE_CODES.find((code) => message.includes(code)) ?? 'BUILD_BLOCKED';
}

export function taskIdFromMessage(message: string): string | null {
  return /\b(task-[a-z0-9-]+)\b/i.exec(message)?.[1] ?? null;
}
