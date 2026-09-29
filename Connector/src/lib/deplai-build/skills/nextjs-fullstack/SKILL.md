# nextjs-fullstack

## Mission

Build the product as one Next.js 16 App Router application in which the same codebase renders the UI and runs the server logic. Server Components read data with Prisma, Server Actions perform mutations, and Route Handlers exist only where an HTTP endpoint is useful. The stack is fixed by Deplai; this skill teaches how to use it well.

## Repository discovery

- Read `prisma/schema.prisma` before writing any query so field names, relations and enums match.
- Read `app/layout.tsx`, `app/page.tsx`, `lib/db.ts` and `auth.ts` to learn the existing shell, Prisma client import and auth helpers.
- Use `project_tree` once to see existing routes under `app/` and components under `components/`.
- Search for existing Server Actions (`"use server"`) and shared components before creating new ones.

## Implementation playbook

Structure:
- `app/layout.tsx` owns the global shell: header with navigation, main container, footer. Put the navigation in `components/site-header.tsx`.
- One folder per route: `app/products/page.tsx`, `app/products/[slug]/page.tsx`, `app/admin/products/page.tsx`.
- Server Actions live in `app/actions/<feature>.ts` with `"use server"` at the top of the file.
- Shared UI in `components/`; small pure helpers (price formatting) in `lib/`.

Reading data (Server Components):
```tsx
import { prisma } from '@/lib/db';
export const dynamic = 'force-dynamic';
export default async function Page({ searchParams }: { searchParams: Promise<{ category?: string }> }) {
  const { category } = await searchParams;
  const products = await prisma.product.findMany({ where: category ? { category: { slug: category } } : {}, include: { category: true }, orderBy: { name: 'asc' } });
  return <ProductGrid products={products} />;
}
```
- Dynamic route params are Promises: `{ params }: { params: Promise<{ slug: string }> }` then `const { slug } = await params;`. Call `notFound()` when a record is missing.
- Convert `Decimal` values before passing to Client Components: `Number(product.price)`. Dates to ISO strings.

Mutations (Server Actions):
```ts
'use server';
import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { z } from 'zod';
import { prisma } from '@/lib/db';
const input = z.object({ name: z.string().min(1), price: z.coerce.number().positive() });
export async function createProduct(formData: FormData) {
  const data = input.parse(Object.fromEntries(formData));
  await prisma.product.create({ data: { ...data } });
  revalidatePath('/admin/products');
  redirect('/admin/products');
}
```
- Use `<form action={createProduct}>` so forms work without client JavaScript. Bind ids with `action.bind(null, id)`.
- Use `useActionState` in a small Client Component only when the form must show inline validation errors.
- Session-scoped state (a cart) uses an httpOnly cookie: `const store = await cookies(); store.get('cart')?.value`; set it inside a Server Action with `store.set('cart', id, { httpOnly: true, sameSite: 'lax', path: '/' })`.

Search and filters: drive them with `searchParams` and plain `<Link href="?category=x">` or a GET `<form>`; this keeps URLs shareable and server-rendered.

Route Handlers: `app/api/<name>/route.ts` exporting `GET`/`POST` returning `NextResponse.json`. Keep `app/api/health/route.ts` unchanged.

## Common failure modes

- Fetching `http://localhost/api/...` from a Server Component: read with Prisma instead.
- Forgetting `await` on `params`, `searchParams` or `cookies()` (Next.js 16 makes them async).
- Importing `@/lib/db` or `@/auth` into a `"use client"` file: pass data as props or call a Server Action.
- Passing Prisma `Decimal` or `Date` objects into Client Components.
- Static prerender of a database page at build time: add `export const dynamic = 'force-dynamic'`.
- `next/image` with remote URLs: the starter sets `images.unoptimized`, but prefer a plain `<img>` with width/height and `object-cover` classes for seed images.

## Verification

- `npx tsc --noEmit` passes with no errors.
- `npm run build` completes; every database-reading page is marked dynamic (ƒ) in the route table.
- Every page in the product spec exists as a route and is linked from navigation or from a parent page.
- Every form submits to a Server Action or Route Handler that changes persisted state and revalidates the affected path.

## Completion criteria

The task is complete when all product pages render real data from Prisma, every workflow in the spec performs a real mutation, navigation reaches every page, and TypeScript plus the production build pass.
