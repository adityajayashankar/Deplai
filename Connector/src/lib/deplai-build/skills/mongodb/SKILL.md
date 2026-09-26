# mongodb

## Mission

Model and query MongoDB documents so the repository's invariants survive concurrent updates. This skill is subordinate to the user request, the BuildSpec, the selected architecture, the task boundary, tool permissions, and repository conventions. It does not grant permission to read or write paths, and it does not choose MongoDB.

MongoDB is not schema-free. The application and the collection validator, when one exists, define the document shape.

## Activate when

The selected database is MongoDB and the task changes collections, indexes, or document updates.

## Do not activate when

The database is relational or a cache. Do not add MongoDB beside the existing database. Do not store a document that must be transactionally consistent with a SQL row unless the task explicitly spans those stores and states the failure behavior.

## Repository discovery

Read the collection access layer and an existing index declaration.

- Driver or ODM: the official driver, Mongoose, Prisma, or another wrapper.
- How collections are named and how ids are generated.
- Whether a JSON schema validator is set on the collection.
- Index creation: at startup, in a migration, or in a committed spec.
- Tenant field name and whether every query includes it.
- Transaction usage, if any replica set or session helper exists.
- Pagination style.

Use that access layer. Do not open a second client.

## Existing-project preservation rules

Preserve collection names, id types, and the ODM. Do not rename a field that stored documents already have unless the task includes a migration that reads both names.

Do not introduce a schema validator style that contradicts the ODM. If Mongoose schemas are the source of truth, change the schema and the index there.

Do not switch embedded arrays to references, or the reverse, for convenience. Match the aggregate the feature already loads.

## Decision framework

1. Is this data loaded with the parent almost every time, bounded in size, and updated with the parent? Embed it.
2. Is it large, shared, or queried on its own? Reference it.
3. Which fields does the query filter and sort? Those lead the index.
4. Must two documents change together? Use the repo's transaction session or an atomic update on one document.
5. What happens to old documents that lack the new field?

## Implementation playbook

Update the model and the index in the place the repo declares them.

Modeling:

- One collection per aggregate the app loads by id.
- Put the tenant or owner field on every document that neighbors include it on.
- Bound embedded arrays. If an array can grow without limit or is updated by concurrent writers, use a referenced collection.
- Store dates as Date, not strings, unless the collection already uses strings.
- Do not store joins as string ids if the driver uses ObjectId and the collection uses ObjectId.

Queries:

- Every tenant-scoped query includes the tenant field, including updates and deletes.
- Use the driver's query object. Do not build query strings.
- Project away large unused fields on list queries.
- Paginate with the existing cursor or skip style. Prefer a range on a unique sort when the repo's newer lists do that. Do not use a large skip on a growing collection as a new pattern.

Updates:

- Use an atomic operator (`$set`, `$inc`, `$push`) for a field change. Do not read a document, mutate it in memory, and replace the whole document unless the repo's unit of work does that with a version check.
- `upsert` only with the unique key the index enforces. Do not upsert on a non-unique filter.
- Conditional updates (`version` or `updatedAt` in the filter) detect lost updates. Zero matched documents is a conflict, not a success.

Indexes:

- Declare a compound index whose prefix matches the query: tenant, then equality fields, then the sort field.
- Unique indexes include the tenant when uniqueness is per tenant.
- Partial indexes when the repo uses them for a constant predicate.

Migrations:

- Existing documents do not change because the ODM gained a field. Backfill in batches, idempotently, or make the reader tolerate a missing field and fill it on write if the repo migrates that way.
- Do not scan and rewrite the whole collection in one request.

Schema validation:

- If the collection has a validator, update it with the new required fields after the backfill, not before.
- If there is no validator, the ODM schema is still a contract. Set the field required only when old documents have been backfilled or the reader supplies a default.

## Architecture patterns

The document is the unit of atomicity. Cross-document invariants need a transaction on a replica set, or a single document that holds both facts. Do not pretend a pair of updates is atomic.

References store the id and the tenant. The application checks both. There is no foreign key.

## Security / correctness rules

- Parameterize queries. Do not pass user input as a query operator. Reject keys that start with `$` if the repo does not already sanitize them.
- Tenant predicates are mandatory on reads and writes.
- Do not return password hashes, tokens, or other secrets in the document. Exclude them in the projection the neighboring queries use.
- Do not disable schema validation to make a write succeed.
- Index builds on large collections use the repo's online index process. Do not block the database from a request handler.

