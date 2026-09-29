import type { ArchitectureArtifact } from './architect';
import { SKILL_IDS, type SkillId } from './agent-context';

/**
 * Trusted skill assignment. Skills follow the selected architecture and the
 * task. They do not choose a framework, database, or queue.
 *
 * Reachability:
 * reachable: nextjs, react, postgres, docker, playwright, accessibility, api-design, auth-rbac, bullmq
 * conditionally reachable: fastapi, mongodb, redis, celery, kafka
 */
export const SKILL_REACHABILITY: Record<SkillId, 'reachable' | 'conditionally-reachable'> = {
  nextjs: 'reachable',
  react: 'reachable',
  fastapi: 'conditionally-reachable',
  postgres: 'reachable',
  mongodb: 'conditionally-reachable',
  redis: 'conditionally-reachable',
  bullmq: 'reachable',
  celery: 'conditionally-reachable',
  kafka: 'conditionally-reachable',
  docker: 'reachable',
  playwright: 'reachable',
  accessibility: 'reachable',
  'api-design': 'reachable',
  'auth-rbac': 'reachable',
};

const COMPONENT_KEYS = ['frontend', 'backend', 'database', 'cache', 'queue', 'workers', 'storage'] as const;

export function technologySkill(technology: string | null | undefined): SkillId | null {
  const value = (technology ?? '').toLowerCase();
  if (!value) return null;
  if (/fastapi/.test(value)) return 'fastapi';
  if (/next/.test(value)) return 'nextjs';
  if (/react/.test(value)) return 'react';
  if (/postgres/.test(value)) return 'postgres';
  if (/mongo/.test(value)) return 'mongodb';
  if (/bullmq/.test(value)) return 'bullmq';
  if (/kafka/.test(value)) return 'kafka';
  if (/celery/.test(value)) return 'celery';
  if (/redis/.test(value)) return 'redis';
  if (/docker/.test(value)) return 'docker';
  return null;
}

function selectedTechnology(architecture: ArchitectureArtifact, key: typeof COMPONENT_KEYS[number] | 'auth_rbac'): string | null {
  const decision = architecture.components[key];
  return decision?.selected ? decision.technology : null;
}

function addSkill(skills: SkillId[], skill: SkillId | null) {
  if (skill && !skills.includes(skill)) skills.push(skill);
}

function frontendSkills(architecture: ArchitectureArtifact, skills: SkillId[]) {
  const frontend = technologySkill(selectedTechnology(architecture, 'frontend'));
  if (frontend === 'nextjs') {
    addSkill(skills, 'nextjs');
    addSkill(skills, 'react');
  } else if (frontend === 'react') addSkill(skills, 'react');
  else addSkill(skills, frontend);
  addSkill(skills, 'accessibility');
}

export function resolveTaskSkills(architecture: ArchitectureArtifact, task: { specialist: string; objective: string }): SkillId[] {
  const skills: SkillId[] = [];
  const specialist = task.specialist;
  const objective = task.objective.toLowerCase();
  const database = technologySkill(selectedTechnology(architecture, 'database'));
  const persistence = /schema|persist|record|database|\bsql\b/.test(objective);
  if (specialist === 'frontend-engineer') frontendSkills(architecture, skills);
  else if (specialist === 'ux-director' || specialist === 'visual-qa') addSkill(skills, 'accessibility');
  else if (specialist === 'database-architect') addSkill(skills, database);
  else if (specialist === 'backend-engineer' || specialist === 'api-architect') {
    const backend = technologySkill(selectedTechnology(architecture, 'backend'));
    if (backend && backend !== 'nextjs' && backend !== 'react') addSkill(skills, backend);
    addSkill(skills, 'api-design');
    if (database && persistence) addSkill(skills, database);
  } else if (specialist === 'auth-rbac-engineer') {
    addSkill(skills, 'auth-rbac');
    if (database && /role|invite|session|schema|persist/.test(objective)) addSkill(skills, database);
  } else if (specialist === 'queue-worker-engineer') {
    const queue = technologySkill(selectedTechnology(architecture, 'queue'));
    const worker = technologySkill(selectedTechnology(architecture, 'workers'));
    const cache = technologySkill(selectedTechnology(architecture, 'cache'));
    addSkill(skills, queue);
    addSkill(skills, worker);
    if (queue === 'bullmq' || cache === 'redis' || worker === 'redis' || queue === 'redis') addSkill(skills, 'redis');
  } else if (specialist === 'storage-engineer' || specialist === 'runtime-engineer') addSkill(skills, 'docker');
  else if (specialist === 'browser-qa') addSkill(skills, 'playwright');
  return skills;
}

export function resolveRepairSkills(architecture: ArchitectureArtifact, evidence: string): SkillId[] {
  const text = evidence.toLowerCase();
  const skills: SkillId[] = [];
  const frontend = technologySkill(selectedTechnology(architecture, 'frontend'));
  const backend = technologySkill(selectedTechnology(architecture, 'backend'));
  const database = technologySkill(selectedTechnology(architecture, 'database'));
  const backendStartup = /\bpreview_(?:backend_\w+|migration_failed)\b/.test(text);
  const frontendStartup = /\bpreview_frontend_\w+\b/.test(text);
  const browser = !backendStartup && /playwright|browser test|locator/.test(text);
  const api = !frontendStartup && (backendStartup || /\b(api|endpoint|route handler|status code|fastapi|payload|handler)\b/.test(text));
  const data = /\b(schema|migration|sql|postgres|mongodb|query)\b/.test(text);
  const ui = !backendStartup && (frontendStartup || /modal|inaccess|button|aria|keyboard|contrast|css|layout|screen|mobile|heading|visual|page|markup|design|responsive/.test(text));
  if (browser) addSkill(skills, 'playwright');
  if (ui || (!browser && !api && !data && frontend)) {
    if (frontend === 'nextjs') {
      addSkill(skills, 'nextjs');
      addSkill(skills, 'react');
    } else if (frontend === 'react') addSkill(skills, 'react');
    else addSkill(skills, frontend);
    addSkill(skills, 'accessibility');
  }
  if (api) {
    if (backend && backend !== 'nextjs' && backend !== 'react') addSkill(skills, backend);
    addSkill(skills, 'api-design');
    if (data && database) addSkill(skills, database);
  } else if (data && database) addSkill(skills, database);
  if (/docker|container|runtime manifest/.test(text)) addSkill(skills, 'docker');
  return skills;
}

export function knownSkillCoverage(): SkillId[] {
  return [...SKILL_IDS];
}
