import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { findProductionPersistenceFallback } from './persistence-policy';
import { compileDatabaseChecks } from './database-verification';
import type { DatabaseContract, OpenApiContract } from './contract-compiler';
import { openApiContractGaps, type LiveOpenApiDocument } from './openapi-verification';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchPreviewProbe } from './browser-acceptance';
import { preparePythonVerificationEnvironment } from './python-verification-env';
import { isLoopbackPreviewUrl, probeHttpHealth } from './preview-http';
import { loadVerificationPrincipal, type VerificationPrincipal } from './verification-principal';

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
  | 'python-static'
  | 'postgres-schema'
  | 'postgres-migration'
  | 'postgres-api'
  | 'http-health'
  | 'playwright'
  | 'lint'
  | 'openapi-check';

export type VerificationFailureClass = 'generated_code' | 'infrastructure';

export type RunnerResult = {
  runner: RunnerId | 'unavailable';
  disposition: 'ran' | 'unavailable';
  ok: boolean;
  exitCode: number | null;
  summary: string;
  failureClass?: VerificationFailureClass;
};

export type PytestClassification = {
  ok: boolean;
  code: 'TESTS_NOT_COLLECTED' | 'TESTS_ALL_SKIPPED' | 'PYTEST_FAILED' | null;
  summary: string;
};

const SUMMARY = 4_000;
const TIMEOUT_MS = 60_000;

/** Keeps the first node:test assertion. A success-path form reset must not be reported as a failure clear. */
export function describeNodeTestOutcome(text: string, exitCode: number | null): string {
  if (exitCode === 0) return text.slice(0, 1_200);
  const normalized = text.replace(/\r\n/g, '\n');
  const failed = /[✖×]\s+(.+?)\s+\([\d.]+m?s\)/.exec(normalized)?.[1]
    ?? /^not ok \d+ - (.+)$/m.exec(normalized)?.[1]
    ?? 'unknown';
  const assertion = /AssertionError(?: \[ERR_ASSERTION\])?: ([^\n]+)/.exec(normalized)?.[1]?.trim() ?? 'not shown';
  const lines = [
    'NODE_TEST_FAILURE',
    `FIRST FAILURE: ${failed.trim()}`,
    `ROOT ASSERTION: ${assertion}`,
  ];
  // Node 22's TAP reporter renders thrown test errors as `error: 'message'`
  // instead of an `Error: message` stack line. Preserve that exact verifier
  // evidence so a bounded repair turn can quote and act on it.
  const error = /(?:^|\n)\s*#?\s*error:\s*['"]([^'"\n]+)['"]/im.exec(normalized)?.[1]?.trim()
    ?? /\b(?:Error|TypeError|ReferenceError|SyntaxError): ([^\n]+)/.exec(normalized)?.[1]?.trim();
  if (error) lines.push(`ROOT ERROR: ${redactDiagnostic(error)}`);
  if (/must not clear values|setValues\(\{\}\)/.test(normalized)) {
    lines.push('FORM_VALUES_KEPT: setValues({}) after a successful await onSubmit is the success reset. A slice from const handleSubmit to return ( includes that line and fails a correct handler. Edit the test so only the catch path is forbidden from calling setValues. Keep the success reset in the try block.');
  }
  lines.push('code: NODE_TEST_FAILED');
  return lines.join('\n').slice(0, 1_200);
}

function redactDiagnostic(value: string): string {
  return value
    .replace(/(?:mongodb(?:\+srv)?|postgres(?:ql)?):\/\/\S+/gi, '[redacted connection string]')
    .replace(/\b(authorization|api[_-]?key|token|password|secret)\s*[:=]\s*[^\s,;]+/gi, '$1=[redacted]')
    .slice(0, 400);
}

export function isTypedVerificationArgv(argv: readonly string[]): boolean {
  return classifyArgv(argv) !== null;
}

export async function runTypedVerification(root: string, argv: readonly string[], signal: AbortSignal): Promise<RunnerResult | null> {
  const kind = classifyArgv(argv);
  if (!kind) return null;
  if (kind === 'python-compile') return runPython(root, ['-m', 'py_compile', ...argv.slice(3)], 'python-compile', signal);
  if (kind === 'python-static') return runPythonStatic(root, argv[1] ?? '', signal);
  if (kind === 'pytest' || kind === 'fastapi-test') return runPython(root, ['-m', 'pytest', ...argv.slice(3)], kind, signal);
  if (kind === 'openapi-check') return checkOpenApi(root, argv[1] ?? '', argv[2] ?? '');
  if (kind === 'postgres-schema' || kind === 'postgres-migration') return runPostgresSchema(root, argv[1] ?? '', signal);
  if (kind === 'postgres-api') return runPostgresApi(root, argv[1] ?? '', argv[2] ?? '', signal);
  if (kind === 'typescript-typecheck') return runTypecheck(root, signal, 'typescript-typecheck');
  if (kind === 'next-build') return runNextBuild(root, signal, 'next-build');
  if (kind === 'http-health') return runHttpHealth(argv[1] ?? '', argv[2] ?? '', signal);
  if (kind === 'playwright') return runPlaywrightPreview(argv[2] ?? '');
  if (kind === 'npm-script' || kind === 'pnpm-script') return runAllowedScript(root, kind, argv[2] ?? '', signal);
  return { runner: 'unavailable', disposition: 'unavailable', ok: false, exitCode: null, summary: 'Verification runner is registered but not executable in this call.' };
}

function classifyArgv(argv: readonly string[]): RunnerId | null {
  if (argv.length >= 3 && argv[0] === 'python' && argv[1] === '-m' && argv[2] === 'py_compile' && argv.slice(3).every(safePath)) return 'python-compile';
  if (argv.length === 2 && argv[0] === 'python-static' && safePath(argv[1])) return 'python-static';
  if (argv.length >= 3 && argv[0] === 'python' && argv[1] === '-m' && argv[2] === 'pytest' && argv.slice(3).every(safePath)) return 'pytest';
  if ((argv.length === 2 || argv.length === 3) && argv[0] === 'openapi-check' && argv.slice(1).every(safePath)) return 'openapi-check';
  if (argv.length === 2 && argv[0] === 'postgres-schema' && safePath(argv[1])) return 'postgres-schema';
  if (argv.length === 3 && argv[0] === 'postgres-api' && safePath(argv[1]) && safePath(argv[2])) return 'postgres-api';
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
  if (!executable) return { runner, disposition: 'unavailable', ok: false, exitCode: null, summary: 'Python is not available on PATH.', failureClass: 'infrastructure' };
  if (runner === 'pytest' || runner === 'fastapi-test') return runPytest(root, args.slice(2), runner, executable, signal);
  const result = await spawnCaptured(executable, args, root, signal, TIMEOUT_MS);
  return { runner, disposition: 'ran', ok: result.ok, exitCode: result.exitCode, summary: result.text, failureClass: result.ok ? undefined : 'generated_code' };
}

async function runPythonStatic(root: string, target: string, signal: AbortSignal): Promise<RunnerResult> {
  const basePython = await resolvePython();
  if (!basePython) return { runner: 'python-static', disposition: 'unavailable', ok: false, exitCode: null, summary: 'Python is not available for static verification.', failureClass: 'infrastructure' };
  const env = await preparePythonVerificationEnvironment({ root, target, basePython, signal });
  if (!env.ok) return { runner: 'python-static', disposition: 'ran', ok: false, exitCode: 1, summary: env.summary, failureClass: env.failureClass };
  if (!env.manifestPresent) return { runner: 'python-static', disposition: 'ran', ok: false, exitCode: 1, summary: 'The generated API dependency manifest is missing.', failureClass: 'generated_code' };
  const ruff = path.join(path.dirname(env.python), process.platform === 'win32' ? 'ruff.exe' : 'ruff');
  if (!existsSync(ruff)) return { runner: 'python-static', disposition: 'unavailable', ok: false, exitCode: null, summary: 'Ruff was not installed in the isolated verifier environment.', failureClass: 'infrastructure' };
  const result = await spawnCaptured(ruff, ['check', '--isolated', '--select', 'F821,F822,F823', target], root, signal, 30_000);
  return { runner: 'python-static', disposition: 'ran', ok: result.ok, exitCode: result.exitCode, summary: result.ok ? 'Dependency integrity, imports, and Ruff correctness checks passed.' : result.text.slice(0, SUMMARY), failureClass: result.ok ? undefined : 'generated_code' };
}

async function runPytest(root: string, targets: string[], runner: RunnerId, basePython: string, signal: AbortSignal): Promise<RunnerResult> {
  const target = targets[0] || '.';
  const env = await preparePythonVerificationEnvironment({ root, target, basePython, signal });
  if (!env.ok) return { runner, disposition: 'ran', ok: false, exitCode: 1, summary: env.summary, failureClass: env.failureClass };
  const testFiles = await discoverTestFiles(root, target);
  const extra: Record<string, string> = env.manifestPresent ? { PYTHONNOUSERSITE: '1', PYTHONDONTWRITEBYTECODE: '1', COLUMNS: '200' } : { PYTHONDONTWRITEBYTECODE: '1', COLUMNS: '200' };
  const isolated = await testsUseIsolatedDatabase(root, testFiles);
  let container = '';
  let password = '';
  try {
    if (isolated) {
      const database = await publishPostgres(signal, 'deplai-pgtest');
      if (!database.ok) {
        const missingDocker = database.exitCode == null && /Docker is not available/.test(database.summary);
        return {
          runner,
          disposition: missingDocker ? 'unavailable' : 'ran',
          ok: false,
          exitCode: database.exitCode,
          summary: database.summary,
          failureClass: 'infrastructure',
        };
      }
      container = database.name;
      password = database.password;
      extra.TEST_DATABASE_URL = database.url;
      const schema = await readOptionalText(root, 'database/schema.sql');
      if (schema != null) {
        const applied = await execSql(container, schema, signal, 'postgres-schema');
        if (!applied.ok) return { runner, disposition: 'ran', ok: false, exitCode: applied.exitCode, summary: `Test database schema did not apply. ${redactProbe(applied.summary, password)}`, failureClass: 'generated_code' };
      }
    }
    const result = await spawnCaptured(env.python, ['-m', 'pytest', '-ra', '-p', 'no:cacheprovider', '--tb=short', ...targets], root, signal, TIMEOUT_MS, extra, 'pytest');
    const evidence = redactSecrets(result.text, password);
    const described = describePytestOutcome({ text: evidence, exitCode: result.exitCode, target, testFiles });
    let summary = described.summary;
    if (!described.ok && described.code === 'PYTEST_FAILED') {
      const snippets = await pytestRelevantSource(root, evidence);
      if (snippets) summary = `${described.summary}\n${snippets}`;
    }
    return { runner, disposition: 'ran', ok: described.ok, exitCode: result.exitCode, summary, failureClass: described.ok ? undefined : 'generated_code' };
  } finally {
    if (container) await spawnCaptured('docker', ['rm', '-f', container], tmpdir(), new AbortController().signal, 20_000);
  }
}

