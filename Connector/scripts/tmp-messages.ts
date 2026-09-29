import { loadEnvConfig } from '@next/env';
import { closeDatabase } from './lib/stored-candidate';
loadEnvConfig(process.cwd(), true);
(async () => {
  const { query } = await import('../src/lib/db');
  const rows = await query<Array<{ sequence_no: number; kind: string; body: unknown }>>('SELECT * FROM agent_conversation_messages WHERE conversation_id = ? ORDER BY 1', [process.argv[2]]);
  for (const row of rows) console.log(JSON.stringify(row).slice(0, 3000));
  await closeDatabase();
})();
