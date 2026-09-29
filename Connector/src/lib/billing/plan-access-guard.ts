import { NextResponse, type NextRequest } from 'next/server';
import { isBillingEnforced } from '@/lib/ai-platform/subscription-access';
import { getOrganizationSubscription } from '@/lib/billing/credits';
import { hasDeplaiAgentAccess } from '@/lib/billing/deplai-agent-entitlement';
import { resolveBillingOrganization } from '@/lib/billing/organization-context';
import type { SessionUser } from '@/lib/profile/store';
import {
  minimumPlanLabelForFeature,
  minimumTierForFeature,
  planAccessDeniedResponse,
  planIncludesFeature,
  type PlanFeature,
} from './plan-features';

export async function resolveOrganizationPlanId(
  request: NextRequest,
  user: SessionUser,
): Promise<{ planId: string; subscription: Awaited<ReturnType<typeof getOrganizationSubscription>> }> {
  const organization = await resolveBillingOrganization({
    request,
    user,
    permission: 'billing.read',
  });
  const subscription = await getOrganizationSubscription(organization.id).catch(() => null);
  return { planId: subscription?.planId || 'free', subscription };
}

export async function denyUnlessPlanFeature(
  request: NextRequest,
  user: SessionUser,
  feature: PlanFeature,
): Promise<NextResponse | null> {
  if (!isBillingEnforced()) return null;
  const { planId, subscription } = await resolveOrganizationPlanId(request, user);
  if (feature === 'deplai_agent') {
    if (!hasDeplaiAgentAccess(subscription, true)) {
      return planAccessDeniedResponse(feature);
    }
    return null;
  }
  if (!planIncludesFeature(planId, feature)) {
    return planAccessDeniedResponse(feature);
  }
  return null;
}

export { planAccessDeniedResponse, minimumPlanLabelForFeature, minimumTierForFeature };
