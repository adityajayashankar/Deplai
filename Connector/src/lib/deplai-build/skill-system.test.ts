import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { REQUIRED_SKILL_SECTIONS, SKILL_IDS, SkillRegistryError, assertKnownSkills, loadSkill, parseSkillMarkdown, sectionDropRank, skillPrompt, skillPromptReport, type SkillSection } from './agent-context';
import type { AgentModel, AgentModelTurn } from './agent-model';
import { executeBuildTask } from './task-executor';
import type { BuildTask } from './task-graph';
import type { BuildScope } from './contracts';

const scope: BuildScope = { owner_user_id: 'user1', organization_id: 'org1', project_id: 'proj1', session_id: 'sess1' };
const revision = 'b'.repeat(40);
const usage = { inputTokens: 4, outputTokens: 4, cachedTokens: 0 };

function turn(partial: Partial<AgentModelTurn> = {}): AgentModelTurn {
  return { text: '', toolCalls: [], usage, ...partial };
}

function done(summary: string): AgentModelTurn {
  return turn({ finishReason: 'stop', toolCalls: [{ id: 'complete', name: 'complete_task', arguments: { summary, verificationEvidence: [summary] } }] });
}

function buildTask(partial: Partial<BuildTask> & Pick<BuildTask, 'id' | 'specialist' | 'objective' | 'required_skills' | 'write_paths' | 'expected_artifacts'>): BuildTask {
  return {
    title: partial.objective,
    dependencies: [],
    input_artifacts: [],
    read_paths: partial.write_paths,
    required_tools: ['read', 'edit'],
    acceptance_criteria: ['accept-task'],
    verification_commands: [['node', '--test']],
    rollback_boundary: partial.write_paths[0],
    parallel: false,
    checkpoint_required: true,
    runtime_changes: [],
    ...partial,
  };
}

function section(partial: Partial<SkillSection> & Pick<SkillSection, 'slug' | 'priority'>): SkillSection {
  return { heading: partial.slug, body: 'body', triggers: [], ...partial };
}

const meta = {
  id: 'react',
  version: 2,
  description: 'fixture',
  tags: ['ui'],
  sections: { 'vendor-notes': { priority: 'normal' as const, triggers: ['vendor'] } },
};

function fixtureMarkdown(extra = '## Vendor notes\nKeep this vendor note.\n'): string {
  const required = [
    ['Mission', 'Serve the task.'],
    ['Repository discovery', 'Read the repo.'],
    ['Implementation playbook', 'x'.repeat(400)],
    ['Verification', 'y'.repeat(200)],
    ['Completion criteria', 'Done when checked.'],
  ];
  return `# react\n\n${required.map(([heading, body]) => `## ${heading}\n${body}`).join('\n\n')}\n\n${extra}`;
}

test('skill parser returns versioned sections and tolerates an unknown section', () => {
  const skill = parseSkillMarkdown('react', fixtureMarkdown(), meta);
  assert.equal(skill.version, 2);
  assert.equal(skill.bySlug.mission.priority, 'critical');
  assert.equal(skill.bySlug.verification.priority, 'critical');
  assert.equal(skill.bySlug['vendor-notes'].priority, 'normal');
  assert.deepEqual(skill.bySlug['vendor-notes'].triggers, ['vendor']);
  assert.equal(skill.sections.map(item => item.slug).includes('vendor-notes'), true);
  assert.throws(() => parseSkillMarkdown('react', '## Mission\nonly\n', meta), SkillRegistryError);
  assert.throws(() => parseSkillMarkdown('react', fixtureMarkdown(), { ...meta, sections: { mission: { priority: 'urgent' as 'critical', triggers: [] } } }), /unknown priority/);
  const first = sectionDropRank(section({ slug: 'references', priority: 'reference' }), '');
  const middle = sectionDropRank(section({ slug: 'debugging-strategy', priority: 'high' }), '');
  const last = sectionDropRank(section({ slug: 'verification', priority: 'critical' }), 'migration failure');
  const matched = sectionDropRank(section({ slug: 'migrations', priority: 'normal', triggers: ['migration'] }), 'migration failure');
  assert.ok(first < middle && middle < matched && matched < last);
  assert.deepEqual(
    [sectionDropRank(section({ slug: 'references', priority: 'reference' }), 'docs'), sectionDropRank(section({ slug: 'verification', priority: 'critical' }), 'docs')],
    [sectionDropRank(section({ slug: 'references', priority: 'reference' }), 'docs'), sectionDropRank(section({ slug: 'verification', priority: 'critical' }), 'docs')],
  );
});

