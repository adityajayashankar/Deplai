# postgres

## Mission

Change PostgreSQL so the repository's invariants stay true under concurrent use. This skill is subordinate to the user request, the BuildSpec, the selected architecture, the task boundary, tool permissions, and repository conventions. It does not grant permission to read or write paths, and it does not choose Postgres or replace the existing data store.

Constraints protect invariants that application code can forget. Indexes follow the queries this task actually runs. Transactions follow the business action that must commit or roll back together.

## Activate when

The selected database is PostgreSQL and the task changes schema, queries, migrations, or transactional writes.

## Do not activate when

The database is not PostgreSQL. Do not introduce Postgres beside the repo's existing store. Do not move a cache, queue, or document blob into a table unless the task says that record is relational state.

## Repository discovery

Read the migration tool, one recent migration, and the query layer before writing SQL.

- Client: SQLAlchemy, Prisma, Drizzle, psycopg, Knex, or raw SQL. Use that client.
- Migration directory and how it is applied. Note if it is expand/contract or a single step.
- Naming: plural tables, snake_case columns, primary key type (uuid, bigint, identity).
- How tenants or owners are stored, and whether row-level security exists.
- Transaction style: session commit in middleware, explicit unit of work, or autocommit.
- Connection pool settings and whether the app uses a transaction pooler.
- Existing indexes and unique constraints for the table you will touch.
- How tests reach the database: a fixture database, a transaction rollback per test, or mocked SQL.

Do not add a second migration tool.

Greenfield schema:

Look once for the migration tool, one recent migration, and the query layer. If those paths are absent and the task expects a new schema file, the repository is greenfield. Write that file, usually `database/schema.sql`, with the tables the product records need. Do not search again for Prisma, Drizzle, Alembic, Knex, or a migrations directory. A second identical missing-file read is not discovery.

## Existing-project preservation rules

Preserve table names, key types, and the migration runner. Do not rewrite history. Add a new migration.

Do not change an id from integer to uuid, or a timestamp from `timestamptz` to `timestamp`, unless the task is that migration and includes the backfill.

If the app uses an ORM, change the schema through the ORM's migration path and update the model. A SQL file the ORM does not know about will drift.

Do not enable extensions (`pg_trgm`, `vector`, `citext`) that this database does not already use unless the task requires that capability and the deployment can install it.

Preserve soft-delete, tenant columns, and audit columns if the neighboring tables have them.

## Decision framework

1. What invariant must stay true if the process dies halfway? That is the constraint and the transaction.
2. Which queries filter, join, or order this table? That is the index.
3. Is this a new table, a nullable column, or a rewrite of existing rows? Pick the migration shape from that.
4. Can two requests update the same row? Decide the lock or the version column.
5. Is the value relational, or a document the repo already stores as JSON? Do not invent JSONB for data you will query as columns.
6. What does the existing migration tool call the operation? Copy that.

## Implementation playbook

Inspect the schema and a recent migration, then change the smallest surface. On a greenfield task, one missing-file result is enough: write the expected schema file next. Do not inspect a path the first read already reported missing.

Modeling:

- Prefer a column with a type and a constraint over a convention the application remembers.
- Primary keys match the repo: identity, sequence, or uuid generated the same way as other tables.
- Foreign keys point at the real parent and use the delete behavior neighboring keys use (`ON DELETE CASCADE` only where the repo already cascades that kind of child).
- Store time as `timestamptz`. Do not store local timestamps without a zone unless the table already does.
- Money and quantities use the numeric type the repo uses, not float.

Writes:

- If a request updates several rows that must stay consistent, wrap the mutation in one transaction using the repository's existing database abstraction. Do not open a second connection and commit it separately.
- Do not hold that transaction open across an HTTP call or a queue wait.
- Unique conflicts map to the API's conflict status, not a generic failure.

Queries:

- Filter by the same columns the index starts with.
- Select the columns you return. Avoid `SELECT *` in new queries when the table has large text.
- Paginate with the repo's existing method. Do not load the table into memory.

Migrations:

- One logical change per migration, in the repo's format, forward only.
- A column that existing rows must fill is added nullable, backfilled, then set not null in a later step when the table is large or the tool's lock matters. Small tables the repo rewrites in one migration may follow that local habit.
- Do not edit a migration that has already been applied in any shared environment. Add another.

Verify rollback by forcing one dependent write to fail in a test and asserting the earlier write in that transaction did not persist.

## Architecture patterns

The database owns invariants: uniqueness, foreign keys, checks, and not-null. The application owns workflows and HTTP. Duplicate the rule in the app only for a fast error message, and keep the constraint anyway.

