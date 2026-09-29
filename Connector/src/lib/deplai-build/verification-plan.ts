import { compileAcceptancePlan, type AcceptanceStep } from './acceptance-plan';
import type { ContractBundle } from './contract-compiler';

export type VerificationPlan = {
  version: 1;
  database: { required: boolean; tables: string[]; checks: string[] };
  backend: { required: boolean; operations: string[]; checks: string[] };
  auth: { required: boolean; roles: string[]; protectedPaths: string[] };
  frontend: { required: boolean; framework: string | null; checks: string[] };
  integration: { required: boolean; apiPaths: string[] };
  browser: { required: boolean; steps: AcceptanceStep[] };
  accessibility: { required: boolean; threshold: 'serious' };
  security: { required: boolean; checks: string[] };
};

/** Derived only from frozen contracts; this plan contains no new product requirements. */
export function compileVerificationPlan(contracts: ContractBundle): VerificationPlan {
  const application = contracts.product.profile === 'application';
  const database = application && contracts.database.engine === 'postgres';
  const backend = application && contracts.architecture.backend.value === 'fastapi';
  const operations = Object.entries(contracts.openapi.paths).flatMap(([route, methods]) => Object.keys(methods).map(method => `${method.toUpperCase()} ${route}`));
  return {
    version: 1,
    database: {
      required: database,
      tables: contracts.database.tables.map(table => table.name),
      checks: database ? ['schema', 'columns', 'types', 'primary keys', 'identity inserts', 'foreign keys', 'unique', 'check', 'defaults', 'required values'] : [],
    },
    backend: {
      required: backend,
      operations,
      checks: backend ? ['dependency integrity', 'compile', 'import', 'FastAPI startup', 'live OpenAPI', 'PostgreSQL write', 'unexpected 5xx'] : [],
    },
    auth: { required: application && contracts.auth.roles.length > 0, roles: [...contracts.auth.roles], protectedPaths: [...contracts.auth.protected] },
    frontend: { required: application, framework: contracts.architecture.frontend.value, checks: application ? ['dependency install', 'typecheck', 'production build', 'startup'] : [] },
    integration: { required: application, apiPaths: operations.map(item => item.split(' ').slice(1).join(' ')) },
    browser: { required: application, steps: application ? compileAcceptancePlan(contracts.product) : [] },
    accessibility: { required: application, threshold: 'serious' },
    security: { required: application, checks: application ? ['secrets', 'critical dependencies', 'dangerous code'] : [] },
  };
}
