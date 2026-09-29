# crm

## Mission

Deliver a small customer relationship manager that a sales team would actually use: companies, contacts, deals moving through a pipeline and a log of activities, with a dashboard that shows where revenue stands.

## Repository discovery

- Read the Prisma schema for Company, Contact, Deal and Activity models, their status enums and relations.
- Read the spec journeys to learn which create/update actions Deplai will verify.

## Implementation playbook

Pages:
- `/` dashboard (signed-in): pipeline value by stage, open deals count, recent activities, upcoming follow-ups. Aggregate with `prisma.deal.groupBy({ by: ['stage'], _sum: { value: true }, _count: true })`.
- `/contacts`: searchable table (name, company, email, owner) with a "New contact" form; detail page shows the contact's deals and activity timeline.
- `/companies`: list with contact and deal counts (`_count`).
- `/deals`: pipeline board with one column per stage enum value; each card shows name, company and value. Moving a deal uses a small form per card ("Move to Won") posting to a Server Action; keep it keyboard accessible rather than drag-only.
- Activity log: a form on the contact or deal page (type, note, date) that appends a record and revalidates the page.

Rules:
- All CRM pages require a signed-in user; scope data to the team (single tenant in preview).
- Currency formatting via a shared helper; dates via `Intl.DateTimeFormat`.
- Validate emails and positive deal values with zod; show inline errors.

## Verification

- Creating a contact makes it appear in the contacts list and its company page.
- Moving a deal between stages updates the board and the dashboard totals.
- Logging an activity shows it at the top of the timeline after reload.
- Unauthenticated access redirects to `/login`.

## Completion criteria

The CRM journeys in the spec complete against persisted data, the pipeline and dashboard reflect changes immediately, and every page is responsive.