Read models and write models may differ in code. They must not imply a second schema. One migration history.

Multi-tenant data stays in the tenant column or schema this repo chose. Do not add a database per tenant in application code.

## Security / correctness rules

- Parameterize every value. Do not concatenate SQL, identifiers included, unless the repo has an identifier allowlist and you used it.
- Every tenant-scoped query includes the tenant predicate, including updates and deletes. A missing `WHERE` on an update is a full-table write.
- Do not run migrations with a superuser from the application role if the repo uses a restricted migration role. Use the role the migration command uses.
- Grants: the application role gets only the privileges existing migrations grant. Do not `GRANT ALL` to `PUBLIC`.
- Do not log connection strings or row contents that contain secrets.
- Row-level security, if enabled, must stay enabled on the new table with the existing policy style. A new table without RLS in an RLS database is a bypass.

## Performance considerations

An index is justified by a query in this task, a unique constraint, or a foreign key the planner will join. Do not index every column.

Put the most selective, always-used equality columns first in a composite index, then the range or sort column. A index on `(tenant_id, created_at)` does not serve `WHERE created_at > ?` alone.

Partial indexes fit a predicate the query always has (`WHERE deleted_at IS NULL`) when the repo already uses partial indexes. Do not add one as the only style if the rest of the schema uses full indexes.

`EXPLAIN` the new query on representative volume when the table is large. A sequential scan on a tiny table is acceptable. A sequential scan on the hot list path is not.

Avoid offset pagination on large changing tables when the task introduces a new list and the repo already has keyset pagination. Keep offset when the contract is offset.

## Common failure modes

- A unique index that treats nulls as distinct, so many rows have a null "unique" email. Use a partial unique index or `NOT NULL` the way the repo solves this.
- `ON DELETE CASCADE` from a lookup table that wipes user data.
- A migration that locks a hot table to rewrite it, where an expand/contract pair was possible.
- A transaction that begins before an external call and idles in transaction.
- N+1 queries from an ORM lazy load on a list. The fix is a join or a loader the ORM already supports, not a cache in front.
- A check constraint added as not valid and never validated.
- JSONB for columns you filter in every request, with no index and no type.
- Updating every row to backfill inside one long transaction on a large table.

## Debugging strategy

- Migration failure: read the migration runner's error. A syntax error fails the file. A lock timeout means another session holds the table. Do not kill arbitrary sessions. Find the application transaction left open.
- `duplicate key`: the constraint worked. Map it to conflict or fix the write that raced. Do not drop the constraint.
- Wrong row count after a bug: check `WHERE` tenant and soft-delete predicates before changing data by hand.
- Slow query: `EXPLAIN (ANALYZE, BUFFERS)` in a non-production sample if you have one, or `EXPLAIN` without analyze if you must not run it. Look at the filter and the rows removed.
- Deadlock: the two statements lock rows in a different order. Lock parent then child in the same order in both paths, or use the repo's existing `FOR UPDATE` order.
- Idle in transaction: the request opened a transaction and waited on the network. Move the external call outside the transaction.

Do not repair production data with an unreviewed update. Add a migration or a reviewed script the repo uses for backfills.

## Verification

Run the repo's migration command against a disposable database, then the tests that cover the touched queries.

For a schema change:

- The migration applies on a database that already has the previous migration.
- Existing rows satisfy the new constraint, or the backfill ran first.
- The down path is not required if this repo is forward-only. Do not invent a down migration that drops data unless the tool and the repo expect one.
- A query the task added uses the intended index when the table is large enough to matter. Record `EXPLAIN` only when you ran it.

For a write:

- Success persists all of the related rows.
- A forced failure on the second write rolls back the first.
- Two concurrent creates cannot both commit the same unique key.
- A tenant predicate test shows another tenant's id is unchanged.

When the task verification command is `node --test database/schema.test.js`, that file is the check. It reads `database/schema.sql` and asserts the CREATE TABLE statements for the product entities. `node --test` with no test file does not verify a schema. Do not require a live PostgreSQL server when the repository has none.

When verification fails, fix the migration or the transaction boundary. Do not weaken a constraint to make the test pass.

## Completion criteria

- When the repository already has a migration tool, the change is a new migration plus the model or query the application uses.
- When the task's expected artifact is `database/schema.sql` and no migration tool exists, that SQL file is the schema. Write `database/schema.test.js` so the task verification reads it, then call `complete_task`. Do not keep the task open to invent an ORM migration or another discovery pass.
- Invariants are constraints, not comments.
- Multi-row writes that must agree share one transaction in the existing abstraction.
- Tenant and owner predicates are present.
- Queries that the task adds are indexed for the filter they actually use, or the table is small and the task says so.
- Migration and rollback-on-failure checks ran, or the task states why they could not.

