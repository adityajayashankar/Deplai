import { NextResponse } from 'next/server';

export const dynamic = 'force-dynamic';

export function GET() {
  const read = (name: string) => process.env[name] ?? '';
  return NextResponse.json(
    {
      previewId: read('PREVIEW_ID'),
      executionId: read('EXECUTION_ID'),
      revisionId: read('REVISION_ID'),
      specVersion: read('SPEC_VERSION'),
    },
    { headers: { 'cache-control': 'no-store' } },
  );
}
