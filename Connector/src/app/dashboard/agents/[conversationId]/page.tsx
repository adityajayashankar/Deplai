import { redirect } from 'next/navigation';
import { getAuthenticatedUser } from '@/lib/auth';
import AgentChat from '@/features/deplai-build/AgentChat';

const CONVERSATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export default async function AgentConversationPage({ params }: { params: Promise<{ conversationId: string }> }) {
  if (!await getAuthenticatedUser()) redirect('/auth/login');
  const { conversationId } = await params;
  if (!CONVERSATION_ID.test(conversationId)) redirect('/dashboard/agents');
  return (
    <main className="h-full min-h-0 overflow-hidden">
      <AgentChat conversationId={conversationId.toLowerCase()} />
    </main>
  );
}
