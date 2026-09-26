import { spawn } from 'node:child_process';
import { CONTROL_PLANE_SECRET_KEYS } from './preview-sandbox';
import { APPROVED_RUNTIME_IMAGES, type ApprovedRuntimeImage } from './preview-runtime-types';

export type DockerMount = { type: 'bind' | 'volume'; source: string; target: string; readonly?: boolean };

export type DockerPublish = { hostIp: '127.0.0.1'; hostPort: number; containerPort: number };

export type DockerRunSpec = {
  name: string;
  image: ApprovedRuntimeImage;
  network: string;
  alias?: string;
  user?: string;
  readOnly?: boolean;
  memoryMb: number;
  cpus: number;
  pids: number;
  env: Record<string, string>;
  command: string[];
  labels: Record<string, string>;
  mounts: DockerMount[];
  publish?: DockerPublish;
  tmpfs?: string[];
  capDropAll?: boolean;
  capAdd?: string[];
  noNewPrivileges?: boolean;
  workdir?: string;
  detached?: boolean;
  remove?: boolean;
  blockedValues?: string[];
};

export type DockerText = { ok: boolean; exitCode: number | null; text: string; cancelled: boolean };

const CLI_KEYS = ['PATH', 'Path', 'PATHEXT', 'SystemRoot', 'SYSTEMROOT', 'COMSPEC', 'HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA', 'TEMP', 'TMP', 'DOCKER_HOST', 'DOCKER_CONTEXT', 'DOCKER_CERT_PATH'];

export function assertApprovedImage(image: string): asserts image is ApprovedRuntimeImage {
  if (!(APPROVED_RUNTIME_IMAGES as readonly string[]).includes(image)) throw new Error('Image is not on the preview allowlist.');
}

export function dockerRunArgs(spec: DockerRunSpec): string[] {
  assertApprovedImage(spec.image);
  if (!spec.labels['deplai.preview'] || !spec.labels['deplai.execution']) throw new Error('Preview containers require Deplai ownership labels.');
  const args = ['run'];
  if (spec.detached) args.push('-d');
  if (spec.remove) args.push('--rm');
  args.push('--name', spec.name, '--network', spec.network);
  if (spec.alias) args.push('--network-alias', spec.alias);
  if (spec.user) args.push('--user', spec.user);
  if (spec.readOnly) args.push('--read-only');
  args.push('--memory', `${spec.memoryMb}m`, '--cpus', String(spec.cpus), '--pids-limit', String(spec.pids));
  if (spec.capDropAll) args.push('--cap-drop', 'ALL');
  for (const cap of spec.capAdd ?? []) args.push('--cap-add', cap);
  if (spec.noNewPrivileges) args.push('--security-opt', 'no-new-privileges:true');
  for (const tmp of spec.tmpfs ?? []) args.push('--tmpfs', tmp);
  if (spec.publish) {
    if (spec.publish.hostIp !== '127.0.0.1') throw new Error('Preview ports bind to loopback only.');
    args.push('-p', `127.0.0.1:${spec.publish.hostPort}:${spec.publish.containerPort}`);
  }
  for (const [key, value] of Object.entries(spec.env)) {
    assertContainerEnv(key, value, spec.blockedValues ?? []);
    args.push('-e', `${key}=${value}`);
  }
  for (const mount of spec.mounts) {
    if (/docker\.sock/i.test(mount.source) || /docker\.sock/i.test(mount.target)) throw new Error('Docker socket mounts are not allowed.');
    const mode = mount.readonly ? ',readonly' : '';
    args.push('--mount', `type=${mount.type},source=${mount.source},target=${mount.target}${mode}`);
  }
  for (const [key, value] of Object.entries(spec.labels)) {
    if (/[\r\n]/.test(key) || /[\r\n]/.test(value)) throw new Error('Docker labels cannot contain newlines.');
    args.push('--label', `${key}=${value}`);
  }
  if (spec.workdir) args.push('-w', spec.workdir);
  args.push(spec.image, ...spec.command);
  return args;
}

export function dockerListArgs(kind: 'container' | 'network' | 'volume', filters: string[]): string[] {
  if (!filters.length || filters.some(filter => !filter.startsWith('label=deplai.'))) throw new Error('Refusing unfiltered docker cleanup.');
  const flag = filters.flatMap(filter => ['--filter', filter]);
  if (kind === 'container') return ['ps', '-aq', ...flag];
  if (kind === 'network') return ['network', 'ls', '-q', ...flag];
  return ['volume', 'ls', '-q', ...flag];
}

export function assertContainerEnv(key: string, value: string, blocked: string[]): void {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new Error('Invalid container environment key.');
  const denied = key.toUpperCase() !== 'DATABASE_URL' && (CONTROL_PLANE_SECRET_KEYS as readonly string[]).some(item => item.toUpperCase() === key.toUpperCase());
  if (denied) throw new Error('Control-plane secret cannot be injected.');
  if (/[\r\n\0]/.test(value)) throw new Error('Invalid container environment value.');
  for (const secret of blocked) {
    if (secret.length >= 8 && value.includes(secret)) throw new Error('Control-plane secret cannot be injected.');
  }
}

export function redactText(text: string, secrets: string[]): string {
  let next = text;
  for (const secret of secrets) {
    if (secret.length < 4) continue;
    next = next.split(secret).join('[redacted]');
  }
  return next.slice(-12_000);
}

export async function runDocker(args: string[], options: { timeoutMs: number; signal?: AbortSignal; secrets?: string[] }): Promise<DockerText> {
  const secrets = options.secrets ?? [];
  return new Promise(resolve => {
    let child;
    try {
      child = spawn('docker', args, { shell: false, windowsHide: true, env: cliEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      resolve({ ok: false, exitCode: null, text: redactText(error instanceof Error ? error.message : 'Docker failed to start', secrets), cancelled: false });
      return;
    }
    let text = '';
    const timer = setTimeout(() => child.kill(), options.timeoutMs);
    const onAbort = () => child.kill();
    options.signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout.on('data', chunk => { text = (text + String(chunk)).slice(-16_000); });
    child.stderr.on('data', chunk => { text = (text + String(chunk)).slice(-16_000); });
    child.on('error', error => {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      resolve({ ok: false, exitCode: null, text: redactText(error.message, secrets), cancelled: Boolean(options.signal?.aborted) });
    });
    child.on('close', code => {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      resolve({ ok: code === 0, exitCode: code, text: redactText(text, secrets), cancelled: Boolean(options.signal?.aborted) });
    });
  });
}

export async function dockerAvailable(signal?: AbortSignal): Promise<boolean> {
  const result = await runDocker(['version', '--format', '{{.Server.Version}}'], { timeoutMs: 15_000, signal });
  return result.ok && /\d/.test(result.text);
}

function cliEnv(): NodeJS.ProcessEnv {
  const env: Record<string, string> = {};
  for (const key of CLI_KEYS) {
    const value = process.env[key];
    if (value) env[key] = value;
  }
  return env as NodeJS.ProcessEnv;
}
