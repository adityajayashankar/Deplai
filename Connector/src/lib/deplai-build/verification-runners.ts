import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchPreviewProbe } from './browser-acceptance';
import { isLoopbackPreviewUrl, probeHttpHealth } from './preview-http';

export type RunnerId =
  | 'node-test'
  | 'vitest'
  | 'typescript-typecheck'
  | 'next-build'
  | 'npm-script'
  | 'pnpm-script'
  | 'pytest'
  | 'fastapi-test'
  | 'python-compile'
  | 'postgres-schema'
  | 'postgres-migration'
  | 'http-health'
  | 'playwright'
  | 'lint'
  | 'openapi-check';

export type RunnerResult = {
  runner: RunnerId | 'unavailable';
  disposition: 'ran' | 'unavailable';
  ok: boolean;
  exitCode: number | null;
  summary: string;
};

const SUMMARY = 4_000;
const TIMEOUT_MS = 60_000;

export function isTypedVerificationArgv(argv: readonly string[]): boolean {
  return classifyArgv(argv) !== null;
}

export async function runTypedVerification(root: string, argv: readonly string[], signal: AbortSignal): Promise<RunnerResult | null> {
  const kind = classifyArgv(argv);
  if (!kind) return null;
  if (kind === 'python-compile') return runPython(root, ['-m', 'py_compile', ...argv.slice(3)], 'python-compile', signal);
  if (kind === 'pytest' || kind === 'fastapi-test') return runPython(root, ['-m', 'pytest', ...argv.slice(3)], kind, signal);
  if (kind === 'openapi-check') return checkOpenApi(root, argv[1] ?? '', argv[2] ?? '');
  if (kind === 'postgres-schema' || kind === 'postgres-migration') return runPostgresSchema(root, argv[1] ?? '', signal);
  if (kind === 'typescript-typecheck') return runTypecheck(root, signal, 'typescript-typecheck');
  if (kind === 'next-build') return runNextBuild(root, signal, 'next-build');
  if (kind === 'http-health') return runHttpHealth(argv[1] ?? '', argv[2] ?? '', signal);
  if (kind === 'playwright') return runPlaywrightPreview(argv[2] ?? '');
  if (kind === 'npm-script' || kind === 'pnpm-script') return runAllowedScript(root, kind, argv[2] ?? '', signal);
  return { runner: 'unavailable', disposition: 'unavailable', ok: false, exitCode: null, summary: 'Verification runner is registered but not executable in this call.' };
}

function classifyArgv(argv: readonly string[]): RunnerId | null {
  if (argv.length >= 3 && argv[0] === 'python' && argv[1] === '-m' && argv[2] === 'py_compile' && argv.slice(3).every(safePath)) return 'python-compile';
  if (argv.length >= 3 && argv[0] === 'python' && argv[1] === '-m' && argv[2] === 'pytest' && argv.slice(3).every(safePath)) return 'pytest';
  if (argv.length === 2 && argv[0] === 'openapi-check' && safePath(argv[1])) return 'openapi-check';
  if (argv.length === 2 && argv[0] === 'postgres-schema' && safePath(argv[1])) return 'postgres-schema';
  if (argv.length === 2 && argv[0] === 'postgres-migration' && safePath(argv[1])) return 'postgres-migration';
  if (argv.length === 2 && argv[0] === 'tsc' && argv[1] === '--noEmit') return 'typescript-typecheck';
  if (argv.length === 1 && argv[0] === 'next-build') return 'next-build';
  if (argv.length === 3 && argv[0] === 'http-health' && /^\d{3}$/.test(argv[2]) && isLoopbackPreviewUrl(argv[1])) return 'http-health';
  if (argv.length === 3 && argv[0] === 'playwright' && argv[1] === 'preview' && /^[A-Za-z0-9._:-]{1,80}$/.test(argv[2])) return 'playwright';
  if (argv.length === 3 && (argv[0] === 'npm' || argv[0] === 'pnpm') && argv[1] === 'run' && (argv[2] === 'typecheck' || argv[2] === 'build')) return argv[0] === 'npm' ? 'npm-script' : 'pnpm-script';
  return null;
}