async function testsUseIsolatedDatabase(root: string, files: string[]): Promise<boolean> {
  for (const relative of files) {
    const text = await readOptionalText(root, relative);
    if (text?.includes('TEST_DATABASE_URL')) return true;
  }
  return false;
}

async function readOptionalText(root: string, relative: string): Promise<string | null> {
  if (!safePath(relative)) return null;
  try {
    return await readFile(path.join(root, ...relative.split('/')), 'utf8');
  } catch {
    return null;
  }
}

async function publishPostgres(signal: AbortSignal, namePrefix: string): Promise<{ ok: true; name: string; url: string; password: string } | { ok: false; exitCode: number | null; summary: string }> {
  const docker = await commandOnPath('docker');
  if (!docker) return { ok: false, exitCode: null, summary: 'Docker is not available, so PostgreSQL was not started.' };
  const name = `${namePrefix}-${Math.random().toString(16).slice(2, 10)}`;
  const password = `pw_${Math.random().toString(16).slice(2)}`;
  const started = await spawnCaptured('docker', ['run', '-d', '--rm', '--name', name, '-p', '127.0.0.1::5432', '-e', `POSTGRES_PASSWORD=${password}`, '-e', 'POSTGRES_USER=preview', '-e', 'POSTGRES_DB=preview', '--memory', '512m', '--pids-limit', '256', 'postgres:16-alpine'], tmpdir(), signal, 120_000);
  if (!started.ok) return { ok: false, exitCode: started.exitCode, summary: `PostgreSQL container did not start. ${redactProbe(started.text, password)}` };
  const ready = await waitForPostgres(name, signal);
  if (!ready.ok) {
    await spawnCaptured('docker', ['rm', '-f', name], tmpdir(), new AbortController().signal, 20_000);
    return { ok: false, exitCode: 1, summary: redactProbe(ready.text, password) };
  }
  const mapped = await spawnCaptured('docker', ['port', name, '5432'], tmpdir(), signal, 10_000);
  const port = /:(\d+)/.exec(mapped.text)?.[1];
  if (!port) {
    await spawnCaptured('docker', ['rm', '-f', name], tmpdir(), new AbortController().signal, 20_000);
    return { ok: false, exitCode: 1, summary: 'PostgreSQL did not publish a local port.' };
  }
  return { ok: true, name, url: `postgresql://preview:${password}@127.0.0.1:${port}/preview`, password };
}

const PYTEST_RAW_LIMIT = 24_000;
const PYTEST_FIRST_LIMIT = 1_600;
const PYTEST_SUMMARY_LIMIT = 1_200;
const PYTEST_HEADER_LIMIT = 600;
const PYTEST_FOOTER_LIMIT = 500;
const PYTEST_WINDOW_LIMIT = 8_000;
const CASCADE_EXCEPTION = /InFailedSqlTransaction|current transaction is aborted/i;

export function describePytestOutcome(input: { text: string; exitCode: number | null; target: string; testFiles: string[] }): PytestClassification {
  const text = input.text.replace(/\r\n/g, '\n');
  const collectedLine = text.match(/^collected .+$/m)?.[0] ?? '';
  const footer = text.match(/^.*\bin [\d.]+s\b.*$/m)?.[0] ?? '';
  const collected = countIn(collectedLine, /(\d+)\s+items?/);
  const passed = countIn(footer, /(\d+)\s+passed/) ?? 0;
  const failed = countIn(footer, /(\d+)\s+failed/) ?? 0;
  const skipped = countIn(footer, /(\d+)\s+skipped/) ?? countIn(collectedLine, /(\d+)\s+skipped/) ?? 0;
  const errors = countIn(footer, /(\d+)\s+errors?/) ?? countIn(collectedLine, /(\d+)\s+errors?/) ?? 0;
  const reasons = [...text.matchAll(/^SKIPPED \[\d+\] (.+)$/gm)].map(match => match[1]?.trim() ?? '').filter(Boolean).slice(0, 8);
  const collectionErrorLines = [...text.matchAll(/^(?:ERROR\s+.+|E\s+\S.+)$/gm)].map(match => match[0].trim()).slice(0, 8);
  const lines = [
    `target: ${input.target}`,
    `test files discovered: ${input.testFiles.length ? input.testFiles.join(', ') : 'none'}`,
    `collected: ${collected ?? 'unknown'}`,
    `passed: ${passed}`,
    `failed: ${failed}`,
    `skipped: ${skipped}`,
    `collection errors: ${collectionErrorLines.length ? collectionErrorLines.join(' | ') : errors || 'none'}`,
    'skip reasons:',
    ...(reasons.length ? reasons.map(reason => `- ${reason}`) : ['- none']),
    `pytest exit: ${input.exitCode ?? 'null'}`,
  ];
  if (input.exitCode === 5 || collected === 0) {
    return { ok: false, code: 'TESTS_NOT_COLLECTED', summary: ['TESTS_NOT_COLLECTED', ...lines, 'code: TESTS_NOT_COLLECTED'].join('\n') };
  }
  if ((collected ?? 0) > 0 && failed === 0 && errors === 0 && passed === 0 && skipped >= (collected ?? 0)) {
    return { ok: false, code: 'TESTS_ALL_SKIPPED', summary: ['TESTS_ALL_SKIPPED', ...lines, 'A required suite cannot pass by skipping every test.', 'code: TESTS_ALL_SKIPPED'].join('\n') };
  }
  if (input.exitCode === 0 && failed === 0 && errors === 0 && passed > 0) {
    const body = text.length > 1_500 ? text.slice(-1_500) : text;
    return { ok: true, code: null, summary: body };
  }
  const diagnosis = pytestDiagnosis(text, input.target);
  const exceptions = exceptionEvidence(text);
  const root = exceptions[0] ?? '';
  const frames = tracebackFrames(text);
  const summary = [
    ...diagnosis,
    'PYTEST_FAILURE',
    `FIRST FAILURE: ${firstFailingTest(text)}`,
    `ROOT EXCEPTION: ${root || 'not shown'}`,
    `SQL: ${sqlExcerpt(text, root)}`,
    `SECONDARY FAILURES: ${secondaryFailures(text, root)}`,
    `SUMMARY: ${countedResult(passed, failed, errors)}`,
    frames.length ? `RELEVANT SOURCE: ${frames.join(', ')}` : '',
    'code: PYTEST_FAILED',
  ].filter(Boolean).join('\n');
  return { ok: false, code: 'PYTEST_FAILED', summary };
}

/** Names a missing symbol the generated tests call and the module that should define it. */
export function pytestDiagnosis(text: string, target = ''): string[] {
  const dir = target.endsWith('.py') ? target.split('/').slice(0, -1).join('/') : target.replace(/\/+$/, '');
  const lines: string[] = [];
  if (/list_iterator' object has no attribute 'cursor'/.test(text)) {
    lines.push('DB_OVERRIDE_GENERATOR: dependency_overrides[get_db] must be a generator function that yields the connection. Returning iter([conn]) injects a list_iterator. Use def override(): yield conn, with commit on success and rollback() in except or finally.');
  }
  if (/DATABASE_URL is not set/.test(text)) {
    lines.push('TEST_DATABASE_OVERRIDE: pytest sets TEST_DATABASE_URL and does not set DATABASE_URL. Override get_db in the test so it connects with os.environ["TEST_DATABASE_URL"], commits on success, and rolls back in except or finally. Leave production database_url() reading DATABASE_URL only.');
  }
  if (/X-User-Id|Missing identity|Unknown user identity/.test(text)) {
    lines.push('TEST_IDENTITY_HEADER: send the identity header the route already requires, using a user row inserted on the test connection. Keep the 401 for an unknown identity.');
  }
  const seen = new Set<string>();
  const missing = [
    ...[...text.matchAll(/AttributeError: module '([A-Za-z_][\w.]*)' has no attribute '([A-Za-z_]\w*)'/g)].map(match => ({ module: match[1], symbol: match[2] })),
    ...[...text.matchAll(/ImportError: cannot import name '([A-Za-z_]\w*)' from '([A-Za-z_][\w.]*)'/g)].map(match => ({ module: match[2], symbol: match[1] })),
  ];
  for (const item of missing) {
    const key = `${item.module}.${item.symbol}`;
    if (seen.has(key) || seen.size >= 4) continue;
    seen.add(key);
    const base = `${item.module.split('.').join('/')}.py`;
    const file = dir && safePath(dir) ? `${dir}/${base}` : base;
    lines.push(`MISSING_BACKEND_SYMBOL: the tests reference ${key}, but ${file} does not define ${item.symbol}.`);
    lines.push(`Define ${item.symbol} in ${file}, or change the tests to use a symbol ${file} already defines.`);
  }
  return lines;
}

function exceptionEvidence(text: string): string[] {
  const lines: string[] = [];
  for (const match of text.matchAll(/^E\s+(\S.{0,220})$/gm)) {
    const line = match[1].trim();
    if (!isExceptionEvidence(line)) continue;
    lines.push(line);
  }
  if (lines.length) return lines;
  for (const item of summaryFailures(text)) {
    if (!lines.includes(item.detail)) lines.push(item.detail);
  }
  return lines;
}

function isExceptionEvidence(line: string): boolean {
  if (/^(?:DETAIL|HINT|CONTEXT|SQL|LINE \d+)\s*:/i.test(line)) return false;
  if (/^[+\-?](?:\s|$)/.test(line)) return false;
  return true;
}

function isCascadeException(line: string): boolean {
  return CASCADE_EXCEPTION.test(line);
}

function summaryFailures(text: string): Array<{ test: string; detail: string }> {
  const rows: Array<{ test: string; detail: string }> = [];
  for (const match of text.matchAll(/^(?:ERROR|FAILED)\s+\S+::([A-Za-z_]\w*)\s+-\s+(.+)$/gm)) {
    if (match[1] && match[2]) rows.push({ test: match[1], detail: match[2].trim() });
  }
  return rows;
}

