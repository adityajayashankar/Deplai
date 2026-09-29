import { spawn } from 'node:child_process';
import { describeNodeTestOutcome, runTypedVerification } from './verification-runners';
import { lstat, mkdir, readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createTwoFilesPatch } from 'diff';
import { AgentPolicyError, toolRisk, type AgentManifest, type AgentToolName, type ToolRisk } from './agent-contract';
import type { ChatTool } from '../ai-platform/types';
import { isSecretPath } from './workspace-tools/paths';

export const TOOL_FAILURE_CODES = ['PATH_NOT_FOUND', 'DIRECTORY_NOT_FOUND', 'EDIT_TARGET_NOT_FOUND', 'NO_MATCH', 'INVALID_PATCH', 'WRITE_DENIED', 'READ_DENIED', 'COMMAND_FAILED'] as const;
export type ToolFailureCode = typeof TOOL_FAILURE_CODES[number];

export class ToolResultError extends Error {
  readonly code: ToolFailureCode;
  constructor(code: ToolFailureCode, message: string) {
    super(message);
    this.name = 'ToolResultError';
    this.code = code;
  }
}

export function toolFailure(code: ToolFailureCode, message: string): string {
  return JSON.stringify({ ok: false, code, message });
}

const TEXT_LIMIT = 65_536;
const SKIP = new Set(['node_modules', '.git', '.next', 'dist', 'coverage']);

export type RuntimeStatus = { revision: string; services: Array<{ id: string; state: string }> };

function deny(message: string, risk: ToolRisk): never {
  throw new AgentPolicyError(message, risk);
}

export { isSecretPath };

function prefixAllowed(relativePosix: string, prefixes: string[]): boolean {
  return prefixes.some(prefix => relativePosix === prefix || relativePosix.startsWith(`${prefix}/`));
}

function missingFileMessage(relative: string): string {
  return `${relative} does not exist. If this task should create it inside the write boundary, write the file once. Do not read this path again until that write succeeds.`;
}

function missingDirectoryMessage(relative: string): string {
  return `${relative} does not exist. If this task should create a file here, write that file once inside the write boundary. Do not repeat this lookup.`;
}

function assertRelative(relative: string, risk: ToolRisk): string[] {
  if (typeof relative !== 'string' || !relative || relative.length > 512 || /[\\:\x00-\x1f]/.test(relative) || path.win32.isAbsolute(relative) || path.posix.isAbsolute(relative)) deny('Path is outside the agent worktree', risk);
  const parts = relative.split('/');
  if (parts.some(part => !part || part === '.' || part === '..')) deny('Path is outside the agent worktree', risk);
  return parts;
}

async function resolveInside(root: string, relative: string, allowMissing: boolean, risk: ToolRisk): Promise<{ full: string; relative: string }> {
  const parts = assertRelative(relative, risk);
  const full = path.resolve(root, ...parts);
  const rel = path.relative(root, full);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) deny('Path is outside the agent worktree', risk);
  try {
    const real = await realpath(full);
    const realRel = path.relative(root, real);
    if (!realRel || realRel.startsWith('..') || path.isAbsolute(realRel)) deny('Path is outside the agent worktree', risk);
    const info = await lstat(real);
    if (info.isSymbolicLink()) deny('Symlinks are not readable by the agent', risk);
    return { full: real, relative: realRel.split(path.sep).join('/') };
  } catch (error) {
    const missing = (error as NodeJS.ErrnoException).code === 'ENOENT';
    if (!missing || !allowMissing) {
      if (missing) throw new ToolResultError('PATH_NOT_FOUND', missingFileMessage(relative));
      deny('Path is outside the agent worktree', risk);
    }
    return resolveMissingWrite(root, parts, risk);
  }
}

