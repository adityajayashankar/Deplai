import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { runDocker } from './preview-docker';
import { readWorktreeFiles } from './task-executor';

const IMAGES = {
  gitleaks: 'zricethezav/gitleaks@sha256:0e99e8821643ea5b235718642b93bb32486af9c8162c8b8731f7cbdc951a7f46',
  syft: 'anchore/syft@sha256:678bfa565b60f747aac0f8e964fe5588a24445b8d0a480e91f6efd70020dfbb0',
  grype: 'anchore/grype@sha256:ddf9e9f204049f3a4a0955ef70873cabab6a31432125ad4f20a490b54950a253',
  bearer: 'bearer/bearer@sha256:054087ae504572bea7385f33c6a278571d03919fdc05f042c4de827b84ba2210',
} as const;

/**
 * The pinned Bearer image downloads these rule packs from GitHub on every run, which
 * times out from inside the scanner container. The host fetches them once, verifies
 * the digests, and mounts them read-only so Bearer runs without a network.
 */
export const BEARER_RULES = {
  version: 'v0.48.4',
  packs: {
    javascript: '08c12673a8bdcf0cb0332aac93c1657baba1d2d27503e954f564268f76482688',
    python: '771bf56a12e6abbf36549174f32b93d83244e879dc36247e2281f9e755cc6208',
  },
} as const;
const BEARER_RULE_PACK_LIMIT = 20 * 1024 * 1024;
const execFileAsync = promisify(execFile);

export type SecurityCheck = { tool: keyof typeof IMAGES; version: string; status: 'passed' | 'failed' | 'unavailable'; findings: number; detail: string };
export type SecurityBaseline = { ok: boolean; checks: SecurityCheck[] };

function scanArgs(image: string, root: string | null, output: string, network: 'none' | 'bridge', argv: string[], extra: string[] = []): string[] {
  return [
    'run', '--rm', '--network', network, '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges:true',
    '--memory', '1g', '--pids-limit', '128', '--tmpfs', '/tmp:rw,size=128m',
    ...(root ? ['--mount', `type=bind,source=${path.resolve(root)},target=/src,readonly`] : []),
    '--mount', `type=bind,source=${path.resolve(output)},target=/out`, ...extra, image, ...argv,
  ];
}

async function json(file: string): Promise<unknown | null> {
  try { return JSON.parse(await readFile(file, 'utf8')) as unknown; } catch { return null; }
}