function firstFailingTest(text: string): string {
  const found: Array<{ index: number; name: string }> = [];
  const consider = (pattern: RegExp) => {
    const match = pattern.exec(text);
    if (match?.[1] && match.index != null) found.push({ index: match.index, name: match[1] });
  };
  consider(/ERROR at (?:setup|teardown) of ([A-Za-z_]\w*)/);
  consider(/_{5,}\s+(test_[A-Za-z0-9_]+)\s+_{5,}/);
  consider(/^(?:ERROR|FAILED)\s+\S+::([A-Za-z_]\w+)/m);
  found.sort((left, right) => left.index - right.index);
  return found[0]?.name ?? 'unknown';
}

function sqlExcerpt(text: string, root: string): string {
  const at = root ? text.indexOf(root) : -1;
  const before = at > 0 ? text.slice(Math.max(0, at - 900), at) : '';
  const rows = before.split('\n').map(line => line.trim()).filter(line => /\b(?:INSERT|UPDATE|DELETE|SELECT|ALTER|CREATE|execute)\b/i.test(line));
  if (!rows.length) return 'not shown';
  return rows.slice(-4).join(' ').replace(/\s+/g, ' ').slice(0, 280);
}

function secondaryFailures(text: string, root: string): string {
  if (!root || isCascadeException(root) || !CASCADE_EXCEPTION.test(text)) return 'none';
  const fromSummary = summaryFailures(text).filter(item => isCascadeException(item.detail)).length;
  const fromBody = exceptionEvidence(text).slice(1).filter(isCascadeException).length;
  const count = Math.max(fromSummary, fromBody);
  if (!count) return 'none';
  return `${count} later errors are InFailedSqlTransaction because the transaction stayed aborted`;
}

function countedResult(passed: number, failed: number, errors: number): string {
  const parts: string[] = [];
  if (passed) parts.push(`${passed} passed`);
  if (failed) parts.push(`${failed} failed`);
  if (errors) parts.push(`${errors} ${errors === 1 ? 'error' : 'errors'}`);
  return parts.join(' / ') || 'no counted results';
}

function tracebackFrames(text: string): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  for (const match of text.matchAll(/((?:apps|database|testing|\.deplai)[/\\][A-Za-z0-9_.\\/-]+\.py):(\d+)/g)) {
    const file = match[1]?.replace(/\\/g, '/');
    const line = match[2];
    if (!file || !line || seen.has(file) || !safePath(file)) continue;
    seen.add(file);
    found.push(`${file}:${line}`);
    if (found.length >= 2) break;
  }
  return found;
}

/** Bounded source around the first traceback frames so repair can edit without rereading the whole file. */
export async function pytestRelevantSource(root: string, evidence: string): Promise<string> {
  const frames: Array<{ file: string; line: number }> = [];
  const seen = new Set<string>();
  for (const match of evidence.matchAll(/((?:apps|database|testing|\.deplai)[/\\][A-Za-z0-9_.\\/-]+\.py):(\d+)/g)) {
    const file = match[1]?.replace(/\\/g, '/') ?? '';
    const line = Number(match[2]);
    if (!file || !Number.isInteger(line) || line < 1 || seen.has(file) || frames.length >= 2 || !safePath(file)) continue;
    seen.add(file);
    frames.push({ file, line });
  }
  const blocks: string[] = [];
  for (const frame of frames) {
    const source = await readOptionalText(root, frame.file);
    if (source == null) continue;
    const rows = source.split(/\r?\n/);
    const start = Math.max(1, frame.line - 4);
    const end = Math.min(rows.length, start + 11);
    const snippet = rows.slice(start - 1, end).map((row, index) => `${start + index}|${row}`).join('\n');
    blocks.push(`${frame.file}:${frame.line}\n${snippet}`);
  }
  return blocks.join('\n').slice(0, 1_400);
}

function countIn(text: string, pattern: RegExp): number | null {
  const match = pattern.exec(text);
  if (!match?.[1]) return null;
  const value = Number(match[1]);
  return Number.isFinite(value) ? value : null;
}

async function discoverTestFiles(root: string, target: string): Promise<string[]> {
  if (!target || target.includes('..') || target.startsWith('/') || target.includes('\\')) return [];
  const full = path.join(root, ...target.split('/'));
  let info;
  try {
    info = await stat(full);
  } catch {
    return [];
  }
  if (info.isFile()) return [target];
  const found: string[] = [];
  await walkTests(full, target, found);
  return found;
}

async function walkTests(dir: string, relative: string, found: string[]): Promise<void> {
  if (found.length >= 40) return;
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (found.length >= 40) return;
    if (entry.name.startsWith('.') || entry.name === '__pycache__' || entry.name === 'node_modules') continue;
    const next = `${relative}/${entry.name}`;
    if (entry.isDirectory()) {
      await walkTests(path.join(dir, entry.name), next, found);
      continue;
    }
    if (entry.isFile() && (entry.name.startsWith('test_') || entry.name.endsWith('_test.py')) && entry.name.endsWith('.py')) found.push(next);
  }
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
    const source = await readApiSource(root, sourcePath);
    if (source == null) return { runner: 'openapi-check', disposition: 'ran', ok: false, exitCode: 1, summary: 'API source file is missing.' };
    const missing = paths.filter(item => item !== '/health' && !source.includes(item.split('/{')[0]));
    if (missing.length) return { runner: 'openapi-check', disposition: 'ran', ok: false, exitCode: 1, summary: `Source is missing routes: ${missing.join(', ')}` };
  }
  return { runner: 'openapi-check', disposition: 'ran', ok: true, exitCode: 0, summary: `OpenAPI paths: ${paths.join(', ')}` };
}

