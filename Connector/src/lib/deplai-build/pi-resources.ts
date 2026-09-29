import type { ResourceLoader } from '@earendil-works/pi-coding-agent';

type PiCoding = { coding: typeof import('@earendil-works/pi-coding-agent') };

/** Only the task's required skills, never listed for model invocation, and no extensions, prompts, themes, or AGENTS files. */
export async function piResourceLoader(pi: PiCoding, skills: readonly string[], systemPrompt: string): Promise<ResourceLoader> {
  const extensions = { extensions: [], errors: [], runtime: pi.coding.createExtensionRuntime() };
  const required = skills.map(id => ({
    name: id,
    description: `Deplai ${id} skill. Its bounded guidance is already in the task envelope.`,
    filePath: `deplai-skill://${id}/SKILL.md`,
    baseDir: `deplai-skill://${id}`,
    sourceInfo: pi.coding.createSyntheticSourceInfo(`deplai-skill://${id}/SKILL.md`, { source: 'deplai', scope: 'temporary' }),
    disableModelInvocation: true,
  }));
  return {
    getExtensions: () => extensions as never,
    getSkills: () => ({ skills: required, diagnostics: [] }),
    getPrompts: () => ({ prompts: [], diagnostics: [] }),
    getThemes: () => ({ themes: [], diagnostics: [] }),
    getAgentsFiles: () => ({ agentsFiles: [] }),
    getSystemPrompt: () => systemPrompt,
    getSystemPromptSource: () => undefined,
    getAppendSystemPrompt: () => [],
    getAppendSystemPromptSources: () => [],
    extendResources: () => undefined,
    reload: async () => undefined,
  };
}
