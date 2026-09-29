import { NextResponse } from 'next/server';
import { isBillingEnforced } from '@/lib/ai-platform/subscription-access';
import { planDisplayName } from '@/lib/billing/credit-catalog';

export type PlanTier = 'free' | 'starter' | 'pro' | 'enterprise';

export type PlanFeature =
  | 'deplai_agent'
  | 'managed_llm'
  | 'security_automation'
  | 'terraform_planning'
  | 'deploy'
  | 'dast'
  | 'cloud'
  | 'instances'
  | 'customization'
  | 'cost_estimates'
  | 'multi_project';

const TIER_RANK: Record<PlanTier, number> = {
  free: 0,
  starter: 1,
  pro: 2,
  enterprise: 3,
};

const FEATURE_MIN_TIER: Record<PlanFeature, PlanTier> = {
  deplai_agent: 'starter',
  managed_llm: 'starter',
  security_automation: 'starter',
  terraform_planning: 'starter',
  deploy: 'starter',
  dast: 'starter',
  cloud: 'starter',
  instances: 'starter',
  customization: 'pro',
  cost_estimates: 'pro',
  multi_project: 'starter',
};

const NAV_FEATURE_BY_ID: Partial<Record<string, PlanFeature>> = {
  'deplai-agent': 'deplai_agent',
  customization: 'customization',
  dast: 'dast',
  cloud: 'cloud',
  deployment: 'deploy',
  instances: 'instances',
};

export function planTierFromId(planId: string | null | undefined): PlanTier {
  const id = String(planId || 'free').trim().toLowerCase();
  if (!id || id === 'free') return 'free';
  if (id === 'enterprise' || id.startsWith('enterprise')) return 'enterprise';
  if (id.startsWith('pro')) return 'pro';
  if (id.startsWith('starter')) return 'starter';
  return 'free';
}

export function minimumTierForFeature(feature: PlanFeature): PlanTier {
  return FEATURE_MIN_TIER[feature];
}

export function minimumPlanLabelForFeature(feature: PlanFeature): string {
  return planDisplayName(minimumTierForFeature(feature) === 'pro' ? 'pro_50' : 'starter_20');
}

export function planIncludesFeature(
  planId: string | null | undefined,
  feature: PlanFeature,
  billingEnforced: boolean = isBillingEnforced(),
): boolean {
  if (!billingEnforced) return true;
  const required = FEATURE_MIN_TIER[feature];
  return TIER_RANK[planTierFromId(planId)] >= TIER_RANK[required];
}

export function buildPlanFeatureMap(
  planId: string | null | undefined,
  billingEnforced: boolean = isBillingEnforced(),
): Record<PlanFeature, boolean> {
  return {
    deplai_agent: planIncludesFeature(planId, 'deplai_agent', billingEnforced),
    managed_llm: planIncludesFeature(planId, 'managed_llm', billingEnforced),
    security_automation: planIncludesFeature(planId, 'security_automation', billingEnforced),
    terraform_planning: planIncludesFeature(planId, 'terraform_planning', billingEnforced),
    deploy: planIncludesFeature(planId, 'deploy', billingEnforced),
    dast: planIncludesFeature(planId, 'dast', billingEnforced),
    cloud: planIncludesFeature(planId, 'cloud', billingEnforced),
    instances: planIncludesFeature(planId, 'instances', billingEnforced),
    customization: planIncludesFeature(planId, 'customization', billingEnforced),
    cost_estimates: planIncludesFeature(planId, 'cost_estimates', billingEnforced),
    multi_project: planIncludesFeature(planId, 'multi_project', billingEnforced),
  };
}

export function navFeatureForItem(navId: string): PlanFeature | null {
  return NAV_FEATURE_BY_ID[navId] || null;
}

export function planAccessDeniedResponse(feature: PlanFeature) {
  const required = minimumTierForFeature(feature);
  return NextResponse.json(
    {
      error: `${minimumPlanLabelForFeature(feature)} plan required for this feature.`,
      code: 'plan_upgrade_required',
      feature,
      required_plan: required,
      required_plan_name: minimumPlanLabelForFeature(feature),
      upgrade_path: '/dashboard/billing',
    },
    { status: 403 },
  );
}
