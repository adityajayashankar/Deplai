# booking

## Mission

Deliver an appointment booking product: customers browse services, pick an available time slot and book it; staff or admins see and manage bookings. Double booking must be impossible.

## Repository discovery

- Read the Prisma schema for Service, Slot or Availability, and Booking models, their status enums and unique constraints.
- Read the spec journeys to learn the booking and management steps Deplai will verify.

## Implementation playbook

Pages:
- `/` landing: what can be booked, a "Book now" call to action, highlighted services.
- `/services`: cards with name, duration, price and a "Book" link to `/services/[id]`.
- `/services/[id]`: service details and available slots grouped by day (`Intl.DateTimeFormat` with weekday and time). Each slot is a button inside a form posting to a `createBooking` Server Action.
- `/bookings` (signed-in): the user's upcoming and past bookings with a "Cancel" action for upcoming ones.
- `/admin/bookings` (ADMIN): all bookings by day with status controls.

Correctness:
- Prevent double booking with a database constraint (for example `@@unique([slotId])` on active bookings or a `booked` flag updated in a `prisma.$transaction` that checks availability first) and show "This slot was just taken" on conflict (catch Prisma error code P2002).
- Store times in UTC (`DateTime`), render in the viewer's locale.
- Seed a week of deterministic slots relative to a fixed base date computed from `startOfDay(new Date())` so previews always have future availability.

## Verification

- A customer can pick a service, choose a slot and see the booking in `/bookings`; the slot is no longer offered.
- Booking the same slot twice fails with a clear message.
- Cancelling frees the slot again.
- Admin sees all bookings; non-admins are redirected.

## Completion criteria

Booking journeys complete against persisted data, availability is always consistent with bookings, and the flow is usable on mobile.
