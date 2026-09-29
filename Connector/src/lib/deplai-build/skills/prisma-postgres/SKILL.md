# prisma-postgres

## Mission

Implement the product's logical data contract as a valid Prisma 6 schema on PostgreSQL, plus deterministic, bounded preview seed data. The contract (entities, fields, relations) is product truth; `prisma/schema.prisma` is its implementation.

## Repository discovery

- Read `prisma/schema.prisma` and `prisma/seed.ts` in one `read_files` call.
- The starter defines `User` (email, name, passwordHash, role) and `enum Role`; Auth.js depends on them. Keep them and extend `Role` only with roles the spec names.
- Check `lib/db.ts`: the application imports `prisma` from there. Do not create another client.

## Implementation playbook

Schema rules:
- Every model: `id String @id @default(cuid())`, `createdAt DateTime @default(now())`, `updatedAt DateTime @updatedAt`.
- Money: `Decimal @db.Decimal(10, 2)`. Long text: `String @db.Text`. Slugs and emails: `@unique`.
- Enums are PascalCase names with UPPER_CASE values; give a `@default` for status fields.
- Relations: the child holds the foreign key.
```prisma
model Product {
  id         String   @id @default(cuid())
  name       String
  slug       String   @unique
  price      Decimal  @db.Decimal(10, 2)
  category   Category @relation(fields: [categoryId], references: [id], onDelete: Restrict)
  categoryId String
  items      CartItem[]
  createdAt  DateTime @default(now())
  updatedAt  DateTime @updatedAt
  @@index([categoryId])
}
```
- Required relations use `Cascade` (owned children) or `Restrict` (reference data). Optional relations use `SetNull` and a nullable foreign key.
- Two relations between the same models need explicit `@relation("Name")` on both sides.
- Use `@@unique([cartId, productId])` for join rows that must not repeat.

Seed rules (`prisma/seed.ts`):
- Keep `seedPreviewAccounts()` unchanged; add product data in `seedPreviewData()`.
- Deterministic: fixed arrays of realistic records, no `Math.random`, no faker.
- Idempotent: `deleteMany()` children before parents, then `createMany` / nested `create`.
- Bounded: tens of records, not thousands. Realistic names, descriptions and prices for the product.
- Image URLs: stable `https://images.unsplash.com/photo-<id>?w=800&q=80` URLs or files under `public/`.
```ts
async function seedPreviewData() {
  await prisma.cartItem.deleteMany();
  await prisma.product.deleteMany();
  await prisma.category.deleteMany();
  const apparel = await prisma.category.create({ data: { name: 'Apparel', slug: 'apparel' } });
  await prisma.product.createMany({ data: [
    { name: 'Merino Crew Sweater', slug: 'merino-crew-sweater', price: 89, categoryId: apparel.id, description: '...', imageUrl: 'https://images.unsplash.com/photo-...?w=800&q=80' },
  ] });
}
```

## Common failure modes

- Missing back-relation field on the parent model (Prisma validate error P1012).
- `SetNull` on a required relation.
- Referencing a model that is not defined, or renaming the starter `User` fields.
- Seed code that uses fields not in the schema: run `npx prisma generate` and `npx tsc --noEmit` after editing both.

## Verification

- `npx prisma validate` prints that the schema is valid.
- `npx prisma generate` succeeds.
- `npx tsc --noEmit` passes (it type-checks `prisma/seed.ts` against the generated client).
- Every entity and relation in the data contract exists in the schema.

## Completion criteria

The schema implements the whole data contract, validates and generates, and the seed creates realistic bounded preview data for every entity the core journeys need.
