# Phases 13–15.5: Product analyst, architect, critic, and evaluation gate

Status: PASS for local contract tests. Live GLM-5.3 was not called.

## Implemented

- Product analyst writes `.deplai/product.yaml` with users, roles, workflows, feature priority, and stable `AC-` acceptance ids. It asks a question only when the request is too short to name a behavior, and it rejects a model spec that introduces implementation technology the user did not name.
- Architect writes `.deplai/architecture.yaml` and a runtime proposal. A studio site stays frontend-only. Ordinary records stay a monolith on PostgreSQL. A large CSV report gets BullMQ, one worker, and object storage. Collaborative editing gets WebSockets. Kafka is selected only for a high-volume multi-consumer event product. An imported Vue/Mongo/Rabbit stack is preserved, and a rewrite request returns `ARCHITECTURE_CHANGE_REQUIRED` instead of migrating.
- Critic reviews a fresh copy of the product, repository, proposal, and preview capabilities. It rejects Kafka for a contact form, a missing report queue, a microservice split, MongoDB for an accounting ledger, and an unapproved import migration. A bounded revise loop removes those choices. A simple site is approved.
- Evaluation runner scores B1–B4 locally and compares them with a stored baseline. B5 records preview health only when a preview probe is supplied. A preview-runtime change without that probe fails the gate.

## Tests

`npx tsx --test src/lib/deplai-build/specialists.test.ts`: 4 passed.

## Not proven

Live GLM product interpretation, browser CRUD against a running preview, and token usage from a provider call. B5 preview start stays unknown until a preview probe is passed in.
