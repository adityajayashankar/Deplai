import { assertIdentifier, type BuildScope } from './contracts';
import { GovernanceError, type QuotaLimits, type UserTier } from './governance';

export const BASE_RESOURCE_KINDS = ['postgres', 'redis', 'mongodb', 's3'] as const;
export const COMPLEX_RESOURCE_KINDS = ['rabbitmq', 'kafka', 'search', 'vector'] as const;
export const SUPPORTED_RESOURCE_KINDS = [...BASE_RESOURCE_KINDS, ...COMPLEX_RESOURCE_KINDS] as const;

export type SupportedResourceKind = typeof SUPPORTED_RESOURCE_KINDS[number];
export type ComplexResourceKind = typeof COMPLEX_RESOURCE_KINDS[number];

export const WORKER_STATES = ['STARTING', 'RUNNING', 'STOPPED', 'CRASHED', 'RESTARTING', 'BLOCKED'] as const;
export type WorkerState = typeof WORKER_STATES[number];

export const QUEUE_TYPES = ['bullmq', 'celery', 'custom'] as const;
export type QueueType = typeof QUEUE_TYPES[number];

export interface ResourceContext {
  scope: BuildScope;
  preview_id: string;
  config: Record<string, unknown>;
}

export interface ResourceProvisionResult {
  kind: SupportedResourceKind;
  status: 'PROVISIONED';
  host: string;
  port?: number;
  database?: string;
  bucket?: string;
  bootstrap_servers?: string;
  endpoint_url?: string;
}

export interface PreviewResourceAdapter {
  readonly kind: SupportedResourceKind;
  validateConfig(config: Record<string, unknown>): Record<string, unknown>;
  provision(context: ResourceContext): Promise<ResourceProvisionResult>;
  healthCheck(context: ResourceContext): Promise<boolean>;
  connectionEnvironment(context: ResourceContext): Record<string, string>;
  metricsStatus(context: ResourceContext): Record<string, unknown>;
  reset(context: ResourceContext): Promise<boolean>;
  stop(context: ResourceContext): Promise<boolean>;
  destroy(context: ResourceContext): Promise<boolean>;
}

export interface KafkaTopicConfig {
  name: string;
  partitions?: number;
  replication_factor?: number;
  retention_bytes?: number;
}

export interface KafkaConfig {
  topics?: readonly KafkaTopicConfig[];
  consumer_groups?: readonly string[];
  bootstrap_port?: number;
}

export interface KafkaMetrics {
  brokers_count: number;
  topics_count: number;
  partitions_count: number;
  active_consumer_groups: number;
  total_messages: number;
  consumer_lag: Record<string, number>;
}

export interface RabbitMQQueueConfig {
  name: string;
  durable?: boolean;
  dead_letter_exchange?: string;
}

export interface RabbitMQConfig {
  vhost?: string;
  queues?: readonly RabbitMQQueueConfig[];
  exchanges?: readonly { name: string; type: 'direct' | 'fanout' | 'topic' }[];
  port?: number;
}

export interface RabbitMQMetrics {
  queues_count: number;
  pending_messages: number;
  active_consumers: number;
  acknowledged_count: number;
  dead_lettered_count: number;
}

export interface SearchConfig {
  port?: number;
  indexes?: readonly { name: string; primary_key?: string }[];
}

export interface SearchMetrics {
  indexes_count: number;
  documents_count: number;
}

export interface VectorConfig {
  backend: 'pgvector' | 'standalone';
  dimension: number;
  distance_metric: 'cosine' | 'l2' | 'ip';
  collections?: readonly string[];
}

export interface VectorMetrics {
  backend: string;
  collections_count: number;
  vectors_count: number;
  dimension: number;
  distance_metric: string;
}

export interface WorkerDescriptor {
  id: string;
  command: readonly string[];
  revision: string;
  queue_type?: QueueType;
  directory?: string;
  environment_keys?: readonly string[];
}

export interface SchedulerDescriptor {
  id: string;
  schedule: string;
  command: readonly string[];
  directory?: string;
  interval_seconds?: number;
}

export function validateResourceKind(kind: string): SupportedResourceKind {
  if (!SUPPORTED_RESOURCE_KINDS.includes(kind as SupportedResourceKind)) {
    throw new Error(`Unsupported resource kind: ${kind}. Must be one of ${SUPPORTED_RESOURCE_KINDS.join(', ')}`);
  }
  return kind as SupportedResourceKind;
}

export function assertComplexResourcePermitted(
  kind: SupportedResourceKind,
  tier: UserTier,
  quota?: QuotaLimits
): void {
  if (COMPLEX_RESOURCE_KINDS.includes(kind as ComplexResourceKind)) {
    if (tier === 'free' && (!quota || quota.runtime_resources <= 2)) {
      throw new GovernanceError(
        'POLICY_DENIED',
        `Complex resource '${kind}' is not permitted on the free tier without elevated quota overrides.`
      );
    }
  }
}

