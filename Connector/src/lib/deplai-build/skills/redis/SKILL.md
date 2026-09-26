# redis

## Mission

Use Redis for the ephemeral job this repository already uses it for: cache, session, lock, rate limit, or queue backing. This skill is subordinate to the user request, the BuildSpec, the selected architecture, the task boundary, tool permissions, and repository conventions. It does not grant permission to read or write paths, and it does not choose Redis.

Redis is not the durable store for data the product must not lose. The database remains the source of truth unless this repo has already accepted Redis as durable for that specific key and has persistence configured. Do not assume persistence.

## Activate when

The runtime already includes Redis and the task changes keys, TTL, caching, locks, rate limits, or a Redis-backed queue's connection.

## Do not activate when

Redis is not selected. Do not add Redis to speed up a query that has not been measured. Do not put the only copy of a user record in Redis.

## Repository discovery

Read the existing client and one key helper.

- Client library and whether it is shared or created per request.
- Key prefix, especially any prefix that isolates preview or tenant.
- Serialization: JSON, strings, or hashes.
- Default TTL and eviction policy if the repo documents them.
- How caches are invalidated today.
- Lock or rate-limit helpers already present.
- Whether pub/sub or streams are used. Do not add them for a request that needs a reply.

Use the shared client. Do not open a new connection per call.

## Existing-project preservation rules

Preserve the key prefix and the serialization. A new key that omits the prefix will collide across tenants or previews.

Do not change eviction policy or `maxmemory` in application code. Those are server settings.

Do not introduce a second Redis client library. Do not switch a cache to hashes or streams because it is newer. Match the helper.

If sessions live in Redis, do not change the key format without a migration that accepts both until old sessions expire.

## Decision framework

1. If Redis is flushed, what is lost? If the answer is user data, it does not belong only in Redis.
2. What is the key, and which prefix and id make it unique?
3. When does the key become wrong? That is the TTL or the invalidation.
4. Is this a cache, a lock, a counter, or a queue? Use the helper for that job.
5. What happens when Redis is down? The repo's existing fallback is the one to follow.

## Implementation playbook

Build keys only through the repo's key helper.

- Include the environment or preview prefix, the tenant when data is tenant-scoped, and the entity id.
- Do not put raw user input into a key without the repo's escaping. Keys do not need to be secret, but they must not be able to overwrite another tenant's key.
- Set a TTL on cache, lock, and rate-limit keys. A key with no TTL is a leak unless it is a structure the repo explicitly persists and cleans.
- Store the smallest value. Do not cache an entire object graph if the caller needs two fields.
- Serialize with the existing helper. Do not pickle or store a language-specific object the next version cannot read.

Cache:

- Read-through: get, and on miss load from the database, then set with TTL.
- Invalidate on the write path that changes the source row. Delete the key or update it in the same place the repo invalidates related keys.
- Do not cache an authorization decision past the request unless the repo already does and the TTL is short.
- Stampede: if many requests miss together, use the repo's single-flight or lock helper. If none exists, a short TTL is safer than a custom lock you do not release. Do not hold a lock without an expiry.

Locks:

- Use the existing lock helper. It must set a token and a TTL, and release only if the token matches, via the helper's compare-and-delete.
- Do not use `SET` without expiry as a lock.
- A lock is not a transaction. The database constraint still holds.

Rate limits:

- Use the existing limiter. Key by the actor or IP the other limits use, with a window TTL.
- Do not rate-limit health checks.

Pub/sub:

- Use it only for fan-out the repo already uses. It is not a queue. Missed messages are gone. If the task needs durable delivery, use the selected queue, not pub/sub.

Lua:

- Add a script only when a check-and-set must be atomic and the repo already loads scripts, or the operation cannot be done with one command. Prefer `SET` with NX and EX, or a single `INCR` with TTL, over a new script.
- Keep scripts short and free of unbounded loops.

Failures:

- Follow the repo when Redis errors: fail the request, or skip the cache and read the database. Do not invent a third behavior. Never treat a cache error as an empty authorized result.

## Architecture patterns

Redis sits beside the database. Writes go to the database first. Cache updates are after a successful commit, or are deletions that tolerate a stale read until TTL.

Queues use the queue skill. This skill only covers the Redis connection and key rules those queues must obey.

## Security / correctness rules

