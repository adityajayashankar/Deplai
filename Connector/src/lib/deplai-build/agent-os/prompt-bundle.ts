import { createHash } from 'node:crypto';
import { stackManifestRef } from '../stack/manifest';
import type { AssembledContext, ContextSectionReport } from './context/assembler';
import { CORE_PROMPT } from './prompts/core';
import { PRODUCT_QUALITY_PROMPT } from './prompts/product-quality';
import { STACK_PROMPT } from './prompts/stack';
import { BROWSER_REPAIR_PROMPT, COMPLETION_PROMPT, TASK_PROMPTS } from './prompts/tasks';
import { TOOL_POLICY_PROMPT } from './prompts/tool-policy';
import type { PromptLayer } from './prompts/types';
import type { V1TaskKind } from '../v1/task-plan';

/**
 * The exact instructions one coding task runs with. Every layer is versioned and
 * hashed so a benchmark result is attributable to a prompt, skill and stack version.
 */

export type BundleSkill = { id: string; version: number; included: string[]; omitted: string[]; chars: number };

export type PromptBundleInput = {
  taskId: string;
  taskKind: V1TaskKind;
  /** Browser-observed repair epochs use the browser repair layer instead of the generic one. */
  browserRepair?: boolean;
  skills: { text: string; injections: BundleSkill[] };
  context: AssembledContext;
  model: string;
  extraLayers?: PromptLayer[];
};

export type PromptLayerRecord = { id: string; version: number; sha256: string; chars: number };

export type PromptBundle = {
  /** sha256 over system + user text. Identical inputs give identical ids. */
  id: string;
  taskId: string;
  taskKind: V1TaskKind;
  system: string;
  user: string;
  layers: PromptLayerRecord[];
  skills: BundleSkill[];
  context: { sha256: string; chars: number; sections: ContextSectionReport[] };
  model: string;
  stackManifest: { id: string; version: string; sha256: string };
  totalChars: number;
};

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

export function taskLayers(taskKind: V1TaskKind, browserRepair = false): PromptLayer[] {
  const task = taskKind === 'repair' && browserRepair ? BROWSER_REPAIR_PROMPT : TASK_PROMPTS[taskKind];
  return [CORE_PROMPT, STACK_PROMPT, PRODUCT_QUALITY_PROMPT, TOOL_POLICY_PROMPT, task, COMPLETION_PROMPT];
}

export function buildPromptBundle(input: PromptBundleInput): PromptBundle {
  const layers = [...taskLayers(input.taskKind, input.browserRepair), ...(input.extraLayers ?? [])];
  const skillBlock = input.skills.text.trim()
    ? `\n\nSKILLS (Deplai-maintained guidance for this task)\n\n${input.skills.text.trim()}`
    : '';
  const system = layers.map(item => item.text).join('\n\n') + skillBlock;
  const user = input.context.text;
  const stack = stackManifestRef();
  return {
    id: sha256(`${system}\u0000${user}`),
    taskId: input.taskId,
    taskKind: input.taskKind,
    system,
    user,
    layers: layers.map(item => ({ id: item.id, version: item.version, sha256: sha256(item.text), chars: item.text.length })),
    skills: input.skills.injections.map(item => ({ ...item, included: [...item.included], omitted: [...item.omitted] })),
    context: { sha256: input.context.sha256, chars: input.context.chars, sections: input.context.sections },
    model: input.model,
    stackManifest: { id: stack.id, version: stack.version, sha256: stack.sha256 },
    totalChars: system.length + user.length,
  };
}

/** Telemetry-safe view: versions and hashes, no prompt text. */
export function promptBundleTelemetry(bundle: PromptBundle) {
  return {
    bundleId: bundle.id,
    taskId: bundle.taskId,
    taskKind: bundle.taskKind,
    model: bundle.model,
    layers: bundle.layers,
    skills: bundle.skills.map(item => ({ id: item.id, version: item.version, chars: item.chars, omitted: item.omitted.length })),
    contextSha256: bundle.context.sha256,
    contextChars: bundle.context.chars,
    stackManifest: bundle.stackManifest,
    totalChars: bundle.totalChars,
  };
}
