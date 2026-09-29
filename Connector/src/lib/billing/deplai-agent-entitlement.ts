import { isBillingEnforced } from '@/lib/ai-platform/subscription-access';
import { planIncludesFeature } from './plan-features';

export type OrganizationAgentSubscription = {
  planId: string;
  status: string;
  cadence: string;
} | null;

/**
 * DeplAI Agent follows the organization's active Starter or Pro entitlement,
 * including an owner-granted complimentary tier. A displayed plan name alone
 * is not sufficient; trials and inactive subscriptions remain locked.
 */
export function hasDeplaiAgentAccess(
  subscription: OrganizationAgentSubscription,
  billingEnforced: boolean = isBillingEnforced(),
): boolean {
  if (!billingEnforced) return true;
  if (!subscription || subscription.status !== 'active') return false;
  if (subscription.cadence !== 'monthly' && subscription.cadence !== 'yearly' && subscription.cadence !== 'complimentary') return false;
  return planIncludesFeature(subscription.planId, 'deplai_agent', true);
}