async function readApiSource(root: string, relative: string): Promise<string | null> {
  const full = path.join(root, ...relative.split('/'));
  let info;
  try {
    info = await stat(full);
  } catch {
    return null;
  }
  if (!info.isDirectory()) {
    try {
      return await readFile(full, 'utf8');
    } catch {
      return null;
    }
  }
  const chunks: string[] = [];
  let entries;
  try {
    entries = await readdir(full, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.py') || chunks.length >= 12) continue;
    if (entry.name.startsWith('test_') || entry.name.endsWith('_test.py') || entry.name === 'conftest.py') continue;
    try {
      chunks.push((await readFile(path.join(full, entry.name), 'utf8')).slice(0, 40_000));
    } catch { /* unreadable modules are omitted from the route check */ }
  }
  return chunks.join('\n');
}

const PROBE_SOURCE = `
import base64, hashlib, importlib, json, os, re, secrets, sys, traceback
from pathlib import Path
api = Path(sys.argv[1])
sys.path.insert(0, str(api))
failures = []
notes = []
modules = []
try:
    PRINCIPAL = json.loads(os.environ.get("DEPLAI_VERIFICATION_PRINCIPAL") or "null")
except Exception:
    PRINCIPAL = None
PRINCIPAL_ID = None
PRINCIPAL_PASSWORD = None
try:
    SESSION = json.loads(os.environ.get("DEPLAI_VERIFICATION_SESSION") or "null")
except Exception:
    SESSION = None
AUTH_CHECK = {"done": False}
for path in sorted(api.glob("*.py")):
    name = path.stem
    if name.startswith("test_") or name.endswith("_test") or name == "conftest":
        continue
    try:
        modules.append(importlib.import_module(name))
    except Exception as exc:
        failures.append("import %s: %s" % (name, exc))
def call_write(db, label):
    for method in ("create_project", "create_task", "insert_project", "execute"):
        if not hasattr(db, method):
            continue
        try:
            getattr(db, method)("probe-project")
            return True
        except TypeError as exc:
            failures.append("%s.%s TypeError: %s" % (label, method, exc))
        except Exception as exc:
            failures.append("%s.%s: %s" % (label, method, exc))
    return False

def name_tokens(name):
    out = []
    cur = ""
    prev_lower = False
    for ch in str(name):
        if ch.isalnum():
            if ch.isupper() and prev_lower and cur:
                out.append(cur.lower())
                cur = ""
            cur += ch
            prev_lower = ch.islower() or ch.isdigit()
        else:
            if cur:
                out.append(cur.lower())
            cur = ""
            prev_lower = False
    if cur:
        out.append(cur.lower())
    return out

def principal_value(name):
    if not isinstance(PRINCIPAL, dict) or PRINCIPAL_ID is None:
        return None
    parts = set(name_tokens(name))
    if PRINCIPAL.get("role") and parts & set(PRINCIPAL.get("roleTokens") or []):
        return ("role", PRINCIPAL["role"])
    if parts & set(PRINCIPAL.get("identityTokens") or []):
        if "id" in parts or not PRINCIPAL.get("identityColumn"):
            return ("id", PRINCIPAL_ID)
        return ("identity", PRINCIPAL.get("identity"))
    return None

def check_literals(column, checks):
    found = []
    for definition in checks:
        if definition and re.search(r"\\b%s\\b" % re.escape(column), definition):
            found.extend(re.findall(r"'([^']*)'", definition))
    return found

def contract_names(table, key, singular):
    if not isinstance(PRINCIPAL, dict):
        return set()
    names = []
    mapping = PRINCIPAL.get(key) or {}
    if isinstance(mapping, dict):
        names.extend(mapping.get(table) or [])
    if table == PRINCIPAL.get("table"):
        names.extend(PRINCIPAL.get(singular) or [])
    return set(str(name) for name in names if isinstance(name, str))

def contract_generated(table):
    return contract_names(table, "generatedByTable", "generatedColumns")

def contract_client(table):
    return contract_names(table, "clientByTable", "clientColumns")

def fill_value(column, kind, checks, primary=False):
    literals = check_literals(column, checks)
    if literals:
        return literals[0]
    if kind in ("integer", "bigint", "smallint"):
        if primary:
            return 100000 + (int.from_bytes(os.urandom(3), "big") % 800000)
        return 1
    if kind == "boolean":
        return True
    if kind in ("json", "jsonb"):
        return "{}"
    if "timestamp" in kind or kind == "date":
        return "2020-01-01T00:00:00Z"
    return "value"

def pg_driver():
    try:
        import psycopg
        from psycopg import sql as pg_sql
        return psycopg, pg_sql
    except ImportError:
        import psycopg2
        from psycopg2 import sql as pg_sql
        return psycopg2, pg_sql

def provision_principal():
    global PRINCIPAL_ID, PRINCIPAL_PASSWORD
    if not isinstance(PRINCIPAL, dict):
        return
    table = str(PRINCIPAL.get("table") or "")
    if not re.match(r"^[A-Za-z_][A-Za-z0-9_]*$", table):
        return
    pg, pg_sql = pg_driver()
    conn = pg.connect(os.environ.get("DATABASE_URL", ""))
    conn.autocommit = True
    cur = conn.cursor()
    try:
        cur.execute("""
            SELECT column_name, data_type, is_nullable, column_default, identity_generation
            FROM information_schema.columns
            WHERE table_schema = 'public' AND table_name = %s
            ORDER BY ordinal_position
        """, (table,))
        rows = cur.fetchall()
        if not rows:
            notes.append("PRINCIPAL_UNAVAILABLE table %s is not in the live schema" % table)
            return
        cur.execute("""
            SELECT pg_get_constraintdef(con.oid)
            FROM pg_constraint con
            JOIN pg_class src ON src.oid = con.conrelid
            JOIN pg_namespace n ON n.oid = src.relnamespace
            WHERE n.nspname = 'public' AND con.contype = 'c' AND src.relname = %s
        """, (table,))
        checks = [item[0] or "" for item in cur.fetchall()]
        cur.execute("""
            SELECT a.attname
            FROM pg_index i
            JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY (i.indkey)
            JOIN pg_class c ON c.oid = i.indrelid
            JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE i.indisprimary AND n.nspname = 'public' AND c.relname = %s
        """, (table,))
        primary_names = set(item[0] for item in cur.fetchall())
        values = {}
        if PRINCIPAL.get("identityColumn"):
            values[str(PRINCIPAL["identityColumn"])] = PRINCIPAL.get("identity")
        if PRINCIPAL.get("roleColumn") and PRINCIPAL.get("role"):
            values[str(PRINCIPAL["roleColumn"])] = PRINCIPAL["role"]
        known = set(item[0] for item in rows)
        if isinstance(SESSION, dict) and "password_hash" in known:
            PRINCIPAL_PASSWORD = secrets.token_urlsafe(24)
            salt = os.urandom(16)
            derived = hashlib.pbkdf2_hmac("sha256", PRINCIPAL_PASSWORD.encode(), salt, 260000, dklen=32)
            encoded_salt = base64.urlsafe_b64encode(salt).decode()
            encoded_key = base64.urlsafe_b64encode(derived).decode()
            values["password_hash"] = "pbkdf2_sha256$260000$%s$%s" % (encoded_salt, encoded_key)
        missing = [name for name in values if name not in known]
        if missing:
            notes.append("PRINCIPAL_UNAVAILABLE %s has no column %s" % (table, ", ".join(missing)))
            return
        owned = contract_generated(table)
        supplied = contract_client(table)
        for column, data_type, nullable, default, identity in rows:
            if column in values or column in owned or nullable != "NO" or default is not None or identity is not None:
                continue
            if column in primary_names and column not in supplied:
                continue
            values[column] = fill_value(column, data_type or "", checks, column in primary_names)
        for name in list(values):
            if name in owned:
                del values[name]
        names = list(values)
        notes.append("PRINCIPAL_INSERT columns=%s" % ",".join(names))
        if names:
            cur.execute(pg_sql.SQL("INSERT INTO {} ({}) VALUES ({}) RETURNING *").format(
                pg_sql.Identifier(table),
                pg_sql.SQL(", ").join(pg_sql.Identifier(name) for name in names),
                pg_sql.SQL(", ").join(pg_sql.Placeholder() for _ in names),
            ), [values[name] for name in names])
        else:
            cur.execute(pg_sql.SQL("INSERT INTO {} DEFAULT VALUES RETURNING *").format(pg_sql.Identifier(table)))
        row = cur.fetchone()
        record = dict(zip([item[0] for item in cur.description], row))
        PRINCIPAL_ID = record.get("id", row[0])
        notes.append("PRINCIPAL_PROVISIONED table=%s id=%s role=%s lookup=%s" % (table, PRINCIPAL_ID, PRINCIPAL.get("role") or "none", PRINCIPAL.get("identityColumn") or "id"))
    except Exception as exc:
        notes.append("PRINCIPAL_UNAVAILABLE %s" % (str(exc).strip().splitlines() or ["insert failed"])[0][:200])
    finally:
        conn.close()

def apply_principal(headers, payload, schema):
    identity_headers = []
    for name in list(headers):
        mapped = principal_value(name)
        if mapped is None:
            continue
        kind, value = mapped
        headers[name] = str(value)
        if kind != "role":
            identity_headers.append((name, kind))
    if isinstance(payload, dict):
        props = (schema or {}).get("properties") or {}
        for key in list(payload):
            mapped = principal_value(key)
            if mapped is None or mapped[0] != "id":
                continue
            kind = (props.get(key) or {}).get("type")
            payload[key] = str(mapped[1]) if kind == "string" else mapped[1]
    return identity_headers

def row_count():
    pg, pg_sql = pg_driver()
    conn = pg.connect(os.environ.get("DATABASE_URL", ""))
    conn.autocommit = True
    cur = conn.cursor()
    cur.execute("SELECT tablename FROM pg_tables WHERE schemaname = 'public'")
    total = 0
    for (table,) in cur.fetchall():
        if not re.match(r"^[A-Za-z_][A-Za-z0-9_]*$", table or ""):
            continue
        cur.execute(pg_sql.SQL("SELECT count(*) FROM public.{}").format(pg_sql.Identifier(table)))
        total += int(cur.fetchone()[0])
    conn.close()
    return total

def deref(schema, schemas, depth=0):
    if depth > 8 or not isinstance(schema, dict):
        return {}
    if "$ref" in schema:
        return deref(schemas.get(str(schema["$ref"]).rsplit("/", 1)[-1], {}), schemas, depth + 1)
    if isinstance(schema.get("allOf"), list) and schema["allOf"]:
        merged = {"type": "object", "properties": {}, "required": []}
        for part in schema["allOf"][:8]:
            resolved = deref(part, schemas, depth + 1)
            merged["properties"].update(resolved.get("properties") or {})
            for item in resolved.get("required") or []:
                if item not in merged["required"]:
                    merged["required"].append(item)
            for key in ("example", "default", "enum", "type", "format", "minLength", "maxLength", "minimum", "maximum"):
                if key in resolved and key not in merged:
                    merged[key] = resolved[key]
        return merged
    return schema

def bounded_number(schema, whole):
    minimum = schema.get("minimum", 1)
    exclusive = schema.get("exclusiveMinimum")
    if exclusive is True:
        minimum = minimum + 1
    elif isinstance(exclusive, (int, float)):
        minimum = exclusive + 1
    maximum = schema.get("maximum")
    value = minimum
    if isinstance(maximum, (int, float)) and value > maximum:
        value = maximum
    return int(value) if whole else value

def pattern_literal(pattern):
    if not isinstance(pattern, str) or len(pattern) > 200:
        return None
    text = pattern[1:] if pattern.startswith("^") else pattern
    if text.endswith("$"):
        text = text[:-1]
    if len(text) >= 2 and text[0] == "(" and text[-1] == ")":
        text = text[1:-1]
    if not text or any(ch in text for ch in "\\\\[](){}+*?.^$"):
        return None
    choice = text.split("|")[0]
    return choice or None

def bounded_string(schema):
    literal = pattern_literal(schema.get("pattern"))
    if literal is not None:
        return literal
    fmt = schema.get("format")
    if fmt == "date-time":
        return "2020-01-01T00:00:00Z"
    if fmt == "date":
        return "2020-01-01"
    if fmt == "uuid":
        return "00000000-0000-4000-8000-000000000001"
    if fmt == "email":
        return "user@example.com"
    minimum = int(schema.get("minLength") or 1)
    token = "value"
    if minimum > len(token):
        token = (token * ((minimum // len(token)) + 1))[:minimum]
    maximum = schema.get("maxLength")
    if isinstance(maximum, int) and maximum >= 0 and len(token) > maximum:
        token = token[:maximum] or "v"
    return token

def schema_value(schema, schemas, depth=0):
    if depth > 8:
        return "value"
    resolved = deref(schema if isinstance(schema, dict) else {}, schemas, depth)
    if "example" in resolved:
        return resolved["example"]
    if "default" in resolved:
        return resolved["default"]
    enum = resolved.get("enum")
    if isinstance(enum, list) and enum:
        return enum[0]
    for key in ("oneOf", "anyOf"):
        options = resolved.get(key)
        if isinstance(options, list) and options:
            chosen = options[0]
            for option in options:
                if isinstance(option, dict) and option.get("type") != "null":
                    chosen = option
                    break
            return schema_value(chosen, schemas, depth + 1)
    typ = resolved.get("type")
    if typ == "object" or "properties" in resolved:
        props = resolved.get("properties") or {}
        required = resolved.get("required") or []
        keys = required if required else list(props)[:8]
        return {key: schema_value(props.get(key, {"type": "string"}), schemas, depth + 1) for key in keys[:12]}
    if typ == "array":
        return [schema_value(resolved.get("items") or {"type": "string"}, schemas, depth + 1)]
    if typ == "integer":
        return bounded_number(resolved, True)
    if typ == "number":
        return bounded_number(resolved, False)
    if typ == "boolean":
        return True
    return bounded_string(resolved)

def parameter_entries(path_item, operation, components):
    found = []
    for collection in (path_item.get("parameters") or [], operation.get("parameters") or []):
        if not isinstance(collection, list):
            continue
        for item in collection:
            if not isinstance(item, dict):
                continue
            if "$ref" in item:
                name = str(item["$ref"]).rsplit("/", 1)[-1]
                item = (components.get("parameters") or {}).get(name) or item
            if isinstance(item, dict):
                found.append(item)
    return found

def apply_security(spec, operation, headers):
    requirements = operation.get("security")
    if requirements is None:
        requirements = spec.get("security")
    if not isinstance(requirements, list):
        return
    schemes = ((spec.get("components") or {}).get("securitySchemes")) or {}
    for requirement in requirements:
        if not isinstance(requirement, dict):
            continue
        for name in requirement:
            scheme = schemes.get(name)
            if not isinstance(scheme, dict):
                continue
            if "$ref" in scheme:
                scheme = schemes.get(str(scheme["$ref"]).rsplit("/", 1)[-1]) or scheme
            kind = scheme.get("type")
            if kind == "http" and str(scheme.get("scheme") or "").lower() == "bearer":
                headers.setdefault("Authorization", "Bearer " + bounded_string({"type": "string"}))
            elif kind == "apiKey" and scheme.get("in") == "header" and scheme.get("name"):
                headers.setdefault(str(scheme["name"]), bounded_string({"type": "string"}))

def operation_request(path, path_item, operation, spec):
    components = spec.get("components") or {}
    schemas = components.get("schemas") or {}
    params = []
    for item in parameter_entries(path_item, operation, components):
        location = item.get("in")
        if location != "header" and not (item.get("required") or location == "path"):
            continue
        value = schema_value(item.get("schema") or {"type": "string"}, schemas)
        if value is None:
            continue
        params.append({
            "name": str(item.get("name") or ""),
            "in": location,
            "value": value,
        })
    url = path
    for param in params:
        if param["in"] == "path" and param["name"]:
            url = url.replace("{%s}" % param["name"], str(param["value"]))
    url = re.sub(r"\{[^}]+\}", "1", url)
    body = operation.get("requestBody")
    payload = None
    schema = {}
    if isinstance(body, dict):
        if "$ref" in body:
            body = (components.get("requestBodies") or {}).get(str(body["$ref"]).rsplit("/", 1)[-1]) or {}
        content = body.get("content") if isinstance(body, dict) else None
        media = None
        if isinstance(content, dict) and content:
            media = content.get("application/json")
            if not isinstance(media, dict):
                media = next(iter(content.values()))
        if isinstance(media, dict):
            if "example" in media:
                payload = media["example"]
                schema = media.get("schema") or {}
            else:
                schema = deref(media.get("schema") or {}, schemas)
                payload = schema_value(media.get("schema") or {}, schemas)
    headers = {param["name"]: str(param["value"]) for param in params if param["in"] == "header" and param["name"]}
    apply_security(spec, operation, headers)
    identity_headers = apply_principal(headers, payload, schema)
    query = {param["name"]: param["value"] for param in params if param["in"] == "query" and param["name"]}
    return url, headers, query, payload, schema, identity_headers

def log_attempt(method, url, headers, payload, schema, response):
    print("REQUEST %s %s response_status %s" % (method.upper(), url, getattr(response, "status_code", "none")))

def send_mutating(client, spec):
    sent = 0
    for path, path_item in (spec.get("paths") or {}).items():
        if not isinstance(path_item, dict):
            continue
        for method in ("post", "put", "patch"):
            operation = path_item.get(method)
            if not isinstance(operation, dict) or sent >= 4 or path.startswith("/auth/"):
                continue
            sent += 1
            url, headers, query, payload, schema, identity_headers = operation_request(path, path_item, operation, spec)
            if isinstance(SESSION, dict):
                headers = {name: value for name, value in headers.items() if not re.search(r"auth|token|user|principal|identity|role|session", name, re.I)}
                query = {name: value for name, value in query.items() if not re.search(r"user|principal|identity|role", name, re.I)}
                identity_headers = []
            kwargs = {"headers": headers, "params": query}
            if payload is not None:
                kwargs["json"] = payload
            if isinstance(SESSION, dict) and not AUTH_CHECK["done"]:
                AUTH_CHECK["done"] = True
                try:
                    from fastapi.testclient import TestClient
                    denied = getattr(TestClient(app, raise_server_exceptions=False), method)(url, **kwargs)
                    code = int(getattr(denied, "status_code", 0) or 0)
                    notes.append("UNKNOWN_SESSION %s %s response_status %s" % (method.upper(), url, code))
                    notes.append("PROBE_AUTH_NOT_ENFORCED" if 200 <= code < 300 else "PROBE_INVALID_IDENTITY_REJECTED")
                    if PRINCIPAL_ID is not None:
                        forged = dict(kwargs)
                        forged["headers"] = dict(headers, **{"X-User-Id": str(PRINCIPAL_ID)})
                        forged["params"] = dict(query, x_user_id=str(PRINCIPAL_ID))
                        impersonated = getattr(TestClient(app, raise_server_exceptions=False), method)(url, **forged)
                        impersonated_code = int(getattr(impersonated, "status_code", 0) or 0)
                        notes.append("FORGED_KNOWN_ID %s %s response_status %s" % (method.upper(), url, impersonated_code))
                        if 200 <= impersonated_code < 300:
                            notes.append("PROBE_AUTH_NOT_ENFORCED")
                except Exception as exc:
                    failures.append("unknown session %s %s: %s" % (method.upper(), url, exc))
            elif identity_headers and not AUTH_CHECK["done"]:
                AUTH_CHECK["done"] = True
                forged = dict(headers)
                for name, kind in identity_headers:
                    forged[name] = str(900000000 + int.from_bytes(os.urandom(3), "big")) if kind == "id" else "unknown-" + os.urandom(4).hex()
                try:
                    denied = getattr(client, method)(url, **dict(kwargs, headers=forged))
                    code = int(getattr(denied, "status_code", 0) or 0)
                    notes.append("INVALID_IDENTITY %s %s response_status %s" % (method.upper(), url, code))
                    notes.append("PROBE_AUTH_NOT_ENFORCED" if 200 <= code < 300 else "PROBE_INVALID_IDENTITY_REJECTED")
                except Exception as exc:
                    failures.append("invalid identity %s %s: %s" % (method.upper(), url, exc))
            try:
                response = getattr(client, method)(url, **kwargs)
            except Exception as exc:
                failures.append("%s %s: %s" % (method.upper(), url, exc))
                continue
            log_attempt(method, url, headers, payload, schema, response)
    return sent

def seed_fixture():
    pg, pg_sql = pg_driver()
    conn = pg.connect(os.environ.get("DATABASE_URL", ""))
    conn.autocommit = True
    cur = conn.cursor()
    cur.execute("""
        SELECT table_name, column_name, data_type, is_nullable, column_default, identity_generation
        FROM information_schema.columns
        WHERE table_schema = 'public'
        ORDER BY table_name, ordinal_position
    """)
    columns = {}
    for table, column, data_type, nullable, default, identity in cur.fetchall():
        if not re.match(r"^[A-Za-z_][A-Za-z0-9_]*$", table or "") or not re.match(r"^[A-Za-z_][A-Za-z0-9_]*$", column or ""):
            continue
        columns.setdefault(table, []).append({
            "name": column,
            "type": data_type or "",
            "required": nullable == "NO" and default is None and identity is None,
        })
    cur.execute("""
        SELECT src.relname, dst.relname
        FROM pg_constraint con
        JOIN pg_class src ON src.oid = con.conrelid
        JOIN pg_class dst ON dst.oid = con.confrelid
        JOIN pg_namespace n ON n.oid = src.relnamespace
        WHERE n.nspname = 'public' AND con.contype = 'f'
    """)
    refs = {}
    for table, target in cur.fetchall():
        refs.setdefault(table, set()).add(target)
    cur.execute("""
        SELECT src.relname, pg_get_constraintdef(con.oid)
        FROM pg_constraint con
        JOIN pg_class src ON src.oid = con.conrelid
        JOIN pg_namespace n ON n.oid = src.relnamespace
        WHERE n.nspname = 'public' AND con.contype = 'c'
    """)
    checks = cur.fetchall()
    pending = list(columns)
    inserted = set()
    for _ in range(len(pending) + 1):
        for table in list(pending):
            if table in inserted:
                continue
            if isinstance(SESSION, dict) and (table == "auth_sessions" or table == (PRINCIPAL or {}).get("table")):
                inserted.add(table)
                continue
            if any(target not in inserted and target != table for target in refs.get(table, ())):
                continue
            values = {}
            owned = contract_generated(table)
            for column in columns.get(table, []):
                if column["name"] in owned or not column["required"]:
                    continue
                literals = []
                for check_table, definition in checks:
                    if check_table == table and definition and re.search(r"\\b%s\\b" % re.escape(column["name"]), definition):
                        literals.extend(re.findall(r"'([^']*)'", definition))
                kind = column["type"]
                if literals:
                    values[column["name"]] = literals[0]
                elif kind in ("integer", "bigint", "smallint"):
                    values[column["name"]] = 1
                elif kind == "boolean":
                    values[column["name"]] = True
                elif kind in ("json", "jsonb"):
                    values[column["name"]] = "{}"
                elif "timestamp" in kind or kind == "date":
                    values[column["name"]] = "2020-01-01T00:00:00Z"
                else:
                    values[column["name"]] = "value"
            names = list(values)
            try:
                if names:
                    cur.execute(pg_sql.SQL("INSERT INTO {} ({}) VALUES ({})").format(
                        pg_sql.Identifier(table),
                        pg_sql.SQL(", ").join(pg_sql.Identifier(name) for name in names),
                        pg_sql.SQL(", ").join(pg_sql.Placeholder() for _ in names),
                    ), [values[name] for name in names])
                else:
                    cur.execute(pg_sql.SQL("INSERT INTO {} DEFAULT VALUES").format(pg_sql.Identifier(table)))
                inserted.add(table)
            except Exception as exc:
                failures.append("seed %s: %s" % (table, exc))
                inserted.add(table)
    conn.close()

try:
    provision_principal()
except Exception as exc:
    notes.append("PRINCIPAL_UNAVAILABLE %s" % exc)
baseline = None
try:
    baseline = row_count()
except Exception as exc:
    failures.append("row_count: %s" % exc)
saw_production = False
for module in modules:
    get_db = getattr(module, "get_db", None)
    if callable(get_db):
        try:
            db = get_db()
        except Exception as exc:
            failures.append("get_db: %s" % exc)
        else:
            kind = type(db).__name__
            if "Memory" in kind or "Fake" in kind or "InMemory" in kind:
                failures.append("get_db returned %s while DATABASE_URL is set" % kind)
            else:
                saw_production = True
                call_write(db, kind)
    for attr in dir(module):
        value = getattr(module, attr)
        if not isinstance(value, type) or not attr.endswith("Database"):
            continue
        if "Memory" in attr or "Fake" in attr or "InMemory" in attr:
            continue
        try:
            db = value(os.environ.get("DATABASE_URL", ""))
        except TypeError:
            try:
                db = value()
            except Exception as exc:
                failures.append("%s(): %s" % (attr, exc))
                continue
        except Exception as exc:
            failures.append("%s: %s" % (attr, exc))
            continue
        saw_production = True
        call_write(db, attr)

def server_exception(app, route, body):
    from fastapi.testclient import TestClient
    try:
        TestClient(app, raise_server_exceptions=True).post(route, json=body)
    except Exception as exc:
        root = str(api.resolve())
        frames = [frame for frame in traceback.extract_tb(exc.__traceback__) if os.path.abspath(frame.filename).startswith(root)]
        where = " at %s:%s in %s" % (os.path.relpath(frames[-1].filename, root).replace(os.sep, "/"), frames[-1].lineno, frames[-1].name) if frames else ""
        return "ROOT EXCEPTION: %s: %s%s" % (type(exc).__name__, str(exc).replace("\\n", " ")[:200], where)
    return "ROOT EXCEPTION: unavailable because the replayed request did not raise"

app = None
session_cookie = None
for module in modules:
    candidate = getattr(module, "app", None)
    if candidate is not None and hasattr(candidate, "router"):
        app = candidate
        break
if app is not None:
    try:
        from fastapi.testclient import TestClient
        client = TestClient(app, raise_server_exceptions=False)
        spec = app.openapi()
        openapi_out = os.environ.get("DEPLAI_OPENAPI_OUT")
        if openapi_out:
            Path(openapi_out).write_text(json.dumps(spec), encoding="utf-8")
        if isinstance(SESSION, dict):
            field = SESSION.get("identityField")
            if not isinstance(field, str) or not re.match(r"^[A-Za-z_][A-Za-z0-9_]*$", field) or PRINCIPAL_PASSWORD is None:
                notes.append("PROBE_AUTH_LOGIN_FAILED no provisioned credential")
            else:
                malformed = TestClient(app, raise_server_exceptions=False).post("/auth/login", json={field: "\\u0000", "password": "invalid"})
                print("PROBE_AUTH_INVALID_INPUT status=%s" % malformed.status_code)
                if malformed.status_code >= 500 or malformed.status_code < 400:
                    print("PROBE_AUTH_INVALID_INPUT_FAILED")
                credential = {field: PRINCIPAL.get("identity"), "password": PRINCIPAL_PASSWORD}
                login = client.post("/auth/login", json=credential)
                notes.append("PROBE_AUTH_LOGIN status=%s" % login.status_code)
                if login.status_code != 200:
                    notes.append("PROBE_AUTH_LOGIN_FAILED")
                    if login.status_code >= 500:
                        notes.append(server_exception(app, "/auth/login", credential))
                else:
                    set_cookie = login.headers.get("set-cookie", "")
                    current = client.get("/auth/me")
                    notes.append("PROBE_AUTH_ME status=%s" % current.status_code)
                    if current.status_code != 200:
                        notes.append("PROBE_AUTH_LOGIN_FAILED")
                        notes.append("PROBE_AUTH_SESSION_NOT_RETURNED cookie_set=%d secure=%d" % (int(bool(set_cookie)), int("secure" in set_cookie.lower())))
                    else:
                        cookie_name = SESSION.get("cookieName")
                        if isinstance(cookie_name, str) and re.match(r"^[A-Za-z_][A-Za-z0-9_]*$", cookie_name):
                            session_cookie = (cookie_name, client.cookies.get(cookie_name))
        send_mutating(client, spec)
        wrote = baseline is not None and row_count() > baseline
        if not wrote:
            try:
                seed_fixture()
            except Exception as exc:
                failures.append("seed: %s" % exc)
            seeded = row_count() if baseline is not None else None
            send_mutating(client, spec)
            wrote = seeded is not None and row_count() > seeded
        print("PROBE_APP_WRITE" if wrote else "PROBE_NO_APP_WRITE")
        if session_cookie is not None and session_cookie[1] and "/auth/logout" in spec.get("paths", {}):
            logout = client.post("/auth/logout")
            client.cookies.clear()
            replay = client.get("/auth/me", headers={"Cookie": "%s=%s" % session_cookie})
            print("PROBE_AUTH_LOGOUT status=%s replay=%s" % (logout.status_code, replay.status_code))
            if replay.status_code == 200:
                print("PROBE_AUTH_SESSION_NOT_REVOKED")
    except Exception as exc:
        failures.append("TestClient: %s" % exc)
        print("PROBE_NO_APP_WRITE")
elif any(item.startswith("import ") for item in failures):
    print("PROBE_IMPORT_FAILED")
    print("PROBE_NO_APP_WRITE")
elif baseline is not None and row_count() > baseline:
    print("PROBE_APP_WRITE")
print("PROBE_PRODUCTION" if saw_production else "PROBE_NO_PRODUCTION")
for item in notes[:8]:
    print(item)
for item in failures[:8]:
    print(item)
if any("Memory" in item or "TypeError" in item or "unexpected keyword" in item for item in failures):
    sys.exit(2)
`.trim();

export async function runPostgresApi(root: string, apiDir: string, schemaPath: string, signal: AbortSignal): Promise<RunnerResult> {
  if (!safePath(apiDir) || !safePath(schemaPath)) return { runner: 'postgres-api', disposition: 'ran', ok: false, exitCode: 1, summary: 'PostgreSQL API verification paths are not allowed.' };
  const fallback = await findProductionPersistenceFallback(root, [apiDir]);
  if (fallback) return { runner: 'postgres-api', disposition: 'ran', ok: false, exitCode: 1, summary: fallback };
  const source = await readApiSource(root, apiDir);
  if (!source || !source.trim()) return { runner: 'postgres-api', disposition: 'ran', ok: false, exitCode: 1, summary: 'Production API source is missing.' };
  if (!/DATABASE_URL/.test(source)) return { runner: 'postgres-api', disposition: 'ran', ok: false, exitCode: 1, summary: 'Production API does not read DATABASE_URL. PostgreSQL is required production persistence.' };
  const python = await resolvePython();
  if (!python) return { runner: 'postgres-api', disposition: 'unavailable', ok: false, exitCode: null, summary: 'Python is not available, so the PostgreSQL API check could not import the backend.', failureClass: 'infrastructure' };
  const env = await preparePythonVerificationEnvironment({ root, target: apiDir, basePython: python, signal });
  if (!env.ok) return { runner: 'postgres-api', disposition: 'ran', ok: false, exitCode: 1, summary: env.summary, failureClass: env.failureClass };
  const docker = await commandOnPath('docker');
  if (!docker) return { runner: 'postgres-api', disposition: 'unavailable', ok: false, exitCode: null, summary: 'Docker is not available, so PostgreSQL was not started.', failureClass: 'infrastructure' };
  const principal = await loadVerificationPrincipal(root);
  return exercisePublishedPostgres(root, apiDir, schemaPath, env.python, signal, env.manifestPresent, principal);
}

async function exercisePublishedPostgres(root: string, apiDir: string, schemaPath: string, python: string, signal: AbortSignal, isolated: boolean, principal: VerificationPrincipal | null): Promise<RunnerResult> {
  let sql = '';
  try {
    sql = await readFile(path.join(root, ...schemaPath.split('/')), 'utf8');
  } catch {
    return { runner: 'postgres-api', disposition: 'ran', ok: false, exitCode: 1, summary: 'Schema file is missing. PostgreSQL verification needs database/schema.sql.' };
  }
  const name = `deplai-pgapi-${Math.random().toString(16).slice(2, 10)}`;
  const password = `pw_${Math.random().toString(16).slice(2)}`;
  let probeDir = '';
  try {
  const started = await spawnCaptured('docker', ['run', '-d', '--rm', '--name', name, '-p', '127.0.0.1::5432', '-e', `POSTGRES_PASSWORD=${password}`, '-e', 'POSTGRES_USER=preview', '-e', 'POSTGRES_DB=preview', '--memory', '512m', '--pids-limit', '256', 'postgres:16-alpine'], tmpdir(), signal, 120_000);
  if (!started.ok) return { runner: 'postgres-api', disposition: 'ran', ok: false, exitCode: started.exitCode, summary: `PostgreSQL container did not start. ${redactProbe(started.text, password)}` };
  probeDir = await mkdtemp(path.join(tmpdir(), 'deplai-api-probe-'));
    const ready = await waitForPostgres(name, signal);
    if (!ready.ok) return { runner: 'postgres-api', disposition: 'ran', ok: false, exitCode: 1, summary: redactProbe(ready.text, password) };
    const applied = await execSql(name, sql, signal, 'postgres-api');
    if (!applied.ok) return { runner: 'postgres-api', disposition: 'ran', ok: false, exitCode: applied.exitCode, summary: `Schema did not apply. ${redactProbe(applied.summary, password)}` };
    const mapped = await spawnCaptured('docker', ['port', name, '5432'], tmpdir(), signal, 10_000);
    const port = /:(\d+)/.exec(mapped.text)?.[1];
    if (!port) return { runner: 'postgres-api', disposition: 'ran', ok: false, exitCode: 1, summary: 'PostgreSQL did not publish a local port.' };
    const script = path.join(probeDir, 'probe.py');
    await writeFile(script, PROBE_SOURCE, 'utf8');
    const databaseUrl = `postgresql://preview:${password}@127.0.0.1:${port}/preview`;
    const probeEnv: Record<string, string> = isolated ? { DATABASE_URL: databaseUrl, PYTHONNOUSERSITE: '1', PYTHONDONTWRITEBYTECODE: '1' } : { DATABASE_URL: databaseUrl };
    if (principal) probeEnv.DEPLAI_VERIFICATION_PRINCIPAL = JSON.stringify(principal);
    try {
      const auth = JSON.parse(await readFile(path.join(root, '.deplai', 'contracts', 'auth.json'), 'utf8')) as { session?: { identityField?: string } };
      if (auth.session?.identityField) probeEnv.DEPLAI_VERIFICATION_SESSION = JSON.stringify(auth.session);
    } catch { /* An application without session auth uses the original identity probe. */ }
    const liveSpecPath = path.join(probeDir, 'openapi.json');
    probeEnv.DEPLAI_OPENAPI_OUT = liveSpecPath;
    const probed = await spawnCaptured(python, [script, path.join(root, ...apiDir.split('/'))], root, signal, 45_000, probeEnv);
    const probeText = redactProbe(probed.text, password);
    if (isolated && /No module named/i.test(probeText)) {
      return { runner: 'postgres-api', disposition: 'ran', ok: false, exitCode: probed.exitCode ?? 1, summary: `VERIFICATION_INFRASTRUCTURE_FAILURE\nDeclared dependencies were installed, but production import still failed.\n${probeText}\ncode: DEPENDENCY_INSTALL_INCOMPLETE`, failureClass: 'infrastructure' };
    }
    if (/PROBE_IMPORT_FAILED/.test(probeText)) {
      const errors = probeText.split(/\r?\n/).filter(line => /^import \S+: /.test(line)).slice(0, 4);
      const hints = /cannot import name ['"]Security['"] from ['"]fastapi\.security['"]/.test(probeText)
        ? ['Import Security from fastapi and APIKeyCookie from fastapi.security. Edit apps/api/main.py import lines before another verification run.']
        : [];
      return { runner: 'postgres-api', disposition: 'ran', ok: false, exitCode: 1, summary: [
        'API_IMPORT_FAILED',
        'The API module raised while importing, so no FastAPI app was found and no database write can be attributed to it.',
        ...errors,
        ...hints,
        `RELEVANT SOURCE: ${apiDir}/main.py`,
      ].join('\n').slice(0, SUMMARY), failureClass: 'generated_code' };
    }
    const wrote = /PROBE_APP_WRITE/.test(probeText)
      ? true
      : /PROBE_NO_APP_WRITE/.test(probeText)
        ? false
        : await postgresHasRows(name, signal);
    if (/get_db returned Memory|in-memory database/i.test(probeText)) return { runner: 'postgres-api', disposition: 'ran', ok: false, exitCode: 1, summary: probeText };
    const sessionLost = /PROBE_AUTH_SESSION_NOT_RETURNED cookie_set=(\d) secure=(\d)/.exec(probeText);
    if (sessionLost) {
      const me = /PROBE_AUTH_ME status=(\d+)/.exec(probeText)?.[1] ?? 'no status';
      const cause = sessionLost[1] === '0'
        ? 'The login response set no cookie. Call set_cookie on the Response the route returns, or on the injected response when the route returns a model.'
        : sessionLost[2] === '1'
          ? 'The login response set a Secure cookie. The verifier calls the API over plain HTTP, so the client never sends it back. Pass secure=(request.url.scheme == "https") to set_cookie.'
          : 'The cookie came back but was not accepted. Check that the session dependency reads the same cookie name, hashes the token the same way login stored it, and that the session insert is committed.';
      return { runner: 'postgres-api', disposition: 'ran', ok: false, exitCode: 1, summary: [
        'AUTH_SESSION_NOT_RETURNED',
        `POST /auth/login returned 200 for the isolated verification principal, but GET /auth/me with the login cookie returned ${me}.`,
        cause,
        `RELEVANT SOURCE: ${apiDir}/main.py`,
        probeText,
      ].join('\n').slice(0, SUMMARY) };
    }
    if (/PROBE_AUTH_LOGIN_FAILED/.test(probeText)) {
      const status = /PROBE_AUTH_LOGIN status=(\d+)/.exec(probeText)?.[1];
      const cause = /ROOT EXCEPTION: [^\r\n]+/.exec(probeText)?.[0]
        ?? 'Check the login handler, password verifier, cookie helper arguments, and durable session insert.';
      return { runner: 'postgres-api', disposition: 'ran', ok: false, exitCode: 1, summary: [
        'AUTH_LOGIN_FAILED',
        `POST /auth/login returned ${status ?? 'no status'} for the isolated verification principal, so every protected probe is unauthenticated.`,
        cause,
        `RELEVANT SOURCE: ${apiDir}/main.py`,
        'The stored credential format is pbkdf2_sha256$260000$<padded URL-safe Base64 salt>$<padded URL-safe Base64 derived key>. A 401 with that format usually means the verifier used the salt text (salt.encode()) instead of base64.urlsafe_b64decode(salt) as the PBKDF2 salt.',
        probeText,
      ].join('\n').slice(0, SUMMARY) };
    }
    if (/PROBE_AUTH_INVALID_INPUT_FAILED/.test(probeText)) {
      const status = /PROBE_AUTH_INVALID_INPUT status=(\d+)/.exec(probeText)?.[1] ?? 'no status';
      return { runner: 'postgres-api', disposition: 'ran', ok: false, exitCode: 1, summary: `AUTH_INVALID_INPUT\nPOST /auth/login returned ${status} for a malformed identity containing a NUL character. Validate the identity and return a 4xx before passing it to PostgreSQL; do not expose a server error.\nRELEVANT SOURCE: ${apiDir}/main.py`.slice(0, SUMMARY), failureClass: 'generated_code' };
    }
    if (/TypeError|unexpected keyword/i.test(probeText)) return { runner: 'postgres-api', disposition: 'ran', ok: false, exitCode: probed.exitCode ?? 1, summary: probeText };
    if (/PROBE_AUTH_SESSION_NOT_REVOKED/.test(probeText)) {
      const status = /PROBE_AUTH_LOGOUT status=(\d+)/.exec(probeText)?.[1] ?? 'no status';
      return { runner: 'postgres-api', disposition: 'ran', ok: false, exitCode: 1, summary: [
        'AUTH_SESSION_NOT_REVOKED',
        `POST /auth/logout returned ${status}, but GET /auth/me with the session cookie from before logout still returned 200.`,
        'Logout must delete the auth_sessions row for the hashed cookie token, not only clear the cookie. Make sure that DELETE runs on the normal path (not under an early return or raise), and return the same Response that carries delete_cookie.',
        `RELEVANT SOURCE: ${apiDir}/main.py`,
        probeText,
      ].join('\n').slice(0, SUMMARY) };
    }
    if (/PROBE_AUTH_NOT_ENFORCED/.test(probeText)) {
      const cause = /FORGED_KNOWN_ID[^\r\n]*response_status 2\d\d/.test(probeText)
        ? 'A caller-chosen persisted user ID authenticated without a session.'
        : 'A protected write was accepted without a valid session.';
      return { runner: 'postgres-api', disposition: 'ran', ok: false, exitCode: 1, summary: `AUTH_NOT_ENFORCED\n${cause}\nRELEVANT SOURCE: ${apiDir}/main.py. Remove any X-User-Id, x_user_id, role-header, or bearer-value fallback from the protected-route identity dependency. Resolve the principal only from a valid unexpired database-backed session cookie. Reject missing or forged cookies with 401.\n${probeText}`.slice(0, SUMMARY) };
    }
    const divergence = await liveContractGaps(root, liveSpecPath);
    if (divergence.length) return { runner: 'postgres-api', disposition: 'ran', ok: false, exitCode: 1, summary: contractDivergenceSummary(divergence, apiDir) };
    if (wrote) return { runner: 'postgres-api', disposition: 'ran', ok: true, exitCode: 0, summary: `PostgreSQL accepted a production write. ${probeText}`.slice(0, SUMMARY) };
    return { runner: 'postgres-api', disposition: 'ran', ok: false, exitCode: 1, summary: `Production persistence did not write a PostgreSQL row. ${probeText}`.slice(0, SUMMARY) };
  } finally {
    if (probeDir) await rm(probeDir, { recursive: true, force: true });
    await spawnCaptured('docker', ['rm', '-f', name], tmpdir(), new AbortController().signal, 20_000);
  }
}

// Stored verification summaries are cut to 1,200 characters by keeping a head and a tail, which would drop middle differences.
const DIVERGENCE_SUMMARY_LIMIT = 1_100;

export function contractDivergenceSummary(divergence: string[], apiDir: string): string {
  const header = `API_CONTRACT_DIVERGENCE: ${divergence.length} difference${divergence.length === 1 ? '' : 's'} between the OpenAPI document this FastAPI app generates and .deplai/contracts/api.openapi.json (the runtime gate runs the same comparison).`;
  const footer = `RELEVANT SOURCE: ${apiDir}/main.py`;
  const hints = [
    ...(divergence.some(item => / parameter \S+ is missing/.test(item)) ? ['FastAPI names a query parameter after the Python argument. If that name must differ from the contract (for example to avoid shadowing an import), declare it with Query(default=None, alias="<contract name>").'] : []),
    ...(divergence.some(item => /\.\S+ is not required/.test(item)) ? ['A field the contract requires must have no default in the Pydantic request model. Give the route its own model if another route shares an all-optional one.'] : []),
  ];
  const lines: string[] = [];
  let used = header.length + footer.length + hints.reduce((total, hint) => total + hint.length + 1, 0) + 80;
  for (const item of divergence) {
    const line = `- ${item.slice(0, 200)}`;
    if (used + line.length + 1 > DIVERGENCE_SUMMARY_LIMIT) break;
    lines.push(line);
    used += line.length + 1;
  }
  const hidden = divergence.length - lines.length;
  return [header, ...lines, ...(hidden ? [`(${hidden} more not shown; they are reported after these are fixed.)`] : []), ...hints, footer].join('\n');
}

async function liveContractGaps(root: string, liveSpecPath: string): Promise<string[]> {
  let contract: OpenApiContract;
  let live: LiveOpenApiDocument;
  try {
    contract = JSON.parse(await readFile(path.join(root, '.deplai', 'contracts', 'api.openapi.json'), 'utf8')) as OpenApiContract;
    live = JSON.parse(await readFile(liveSpecPath, 'utf8')) as LiveOpenApiDocument;
  } catch {
    return [];
  }
  return contract?.paths ? openApiContractGaps(contract, live) : [];
}

async function postgresHasRows(name: string, signal: AbortSignal): Promise<boolean> {
  const listed = await spawnCaptured('docker', ['exec', name, 'psql', '-U', 'preview', '-d', 'preview', '-tA', '-c', "SELECT tablename FROM pg_tables WHERE schemaname = 'public'"], tmpdir(), signal, 20_000);
  if (!listed.ok) return false;
  for (const table of listed.text.split(/\r?\n/)) {
    const ident = table.trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(ident)) continue;
    const count = await spawnCaptured('docker', ['exec', name, 'psql', '-U', 'preview', '-d', 'preview', '-tA', '-c', `SELECT count(*) FROM public.${ident}`], tmpdir(), signal, 20_000);
    const value = Number(count.text.trim().split(/\r?\n/)[0] ?? 0);
    if (Number.isFinite(value) && value > 0) return true;
  }
  return false;
}

function redactProbe(text: string, password: string): string {
  return redactSecrets(text, password).slice(0, SUMMARY);
}

function redactSecrets(text: string, password: string): string {
  const hidden = password ? text.split(password).join('[redacted]') : text;
  return hidden.replace(/postgresql:\/\/\S+/gi, 'postgresql://[redacted]');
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
  if (!docker) return { runner: 'postgres-schema', disposition: 'unavailable', ok: false, exitCode: null, summary: 'Docker is not available, so PostgreSQL was not started.', failureClass: 'infrastructure' };
  const rawContract = await readOptionalText(root, '.deplai/contracts/database.json');
  let checks: ReturnType<typeof compileDatabaseChecks> = [];
  if (rawContract) {
    try {
      checks = compileDatabaseChecks(JSON.parse(rawContract) as DatabaseContract);
    } catch (error) {
      return { runner: 'postgres-schema', disposition: 'ran', ok: false, exitCode: 1, summary: `Database contract cannot be verified: ${error instanceof Error ? error.message : 'invalid contract'}`, failureClass: 'generated_code' };
    }
  }
  return withPostgres(signal, async exec => {
    const applied = await exec(sql);
    if (!applied.ok) return { ...applied, summary: `Schema did not apply. ${applied.summary.slice(0, SUMMARY)}`, failureClass: 'generated_code' };
    for (const check of checks) {
      const result = await exec(check.sql);
      if (check.expect === 'pass' && !result.ok) {
        return { ...result, ok: false, summary: `Database contract check ${check.id} failed. ${result.summary.slice(0, SUMMARY)}`, failureClass: 'generated_code' };
      }
      if (check.expect === 'reject' && result.ok) {
        return { runner: 'postgres-schema', disposition: 'ran', ok: false, exitCode: 1, summary: `Database contract check ${check.id} accepted an invalid row.`, failureClass: 'generated_code' };
      }
      if (check.marker && check.expect === 'pass' && !result.summary.includes(check.marker) && check.marker !== 'generated-id' && check.marker !== 'client-id') {
        return { runner: 'postgres-schema', disposition: 'ran', ok: false, exitCode: 1, summary: `Database contract check ${check.id} did not return default ${check.marker}.`, failureClass: 'generated_code' };
      }
      if (check.marker === 'generated-id' && !/\b[1-9][0-9]*\b/.test(result.summary)) {
        return { runner: 'postgres-schema', disposition: 'ran', ok: false, exitCode: 1, summary: `Database contract check ${check.id} did not return a generated id.`, failureClass: 'generated_code' };
      }
    }
    return { runner: 'postgres-schema', disposition: 'ran', ok: true, exitCode: 0, summary: checks.length ? `PostgreSQL schema and ${checks.length} contract-derived checks passed.` : 'PostgreSQL schema applied; no database contract was supplied.' };
  }, 'postgres-schema');
}

export async function executePostgresProof(sql: string, signal: AbortSignal = new AbortController().signal): Promise<RunnerResult> {
  const docker = await commandOnPath('docker');
  if (!docker) return { runner: 'postgres-schema', disposition: 'unavailable', ok: false, exitCode: null, summary: 'Docker is not available, so PostgreSQL was not started.', failureClass: 'infrastructure' };
  return withPostgres(signal, exec => exec(sql));
}

export async function verifyPostgresFixture(signal: AbortSignal = new AbortController().signal): Promise<RunnerResult> {
  const docker = await commandOnPath('docker');
  if (!docker) return { runner: 'postgres-schema', disposition: 'unavailable', ok: false, exitCode: null, summary: 'Docker is not available, so PostgreSQL was not started.', failureClass: 'infrastructure' };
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
  try {
  const started = await spawnCaptured('docker', ['run', '-d', '--rm', '--name', name, '--network', 'none', '-e', `POSTGRES_PASSWORD=${password}`, '-e', 'POSTGRES_USER=preview', '-e', 'POSTGRES_DB=preview', '--memory', '512m', '--pids-limit', '256', 'postgres:16-alpine'], tmpdir(), signal, 120_000);
  if (!started.ok) return { runner, disposition: 'ran', ok: false, exitCode: started.exitCode, summary: `PostgreSQL container did not start. ${started.text}` };
    const ready = await waitForPostgres(name, signal);
    if (!ready.ok) return { runner, disposition: 'ran', ok: false, exitCode: 1, summary: ready.text };
    return await run(sql => execSql(name, sql, signal, runner));
  } finally {
    await spawnCaptured('docker', ['rm', '-f', name], tmpdir(), new AbortController().signal, 20_000);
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

function spawnCaptured(executable: string, args: string[], cwd: string, signal: AbortSignal, timeoutMs: number, extraEnv: Record<string, string> = {}, capture: 'tail' | 'pytest' = 'tail'): Promise<{ ok: boolean; exitCode: number | null; text: string }> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(Object.assign(new Error('Verification cancelled'), { code: 'CANCELLED' }));
      return;
    }
    let settled = false;
    let child;
    try {
      child = spawn(executable, args, { cwd, shell: false, windowsHide: true, signal, env: { ...runnerEnv(), ...extraEnv } });
    } catch (error) {
      resolve({ ok: false, exitCode: null, text: error instanceof Error ? error.message : 'Runner failed to start' });
      return;
    }
    let text = '';
    const evidence = capture === 'pytest' ? createPytestEvidenceCapture() : null;
    const timer = setTimeout(() => child.kill(), timeoutMs);
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    const take = (chunk: string) => {
      if (evidence) evidence.push(chunk);
      else text = (text + chunk).slice(-SUMMARY);
    };
    child.stdout.on('data', chunk => take(String(chunk)));
    child.stderr.on('data', chunk => take(String(chunk)));
    child.on('error', error => finish(() => {
      if (signal.aborted || error.name === 'AbortError') reject(Object.assign(new Error('Verification cancelled'), { code: 'CANCELLED' }));
      else resolve({ ok: false, exitCode: null, text: error.message });
    }));
    child.on('close', code => finish(() => {
      if (signal.aborted) reject(Object.assign(new Error('Verification cancelled'), { code: 'CANCELLED' }));
      else resolve({ ok: code === 0, exitCode: code, text: workspacePathsToPosix(evidence ? evidence.text() : text.slice(0, SUMMARY)) });
    }));
  });
}

