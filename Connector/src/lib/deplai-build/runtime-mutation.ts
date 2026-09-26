import { validateArtifact } from './artifacts';
import type { RuntimeArtifact } from './architect';

export type RuntimeDiffItem =
  | { kind: 'service_added'; id: string }
  | { kind: 'service_removed'; id: string }
  | { kind: 'service_command_changed'; id: string }
  | { kind: 'route_changed'; path: string }
  | { kind: 'resource_added'; id: string }
  | { kind: 'resource_removed'; id: string }
  | { kind: 'environment_changed'; id: string }
  | { kind: 'secret_dependency_changed'; id: string }
  | { kind: 'healthcheck_changed'; id: string };

export type MutationPlan = { provision: string[]; restart: string[]; preserve: string[]; recreateWorkspace: boolean };
export type PreviewMutationState = { sessionId: string; revision: string; checkpointId: string; worktreeId: string; healthy: boolean; manifest: RuntimeArtifact; resourceData: Record<string, string> };

export function diffRuntime(previous: RuntimeArtifact, next: RuntimeArtifact): RuntimeDiffItem[] {
  const before = validateArtifact('runtime.yaml', previous);
  const after = validateArtifact('runtime.yaml', next);
  const changes: RuntimeDiffItem[] = [];
  const previousServices = new Map(before.services.map(service => [service.id, service]));
  const nextServices = new Map(after.services.map(service => [service.id, service]));
  for (const [id, service] of nextServices) {
    const current = previousServices.get(id);
    if (!current) { changes.push({ kind: 'service_added', id }); continue; }
    if (JSON.stringify([current.install, current.dev, current.build, current.production]) !== JSON.stringify([service.install, service.dev, service.build, service.production])) changes.push({ kind: 'service_command_changed', id });
    if (JSON.stringify(current.required_environment_keys) !== JSON.stringify(service.required_environment_keys)) changes.push({ kind: 'environment_changed', id });
    if (JSON.stringify(current.secret_references) !== JSON.stringify(service.secret_references)) changes.push({ kind: 'secret_dependency_changed', id });
    if (JSON.stringify(current.health_check) !== JSON.stringify(service.health_check)) changes.push({ kind: 'healthcheck_changed', id });
  }
  for (const id of previousServices.keys()) if (!nextServices.has(id)) changes.push({ kind: 'service_removed', id });
  const previousResources = new Map(before.resources.map(resource => [resource.id, resource]));
  const nextResources = new Map(after.resources.map(resource => [resource.id, resource]));
  for (const [id, resource] of nextResources) {
    const current = previousResources.get(id);
    if (!current) { changes.push({ kind: 'resource_added', id }); continue; }
    if (current.technology !== resource.technology || current.type !== resource.type) throw new Error('Refusing to change an existing resource technology during preview mutation');
    if (JSON.stringify(current.secret_references) !== JSON.stringify(resource.secret_references)) changes.push({ kind: 'secret_dependency_changed', id });
  }
  for (const id of previousResources.keys()) if (!nextResources.has(id)) changes.push({ kind: 'resource_removed', id });
  const previousRoutes = new Map(before.routes.map(route => [route.path, route.target]));
  const nextRoutes = new Map(after.routes.map(route => [route.path, route.target]));
  for (const [path, target] of nextRoutes) if (previousRoutes.get(path) !== target) changes.push({ kind: 'route_changed', path });
  for (const path of previousRoutes.keys()) if (!nextRoutes.has(path)) changes.push({ kind: 'route_changed', path });
  return changes;
}

export function planRuntimeMutation(previous: RuntimeArtifact, next: RuntimeArtifact): MutationPlan {
  const diff = diffRuntime(previous, next);
  const added = new Set(diff.filter(change => change.kind === 'resource_added').map(change => change.id));
  const removed = new Set(diff.filter(change => change.kind === 'resource_removed').map(change => change.id));
  const touched = new Set(diff.filter(change => change.kind !== 'resource_added' && change.kind !== 'resource_removed' && change.kind !== 'route_changed').map(change => change.id));
  const restart = next.services.filter(service => touched.has(service.id) || service.dependencies.some(dependency => added.has(dependency))).map(service => service.id);
  const databaseRemoved = previous.resources.some(resource => (resource.type === 'postgres' || resource.type === 'mongodb') && removed.has(resource.id));
  const allServicesRemoved = previous.services.length > 0 && previous.services.every(service => diff.some(change => change.kind === 'service_removed' && change.id === service.id));
  return { provision: [...added], restart, preserve: previous.resources.map(resource => resource.id).filter(id => !removed.has(id)), recreateWorkspace: databaseRemoved || allServicesRemoved };
}

export function applyRuntimeMutation(state: PreviewMutationState, next: RuntimeArtifact, input: { revision: string; checkpointId: string; worktreeId: string; failure?: string }) {
  if (!/^[a-f0-9]{40}$/.test(input.revision) || !/^cp-[a-zA-Z0-9_-]+$/.test(input.checkpointId) || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(input.worktreeId)) throw new Error('Runtime mutation requires a checkpoint, worktree, and revision');
  if (input.revision === state.revision) throw new Error('Runtime mutation requires the new preview revision');
  const manifest = validateArtifact('runtime.yaml', next);
  const plan = planRuntimeMutation(state.manifest, manifest);
  const previous = structuredClone(state);
  if (input.failure) return { ok: false as const, failure: input.failure, plan, state: previous };
  const resourceData = { ...state.resourceData };
  for (const id of Object.keys(resourceData)) if (!plan.preserve.includes(id) && !plan.provision.includes(id)) delete resourceData[id];
  for (const id of plan.provision) resourceData[id] = 'empty';
  return { ok: true as const, failure: null, plan, state: { ...state, revision: input.revision, checkpointId: input.checkpointId, worktreeId: input.worktreeId, healthy: true, manifest, resourceData } };
}
