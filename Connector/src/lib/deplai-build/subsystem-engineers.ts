import { validateArtifact } from './artifacts';
import type { ArchitectureArtifact, RuntimeArtifact } from './architect';
import type { ProductArtifact } from './product-analyst';

export function implementSubsystems(input: { product: ProductArtifact; architecture: ArchitectureArtifact; runtime: RuntimeArtifact }) {
  const components = input.architecture.components;
  const files: Array<{ path: string; contents: string }> = [];
  const resources = [...input.runtime.resources];
  const services = [...input.runtime.services];
  if (components.queue.selected || components.workers.selected) {
    const technology = components.queue.technology ?? 'BullMQ';
    files.push({ path: 'apps/worker/worker.ts', contents: workerSource(technology) });
    if (!resources.some(resource => resource.id === 'jobs')) resources.push({ id: 'jobs', type: 'queue', technology, dependencies: [], secret_references: [] });
    if (!services.some(service => service.id === 'worker')) services.push(workerService(technology));
  }
  if (components.realtime.selected) {
    const mode = /sse/i.test(components.realtime.technology ?? '') ? 'sse' : 'websocket';
    files.push({ path: 'apps/realtime/socket.ts', contents: `export const mode = ${JSON.stringify(mode)};\nexport function subscribe(session){ if (!session) return { status: 401 }; return { reconnect: true, disconnect: true, limit: 20 }; }\n` });
  }
  if (components.storage.selected) {
    files.push({ path: 'apps/storage/storage.ts', contents: 'export const endpoint = process.env.PREVIEW_S3_ENDPOINT;\nexport function upload(session, bytes){ if (!session) return { status: 401 }; if (bytes.length > 1000000) return { status: 413 }; return { status: 201 }; }\n' });
    if (!resources.some(resource => resource.id === 'files')) resources.push({ id: 'files', type: 'object-storage', technology: 'S3-compatible', dependencies: [], secret_references: ['secret://session/storage'] });
  }
  if (components.search.selected) {
    files.push({ path: 'apps/search/search.ts', contents: `export const engine = ${JSON.stringify(components.search.technology)};\n` });
    resources.push({ id: 'search', type: 'search', technology: components.search.technology ?? 'search', dependencies: [], secret_references: [] });
  }
  if (components.ai.selected) {
    const technology = components.ai.technology ?? 'Model API';
    if (/langgraph|multi-agent/i.test(technology) && !/agent/i.test(JSON.stringify(input.product))) throw new Error('AI specialist will not add a multi-agent framework');
    files.push({ path: 'apps/ai/model.ts', contents: `export const approach = ${JSON.stringify(/rag|vector/i.test(technology) ? 'retrieval' : 'model-api')};\nexport function complete(session, input){ if (!session) return { status: 401 }; return { model: true, input }; }\n` });
  }
  if (!components.search.selected && files.some(file => file.path.startsWith('apps/search/'))) throw new Error('Search was not approved');
  const runtime = validateArtifact('runtime.yaml', { ...input.runtime, services, resources });
  const declared = new Set([...runtime.services.map(service => service.id), ...runtime.resources.map(resource => resource.id)]);
  if (files.some(file => file.path.startsWith('apps/worker/')) && !declared.has('worker')) throw new Error('runtime.yaml is missing the worker');
  if (files.some(file => file.path.startsWith('apps/storage/')) && !declared.has('files')) throw new Error('runtime.yaml is missing object storage');
  return { files, runtime };
}

export function refuseUnselectedSearch() {
  throw new Error('Search engineer is not instantiated unless architecture selects search');
}

function workerSource(technology: string) {
  if (/kafka/i.test(technology)) return 'export const topic = "events";\nexport const partitions = 3;\nexport const consumerGroup = "reports";\nexport function key(event){ return event.key }\nexport const retention = "7d";\nexport function shutdown(){ return true }\n';
  if (/rabbit/i.test(technology)) return 'export const exchange = "reports";\nexport const routingKey = "report.requested";\nexport function ack(message){ return message }\nexport function shutdown(){ return true }\n';
  return 'export const queue = "reports";\nexport const attempts = 3;\nexport const backoff = "exponential";\nexport const concurrency = 2;\nexport const deadLetter = "reports-failed";\nexport function idempotencyKey(job){ return job.id }\nexport function shutdown(){ return true }\n';
}

function workerService(technology: string) {
  return { id: 'worker', type: 'worker' as const, framework: technology, directory: 'apps/worker', install: null, dev: null, build: null, production: null, port: null, public: false, dependencies: ['jobs'], health_check: null, required_environment_keys: [], secret_references: [] };
}
