import { spawn } from 'node:child_process';
import { cp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

export type ProjectRecord = {
  id: string;
  ownerId: string;
  name: string;
  canonicalRevisionId: string | null;
  conversationIds: string[];
  executionIds: string[];
};

export type RevisionRecord = {
  revisionId: string;
  parentRevisionId: string | null;
  projectId: string;
  executionId: string;
  createdAt: string;
  verification: 'pending' | 'verified' | 'failed';
  kind: 'git' | 'content-digest';
};

export function createProject(input: { id: string; ownerId: string; name: string }): ProjectRecord {
  return { id: input.id, ownerId: input.ownerId, name: input.name, canonicalRevisionId: null, conversationIds: [], executionIds: [] };
}

export function attachConversation(project: ProjectRecord, conversationId: string): ProjectRecord {
  if (project.conversationIds.includes(conversationId)) return project;
  return { ...project, conversationIds: [...project.conversationIds, conversationId] };
}

export function recordRevision(project: ProjectRecord, revision: RevisionRecord): ProjectRecord {
  const next = { ...project, executionIds: project.executionIds.includes(revision.executionId) ? project.executionIds : [...project.executionIds, revision.executionId] };
  if (revision.verification === 'verified') next.canonicalRevisionId = revision.revisionId;
  return next;
}

export async function commitWorktree(root: string, message: string): Promise<RevisionRecord & { sha: string }> {
  const env = gitEnv();
  await runGit(root, ['init'], env);
  await runGit(root, ['add', '-A'], env);
  await runGit(root, ['commit', '-m', message, '--allow-empty'], env);
  const sha = (await runGit(root, ['rev-parse', 'HEAD'], env)).trim();
  return {
    sha,
    revisionId: sha,
    parentRevisionId: null,
    projectId: '',
    executionId: '',
    createdAt: new Date().toISOString(),
    verification: 'pending',
    kind: 'git',
  };
}

export async function snapshotFailedWorktree(root: string, destinationRoot: string, userId: string, executionId: string): Promise<string> {
  const target = path.join(destinationRoot, safeSegment(userId), safeSegment(executionId));
  await mkdir(target, { recursive: true });
  const entries = await readdir(root, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    await cp(path.join(root, entry.name), path.join(target, entry.name), { recursive: true, force: true });
  }
  await writeFile(path.join(target, 'NOT_READY.txt'), 'This failed execution snapshot is not a canonical project revision and is not Ready.\n', 'utf8');
  return target;
}

export async function readSnapshotMarker(dir: string): Promise<string> {
  return readFile(path.join(dir, 'NOT_READY.txt'), 'utf8');
}

function safeSegment(value: string): string {
  const clean = value.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 80);
  if (!clean) throw new Error('Snapshot identity is empty');
  return clean;
}

function gitEnv(): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? '',
    Path: process.env.Path ?? process.env.PATH ?? '',
    SYSTEMROOT: process.env.SYSTEMROOT ?? '',
    SystemRoot: process.env.SystemRoot ?? process.env.SYSTEMROOT ?? '',
    PATHEXT: process.env.PATHEXT ?? '',
    COMSPEC: process.env.COMSPEC ?? '',
    GIT_AUTHOR_NAME: 'Deplai Agent',
    GIT_AUTHOR_EMAIL: 'agent@deplai.local',
    GIT_COMMITTER_NAME: 'Deplai Agent',
    GIT_COMMITTER_EMAIL: 'agent@deplai.local',
  };
}

function runGit(cwd: string, args: string[], env: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', args, { cwd, env, shell: false, windowsHide: true });
    let out = '';
    let err = '';
    child.stdout.on('data', chunk => { out += String(chunk); });
    child.stderr.on('data', chunk => { err += String(chunk); });
    child.on('error', reject);
    child.on('close', code => {
      if (code !== 0) reject(new Error(err || out || `git ${args[0]} failed`));
      else resolve(out);
    });
  });
}

export async function removeSnapshot(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true });
}