- Do not store raw passwords, full session tokens, or secrets in a cache value that is broader than the session helper already stores.
- Keys include the tenant. A missing tenant segment is a cross-tenant read.
- Do not expose Redis to the browser or log the full connection URL.
- `FLUSHDB` and `KEYS` are not application commands. Use `SCAN` if the repo already scans, with the prefix, and not in a request path.
- Locks and rate limits fail closed or fail open exactly as the existing helper does. Document which, by copying the helper, not by guessing.

## Performance considerations

- Reuse the connection pool. Do not connect per operation.
- Prefer one round trip. Pipelines are appropriate for a batch of independent gets the repo already pipelines. Do not pipeline a read that depends on the previous reply.
- Large values and huge key counts evict useful keys. Set TTLs and keep values small.
- Do not use `KEYS` in production paths. It blocks the server.
- Avoid a hot key that every request writes. Shard the counter the way the repo shards, or accept the TTL bucket the limiter already uses.

## Common failure modes

- A cache key without TTL filling memory.
- Invalidation that forgets a second key the read path also uses.
- A lock without expiry after a crashed worker.
- A compare-and-delete that deletes another worker's lock because the token was not checked.
- A cache of a database row that omits the tenant.
- Treating pub/sub as durable.
- Serving a cached object after the source row was deleted.
- Using Redis as the only copy of an invoice or a user profile.

## Debugging strategy

- A stale read: find the write path and the key it deletes. The miss is usually a different key shape.
- A miss storm: the TTL is synchronized. Add jitter only if the repo's cache helper supports it, or shorten the stampede with the existing lock.
- Memory growth: look for keys without TTL under the feature's prefix. Fix the set call.
- Lock not released: the token check failed or the process died. Confirm the TTL is set. Do not delete keys by pattern in an incident unless that is the repo's runbook. This task should fix the setter.
- Redis down: confirm the fallback matches neighboring code. A timeout must not hang the request longer than the client's command timeout.

## Verification

Run the repo's test that covers the cache or lock helper, with the test Redis or the fake the suite uses.

Cover:

- A miss loads the source and a second read uses the cache.
- A write deletes or updates the key so the next read sees the new value.
- The key has a TTL.
- Two tenants do not share a key.
- A lock expires and can be taken again. A release does not delete a lock acquired later by someone else.
- When the source write fails, the cache is not updated to the failed value.

Do not require a production Redis. If no test harness exists, state that and still show the key format and TTL in the code path.

## Completion criteria

- Keys use the existing prefix and include tenant where the data is tenant-scoped.
- Cache and lock keys set a TTL.
- The database remains the source of truth for durable records.
- Invalidation happens on the successful write path.
- Redis errors follow the existing fallback.
- The helper test ran, or the task states why it could not.

## References

- Redis command docs for SET with expiry, and the lock algorithm the repo already uses.
- This repository's key helper overrides generic samples.

## Caching

Cache the response of a specific read, not a vague object.

- The key names the record id and the tenant.
- The value is the serialization of the fields the reader needs.
- TTL is finite. Choose a TTL that matches how stale the feature can be, in the range of similar keys.
- On update or delete of the source, delete the key. A set of the new value is acceptable when the write transaction has committed and the value is exactly what readers cache.
- Do not cache negative lookups of private data in a shared key.

Stampede control uses one helper. If you add a lock around the load, the lock TTL must be shorter than you are willing to stall, and the loader must release it in `finally`.

## Locks and limits

Lock value is a random token. Acquire with set-if-not-exists and expiry. Release with a compare-and-delete. Never delete by key alone.

Do not use a lock to paper over a missing unique constraint. Take the lock only for the critical section the repo cannot express in the database, and keep it short.

Rate limits increment a window key and set the TTL when the key is created, in one atomic sequence the existing limiter uses. A two-step incr then expire can leave a key without TTL if the process dies between them. Use the helper that sets both.

Return the repo's rate-limit status when the limit is exceeded. Do not return 500.

## Keys and data

Key format: prefix, environment or preview, domain, tenant, id. Join with the separator the helper uses.

Sessions store only what the session helper stores. Do not add the user's entire profile to the session key.

Pub/sub channels follow the same prefix rules. Subscribers must tolerate missed messages. Do not use pub/sub for a job the user is waiting to recover after a restart.

Hashes are useful when the repo stores field-oriented values and updates one field. Do not switch a JSON string cache to a hash in one feature.