test('trusted skills have versioned playbooks and reject shallow files', async () => {
  for (const id of SKILL_IDS) {
    const skill = await loadSkill(id);
    assert.equal(skill.version, 2, id);
    assert.equal(skill.id, id);
    for (const slug of REQUIRED_SKILL_SECTIONS) {
      assert.ok((skill.bySlug[slug]?.body.length ?? 0) > 80, `${id} ${slug}`);
    }
    const meaningful = skill.sections.map(item => item.body).join(' ').replace(/\s+/g, ' ').trim();
    assert.ok(meaningful.length >= 500, id);
    assert.doesNotMatch(skill.sections.map(item => item.body).join('\n'), /Follow best practices|Write clean code|Ensure scalability|Test thoroughly/i, id);
  }
  await assert.rejects(() => loadSkill('terraform'), /Unknown skill/);
  assert.throws(() => assertKnownSkills(['../postgres']), /trusted skill registry/);
});

test('frontend, form, and pages-router selections stay on the owning skills', async () => {
  const frontend = await skillPrompt(['react', 'nextjs', 'accessibility'], {
    objective: 'Implement the approved screens against the finalized contracts.',
    specialist: 'frontend-engineer',
  });
  assert.match(frontend, /# Skill react@2/);
  assert.match(frontend, /# Skill nextjs@2/);
  assert.match(frontend, /# Skill accessibility@2/);
  assert.match(frontend, /Do not mirror props into state/);
  assert.match(frontend, /If the repository uses the Pages Router, preserve it/);
  assert.match(frontend, /Prefer native interactive elements before ARIA/);
  assert.match(frontend, /loading, error, and empty/);
  assert.equal(frontend.includes('consumer group'), false);
  assert.equal(frontend.includes('Always use the App Router'), false);

  const form = await skillPromptReport(['react', 'accessibility'], {
    objective: 'Improve React form accessibility',
    specialist: 'frontend-engineer',
  });
  assert.equal(form.injections.find(item => item.id === 'react')?.included.includes('forms'), true);
  assert.equal(form.injections.find(item => item.id === 'accessibility')?.included.includes('forms-and-errors'), true);
  assert.equal(form.injections.find(item => item.id === 'accessibility')?.included.includes('keyboard-and-focus'), true);
  assert.match(form.text, /## Verification/);
  const unrelated = await skillPromptReport(['react'], { objective: 'information architecture format' });
  assert.equal(unrelated.injections[0].included.includes('forms'), false);

  const pages = await skillPrompt(['nextjs'], {
    objective: 'Add a settings page to the existing Pages Router app',
    architecture: 'frontend: Next.js Pages Router',
  });
  assert.match(pages, /If the repository uses the Pages Router, preserve it/);
  assert.equal(pages.includes('Always use the App Router'), false);
  assert.equal(pages.includes('Always use Next.js App Router'), false);
});

test('postgres migration, api, browser, and accessibility selections omit unrelated sections', async () => {
  const migration = await skillPromptReport(['postgres'], { objective: 'Fix PostgreSQL migration failure', specialist: 'database-architect' });
  const again = await skillPromptReport(['postgres'], { objective: 'Fix PostgreSQL migration failure', specialist: 'database-architect' });
  assert.deepEqual(migration.injections, again.injections);
  const postgres = migration.injections[0];
  assert.equal(postgres.version, 2);
  for (const slug of ['schema-design', 'migrations', 'transactions', 'verification', 'implementation-playbook']) {
    assert.equal(postgres.included.includes(slug), true, slug);
  }
  for (const slug of ['full-text-search', 'jsonb', 'pagination']) assert.equal(postgres.included.includes(slug), false, slug);
  assert.match(migration.text, /## Migrations/);
  assert.match(migration.text, /## Transactions/);
  assert.match(migration.text, /## Verification/);
  assert.equal(migration.text.includes('## Full-text search'), false);
  assert.equal(migration.text.includes('consumer group'), false);

  const api = await skillPromptReport(['api-design'], { objective: 'Add a paginated invoices endpoint', specialist: 'backend-engineer' });
  assert.equal(api.injections[0].included.includes('implementation-playbook'), true);
  assert.equal(api.injections[0].included.includes('verification'), true);
  assert.equal(api.injections[0].included.includes('pagination-and-filters'), true);
  assert.match(api.text, /401 means the caller is unauthenticated/);

  const browser = await skillPromptReport(['playwright'], { objective: 'Exercise the primary pages in a browser', specialist: 'browser-qa' });
  assert.equal(browser.injections[0].included.includes('waiting-and-readiness'), true);
  assert.equal(browser.injections[0].included.includes('screenshots-and-viewports'), true);
  assert.match(browser.text, /web-first assertions/);
  assert.match(browser.text, /Do not treat a passing DOM query as evidence the flow works/);
  assert.equal(browser.text.includes('## Full-text search'), false);

  const repair = await skillPromptReport(['accessibility'], { objective: 'Fix inaccessible mobile modal', specialist: 'debug-repair' });
  for (const slug of ['keyboard-and-focus', 'dialogs-and-menus', 'verification']) {
    assert.equal(repair.injections[0].included.includes(slug), true, slug);
  }
  assert.match(repair.text, /keyboard-only pass/i);
  assert.match(repair.text, /accessible name/i);
});

test('a tight budget keeps verification and drops references first', async () => {
  const query = { objective: 'Fix PostgreSQL migration failure' };
  const wide = await skillPromptReport(['postgres'], 200_000, query);
  assert.equal(wide.injections[0].included.includes('references'), true);
  let tight: Awaited<ReturnType<typeof skillPromptReport>> | null = null;
  for (let budget = 1_000; budget <= 20_000; budget += 250) {
    try {
      const report = await skillPromptReport(['postgres'], budget, query);
      if (report.injections[0].included.includes('verification') && report.injections[0].included.includes('implementation-playbook') && report.injections[0].omitted.includes('references')) {
        tight = report;
        break;
      }
    } catch (error) {
      assert.equal(error instanceof SkillRegistryError && error.code === 'SKILL_LIMIT', true);
    }
  }
  assert.ok(tight);
  assert.equal(tight.injections[0].omitted.includes('verification'), false);
  assert.match(tight.text, /## Verification/);
  assert.equal(tight.text.includes('## References'), false);
  const empty = await skillPromptReport(['redis'], 20_000, {});
  assert.match(empty.text, /## Verification/);
  assert.ok(empty.text.length > 200);
});

test('migration and browser tasks inject the selected sections into the production model request', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'deplai-skill-v2-'));
  try {
    const systems: string[] = [];
    const model: AgentModel = { async complete(input) {
      systems.push(input.messages[0]?.content ?? '');
      if (input.messages.some(message => message.role === 'tool' && message.content.startsWith('Updated'))) return done('done');
      const artifact = /Expected artifacts:\n- (\S+)/.exec(input.messages.map(message => message.content).join('\n'))?.[1];
      return turn({ toolCalls: [{ id: 'w', name: 'write', arguments: { path: artifact, content: 'export const done = true;\n' } }] });
    } };
    const migration = await executeBuildTask({
      task: buildTask({
        id: 'task-migration',
        specialist: 'database-architect',
        objective: 'Fix PostgreSQL migration failure',
        required_skills: ['postgres'],
        write_paths: ['database'],
        expected_artifacts: ['database/schema.sql'],
      }),
      model,
      conversationId: 'conv-skill-v2',
      buildSpecId: 'spec-skill-v2',
      buildSpecVersion: 2,
      executionId: 'exec-skill-v2',
      scope,
      revision,
      worktreeRoot: root,
      architectureSummary: 'database: PostgreSQL',
    });
    assert.equal(migration.status, 'completed');
    assert.match(systems[0], /# Skill postgres@2/);
    assert.match(systems[0], /## Migrations/);
    assert.match(systems[0], /## Transactions/);
    assert.match(systems[0], /## Verification/);
    assert.equal(systems[0].includes('## Full-text search'), false);
    assert.equal(migration.trace.skillInjections[0]?.version, 2);
    assert.equal(migration.trace.skillInjections[0]?.omitted.includes('full-text-search'), true);
    const browser = await executeBuildTask({
      task: buildTask({
        id: 'task-browser',
        specialist: 'browser-qa',
        objective: 'Exercise the primary pages in a browser',
        required_skills: ['playwright'],
        write_paths: ['testing/browser'],
        expected_artifacts: ['testing/browser/flow.spec.ts'],
      }),
      model,
      conversationId: 'conv-skill-browser',
      buildSpecId: 'spec-skill-v2',
      buildSpecVersion: 2,
      executionId: 'exec-skill-browser',
      scope,
      revision,
      worktreeRoot: root,
    });
    assert.equal(browser.status, 'completed');
    assert.match(systems.at(-1) ?? '', /screenshots/);
    assert.match(systems.at(-1) ?? '', /web-first assertions/);
    const blocked = await executeBuildTask({
      task: buildTask({
        id: 'task-unknown',
        specialist: 'backend-engineer',
        objective: 'Implement an endpoint.',
        required_skills: ['not-a-skill'],
        write_paths: ['apps/api'],
        expected_artifacts: ['apps/api/route.ts'],
      }),
      model: { async complete() { throw new Error('model should not be called'); } },
      conversationId: 'conv-skill-blocked',
      buildSpecId: 'spec-skill-v2',
      buildSpecVersion: 2,
      executionId: 'exec-skill-blocked',
      scope,
      revision,
      worktreeRoot: root,
    });
    assert.equal(blocked.status, 'blocked');
    assert.equal(blocked.code, 'UNKNOWN_SKILL');
    assert.equal(blocked.trace.modelCalls, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
