import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SUPPORTED_RESOURCE_KINDS,
  WORKER_STATES,
  QUEUE_TYPES,
  validateResourceKind,
  validateWorkerDescriptor,
  validateSchedulerDescriptor,
  type PreviewResourceAdapter,
  type ResourceContext,
} from './resource-adapter';
import type { BuildScope } from './contracts';

const scope: BuildScope = {
  owner_user_id: 'user-1',
  organization_id: 'org-1',
  project_id: 'proj-1',
  session_id: 'sess-1',
};

test('resource kinds: postgres, redis, mongodb, and s3 are supported', () => {
  for (const kind of ['postgres', 'redis', 'mongodb', 's3'] as const) {
    assert.equal(validateResourceKind(kind), kind);
  }
  assert.throws(() => validateResourceKind('couchdb'), /Unsupported resource kind/);
  assert.throws(() => validateResourceKind('unknown'), /Unsupported resource kind/);
});

test('worker descriptor validation enforces safe commands, revisions, and queue types', () => {
  const valid = validateWorkerDescriptor({
    id: 'worker-bullmq-1',
    command: ['node', 'worker.js'],
    revision: 'a'.repeat(40),
    queue_type: 'bullmq',
    directory: 'workers',
  });
  assert.equal(valid.id, 'worker-bullmq-1');
  assert.equal(valid.queue_type, 'bullmq');

  // Celery queue
  const celery = validateWorkerDescriptor({
    id: 'worker-celery-1',
    command: ['celery', '-A', 'tasks', 'worker'],
    revision: 'b'.repeat(64),
    queue_type: 'celery',
  });
  assert.equal(celery.queue_type, 'celery');

  // Invalid command or injection
  assert.throws(() => validateWorkerDescriptor({ id: 'bad', command: [], revision: 'a'.repeat(40) }), /non-empty/);
  assert.throws(() => validateWorkerDescriptor({ id: 'bad', command: ['node\nmalicious'], revision: 'a'.repeat(40) }), /safe/);
  assert.throws(() => validateWorkerDescriptor({ id: 'bad', command: ['node'], revision: 'invalid-sha' }), /exact SHA/);
  assert.throws(() => validateWorkerDescriptor({ id: 'bad', command: ['node'], revision: 'a'.repeat(40), queue_type: 'unsupported' as any }), /Invalid queue type/);
});

test('scheduler descriptor validation enforces schedule string and commands', () => {
  const valid = validateSchedulerDescriptor({
    id: 'cron-cleanup',
    schedule: '0 * * * *',
    command: ['python', 'cleanup.py'],
    interval_seconds: 3600,
  });
  assert.equal(valid.id, 'cron-cleanup');
  assert.equal(valid.schedule, '0 * * * *');

  assert.throws(() => validateSchedulerDescriptor({ id: 'bad', schedule: '', command: ['ls'] }), /non-empty/);
  assert.throws(() => validateSchedulerDescriptor({ id: 'bad', schedule: 'daily', command: [] }), /non-empty/);
});

test('mock PreviewResourceAdapter conforms to the standardized lifecycle contract', async () => {
  class MockRedisAdapter implements PreviewResourceAdapter {
    readonly kind = 'redis' as const;
    private state: 'STOPPED' | 'RUNNING' | 'DESTROYED' = 'STOPPED';

    validateConfig(config: Record<string, unknown>) {
      const port = Number(config.port) || 6379;
      return { port };
    }

    async provision(context: ResourceContext) {
      this.state = 'RUNNING';
      return { kind: this.kind, status: 'PROVISIONED' as const, host: '127.0.0.1', port: 6379 };
    }

    async healthCheck(context: ResourceContext) {
      return this.state === 'RUNNING';
    }

    connectionEnvironment(context: ResourceContext) {
      return { REDIS_URL: 'redis://127.0.0.1:6379' };
    }

    metricsStatus(context: ResourceContext) {
      return { state: this.state, keys_count: 0 };
    }

    async reset(context: ResourceContext) {
      return true;
    }

    async stop(context: ResourceContext) {
      this.state = 'STOPPED';
      return true;
    }

    async destroy(context: ResourceContext) {
      this.state = 'DESTROYED';
      return true;
    }
  }

  const adapter = new MockRedisAdapter();
  const ctx: ResourceContext = { scope, preview_id: 'prev-1', config: { port: 6379 } };

  assert.equal(await adapter.healthCheck(ctx), false);
  const provisionResult = await adapter.provision(ctx);
  assert.equal(provisionResult.kind, 'redis');
  assert.equal(provisionResult.status, 'PROVISIONED');
  assert.equal(await adapter.healthCheck(ctx), true);

  const env = adapter.connectionEnvironment(ctx);
  assert.equal(env.REDIS_URL, 'redis://127.0.0.1:6379');

  assert.equal(await adapter.reset(ctx), true);
  assert.equal(await adapter.stop(ctx), true);
  assert.equal(await adapter.healthCheck(ctx), false);
  assert.equal(await adapter.destroy(ctx), true);
});
