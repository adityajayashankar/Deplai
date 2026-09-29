'use client';

import { DiffEditor, Editor, loader } from '@monaco-editor/react';
import { aw } from './tokens';

// Pinned monaco-editor copied to public/ by scripts/copy-monaco.ts; never the loader's CDN default.
loader.config({ paths: { vs: '/monaco/vs' } });

const LANGUAGE: Record<string, string> = {
  ts: 'typescript', tsx: 'typescript', mts: 'typescript', cts: 'typescript',
  js: 'javascript', jsx: 'javascript', mjs: 'javascript', cjs: 'javascript',
  json: 'json', css: 'css', scss: 'scss', html: 'html', md: 'markdown', mdx: 'markdown',
  yml: 'yaml', yaml: 'yaml', sql: 'sql', sh: 'shell', py: 'python', svg: 'xml', xml: 'xml',
  prisma: 'plaintext', env: 'plaintext', txt: 'plaintext',
};

export function languageFor(filePath: string): string {
  const name = filePath.split('/').pop() ?? filePath;
  if (name === 'Dockerfile') return 'dockerfile';
  return LANGUAGE[name.includes('.') ? name.split('.').pop()!.toLowerCase() : ''] ?? 'plaintext';
}

const OPTIONS = {
  readOnly: true,
  domReadOnly: true,
  minimap: { enabled: false },
  fontSize: 12,
  lineHeight: 20,
  scrollBeyondLastLine: false,
  automaticLayout: true,
  renderLineHighlight: 'none' as const,
  wordWrap: 'off' as const,
  contextmenu: false,
  fixedOverflowWidgets: true,
  scrollbar: { alwaysConsumeMouseWheel: false },
};

function Loading() {
  return <p className="p-5 text-[12.5px]" style={{ color: aw.codeText }}>Loading editor…</p>;
}

export default function MonacoCode({ path, contents, original }: { path: string; contents: string; original?: string | null }) {
  const language = languageFor(path);
  if (original != null) {
    return (
      <DiffEditor
        height="100%"
        theme="vs-dark"
        language={language}
        original={original}
        modified={contents}
        originalModelPath={`base/${path}`}
        modifiedModelPath={`head/${path}`}
        loading={<Loading />}
        options={{ ...OPTIONS, renderSideBySide: false, originalEditable: false, renderOverviewRuler: false }}
      />
    );
  }
  return <Editor height="100%" theme="vs-dark" language={language} path={path} value={contents} loading={<Loading />} options={OPTIONS} />;
}
