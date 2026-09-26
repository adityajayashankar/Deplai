import { clarify, type ClarifyingQuestion } from './assumption-policy';
import { parseInterview, type InterviewQuestion } from './product-interview';

export const HARNESS_MODEL = 'z-ai/glm-5.3-flash';

const QUESTION_SYSTEM = `You are the Deplai clarification harness. You do not write application code. Ask only the high-impact questions that are still unresolved. A specific request may need zero questions. Ask at most six. Each question needs a field, two to six options, and one recommendationId. Do not invent a brand, prices, regions, uptime, or hardware. Include an explicit placeholder option when demo data is possible. Do not ask the user to choose frameworks or databases. Return JSON only: {"understanding": string, "questions": [{"id","field","prompt","recommendationId","options":[{"id","label","detail"}]}]}.`;

const GUIDELINE_SYSTEM = `You are the Deplai design harness. From the confirmed product answers, write design guidelines for that application only. project_name must be the accepted customer brand from the decisions (or a clearly marked placeholder brand), never the Deplai platform name unless the user asked for Deplai. Return one JSON object with project_name, domain, app_type, design_archetype, theme, color_palette, typography, layout_and_navigation, scenes, image_urls, instructions_to_main_agent, and "UNIVERSAL GUIDELINES FOR MAIN AGENT". Scenes must be specific to this product. Do not copy an unrelated brand or landing page.`;

export type HarnessCall = { system: string; user: string };

export async function harnessQuestions(request: string, complete: (call: HarnessCall) => Promise<string>) {
  const local = clarify(request);
  try {
    const output = await complete({ system: QUESTION_SYSTEM, user: JSON.stringify({ request, unresolved: local.questions.map(question => question.field) }) });
    const parsed = parseInterview(output);
    return chooseQuestions(local, parsed);
  } catch {
    return local;
  }
}

function chooseQuestions(local: { understanding: string; questions: ClarifyingQuestion[] }, parsed: { understanding: string; questions: InterviewQuestion[] }) {
  if (!local.questions.length) return local;
  const covered = new Set(parsed.questions.map(question => question.field));
  const missing = local.questions.some(question => !covered.has(question.field));
  if (missing || parsed.questions.length === 0) return local;
  return { understanding: parsed.understanding, questions: parsed.questions };
}

export async function harnessGuidelines(input: { request: string; decisions: Array<{ question: string; answer: string }> }, complete: (call: HarnessCall) => Promise<string>) {
  const output = await complete({ system: GUIDELINE_SYSTEM, user: JSON.stringify(input) });
  return parseGuidelines(output);
}

export function parseGuidelines(modelOutput: string): Record<string, unknown> {
  const text = modelOutput.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { throw new Error('The model did not return design guidelines JSON.'); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Design guidelines must be an object.');
  const guidelines = parsed as Record<string, unknown>;
  for (const key of ['project_name', 'app_type', 'design_archetype', 'theme', 'color_palette', 'typography', 'layout_and_navigation', 'scenes', 'instructions_to_main_agent']) {
    if (guidelines[key] == null || guidelines[key] === '') throw new Error('Design guidelines are missing a required section.');
  }
  if (!Array.isArray(guidelines.scenes) || guidelines.scenes.length < 1 || guidelines.scenes.length > 12) throw new Error('Design guidelines need the scenes for this application.');
  if (typeof guidelines.project_name !== 'string' || typeof guidelines.design_archetype !== 'string') throw new Error('Design guidelines need a project name and archetype.');
  return guidelines;
}

export function assertHarnessModel(model: string, fallbackCount: number) {
  if (fallbackCount > 0 || model !== HARNESS_MODEL) throw new Error('The build harness requires GLM 5.3 Flash.');
}
