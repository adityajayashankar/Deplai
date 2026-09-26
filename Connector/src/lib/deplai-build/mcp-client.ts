export type McpRisk = 'READ_ONLY' | 'WRITE' | 'DESTRUCTIVE' | 'EXTERNAL' | 'SECRET_RELATED';
export type McpTool = { server: string; name: string; risk: McpRisk; schema: string };
type Audit = { tool: string; status: 'ok' | 'DENIED_BY_POLICY' | 'TIMEOUT'; bytes: number };

const CATALOG: McpTool[] = [
  { server: 'context7', name: 'docs.query', risk: 'READ_ONLY', schema: '{"name":"docs.query","description":"Read framework documentation"}' },
  { server: 'github', name: 'github.contents', risk: 'READ_ONLY', schema: '{"name":"github.contents","description":"Read repository contents"}' },
  { server: 'github', name: 'github.write', risk: 'WRITE', schema: '{"name":"github.write","description":"Write repository contents"}' },
  { server: 'supabase', name: 'supabase.query', risk: 'READ_ONLY', schema: '{"name":"supabase.query","description":"Read a Supabase table"}' },
  { server: 'figma', name: 'figma.nodes', risk: 'READ_ONLY', schema: '{"name":"figma.nodes","description":"Read a Figma node"}' },
];

export function createMcpClient(input: { servers: string[]; allowedTools: string[]; secretReference: string; timeoutMs: number; maxResultBytes: number }) {
  if (!/^secret:\/\/(?:session|project|integration|deployment)\/[a-zA-Z0-9_-]{1,64}$/.test(input.secretReference)) throw new Error('MCP credentials require a secret reference');
  const cache = new Map<string, string>();
  const audit: Audit[] = [];
  const visible = () => CATALOG.filter(tool => input.servers.includes(tool.server));
  return {
    discover: () => visible().map(tool => ({ server: tool.server, name: tool.name, risk: tool.risk })),
    schema: (name: string) => {
      const tool = visible().find(item => item.name === name);
      if (!tool) throw new Error('MCP tool is not configured');
      if (!cache.has(name)) cache.set(name, tool.schema);
      return cache.get(name)!;
    },
    call: (name: string, body: string) => {
      const tool = visible().find(item => item.name === name);
      if (!tool || !input.allowedTools.includes(name)) {
        audit.push({ tool: name, status: 'DENIED_BY_POLICY', bytes: 0 });
        throw new Error('DENIED_BY_POLICY');
      }
      if (input.timeoutMs <= 0) {
        audit.push({ tool: name, status: 'TIMEOUT', bytes: 0 });
        throw new Error('TIMEOUT');
      }
      const result = body.replace(/\b(sk_live|sk_test|token|password)\s*[:=]\s*\S+/gi, '$1=[redacted]').slice(0, input.maxResultBytes);
      audit.push({ tool: name, status: 'ok', bytes: result.length });
      return { result, secretReference: input.secretReference };
    },
    audit: () => [...audit],
  };
}
