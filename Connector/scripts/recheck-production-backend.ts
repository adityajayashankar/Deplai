import { runPostgresApi } from '../src/lib/deplai-build/verification-runners';

async function main(): Promise<void> {
  const root = process.argv[2];
  if (!root) throw new Error('Pass the local failed candidate directory.');
  const result = await runPostgresApi(root, 'apps/api', 'database/schema.sql', new AbortController().signal);
  console.log(JSON.stringify(result));
  if (!result.ok) process.exitCode = 1;
}

void main();
