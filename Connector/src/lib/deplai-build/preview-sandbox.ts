import type { ArchitectureSpec } from './architecture-spec';

export const CONTROL_PLANE_SECRET_KEYS = [
  'DB_PASSWORD',
  'MYSQL_PASSWORD',
  'MYSQL_ROOT_PASSWORD',
  'OPENROUTER_API_KEY',
  'AI_CREDENTIAL_ENCRYPTION_KEY',
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'GITHUB_TOKEN',
  'GH_TOKEN',
  'SESSION_SECRET',
  'NEXTAUTH_SECRET',
  'DATABASE_URL',
] as const;

const DENIED: readonly string[] = CONTROL_PLANE_SECRET_KEYS;

export type PreviewService = {
  id: string;
  image: string;
  port: number | null;
  memoryMb: number;
  cpus: number;
  pids: number;
  network: string;
  mountsDockerSocket: false;
  readsHostHome: false;
};

export type PreviewTopology = {
  network: string;
  services: PreviewService[];
  router: string;
  identity: PreviewIdentity;
};

export type PreviewIdentity = {
  projectId: string;
  conversationId: string;
  executionId: string;
  specVersion: number;
  revisionId: string;
};

export function planPreviewTopology(architecture: ArchitectureSpec, identity: PreviewIdentity): PreviewTopology {
  const network = `deplai-preview-${identity.executionId.slice(0, 12)}`;
  const services: PreviewService[] = [];
  if (architecture.database.value === 'postgres') {
    services.push(service('postgres', 'postgres:16-alpine', null, network));
  }
  if (architecture.backend.value === 'fastapi') {
    services.push({ ...service('api', 'python:3.12-slim', 8000, network) });
  }
  if (architecture.frontend.value === 'nextjs') {
    services.push(service('web', 'node:22-alpine', 3000, network));
  }
  return { network, services, router: 'deplai-preview-router', identity };
}

export function previewEnvironment(control: NodeJS.ProcessEnv, generated: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(generated)) {
    if (DENIED.includes(key) && key !== 'DATABASE_URL') continue;
    if (DENIED.includes(key) && key === 'DATABASE_URL' && control[key] && value === control[key]) continue;
    env[key] = value;
  }
  for (const key of DENIED) {
    if (key === 'DATABASE_URL' && env.DATABASE_URL && env.DATABASE_URL !== control.DATABASE_URL) continue;
    delete env[key];
  }
  return env;
}

export function generatedDatabaseUrl(password: string, host = 'postgres'): string {
  return `postgresql://preview:${encodeURIComponent(password)}@${host}:5432/preview`;
}

export function samePreviewIdentity(left: PreviewIdentity, right: PreviewIdentity): boolean {
  return left.projectId === right.projectId
    && left.conversationId === right.conversationId
    && left.executionId === right.executionId
    && left.specVersion === right.specVersion
    && left.revisionId === right.revisionId;
}

function service(id: string, image: string, port: number | null, network: string): PreviewService {
  const memoryMb = id === 'web' ? 768 : 512;
  const pids = id === 'postgres' ? 128 : 256;
  return { id, image, port, memoryMb, cpus: 1, pids, network, mountsDockerSocket: false, readsHostHome: false };
}
