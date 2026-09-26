import { createMcpClient, type McpTool } from './mcp-client';

export const DEFAULT_TOOLS = ['read', 'grep', 'find', 'edit', 'shell', 'git_diff', 'runtime_status', 'tool_search'] as const;

const GROUPS: Record<string, string[]> = {
  documentation: ['docs.query'],
  github: ['github.contents', 'github.write'],
  supabase: ['supabase.query'],
  figma: ['figma.nodes'],
  browser: ['browser.navigate'],
  database: ['db.inspect'],
  queue: ['queue.inspect'],
  integration: ['stripe.webhook'],
};

export function createToolSession(input: { allowedTools: string[] }) {
  const mcp = createMcpClient({ servers: ['context7', 'github', 'supabase', 'figma'], allowedTools: input.allowedTools, secretReference: 'secret://integration/mcp', timeoutMs: 5000, maxResultBytes: 4000 });
  const active = new Set<string>(DEFAULT_TOOLS);
  const schemas = new Map<string, string>();
  return {
    search: (need: string) => {
      const text = need.toLowerCase();
      const group = /document|framework docs/.test(text) ? 'documentation' : /github/.test(text) ? 'github' : /supabase/.test(text) ? 'supabase' : /figma/.test(text) ? 'figma' : /browser/.test(text) ? 'browser' : /database|sql/.test(text) ? 'database' : /queue|worker/.test(text) ? 'queue' : /stripe|integration/.test(text) ? 'integration' : null;
      return group ? GROUPS[group].filter(name => input.allowedTools.includes(name)) : [];
    },
    activate: (name: string) => {
      if (!input.allowedTools.includes(name)) throw new Error('DENIED_BY_POLICY');
      const schema = mcp.schema(name);
      active.add(name);
      schemas.set(name, schema);
    },
    context: () => [...active].flatMap(name => schemas.has(name) ? [schemas.get(name)!] : []),
    metric: () => ({ activeTools: active.size, schemaBytes: [...schemas.values()].reduce((total, schema) => total + schema.length, 0) }),
  };
}

export type { McpTool };
