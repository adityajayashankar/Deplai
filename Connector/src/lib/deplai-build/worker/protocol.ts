import type { AgentModelMessage, AgentModelTurn } from '../agent-model';
import type { ChatTool } from '../../ai-platform/types';

/**
 * Coding worker <-> control plane protocol. The worker writes one JSON object per line
 * to stdout; the control plane writes one JSON object per line to the worker's stdin.
 * The worker runs with no network in stdio mode: model calls are relayed by the control
 * plane, which enforces the execution-scoped capability on every call.
 */

export const WORKER_PROTOCOL_VERSION = 1;

export type WorkerCheck = { id: string; argv: string[]; timeoutMs: number };

export type WorkerJob = {
  protocol: typeof WORKER_PROTOCOL_VERSION;
  executionId: string;
  taskId: string;
  taskKind: string;
  model: string;
  system: string;
  user: string;
  writePaths: string[];
  protectedPaths: string[];
  commandAllowlist: string[][];
  checks: WorkerCheck[];
  limits: { maxTurns: number; toolBudget: number; timeoutMs: number; maxRepairRounds: number; maxOutputTokens: number };
  /** Present only in http transport mode. */
  gateway?: { url: string; capability: string };
};

export type ModelRequest = { model: string; messages: AgentModelMessage[]; tools: ChatTool[]; maxTokens: number; timeoutMs: number };

export type WorkerCheckResult = { id: string; command: string; ok: boolean; exitCode: number | null; durationMs: number; output: string; timedOut: boolean };

export type WorkerResult = {
  status: 'completed' | 'failed' | 'cancelled';
  code: string;
  summary: string;
  changedPaths: string[];
  checks: WorkerCheckResult[];
  usage: { modelCalls: number; inputTokens: number; outputTokens: number; cachedTokens: number; toolCalls: number };
  repairRounds: number;
  durationMs: number;
};

export type WorkerOutbound =
  | { t: 'hello'; protocol: number; node: string; uid: number | null }
  | { t: 'event'; kind: 'phase'; phase: string }
  | { t: 'event'; kind: 'tool'; tool: string; ok: boolean; code?: string; durationMs: number; changedPaths: string[]; files?: number }
  | { t: 'event'; kind: 'model'; call: number; inputTokens: number; outputTokens: number }
  | { t: 'event'; kind: 'message'; text: string }
  | { t: 'event'; kind: 'check'; result: WorkerCheckResult }
  | { t: 'model_request'; id: number; request: ModelRequest }
  | { t: 'result'; result: WorkerResult }
  | { t: 'fatal'; code: string; message: string };

export type WorkerInbound =
  | { t: 'model_response'; id: number; turn: AgentModelTurn }
  | { t: 'model_error'; id: number; code: string; message: string }
  | { t: 'cancel'; reason: string };

export const MAX_PROTOCOL_LINE = 8 * 1024 * 1024;

export function encodeLine(message: WorkerOutbound | WorkerInbound): string {
  return `${JSON.stringify(message)}\n`;
}

/** Splits a byte stream into complete JSON lines. Oversized or malformed lines are reported, not thrown. */
export function lineDecoder(onMessage: (value: unknown) => void, onInvalid: (reason: string) => void) {
  let buffer = '';
  return (chunk: Buffer | string) => {
    buffer += chunk.toString();
    if (buffer.length > MAX_PROTOCOL_LINE && !buffer.includes('\n')) {
      onInvalid('protocol line exceeds the size limit');
      buffer = '';
      return;
    }
    let index = buffer.indexOf('\n');
    while (index !== -1) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (line) {
        try {
          onMessage(JSON.parse(line));
        } catch {
          onInvalid(`non-JSON output: ${line.slice(0, 200)}`);
        }
      }
      index = buffer.indexOf('\n');
    }
  };
}
