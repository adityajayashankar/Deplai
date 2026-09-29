import { installAgenticUpgradeProxy } from '@/lib/agentic-upgrade-proxy';
import { sweepOrphanWorktrees } from '@/lib/deplai-build/conversation-activity';

installAgenticUpgradeProxy();
void sweepOrphanWorktrees().catch(() => undefined);