/**
 * Agent tools accept only forward-slash workspace paths, so a Windows runner's
 * `apps\api\main.py` must reach the repair prompt as `apps/api/main.py`.
 * Absolute host paths are left as they are.
 */
export function workspacePathsToPosix(text: string, platform: NodeJS.Platform = process.platform): string {
  if (platform !== 'win32') return text;
  return text.replace(/(?<![\\/:\w.@-])(?:[\w.@-]+\\)+[\w.@-]+\.[A-Za-z0-9]+\b/g, match => match.replace(/\\/g, '/'));
}

/** Keeps the first pytest failure when a long cascade would otherwise leave only the output tail. */
export function retainPytestOutput(chunks: readonly string[]): string {
  const capture = createPytestEvidenceCapture();
  for (const chunk of chunks) capture.push(chunk);
  return capture.text();
}

function createPytestEvidenceCapture(): { push: (chunk: string) => void; text: () => string } {
  let raw = '';
  let truncated = false;
  let window = '';
  let overlap = '';
  let header = '';
  let firstFailure = '';
  let failureRemain = 0;
  let exceptionLine = '';
  let summaryStart = '';
  let summaryRemain = 0;
  let footer = '';
  const push = (chunk: string) => {
    const text = chunk.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    if (!text) return;
    footer = (footer + text).slice(-PYTEST_FOOTER_LIMIT);
    if (!truncated) {
      const room = PYTEST_RAW_LIMIT - raw.length;
      if (text.length <= room) raw += text;
      else {
        raw += text.slice(0, Math.max(0, room));
        truncated = true;
      }
    }
    // Search the whole chunk. A sliding tail drops the first test when one
    // traceback is longer than the window, or when pytest emits one large write.
    const scan = overlap + text;
    if (!header) {
      const match = /^collected .+$/m.exec(scan);
      if (match?.[0]) header = match[0].slice(0, PYTEST_HEADER_LIMIT);
    }
    if (!exceptionLine) {
      const match = /^E\s+\S[^\n]{0,240}/m.exec(scan);
      if (match?.[0]) exceptionLine = match[0].trim();
    }
    if (failureRemain > 0) {
      const take = text.slice(0, failureRemain);
      firstFailure += take;
      failureRemain -= take.length;
    } else if (!firstFailure) {
      const index = indexOfFirstFailure(scan);
      if (index >= 0) {
        firstFailure = scan.slice(index, index + PYTEST_FIRST_LIMIT);
        failureRemain = PYTEST_FIRST_LIMIT - firstFailure.length;
      }
    }
    window = (window + text).slice(-PYTEST_WINDOW_LIMIT);
    if (summaryRemain > 0) {
      const take = text.slice(0, summaryRemain);
      summaryStart += take;
      summaryRemain -= take.length;
    } else if (!summaryStart) {
      const index = window.indexOf('short test summary info');
      if (index >= 0) {
        summaryStart = window.slice(index, index + PYTEST_SUMMARY_LIMIT);
        summaryRemain = PYTEST_SUMMARY_LIMIT - summaryStart.length;
      }
    }
    overlap = scan.slice(-400);
  };
  const text = () => {
    if (!truncated) return raw;
    const headAt = indexOfFirstFailure(raw);
    const failure = headAt >= 0 ? raw.slice(headAt, headAt + PYTEST_FIRST_LIMIT) : firstFailure;
    const exception = firstExceptionLine(raw) || exceptionLine;
    if (!header) header = /^collected .+$/m.exec(raw)?.[0]?.slice(0, PYTEST_HEADER_LIMIT) || window.slice(0, PYTEST_HEADER_LIMIT);
    const count = footer.match(/^.*\bin [\d.]+s\b.*$/m)?.[0] ?? '';
    return joinEvidence([header, failure, exception, summaryStart, count]);
  };
  return { push, text };
}

