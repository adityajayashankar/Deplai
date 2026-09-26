import { dump } from 'js-yaml';
import type { ArchitectureArtifact } from './architect';
import type { ProductArtifact } from './product-analyst';

export const KPI_PATH = '.deplai/analytics/kpis.yaml';
export const EVENT_PATH = '.deplai/analytics/events.yaml';
export type AnalyticsEvent = { name: string; action: string; actor: string; properties: string[]; privacy: 'operational' | 'personal' | 'financial'; producer: string };
export type AnalyticsKpi = { id: string; name: string; query: string; aggregate: 'count' | 'sum' | 'rate'; source: 'analytics_events' };
type Category = 'crm' | 'subscription' | 'studio' | 'reports' | 'operations';

export function designAnalytics(input: { product: ProductArtifact; architecture: ArchitectureArtifact }) {
  const category = categoryFor(input.product);
  const producer = input.architecture.style === 'service-oriented' ? 'apps/api/analytics.ts' : 'apps/web/analytics.ts';
  const actor = input.product.roles[0]?.id ?? input.product.users[0]?.id ?? 'user-visitor';
  const events = eventsFor(category, actor, producer);
  const kpis = kpisFor(category, input.product);
  if (kpis.some(kpi => /\b\d+(?:\.\d+)?%|\bvalue\s*:/.test(kpi.query))) throw new Error('KPI query must read application data');
  const recorder = `export function record(name, properties, db){\n  return db.insert("analytics_events", { name, properties });\n}\n`;
  if (/\b\d{2,}\b/.test(recorder)) throw new Error('Analytics recorder must not ship a placeholder metric');
  return {
    category,
    events,
    kpis,
    files: [
      { path: KPI_PATH, contents: dump({ schema_version: 1, category, kpis }, { noRefs: true, lineWidth: 100 }) },
      { path: EVENT_PATH, contents: dump({ schema_version: 1, events }, { noRefs: true, lineWidth: 100 }) },
      { path: producer, contents: recorder },
    ],
  };
}

export function readKpi(kpi: AnalyticsKpi, source: { rows: Array<Record<string, string | number>> } | null) {
  if (!source) return { status: 'unavailable' as const, value: null };
  if (kpi.aggregate === 'count') return { status: 'measured' as const, value: source.rows.length };
  if (kpi.aggregate === 'sum') return { status: 'measured' as const, value: source.rows.reduce((total, row) => total + (typeof row.amount === 'number' ? row.amount : 0), 0) };
  const converted = source.rows.filter(row => row.outcome === 'converted').length;
  return { status: 'measured' as const, value: source.rows.length ? converted / source.rows.length : null };
}

function categoryFor(product: ProductArtifact): Category {
  const text = JSON.stringify({ purpose: product.purpose, assumptions: product.assumptions, kpis: product.kpis, journeys: product.journeys }).toLowerCase();
  if (/trial|subscription|\bmrr\b|churn/.test(text)) return 'subscription';
  if (/lead|deal stage|pipeline/.test(text)) return 'crm';
  if (/yoga|attendance|class/.test(text)) return 'studio';
  if (/csv|report/.test(text)) return 'reports';
  return 'operations';
}

function eventsFor(category: Category, actor: string, producer: string): AnalyticsEvent[] {
  const event = (name: string, action: string, properties: string[], privacy: AnalyticsEvent['privacy']): AnalyticsEvent => ({ name, action, actor, properties, privacy, producer });
  if (category === 'crm') return [event('lead_created', 'Create a lead', ['lead_id'], 'operational'), event('deal_stage_changed', 'Move a deal stage', ['deal_id', 'stage'], 'operational'), event('deal_closed', 'Close a deal', ['deal_id'], 'financial')];
  if (category === 'subscription') return [event('trial_started', 'Start a trial', ['account_id'], 'operational'), event('subscription_started', 'Start a paid subscription', ['account_id', 'amount'], 'financial'), event('churned', 'End a subscription', ['account_id'], 'financial')];
  if (category === 'studio') return [event('class_page_opened', 'Open the class page', ['page'], 'operational'), event('attendance_requested', 'Submit an attendance request', ['class_id'], 'personal')];
  if (category === 'reports') return [event('report_requested', 'Request a report', ['report_id'], 'operational'), event('report_downloaded', 'Download a finished report', ['report_id'], 'operational')];
  return [event('record_created', 'Create a record', ['record_id', 'organization_id'], 'operational'), event('invite_accepted', 'Accept an organization invite', ['invite_id'], 'personal')];
}

function kpisFor(category: Category, product: ProductArtifact): AnalyticsKpi[] {
  const named = product.kpis[0]?.description ?? 'Primary outcome';
  if (category === 'crm') return [kpi('active_accounts', 'Active accounts', 'count', "select count(distinct account_id) from analytics_events where name = 'lead_created'"), kpi('conversion_rate', 'Conversion rate', 'rate', "select outcome from analytics_events where name in ('lead_created', 'deal_closed')")];
  if (category === 'subscription') return [kpi('mrr', 'MRR', 'sum', 'select amount from analytics_events where name = \'subscription_started\''), kpi('activation_rate', 'Activation rate', 'rate', "select outcome from analytics_events where name in ('trial_started', 'subscription_started')")];
  if (category === 'studio') return [kpi('attendance_requests', named, 'count', "select name from analytics_events where name = 'attendance_requested'")];
  if (category === 'reports') return [kpi('reports_downloaded', named, 'count', "select name from analytics_events where name = 'report_downloaded'")];
  return [kpi('records_created', named, 'count', "select name from analytics_events where name = 'record_created'")];
}

function kpi(id: string, name: string, aggregate: AnalyticsKpi['aggregate'], query: string): AnalyticsKpi {
  return { id, name, query, aggregate, source: 'analytics_events' };
}
