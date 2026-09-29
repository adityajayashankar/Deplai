import { readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Trusted skill loading.
 *
 * Skills are Deplai-owned prompt material. The loader reads only the
 * allowlisted id from the trusted skills directory. Combined skill context
 * stays inside the caller budget by selecting sections, then dropping in a
 * fixed order. Verification and the implementation playbook are critical and
 * are not discarded to make room for references or background.
 *
 * Drop order (first to last), with a section that matched the task surviving
 * longer than the same tier unmatched:
 * 1. References, background, long examples, rare edge cases
 * 2. Unmatched optional, then unmatched normal topic sections
 * 3. Architecture, debugging, failure, and performance notes
 * 4. Unmatched general high-priority notes
 * 5. Matched optional and matched topic sections
 * 6. Other matched high-priority sections
 * Critical sections are kept. If they alone exceed the budget, loading fails
 * closed instead of returning an empty skill.
 */

export const SKILL_IDS = ['nextjs', 'react', 'fastapi', 'postgres', 'mongodb', 'redis', 'bullmq', 'celery', 'kafka', 'docker', 'playwright', 'accessibility', 'api-design', 'auth-rbac'] as const;
export type SkillId = typeof SKILL_IDS[number];

/** Fixed-stack (nextjs-v1) framework and domain skills. Assigned by the V1 task plan, never by architecture resolution. */
export const V1_SKILL_IDS = [
  'nextjs-fullstack', 'prisma-postgres', 'authjs', 'tailwind-responsive-ui', 'playwright-browser-validation',
  'ecommerce', 'crm', 'booking', 'project-management', 'inventory',
] as const;
export type V1SkillId = typeof V1_SKILL_IDS[number];

const TRUSTED_SKILL_IDS: readonly string[] = [...SKILL_IDS, ...V1_SKILL_IDS];

export const SKILL_PRIORITIES = ['critical', 'high', 'normal', 'optional', 'reference'] as const;
export type SkillPriority = typeof SKILL_PRIORITIES[number];

export const REQUIRED_SKILL_SECTIONS = [
  'mission',
  'repository-discovery',
  'implementation-playbook',
  'verification',
  'completion-criteria',
] as const;

const NEVER_DROP = new Set<string>([
  'mission',
  'activate-when',
  'do-not-activate-when',
  'repository-discovery',
  'existing-project-preservation-rules',
  'implementation-playbook',
  'security-correctness-rules',
  'verification',
  'completion-criteria',
]);

const DROP_FIRST = new Set(['references', 'background', 'background-explanation', 'examples', 'long-examples', 'rare-edge-cases']);
const DROP_LATER = new Set(['architecture-patterns', 'debugging-strategy', 'common-failure-modes', 'anti-patterns', 'performance-considerations', 'performance']);

const HIGH_BY_DEFAULT = new Set(['decision-framework', 'architecture-patterns', 'common-failure-modes', 'debugging-strategy', 'anti-patterns']);

export type SkillSection = {
  heading: string;
  slug: string;
  body: string;
  priority: SkillPriority;
  triggers: string[];
};

export type SkillDocument = {
  id: string;
  version: number;
  description: string;
  tags: string[];
  sections: SkillSection[];
  bySlug: Readonly<Record<string, SkillSection>>;
};

export type SkillSelectionQuery = {
  objective?: string;
  specialist?: string;
  architecture?: string;
  failure?: string;
  acceptance?: string[];
};

export type SkillInjectionReport = {
  id: string;
  version: number;
  included: string[];
  omitted: string[];
  chars: number;
};

export type SkillPromptReport = {
  text: string;
  bytes: Record<string, number>;
  injections: SkillInjectionReport[];
};

type SkillMeta = {
  id: string;
  version: number;
  description: string;
  tags: string[];
  sections: Record<string, { priority?: SkillPriority; triggers: string[] }>;
};

export class SkillRegistryError extends Error {
  readonly code: 'UNKNOWN_SKILL' | 'SKILL_LIMIT' | 'SKILL_LOAD';
  constructor(message: string, code: 'UNKNOWN_SKILL' | 'SKILL_LIMIT' | 'SKILL_LOAD' = 'UNKNOWN_SKILL') {
    super(message);
    this.name = 'SkillRegistryError';
    this.code = code;
  }
}

const MINIMUM_SKILL_CHARS = 500;
const MINIMUM_PLAYBOOK_CHARS = 400;
const MINIMUM_VERIFICATION_CHARS = 200;

let skillRootCache: string | null = null;
const skillCache = new Map<string, SkillDocument>();

export function sectionSlug(heading: string): string {
  return heading.toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

export function skillQueryText(query: SkillSelectionQuery = {}): string {
  return [query.objective, query.specialist, query.architecture, query.failure, ...(query.acceptance ?? [])].filter((item): item is string => Boolean(item && item.trim())).join('\n').toLowerCase();
}

export function sectionDropRank(section: SkillSection, text: string): number {
  if (NEVER_DROP.has(section.slug) || section.priority === 'critical') return 100;
  const hit = section.triggers.length > 0 && triggerHits(section, text);
  if (DROP_FIRST.has(section.slug) || section.priority === 'reference') return hit ? 1 : 0;
  if (section.priority === 'optional') return hit ? 7 : 2;
  if (DROP_LATER.has(section.slug)) return hit ? 5 : 4;
  if (section.priority === 'normal') return hit ? 8 : 3;
  return hit ? 9 : 6;
}

export function assertKnownSkills(ids: string[]): SkillId[] {
  if (!Array.isArray(ids)) throw new SkillRegistryError('Required skills are missing');
  const unique: SkillId[] = [];
  for (const id of ids) {
    if (typeof id !== 'string' || !/^[a-z0-9-]{1,40}$/.test(id) || !TRUSTED_SKILL_IDS.includes(id)) {
      throw new SkillRegistryError(`Required skill "${String(id)}" is not in the trusted skill registry`);
    }
    if (!unique.includes(id as SkillId)) unique.push(id as SkillId);
  }
  if (unique.length > 8) throw new SkillRegistryError('Too many skills for one task', 'SKILL_LIMIT');
  return unique;
}

export function parseSkillMarkdown(id: string, markdown: string, meta: SkillMeta): SkillDocument {
  const sections: SkillSection[] = [];
  const bySlug: Record<string, SkillSection> = {};
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  let heading = '';
  let body: string[] = [];
  const flush = () => {
    if (!heading) return;
    const slug = sectionSlug(heading);
    if (!slug) throw new SkillRegistryError(`Skill ${id} has an empty section heading`, 'SKILL_LOAD');
    if (bySlug[slug]) throw new SkillRegistryError(`Skill ${id} repeats section "${heading}"`, 'SKILL_LOAD');
    const spec = meta.sections[slug];
    if (spec?.priority && !SKILL_PRIORITIES.includes(spec.priority)) {
      throw new SkillRegistryError(`Skill ${id} metadata section "${slug}" has an unknown priority`, 'SKILL_LOAD');
    }
    const triggers = [...(spec?.triggers ?? [])];
    const section: SkillSection = {
      heading: heading.trim(),
      slug,
      body: body.join('\n').trim(),
      priority: sectionPriority(slug, spec?.priority),
      triggers,
    };
    if (!section.body) throw new SkillRegistryError(`Skill ${id} section "${heading}" is empty`, 'SKILL_LOAD');
    sections.push(section);
    bySlug[slug] = section;
  };
  for (const line of lines) {
    const match = /^## ([^#\s].*)$/.exec(line);
    if (match) {
      flush();
      heading = match[1];
      body = [];
      continue;
    }
    if (heading) body.push(line);
  }
  flush();
  for (const slug of REQUIRED_SKILL_SECTIONS) {
    if (!bySlug[slug]) throw new SkillRegistryError(`Skill ${id} is missing ${slug}`, 'SKILL_LOAD');
  }
  for (const slug of Object.keys(meta.sections)) {
    if (!bySlug[slug]) throw new SkillRegistryError(`Skill ${id} metadata names unknown section "${slug}"`, 'SKILL_LOAD');
  }
  return { id, version: meta.version, description: meta.description, tags: [...meta.tags], sections, bySlug };
}

export async function loadSkill(id: string): Promise<SkillDocument> {
  if (!/^[a-z0-9-]{1,40}$/.test(id) || !TRUSTED_SKILL_IDS.includes(id)) throw new Error('Unknown skill');
  const cached = skillCache.get(id);
  if (cached) return cached;
  const root = await skillRoot();
  const rootReal = await realpath(root);
  const skillDir = path.resolve(rootReal, id);
  const relativeDir = path.relative(rootReal, skillDir);
  if (!relativeDir || relativeDir.startsWith('..') || path.isAbsolute(relativeDir)) {
    throw new SkillRegistryError(`Skill ${id} escapes the trusted skill root`, 'SKILL_LOAD');
  }
  const markdownPath = path.join(skillDir, 'SKILL.md');
  const markdownReal = await realpath(markdownPath);
  const relativeFile = path.relative(rootReal, markdownReal);
  if (relativeFile.startsWith('..') || path.isAbsolute(relativeFile)) {
    throw new SkillRegistryError(`Skill ${id} escapes the trusted skill root`, 'SKILL_LOAD');
  }
  const [markdown, metaRaw] = await Promise.all([
    readFile(markdownReal, 'utf8'),
    readFile(path.join(skillDir, 'skill.meta.json'), 'utf8'),
  ]);
  const skill = parseSkillMarkdown(id, markdown, parseMeta(id, metaRaw));
  assertSkillDepth(skill);
  skillCache.set(id, skill);
  return skill;
}

export async function skillPromptReport(ids: string[], maxCharsOrQuery: number | SkillSelectionQuery = 20_000, query: SkillSelectionQuery = {}): Promise<SkillPromptReport> {
  const maxChars = typeof maxCharsOrQuery === 'number' ? maxCharsOrQuery : 20_000;
  const selection = typeof maxCharsOrQuery === 'number' ? query : maxCharsOrQuery;
  const unique = assertKnownSkills(ids);
  if (!unique.length) return { text: '', bytes: {}, injections: [] };
  const loaded = await Promise.all(unique.map(loadSkill));
  const text = skillQueryText(selection);
  const active = allocateSkillSections(loaded, text, maxChars);
  const render = () => loaded.map(skill => renderSkill(skill, active.get(skill.id) ?? [])).filter(Boolean).join('\n\n');
  let rendered = render();
  if (rendered.length < maxChars * 0.55) {
    const limit = Math.floor(maxChars * 0.85);
    for (const skill of loaded) {
      for (const section of skill.sections) {
        if (section.priority !== 'reference') continue;
        const current = active.get(skill.id) ?? [];
        if (current.some(item => item.slug === section.slug)) continue;
        const next = skill.sections.filter(item => item === section || current.some(kept => kept.slug === item.slug));
        active.set(skill.id, next);
        const candidate = render();
        if (candidate.length > limit) {
          active.set(skill.id, current);
          continue;
        }
        rendered = candidate;
      }
    }
  }
  if (rendered.length > maxChars) throw new SkillRegistryError('Skill context exceeds the budget', 'SKILL_LIMIT');
  if (unique.length && !rendered.trim()) {
    for (const skill of loaded) active.set(skill.id, skill.sections.filter(section => section.priority === 'critical'));
    rendered = render();
  }
  if (unique.length && !rendered.trim()) throw new SkillRegistryError('Skill context exceeds the budget', 'SKILL_LIMIT');
  const bytes: Record<string, number> = {};
  const injections: SkillInjectionReport[] = loaded.map(skill => {
    const included = active.get(skill.id) ?? [];
    const includedSlugs = new Set(included.map(section => section.slug));
    const block = renderSkill(skill, included);
    bytes[skill.id] = new TextEncoder().encode(block).length;
    return {
      id: skill.id,
      version: skill.version,
      included: included.map(section => section.slug),
      omitted: skill.sections.filter(section => !includedSlugs.has(section.slug)).map(section => section.slug),
      chars: block.length,
    };
  });
  return { text: rendered, bytes, injections };
}

export async function skillPrompt(ids: string[], query: SkillSelectionQuery = {}, maxChars = 20_000): Promise<string> {
  return (await skillPromptReport(ids, maxChars, query)).text;
}

type SkillTier = 'required' | 'matched-high' | 'matched-normal' | 'other-critical' | 'unmatched-high' | 'optional';

function allocateSkillSections(loaded: SkillDocument[], text: string, maxChars: number): Map<string, SkillSection[]> {
  const active = new Map<string, SkillSection[]>();
  for (const skill of loaded) active.set(skill.id, []);
  const render = () => loaded.map(skill => renderSkill(skill, active.get(skill.id) ?? [])).filter(Boolean).join('\n\n');
  const add = (skill: SkillDocument, section: SkillSection, required: boolean) => {
    const current = active.get(skill.id) ?? [];
    if (current.some(item => item.slug === section.slug)) return true;
    const next = skill.sections.filter(item => item.slug === section.slug || current.some(kept => kept.slug === item.slug));
    active.set(skill.id, next);
    if (render().length > maxChars) {
      active.set(skill.id, current);
      if (required) throw new SkillRegistryError('Skill context exceeds the budget', 'SKILL_LIMIT');
      return false;
    }
    return true;
  };
  for (const skill of loaded) {
    for (const section of skill.sections) {
      if (sectionTier(section, text) === 'required') add(skill, section, true);
    }
  }
  for (const tier of ['matched-high', 'matched-normal', 'other-critical', 'unmatched-high', 'optional'] as const) {
    const groups = new Map(loaded.map(skill => [skill.id, skill.sections.filter(section => sectionTier(section, text) === tier)]));
    addBalanced(loaded, groups, skill => (active.get(skill.id) ?? []).reduce((sum, section) => sum + section.body.length, 0), (skill, section) => add(skill, section, false));
  }
  fitImplementationSections(loaded, text, active, add);
  return active;
}

const IMPLEMENTATION_SLUGS = [
  'routers-and-dependencies', 'models-and-validation', 'database-sessions', 'auth-dependencies', 'errors-and-lifespan', 'testing',
  'resources-and-methods', 'validation-and-errors', 'auth-and-tenancy',
  'schema-design', 'transactions', 'constraints',
  'dialogs-and-menus', 'keyboard-and-focus', 'forms-and-errors', 'forms',
];

function fitImplementationSections(loaded: SkillDocument[], text: string, active: Map<string, SkillSection[]>, add: (skill: SkillDocument, section: SkillSection, required: boolean) => boolean) {
  const missing = loaded.flatMap(skill => skill.sections.filter(section => IMPLEMENTATION_SLUGS.includes(section.slug) && sectionTier(section, text) === 'matched-normal' && !(active.get(skill.id) ?? []).some(item => item.slug === section.slug)).map(section => ({ skill, section })));
  for (const item of missing) {
    if (add(item.skill, item.section, false)) continue;
    let placed = false;
    for (let attempt = 0; attempt < 8 && !placed; attempt += 1) {
      const victim = largestRemovable(loaded, active);
      if (!victim) break;
      active.set(victim.skill.id, (active.get(victim.skill.id) ?? []).filter(section => section.slug !== victim.section.slug));
      placed = add(item.skill, item.section, false);
    }
  }
}

function largestRemovable(loaded: SkillDocument[], active: Map<string, SkillSection[]>): { skill: SkillDocument; section: SkillSection } | null {
  const always = new Set(['mission', 'implementation-playbook', 'verification', 'completion-criteria', ...IMPLEMENTATION_SLUGS]);
  const primaryKept = new Set(['repository-discovery', 'existing-project-preservation-rules', 'security-correctness-rules']);
  const primary = loaded[0]?.id;
  const candidates = loaded.flatMap(skill => (active.get(skill.id) ?? []).filter(section => {
    if (always.has(section.slug)) return false;
    if (primaryKept.has(section.slug) && skill.id === primary) return false;
    return true;
  }).map(section => ({ skill, section })));
  candidates.sort((left, right) => right.section.body.length - left.section.body.length || loaded.indexOf(right.skill) - loaded.indexOf(left.skill));
  return candidates[0] ?? null;
}

function addBalanced(loaded: SkillDocument[], groups: Map<string, SkillSection[]>, sizeOf: (skill: SkillDocument) => number, add: (skill: SkillDocument, section: SkillSection) => boolean) {
  const queues = new Map(loaded.map(skill => [skill.id, [...(groups.get(skill.id) ?? [])]]));
  let guard = 0;
  while (guard++ < 500) {
    const pending = loaded.filter(skill => (queues.get(skill.id)?.length ?? 0) > 0);
    if (!pending.length) return;
    pending.sort((left, right) => sizeOf(left) - sizeOf(right) || loaded.indexOf(left) - loaded.indexOf(right));
    let attempted = false;
    for (const skill of pending) {
      const queue = queues.get(skill.id);
      const section = queue?.shift();
      if (!section) continue;
      attempted = true;
      if (add(skill, section)) break;
    }
    if (!attempted) return;
  }
}

function sectionTier(section: SkillSection, text: string): SkillTier | null {
  if ((REQUIRED_SKILL_SECTIONS as readonly string[]).includes(section.slug) || NEVER_DROP.has(section.slug)) return 'required';
  const hit = section.triggers.length > 0 && triggerHits(section, text);
  const critical = NEVER_DROP.has(section.slug) || section.priority === 'critical';
  if (section.priority === 'reference') return null;
  if (hit && (section.priority === 'high' || DROP_LATER.has(section.slug))) return 'matched-high';
  if (hit && section.priority === 'optional') return 'optional';
  if (hit) return 'matched-normal';
  if (critical) return 'other-critical';
  if (section.triggers.length === 0 && section.priority === 'high') return 'unmatched-high';
  return null;
}

function renderSkill(skill: SkillDocument, sections: SkillSection[]): string {
  if (!sections.length) return '';
  return `# Skill ${skill.id}@${skill.version}\n\n${sections.map(section => `## ${section.heading}\n${section.body}`).join('\n\n')}`;
}

function triggerHits(section: SkillSection, text: string): boolean {
  if (!text) return false;
  return section.triggers.some(trigger => {
    const needle = trigger.toLowerCase().trim();
    if (!needle) return false;
    if (/[^a-z0-9]/i.test(needle)) return text.includes(needle);
    const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(?:^|[^a-z0-9])${escaped}(?:s|es)?(?:[^a-z0-9]|$)`).test(text);
  });
}

function sectionPriority(slug: string, override: SkillPriority | undefined): SkillPriority {
  if (NEVER_DROP.has(slug)) return 'critical';
  if (override) return override;
  if (DROP_FIRST.has(slug)) return 'reference';
  if (slug === 'performance-considerations' || slug === 'performance') return 'normal';
  if (HIGH_BY_DEFAULT.has(slug)) return 'high';
  return 'normal';
}

function assertSkillDepth(skill: SkillDocument): void {
  const meaningful = skill.sections.map(section => section.body).join(' ').replace(/\s+/g, ' ').trim();
  if (meaningful.length < MINIMUM_SKILL_CHARS) throw new SkillRegistryError(`Skill ${skill.id} is too shallow to load`, 'SKILL_LOAD');
  const playbook = skill.bySlug['implementation-playbook']?.body ?? '';
  const verification = skill.bySlug.verification?.body ?? '';
  if (playbook.length < MINIMUM_PLAYBOOK_CHARS || verification.length < MINIMUM_VERIFICATION_CHARS) {
    throw new SkillRegistryError(`Skill ${skill.id} is missing implementation or verification depth`, 'SKILL_LOAD');
  }
}

function parseMeta(id: string, raw: string): SkillMeta {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new SkillRegistryError(`Skill ${id} metadata is not valid JSON`, 'SKILL_LOAD');
  }
  if (!parsed || typeof parsed !== 'object') throw new SkillRegistryError(`Skill ${id} metadata is invalid`, 'SKILL_LOAD');
  const record = parsed as Record<string, unknown>;
  if (record.id !== id) throw new SkillRegistryError(`Skill ${id} metadata id does not match`, 'SKILL_LOAD');
  if (typeof record.version !== 'number' || !Number.isInteger(record.version) || record.version < 1 || record.version > 99) {
    throw new SkillRegistryError(`Skill ${id} version is invalid`, 'SKILL_LOAD');
  }
  const description = typeof record.description === 'string' ? record.description.trim() : '';
  const tags = Array.isArray(record.tags) ? record.tags.filter((tag): tag is string => typeof tag === 'string' && tag.length > 0 && tag.length < 40) : [];
  const sections: SkillMeta['sections'] = {};
  if (record.sections && typeof record.sections === 'object') {
    for (const [slug, value] of Object.entries(record.sections as Record<string, unknown>)) {
      if (!/^[a-z0-9-]{1,80}$/.test(slug)) throw new SkillRegistryError(`Skill ${id} metadata has an invalid section id`, 'SKILL_LOAD');
      if (!value || typeof value !== 'object') throw new SkillRegistryError(`Skill ${id} metadata section "${slug}" is invalid`, 'SKILL_LOAD');
      const spec = value as Record<string, unknown>;
      let priority: SkillPriority | undefined;
      if (spec.priority !== undefined) {
        if (typeof spec.priority !== 'string' || !SKILL_PRIORITIES.includes(spec.priority as SkillPriority)) {
          throw new SkillRegistryError(`Skill ${id} metadata section "${slug}" has an unknown priority`, 'SKILL_LOAD');
        }
        priority = spec.priority as SkillPriority;
      }
      const triggers = Array.isArray(spec.triggers) ? spec.triggers.filter((trigger): trigger is string => typeof trigger === 'string').map(trigger => trigger.toLowerCase().trim()).filter(Boolean) : [];
      sections[slug] = { priority, triggers };
    }
  }
  return { id, version: record.version, description, tags, sections };
}

async function skillRoot(): Promise<string> {
  if (skillRootCache) return skillRootCache;
  const candidates = [
    path.join(path.dirname(fileURLToPath(import.meta.url)), 'skills'),
    path.join(process.cwd(), 'src/lib/deplai-build/skills'),
  ];
  for (const candidate of candidates) {
    try {
      await stat(path.join(candidate, 'nextjs', 'SKILL.md'));
      skillRootCache = candidate;
      return candidate;
    } catch { /* try the next location */ }
  }
  throw new Error('Build skills are not installed');
}
