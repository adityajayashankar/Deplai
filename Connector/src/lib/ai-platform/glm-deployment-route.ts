/** True when the request must use the platform GLM 5.3 Flash deployment route. */
export function usesDeploymentGlmRoute(request: { model?: string; metadata?: { product?: unknown; stage?: unknown } }): boolean {
  const product = request.metadata?.product;
  const stage = String(request.metadata?.stage || '');
  if (product === 'uiux' && stage === 'editing') return true;
  if (product === 'deployment' && ['deployment_requirements', 'deployment_service_plan'].includes(stage)) return true;
  if (product !== 'deplai-build' || stage === 'repository_analysis') return false;
  if (stage === 'harness') return true;
  // Builder, critics, and other pipeline stages request Flash with product=deplai-build.
  return /(?:^|[/:])glm-5\.3-flash$/i.test(String(request.model || ''));
}
