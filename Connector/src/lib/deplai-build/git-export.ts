export type GitPlan = { action: 'push'; branch: string; force: false; remote: string; files: string[] };

export function planExport(input: { source: 'greenfield' | 'imported'; revision: string; branch: string; remote: string; files: Array<{ path: string; contents: string }>; upstreamRevision?: string; baseRevision?: string; force?: boolean; forceAuthorized?: boolean }) {
  if (input.force && input.forceAuthorized !== true) throw new Error('Force push requires an explicit authorized action');
  if (input.source === 'imported' && (input.branch === 'main' || input.branch === 'master')) throw new Error('Imported history on the default branch stays unchanged');
  const secret = input.files.find(file => /\.env$/.test(file.path) || /sk_live_|AKIA[0-9A-Z]{8,}|password\s*[:=]\s*\S+/i.test(file.contents));
  if (secret) throw new Error('Export cannot include a secret value');
  const diverged = input.source === 'imported' && input.upstreamRevision !== input.baseRevision;
  if (diverged) return { action: 'review-divergence' as const, branch: input.branch, remote: input.remote, files: [] as string[] };
  const files = input.files.map(file => file.path).filter(path => !path.endsWith('.env'));
  return { action: 'push' as const, branch: input.source === 'greenfield' ? input.branch : input.branch, force: false as const, remote: input.remote, files };
}
