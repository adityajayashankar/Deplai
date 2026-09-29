import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { access, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';

/**
 * Isolated interpreter for generated Python.
 * Dependencies are installed into a cached virtualenv keyed by the interpreter
 * version and the dependency manifest. Nothing is installed into the host
 * interpreter, and undeclared imports are never installed.
 */

const ENV_LAYOUT = 'venv-pytest-ruff-httpx-pipcheck-4';
const INSTALL_TIMEOUT_MS = 120_000;
const VENV_TIMEOUT_MS = 45_000;
const PROBE_TIMEOUT_MS = 20_000;
const HARNESS_PACKAGES = ['pytest', 'ruff==0.13.2', 'httpx==0.28.1'];
const IGNORED_IMPORTS = new Set(['pytest', '_pytest']);

const IMPORT_PROVIDERS: Record<string, string[]> = {
  psycopg2: ['psycopg2', 'psycopg2-binary'],
  psycopg: ['psycopg', 'psycopg-binary'],
  yaml: ['pyyaml'],
  pil: ['pillow'],
  cv2: ['opencv-python', 'opencv-python-headless'],
  dotenv: ['python-dotenv'],
  multipart: ['python-multipart'],
  sklearn: ['scikit-learn'],
  bs4: ['beautifulsoup4'],
  dateutil: ['python-dateutil'],
};

export type PythonEnvSuccess = {
  ok: true;
  python: string;
  cacheHit: boolean;
  manifestHash: string;
  pythonVersion: string;
  manifestPath: string;
  manifestPresent: boolean;
};

export type PythonEnvFailure = {
  ok: false;
  failureClass: 'generated_code' | 'infrastructure';
  code: string;
  summary: string;
};

export type PythonEnvPreparation = PythonEnvSuccess | PythonEnvFailure;

type Manifest = {
  path: string;
  present: boolean;
  text: string;
};

type ImportSite = { module: string; file: string };

const inflight = new Map<string, Promise<PythonEnvPreparation>>();
const unsatisfiable = new Map<string, PythonEnvFailure>();
let stdlibNames: Set<string> | null = null;

export function cancelledVerification(): Error {
  const error = new Error('Verification cancelled');
  (error as Error & { code: string }).code = 'CANCELLED';
  return error;
}

export function normalizeDistribution(name: string): string {
  return name.trim().toLowerCase().replace(/[_.]+/g, '-');
}

const SAFE_REQUIREMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*(?:\[[A-Za-z0-9,._-]+\])?(?:[ \t]*(?:==|!=|<=|>=|~=|<|>)[ \t]*[A-Za-z0-9.*+!_-]+(?:[ \t]*,[ \t]*(?:==|!=|<=|>=|~=|<|>)[ \t]*[A-Za-z0-9.*+!_-]+)*)?[ \t]*$/;

function unsafeRequirement(line: string): boolean {
  if (/^(?:-e|--|-[a-zA-Z]|git\+|https?:|svn\+|hg\+|bzr\+)/.test(line)) return true;
  if (line.includes('://') || line.includes('..') || /[`$;&|"'\\]/.test(line)) return true;
  return !SAFE_REQUIREMENT.test(line);
}

export function parseRequirementNames(text: string): { ok: true; names: string[]; lines: string[] } | { ok: false; summary: string } {
  const names: string[] = [];
  const lines: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const withoutComment = raw.split('#')[0]?.trim() ?? '';
    if (!withoutComment) continue;
    if (unsafeRequirement(withoutComment)) {
      return { ok: false, summary: `UNSAFE_DEPENDENCY_SPEC\nDependency manifest line is not installable in the verification environment:\n${withoutComment.slice(0, 180)}\ncode: UNSAFE_DEPENDENCY_SPEC` };
    }
    const name = /^([A-Za-z0-9][A-Za-z0-9._-]*)/.exec(withoutComment)?.[1] ?? '';
    if (!name) return { ok: false, summary: `UNSAFE_DEPENDENCY_SPEC\nDependency manifest line is not a package name:\n${withoutComment.slice(0, 180)}\ncode: UNSAFE_DEPENDENCY_SPEC` };
    names.push(normalizeDistribution(name));
    lines.push(withoutComment);
  }
  return { ok: true, names, lines };
}

export function classifyPipFailure(text: string): 'generated_code' | 'infrastructure' {
  if (/No matching distribution|Could not find a version|Could not find a matching|ResolutionImpossible|Cannot install|Failed to build|subprocess-exited-with-error|Getting requirements to build wheel|pg_config|metadata-generation-failed|Invalid requirement/i.test(text)) {
    return 'generated_code';
  }
  return 'infrastructure';
}

/** Harness tools the manifest does not already declare. A generated pin always wins, so the harness never causes a resolution conflict. */
export function harnessPackagesFor(declared: readonly string[]): string[] {
  const names = new Set(declared.map(normalizeDistribution));
  return HARNESS_PACKAGES.filter(spec => !names.has(normalizeDistribution(/^[A-Za-z0-9._-]+/.exec(spec)?.[0] ?? spec)));
}

export function requirementDeclares(module: string, declared: readonly string[]): boolean {
  const wanted = new Set(declared.map(normalizeDistribution));
  const providers = IMPORT_PROVIDERS[normalizeDistribution(module)] ?? IMPORT_PROVIDERS[module] ?? [normalizeDistribution(module)];
  return providers.some(name => wanted.has(normalizeDistribution(name)));
}

export async function preparePythonVerificationEnvironment(input: {
  root: string;
  target: string;
  basePython: string;
  signal: AbortSignal;
}): Promise<PythonEnvPreparation> {
  if (input.signal.aborted) throw cancelledVerification();
  const api = apiDirectory(input.target);
  if (!api) return infrastructure('PYTHON_TARGET_REJECTED', 'Python verification target is not a safe relative path.');
  const manifest = await readManifest(input.root, api.relative);
  const imports = await collectImports(input.root, api.relative);
  const thirdParty = await filterThirdParty(input.basePython, imports, input.signal);
  if (!thirdParty.ok) return thirdParty.failure;
  const parsed = manifest.present ? parseRequirementNames(manifest.text) : { ok: true as const, names: [], lines: [] };
  if (!parsed.ok) return { ok: false, failureClass: 'generated_code', code: 'UNSAFE_DEPENDENCY_SPEC', summary: parsed.summary };
  const missing = thirdParty.modules.filter(item => !requirementDeclares(item.module, parsed.names));
  if (missing.length) {
    return { ok: false, failureClass: 'generated_code', code: 'RUNTIME_DEPENDENCY_MISSING', summary: missingDependencySummary(missing, manifest.path) };
  }
  if (!manifest.present) {
    const version = await pythonVersion(input.basePython, input.signal);
    return { ok: true, python: input.basePython, cacheHit: true, manifestHash: 'no-manifest', pythonVersion: version || 'unknown', manifestPath: manifest.path, manifestPresent: false };
  }
  const version = await pythonVersion(input.basePython, input.signal);
  if (!version) return infrastructure('PYTHON_UNAVAILABLE', 'Python is not available, so generated dependencies could not be installed.');
  const manifestHash = createHash('sha256').update(`${version}\n${ENV_LAYOUT}\n${manifest.text}`).digest('hex').slice(0, 24);
  const existing = inflight.get(manifestHash);
  if (existing) return existing;
  const created = installCached({ ...input, version, manifestHash, manifest, lines: parsed.lines, harness: harnessPackagesFor(parsed.names), modules: thirdParty.modules });
  inflight.set(manifestHash, created);
  try {
    return await created;
  } finally {
    if (inflight.get(manifestHash) === created) inflight.delete(manifestHash);
  }
}

function missingDependencySummary(missing: ImportSite[], manifestPath: string): string {
  const lines = [
    'GENERATED_CODE_FAILURE',
    'code: RUNTIME_DEPENDENCY_MISSING',
    ...missing.slice(0, 8).flatMap(item => [
      `Module: ${item.module}`,
      `Imported from: ${item.file}`,
    ]),
    `Dependency manifest: ${manifestPath}`,
    'The imported module is not declared. It was not installed.',
  ];
  return lines.join('\n');
}

function dependencyNotInstallable(manifestPath: string, lines: string[], pipText: string): string {
  return [
    'GENERATED_CODE_FAILURE',
    'code: DEPENDENCY_NOT_INSTALLABLE',
    `Dependency manifest: ${manifestPath}`,
    'Declared dependencies:',
    ...(lines.length ? lines.slice(0, 20).map(line => `- ${line}`) : ['- none']),
    'Installation failed:',
    tail(pipText),
    'The manifest was not installed. Change the declared packages or versions so they install for this interpreter.',
  ].join('\n');
}

function infrastructure(code: string, summary: string): PythonEnvFailure {
  return {
    ok: false,
    failureClass: 'infrastructure',
    code,
    summary: `VERIFICATION_INFRASTRUCTURE_FAILURE\n${summary}\ncode: ${code}`,
  };
}

async function installCached(input: {
  basePython: string;
  signal: AbortSignal;
  version: string;
  manifestHash: string;
  manifest: Manifest;
  lines: string[];
  harness: string[];
  modules: ImportSite[];
}): Promise<PythonEnvPreparation> {
  // Native extensions cannot live under the user Temp directory: Windows
  // Application Control blocks DLLs loaded from there (psycopg2._psycopg).
  const root = verificationCacheRoot();
  const envDir = path.join(root, input.manifestHash);
  const python = venvPython(envDir);
  const marker = path.join(envDir, 'deplai-env.json');
  const remembered = unsatisfiable.get(input.manifestHash);
  if (remembered) return remembered;
  if (await markerMatches(marker, input.manifestHash, input.version, python)) {
    const checked = await runProcess(python, ['-m', 'pip', 'check'], envDir, input.signal, PROBE_TIMEOUT_MS, runtimeEnv());
    if (!checked.ok) return { ok: false, failureClass: 'generated_code', code: 'DEPENDENCY_CONFLICT', summary: `DEPENDENCY_CONFLICT\nThe isolated Python environment has incompatible installed dependencies. ${tail(checked.text)}` };
    return { ok: true, python, cacheHit: true, manifestHash: input.manifestHash, pythonVersion: input.version, manifestPath: input.manifest.path, manifestPresent: true };
  }
  await rm(envDir, { recursive: true, force: true });
  await mkdir(root, { recursive: true });
  const requirementsPath = path.join(root, `${input.manifestHash}.requirements.txt`);
  await writeFile(requirementsPath, `${input.lines.join('\n')}\n`, 'utf8');
  try {
    if (input.signal.aborted) throw cancelledVerification();
    const venv = await runProcess(input.basePython, ['-m', 'venv', envDir], tmpdir(), input.signal, VENV_TIMEOUT_MS, processEnv());
    if (!venv.ok) {
      await rm(envDir, { recursive: true, force: true });
      return infrastructure('DEPENDENCY_INSTALL_FAILED', `Could not create an isolated Python environment. ${tail(venv.text)}`);
    }
    const pip = await runProcess(python, ['-m', 'pip', 'install', '--disable-pip-version-check', '--no-input', '--timeout', '30', '--retries', '1', '--progress-bar', 'off', '-r', requirementsPath, ...input.harness], envDir, input.signal, INSTALL_TIMEOUT_MS, pipEnv(root));
    if (!pip.ok) {
      await rm(envDir, { recursive: true, force: true });
      if (classifyPipFailure(pip.text) === 'generated_code') {
        const failure: PythonEnvFailure = {
          ok: false,
          failureClass: 'generated_code',
          code: 'DEPENDENCY_NOT_INSTALLABLE',
          summary: dependencyNotInstallable(input.manifest.path, input.lines, pip.text),
        };
        unsatisfiable.set(input.manifestHash, failure);
        return failure;
      }
      return infrastructure('DEPENDENCY_INSTALL_FAILED', `Declared dependencies failed to install. ${tail(pip.text)}`);
    }
    const integrity = await runProcess(python, ['-m', 'pip', 'check'], envDir, input.signal, PROBE_TIMEOUT_MS, runtimeEnv());
    if (!integrity.ok) {
      await rm(envDir, { recursive: true, force: true });
      return { ok: false, failureClass: 'generated_code', code: 'DEPENDENCY_CONFLICT', summary: `DEPENDENCY_CONFLICT\nInstalled Python dependencies conflict. ${tail(integrity.text)}` };
    }
    const modules = [...new Set(input.modules.map(item => item.module))];
    const imported = await runProcess(python, ['-c', 'import importlib,sys\nfor name in sys.argv[1:]:\n    importlib.import_module(name)\n', 'pytest', ...modules], envDir, input.signal, PROBE_TIMEOUT_MS, runtimeEnv());
    if (!imported.ok) {
      await rm(envDir, { recursive: true, force: true });
      return infrastructure('DEPENDENCY_INSTALL_INCOMPLETE', `A declared dependency did not import after installation. ${tail(imported.text)}`);
    }
    await writeFile(marker, JSON.stringify({ hash: input.manifestHash, pythonVersion: input.version, layout: ENV_LAYOUT }), 'utf8');
    unsatisfiable.delete(input.manifestHash);
    return { ok: true, python, cacheHit: false, manifestHash: input.manifestHash, pythonVersion: input.version, manifestPath: input.manifest.path, manifestPresent: true };
  } catch (error) {
    await rm(envDir, { recursive: true, force: true });
    await rm(requirementsPath, { force: true });
    if (input.signal.aborted || (error as { code?: string }).code === 'CANCELLED') throw cancelledVerification();
    throw error;
  }
}

async function markerMatches(marker: string, hash: string, version: string, python: string): Promise<boolean> {
  try {
    const parsed = JSON.parse(await readFile(marker, 'utf8')) as { hash?: string; pythonVersion?: string; layout?: string };
    if (parsed.hash !== hash || parsed.pythonVersion !== version || parsed.layout !== ENV_LAYOUT) return false;
    await access(python);
    return true;
  } catch {
    return false;
  }
}

function verificationCacheRoot(): string {
  const base = process.platform === 'win32'
    ? (process.env.LOCALAPPDATA || path.join(homedir(), 'AppData', 'Local'))
    : (process.env.XDG_CACHE_HOME || path.join(homedir(), '.cache'));
  return path.join(base, 'Deplai', 'py-verify');
}

function venvPython(envDir: string): string {
  return process.platform === 'win32' ? path.join(envDir, 'Scripts', 'python.exe') : path.join(envDir, 'bin', 'python');
}

function apiDirectory(target: string): { relative: string } | null {
  const relative = target.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  if (!relative || relative.includes('..') || relative.startsWith('/') || relative.length > 180) return null;
  const file = relative.endsWith('.py');
  const dirRelative = file ? relative.split('/').slice(0, -1).join('/') : relative;
  if (!dirRelative) return null;
  return { relative: dirRelative };
}

async function readManifest(root: string, apiRelative: string): Promise<Manifest> {
  const candidates = [
    `${apiRelative}/requirements.txt`,
    'requirements.txt',
    `${apiRelative}/pyproject.toml`,
    'pyproject.toml',
  ];
  for (const relative of candidates) {
    const text = await readText(root, relative);
    if (text == null) continue;
    if (relative.endsWith('.toml')) {
      const extracted = pyprojectDependencies(text);
      if (extracted == null) continue;
      return { path: relative, present: true, text: extracted };
    }
    return { path: relative, present: true, text };
  }
  return { path: `${apiRelative}/requirements.txt`, present: false, text: '' };
}

function pyprojectDependencies(text: string): string | null {
  const project = text.match(/\[project\][\s\S]*?(?:\n\[|$)/);
  const body = project?.[0] ?? '';
  const list = body.match(/dependencies\s*=\s*\[([\s\S]*?)\]/);
  if (!list) return null;
  const lines = [...list[1].matchAll(/"([^"]+)"|'([^']+)'/g)].map(item => (item[1] || item[2] || '').trim()).filter(Boolean);
  return lines.length ? `${lines.join('\n')}\n` : '';
}

async function collectImports(root: string, apiRelative: string): Promise<ImportSite[]> {
  const dir = path.join(root, ...apiRelative.split('/'));
  const files = await pythonFiles(dir, apiRelative);
  const found: ImportSite[] = [];
  const local = new Set(files.map(file => path.basename(file.relative, '.py')));
  for (const file of files) {
    const source = await readText(root, file.relative);
    if (!source) continue;
    for (const importName of modulesInSource(source)) {
      if (IGNORED_IMPORTS.has(importName) || local.has(importName)) continue;
      found.push({ module: importName, file: file.relative });
    }
  }
  return found;
}

function modulesInSource(source: string): string[] {
  const names = new Set<string>();
  for (const match of source.matchAll(/^\s*import\s+([A-Za-z_][A-Za-z0-9_., \t]+)/gm)) {
    for (const part of (match[1] ?? '').split(',')) {
      const name = part.trim().split(/\s+/)[0]?.split('.')[0] ?? '';
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) names.add(name);
    }
  }
  for (const match of source.matchAll(/^\s*from\s+([A-Za-z_][A-Za-z0-9_.]*)\s+import\s+/gm)) {
    const name = (match[1] ?? '').split('.')[0] ?? '';
    if (name) names.add(name);
  }
  for (const match of source.matchAll(/importorskip\(\s*['"]([A-Za-z_][A-Za-z0-9_]*)['"]/g)) {
    if (match[1]) names.add(match[1]);
  }
  return [...names];
}

async function pythonFiles(dir: string, relativeDir: string): Promise<Array<{ relative: string }>> {
  const { readdir } = await import('node:fs/promises');
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const files: Array<{ relative: string }> = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.py') || entry.name.startsWith('.')) continue;
    if (entry.name === '__init__.py') continue;
    files.push({ relative: `${relativeDir}/${entry.name}` });
    if (files.length >= 40) break;
  }
  return files;
}

async function filterThirdParty(python: string, imports: ImportSite[], signal: AbortSignal): Promise<{ ok: true; modules: ImportSite[] } | { ok: false; failure: PythonEnvFailure }> {
  if (!imports.length) return { ok: true, modules: [] };
  const names = await stdlib(python, signal);
  if (!names) return { ok: false, failure: infrastructure('PYTHON_UNAVAILABLE', 'Python could not report its standard library, so dependency classification stopped.') };
  const modules: ImportSite[] = [];
  const seen = new Set<string>();
  for (const item of imports) {
    if (names.has(item.module) || seen.has(item.module)) continue;
    seen.add(item.module);
    modules.push(item);
  }
  return { ok: true, modules };
}

async function stdlib(python: string, signal: AbortSignal): Promise<Set<string> | null> {
  if (stdlibNames) return stdlibNames;
  const result = await runProcess(python, ['-c', 'import json,sys; print(json.dumps(sorted(set(sys.stdlib_module_names) | set(sys.builtin_module_names))))'], tmpdir(), signal, PROBE_TIMEOUT_MS, processEnv());
  if (!result.ok) return null;
  try {
    const parsed = JSON.parse(result.text.trim().split(/\r?\n/).at(-1) || '[]') as string[];
    stdlibNames = new Set(parsed);
    return stdlibNames;
  } catch {
    return null;
  }
}

async function pythonVersion(python: string, signal: AbortSignal): Promise<string> {
  const result = await runProcess(python, ['-c', 'import sys; print(sys.version.split()[0])'], tmpdir(), signal, PROBE_TIMEOUT_MS, processEnv());
  if (!result.ok) return '';
  return result.text.trim().split(/\r?\n/).at(-1)?.trim() ?? '';
}

async function readText(root: string, relative: string): Promise<string | null> {
  if (!relative || relative.includes('..') || relative.startsWith('/') || relative.includes('\\')) return null;
  try {
    return await readFile(path.join(root, ...relative.split('/')), 'utf8');
  } catch {
    return null;
  }
}

function processEnv(): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? '',
    Path: process.env.Path ?? process.env.PATH ?? '',
    SYSTEMROOT: process.env.SYSTEMROOT ?? '',
    SystemRoot: process.env.SystemRoot ?? process.env.SYSTEMROOT ?? '',
    PATHEXT: process.env.PATHEXT ?? '',
    COMSPEC: process.env.COMSPEC ?? '',
    TEMP: process.env.TEMP ?? '',
    TMP: process.env.TMP ?? '',
    NODE_ENV: process.env.NODE_ENV ?? 'test',
    PYTHONNOUSERSITE: '1',
    PYTHONDONTWRITEBYTECODE: '1',
  };
}

function pipEnv(cacheRoot: string): NodeJS.ProcessEnv {
  return {
    ...processEnv(),
    PIP_DISABLE_PIP_VERSION_CHECK: '1',
    PIP_NO_PYTHON_VERSION_WARNING: '1',
    PIP_CACHE_DIR: path.join(cacheRoot, 'pip-cache'),
  };
}

function runtimeEnv(): NodeJS.ProcessEnv {
  return { ...processEnv(), PYTHONNOUSERSITE: '1' };
}

function tail(text: string): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length <= 500 ? clean : clean.slice(-500);
}

function runProcess(executable: string, args: string[], cwd: string, signal: AbortSignal, timeoutMs: number, env: NodeJS.ProcessEnv): Promise<{ ok: boolean; text: string }> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(cancelledVerification());
      return;
    }
    let settled = false;
    let child;
    try {
      child = spawn(executable, args, { cwd, shell: false, windowsHide: true, signal, env });
    } catch (error) {
      resolve({ ok: false, text: error instanceof Error ? error.message : 'Process failed to start' });
      return;
    }
    let text = '';
    const timer = setTimeout(() => child.kill(), timeoutMs);
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    child.stdout.on('data', chunk => { text = (text + String(chunk)).slice(-4_000); });
    child.stderr.on('data', chunk => { text = (text + String(chunk)).slice(-4_000); });
    child.on('error', error => finish(() => {
      if (signal.aborted || error.name === 'AbortError') reject(cancelledVerification());
      else resolve({ ok: false, text: error.message });
    }));
    child.on('close', code => finish(() => {
      if (signal.aborted) reject(cancelledVerification());
      else resolve({ ok: code === 0, text });
    }));
  });
}
