import { NextResponse, type NextRequest } from 'next/server';
import { isBillingEnforced } from '@/lib/ai-platform/subscription-access';
import { getOrganizationPaidSubscription, getOrganizationSubscription } from '@/lib/billing/credits';
import { hasPaidDeplaiAgentAccess } from '@/lib/billing/deplai-agent-entitlement';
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
): Promise<{ organizationId: string; planId: string }> {
  const organization = await resolveBillingOrganization({
    request,
    user,
    permission: 'billing.read',
  });
  const subscription = await getOrganizationSubscription(organization.id).catch(() => null);
  return {
    organizationId: organization.id,
    planId: subscription?.planId || 'free',
  };
}

export async function denyUnlessPlanFeature(
  request: NextRequest,
  user: SessionUser,
  feature: PlanFeature,
): Promise<NextResponse | null> {
  if (!isBillingEnforced()) return null;
  const { organizationId, planId } = await resolveOrganizationPlanId(request, user);
  if (feature === 'deplai_agent') {
    const paidSubscription = await getOrganizationPaidSubscription(organizationId);
    if (!hasPaidDeplaiAgentAccess(paidSubscription, true)) {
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