function assertResourceIdentifier(value: string): void {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/.test(value)) {
    throw new Error('Invalid resource identifier');
  }
}

export function validateKafkaConfig(config: KafkaConfig): KafkaConfig {
  if (!config || typeof config !== 'object') throw new Error('Invalid Kafka config');
  if (config.bootstrap_port !== undefined) {
    if (typeof config.bootstrap_port !== 'number' || config.bootstrap_port < 1024 || config.bootstrap_port > 65535) {
      throw new Error('Kafka bootstrap_port must be between 1024 and 65535');
    }
  }
  if (config.topics) {
    for (const topic of config.topics) {
      assertResourceIdentifier(topic.name);
      if (topic.partitions !== undefined && (typeof topic.partitions !== 'number' || topic.partitions < 1 || topic.partitions > 64)) {
        throw new Error(`Invalid partitions for topic ${topic.name}`);
      }
    }
  }
  if (config.consumer_groups) {
    for (const group of config.consumer_groups) {
      assertResourceIdentifier(group);
    }
  }
  return { ...config };
}

export function validateRabbitMQConfig(config: RabbitMQConfig): RabbitMQConfig {
  if (!config || typeof config !== 'object') throw new Error('Invalid RabbitMQ config');
  if (config.port !== undefined) {
    if (typeof config.port !== 'number' || config.port < 1024 || config.port > 65535) {
      throw new Error('RabbitMQ port must be between 1024 and 65535');
    }
  }
  if (config.vhost !== undefined) {
    if (typeof config.vhost !== 'string' || !/^[a-zA-Z0-9_/.-]{1,64}$/.test(config.vhost)) {
      throw new Error('Invalid RabbitMQ vhost');
    }
  }
  if (config.queues) {
    for (const queue of config.queues) {
      assertResourceIdentifier(queue.name);
      if (queue.dead_letter_exchange !== undefined) {
        assertResourceIdentifier(queue.dead_letter_exchange);
      }
    }
  }
  if (config.exchanges) {
    for (const ex of config.exchanges) {
      assertResourceIdentifier(ex.name);
      if (!['direct', 'fanout', 'topic'].includes(ex.type)) {
        throw new Error(`Unsupported exchange type: ${ex.type}`);
      }
    }
  }
  return { ...config };
}

export function validateVectorConfig(config: VectorConfig): VectorConfig {
  if (!config || typeof config !== 'object') throw new Error('Invalid Vector config');
  if (!['pgvector', 'standalone'].includes(config.backend)) {
    throw new Error(`Invalid vector backend: ${config.backend}`);
  }
  if (typeof config.dimension !== 'number' || config.dimension < 1 || config.dimension > 8192) {
    throw new Error('Vector dimension must be between 1 and 8192');
  }
  if (!['cosine', 'l2', 'ip'].includes(config.distance_metric)) {
    throw new Error(`Invalid distance metric: ${config.distance_metric}`);
  }
  if (config.collections) {
    for (const col of config.collections) {
      assertIdentifier(col);
    }
  }
  return { ...config };
}

export function validateWorkerDescriptor(worker: WorkerDescriptor): WorkerDescriptor {
  if (!worker || typeof worker !== 'object') throw new Error('Invalid worker descriptor');
  assertIdentifier(worker.id);
  if (!Array.isArray(worker.command) || worker.command.length === 0) throw new Error('Worker command must be non-empty list');
  for (const arg of worker.command) {
    if (typeof arg !== 'string' || !arg || arg.includes('\0') || arg.includes('\n') || arg.length > 2048) {
      throw new Error('Worker command arguments must be non-empty safe strings');
    }
  }
  if (!worker.revision || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(worker.revision)) {
    throw new Error('Worker revision must be exact SHA');
  }
  if (worker.queue_type && !QUEUE_TYPES.includes(worker.queue_type)) {
    throw new Error(`Invalid queue type: ${worker.queue_type}`);
  }
  return { ...worker };
}

export function validateSchedulerDescriptor(scheduler: SchedulerDescriptor): SchedulerDescriptor {
  if (!scheduler || typeof scheduler !== 'object') throw new Error('Invalid scheduler descriptor');
  assertIdentifier(scheduler.id);
  if (typeof scheduler.schedule !== 'string' || !scheduler.schedule.trim()) throw new Error('Scheduler schedule must be a non-empty string');
  if (!Array.isArray(scheduler.command) || scheduler.command.length === 0) throw new Error('Scheduler command must be non-empty list');
  for (const arg of scheduler.command) {
    if (typeof arg !== 'string' || !arg || arg.includes('\0') || arg.includes('\n') || arg.length > 2048) {
      throw new Error('Scheduler command arguments must be non-empty safe strings');
    }
  }
  return { ...scheduler };
}
