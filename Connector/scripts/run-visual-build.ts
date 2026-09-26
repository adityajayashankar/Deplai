import { loadEnvConfig } from '@next/env';
import { clarify } from '../src/lib/deplai-build/assumption-policy';
import { HARNESS_MODEL } from '../src/lib/deplai-build/build-harness';
import { runBuildPipeline, type StageCall } from '../src/lib/deplai-build/build-pipeline';
import { closePreviewRuntime, executionShots } from '../src/lib/deplai-build/preview-browser';
import { acceptInterview } from '../src/lib/deplai-build/product-interview';

loadEnvConfig(process.cwd(), true, console, true);

const key = process.env.OPENROUTER_API_KEY?.trim();
if (!key) {
  console.error('OPENROUTER_API_KEY is not set, so the live model build did not run.');
  process.exit(1);
}

const request = 'Build a website for hosting services. UI only.';
const userId = 'visual-live';
const guidelines = {
  project_name: 'Northstar Hosting',
  app_type: 'hosting',
  design_archetype: 'Clean corporate',
  theme: 'Paper',
  color_palette: {},
  typography: {},
  layout_and_navigation: {},
  scenes: [{ id: 'plans', title: 'Plans' }],
  instructions_to_main_agent: ['Stay on the hosting offer.'],
};

async function complete(call: StageCall) {
  const content = call.images?.length
    ? [
      { type: 'text', text: call.user },
      ...call.images.map(image => ({ type: 'image_url', image_url: { url: `data:${image.mediaType};base64,${image.base64}` } })),
    ]
    : call.user;
  console.log(`stage ${call.stage} started images=${call.images?.length ?? 0}`);
  const response = await fetch('https://openrouter.ai/api/v1/chat/completions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: HARNESS_MODEL,
      messages: [{ role: 'system', content: call.system }, { role: 'user', content }],
      temperature: 0.2,
      max_tokens: Math.min(call.maxTokens, call.stage === 'builder' || call.stage === 'repair' ? 8192 : 4096),
      reasoning: { max_tokens: 512 },
    }),
  });
  const body = await response.json() as { choices?: Array<{ finish_reason?: string; message?: { content?: string } }>; error?: { message?: string }; usage?: { prompt_tokens?: number; completion_tokens?: number } };
  if (!response.ok) {
    const message = body.error?.message || `Model request failed (${response.status}).`;
    console.error(`stage ${call.stage} failed: ${message.slice(0, 240)}`);
    throw new Error(message);
  }
  const output = body.choices?.[0]?.message?.content ?? '';
  if (!output.trim()) {
    console.error(`stage ${call.stage} empty finish=${body.choices?.[0]?.finish_reason ?? 'none'}`);
    throw new Error('The model returned an empty response.');
  }
  console.log(`stage ${call.stage} images=${call.images?.length ?? 0} chars=${output.length}`);
  return { output, usage: { inputTokens: body.usage?.prompt_tokens ?? 0, outputTokens: body.usage?.completion_tokens ?? 0, cachedTokens: 0 } };
}

async function main() {
  const draft = clarify(request);
  const interview = acceptInterview(userId, request, JSON.stringify(draft));
  const answers = interview.questions.map(question => ({
    questionId: question.id,
    choice: question.field === 'brand' || question.field === 'content' ? 'placeholder' : question.recommendationId,
  }));
  const delivered = await runBuildPipeline({ userId, interviewId: interview.id, answers, guidelines, conversationId: 'conv-visual-live', complete });
  const shots = executionShots(delivered.diagnostics.executionId);
  console.log(JSON.stringify({
    status: delivered.status,
    executionId: delivered.diagnostics.executionId,
    conversationId: 'conv-visual-live',
    buildSpecId: delivered.diagnostics.buildSpecId,
    buildSpecVersion: delivered.preview.buildSpecVersion,
    visualEvidence: delivered.diagnostics.visualEvidence,
    repairCount: delivered.diagnostics.repairCount,
    events: delivered.diagnostics.events,
    stages: delivered.diagnostics.stageUsage.map(stage => ({ stage: stage.stage, calls: stage.calls, validation: stage.validation })),
    screenshots: shots.map(shot => ({ viewport: shot.viewport, route: shot.route, width: shot.width, height: shot.height, bytes: shot.byteLength, sha256: shot.sha256, executionId: shot.executionId })),
  }, null, 2));
  await closePreviewRuntime();
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : 'The live visual build failed.';
  console.error(message.slice(0, 500));
  return closePreviewRuntime().finally(() => process.exit(1));
});
