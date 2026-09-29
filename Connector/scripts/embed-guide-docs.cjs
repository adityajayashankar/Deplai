const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '../../docs/guide');
const outFile = path.resolve(__dirname, '../src/features/docs/guide-pages.ts');

// Only customer-facing pages belong here. README is deliberately excluded.
const groups = [
  {
    id: 'start',
    label: 'Getting Started',
    pages: [
      ['introduction', 'introduction.md', 'What is DeplAI?'],
      ['getting-started', 'getting-started.md', 'Create your first application'],
      ['workspace', 'workspace.md', 'Understanding your workspace'],
      ['preview', 'preview.md', 'Preview your application'],
      ['why-deplai', 'why-deplai.md', 'Why DeplAI'],
    ],
  },
  {
    id: 'build',
    label: 'Building Applications',
    pages: [
      ['writing-a-good-request', 'writing-a-good-request.md', 'Writing a good request'],
      ['how-it-works', 'how-it-works.md', 'How DeplAI builds applications'],
      ['application-data', 'application-data.md', 'Application data and demo content'],
      ['authentication-and-roles', 'authentication-and-roles.md', 'Authentication and roles'],
      ['automatic-improvement', 'automatic-improvement.md', 'Automatic application improvement'],
    ],
  },
  {
    id: 'work',
    label: 'Working With Your Application',
    pages: [
      ['files', 'files.md', 'Files'],
      ['versions', 'versions.md', 'Application versions'],
      ['checks', 'checks.md', 'Checks'],
      ['activity', 'activity.md', 'Activity'],
      ['download-code', 'download-code.md', 'Download code'],
    ],
  },
  {
    id: 'improve',
    label: 'Improving an Application',
    pages: [
      ['request-changes', 'request-changes.md', 'Request changes'],
      ['retry-a-build', 'retry-a-build.md', 'Retry a build'],
      ['ask-deplai-to-fix', 'ask-deplai-to-fix.md', 'Ask DeplAI to fix'],
      ['modify', 'modify.md', 'Modify an existing application'],
    ],
  },
  {
    id: 'quality',
    label: 'Application Quality',
    pages: [
      ['application-quality', 'application-quality.md', 'Application quality'],
    ],
  },
  {
    id: 'history',
    label: 'Projects and History',
    pages: [
      ['projects-and-history', 'projects-and-history.md', 'Projects, conversations, and history'],
    ],
  },
  {
    id: 'troubleshooting',
    label: 'Troubleshooting',
    pages: [
      ['troubleshooting', 'troubleshooting.md', 'Troubleshooting'],
    ],
  },
  {
    id: 'faq',
    label: 'FAQ and Reference',
    pages: [
      ['concepts', 'concepts.md', 'Terminology and concepts'],
      ['glossary', 'glossary.md', 'Frequently asked questions'],
    ],
  },
  {
    id: 'account',
    label: 'Account and Governance',
    pages: [
      ['billing', 'billing.md', 'Plans and billing'],
      ['organizations', 'organizations.md', 'Organizations'],
      ['security-and-data', 'security-and-data.md', 'Security and data handling'],
    ],
  },
];

const pages = groups.flatMap((group) => group.pages.map(([slug, file, label]) => ({
  slug,
  file,
  label,
  group: group.id,
  eyebrow: group.label,
})));

const entries = pages.map((page) => {
  const { file, ...meta } = page;
  const markdown = fs.readFileSync(path.join(root, file), 'utf8').replace(/\r\n/g, '\n');
  const titleMatch = markdown.match(/^#\s+(.+)$/m);
  const summaryLine = markdown
    .split('\n')
    .find((line) => line.trim() && !line.startsWith('#') && !line.startsWith('```'));
  return { ...meta, title: titleMatch ? titleMatch[1].trim() : page.label, summary: (summaryLine || '').trim(), markdown };
});

const groupMetadata = groups.map(({ id, label, pages: groupPages }) => ({
  id,
  label,
  slugs: groupPages.map(([slug]) => slug),
}));

const body = `/* Generated from docs/guide. Re-run: node scripts/embed-guide-docs.cjs */

export type GuideGroupId = ${groups.map(({ id }) => `'${id}'`).join(' | ')};

export type GuidePage = {
  slug: string;
  group: GuideGroupId;
  label: string;
  eyebrow: string;
  title: string;
  summary: string;
  markdown: string;
};

export const GUIDE_PAGES: GuidePage[] = ${JSON.stringify(entries, null, 2)};

export const GUIDE_GROUPS: Array<{ id: GuideGroupId; label: string; slugs: string[] }> = ${JSON.stringify(groupMetadata, null, 2)};

export const DEFAULT_GUIDE_SLUG = 'introduction';

export function getGuidePage(slug: string | undefined | null): GuidePage {
  return GUIDE_PAGES.find((page) => page.slug === slug) || GUIDE_PAGES[0];
}
`;

fs.mkdirSync(path.dirname(outFile), { recursive: true });
fs.writeFileSync(outFile, body);
console.log(`Wrote ${outFile} (${entries.length} pages)`);
