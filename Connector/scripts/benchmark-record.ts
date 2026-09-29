import { readFile, writeFile } from 'node:fs/promises';
import { benchmarkRecord, compareBenchmarks, readyGaps, type BenchmarkEvidence, type BenchmarkRecord } from '../src/lib/deplai-build/benchmark-record';

const REQUEST = 'Build a project management application for small software teams. Use Next.js for the frontend, FastAPI for the backend, PostgreSQL for persistence, and authentication with admin and member roles. Users should be able to create projects, create and assign tasks, change task status, filter tasks, and view a simple project dashboard. Make the UI responsive and production-quality.';

/**
 * npx tsx scripts/benchmark-record.ts <evidence.json> [--out record.json]
 * npx tsx scripts/benchmark-record.ts --compare <baseline-record.json> <candidate-record.json>
 */
async function main() {
  const args = process.argv.slice(2);
  if (args[0] === '--compare') {
    const [baseline, candidate] = await Promise.all(args.slice(1, 3).map(async file => JSON.parse(await readFile(file, 'utf8')) as BenchmarkRecord));
    console.log(JSON.stringify(compareBenchmarks(baseline, candidate), null, 2));
    return;
  }
  const evidence = JSON.parse(await readFile(args[0], 'utf8')) as BenchmarkEvidence & { traces?: Array<{ model?: string }> };
  const model = Array.isArray(evidence.traces) ? evidence.traces[0]?.model ?? 'unknown' : 'unknown';
  const record = benchmarkRecord(evidence, REQUEST, model);
  const out = args.indexOf('--out');
  if (out >= 0) await writeFile(args[out + 1], `${JSON.stringify(record, null, 2)}\n`, 'utf8');
  console.log(JSON.stringify({ executionId: record.executionId, status: record.status, headRevisionId: record.headRevisionId, totals: record.totals, readyGaps: readyGaps(record) }, null, 2));
}

void main();
