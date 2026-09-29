import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { repairChecksPass } from './application-preview-gate';
import { emptyGateEvidence, parseGateEvidence } from './runtime-gate-evidence';

test('an out-of-iterations repair that leaves a syntax error is not kept', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'deplai-partial-repair-'));
  try {
    await mkdir(path.join(root, 'apps', 'api'), { recursive: true });
    await writeFile(path.join(root, 'apps', 'api', 'main.py'), 'def list_tasks(\n    status: str = None,\n', 'utf8');
    const commands = [['python', '-m', 'py_compile', 'apps/api/main.py']];
    assert.equal(await repairChecksPass(root, commands), false);
    await writeFile(path.join(root, 'apps', 'api', 'main.py'), 'def list_tasks(status: str = None):\n    return []\n', 'utf8');
    assert.equal(await repairChecksPass(root, commands), true);
    assert.equal(await repairChecksPass(root, []), true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('repair triggers survive the stored gate evidence parser', () => {
  const evidence = emptyGateEvidence('exec-1', 'a'.repeat(64));
  evidence.repairTriggers.push({ attempt: 2, taskId: 'task-repair-2', source: 'runtime', revisionId: 'b'.repeat(64), findings: 'OpenAPI contract divergence: GET /projects' });
  evidence.repairTriggers.push({ attempt: 3, taskId: 'task-repair-3', source: 'review', revisionId: 'c'.repeat(64), findings: 'x'.repeat(9_000) });
  const parsed = parseGateEvidence(JSON.stringify(evidence));
  assert.equal(parsed?.repairTriggers.length, 2);
  assert.deepEqual(parsed?.repairTriggers[0], evidence.repairTriggers[0]);
  assert.equal(parsed?.repairTriggers[1].source, 'review');
  assert.equal(parsed?.repairTriggers[1].findings.length, 4_000);
  const legacy = { ...evidence } as Record<string, unknown>;
  delete legacy.repairTriggers;
  assert.deepEqual(parseGateEvidence(JSON.stringify(legacy))?.repairTriggers, []);
});