function safePath(value: string): boolean {
  return typeof value === 'string' && value.length > 0 && value.length <= 180 && !value.includes('..') && !value.startsWith('/') && !value.startsWith('\\') && !/[\x00-\x1f"'`$;&|<>]/.test(value);
}

async function runTypecheck(root: string, signal: AbortSignal, runner: RunnerId): Promise<RunnerResult> {
  const local = path.join(root, 'node_modules', 'typescript', 'lib', 'tsc.js');
  const host = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../node_modules/typescript/lib/tsc.js');
  const tsc = existsSync(local) ? local : existsSync(host) ? host : '';
  if (!tsc) return { runner, disposition: 'unavailable', ok: false, exitCode: null, summary: 'TypeScript is not available.' };
  const result = await spawnCaptured(process.execPath, [tsc, '--noEmit', '--pretty', 'false'], root, signal, 120_000);
  return { runner, disposition: 'ran', ok: result.ok, exitCode: result.exitCode, summary: result.text || 'Typecheck finished.' };
}

async function runNextBuild(root: string, signal: AbortSignal, runner: RunnerId): Promise<RunnerResult> {
  const binary = path.join(root, 'node_modules', 'next', 'dist', 'bin', 'next');
  if (!existsSync(binary)) return { runner, disposition: 'unavailable', ok: false, exitCode: null, summary: 'The local next binary is not installed.' };
  const result = await spawnCaptured(process.execPath, [binary, 'build'], root, signal, 360_000);
  return { runner, disposition: 'ran', ok: result.ok, exitCode: result.exitCode, summary: result.text || 'Next build finished.' };
}

async function runHttpHealth(url: string, status: string, signal: AbortSignal): Promise<RunnerResult> {
  const result = await probeHttpHealth(url, Number(status), 8_000, signal);
  return { runner: 'http-health', disposition: 'ran', ok: result.ok, exitCode: result.ok ? 0 : 1, summary: result.summary };
}

async function runPlaywrightPreview(previewId: string): Promise<RunnerResult> {
  const result = await launchPreviewProbe(previewId);
  return { runner: 'playwright', disposition: 'ran', ok: result.ok, exitCode: result.ok ? 0 : 1, summary: result.summary };
}

async function runAllowedScript(root: string, runner: 'npm-script' | 'pnpm-script', script: string, signal: AbortSignal): Promise<RunnerResult> {
  let body = '';
  try {
    const parsed = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8')) as { scripts?: Record<string, string> };
    body = parsed.scripts?.[script] ?? '';
  } catch {
    return { runner, disposition: 'ran', ok: false, exitCode: 1, summary: 'package.json could not be read.' };
  }
  if (body === 'tsc --noEmit') return runTypecheck(root, signal, runner);
  if (body === 'next build') return runNextBuild(root, signal, runner);
  return { runner, disposition: 'ran', ok: false, exitCode: 1, summary: 'Package script is not an allowed verification command.' };
}

async function runPython(root: string, args: string[], runner: RunnerId, signal: AbortSignal): Promise<RunnerResult> {
  const executable = await resolvePython();
  if (!executable) return { runner, disposition: 'unavailable', ok: false, exitCode: null, summary: 'Python is not available on PATH.' };
  const result = await spawnCaptured(executable, args, root, signal, TIMEOUT_MS);
  return { runner, disposition: 'ran', ok: result.ok, exitCode: result.exitCode, summary: result.text };
}

export async function checkOpenApi(root: string, contractPath: string, sourcePath: string): Promise<RunnerResult> {
  if (!safePath(contractPath)) return { runner: 'openapi-check', disposition: 'ran', ok: false, exitCode: 1, summary: 'OpenAPI contract path is not allowed.' };
  let raw = '';
  try {
    raw = await readFile(path.join(root, ...contractPath.split('/')), 'utf8');
  } catch {
    return { runner: 'openapi-check', disposition: 'ran', ok: false, exitCode: 1, summary: 'OpenAPI contract file is missing.' };
  }
  let parsed: { paths?: Record<string, unknown> };
  try {
    parsed = JSON.parse(raw) as { paths?: Record<string, unknown> };
  } catch {
    return { runner: 'openapi-check', disposition: 'ran', ok: false, exitCode: 1, summary: 'OpenAPI contract is not JSON.' };
  }
  const paths = Object.keys(parsed.paths ?? {});
  if (!paths.length) return { runner: 'openapi-check', disposition: 'ran', ok: false, exitCode: 1, summary: 'OpenAPI contract has no paths.' };
  if (sourcePath && safePath(sourcePath)) {
    try {
      const source = await readFile(path.join(root, ...sourcePath.split('/')), 'utf8');
      const missing = paths.filter(item => item !== '/health' && !source.includes(item.split('/{')[0]));
      if (missing.length) return { runner: 'openapi-check', disposition: 'ran', ok: false, exitCode: 1, summary: `Source is missing routes: ${missing.join(', ')}` };
    } catch {
      return { runner: 'openapi-check', disposition: 'ran', ok: false, exitCode: 1, summary: 'API source file is missing.' };
    }
  }
  return { runner: 'openapi-check', disposition: 'ran', ok: true, exitCode: 0, summary: `OpenAPI paths: ${paths.join(', ')}` };
}

export async function runPostgresSchema(root: string, relativeSql: string, signal: AbortSignal): Promise<RunnerResult> {
  if (!safePath(relativeSql)) return { runner: 'postgres-schema', disposition: 'ran', ok: false, exitCode: 1, summary: 'Schema path is not allowed.' };
  let sql = '';
  try {
    sql = await readFile(path.join(root, ...relativeSql.split('/')), 'utf8');
  } catch {
    return { runner: 'postgres-schema', disposition: 'ran', ok: false, exitCode: 1, summary: 'Schema file is missing.' };
  }
  if (!/create\s+table/i.test(sql)) return { runner: 'postgres-schema', disposition: 'ran', ok: false, exitCode: 1, summary: 'Schema does not create a table.' };
  const docker = await commandOnPath('docker');
  if (!docker) return { runner: 'postgres-schema', disposition: 'unavailable', ok: false, exitCode: null, summary: 'Docker is not available, so PostgreSQL was not started.' };
  return applySqlInPostgres(sql, signal, 'postgres-schema');
}

export async function verifyPostgresFixture(signal: AbortSignal = new AbortController().signal): Promise<RunnerResult> {
  const docker = await commandOnPath('docker');
  if (!docker) return { runner: 'postgres-schema', disposition: 'unavailable', ok: false, exitCode: null, summary: 'Docker is not available, so PostgreSQL was not started.' };
  return withPostgres(signal, async exec => {
    const schema = await exec("CREATE TABLE projects (id int PRIMARY KEY, name text UNIQUE NOT NULL);\nCREATE TABLE tasks (id int PRIMARY KEY, project_id int NOT NULL REFERENCES projects(id), title text NOT NULL);\n");
    if (!schema.ok) return schema;
    const accepted = await exec("INSERT INTO projects (id, name) VALUES (1, 'alpha');\nINSERT INTO tasks (id, project_id, title) VALUES (1, 1, 'write');\n");
    if (!accepted.ok) return { ...accepted, summary: `Valid insert failed. ${accepted.summary}` };
    const rejected = await exec("INSERT INTO tasks (id, project_id, title) VALUES (2, 99, 'missing');\n");
    if (rejected.ok) return { runner: 'postgres-schema', disposition: 'ran', ok: false, exitCode: 0, summary: 'Foreign key violation was accepted.' };
    const duplicate = await exec("INSERT INTO projects (id, name) VALUES (2, 'alpha');\n");
    if (duplicate.ok) return { runner: 'postgres-schema', disposition: 'ran', ok: false, exitCode: 0, summary: 'Unique violation was accepted.' };
    return { runner: 'postgres-schema', disposition: 'ran', ok: true, exitCode: 0, summary: 'PostgreSQL applied the schema, accepted a valid insert, and rejected foreign-key and unique violations.' };
  });
}

async function applySqlInPostgres(sql: string, signal: AbortSignal, runner: RunnerId): Promise<RunnerResult> {
  return withPostgres(signal, exec => exec(sql), runner);
}

async function withPostgres(signal: AbortSignal, run: (exec: (sql: string) => Promise<RunnerResult>) => Promise<RunnerResult>, runner: RunnerId = 'postgres-schema'): Promise<RunnerResult> {
  const name = `deplai-pg-${Math.random().toString(16).slice(2, 10)}`;
  const password = `pw_${Math.random().toString(16).slice(2)}`;
  const started = await spawnCaptured('docker', ['run', '-d', '--rm', '--name', name, '--network', 'none', '-e', `POSTGRES_PASSWORD=${password}`, '-e', 'POSTGRES_USER=preview', '-e', 'POSTGRES_DB=preview', '--memory', '512m', '--pids-limit', '256', 'postgres:16-alpine'], tmpdir(), signal, 120_000);
  if (!started.ok) return { runner, disposition: 'ran', ok: false, exitCode: started.exitCode, summary: `PostgreSQL container did not start. ${started.text}` };
  try {
    const ready = await waitForPostgres(name, signal);
    if (!ready.ok) return { runner, disposition: 'ran', ok: false, exitCode: 1, summary: ready.text };
    return await run(sql => execSql(name, sql, signal, runner));
  } finally {
    await spawnCaptured('docker', ['rm', '-f', name], tmpdir(), signal, 20_000);
  }
}

async function execSql(name: string, sql: string, signal: AbortSignal, runner: RunnerId): Promise<RunnerResult> {
  const dir = await mkdtemp(path.join(tmpdir(), 'deplai-sql-'));
  const script = path.join(dir, 'check.sql');
  await writeFile(script, sql, 'utf8');
  const copied = await spawnCaptured('docker', ['cp', script, `${name}:/tmp/check.sql`], tmpdir(), signal, 20_000);
  await rm(dir, { recursive: true, force: true });
  if (!copied.ok) return { runner, disposition: 'ran', ok: false, exitCode: copied.exitCode, summary: copied.text };
  const exec = await spawnCaptured('docker', ['exec', name, 'psql', '-U', 'preview', '-d', 'preview', '-v', 'ON_ERROR_STOP=1', '-f', '/tmp/check.sql'], tmpdir(), signal, 30_000);
  return { runner, disposition: 'ran', ok: exec.ok, exitCode: exec.exitCode, summary: exec.text || `exit ${exec.exitCode ?? 'null'}` };
}

async function waitForPostgres(name: string, signal: AbortSignal): Promise<{ ok: boolean; text: string }> {
  let stable = 0;
  let last = 'PostgreSQL did not become ready.';
  for (let attempt = 0; attempt < 40; attempt += 1) {
    if (signal.aborted) return { ok: false, text: 'Cancelled while waiting for PostgreSQL.' };
    const probe = await spawnCaptured('docker', ['exec', name, 'psql', '-U', 'preview', '-d', 'preview', '-tAc', 'SELECT 1'], tmpdir(), signal, 8_000);
    last = probe.text || last;
    if (probe.ok && /\b1\b/.test(probe.text)) {
      stable += 1;
      if (stable >= 2) return probe;
    } else {
      stable = 0;
      if (/no such container|is not running/i.test(probe.text)) return { ok: false, text: probe.text };
    }
    await new Promise(resolve => setTimeout(resolve, 400));
  }
  return { ok: false, text: last };
}

let pythonPath: string | null | undefined;

export async function resolvePython(): Promise<string | null> {
  if (pythonPath !== undefined) return pythonPath;
  const names = process.platform === 'win32' ? ['python', 'py'] : ['python3', 'python'];
  const candidates: string[] = [];
  for (const name of names) {
    for (const located of await commandsOnPath(name)) {
      if (!candidates.includes(located)) candidates.push(located);
    }
  }
  const signal = new AbortController().signal;
  for (const executable of candidates) {
    const probe = await spawnCaptured(executable, ['-c', 'import pytest'], tmpdir(), signal, 12_000);
    if (probe.ok) {
      pythonPath = executable;
      return executable;
    }
  }
  pythonPath = candidates[0] ?? null;
  return pythonPath;
}

async function commandOnPath(command: string): Promise<string | null> {
  const [first] = await commandsOnPath(command);
  return first ?? null;
}

async function commandsOnPath(command: string): Promise<string[]> {
  const probe = process.platform === 'win32' ? 'where.exe' : 'which';
  const result = await spawnCaptured(probe, [command], tmpdir(), new AbortController().signal, 5_000);
  if (!result.ok) return [];
  return result.text.split(/\r?\n/).map(item => item.trim()).filter(item => item && !item.startsWith('INFO:'));
}

function spawnCaptured(executable: string, args: string[], cwd: string, signal: AbortSignal, timeoutMs: number): Promise<{ ok: boolean; exitCode: number | null; text: string }> {
  return new Promise(resolve => {
    let child;
    try {
      child = spawn(executable, args, { cwd, shell: false, windowsHide: true, signal, env: runnerEnv() });
    } catch (error) {
      resolve({ ok: false, exitCode: null, text: error instanceof Error ? error.message : 'Runner failed to start' });
      return;
    }
    let text = '';
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.stdout.on('data', chunk => { text = (text + String(chunk)).slice(-SUMMARY); });
    child.stderr.on('data', chunk => { text = (text + String(chunk)).slice(-SUMMARY); });
    child.on('error', error => {
      clearTimeout(timer);
      resolve({ ok: false, exitCode: null, text: error.message });
    });
    child.on('close', code => {
      clearTimeout(timer);
      resolve({ ok: code === 0, exitCode: code, text: text.slice(0, SUMMARY) });
    });
  });
}

function runnerEnv(): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? '',
    Path: process.env.Path ?? process.env.PATH ?? '',
    SYSTEMROOT: process.env.SYSTEMROOT ?? '',
    SystemRoot: process.env.SystemRoot ?? process.env.SYSTEMROOT ?? '',
    PATHEXT: process.env.PATHEXT ?? '',
    COMSPEC: process.env.COMSPEC ?? '',
  } as NodeJS.ProcessEnv;
}
