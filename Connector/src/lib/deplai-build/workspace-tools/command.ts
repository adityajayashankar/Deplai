import { spawn } from 'node:child_process';
import { WorkspaceToolError } from './paths';

/**
 * run_command accepts only exact argv prefixes from the allowlist. The command string is
 * tokenised on whitespace; shell syntax is rejected, and the process runs without a shell.
 */

export const DEFAULT_COMMAND_ALLOWLIST: readonly (readonly string[])[] = [
  ['npx', 'tsc', '--noEmit'],
  ['npx', 'prisma', 'validate'],
  ['npx', 'prisma', 'generate'],
  ['npx', 'prisma', 'format'],
  ['npm', 'run', 'typecheck'],
  ['npm', 'run', 'build'],
  ['npm', 'run', 'db:validate'],
  ['npm', 'run', 'db:generate'],
];

export type CommandResult = { command: string; exitCode: number | null; ok: boolean; durationMs: number; output: string; timedOut: boolean };

export type CommandOptions = {
  cwd: string;
  allowlist?: readonly (readonly string[])[];
  timeoutMs?: number;
  env?: Record<string, string>;
  signal?: AbortSignal;
  /** Resolves argv[0] to an executable (e.g. npx -> npx.cmd on Windows). */
  resolveExecutable?: (name: string) => string;
};

const OUTPUT_TAIL = 12_000;

export function parseCommand(command: unknown): string[] {
  if (typeof command !== 'string' || !command.trim() || command.length > 300) throw new WorkspaceToolError('INVALID_ARGUMENT', 'command must be a short string');
  if (/[;&|`$<>(){}\\'"\n\r*?]/.test(command)) throw new WorkspaceToolError('COMMAND_DENIED', 'shell syntax is not allowed; run one allowlisted command', { command });
  return command.trim().split(/\s+/);
}

export function isAllowed(argv: string[], allowlist: readonly (readonly string[])[]): boolean {
  return allowlist.some(prefix => prefix.length === argv.length && prefix.every((token, index) => argv[index] === token));
}

export function redactOutput(text: string): string {
  return text
    .replace(/\b(postgres(?:ql)?:\/\/)[^\s@]+@/gi, '$1[redacted]@')
    .replace(/\b(api[_-]?key|secret|password|token|authorization)\s*[:=]\s*\S+/gi, '$1=[redacted]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/g, 'Bearer [redacted]');
}

export async function runCommand(command: unknown, options: CommandOptions): Promise<CommandResult> {
  const argv = parseCommand(command);
  const allowlist = options.allowlist ?? DEFAULT_COMMAND_ALLOWLIST;
  if (!isAllowed(argv, allowlist)) {
    throw new WorkspaceToolError('COMMAND_DENIED', `"${argv.join(' ')}" is not allowlisted. Allowed: ${allowlist.map(item => item.join(' ')).join('; ')}`, { command: argv.join(' ') });
  }
  const timeoutMs = Math.min(options.timeoutMs ?? 300_000, 900_000);
  const started = Date.now();
  const executable = options.resolveExecutable ? options.resolveExecutable(argv[0]) : argv[0];
  return new Promise<CommandResult>((resolve, reject) => {
    let output = '';
    let timedOut = false;
    const child = spawn(executable, argv.slice(1), {
      cwd: options.cwd,
      env: (options.env ?? { PATH: process.env.PATH ?? '' }) as NodeJS.ProcessEnv,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const append = (chunk: Buffer) => {
      output += chunk.toString('utf8');
      if (output.length > OUTPUT_TAIL * 4) output = output.slice(-OUTPUT_TAIL * 2);
    };
    child.stdout.on('data', append);
    child.stderr.on('data', append);
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeoutMs);
    const abort = () => child.kill('SIGKILL');
    options.signal?.addEventListener('abort', abort, { once: true });
    child.on('error', error => {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', abort);
      reject(new WorkspaceToolError('COMMAND_FAILED', `could not start ${argv[0]}: ${error.message}`, { command: argv.join(' ') }));
    });
    child.on('close', code => {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', abort);
      const tail = output.length > OUTPUT_TAIL ? `... [${output.length - OUTPUT_TAIL} earlier chars omitted]\n${output.slice(-OUTPUT_TAIL)}` : output;
      resolve({ command: argv.join(' '), exitCode: code, ok: code === 0 && !timedOut, durationMs: Date.now() - started, output: redactOutput(tail), timedOut });
    });
  });
}
