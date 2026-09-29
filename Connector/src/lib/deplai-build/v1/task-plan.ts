import type { StackManifest } from '../stack/manifest';
import type { ProductSpec } from './product-spec';

/**
 * Generation DAG for the fixed Next.js stack. One coherent application: no separate
 * frontend and backend projects. Tasks own product concerns, not services.
 */

export type V1TaskKind = 'data-model' | 'application' | 'auth' | 'integration' | 'repair' | 'modify';
export type V1CheckId = keyof Pick<StackManifest['commands'], 'prismaValidate' | 'prismaGenerate' | 'typecheck' | 'build'>;

export type V1Task = {
  id: string;
  kind: V1TaskKind;
  title: string;
  objective: string;
  dependsOn: string[];
  skills: string[];
  /** Write boundary. Paths are relative prefixes; `package.json`/`package-lock.json` are never writable. */
  writePaths: string[];
  checks: V1CheckId[];
  expectedArtifacts: string[];
  limits: { maxTurns: number; toolBudget: number; timeoutMs: number };
};

export const PROTECTED_PATHS = ['package.json', 'package-lock.json', 'next.config.ts', 'tsconfig.json', 'postcss.config.mjs', 'Dockerfile', '.deplai/'];

const DOMAIN_SKILLS: Record<string, string> = {
  ecommerce: 'ecommerce',
  crm: 'crm',
  booking: 'booking',
  'project-management': 'project-management',
  inventory: 'inventory',
};

export function domainSkill(spec: Pick<ProductSpec, 'category'>): string[] {
  const skill = DOMAIN_SKILLS[spec.category];
  return skill ? [skill] : [];
}

const APP_PATHS = ['app/', 'components/', 'lib/', 'public/', 'types/', 'hooks/'];

export function compileFixedStackPlan(spec: ProductSpec): V1Task[] {
  const domain = domainSkill(spec);
  const tasks: V1Task[] = [
    {
      id: 'task-data-model',
      kind: 'data-model',
      title: 'Updating data model',
      objective: `Implement the Prisma data model and bounded preview seed data for ${spec.identity.name}.`,
      dependsOn: [],
      skills: ['prisma-postgres', ...domain],
      writePaths: ['prisma/', 'lib/'],
      checks: ['prismaValidate', 'prismaGenerate', 'typecheck'],
      expectedArtifacts: ['prisma/schema.prisma', 'prisma/seed.ts'],
      limits: { maxTurns: 24, toolBudget: 60, timeoutMs: 15 * 60_000 },
    },
    {
      id: 'task-application',
      kind: 'application',
      title: 'Creating pages',
      objective: `Build the complete ${spec.identity.name} product: every page, workflow, filter, search and admin behaviour in the product spec.`,
      dependsOn: ['task-data-model'],
      skills: ['nextjs-fullstack', 'tailwind-responsive-ui', ...domain],
      writePaths: APP_PATHS,
      checks: ['prismaGenerate', 'typecheck'],
      expectedArtifacts: ['app/page.tsx', 'app/layout.tsx'],
      limits: { maxTurns: 48, toolBudget: 140, timeoutMs: 30 * 60_000 },
    },
  ];
  if (spec.auth.required) {
    tasks.push({
      id: 'task-auth',
      kind: 'auth',
      title: 'Integrating sign-in',
      objective: 'Integrate the starter Auth.js setup with the product: sign-in page, protected areas and role-aware behaviour.',
      dependsOn: ['task-application'],
      skills: ['authjs', 'nextjs-fullstack'],
      writePaths: ['auth.ts', 'proxy.ts', ...APP_PATHS],
      checks: ['typecheck'],
      expectedArtifacts: ['auth.ts'],
      limits: { maxTurns: 24, toolBudget: 60, timeoutMs: 15 * 60_000 },
    });
  }
  tasks.push({
    id: 'task-integration',
    kind: 'integration',
    title: 'Building application',
    objective: 'Make the whole application coherent: navigation reaches every page, no dead controls, and the production build succeeds.',
    dependsOn: [tasks.at(-1)!.id],
    skills: ['nextjs-fullstack', 'tailwind-responsive-ui'],
    writePaths: ['prisma/', 'auth.ts', 'proxy.ts', ...APP_PATHS],
    checks: ['prismaGenerate', 'typecheck', 'build'],
    expectedArtifacts: [],
    limits: { maxTurns: 24, toolBudget: 70, timeoutMs: 20 * 60_000 },
  });
  return tasks;
}

export function modifyTasks(spec: ProductSpec, request: string): V1Task[] {
  return [
    {
      id: 'task-modify',
      kind: 'modify',
      title: 'Modifying application',
      objective: `Modify the existing ${spec.identity.name} application: ${request.slice(0, 600)}`,
      dependsOn: [],
      skills: ['nextjs-fullstack', 'tailwind-responsive-ui', 'prisma-postgres', ...domainSkill(spec)],
      writePaths: ['prisma/', 'auth.ts', 'proxy.ts', ...APP_PATHS],
      checks: ['prismaValidate', 'prismaGenerate', 'typecheck', 'build'],
      expectedArtifacts: [],
      limits: { maxTurns: 40, toolBudget: 120, timeoutMs: 25 * 60_000 },
    },
  ];
}

export function repairTask(epoch: number, spec: ProductSpec, touchesData: boolean): V1Task {
  return {
    id: `task-repair-${epoch}`,
    kind: 'repair',
    title: 'Repairing application',
    objective: 'Resolve the material issues observed in the running preview without rewriting the application.',
    dependsOn: [],
    skills: ['nextjs-fullstack', 'tailwind-responsive-ui', ...(touchesData ? ['prisma-postgres'] : []), ...domainSkill(spec)],
    writePaths: ['prisma/', 'auth.ts', 'proxy.ts', ...APP_PATHS],
    checks: ['prismaGenerate', 'typecheck', 'build'],
    expectedArtifacts: [],
    limits: { maxTurns: 30, toolBudget: 90, timeoutMs: 20 * 60_000 },
  };
}

export function isWritable(task: Pick<V1Task, 'writePaths'>, relative: string): boolean {
  if (PROTECTED_PATHS.some(item => item.endsWith('/') ? relative.startsWith(item) : relative === item)) return false;
  return task.writePaths.some(prefix => prefix.endsWith('/') ? relative.startsWith(prefix) : relative === prefix);
}
