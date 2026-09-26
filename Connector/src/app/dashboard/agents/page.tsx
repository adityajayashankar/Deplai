import { redirect } from 'next/navigation';
import { getAuthenticatedUser } from '@/lib/auth';
import AgentChat from '@/features/deplai-build/AgentChat';

export default async function AgentsPage() {
  if (!await getAuthenticatedUser()) redirect('/auth/login');
  return (
    <main className="h-full min-h-0 overflow-hidden">
      <AgentChat />
    </main>
  );
}
