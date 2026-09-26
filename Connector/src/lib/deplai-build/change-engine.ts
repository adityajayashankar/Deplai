import type { ArtifactBundle } from './artifact-schemas';

export type ImpactConcern = 'frontend' | 'api' | 'backend' | 'database' | 'auth' | 'integrations' | 'workers' | 'runtime' | 'tests' | 'design';
export type ArchitectureChangeRequired = { code: 'ARCHITECTURE_CHANGE_REQUIRED'; evidence: string; options: string[] };
type RepositoryArtifact = ArtifactBundle['repository.yaml'];

export function planRepositoryChange(input: { repository: RepositoryArtifact; request: string; checkpointId?: string; worktreeId?: string }) {
  if (input.repository.policy !== 'PRESERVE_EXISTING') throw new Error('Imported changes require PRESERVE_EXISTING');
  const request = input.request.toLowerCase();
  const current = JSON.stringify(input.repository).toLowerCase();
  const framework = /vue/.test(current) ? 'Vue' : /next/.test(current) ? 'Next.js' : 'the imported framework';
  const conflict = /next\.js|react|rewrite the frontend/.test(request) && framework === 'Vue';
  const change: ArchitectureChangeRequired | null = conflict ? { code: 'ARCHITECTURE_CHANGE_REQUIRED', evidence: `${framework} is the imported frontend.`, options: [`Keep ${framework}`, 'Approve an explicit frontend migration'] } : null;
  const affected = new Set<ImpactConcern>();
  if (!conflict && /page|screen|button|layout/.test(request)) affected.add('frontend');
  if (/api|endpoint/.test(request) || /organization|role|invite|rbac/.test(request)) affected.add('api').add('backend').add('auth').add('database').add('tests');
  if (/queue|worker|job/.test(request)) affected.add('workers').add('runtime');
  if (/integration|stripe|oauth/.test(request)) affected.add('integrations');
  if (/visual|design system|redesign/.test(request)) affected.add('design');
  const concerns = [...affected];
  const ready = Boolean(input.checkpointId && input.worktreeId) && !change;
  return {
    concerns,
    preserved: ['framework', 'directories', 'business logic outside the impact', 'packages', 'migration history', 'design system', 'service topology'],
    avoided: ['unrelated dependency upgrades', 'global refactors', 'framework migrations', 'replacing working integrations', 'rewriting unrelated modules'],
    change,
    checkpointId: input.checkpointId ?? null,
    worktreeId: input.worktreeId ?? null,
    files: ready ? concerns.filter(concern => concern !== 'tests').map(concern => `apps/${concern}`) : [],
    dependenciesAdded: [] as string[],
    dependenciesRemoved: [] as string[],
    migrations: ready && concerns.includes('database') ? ['incremental'] : [],
    runtimeChanges: concerns.includes('runtime') ? ['runtime.yaml'] : [],
    tests: concerns.includes('tests') ? ['new feature', 'existing suite'] : ['existing suite'],
  };
}
