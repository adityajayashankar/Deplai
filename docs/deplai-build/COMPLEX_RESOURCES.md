# Complex Preview Resources — Architecture Guide

> Phase 8 of the Deplai Build Master Plan

## Overview

Phase 8 extends the preview runtime to support complex, distributed, and
AI-oriented architectures. These resources remain strictly **opt-in**: they are
provisioned only when declared in `runtime.yaml` and subject to a deterministic
**complexity quota gate** that verifies tier entitlement before launch.

---

## Supported Complex Resource Kinds

| Kind       | Adapter                | Environment Variables               | Default Port |
|------------|------------------------|--------------------------------------|-------------|
| `kafka`    | `kafka_adapter.py`     | `KAFKA_BOOTSTRAP_SERVERS`, `KAFKA_BROKERS` | 9092        |
| `rabbitmq` | `rabbitmq_adapter.py`  | `RABBITMQ_URL`, `RABBITMQ_HOST`, `RABBITMQ_PORT`, `RABBITMQ_VHOST` | 5672        |
| `search`   | `search_adapter.py`    | `SEARCH_URL`, `SEARCH_HOST`, `SEARCH_PORT`, `SEARCH_API_KEY` | 7700        |
| `vector`   | `vector_adapter.py`    | `VECTOR_STORE_URL`, `VECTOR_STORE_HOST`, `VECTOR_STORE_PORT`, `PGVECTOR_ENABLED` | 6333        |

All four implement the `PreviewResourceAdapter` contract (uniform lifecycle:
`validate_config`, `provision`, `health_check`, `connection_environment`,
`metrics_status`, `reset`, `stop`, `destroy`).

---

## Complexity Quota Gate

Complex resources consume additional compute/memory and are restricted by tier:

| Tier         | Complex Resources Allowed |
|--------------|--------------------------|
| `free`       | ❌ Denied by default (unless `runtime_resources >= 3` via quota override) |
| `pro`        | ✅ Permitted |
| `enterprise` | ✅ Permitted |

The gate is enforced deterministically by `assertComplexResourcePermitted()` in
[`resource-adapter.ts`](../../Connector/src/lib/deplai-build/resource-adapter.ts)
before any provisioning occurs. Denial returns a `POLICY_DENIED` governance
error with an actionable explanation.

---

## Kafka

### Architecture
True distributed event-streaming semantics, not a simple FIFO queue:

- **Topics** with configurable partition count (1–64) and retention
- **Producer** with deterministic key-based partitioning (MD5 hash mod partitions)
- **Consumer Groups** with independent per-partition offsets
- **Consumer Lag** = `highwater_mark - committed_offset` per partition
- **Consumer Restart** preserves committed offsets (no message loss/duplication)

### Operations
| Operation | Method |
|-----------|--------|
| Create topic | `create_topic(name, partitions, retention_bytes)` |
| Produce message | `produce(topic, key, value, partition?)` |
| Register consumer | `register_consumer(group_id, consumer_id)` |
| Poll messages | `poll(group_id, topic, max_records)` |
| Commit offset | `commit(group_id, topic, partition, offset)` |
| Calculate lag | `calculate_lag(group_id, topic)` |
| Restart consumer | `restart_consumer(group_id, old_id, new_id)` |

---

## RabbitMQ

### Architecture
Full AMQP message broker semantics:

- **Exchanges**: `direct`, `topic`, `fanout` (default exchange always present)
- **Queues** with optional durability
- **Bindings** with routing keys
- **Dead-Letter Exchanges** (`x-dead-letter-exchange`)
- **Topic Matching** with `*` (single word) and `#` (multi-word) wildcards

### Operations
| Operation | Method |
|-----------|--------|
| Declare exchange | `declare_exchange(name, type)` |
| Declare queue | `declare_queue(name, durable, dead_letter_exchange)` |
| Bind queue | `bind_queue(queue_name, exchange_name, routing_key)` |
| Publish message | `publish(exchange, routing_key, body)` |
| Consume messages | `consume(queue_name, count)` |
| Acknowledge | `acknowledge(queue_name, delivery_tag)` |
| Reject / dead-letter | `reject(queue_name, delivery_tag, requeue, message)` |

---

## Search Engine

### Architecture
Local search index management with Meilisearch-compatible semantics:

- **Indexes** with configurable primary key, searchable/filterable attributes
- **Document CRUD**: add, update, delete
- **Full-text search** with case-insensitive matching across searchable attributes
- **Attribute filtering** with exact match and list-in operators

### Operations
| Operation | Method |
|-----------|--------|
| Create index | `create_index(name, primary_key, searchable, filterable)` |
| Add documents | `add_documents(index_name, documents)` |
| Delete document | `delete_document(index_name, doc_id)` |
| Search / query | `search(index_name, text, filters, limit)` |

---

## Vector Store

### Architecture
Dual-backend vector database supporting `pgvector` (PostgreSQL extension) and
`standalone` modes:

- **Collections** with dimension (1–8192) and distance metric (`cosine`, `l2`, `ip`)
- **Embeddings** with payload metadata
- **Similarity Search**: top-K nearest neighbors
- **Dimension validation** on both upsert and query

### Distance Metrics
| Metric   | Ordering     | Formula |
|----------|-------------|---------|
| `cosine` | Higher = closer | `dot(a,b) / (‖a‖ × ‖b‖)` |
| `l2`     | Lower = closer  | `√Σ(aᵢ - bᵢ)²` |
| `ip`     | Higher = closer | `Σ(aᵢ × bᵢ)` |

### Operations
| Operation | Method |
|-----------|--------|
| Create collection | `create_collection(name, dimension, distance_metric)` |
| Upsert vectors | `upsert_vectors(collection, [{id, embedding, payload}])` |
| Similarity search | `similarity_search(collection, query_embedding, top_k, filter)` |

---

## File Map

| File | Location |
|------|----------|
| Kafka adapter | `deploy/preview-runtime/kafka_adapter.py` |
| RabbitMQ adapter | `deploy/preview-runtime/rabbitmq_adapter.py` |
| Search adapter | `deploy/preview-runtime/search_adapter.py` |
| Vector adapter | `deploy/preview-runtime/vector_adapter.py` |
| Connector types & validation | `Connector/src/lib/deplai-build/resource-adapter.ts` |
| Connector tests | `Connector/src/lib/deplai-build/complex-resources.test.ts` |
| Python tests | `deploy/preview-runtime/test_complex_resources.py` |
| Contract validation | `deploy/preview-runtime/contracts.py` |