/** Returns a directory holding one extracted, digest-verified directory per pinned Bearer rule pack. */
export async function ensureBearerRules(signal?: AbortSignal, cacheRoot = process.env.DEPLAI_BEARER_RULES_DIR || path.join(tmpdir(), 'deplai-bearer-rules')): Promise<string> {
  const target = path.join(cacheRoot, BEARER_RULES.version);
  if (existsSync(path.join(target, '.verified'))) return target;
  await mkdir(cacheRoot, { recursive: true });
  const staging = await mkdtemp(path.join(cacheRoot, 'staging-'));
  try {
    for (const [language, digest] of Object.entries(BEARER_RULES.packs)) {
      const response = await fetch(`https://github.com/Bearer/bearer-rules/releases/download/${BEARER_RULES.version}/${language}.tar.gz`, { signal, redirect: 'follow' });
      if (!response.ok) throw new Error(`${language} rules returned HTTP ${response.status}`);
      const bytes = Buffer.from(await response.arrayBuffer());
      if (bytes.length > BEARER_RULE_PACK_LIMIT) throw new Error(`${language} rules exceed the size limit`);
      if (createHash('sha256').update(bytes).digest('hex') !== digest) throw new Error(`${language} rules do not match the pinned digest`);
      const archive = path.join(staging, `${language}.tar.gz`);
      await writeFile(archive, bytes);
      await mkdir(path.join(staging, language));
      await execFileAsync('tar', ['-xzf', archive, '-C', path.join(staging, language)], { signal, windowsHide: true });
      await rm(archive, { force: true });
    }
    await writeFile(path.join(staging, '.verified'), BEARER_RULES.version, 'utf8');
    try {
      await rename(staging, target);
    } catch (error) {
      if (!existsSync(path.join(target, '.verified'))) throw error;
    }
    return target;
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

function list(value: unknown): unknown[] { return Array.isArray(value) ? value : []; }
function object(value: unknown): Record<string, unknown> { return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}; }

/** Scans a read-only generated worktree. Raw scanner reports stay in a temporary directory. */
export async function runSecurityBaseline(root: string, signal?: AbortSignal): Promise<SecurityBaseline> {
  const checks: SecurityCheck[] = [];
  if (!existsSync(root)) return { ok: false, checks: [{ tool: 'gitleaks', version: '8.21.2', status: 'unavailable', findings: 0, detail: 'Generated worktree is missing.' }] };
  const output = await mkdtemp(path.join(tmpdir(), 'deplai-security-'));
  try {
    const source = path.join(output, 'source');
    const files = await readWorktreeFiles(root);
    const selected = Object.entries(files).filter(([name]) => /^(apps|database)\//.test(name) || /^[^/]+\.(?:py|tsx?|jsx?|json|ya?ml|toml|lock|sql|md)$/.test(name) && name !== 'runtime-diagnostics.json' && name !== 'NOT_READY.txt');
    if (!selected.length) return { ok: false, checks: [{ tool: 'gitleaks', version: '8.21.2', status: 'unavailable', findings: 0, detail: 'No generated application source was available to scan.' }] };
    for (const [name, contents] of selected) {
      const target = path.join(source, ...name.split('/'));
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, contents, 'utf8');
    }
    const secrets = await runDocker(scanArgs(IMAGES.gitleaks, source, output, 'none', ['detect', '--source', '/src', '--no-git', '--redact', '--no-banner', '--log-level', 'error', '--report-format', 'json', '--report-path', '/out/secrets.json']), { timeoutMs: 90_000, signal });
    const secretReport = await json(path.join(output, 'secrets.json'));
    const secretCount = list(secretReport).length;
    checks.push({ tool: 'gitleaks', version: '8.21.2', status: secrets.ok && Array.isArray(secretReport) && secretCount === 0 ? 'passed' : secretCount > 0 ? 'failed' : 'unavailable', findings: secretCount, detail: secretCount ? `${secretCount} secret finding(s).` : secrets.ok && Array.isArray(secretReport) ? 'No secrets found.' : 'Gitleaks did not produce a valid report.' });

    const rules = await ensureBearerRules(signal).then(dir => ({ dir, error: '' }), (error: Error) => ({ dir: '', error: error.message }));
    if (!rules.dir) {
      checks.push({ tool: 'bearer', version: `pinned image, rules ${BEARER_RULES.version}`, status: 'unavailable', findings: 0, detail: `Bearer rules could not be fetched: ${rules.error}`.slice(0, 300) });
    } else {
      const ruleArgs = Object.keys(BEARER_RULES.packs).flatMap(language => ['--external-rule-dir', `/rules/${language}`]);
      const staticScan = await runDocker(scanArgs(IMAGES.bearer, source, output, 'none', ['scan', '/src', '--format', 'json', '--output', '/out/bearer.json', '--no-extract', '--quiet', '--hide-progress-bar', '--disable-default-rules', ...ruleArgs, '--disable-version-check'], ['--mount', `type=bind,source=${path.resolve(rules.dir)},target=/rules,readonly`]), { timeoutMs: 120_000, signal });
      const rawStatic = await json(path.join(output, 'bearer.json'));
      const staticReport = object(rawStatic);
      const findings = Array.isArray(rawStatic) ? rawStatic : list(staticReport.findings);
      const critical = list(staticReport.critical).length + findings.filter(item => String(object(item).severity ?? '').toLowerCase() === 'critical').length;
      const bearerValid = rawStatic !== null && typeof rawStatic === 'object';
      checks.push({ tool: 'bearer', version: `pinned image, rules ${BEARER_RULES.version}`, status: !bearerValid ? 'unavailable' : critical ? 'failed' : staticScan.ok || staticScan.exitCode === 1 ? 'passed' : 'unavailable', findings: critical, detail: !bearerValid ? 'Bearer did not produce a valid report.' : critical ? `${critical} critical dangerous-code finding(s).` : staticScan.ok || staticScan.exitCode === 1 ? 'No critical dangerous-code findings.' : 'Bearer did not complete successfully.' });
      if (!staticScan.ok && !bearerValid) checks.at(-1)!.detail = 'Bearer scan failed before a valid report was produced.';
    }

    const sbom = await runDocker(scanArgs(IMAGES.syft, source, output, 'none', ['scan', 'dir:/src', '-o', 'syft-json=/out/sbom.json', '-q']), { timeoutMs: 120_000, signal });
    const sbomReport = object(await json(path.join(output, 'sbom.json')));
    const packageCount = list(sbomReport.artifacts).length;
    const sbomValid = sbom.ok && Array.isArray(sbomReport.artifacts);
    checks.push({ tool: 'syft', version: '1.51.0', status: sbomValid ? 'passed' : 'unavailable', findings: 0, detail: sbomValid ? `SBOM contains ${packageCount} package(s).` : 'Syft did not produce a valid SBOM.' });

    if (sbomValid) {
      const vulnerability = await runDocker(scanArgs(IMAGES.grype, null, output, 'bridge', ['sbom:/out/sbom.json', '-o', 'json', '--file', '/out/grype.json', '--fail-on', 'critical', '-q'], ['--env', 'GRYPE_DB_CACHE_DIR=/cache', '--env', 'TMPDIR=/cache', '--mount', 'type=volume,source=deplai-grype-db-0117,target=/cache']), { timeoutMs: 180_000, signal });
      const vulnerabilityReport = object(await json(path.join(output, 'grype.json')));
      const matches = list(vulnerabilityReport.matches);
      const criticalMatches = matches.filter(item => String(object(object(item).vulnerability).severity ?? '').toLowerCase() === 'critical').length;
      const valid = Array.isArray(vulnerabilityReport.matches);
      checks.push({ tool: 'grype', version: '0.117.0', status: !valid ? 'unavailable' : criticalMatches ? 'failed' : vulnerability.ok ? 'passed' : 'unavailable', findings: criticalMatches, detail: !valid ? 'Grype did not produce a valid vulnerability report.' : criticalMatches ? `${criticalMatches} critical dependency finding(s).` : vulnerability.ok ? 'No critical dependency findings.' : 'Grype did not complete successfully.' });
    } else checks.push({ tool: 'grype', version: '0.117.0', status: 'unavailable', findings: 0, detail: 'Grype requires a valid current Syft SBOM.' });

    return { ok: checks.every(check => check.status === 'passed'), checks };
  } finally {
    await rm(output, { recursive: true, force: true });
  }
}
