import { isBillingEnforced } from '@/lib/ai-platform/subscription-access';
import { planIncludesFeature } from './plan-features';

export type PaidOrganizationSubscription = {
  planId: string;
  status: string;
  cadence: string;
} | null;

/**
 * DeplAI Agent is a paid product feature. Plan names alone are insufficient:
 * owner-granted and trial access must not activate it before a paid upgrade is
 * fulfilled.
 */
export function hasPaidDeplaiAgentAccess(
  subscription: PaidOrganizationSubscription,
  billingEnforced: boolean = isBillingEnforced(),
): boolean {
  if (!billingEnforced) return true;
  if (!subscription || subscription.status !== 'active') return false;
  if (subscription.cadence !== 'monthly' && subscription.cadence !== 'yearly') return false;
  return planIncludesFeature(subscription.planId, 'deplai_agent', true);
}
