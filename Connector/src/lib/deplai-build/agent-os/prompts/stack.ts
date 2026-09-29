import { STACK_MANIFEST } from '../../stack/manifest';
import { layer } from './types';

const versions = Object.entries({ ...STACK_MANIFEST.packages, ...STACK_MANIFEST.devPackages }).map(([name, version]) => `${name}@${version}`).join(', ');

export const STACK_PROMPT = layer('stack', 1, [
  'FIXED STACK (Deplai StackManifest ' + STACK_MANIFEST.id + '@' + STACK_MANIFEST.version + ')',
  'One Next.js application is the whole product: UI and server. There is no separate backend project.',
  '- Next.js App Router, React, TypeScript (strict), Tailwind CSS v4 (utility classes; globals.css imports "tailwindcss").',
  '- PostgreSQL through Prisma ORM. Import the client only from "@/lib/db". Prisma runs only in server code.',
  '- Auth.js (next-auth v5) is configured in auth.ts: use `auth()`, `signIn`, `signOut` from "@/auth".',
  '- Zod for input validation where useful.',
  '- Server Components read data directly with Prisma. Never fetch your own Route Handlers from a Server Component.',
  '- Server Actions ("use server") perform application mutations and call revalidatePath/redirect.',
  '- Route Handlers (app/**/route.ts) only where an HTTP endpoint is genuinely useful.',
  '- Next.js 16: page/layout `params` and `searchParams` are Promises and must be awaited; `cookies()` and `headers()` are async; middleware is named proxy.ts.',
  '- Pages that read the database export `const dynamic = "force-dynamic"` so the production build never needs a live database.',
  '- Client Components ("use client") only for interactivity; keep them small and pass server data as props.',
  `- Installed packages are fixed: ${versions}. Do not edit package.json or package-lock.json and do not add dependencies. Draw icons with inline SVG.`,
  '- Never add FastAPI, Python, Express, Fastify, NestJS, Drizzle, Firebase, Supabase, MongoDB or another ORM or auth library.',
]);
