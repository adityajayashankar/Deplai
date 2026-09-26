import { executeChat } from '@/lib/ai-platform/gateway';
import { harnessStageOutputTokens } from '@/lib/ai-platform/output-budget';
import { listOrganizations } from '@/lib/organizations/store';
import { createGatewayAgentModel, type AgentModel } from './agent-model';
import { assertHarnessModel, HARNESS_MODEL, type HarnessCall } from './build-harness';
import type { StageCall } from './build-pipeline';

export async function createProductionBuildAgent(userId: string): Promise<{ model: AgentModel; organizationId: string }> {
  const organizations = await listOrganizations(userId);
  const organization = organizations[0];
  if (!organization) throw new Error('Join an organization before the build harness can call a model.');
  return {
    model: createGatewayAgentModel(executeChat, { userId, organizationId: organization.id, source: 'internal' }),
    organizationId: organization.id,
  };
}

export async function completeHarness(userId: string, call: HarnessCall) {
  const result = await completeBuildStageDetailed(userId, { stage: 'harness', system: call.system, user: call.user, maxTokens: harnessStageOutputTokens() });
  return result.output;
}

export async function completeBuildStage(userId: string, call: StageCall) {
  const result = await completeBuildStageDetailed(userId, call);
  return result.output;
}

export async function completeBuildStageDetailed(userId: string, call: StageCall) {
  const organizations = await listOrganizations(userId);
  const organization = organizations[0];
  if (!organization) throw new Error('Join an organization before the build harness can call a model.');
  const userCap = call.stage === 'builder' || call.stage === 'repair' ? 48_000 : 16_000;
  const result = await executeChat({ userId, organizationId: organization.id, source: 'internal' }, {
    model: HARNESS_MODEL,
    messages: [{ role: 'system', content: call.system }, { role: 'user', content: call.user.slice(0, userCap), ...(call.images?.length ? { images: call.images } : {}) }],
    accessMode: 'platform',
    routingPolicy: 'default',
    stream: false,
    temperature: 0.2,
    maxTokens: call.maxTokens,
    metadata: { product: 'deplai-build', stage: call.stage },
  });
  assertHarnessModel(result.model, result.fallback.count);
  if (result.finishReason !== 'stop' || !result.output.trim()) throw new Error('GLM 5.3 Flash did not finish the harness response.');
  return {
    output: result.output,
    usage: {
      inputTokens: result.usage.inputTokens,
      outputTokens: result.usage.outputTokens,
      cachedTokens: result.usage.cachedTokens,
    },
  };
}
