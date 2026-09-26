import type { BuildSpec } from './build-spec';
import type { DesignDirection } from './design-direction';
import type { ProductPlan } from './product-plan';

export type ImplementationPlan = {
  routes: string[];
  components: string[];
  data: string[];
  state: string[];
  passes: string[];
  trace: Array<{ requirement: string; implementation: string }>;
};

export function planImplementation(spec: BuildSpec, plan: ProductPlan, design: DesignDirection): ImplementationPlan {
  if (spec.complexity === 'surgical') return {
    routes: ['/'],
    components: ['change'],
    data: [],
    state: [],
    passes: ['lookup', 'edit', 'check'],
    trace: [{ requirement: spec.originalRequest, implementation: 'apps/web/change.js' }],
  };
  if (spec.product.category === 'hosting') return {
    routes: ['/', '/#plans', '/#next'],
    components: ['page', 'styles', 'interactions'],
    data: spec.contentPolicy === 'placeholder' ? ['placeholder plan prices'] : ['authorized plan data only'],
    state: ['selected plan', 'mobile nav', 'local result'],
    passes: ['foundation', 'primary interface', 'interactions', 'responsive', 'critique'],
    trace: [
      { requirement: 'Hosting offer', implementation: 'apps/web/index.html' },
      { requirement: 'Plan presentation', implementation: 'apps/web/styles.css' },
      { requirement: 'Local next step', implementation: 'apps/web/main.js' },
      ...design.constraints.map(constraint => ({ requirement: constraint.decision, implementation: `[data-design=${constraint.id}]` })),
    ],
  };
  if (spec.complexity === 'complex-application') return {
    routes: plan.pages.map(page => `/#${page.name.toLowerCase()}`),
    components: plan.pages.map(page => page.name.toLowerCase()),
    data: plan.content,
    state: ['active area'],
    passes: ['foundation', 'areas', 'interactions', 'responsive'],
    trace: plan.pages.map(page => ({ requirement: page.name, implementation: `apps/web/components/${page.name.toLowerCase()}.js` })),
  };
  if (spec.product.category === 'crm') return {
    routes: ['/', '/#dashboard'],
    components: ['records'],
    data: ['client name'],
    state: ['records'],
    passes: ['list', 'empty state', 'add'],
    trace: [{ requirement: 'Client list', implementation: 'apps/web/records.js' }],
  };
  return {
    routes: ['/'],
    components: ['home'],
    data: [],
    state: [],
    passes: ['page', 'action'],
    trace: [{ requirement: spec.product.description, implementation: 'apps/web/index.html' }],
  };
}
