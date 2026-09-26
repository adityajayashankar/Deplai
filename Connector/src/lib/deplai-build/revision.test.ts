import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { BuildSession } from './contracts';
import { createRevisionController, RevisionError } from './revision';

const session = (): BuildSession => ({
  owner_user_id: 'user1', organization_id: 'org1', project_id: 'proj1', session_id: 'sess1',
  source_type: 'NEW_PROJECT', source_revision: null, state: 'BUILDING', active_worktree_id: null, active_preview_revision: null,
  preview_id: null, secret_scope_id: 'secrets1', quota_profile_id: 'quota1', created_at: '2026-09-25T00:00:00.000Z', updated_at: '2026-09-25T00:00:00.000Z', last_activity_at: '2026-09-25T00:00:00.000Z', failure_reason: null, version: 1,
});

function git(cwd: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', args, { cwd, shell: false, windowsHide: true, env: { ...process.env, GIT_AUTHOR_NAME: 'Deplai Build', GIT_AUTHOR_EMAIL: 'build@deplai.local', GIT_COMMITTER_NAME: 'Deplai Build', GIT_COMMITTER_EMAIL: 'build@deplai.local' } });
    child.on('error', reject);
    child.on('close', code => code === 0 ? resolve() : reject(new Error(`git ${args.join(' ')} failed`)));
  });
}

async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'deplai-rev-'));
  const repository = path.join(root, 'repo');
  const worktrees = path.join(root, 'worktrees');
  await mkdir(repository, { recursive: true });
  await mkdir(worktrees, { recursive: true });
  await git(repository, ['init', '-b', 'verified']);
  await writeFile(path.join(repository, 'src-a.txt'), 'alpha\n');
  await writeFile(path.join(repository, 'src-b.txt'), 'beta\n');
  await writeFile(path.join(repository, 'shared.txt'), 'line\n');
  await git(repository, ['add', '.']);
  await git(repository, ['commit', '-m', 'base']);
  const controller = await createRevisionController({ repository, worktrees, session: session() });
  return { root, repository, controller };
}

test('parallel non-overlapping tasks both merge and the preview tracks the merge', async () => {
  const { root, repository, controller } = await fixture();
  try {
    const [first, second] = await Promise.all([
      controller.startTask({ taskId: 'task-a', role: 'frontend', writePaths: ['src-a.txt'] }),
      controller.startTask({ taskId: 'task-b', role: 'backend', writePaths: ['src-b.txt'] }),
    ]);
    await writeFile(path.join(first.worktreePath, 'src-a.txt'), 'alpha changed\n');
    await writeFile(path.join(second.worktreePath, 'src-b.txt'), 'beta changed\n');
    await controller.commitVerified('task-a', 'Update alpha');
    await controller.commitVerified('task-b', 'Update beta');
    await controller.previewTask('task-a');
    assert.equal(controller.session().active_worktree_id, 'task-a');
    assert.equal(controller.session().active_preview_revision, controller.tasks().find(task => task.taskId === 'task-a')?.revision);
    await controller.markVerified('task-a');
    await controller.markVerified('task-b');
    await controller.mergeVerified('task-a');
    await controller.mergeVerified('task-b');
    assert.equal(await readFile(path.join(repository, 'src-a.txt'), 'utf8'), 'alpha changed\n');
    assert.equal(await readFile(path.join(repository, 'src-b.txt'), 'utf8'), 'beta changed\n');
    assert.equal(controller.session().active_preview_revision, controller.knownGood());
    assert.equal(controller.history().filter(entry => entry.verification === 'passed').length, 2);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('overlapping writes are refused and a coordinated line conflict leaves the verified revision', async () => {
  const { root, controller } = await fixture();
  try {
    await controller.startTask({ taskId: 'task-a', role: 'frontend', writePaths: ['shared.txt'] });
    await assert.rejects(() => controller.startTask({ taskId: 'task-b', role: 'backend', writePaths: ['shared.txt'] }), (error: RevisionError) => error.code === 'WRITE_OWNERSHIP_CONFLICT');
    await controller.failTask('task-a');
    const good = controller.knownGood();
    const left = await controller.startTask({ taskId: 'task-c', role: 'frontend', writePaths: ['shared.txt'], coordinateShared: true });
    const right = await controller.startTask({ taskId: 'task-d', role: 'backend', writePaths: ['shared.txt'], coordinateShared: true });
    await writeFile(path.join(left.worktreePath, 'shared.txt'), 'left\n');
    await writeFile(path.join(right.worktreePath, 'shared.txt'), 'right\n');
    await controller.commitVerified('task-c', 'Left edit');
    await controller.commitVerified('task-d', 'Right edit');
    await controller.markVerified('task-c');
    await controller.markVerified('task-d');
    await controller.mergeVerified('task-c');
    await assert.rejects(() => controller.mergeVerified('task-d'), (error: RevisionError) => error.code === 'MERGE_CONFLICT');
    assert.equal(controller.knownGood(), controller.session().active_preview_revision);
    assert.notEqual(controller.knownGood(), good);
    assert.equal(await readFile(path.join(left.worktreePath, '..', '..', 'repo', 'shared.txt'), 'utf8'), 'left\n');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a failed task restores the previous preview revision', async () => {
  const { root, repository, controller } = await fixture();
  try {
    const checkpoint = await controller.checkpoint();
    const good = controller.knownGood();
    const task = await controller.startTask({ taskId: 'task-bad', role: 'repair', writePaths: ['src-a.txt'] });
    await writeFile(path.join(task.worktreePath, 'src-a.txt'), 'broken\n');
    await controller.commitVerified('task-bad', 'Broken attempt');
    await controller.previewTask('task-bad');
    assert.notEqual(controller.session().active_preview_revision, good);
    const restored = await controller.failTask('task-bad');
    assert.equal(restored, good);
    assert.equal(controller.session().active_preview_revision, good);
    assert.equal(controller.session().active_worktree_id, 'preview');
    assert.equal(await readFile(path.join(repository, 'src-a.txt'), 'utf8'), 'alpha\n');
    assert.equal(await controller.restore(checkpoint.id), checkpoint.revision);
    assert.equal(controller.history().some(entry => entry.taskId === 'task-bad' && entry.verification === 'failed'), true);
    await assert.rejects(() => controller.mergeVerified('task-bad'), (error: RevisionError) => error.code === 'VERIFICATION_REQUIRED');
  } finally { await rm(root, { recursive: true, force: true }); }
});