## References

- PostgreSQL docs for constraints, indexes, and explicit locking, for the server version this repo runs.
- This repository's migration history overrides generic SQL style.

## Schema design

Start from the access pattern, then the columns.

- One table per entity the application loads by id and joins. Do not split a 1:1 pair into two tables unless a neighbor already did and the task matches that.
- Columns are the fields you filter, constrain, or return. A free-form blob is JSONB only when the shape varies and is not the filter.
- Names match neighbors: `created_at`, `tenant_id`, foreign keys named `customer_id`.
- Use `NOT NULL` unless the product meaning of absent is distinct from empty. Do not use null to mean "not yet migrated" in a new table.
- Enums: use the repo's enum or check constraint. Do not add a Postgres enum type if the repo uses a text check, because altering enums is a different operational habit.
- Natural keys that users type are unique constraints, not the primary key, when the primary key elsewhere is surrogate.

Relationships:

- A required parent is a non-null foreign key.
- A many-to-many uses the junction table shape already in the schema, with a composite primary key or a surrogate plus a unique pair, matching neighbors.
- Delete behavior is explicit. Cascades are for owned children (line items). Restrict is the default for parents the business must not lose.

## Constraints

Add a constraint for every invariant the task names.

- Primary key on every table.
- Foreign keys for every relationship the application joins.
- Unique constraints for business identity, including composite uniqueness (`tenant_id`, `email`).
- Check constraints for ranges and enumerations (`quantity >= 0`, status in the known set).
- Not-null for required fields.

Uniqueness and null: in PostgreSQL, unique allows multiple nulls. If only one null is meaningful, use `NOT NULL`. If null means absent and present values must be unique, a partial unique index `WHERE column IS NOT NULL` matches that meaning. Look at how this schema already treats null uniqueness before choosing.

Name constraints if the repo names them, so the error handler can map `uq_invoices_number` to a conflict. Do not rely on a default name if the handler matches names.

`NOT VALID` then `VALIDATE CONSTRAINT` is for adding a check to a large table without a long lock, when the repo uses that pattern. Do not leave the constraint unvalidated.

## Indexes

Index the foreign keys you join and the filters on the hot path.

- Equality columns first, then the column used for ordering or range.
- A unique constraint already creates an index. Do not add a duplicate index on the same columns.
- Partial indexes when every query includes the predicate (`deleted_at IS NULL`, `status = 'open'`).
- Covering indexes (`INCLUDE`) only when the repo uses them and the query is a known hot read.
- GIN or GiST only for the type that needs them (JSONB operators, full text), and only when that query is in the task.

Drop an index only when you can show no query uses it and it is not backing a constraint. Unused indexes still cost writes.

Multicolumn order is part of the contract with the query. An index on `(created_at, tenant_id)` does not efficiently serve `tenant_id = ?`.

## Transactions

A transaction is the unit of business consistency, not a wrapper around the whole request by habit.

Use one when:

- Two or more writes must be visible together (invoice and lines, membership and invite).
- A read and a later write must not interleave (read balance, insert charge) and the isolation or lock requires it.

Do not use one when:

- Each statement is independently valid and the repo autocommits those writes.
- You are about to call an external API. Commit or roll back first, then call, then record the outcome in a new transaction.

Isolation: use the repo's default. Raise it for a specific function only when a lost update is possible and a version column is not already the solution. `SERIALIZABLE` without a retry loop will fail under contention. If you use it, retry serialization failures the way the repo retries them, or do not use it.

Savepoints only when the repo uses them for nested work. Prefer one flat transaction.

After an error, the transaction is aborted. Roll back before using the connection again. A pooled connection returned dirty will fail the next request.

## Migrations

Use the repo's tool and naming. The file is forward-only if the history is forward-only.

Expand then contract for changes that cannot be one lock-friendly step:

- Add a nullable column or new table.
- Deploy code that writes both old and new, or backfill in batches.
- Enforce not-null or the new constraint after the backfill.
- Remove the old column only when no running code reads it.

Backfills:

- Batch by primary key. Do not update millions of rows in one transaction.
- Make the batch idempotent (`WHERE new_column IS NULL`).
- Stop if a batch fails. Do not continue on a partial rule.

Locks:

