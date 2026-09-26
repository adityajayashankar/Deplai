import { designAnalytics } from './analytics';
import { runBuildPipeline, type DeliveredCodebase } from './build-pipeline';
import type { InterviewAnswer } from './product-interview';
import { openPreview } from './preview-app';
import { runGreenfield } from './greenfield-loop';
import { presentActivity, type ActivityEvent } from './workspace-presentation';

export type BuildFile = { path: string; owner: string; excerpt: string };
export type BuildRun = { activities: ActivityEvent[]; files: BuildFile[]; architecture: Array<{ component: string; technology: string | null; reason: string }>; database: string[]; routes: string[]; kpis: string[]; preview: { url: string; reason: string } };

export function presentBuild(request: string, userId: string): BuildRun {
  const text = request.trim();
  if (text.length < 8 || text.length > 2000) throw new Error('Describe the product in one specific request.');
  const state = runGreenfield(text);
  const analytics = designAnalytics({ product: state.product, architecture: state.architecture });
  const files: BuildFile[] = [
    file('.deplai/product.yaml', 'product-analyst', state.product.purpose),
    file('.deplai/architecture.yaml', 'system-architect', state.architecture.style),
    file('.deplai/design/system.yaml', 'ux-director', state.design.system.visual_direction),
    ...(state.schema ? [file('.deplai/database/schema.yaml', 'database-architect', state.schema.technology)] : []),
    ...(state.backend?.files ?? []).map(item => file(item.path, 'backend-engineer', item.contents)),
    ...analytics.files.map(item => file(item.path, 'analytics-kpi-engineer', item.contents)),
    ...state.runtime.services.filter(service => service.type === 'worker').map(service => file(`${service.directory}/worker.ts`, 'queue-worker-engineer', service.framework)),
  ];
  const selected = Object.entries(state.architecture.components).filter(([, decision]) => decision.selected).map(([component, decision]) => ({ component, technology: decision.technology, reason: decision.reason }));
  const tables = state.schema?.tables.map(table => table.name) ?? [];
  const preview = openPreview(userId, { purpose: state.product.purpose, system: state.design.system, pages: state.design.pages, tables, kpis: analytics.kpis.map(kpi => kpi.name) });
  const activities = presentActivity([
    { role: 'product-analyst', title: 'Specify the product', status: 'PASSED', tool: null, files: ['.deplai/product.yaml'], tests: [], error: null, verified: true },
    { role: 'system-architect', title: 'Choose the architecture', status: 'PASSED', tool: null, files: ['.deplai/architecture.yaml'], tests: [], error: null, verified: state.critic.verdict !== 'REJECT' },
    { role: 'ux-director', title: 'Direct the interface', status: 'PASSED', tool: null, files: ['.deplai/design/system.yaml'], tests: [], error: null, verified: true },
    { role: 'database-architect', title: 'Define the schema', status: state.schema ? 'PASSED' : 'CANCELLED', tool: null, files: state.schema ? ['.deplai/database/schema.yaml'] : [], tests: [], error: null, verified: Boolean(state.schema) },
    { role: 'backend-engineer', title: 'Define the API', status: state.backend ? 'PASSED' : 'CANCELLED', tool: null, files: state.backend?.files.map(item => item.path) ?? [], tests: state.tests.map(item => item.id), error: null, verified: Boolean(state.backend) },
    { role: 'analytics-kpi-engineer', title: 'Define the KPIs', status: 'PASSED', tool: null, files: analytics.files.map(item => item.path), tests: [], error: null, verified: true },
    { role: 'runtime-engineer', title: 'Open the live preview', status: 'PASSED', tool: null, files: [preview.url], tests: [], error: null, verified: true },
  ]);
  return { activities, files, architecture: selected, database: tables, routes: state.backend?.contract.map(route => `${route.method} ${route.path}`) ?? [], kpis: analytics.kpis.map(kpi => kpi.name), preview: { url: preview.url, reason: 'This preview is serving the generated pages and session data.' } };
}

function file(path: string, owner: string, contents: string): BuildFile {
  return { path, owner, excerpt: contents.replace(/\s+/g, ' ').slice(0, 240) };
}

export type { DeliveredCodebase };

export function deliverCodebase(userId: string, interviewId: string, answers: InterviewAnswer[], guidelines: Record<string, unknown>, options?: Pick<Parameters<typeof runBuildPipeline>[0], 'capture' | 'complete' | 'inject' | 'repairLimit' | 'seed'>): Promise<DeliveredCodebase> {
  return runBuildPipeline({ userId, interviewId, answers, guidelines, ...options });
}
