import { spawn } from 'node:child_process';
import { mkdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { assertIdentifier, assertSource, type BuildSession } from './contracts';

export class RevisionError extends Error {
  readonly code: 'WRITE_OWNERSHIP_CONFLICT' | 'MERGE_CONFLICT' | 'VERIFICATION_REQUIRED' | 'PREVIEW_REVISION_MISMATCH' | 'PATH_OUTSIDE_OWNERSHIP' | 'DEPENDENCY_UNMET' | 'CHECKPOINT_NOT_FOUND';
  constructor(code: RevisionError['code'], message: string) {
    super(message);
    this.name = 'RevisionError';
    this.code = code;
  }
}

export type TaskHistoryEntry = {
  checkpointId: string;
  role: string;
  taskId: string;
  summary: string;
  changedFiles: string[];
  verification: 'pending' | 'passed' | 'failed';
  revision: string | null;
};

export type RevisionTask = {
  taskId: string;
  role: string;
  baseRevision: string;
  branch: string;
  worktreeId: string;
  worktreePath: string;
  writePaths: string[];
  dependsOn: string[];
  coordinateShared: boolean;
  verification: 'pending' | 'passed' | 'failed';
  revision: string | null;
};

const FROZEN = ['.deplai', 'package.json', 'package-lock.json'];
const sha = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

export function bindSessionPreview(session: BuildSession, worktreeId: string, revision: string): BuildSession {
  assertIdentifier(worktreeId);
  assertSource('IMPORT_REPOSITORY', revision);
  return { ...session, active_worktree_id: worktreeId, active_preview_revision: revision, preview_id: null };
}

function relativePath(value: string): string {
  if (typeof value !== 'string' || !value || value.length > 200 || value.startsWith('/') || value.includes('\\') || value.includes('..') || value.split('/').some(part => !part || part === '.')) throw new Error('Invalid task path');
  return value.replace(/\/$/, '');
}

function overlaps(left: string[], right: string[]): boolean {
  return left.some(a => right.some(b => a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`)));
}

function git(cwd: string, hooks: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', ['-c', 'core.autocrlf=false', '-c', `core.hooksPath=${hooks}`, ...args], {
      cwd, shell: false, windowsHide: true,
      env: { ...process.env, GIT_AUTHOR_NAME: 'Deplai Build', GIT_AUTHOR_EMAIL: 'build@deplai.local', GIT_COMMITTER_NAME: 'Deplai Build', GIT_COMMITTER_EMAIL: 'build@deplai.local', GIT_MERGE_AUTOEDIT: 'no' },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += String(chunk); });
    child.stderr.on('data', chunk => { stderr += String(chunk); });
    child.on('error', reject);
    child.on('close', code => {
      if (code === 0) resolve(stdout.trim());
      else reject(Object.assign(new Error(stderr.trim() || stdout.trim() || `git ${args[0]} failed`), { code, stdout, stderr }));
    });
  });
}

export async function createRevisionController(options: { repository: string; worktrees: string; session: BuildSession }) {
  const repository = await realpath(options.repository);
  const worktrees = await realpath(options.worktrees);
  const relative = path.relative(repository, worktrees);
  if (relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))) throw new Error('Task worktrees must stay outside the repository');
  const hooks = path.join(worktrees, 'hooks');
  await mkdir(hooks, { recursive: true });
  const tasks = new Map<string, RevisionTask>();
  const checkpoints = new Map<string, string>();
  const history: TaskHistoryEntry[] = [];
  let queue: Promise<unknown> = Promise.resolve();
  let session = { ...options.session };
  let knownGood = (await git(repository, hooks, ['rev-parse', 'HEAD'])).toLowerCase();
  if (!sha.test(knownGood)) throw new Error('Repository HEAD is not an exact revision');
  const previewPath = path.join(worktrees, 'preview');
  await git(repository, hooks, ['worktree', 'add', '--detach', previewPath, knownGood]);
  session = bindSessionPreview(session, 'preview', knownGood);

  const exclusive = <T>(work: () => Promise<T>): Promise<T> => {
    const run = queue.then(work, work);
    queue = run.then(() => undefined, () => undefined);
    return run;
  };
  const taskOf = (taskId: string) => {
    assertIdentifier(taskId);
    const task = tasks.get(taskId);
    if (!task) throw new Error('Task worktree not found');
    return task;
  };
  const headOf = async (cwd: string) => (await git(cwd, hooks, ['rev-parse', 'HEAD'])).toLowerCase();
  const changedFiles = async (task: RevisionTask) => {
    const committed = await git(task.worktreePath, hooks, ['diff', '--name-only', task.baseRevision, 'HEAD']);
    const pending = await git(task.worktreePath, hooks, ['status', '--porcelain']);
    const names = new Set<string>();
    for (const line of `${committed}\n${pending}`.split(/\r?\n/)) {
      const name = line.replace(/^\s*[MADRCU?!]{1,2}\s+/, '').trim().replaceAll('\\', '/');
      if (name) names.add(name);
    }
    return [...names];
  };
  const assertOwned = (task: RevisionTask, files: string[]) => {
    for (const file of files) {
      const frozen = FROZEN.some(item => file === item || file.startsWith(`${item}/`));
      if (frozen && !task.coordinateShared) throw new RevisionError('PATH_OUTSIDE_OWNERSHIP', `${file} is a frozen shared contract`);
      if (!overlaps([file], task.writePaths) && !(frozen && task.coordinateShared)) throw new RevisionError('PATH_OUTSIDE_OWNERSHIP', `${file} is outside this task`);
    }
  };
  const revalidate = async (revision: string) => {
    const actual = await headOf(previewPath);
    if (actual !== revision || session.active_preview_revision !== revision) throw new RevisionError('PREVIEW_REVISION_MISMATCH', 'Preview worktree does not match the recorded revision');
  };

  return {
    session: () => ({ ...session }),
    knownGood: () => knownGood,
    history: () => history.map(entry => ({ ...entry, changedFiles: [...entry.changedFiles] })),
    tasks: () => [...tasks.values()].map(task => ({ ...task, writePaths: [...task.writePaths], dependsOn: [...task.dependsOn] })),
    checkpoint: () => exclusive(async () => {
      const dirty = await git(repository, hooks, ['status', '--porcelain']);
      const revision = dirty ? (await git(repository, hooks, ['stash', 'create'])).toLowerCase() : knownGood;
      if (!sha.test(revision)) throw new Error('Checkpoint did not resolve a revision');
      const id = `cp-${checkpoints.size + 1}`;
      checkpoints.set(id, revision);
      history.push({ checkpointId: id, role: 'session', taskId: 'session', summary: 'checkpoint', changedFiles: [], verification: 'pending', revision });
      return { id, revision };
    }),
    startTask: (input: { taskId: string; role: string; writePaths: string[]; dependsOn?: string[]; coordinateShared?: boolean }) => exclusive(async () => {
      assertIdentifier(input.taskId);
      if (!input.role || input.role.length > 80 || tasks.has(input.taskId)) throw new Error('Invalid task');
      const writePaths = input.writePaths.map(relativePath);
      const dependsOn = input.dependsOn ?? [];
      for (const dependency of dependsOn) {
        const previous = tasks.get(dependency);
        if (!previous || previous.verification !== 'passed') throw new RevisionError('DEPENDENCY_UNMET', `Task ${input.taskId} is waiting for ${dependency}`);
      }
      const active = [...tasks.values()].filter(task => task.verification === 'pending');
      if (!input.coordinateShared && active.some(task => overlaps(task.writePaths, writePaths))) throw new RevisionError('WRITE_OWNERSHIP_CONFLICT', 'Parallel tasks have overlapping write paths');
      const worktreePath = path.join(worktrees, input.taskId);
      const branch = `deplai/${input.taskId}`;
      await git(repository, hooks, ['worktree', 'add', '-b', branch, worktreePath, knownGood]);
      const task: RevisionTask = { taskId: input.taskId, role: input.role, baseRevision: knownGood, branch, worktreeId: input.taskId, worktreePath, writePaths, dependsOn, coordinateShared: input.coordinateShared === true, verification: 'pending', revision: null };
      tasks.set(input.taskId, task);
      return { ...task };
    }),
    diff: (taskId: string) => exclusive(async () => {
      const task = taskOf(taskId);
      const files = await changedFiles(task);
      const patch = await git(task.worktreePath, hooks, ['diff', task.baseRevision]);
      return { files, patch };
    }),
    commitVerified: (taskId: string, summary: string) => exclusive(async () => {
      const task = taskOf(taskId);
      if (task.verification === 'failed') throw new Error('Rejected task cannot be committed');
      if (typeof summary !== 'string' || !summary.trim() || summary.length > 200 || /[\r\n]/.test(summary) || summary.startsWith('-')) throw new Error('Invalid task summary');
      const files = await changedFiles(task);
      assertOwned(task, files);
      if (files.length) {
        await git(task.worktreePath, hooks, ['add', '--', ...files]);
        await git(task.worktreePath, hooks, ['commit', '-m', summary]);
      }
      task.revision = await headOf(task.worktreePath);
      history.push({ checkpointId: task.baseRevision.slice(0, 12), role: task.role, taskId, summary, changedFiles: files, verification: 'pending', revision: task.revision });
      return task.revision;
    }),
    previewTask: (taskId: string) => exclusive(async () => {
      const task = taskOf(taskId);
      if (!task.revision) throw new Error('Task has no revision to preview');
      await git(previewPath, hooks, ['checkout', '--detach', task.revision]);
      session = bindSessionPreview(session, task.worktreeId, task.revision);
      await revalidate(task.revision);
      return session.active_preview_revision;
    }),
    markVerified: (taskId: string) => exclusive(async () => { taskOf(taskId).verification = 'passed'; }),
    mergeVerified: (taskId: string) => exclusive(async () => {
      const task = taskOf(taskId);
      if (task.verification !== 'passed' || !task.revision) throw new RevisionError('VERIFICATION_REQUIRED', 'Only a verified task revision can move the preview');
      try {
        await git(repository, hooks, ['merge', '--no-ff', '--no-edit', task.branch]);
      } catch (error) {
        await git(repository, hooks, ['merge', '--abort']).catch(() => undefined);
        throw new RevisionError('MERGE_CONFLICT', error instanceof Error ? error.message : 'Merge conflict');
      }
      knownGood = await headOf(repository);
      await git(previewPath, hooks, ['checkout', '--detach', knownGood]);
      session = bindSessionPreview(session, 'preview', knownGood);
      await revalidate(knownGood);
      task.verification = 'passed';
      history.push({ checkpointId: task.baseRevision.slice(0, 12), role: task.role, taskId, summary: 'merged verified task', changedFiles: await changedFiles(task).catch(() => []), verification: 'passed', revision: knownGood });
      await git(repository, hooks, ['worktree', 'remove', '--force', task.worktreePath]);
      await git(repository, hooks, ['branch', '-D', task.branch]);
      return knownGood;
    }),
    failTask: (taskId: string) => exclusive(async () => {
      const task = taskOf(taskId);
      task.verification = 'failed';
      await git(previewPath, hooks, ['checkout', '--detach', knownGood]);
      session = bindSessionPreview(session, 'preview', knownGood);
      await revalidate(knownGood);
      history.push({ checkpointId: task.baseRevision.slice(0, 12), role: task.role, taskId, summary: 'discarded rejected task', changedFiles: [], verification: 'failed', revision: knownGood });
      await git(repository, hooks, ['worktree', 'remove', '--force', task.worktreePath]).catch(() => undefined);
      await git(repository, hooks, ['branch', '-D', task.branch]).catch(() => undefined);
      return knownGood;
    }),
    restore: (checkpointId: string) => exclusive(async () => {
      const revision = checkpoints.get(checkpointId);
      if (!revision) throw new RevisionError('CHECKPOINT_NOT_FOUND', 'Checkpoint was not recorded');
      await git(previewPath, hooks, ['checkout', '--detach', revision]);
      session = bindSessionPreview(session, 'preview', revision);
      await revalidate(revision);
      return revision;
    }),
  };
}
