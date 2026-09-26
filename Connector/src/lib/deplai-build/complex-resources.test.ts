import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SUPPORTED_RESOURCE_KINDS,
  COMPLEX_RESOURCE_KINDS,
  validateResourceKind,
  assertComplexResourcePermitted,
  validateKafkaConfig,
  validateRabbitMQConfig,
  validateVectorConfig,
} from './resource-adapter';
import { resolveTierQuota } from './governance';

test('complex resource kinds: rabbitmq, kafka, search, and vector are valid', () => {
  for (const kind of COMPLEX_RESOURCE_KINDS) {
    assert.equal(validateResourceKind(kind), kind);
    assert.ok(SUPPORTED_RESOURCE_KINDS.includes(kind));
  }
});

test('complexity quota gate restricts complex resources on free tier without elevation', () => {
  const freeQuota = resolveTierQuota('free');
  const proQuota = resolveTierQuota('pro');
  const enterpriseQuota = resolveTierQuota('enterprise');

  // Free tier denies complex resources by default
  for (const kind of COMPLEX_RESOURCE_KINDS) {
    assert.throws(
      () => assertComplexResourcePermitted(kind, 'free', freeQuota),
      (err: any) => err.name === 'GovernanceError' && err.code === 'POLICY_DENIED'
    );
  }

  // Base resources on free tier are always permitted
  for (const kind of ['postgres', 'redis', 'mongodb', 's3'] as const) {
    assert.doesNotThrow(() => assertComplexResourcePermitted(kind, 'free', freeQuota));
  }

  // Pro and Enterprise tiers permit complex resources
  for (const kind of COMPLEX_RESOURCE_KINDS) {
    assert.doesNotThrow(() => assertComplexResourcePermitted(kind, 'pro', proQuota));
    assert.doesNotThrow(() => assertComplexResourcePermitted(kind, 'enterprise', enterpriseQuota));
  }

  // Free tier with elevated runtime_resources allows complex resources
  const elevatedFree = resolveTierQuota('free', { runtime_resources: 4 });
  assert.doesNotThrow(() => assertComplexResourcePermitted('kafka', 'free', elevatedFree));
});

test('kafka configuration validation enforces topic partitions and ports', () => {
  const valid = validateKafkaConfig({
    bootstrap_port: 9092,
    topics: [{ name: 'events.orders', partitions: 4, retention_bytes: 104857600 }],
    consumer_groups: ['order-processing-group'],
  });
  assert.equal(valid.bootstrap_port, 9092);
  assert.equal(valid.topics?.[0].partitions, 4);

  // Invalid partition count
  assert.throws(() => validateKafkaConfig({ topics: [{ name: 'bad', partitions: 0 }] }), /Invalid partitions/);
  assert.throws(() => validateKafkaConfig({ topics: [{ name: 'bad', partitions: 128 }] }), /Invalid partitions/);
  assert.throws(() => validateKafkaConfig({ bootstrap_port: 80 }), /between 1024 and 65535/);
});

test('rabbitmq configuration validation enforces exchanges and dead-letter settings', () => {
  const valid = validateRabbitMQConfig({
    port: 5672,
    vhost: '/preview',
    exchanges: [{ name: 'orders.topic', type: 'topic' }, { name: 'dlx', type: 'fanout' }],
    queues: [{ name: 'order-queue', durable: true, dead_letter_exchange: 'dlx' }],
  });
  assert.equal(valid.port, 5672);
  assert.equal(valid.vhost, '/preview');
  assert.equal(valid.queues?.[0].dead_letter_exchange, 'dlx');

  // Unsupported exchange type
  assert.throws(() => validateRabbitMQConfig({ exchanges: [{ name: 'bad', type: 'headers' as any }] }), /Unsupported exchange type/);
});

test('vector configuration validation enforces backends, dimensions, and metrics', () => {
  const pgvectorValid = validateVectorConfig({
    backend: 'pgvector',
    dimension: 1536,
    distance_metric: 'cosine',
    collections: ['document_embeddings'],
  });
  assert.equal(pgvectorValid.backend, 'pgvector');
  assert.equal(pgvectorValid.dimension, 1536);

  const standaloneValid = validateVectorConfig({
    backend: 'standalone',
    dimension: 384,
    distance_metric: 'l2',
  });
  assert.equal(standaloneValid.distance_metric, 'l2');

  assert.throws(() => validateVectorConfig({ backend: 'unknown' as any, dimension: 128, distance_metric: 'cosine' }), /Invalid vector backend/);
  assert.throws(() => validateVectorConfig({ backend: 'pgvector', dimension: 0, distance_metric: 'cosine' }), /between 1 and 8192/);
  assert.throws(() => validateVectorConfig({ backend: 'pgvector', dimension: 128, distance_metric: 'manhattan' as any }), /Invalid distance metric/);
});
