import { loadEnvConfig } from '@next/env';
import { closeDatabase } from './lib/stored-candidate';

loadEnvConfig(process.cwd(), true);

async function main() {
  const [executionId, pattern = 'repair'] = process.argv.slice(2);
  const { query } = await import('../src/lib/db');
  const rows = await query<Array<Record<string, unknown>>>('SELECT * FROM agent_executions WHERE id = ?', [executionId]);
  const row = rows[0];
  if (!row) { console.log('not found'); await closeDatabase(); return; }
  const re = new RegExp(pattern, 'i');
  const seen = new Set<string>();
  const walk = (value: unknown, at: string) => {
    if (value && typeof value === 'object') {
      for (const [key, child] of Object.entries(value)) walk(child, `${at}.${key}`);
      return;
    }
    if (typeof value !== 'string') return;
    if (value.startsWith('{') || value.startsWith('[')) {
      try { walk(JSON.parse(value), at); return; } catch { /* plain text */ }
    }
    if (!re.test(value) && !re.test(at)) return;
    const text = value.slice(0, 2500);
    if (seen.has(text)) return;
    seen.add(text);
    console.log(`${at}: ${text}\n`);
  };
  walk(row, '$');
  await closeDatabase();
}

void main();
