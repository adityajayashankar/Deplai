import { loadEnvConfig } from '@next/env';
import { closeDatabase } from './lib/stored-candidate';

loadEnvConfig(process.cwd(), true);

async function main() {
  const id = process.argv[2];
  const { query } = await import('../src/lib/db');
  const { parseGateEvidence, RUNTIME_GATE_ARTIFACT } = await import('../src/lib/deplai-build/runtime-gate-evidence');
  const { productionRevisionStore } = await import('../src/lib/deplai-build/revision-store');
  const { resolveRepairSkills } = await import('../src/lib/deplai-build/skill-resolution');
  const { skillPromptReport } = await import('../src/lib/deplai-build/skill-loader');
  const rows = await query<Array<Record<string, unknown>>>('SELECT user_id FROM agent_executions WHERE id = ?', [id]);
  const userId = String(rows[0]?.user_id ?? '');
  const gate = parseGateEvidence(await productionRevisionStore().readArtifact(userId, id, RUNTIME_GATE_ARTIFACT));
  console.log('gate', gate?.status, gate?.failure?.code, gate?.failure?.message?.slice(0, 300));
  for (const trigger of gate?.repairTriggers ?? []) {
    console.log('trigger', trigger.taskId, trigger.source, trigger.findings.length);
    console.log(trigger.findings.slice(0, 2500));
    const architecture = { components: { frontend: { selected: true, technology: 'Next.js' }, backend: { selected: true, technology: 'FastAPI' }, database: { selected: true, technology: 'PostgreSQL' } } };
    const skills = resolveRepairSkills(architecture as never, trigger.findings);
    console.log('skills', skills);
    try { const r = await skillPromptReport(skills, 20_000, { objective: trigger.findings }); console.log('rendered', r.text.length); } catch (e) { console.log('skill error', (e as Error).message); }
  }
  await closeDatabase();
}
void main();
