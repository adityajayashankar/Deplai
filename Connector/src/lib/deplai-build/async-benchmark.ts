import { designArchitecture } from './architect';
import { draftProduct } from './product-analyst';

const prompt = 'Build a reporting platform where users upload large CSV files and receive generated reports asynchronously.';

export function runAsyncBenchmark(request = prompt) {
  const product = draftProduct(request);
  const designed = designArchitecture({ product, policy: 'FREE_GREENFIELD', previewCapabilities: ['next', 'postgres', 'bullmq', 'kafka', 's3', 'websocket'] });
  const components = designed.architecture.components;
  const required = ['frontend', 'backend', 'database', 'storage', 'queue', 'workers'] as const;
  const missing = required.filter(name => !components[name].selected);
  const technologies = Object.fromEntries(required.map(name => [name, components[name].technology]));
  if (missing.length) return { justified: false, missing, technologies, workflow: null, cases: [] as Array<{ name: string; status: string }> };
  const cases = [
    runCase('completed report', { csv: 'name,amount\na,1', restart: false, fail: false, duplicate: false, file: true, queue: true, reset: false }),
    runCase('invalid CSV', { csv: 'not,a,table', restart: false, fail: false, duplicate: false, file: true, queue: true, reset: false }),
    runCase('worker restart', { csv: 'name,amount\na,1', restart: true, fail: false, duplicate: false, file: true, queue: true, reset: false }),
    runCase('failed job', { csv: 'name,amount\na,1', restart: false, fail: true, duplicate: false, file: true, queue: true, reset: false }),
    runCase('duplicate submission', { csv: 'name,amount\na,1', restart: false, fail: false, duplicate: true, file: true, queue: true, reset: false }),
    runCase('missing file', { csv: 'name,amount\na,1', restart: false, fail: false, duplicate: false, file: false, queue: true, reset: false }),
    runCase('queue recovered', { csv: 'name,amount\na,1', restart: false, fail: false, duplicate: false, file: true, queue: false, reset: false }),
    runCase('preview reset', { csv: 'name,amount\na,1', restart: false, fail: false, duplicate: false, file: true, queue: true, reset: true }),
  ];
  return { justified: true, missing, technologies, workflow: cases[0].steps, cases };
}

function runCase(name: string, input: { csv: string; restart: boolean; fail: boolean; duplicate: boolean; file: boolean; queue: boolean; reset: boolean }) {
  const steps: string[] = [];
  const valid = input.csv.startsWith('name,amount');
  steps.push('authenticate');
  if (!valid) return { name, status: 'rejected', steps: [...steps, 'reject invalid csv'], jobs: 0 };
  steps.push('upload');
  if (!input.file) return { name, status: 'missing-file', steps: [...steps, 'stored file missing'], jobs: 0 };
  steps.push('store', 'create job');
  if (!input.queue) steps.push('queue unavailable', 'queue recovered');
  steps.push('enqueue');
  if (input.restart) steps.push('worker restart', 'resume job');
  if (input.fail) return { name, status: 'retry', steps: [...steps, 'job failed', 'retry'], jobs: 1 };
  steps.push('persist progress', 'create artifact', 'show completion', 'download');
  if (input.reset) return { name, status: 'reset', steps: [...steps, 'preview reset'], jobs: 0 };
  return { name, status: input.duplicate ? 'idempotent' : 'completed', steps, jobs: 1 };
}