/** Missing parents inside the worktree are created later by the write tool. Existing parents must stay inside the root. */
async function resolveMissingWrite(root: string, parts: string[], risk: ToolRisk): Promise<{ full: string; relative: string }> {
  let realBase = root;
  let existing = 0;
  for (let index = 0; index < parts.length - 1; index += 1) {
    const next = path.join(realBase, parts[index]);
    try {
      const real = await realpath(next);
      const rel = path.relative(root, real);
      if (rel.startsWith('..') || path.isAbsolute(rel)) deny('Path is outside the agent worktree', risk);
      const info = await lstat(real);
      if (info.isSymbolicLink()) deny('Symlinks are not readable by the agent', risk);
      if (!info.isDirectory()) throw new ToolResultError('DIRECTORY_NOT_FOUND', `${parts.slice(0, index + 1).join('/')} is not a directory`);
      realBase = real;
      existing = index + 1;
    } catch (error) {
      if (error instanceof ToolResultError || error instanceof AgentPolicyError) throw error;
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') break;
      deny('Path is outside the agent worktree', risk);
    }
  }
  return { full: path.join(realBase, ...parts.slice(existing)), relative: parts.join('/') };
}

function authorize(manifest: AgentManifest, tool: AgentToolName, relative: string | null, writing: boolean): ToolRisk {
  if (!manifest.allowedTools.includes(tool) || manifest.forbiddenTools.includes(tool)) deny(`Tool ${tool} is not allowed for this agent`, toolRisk(tool));
  if (relative && isSecretPath(relative)) deny('Raw project secrets are not readable by agent tools', 'SECRET_RELATED');
  if (relative && !prefixAllowed(relative, writing ? manifest.writePaths : manifest.readPaths)) deny(`Path is outside the agent ${writing ? 'write' : 'read'} scope`, writing ? 'WRITE' : 'READ');
  return toolRisk(tool, Boolean(relative && isSecretPath(relative)));
}

const EDIT_HINT_LINES = 24;

/** Says why an edit did not apply and shows the current text where the old text starts to differ. */
export function editMismatchMessage(current: string, old: string, count: number): string {
  if (count > 1) return `Edit text must match exactly once; it matches ${count} times. Include more surrounding lines so the old text is unique.`;
  const lines = current.split('\n');
  const oldLines = old.split('\n');
  const anchorIndex = oldLines.findIndex(line => line.trim().length >= 8);
  const anchor = anchorIndex >= 0 ? oldLines[anchorIndex].trim() : '';
  const found = anchor ? lines.findIndex(line => line.trim() === anchor) : -1;
  if (found < 0) return 'Edit text must match exactly once; it matches 0 times and its first distinctive line is not in the file. Read the file again or edit a smaller exact span.';
  const start = Math.max(0, found - anchorIndex);
  const span = lines.slice(start, start + Math.min(EDIT_HINT_LINES, oldLines.length)).map((line, index) => `${start + index + 1}: ${line}`).join('\n').slice(0, 2_000);
  return `Edit text must match exactly once; it matches 0 times. Its first distinctive line is at line ${found + 1}, but other lines differ. Current text from line ${start + 1} (line numbers are not part of the file):\n${span}`;
}

async function walk(root: string, relative: string, visit: (relativePosix: string, full: string) => Promise<void>, remaining = { files: 200, depth: 6 }): Promise<void> {
  if (remaining.depth < 0 || remaining.files <= 0) return;
  const dir = path.resolve(root, ...relative.split('/').filter(Boolean));
  const info = await lstat(dir).catch(() => null);
  if (info?.isFile() && relative) {
    if (isSecretPath(relative)) return;
    remaining.files -= 1;
    await visit(relative.split('/').filter(Boolean).join('/'), dir);
    return;
  }
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (SKIP.has(entry.name) || entry.isSymbolicLink()) continue;
    const next = relative ? `${relative}/${entry.name}` : entry.name;
    if (isSecretPath(next)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) await walk(root, next, visit, { files: remaining.files, depth: remaining.depth - 1 });
    else if (entry.isFile()) {
      remaining.files -= 1;
      await visit(next, full);
    }
  }
}

export async function openWorktree(root: string): Promise<string> {
  const real = await realpath(root);
  const info = await lstat(real);
  if (!info.isDirectory()) throw new Error('Agent worktree must be a directory');
  return real;
}

export async function snapshotWorktree(root: string): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  await walk(root, '', async (relative, full) => {
    const bytes = await readFile(full);
    if (bytes.length <= TEXT_LIMIT && !bytes.includes(0)) files.set(relative, bytes.toString('utf8'));
  });
  return files;
}

function redact(text: string): string {
  return text
    .replace(/\b(api[_-]?key|secret|password|token)\s*[:=]\s*\S+/gi, '$1=[redacted]')
    .slice(0, 16_384);
}

