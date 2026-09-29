import { redirect } from 'next/navigation';
import { getAuthenticatedUser } from '@/lib/auth';
import AgentChat from '@/features/deplai-build/AgentChat';

const CONVERSATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PANELS = new Set(['preview', 'files', 'logs', 'checks', 'api', 'database']);

export default async function AgentConversationPage({
  params,
  searchParams,
}: {
  params: Promise<{ conversationId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  if (!await getAuthenticatedUser()) redirect('/auth/login');
  const { conversationId } = await params;
  if (!CONVERSATION_ID.test(conversationId)) redirect('/dashboard/agents');
  const query = await searchParams;
  const panel = typeof query.panel === 'string' && PANELS.has(query.panel) ? query.panel : undefined;
  const build = typeof query.build === 'string' && (/^[1-9]\d{0,3}$/.test(query.build) || CONVERSATION_ID.test(query.build)) ? query.build.toLowerCase() : undefined;
  return (
    <main className="h-full min-h-0 overflow-hidden">
      <AgentChat conversationId={conversationId.toLowerCase()} initialPanel={panel} initialBuild={build} />
    </main>
  );
}
