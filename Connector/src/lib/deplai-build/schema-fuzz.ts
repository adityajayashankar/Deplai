import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';

const VERSION = '4.28.0';
const INSTALL_MS = 180_000;
const DOCKER_IMAGE = `deplai-schemathesis:${VERSION}`;

export type SchemaFuzzResult = { ok: boolean; version: string; summary: string; classification: 'passed' | 'generated_code' | 'infrastructure' };

function cacheDirectory(): string {
  const base = process.platform === 'win32' ? process.env.LOCALAPPDATA || path.join(homedir(), 'AppData', 'Local') : process.env.XDG_CACHE_HOME || path.join(homedir(), '.cache');
  return path.join(base, 'Deplai', `schema-verify-${VERSION}`);
}

function pythonIn(root: string): string {
  return path.join(root, process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
}

function cliIn(root: string): string {
  return path.join(root, process.platform === 'win32' ? 'Scripts/st.exe' : 'bin/st');
}

function run(executable: string, argv: string[], signal: AbortSignal, timeoutMs: number): Promise<{ code: number | null; output: string }> {
  return new Promise(resolve => {
    let child;
    try {
      child = spawn(executable, argv, { shell: false, windowsHide: true, signal, env: { PATH: process.env.PATH, Path: process.env.Path, SYSTEMROOT: process.env.SYSTEMROOT, SystemRoot: process.env.SystemRoot, NODE_ENV: process.env.NODE_ENV ?? 'test', NO_COLOR: '1', PYTHONDONTWRITEBYTECODE: '1', PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' } });
    } catch (error) {
      resolve({ code: null, output: error instanceof Error ? error.message : 'Process could not start.' });
      return;
    }
    let output = '';
    const timer = setTimeout(() => child.kill(), timeoutMs);
    const capture = (chunk: Buffer) => { output = (output + String(chunk)).slice(-12_000); };
    child.stdout?.on('data', capture);
    child.stderr?.on('data', capture);
    child.on('error', error => { clearTimeout(timer); resolve({ code: null, output: error.message }); });
    child.on('close', code => { clearTimeout(timer); resolve({ code, output }); });
  });
}

let bootstrap: Promise<{ ok: boolean; cli: string; summary: string }> | null = null;

async function tool(signal: AbortSignal): Promise<{ ok: boolean; cli: string; summary: string }> {
  if (bootstrap) return bootstrap;
  bootstrap = (async () => {
    const dir = cacheDirectory();
    const cli = cliIn(dir);
    if (existsSync(cli)) {
      const version = await run(cli, ['--version'], signal, 10_000);
      if (version.code === 0 && version.output.includes(VERSION)) return { ok: true, cli, summary: `Schemathesis ${VERSION} is cached.` };
      if (version.code == null) return { ok: false, cli, summary: `Cached Schemathesis CLI could not start: ${version.output.slice(0, 300)}` };
    }
    const python = process.platform === 'win32' ? 'python' : 'python3';
    await mkdir(path.dirname(dir), { recursive: true });
    const venv = await run(python, ['-m', 'venv', dir], signal, 60_000);
    if (venv.code !== 0) return { ok: false, cli, summary: `Schemathesis environment could not be created. ${venv.output.slice(-700)}` };
    const installed = await run(pythonIn(dir), ['-m', 'pip', 'install', '--disable-pip-version-check', '--no-input', '--progress-bar', 'off', `schemathesis==${VERSION}`], signal, INSTALL_MS);
    if (installed.code !== 0) return { ok: false, cli, summary: `Schemathesis installation failed. ${installed.output.slice(-700)}` };
    return { ok: true, cli, summary: `Schemathesis ${VERSION} installed in the control verification cache.` };
  })();
  const result = await bootstrap;
  if (!result.ok) bootstrap = null;
  return result;
}

async function dockerTool(signal: AbortSignal): Promise<{ ok: boolean; summary: string }> {
  const existing = await run('docker', ['image', 'inspect', DOCKER_IMAGE], signal, 10_000);
  if (existing.code === 0) return { ok: true, summary: `${DOCKER_IMAGE} is cached.` };
  const context = path.join(process.cwd(), 'docker', 'schemathesis');
  if (!existsSync(path.join(context, 'Dockerfile'))) return { ok: false, summary: 'Pinned Schemathesis Dockerfile is missing from the Connector runtime.' };
  const built = await run('docker', ['build', '--pull=false', '-t', DOCKER_IMAGE, context], signal, INSTALL_MS);
  return built.code === 0 ? { ok: true, summary: `${DOCKER_IMAGE} built.` } : { ok: false, summary: `Pinned Schemathesis image could not be built: ${built.output.slice(-600)}` };
}

function loopback(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' && (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost');
  } catch { return false; }
}

/** Keep a useful repair target without copying generated request bodies or cookies into run events. */
export function summarizeSchemaFuzzFailure(output: string, exitCode: number): string {
  const status = /\[(5\d\d)\]\s*([^\r\n]+)/.exec(output);
  const request = /curl\s+-X\s+([A-Z]+)[\s\S]{0,4000}?\s+https?:\/\/(?:127\.0\.0\.1|localhost):\d+(\/backend\/[^\s'"`]+)/.exec(output);
  const route = request?.[2]?.replace(/^\/backend/, '') ?? 'an API route';
  const malformed = output.includes('\\u0000') || output.includes('\\x00') || /NUL byte/i.test(output);
  if (status) return `FastAPI ${request?.[1] ?? 'request'} ${route} returned HTTP ${status[1]} for generated input${malformed ? ' containing a NUL character' : ''}. Validate or reject the input with a 4xx response before it reaches PostgreSQL; a generated request must not cause a server error.`;
  return `Schemathesis exited ${exitCode} while checking the live API. Inspect the isolated scanner artifact for the failing route; no request payload is included in this event.`;
}

export function schemathesisNoCases(output: string): boolean {
  const tested = /(?:^|\n)\s*Tested:\s*(\d+)/i.exec(output)?.[1];
  const generated = /(?:^|\n)\s*(\d+)\s+generated(?:,|\s|$)/i.exec(output)?.[1];
  return tested === '0' || generated === '0' || /Test cases:\s*\r?\n\s*No test cases were generated/i.test(output);
}

/** Broad robustness checks against the live isolated preview. Business workflows remain separate. */
export async function runSchemaFuzz(input: { origin: string; headers?: Record<string, string>; signal: AbortSignal; maxTimeSeconds?: number; docker?: { network: string; router: string } }): Promise<SchemaFuzzResult> {
  if (!loopback(input.origin)) return { ok: false, version: VERSION, summary: 'Schemathesis requires a loopback preview origin.', classification: 'infrastructure' };
  if (input.docker && (!/^dp[0-9a-f]{10}-edge$/.test(input.docker.network) || input.docker.router !== input.docker.network)) return { ok: false, version: VERSION, summary: 'Schemathesis Docker preview network is invalid.', classification: 'infrastructure' };
  const useDocker = process.platform === 'win32' && Boolean(input.docker);
  const installed = useDocker ? await dockerTool(input.signal) : await tool(input.signal);
  if (!installed.ok) return { ok: false, version: VERSION, summary: installed.summary, classification: 'infrastructure' };
  const localCli = 'cli' in installed && typeof installed.cli === 'string' ? installed.cli : '';
  const target = useDocker ? `http://${input.docker!.router}:3000` : input.origin;
  const args = [
    'run', `${target}/backend/openapi.json`, '--url', `${target}/backend`,
    '--checks', 'not_a_server_error,response_schema_conformance',
    '--phases', 'examples,coverage,fuzzing', '--max-time', String(Math.max(5, Math.min(90, input.maxTimeSeconds ?? 15))), '--max-examples', '8', '--max-failures', '3', '--no-color',
  ];
  for (const [name, value] of Object.entries(input.headers ?? {})) {
    if (typeof value !== 'string') continue;
    if (!/^[A-Za-z0-9-]{1,80}$/.test(name) || !(name.toLowerCase() === 'cookie' ? /^deplai_session=[A-Za-z0-9_.-]{20,160}$/.test(value) : /^[A-Za-z0-9@._:+\/-]{1,180}$/.test(value))) continue;
    args.push('--header', `${name}:${value}`);
  }
  const invoke = (timeoutMs: number) => useDocker
    ? run('docker', ['run', '--rm', '--pull', 'never', '--network', input.docker!.network, '--read-only', '--tmpfs', '/tmp:rw,nosuid,nodev,size=64m', '--security-opt', 'no-new-privileges', '--cap-drop', 'ALL', '--memory', '512m', '--cpus', '1', '--pids-limit', '64', '--user', '65534:65534', '--env', 'HOME=/tmp', DOCKER_IMAGE, ...args], input.signal, timeoutMs)
    : run(localCli, args, input.signal, timeoutMs);
  let result = await invoke(120_000);
  if (result.code === 0 && schemathesisNoCases(result.output) && !input.signal.aborted) {
    const timeIndex = args.indexOf('--max-time') + 1;
    args[timeIndex] = String(Math.max(60, Number(args[timeIndex]) || 15));
    result = await invoke(150_000);
  }
  const summary = result.output.replace(/postgresql:\/\/\S+/gi, 'postgresql://[redacted]').replace(/\b(?:Bearer|Basic)\s+\S+/gi, '[redacted]').replace(/deplai_session=[A-Za-z0-9_.-]+/gi, 'deplai_session=[redacted]').slice(-2_000);
  if (result.code == null) return { ok: false, version: VERSION, summary: `Schemathesis failed to start. ${summary}`, classification: 'infrastructure' };
  if (result.code !== 0) return { ok: false, version: VERSION, summary: summarizeSchemaFuzzFailure(result.output, result.code), classification: 'generated_code' };
  if (schemathesisNoCases(result.output)) return { ok: false, version: VERSION, summary: 'Schemathesis exited without generating API test cases even after a 60-second retry. The scanner did not establish API robustness.', classification: 'infrastructure' };
  return { ok: true, version: VERSION, summary: `Schemathesis ${VERSION} passed live OpenAPI robustness checks. ${summary.slice(-800)}`, classification: 'passed' };
}