export async function executeTool(manifest: AgentManifest, root: string, baseline: Map<string, string>, name: string, args: Record<string, unknown>, signal: AbortSignal, runtimeStatus: () => RuntimeStatus): Promise<{ text: string; changed: string | null; risk: ToolRisk; test: { command: string; status: string } | null }> {
  if (!AGENT_SAFE.has(name)) deny('Tool is not approved', 'EXTERNAL');
  const tool = name as AgentToolName;
  if (tool === 'git_diff') {
    authorize(manifest, tool, null, false);
    const current = await snapshotWorktree(root);
    const patches: string[] = [];
    const seen = new Set([...baseline.keys(), ...current.keys()]);
    for (const file of seen) {
      if (!prefixAllowed(file, [...manifest.readPaths, ...manifest.writePaths])) continue;
      const before = baseline.get(file) ?? '';
      const after = current.get(file) ?? '';
      if (before !== after) patches.push(createTwoFilesPatch(file, file, before, after, 'baseline', 'worktree'));
    }
    return { text: patches.join('\n').slice(0, TEXT_LIMIT) || 'No changes', changed: null, risk: 'READ', test: null };
  }
  if (tool === 'runtime_status') {
    authorize(manifest, tool, null, false);
    const status = runtimeStatus();
    const services = (status.services ?? []).slice(0, 20).map(service => `${service.id} ${service.state}`).join(', ');
    return { text: `revision ${status.revision}; services ${services || 'none'}`, changed: null, risk: 'READ', test: null };
  }
  if (tool === 'shell') {
    const risk = authorize(manifest, tool, null, false);
    const argv = args.argv;
    if (!Array.isArray(argv) || argv.length !== 3 || argv.some(part => typeof part !== 'string') || argv[0] !== 'node' || argv[1] !== '--test') deny('Shell command is not on the worktree test allowlist', 'EXTERNAL');
    const target = await resolveInside(root, argv[2] as string, false, 'READ');
    authorize(manifest, 'read', target.relative, false);
    const output = await runNodeTest(root, target.full, signal);
    const text = output.ok ? redact(output.text) : toolFailure('COMMAND_FAILED', redact(output.text));
    return { text, changed: null, risk, test: { command: 'node --test', status: output.ok ? 'passed' : 'failed' } };
  }
  const relativeArg = typeof args.path === 'string' ? args.path : '';
  if (tool === 'list' || tool === 'grep' || tool === 'find') {
    const listed = relativeArg || manifest.readPaths[0] || '.';
    let start = '';
    try {
      start = listed === '.' ? '' : (await resolveInside(root, listed, false, 'READ')).relative;
    } catch (error) {
      if (error instanceof ToolResultError && error.code === 'PATH_NOT_FOUND') throw new ToolResultError('DIRECTORY_NOT_FOUND', missingDirectoryMessage(listed));
      throw error;
    }
    authorize(manifest, tool, start || manifest.readPaths[0], false);
    if (tool === 'list') {
      const dir = start ? path.resolve(root, ...start.split('/')) : root;
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new ToolResultError('DIRECTORY_NOT_FOUND', missingDirectoryMessage(listed));
        throw error;
      }
      const names = entries.filter(entry => !SKIP.has(entry.name) && !entry.isSymbolicLink() && !isSecretPath(start ? `${start}/${entry.name}` : entry.name)).slice(0, 200).map(entry => entry.name);
      return { text: names.join('\n') || 'Empty directory', changed: null, risk: 'READ', test: null };
    }
    const needle = typeof args.query === 'string' ? args.query.slice(0, 200) : '';
    if (!needle) throw new ToolResultError('NO_MATCH', 'Search query is required');
    const matches: string[] = [];
    await walk(root, start, async (relative, full) => {
      if (!prefixAllowed(relative, manifest.readPaths) || matches.length >= 40) return;
      if (tool === 'find') {
        if (relative.includes(needle) || path.basename(relative).includes(needle)) matches.push(relative);
        return;
      }
      const bytes = await readFile(full);
      if (bytes.length > TEXT_LIMIT || bytes.includes(0)) return;
      bytes.toString('utf8').split(/\r?\n/).forEach((line, index) => {
        if (matches.length < 40 && line.includes(needle)) matches.push(`${relative}:${index + 1}: ${line.slice(0, 200)}`);
      });
    });
    if (!matches.length) return { text: toolFailure('NO_MATCH', 'No matches'), changed: null, risk: 'READ', test: null };
    return { text: matches.join('\n'), changed: null, risk: 'READ', test: null };
  }
  const writing = tool === 'edit' || tool === 'write';
  let located;
  try {
    located = await resolveInside(root, relativeArg, tool === 'write', writing ? 'WRITE' : 'READ');
  } catch (error) {
    if (tool === 'edit' && error instanceof ToolResultError && error.code === 'PATH_NOT_FOUND') throw new ToolResultError('EDIT_TARGET_NOT_FOUND', `${relativeArg} does not exist`);
    throw error;
  }
  const risk = authorize(manifest, tool, located.relative, writing);
  if (tool === 'read') {
    const bytes = await readFile(located.full);
    if (bytes.length > TEXT_LIMIT || bytes.includes(0)) throw new ToolResultError('READ_DENIED', 'File is not readable text');
    return { text: bytes.toString('utf8'), changed: null, risk, test: null };
  }
  const next = typeof args.content === 'string' ? args.content : '';
  if (next.length > TEXT_LIMIT || next.includes('\0')) throw new ToolResultError('INVALID_PATCH', 'Write content is invalid');
  let written = next;
  let previous = '';
  let existed = false;
  if (tool === 'edit') {
    const old = typeof args.old === 'string' ? args.old : '';
    const replacement = typeof args.replacement === 'string' ? args.replacement : '';
    if (!old || replacement.length > TEXT_LIMIT) throw new ToolResultError('INVALID_PATCH', 'Edit requires one exact replacement');
    const current = (await readFile(located.full)).toString('utf8');
    existed = true;
    previous = current;
    const count = current.split(old).length - 1;
    if (count !== 1) throw new ToolResultError('INVALID_PATCH', editMismatchMessage(current, old, count));
    written = current.replace(old, replacement);
  } else {
    try {
      previous = (await readFile(located.full)).toString('utf8');
      existed = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  const same = existed && previous === written;
  await mkdir(path.dirname(located.full), { recursive: true });
  if (!same) await writeFile(located.full, written, 'utf8');
  return { text: `Updated ${located.relative}`, changed: same ? null : located.relative, risk, test: null };
}

const AGENT_SAFE = new Set<string>(['read', 'grep', 'find', 'list', 'edit', 'write', 'git_diff', 'shell', 'runtime_status']);

/** Model-facing schemas for the worktree tools. Every specialist runtime declares these and executes them through executeTool. */
export const TOOL_SCHEMAS: Record<AgentToolName, ChatTool> = {
  read: { name: 'read', description: 'Read a text file inside the read boundary.', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } },
  grep: { name: 'grep', description: 'Search file contents inside the read boundary. Prefer grep for symbols, routes, imports, callers, and environment variables before reading a whole file.', parameters: { type: 'object', properties: { path: { type: 'string' }, query: { type: 'string' } }, required: ['query'] } },
  find: { name: 'find', description: 'Find file names inside the read boundary.', parameters: { type: 'object', properties: { path: { type: 'string' }, query: { type: 'string' } }, required: ['query'] } },
  list: { name: 'list', description: 'List a directory inside the read boundary.', parameters: { type: 'object', properties: { path: { type: 'string' } } } },
  edit: { name: 'edit', description: 'Replace one exact text span inside the write boundary.', parameters: { type: 'object', properties: { path: { type: 'string' }, old: { type: 'string' }, replacement: { type: 'string' } }, required: ['path', 'old', 'replacement'] } },
  write: { name: 'write', description: 'Write a text file inside the write boundary. Missing parent directories inside that boundary are created.', parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] } },
  git_diff: { name: 'git_diff', description: 'Show the worktree diff against the task baseline.', parameters: { type: 'object', properties: {} } },
  shell: { name: 'shell', description: 'Run node --test on one file inside the read boundary.', parameters: { type: 'object', properties: { argv: { type: 'array', items: { type: 'string' } } }, required: ['argv'] } },
  runtime_status: { name: 'runtime_status', description: 'Read the observed runtime revision and service states.', parameters: { type: 'object', properties: {} } },
};
const COMMAND_SUMMARY_LIMIT = 1_200;

