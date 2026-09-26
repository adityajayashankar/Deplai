# kafka

## Mission

Produce and consume Kafka records for the topic this architecture already selected, without losing or reordering the stream the repository depends on. This skill is subordinate to the user request, the BuildSpec, the selected architecture, the task boundary, tool permissions, and repository conventions. It does not grant permission to read or write paths, and it does not choose Kafka.

Kafka is not a job queue. Do not use a consumer group as a substitute for the repo's queue. A topic is an ordered log. Consumers are responsible for their own effects.

Delivery in this repo is at least once unless a neighbor has implemented a stronger guarantee. Design for redelivery.

## Activate when

The runtime manifest or architecture selects Kafka and the task changes a topic, producer, consumer, or schema for that stream.

## Do not activate when

Kafka is not selected. Do not add a broker, a topic, or a consumer group for work a queue or a database table already does. Do not replace an existing queue with Kafka inside this task.

## Repository discovery

Read the producer wrapper, one consumer loop, and the topic configuration the repo already commits.

- Client library and how brokers are configured.
- Topic naming, partition count, and who creates topics. The app may be forbidden to create them.
- Key choice on the existing producer.
- Consumer group id and where offsets are committed: auto-commit or an explicit commit after the database write.
- Schema format: JSON, Avro, or Protobuf, and the registry if one is used.
- Dead-letter topic, if any.
- Retention and whether consumers are allowed to replay.
- Serialization and the idempotent producer flag, if set.

Copy the client wrapper. Do not instantiate a second producer with different acks.

## Existing-project preservation rules

Preserve topic names, group ids, and key fields. Changing a key changes partition assignment and breaks the ordering consumers already rely on.

Do not change partition count as an application side effect. Partition changes are an operational action the repo's process owns.

Do not switch serialization. A new field must be readable by the current consumer before producers send it.

Do not enable auto-commit on a consumer that today commits after the database write.

## Decision framework

1. What is the entity whose events must stay ordered? That is the record key.
2. Which consumer group should see this, and does that group already exist?
3. What does the handler do if the same record arrives twice?
4. When is the offset committed relative to the database transaction?
5. Where does a poison record go, and who replays it?
6. Can an old consumer read a new payload during a rolling deploy?

## Implementation playbook

Produce through the existing producer.

- The key is the stable id (tenant plus entity, or the id the other events use), not a random UUID, if consumers need per-entity order.
- The value matches the current schema. Add optional fields. Do not rename or remove a field in the same change that old consumers still run.
- Set acks to the producer default. Do not lower acks to fire-and-forget if the wrapper waits for all replicas.
- If the repo enables an idempotent producer, keep that configuration. Do not create a second producer that disables it.
- Publish after the database transaction that the event describes has committed, unless the repo uses an outbox table. If an outbox exists, insert the event in the same transaction and let the outbox publisher send it. Do not both insert an outbox row and publish directly.

Consume through the existing loop.

- Use the existing group id for that responsibility. A new independent reader is a new group. A second process that must share work joins the same group. Do not invent a group per instance.
- Handle the record, commit the database work, then commit the offset. Committing the offset first and crashing loses the effect. Doing the effect and crashing before the offset commit redelivers it. The handler must tolerate the second delivery.
- Store the processed offset or event id in the database if the side effect is not naturally idempotent (sending mail, charging). Skip when that id was already applied.
- Do not commit offsets on a timer that races ahead of processing unless the current consumer is built that way and you are not changing that contract.
- On a poison record, follow the repo's dead-letter path: publish to the dead-letter topic with the error metadata the other handlers attach, then commit the original offset so the partition does not stall. If there is no dead-letter topic, do not swallow the error and commit. Leave the offset uncommitted and surface the failure the way the current consumer does.
- Bound retries inside the consumer for transient errors. A tight retry loop without a cap stalls the partition.

Ordering:

- Order is per partition, and the key selects the partition. Do not assume order across keys or across topics.
- Do not change the key to fix a hot partition inside this task. That reorders the stream.

Replay and retention:

- If the task needs replay, use the consumer group reset or a new group the repo's runbook uses. Do not rewind a production group as part of a feature change.
- Retention is a topic setting. Do not set it in application code unless the repo's topic builder already does and you are editing that builder.

Transactions:

- Use a Kafka transaction only if this codebase already produces transactional batches. They are not required for a single producer that publishes after commit. Do not add them for one topic.

Observability:

- Log topic, partition, offset, and key. Do not log the full payload if it contains personal data.
- Expose or log consumer lag the way the existing consumer does. A growing lag means the handler is slower than the produce rate or it is stuck on one partition.

## Architecture patterns

Producers record facts that already happened. Consumers update their own read models or trigger idempotent work. They do not call back into the producer's database transaction.

One consumer group is one responsibility. Two different effects are two groups on the same topic, not one handler that does both and fails halfway.

The queue skill remains the tool for "run this job once for a user click" when the architecture selected a queue. Kafka is for the stream the architecture already named.

## Security / correctness rules

- Do not put secrets in record values. Put ids and load secrets in the consumer from the store that holds them.
- Topic and group configuration stay in the repo's client settings. Do not disable TLS hostname checks.
- A consumer must not act on a record for a tenant it does not handle if the deployment splits tenants. Filter using the same rule as the existing consumer.
- Dead-letter records can contain personal data. Apply the same log redaction as the main consumer.
- Do not auto-create topics in production if the repo forbids it. Missing topic is a deployment error, not a reason to enable auto-create.

