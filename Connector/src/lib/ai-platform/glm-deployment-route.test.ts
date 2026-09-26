import test from 'node:test';
import assert from 'node:assert/strict';
import { usesDeploymentGlmRoute } from './glm-deployment-route';

test('deplai-build Flash stages use the deployment GLM route', () => {
  assert.equal(usesDeploymentGlmRoute({ model: 'z-ai/glm-5.3-flash', metadata: { product: 'deplai-build', stage: 'harness' } }), true);
  assert.equal(usesDeploymentGlmRoute({ model: 'z-ai/glm-5.3-flash', metadata: { product: 'deplai-build', stage: 'builder' } }), true);
  assert.equal(usesDeploymentGlmRoute({ model: 'z-ai/glm-5.3-flash', metadata: { product: 'deplai-build', stage: 'visual-critic' } }), true);
  assert.equal(usesDeploymentGlmRoute({ model: 'openrouter:z-ai/glm-5.3-flash', metadata: { product: 'deplai-build', stage: 'repair' } }), true);
});

test('repository analysis and agent GLM-5.3 do not use the Flash deployment route', () => {
  assert.equal(usesDeploymentGlmRoute({ model: 'z-ai/glm-5.3-flash', metadata: { product: 'deplai-build', stage: 'repository_analysis' } }), false);
  assert.equal(usesDeploymentGlmRoute({ model: 'z-ai/glm-5.3', metadata: { product: 'deplai-build', stage: 'agent_runtime' } }), false);
});

test('uiux editing and deployment planners use the deployment GLM route', () => {
  assert.equal(usesDeploymentGlmRoute({ metadata: { product: 'uiux', stage: 'editing' } }), true);
  assert.equal(usesDeploymentGlmRoute({ metadata: { product: 'deployment', stage: 'deployment_requirements' } }), true);
  assert.equal(usesDeploymentGlmRoute({ metadata: { product: 'deployment', stage: 'other' } }), false);
});