- `ALTER TABLE` that rewrites or takes an access exclusive lock will block reads and writes. Prefer adding a nullable column and a separate constraint when the table is hot and the tool supports it.
- Create indexes with `CONCURRENTLY` only if the migration runner allows it outside a transaction. Many runners wrap files in a transaction, and `CONCURRENTLY` cannot run there. Follow the runner. Do not mark concurrent inside a transactional migration.

Never change a migration that has been applied. Add a new one that repairs it.

The migration and the ORM model land together. A model field without a migration, or the reverse, is unfinished.

## Query plans

Read the query the application sends, not the query you meant.

- Look for the filter, the join, and the sort.
- A sequential scan with a high row estimate on a selective predicate means the index does not match the predicate or the statistics are stale. Fix the index or the predicate before adding a cache.
- An ORM that loads collections in a loop shows many similar queries. Use the eager-load or join the codebase already has.
- `COUNT(*)` over a large filtered table is a real query. Do not call it on every page view if the list does not need the exact total and neighbors do not compute one.

Do not paste `EXPLAIN ANALYZE` of production data into logs or tickets. Summarize the node and the index name.

## Locking and concurrency

Pick the mechanism the schema already uses.

- Optimistic: a `version` integer in the update `WHERE`. Zero rows updated means a conflict. This is the default when a version column exists.
- Pessimistic: `SELECT ... FOR UPDATE` on the parent row before inserting children, in a stable order across code paths.
- Queue-style work: `FOR UPDATE SKIP LOCKED` only when this repo already claims rows that way. Do not invent a job table if a queue is selected.

Deadlocks are an ordering bug. Always lock `invoice` then `line` if that is the order, in every function.

Idempotent creates rely on the unique constraint plus a retry that loads the winner. Catching a unique violation and returning the existing row must run after rollback of the failed transaction, in a new one, or via the repo's conflict helper (`ON CONFLICT`) when that is the local style.

`ON CONFLICT` updates only the columns you list. Do not use it to overwrite ownership or tenant id.

## Pagination

Follow the existing contract.

Offset is acceptable for small, stable admin lists that already use page numbers. It skips and repeats rows when the underlying set changes, and it gets slower as the offset grows.

Keyset pagination (`WHERE (created_at, id) < ($cursor_time, $cursor_id) ORDER BY created_at DESC, id DESC`) is the better fit for a large, changing feed. Use it when the task introduces that feed or the repo's other feeds use it. The sort must be unique. Add `id` as a tie breaker. The index must match the order.

Do not mix offset parameters with a keyset implementation under the same query names.

## JSONB

Use JSONB for a payload whose keys vary and that you mostly store and return whole. Do not use it for fields you will filter, join, or constrain as if they were columns.

If you do filter a key, add the expression or GIN index the query needs and keep the key name stable. Prefer a real column once a key is required on every row.

Do not store relational references only inside JSONB. A foreign key cannot see them.

Avoid unbounded growth of a JSONB array on a hot row. That rewrites the row. A child table is the better model when the list is large or concurrently edited.

## Full-text search

Use Postgres full text only when this task's search is already in Postgres or the task explicitly adds it. Do not add `tsvector` beside an existing search engine.

If you add it:

- Store a `tsvector` column or expression maintained the way the repo maintains it, usually a generated column or a trigger already in use.
- Index it with GIN.
- Query with `websearch_to_tsquery` or the helper the repo uses, not string concatenation.
- Rank only if the product needs rank. Keep the tenant predicate in the same query.

Language and dictionary follow the repo. Do not assume English if the column is not English.

## Tenant isolation

Every tenant table has the tenant column neighboring tables use. Unique constraints include the tenant id when the same email or number may exist in another tenant.

Policies:

- If row-level security is on, copy a policy from a neighbor onto the new table and force it for the application role if the others do.
- If isolation is application-side, the query layer must not offer a method that omits the tenant. Add the predicate in the shared query helper, not only in one route.
- A background job sets the tenant explicitly. It does not run with a superuser bypass unless the existing jobs do, and then only for the statement that needs it.

Test with two tenants. The second tenant's update returns no row and changes nothing.

## Connection pooling

Use the existing pool. Do not open `psycopg.connect` per request if a pool exists.

- Size follows the current settings. Do not set the pool to the database `max_connections`.
- If the deployment uses PgBouncer in transaction mode, do not use session-level features that do not survive a transaction: `SET` without `SET LOCAL`, prepared-statement assumptions, or `LISTEN`. Match the repo.
- Return connections to the pool on both success and error. An uncommitted transaction returned to the pool is a bug.
- Migrations use the migration connection, not the runtime pool, when the repo separates them.

A new long-running job needs its own session and must not starve the request pool. Use the worker's database settings if they exist.