## Performance considerations

- Batch and linger stay at the producer's current settings. Do not set linger to zero or to a large value for one call site.
- A slow handler blocks that partition. Move heavy work out of the consume loop only if you keep the offset commit after that work is durable. Do not commit and then forget the work.
- Add partitions only through the operational process, and only when key distribution shows a hot key. More partitions do not fix a single hot key.
- Consumer count in a group is useless beyond the partition count. Do not scale consumers past partitions and expect more throughput.

## Common failure modes

- Offset committed before the database commit, so a crash skips the record.
- A handler that is not idempotent, so redelivery double-charges or double-sends.
- A changed record key, so events for one entity land on different partitions and reorder.
- A new required field that breaks old consumers during deploy.
- A poison message retried forever, stalling the partition and growing lag.
- A unique group id per process, so every process reads the entire topic and duplicates effects.
- Using Kafka for a request-response call and blocking the request on a reply topic without a timeout and a correlation id the repo already supports.
- Assuming a consumer sees every event exactly once.

## Debugging strategy

- No records: confirm topic, group, and that the consumer is assigned partitions. A different group id is a different cursor.
- Duplicates: the offset commit is after a crash, which is expected. Fix the handler to skip completed ids.
- Reordered events: the key changed or the producer used a null key. Restore the original key.
- Growing lag: one partition is stuck on a poison record or a slow handler. Inspect that partition's offset and the last error. Do not add consumers if the group is already at one consumer per partition and one partition is stuck.
- Rebalance storms: the session timeout is shorter than processing. Copy the neighbor consumer's max poll interval and do not hold a poll while doing unbounded work.
- Schema errors: the producer rolled out first. Roll forward a compatible consumer or stop producing the new field until consumers are updated.

Do not reset offsets to latest to hide a bug. That drops records.

## Verification

Run the repo's producer and consumer test, using the embedded broker or the test harness it already has.

Cover:

- A record produced with the same key is what the consumer reads.
- Processing the same offset twice does not duplicate the database effect.
- The offset is not committed when the database write fails.
- A new optional field is ignored by a consumer that does not know it, or the schema compatibility check the repo uses accepts it.
- A poison record follows the dead-letter behavior and does not block subsequent records, when a dead-letter path exists.
- Two processes in one group do not both apply the same record. Two groups may both apply it, once each.

If no broker harness exists, state that. Still unit-test the idempotency decision and the commit-after-write order with a fake client.

## Completion criteria

- Topic, key, and group id match the existing stream's responsibility.
- The handler is safe under at-least-once redelivery.
- Offsets commit after the durable effect, not before.
- Schema changes are compatible with the consumer that is still running.
- Poison records follow the existing dead-letter or fail-stop behavior.
- A test covers redelivery, or the task states why it could not.

## References

- Kafka docs for consumer groups, offsets, and delivery semantics, for the client version this repo uses.
- This repository's producer and consumer wrappers override generic samples.

## Topics and keys

The key is the ordering boundary. Choose the entity id the consumer must see in order, usually the aggregate id, prefixed by tenant if that is how other keys are formed.

Null keys spread records round-robin and do not keep order. Do not use a null key for a stream that has a key today.

Partition count is capacity and ordering granularity. Do not set it in the feature code. If the topic is missing in a local harness, use the repo's topic fixture rather than creating a topic with a new partition count in the application.

One topic per fact type, matching the naming already in the cluster. Do not publish two unrelated facts to a convenient existing topic.

## Consumers and offsets

One group id per effect. Document the id next to the consumer the way the others are documented.

Commit the highest offset you have fully processed. Do not commit a later offset because an earlier record in the batch failed. If you batch, commit only through the last successful record, matching the client API the repo uses.

Store processed event ids when the side effect is external. The offset commit is not a business idempotency key across a rewind.

Pause the partition only if the repo's consumer already pauses when downstream is unhealthy. Otherwise fail and let the poll loop back off the way it does today.

## Delivery and schema

At least once is the default mental model. Exactly once requires the transactional producer and a consumer that uses the repo's transactional read, which this task should not introduce alone.

Schema changes:

- Add optional fields with defaults the old consumer can skip.
- Do not reuse a field name for a new meaning.
- If a registry exists, follow its compatibility mode. Do not disable compatibility checks.
- Deploy consumers that tolerate the new field before producers send it.

Dead letters:

- Include the original topic, partition, offset, and a short error code.
- Do not include a secret from the consumer's environment.
- Replay is a deliberate action that reads the dead-letter topic and republishes or reprocesses, using the repo's tool. A feature change does not auto-replay production.

Retention and compaction:

- A compacted topic must still have a key, and the consumer must understand that it may see the latest value rather than every intermediate event. Do not compact a topic that consumers treat as an event log unless the topic is already compacted.
- Do not shorten retention so a slow consumer loses data. Retention changes belong to the topic configuration process.

Backpressure is lag. If the handler cannot keep up, reduce work per record or add partitions through the operational process, and add consumers up to the partition count. Do not drop records in the consumer to catch up.
