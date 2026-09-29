# ecommerce

## Mission

Deliver a credible online store: a storefront that sells, a browsable catalog, product detail pages, a working cart and a simple admin for managing products. Checkout payment integration is out of scope unless requested; an order confirmation that persists an Order is enough.

## Repository discovery

- Read the Prisma schema for Category, Product, Cart, CartItem and Order models and their field names.
- Read the spec pages and journeys: they define which routes and actions Deplai verifies.

## Implementation playbook

Storefront (`/`): hero with the store's value proposition and a "Shop now" link to `/products`, a featured products grid (4-8 items), a categories row linking to `/products?category=<slug>`.

Catalog (`/products`):
- Server-rendered grid of product cards: image (aspect ratio fixed), name, category, formatted price, link to `/products/<slug>`.
- Category filter as links or a GET form using `searchParams.category`; show the active filter and a "Clear" link. Optional search via `searchParams.q` with `contains` + `mode: 'insensitive'`.
- Empty result text: "No products match this filter."

Product detail (`/products/[slug]`): large image, name, price, description, stock or availability, an "Add to cart" form posting to a Server Action; `notFound()` for unknown slugs.

Cart:
- Identify the cart with an httpOnly `cart` cookie holding the Cart id; create the Cart lazily in the add-to-cart Server Action.
- Adding an existing product increments quantity (`upsert` on the unique `[cartId, productId]`).
- `/cart` lists items with quantity controls (update/remove Server Actions), line totals and an order total. Compute totals on the server with `Number(price) * quantity`.
- Show the item count in the header.
- "Checkout" creates an Order from the cart items (in a `prisma.$transaction`), clears the cart and shows a confirmation.

Admin (`/admin/products`, ADMIN role only):
- Table of products with name, category, price, stock and edit/delete actions.
- Create and edit forms with labelled inputs validated by zod; slug generated from the name when empty.
- Protect the page and every admin Server Action with `auth()` and a role check.

Formatting: `new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(value)` in a shared helper.

## Verification

- A shopper can browse `/products`, filter by category, open a product, add it to the cart and see it in `/cart` with the correct total.
- Updating quantity and removing items change the persisted cart.
- An admin can sign in, create a product, and see it in the admin list and the catalog.
- Prices are formatted consistently everywhere.

## Completion criteria

Every ecommerce journey in the spec completes against real database state, the storefront looks like a real shop on desktop and mobile, and admin actions are protected.
