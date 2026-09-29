/** One versioned, maintained prompt layer. Changing `text` requires a `version` bump so benchmarks stay attributable. */
export type PromptLayer = {
  id: string;
  version: number;
  text: string;
};

export function layer(id: string, version: number, lines: string[]): PromptLayer {
  return Object.freeze({ id, version, text: lines.join('\n').trim() });
}