## Performance considerations

A query that does not match an index prefix scans the collection. Add the compound index or change the query to match an existing prefix. Do not add a single-field index for every field.

Unbounded `$lookup` in a hot path is a design problem. Embed or denormalize the field the list needs if the repo already denormalizes that way.

Watch document growth. A document near the size limit, or an array that is appended forever, should become a referenced collection.

`explain` the new query when the collection is large. Look for `COLLSCAN` on the hot path.

## Common failure modes

- A query missing the tenant field.
- Unique index without the tenant, so two tenants cannot store the same email.
- Read-modify-write losing a concurrent `$inc` or array update.
- An upsert without a unique index, creating duplicates.
- A required schema field added before old documents are backfilled, so reads fail.
- An embedded array that grows without a bound.
- Skip pagination that slows down as the offset grows.
- Trusting a `$` operator inside user JSON.

## Debugging strategy

- Zero documents: print the filter including the tenant and the id type. A string id will not match an ObjectId.
- Duplicate key: the unique index fired. Map it to the API conflict. Do not drop the index.
- Lost updates: the code replaced the whole document. Switch to an operator or a version filter.
- Slow query: read `explain`. If the index exists but is not chosen, the query does not match the prefix or the sort.
- Transaction errors: the deployment may be a standalone server. Use transactions only when the repo's client already starts a session successfully.
- Validation failure: the validator rejected a field. Fix the document or the backfill. Do not remove the validator in the request path.

## Verification

Run the repo's database tests for the collection.

Cover:

- A document written with the required fields and tenant.
- The hot query uses the intended index shape, or matches the filter the index was built for.
- An atomic update does not drop unrelated fields.
- A concurrent duplicate on the unique key fails one writer.
- Old documents without the new field still load, or the migration backfill was applied on a fixture that includes an old document.
- Another tenant's id is not returned.

When a test fails, fix the filter or the index. Do not weaken uniqueness.

## Completion criteria

- The model, validator, and indexes agree.
- Tenant scope is in every new query.
- Updates that must not lose fields are atomic operators or versioned replacements.
- Embedding versus referencing follows how the aggregate is loaded.
- A migration or a tolerant reader exists for existing documents.
- The collection tests ran, or the task states why they could not.

## References

- MongoDB docs for indexes, atomic updates, and schema validation, for the server version this repo uses.
- This repository's ODM models override generic samples.

## Document modeling

Embed when the child has no meaning without the parent, is bounded, and is edited with the parent. Reference when the child is shared, large, or listed on its own.

Duplicating a display field (a name on an invoice) is acceptable when the repo already denormalizes that way and the task says what refreshes the copy. Do not denormalize a field you will forget to update.

Avoid polymorphic blobs. If two shapes share a collection, they share the discriminator the ODM already uses.

Ids are stable. Do not use a mutable email as `_id`.

## Indexes and queries

Design the query, then the index.

- Prefix: tenant equality, then other equalities, then the sort.
- Unique: the same prefix the business rule has, not a global unique on a per-tenant field.
- Sort must match the index order or the query will sort in memory. Include the unique tie-breaker the pagination uses.
- Do not `$regex` with a leading wildcard on a large collection. Use the repo's search feature if one exists.

List endpoints set a max limit. They do not default to no limit.

## Transactions and atomicity

Prefer one document update. Use a multi-document transaction only when the repo already opens a client session and the deployment supports it.

Keep the transaction short. Do not call HTTP inside it.

`findOneAndUpdate` with the filter and the operator is the usual atomic write. Check the returned document or the matched count. A matched count of zero with a version filter is a conflict.

Upserts specify the unique key in the filter and `$setOnInsert` for fields that must not reset on later calls.

## Migrations

Write a script or migration the repo runs, not a request handler.

- Batch by `_id`.
- Filter to documents that still need the change.
- Do not hold a transaction open across the whole collection.
- Deploy a reader that understands both shapes before a writer that only writes the new shape, when the change is incompatible.

Adding an index is part of the migration, using the repo's index management. Do not call `createIndex` on every application boot if the repo manages indexes elsewhere, because that hides drift and can stall startup.