export type AllowlistedCommandResult = {
  disposition: 'ran' | 'unavailable';
  ok: boolean;
  exitCode: number | null;
  summary: string;
  failureClass?: 'generated_code' | 'infrastructure';
};

/** Runs a required verification command through the same spawn path as the shell tool. */
export async function runAllowlistedVerification(root: string, argv: readonly string[], signal: AbortSignal): Promise<AllowlistedCommandResult> {
  const typed = await runTypedVerification(root, argv, signal);
  if (typed) return { disposition: typed.disposition, ok: typed.ok, exitCode: typed.exitCode, summary: typed.summary, failureClass: typed.failureClass };
  if (!isNodeTestArgv(argv)) {
    return { disposition: 'unavailable', ok: false, exitCode: null, summary: 'Verification command is not executable by the agent command runner' };
  }
  let args = ['--test'];
  if (argv.length === 3) {
    try {
      const target = await resolveInside(root, argv[2], false, 'READ');
      args = ['--test', target.full];
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Verification target is not readable';
      return { disposition: 'ran', ok: false, exitCode: 1, summary: redact(message).slice(0, COMMAND_SUMMARY_LIMIT) };
    }
  }
  try {
    const result = await spawnCaptured(process.execPath, args, root, signal);
    const described = describeNodeTestOutcome(redact(result.text), result.exitCode);
    return { disposition: 'ran', ok: result.ok, exitCode: result.exitCode, summary: described.slice(0, COMMAND_SUMMARY_LIMIT) };
  } catch (error) {
    if (signal.aborted) throw error;
    const message = error instanceof Error ? error.message : 'Verification command failed to start';
    return { disposition: 'unavailable', ok: false, exitCode: null, summary: redact(message).slice(0, COMMAND_SUMMARY_LIMIT) };
  }
}

