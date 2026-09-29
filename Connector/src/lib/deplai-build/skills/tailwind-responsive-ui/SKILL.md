# tailwind-responsive-ui

## Mission

Give the product a clean, credible, responsive interface with Tailwind CSS v4 utility classes. Deplai screenshots every important page at 1440x900 and 390x844 and a visual evaluator judges hierarchy, spacing, typography, imagery and mobile behaviour. Aim for a polished product, not decoration.

## Repository discovery

- Read `app/globals.css` (it contains `@import "tailwindcss";`) and `app/layout.tsx`.
- Search `components/` for existing buttons, cards and headers before creating new ones; reuse them for consistency.

## Implementation playbook

Foundations:
- Page container: `mx-auto w-full max-w-6xl px-4 sm:px-6 lg:px-8`. Vertical rhythm: `py-10 sm:py-14`, sections separated by `space-y-10`.
- Type scale: page title `text-3xl sm:text-4xl font-semibold tracking-tight`, section title `text-xl font-semibold`, body `text-slate-600`, meta `text-sm text-slate-500`.
- One accent colour used consistently for primary actions (for example `bg-indigo-600 hover:bg-indigo-500 text-white`); neutrals from slate.
- Buttons: `inline-flex items-center justify-center rounded-lg px-4 py-2.5 text-sm font-semibold min-h-10 focus-visible:outline-2 focus-visible:outline-offset-2`.
- Inputs: `block w-full rounded-lg border border-slate-300 px-3 py-2 text-sm shadow-sm focus:border-indigo-500 focus:ring-2 focus:ring-indigo-200`, always with a visible `<label>`.
- Cards: `rounded-xl border border-slate-200 bg-white shadow-sm overflow-hidden`; images `aspect-[4/3] w-full object-cover`.

Responsive layout:
- Grids: `grid grid-cols-1 gap-6 sm:grid-cols-2 lg:grid-cols-3` (or `lg:grid-cols-4` for dense catalogs).
- Header: logo left, navigation right; on small screens wrap navigation below (`flex flex-wrap gap-x-6 gap-y-2`) or use a `<details>` menu. Never let the header overflow at 390px.
- Tables on mobile: wrap in `overflow-x-auto` inside the card, or switch to stacked cards with `sm:table`.
- Avoid fixed widths (`w-[800px]`); use `max-w-*` and `min-w-0` on flex children with long text; `break-words` on user content.

States:
- Empty state: an icon (inline SVG), one sentence and a primary action.
- Loading: `app/<route>/loading.tsx` with skeleton blocks (`animate-pulse rounded bg-slate-200`).
- Errors: inline form errors in `text-sm text-red-600`; `app/<route>/error.tsx` for page failures.

Product feel:
- A strong first screen: headline that names the product value, supporting sentence, primary call to action, real content below the fold.
- Realistic copy from the product domain. No lorem ipsum, no "Welcome to your app".

## Common failure modes

- Horizontal overflow on mobile from fixed widths, long unbroken strings or wide tables.
- Unstyled native forms and buttons.
- Inconsistent card heights from images without an aspect ratio.
- Huge empty hero areas with no content.

## Verification

- At 390px wide, `document.documentElement.scrollWidth` equals the viewport width (no horizontal scroll).
- Every interactive control is at least 40px tall and has a visible focus state.
- Every page has one clear heading, consistent spacing and a visible primary action.
- `npx tsc --noEmit` passes after UI changes.

## Completion criteria

Every page in the spec looks like a coherent product on desktop and mobile, with designed controls, consistent spacing and type, real empty/loading/error states and no horizontal overflow.