function firstExceptionLine(text: string): string {
  return /^E\s+\S[^\n]{0,240}/m.exec(text)?.[0]?.trim() ?? '';
}

function indexOfFirstFailure(text: string): number {
  const patterns = [
    /ERROR at setup of /,
    /ERROR at teardown of /,
    /={5,}\s*ERRORS\s*={5,}/,
    /={5,}\s*FAILURES\s*={5,}/,
    /^E\s+\S/m,
  ];
  let best = -1;
  for (const pattern of patterns) {
    const match = pattern.exec(text);
    if (match?.index == null) continue;
    if (best < 0 || match.index < best) best = match.index;
  }
  return best;
}

function joinEvidence(parts: string[]): string {
  let out = '';
  for (const part of parts) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const key = trimmed.slice(0, 60);
    if (out.includes(key)) continue;
    out += `${out ? '\n' : ''}${trimmed}`;
  }
  return out;
}

function runnerEnv(): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? '',
    Path: process.env.Path ?? process.env.PATH ?? '',
    SYSTEMROOT: process.env.SYSTEMROOT ?? '',
    SystemRoot: process.env.SystemRoot ?? process.env.SYSTEMROOT ?? '',
    PATHEXT: process.env.PATHEXT ?? '',
    COMSPEC: process.env.COMSPEC ?? '',
    NODE_ENV: process.env.NODE_ENV ?? 'test',
  };
}