function isNodeTestArgv(argv: readonly string[]): argv is readonly ['node', '--test'] | readonly ['node', '--test', string] {
  if ((argv.length !== 2 && argv.length !== 3) || argv[0] !== 'node' || argv[1] !== '--test') return false;
  return argv.every(part => typeof part === 'string' && part.length > 0 && part.length <= 512 && !/[\x00-\x1f"'`$;&|<>\\]/.test(part) && !part.includes('..'));
}

function runNodeTest(cwd: string, file: string, signal: AbortSignal): Promise<{ ok: boolean; text: string }> {
  return spawnCaptured(process.execPath, ['--test', file], cwd, signal).then(result => ({ ok: result.ok, text: result.text }));
}

function spawnCaptured(executable: string, args: string[], cwd: string, signal: AbortSignal): Promise<{ ok: boolean; exitCode: number | null; text: string }> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(Object.assign(new Error('Verification cancelled'), { code: 'CANCELLED' }));
      return;
    }
    let settled = false;
    const child = spawn(executable, args, { cwd, shell: false, windowsHide: true, signal, env: capturedCommandEnv() });
    let stdout = '';
    let stderr = '';
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      fn();
    };
    child.stdout.on('data', chunk => { stdout = (stdout + String(chunk)).slice(0, 16_384); });
    child.stderr.on('data', chunk => { stderr = (stderr + String(chunk)).slice(0, 16_384); });
    child.on('error', error => finish(() => {
      if (signal.aborted || error.name === 'AbortError') reject(Object.assign(new Error('Verification cancelled'), { code: 'CANCELLED' }));
      else reject(error);
    }));
    child.on('close', code => finish(() => {
      if (signal.aborted) reject(Object.assign(new Error('Verification cancelled'), { code: 'CANCELLED' }));
      else resolve({ ok: code === 0, exitCode: code, text: `${stdout}\n${stderr}\nexit ${code ?? 'null'}` });
    }));
  });
}

function capturedCommandEnv(): NodeJS.ProcessEnv {
  return {
    NODE_ENV: process.env.NODE_ENV,
    PATH: process.env.PATH ?? '',
    Path: process.env.Path ?? process.env.PATH ?? '',
    SYSTEMROOT: process.env.SYSTEMROOT ?? '',
    SystemRoot: process.env.SystemRoot ?? process.env.SYSTEMROOT ?? '',
    PATHEXT: process.env.PATHEXT ?? '',
  };
}
