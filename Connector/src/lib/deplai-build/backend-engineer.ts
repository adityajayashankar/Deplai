import type { ArchitectureArtifact } from './architect';
import type { DatabasePlan } from './database-architect';
import type { ProductArtifact } from './product-analyst';

export type SchemaChangeRequest = { code: 'SCHEMA_CHANGE_REQUEST'; entity: string; reason: string };
export type ApiContract = { path: string; method: 'GET' | 'POST'; request: Record<string, string>; response: Record<string, string>; errors: string[]; auth: boolean; permission: string | null; pagination: boolean; filter: string[]; sort: string[]; idempotent: boolean };

// Deterministic API contract planner. Production writes for this specialist go through executeBuildTask.
export function designBackend(input: { product: ProductArtifact; architecture: ArchitectureArtifact; schema: DatabasePlan | null }) {
  const missing = input.product.domain_entities.find(entity => input.schema && !input.schema.tables.some(table => table.name === entity.id.replace(/[^a-z0-9]+/gi, '_').toLowerCase()));
  if (missing) return { schemaChange: { code: 'SCHEMA_CHANGE_REQUEST', entity: missing.id, reason: 'Backend persistence needs a table the approved schema does not contain.' } satisfies SchemaChangeRequest, files: [] as Array<{ path: string; contents: string }>, contract: [] as ApiContract[], tests: [] as string[] };
  const auth = input.architecture.components.auth_rbac.selected;
  const tenant = /organization|tenant|invite/.test(JSON.stringify(input.product).toLowerCase());
  const contract: ApiContract[] = [{ path: '/health', method: 'GET', request: {}, response: { ok: 'boolean' }, errors: [], auth: false, permission: null, pagination: false, filter: [], sort: [], idempotent: true }, ...input.product.features.filter(feature => feature.description.startsWith('CORE:')).slice(0, 4).flatMap(feature => {
    const path = `/${feature.id.replace(/^feature-/, '')}`;
    const errors = ['validation', 'unauthenticated', 'forbidden', 'not_found', 'conflict'];
    const permission = auth ? 'member' : null;
    const list: ApiContract = { path, method: 'GET', request: {}, response: { items: 'array' }, errors, auth, permission, pagination: true, filter: ['name'], sort: ['name', 'created_at'], idempotent: true };
    const create: ApiContract = { path, method: 'POST', request: { name: 'string' }, response: { id: 'string' }, errors, auth, permission, pagination: false, filter: [], sort: [], idempotent: false };
    return [list, create];
  })];
  const handler = `export async function handle(request, session, db){\n if (${auth ? '!session' : 'false'}) return { status: 401 };\n if (${auth ? "session.role !== 'member' && session.role !== 'admin'" : 'false'}) return { status: 403 };\n const organizationId = session?.organizationId;\n if (${tenant ? '!organizationId' : 'false'}) return { status: 403 };\n const row = await db.query("select id from records where id = $1 and organization_id = $2", [request.id, organizationId]);\n if (!row) return { status: 404 };\n return { status: 200, body: row };\n}\nexport const cookie = { httpOnly: true, sameSite: "lax", secure: true };\n`;
  if (/database\/|schema\.sql|migration/.test(handler)) throw new Error('Backend handler must not own database files');
  const files = [{ path: 'apps/api/route.ts', contents: handler }, { path: '.deplai/api/openapi.yaml', contents: contractYaml(contract) }, ...(auth ? [{ path: 'apps/auth/session.ts', contents: 'export function logout(session){ session.revoked = true }\nexport function revoke(session){ session.revoked = true }\n' }] : [])];
  if (files.some(file => file.path.startsWith('database/'))) throw new Error('Backend task cannot write database-owned files');
  const tests = ['happy path', 'validation', ...(auth ? ['unauthenticated', 'forbidden'] : []), ...(tenant ? ['cross-tenant access'] : []), 'not found', 'conflict', 'transaction failure', 'session cookie'];
  return { schemaChange: null, files, contract, tests };
}

function contractYaml(contract: ApiContract[]) {
  return contract.map(route => `${route.method} ${route.path} auth=${route.auth} pagination=${route.pagination}`).join('\n') + '\n';
}
