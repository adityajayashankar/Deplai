import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { STACK_MANIFEST } from '../stack/manifest';
import { DOMAIN_PACKS } from './domain-packs';
import { deterministicProductSpec } from './product-compiler';
import { renderPrismaSchema } from './prisma-schema';

const run = promisify(execFile);

const REQUESTS: Record<string, string> = {
  ecommerce: 'Build me a modern shopping website with a responsive storefront, product catalog, product detail pages, category filtering, shopping cart and a simple admin interface for managing products.',
  crm: 'Build a CRM for a small sales team with contacts, companies, a deal pipeline and an activity log.',
  booking: 'Build an appointment booking app for a hair salon where customers book services in available time slots.',
  'project-management': 'Build a project management tool with projects, a kanban task board, assignees and due dates.',
  inventory: 'Build an inventory management system with items, SKUs, stock levels per warehouse and suppliers.',
};

test('rendered Prisma schemas for every domain pack pass prisma validate', { timeout: 600_000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'deplai-prisma-'));
  try {
    for (const pack of DOMAIN_PACKS) {
      const spec = deterministicProductSpec(REQUESTS[pack.id] ?? `Build a ${pack.label} application.`);
      assert.equal(spec.category, pack.id, pack.id);
      await mkdir(path.join(root, pack.id), { recursive: true });
      await writeFile(path.join(root, pack.id, 'schema.prisma'), renderPrismaSchema(spec));
    }
    const script = [
      'set -e',
      'cd /tmp && npm init -y >/dev/null && npm install --no-audit --no-fund prisma@6.19.3 >/dev/null 2>&1',
      ...DOMAIN_PACKS.map(pack => `DATABASE_URL=postgresql://u:p@localhost:5432/db npx prisma validate --schema /schemas/${pack.id}/schema.prisma`),
    ].join('\n');
    const { stdout } = await run('docker', ['run', '--rm', '-e', 'PRISMA_HIDE_UPDATE_MESSAGE=1', '-v', `${root}:/schemas:ro`, STACK_MANIFEST.node.image, 'sh', '-c', script], { maxBuffer: 8 * 1024 * 1024, timeout: 540_000 });
    assert.equal((stdout.match(/is valid/g) ?? []).length, DOMAIN_PACKS.length, stdout);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
