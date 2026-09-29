import { z } from 'zod';

/**
 * AppSpec v3: the product truth for the fixed Next.js stack.
 *
 * It describes the product the user asked for (entities, pages, roles, journeys, visual
 * direction). It never names technologies: the implementation stack is Deplai policy
 * (see stack/manifest.ts). Technologies the user mentions are recorded as assumptions.
 */

export const FIELD_TYPES = ['string', 'text', 'int', 'decimal', 'boolean', 'datetime', 'enum', 'url'] as const;
export type FieldType = typeof FIELD_TYPES[number];

const identifier = z.string().regex(/^[A-Za-z][A-Za-z0-9]{0,47}$/);
const text = (max: number) => z.string().trim().min(1).max(max);

export const productFieldSchema = z.object({
  name: identifier,
  type: z.enum(FIELD_TYPES),
  required: z.boolean().default(true),
  unique: z.boolean().optional(),
  enumValues: z.array(z.string().regex(/^[A-Z][A-Z0-9_]{0,31}$/)).max(12).optional(),
  default: z.string().max(80).optional(),
  description: z.string().max(200).optional(),
});

export const productRelationSchema = z.object({
  name: identifier,
  target: identifier,
  kind: z.enum(['many-to-one', 'one-to-many', 'many-to-many']),
  required: z.boolean().default(false),
  onDelete: z.enum(['Cascade', 'SetNull', 'Restrict']).optional(),
});

export const productEntitySchema = z.object({
  name: identifier,
  description: text(240),
  fields: z.array(productFieldSchema).max(24),
  relations: z.array(productRelationSchema).max(12).default([]),
});

export const journeySchema = z.object({
  id: z.string().regex(/^[a-z0-9-]{2,48}$/),
  title: text(120),
  role: z.string().max(40).default('visitor'),
  priority: z.enum(['core', 'secondary']).default('core'),
  goal: text(300),
  steps: z.array(text(200)).min(1).max(10),
  outcome: text(300),
});

export const productSpecSchema = z.object({
  version: z.literal(3),
  stackProfile: z.literal('nextjs-v1'),
  identity: z.object({ name: text(80), slug: z.string().regex(/^[a-z0-9-]{1,48}$/) }),
  category: z.string().regex(/^[a-z0-9-]{2,40}$/),
  summary: text(600),
  goals: z.array(text(240)).max(10),
  audience: z.array(text(120)).max(6),
  entities: z.array(productEntitySchema).max(16),
  roles: z.array(z.object({ name: z.string().regex(/^[A-Z][A-Z0-9_]{0,31}$/), description: text(200) })).max(6),
  auth: z.object({ required: z.boolean(), reason: z.string().max(240).default(''), protectedAreas: z.array(z.string().max(120)).max(10).default([]) }),
  pages: z.array(z.object({ name: text(60), route: z.string().regex(/^\/[A-Za-z0-9/[\]._-]*$/), purpose: text(240), access: z.enum(['public', 'signed-in', 'admin']).default('public') })).min(1).max(20),
  navigation: z.array(text(60)).max(12),
  workflows: z.array(z.object({ id: z.string().regex(/^[a-z0-9-]{2,48}$/), label: text(160) })).max(16),
  search: z.array(text(160)).max(6).default([]),
  filters: z.array(text(160)).max(8).default([]),
  dashboard: z.array(text(160)).max(8).default([]),
  admin: z.object({ required: z.boolean(), capabilities: z.array(text(160)).max(10).default([]) }),
  responsive: z.array(text(200)).max(6),
  visualDirection: z.object({ tone: text(200), palette: z.string().max(200).default(''), density: z.enum(['airy', 'balanced', 'dense']).default('balanced'), notes: z.array(z.string().max(200)).max(6).default([]) }),
  journeys: z.array(journeySchema).min(1).max(8),
  seedData: z.array(text(240)).max(10).default([]),
  assumptions: z.array(z.string().max(300)).max(20).default([]),
  modifications: z.array(z.object({ request: text(2000), executionId: z.string().max(36).nullable().default(null) })).max(50).default([]),
  source: z.object({ compiler: z.string().max(60), request: z.string().max(4000) }),
});

export type ProductField = z.infer<typeof productFieldSchema>;
export type ProductRelation = z.infer<typeof productRelationSchema>;
export type ProductEntity = z.infer<typeof productEntitySchema>;
export type AcceptanceJourney = z.infer<typeof journeySchema>;
export type ProductSpec = z.infer<typeof productSpecSchema>;

export class ProductSpecError extends Error {
  readonly code = 'PRODUCT_SPEC_INVALID';
}

const TECHNOLOGY = /\b(next\.?js|react|vue|angular|svelte|fastapi|django|flask|express|fastify|nest\.?js|rails|laravel|spring|postgres(?:ql)?|mysql|mongo(?:db)?|sqlite|prisma|drizzle|supabase|firebase|tailwind|python|typescript|javascript|node\.?js)\b/gi;

/** Technologies named by the user are recorded; Deplai's fixed stack is never replaced. */
export function mentionedTechnologies(request: string): string[] {
  return [...new Set([...request.matchAll(TECHNOLOGY)].map(match => match[1].toLowerCase()))];
}

export function slugify(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 48) || 'app';
}

/** Validates model or stored input into a coherent ProductSpec: relations point at known entities and journeys exist. */
export function validateProductSpec(value: unknown): ProductSpec {
  const parsed = productSpecSchema.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new ProductSpecError(`Product spec is invalid at ${issue?.path.join('.') || 'root'}: ${issue?.message ?? 'unknown'}`);
  }
  const spec = parsed.data;
  const names = new Set(spec.entities.map(entity => entity.name));
  if (names.size !== spec.entities.length) throw new ProductSpecError('Product spec repeats an entity name.');
  for (const entity of spec.entities) {
    const fieldNames = new Set<string>();
    for (const field of entity.fields) {
      if (fieldNames.has(field.name)) throw new ProductSpecError(`${entity.name}.${field.name} is declared twice.`);
      fieldNames.add(field.name);
      if (field.type === 'enum' && !field.enumValues?.length) throw new ProductSpecError(`${entity.name}.${field.name} is an enum without values.`);
    }
    for (const relation of entity.relations) {
      if (!names.has(relation.target)) throw new ProductSpecError(`${entity.name}.${relation.name} points at unknown entity ${relation.target}.`);
      if (fieldNames.has(relation.name)) throw new ProductSpecError(`${entity.name}.${relation.name} is both a field and a relation.`);
    }
  }
  if (new Set(spec.pages.map(page => page.route)).size !== spec.pages.length) throw new ProductSpecError('Product spec repeats a page route.');
  if (new Set(spec.journeys.map(journey => journey.id)).size !== spec.journeys.length) throw new ProductSpecError('Product spec repeats a journey id.');
  if (new Set(spec.roles.map(role => role.name)).size !== spec.roles.length) throw new ProductSpecError('Product spec repeats a role.');
  if (spec.auth.required && !spec.journeys.some(journey => /sign|log ?in|account|admin/i.test(`${journey.title} ${journey.steps.join(' ')}`))) {
    spec.assumptions.push('Authentication is required; the sign-in journey is exercised through the preview accounts.');
  }
  return spec;
}

/** Appends a modification intent without regenerating product truth. */
export function appendModification(spec: ProductSpec, request: string, executionId: string | null): ProductSpec {
  const next = structuredClone(spec);
  next.modifications = [...next.modifications, { request: request.trim().slice(0, 2000), executionId }].slice(-50);
  return validateProductSpec(next);
}

export function coreJourneys(spec: ProductSpec): AcceptanceJourney[] {
  const core = spec.journeys.filter(journey => journey.priority === 'core');
  return core.length ? core : spec.journeys.slice(0, 1);
}

/** Compact slice of the spec for one task, so every model call receives only relevant product truth. */
export function specSlice(spec: ProductSpec, focus: 'data' | 'application' | 'auth' | 'integration' | 'repair' | 'modify'): Record<string, unknown> {
  const base = { name: spec.identity.name, category: spec.category, summary: spec.summary };
  if (focus === 'data') return { ...base, entities: spec.entities, roles: spec.roles, seedData: spec.seedData, auth: { required: spec.auth.required } };
  if (focus === 'auth') return { ...base, auth: spec.auth, roles: spec.roles, pages: spec.pages.filter(page => page.access !== 'public'), journeys: spec.journeys.filter(journey => journey.role !== 'visitor') };
  if (focus === 'integration') return { ...base, pages: spec.pages, navigation: spec.navigation, journeys: coreJourneys(spec), responsive: spec.responsive };
  if (focus === 'modify') return { ...base, pages: spec.pages, entities: spec.entities.map(entity => entity.name), modifications: spec.modifications.slice(-3) };
  if (focus === 'repair') return { ...base, pages: spec.pages, journeys: coreJourneys(spec) };
  return {
    ...base,
    goals: spec.goals,
    audience: spec.audience,
    entities: spec.entities.map(entity => ({ name: entity.name, description: entity.description, fields: entity.fields.map(field => field.name), relations: entity.relations.map(relation => `${relation.name}->${relation.target}`) })),
    roles: spec.roles,
    auth: spec.auth,
    pages: spec.pages,
    navigation: spec.navigation,
    workflows: spec.workflows,
    search: spec.search,
    filters: spec.filters,
    dashboard: spec.dashboard,
    admin: spec.admin,
    responsive: spec.responsive,
    visualDirection: spec.visualDirection,
    journeys: spec.journeys,
  };
}
