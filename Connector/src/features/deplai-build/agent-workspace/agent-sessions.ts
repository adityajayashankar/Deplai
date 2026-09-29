export type AgentSessionPhase = 'idle' | 'asking' | 'writing' | 'done';

export type AgentSessionRecord = {
  id: string;
  title: string;
  updatedAt: number;
  request: string;
  phase: AgentSessionPhase;
  interview: unknown;
  choices: Record<string, string>;
  custom: Record<string, string>;
  codebase: unknown;
  error: string;
  openFile: string;
  sentAttachments: Array<{ name: string; type: string }>;
};

const LIMIT = 8;

export function upsertSession(sessions: AgentSessionRecord[], next: AgentSessionRecord) {
  return [next, ...sessions.filter((item) => item.id !== next.id)].slice(0, LIMIT);
}

export function formatSessionWhen(updatedAt: number, now = Date.now()) {
  const delta = Math.max(0, now - updatedAt);
  if (delta < 60_000) return 'Just now';
  if (delta < 3_600_000) return `${Math.floor(delta / 60_000)}m ago`;
  if (delta < 86_400_000) return `${Math.floor(delta / 3_600_000)}h ago`;
  return new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' }).format(updatedAt);
}

export function legacySessions(items: Array<{ id?: unknown; title?: unknown }>, now = Date.now()): AgentSessionRecord[] {
  return items.flatMap((item) => {
    if (typeof item?.id !== 'string' || typeof item.title !== 'string' || !item.title.trim()) return [];
    return [{
      id: item.id,
      title: item.title,
      updatedAt: now,
      request: item.title,
      phase: 'idle' as const,
      interview: null,
      choices: {},
      custom: {},
      codebase: null,
      error: '',
      openFile: '',
      sentAttachments: [],
    }];
  }).slice(0, LIMIT);
}

export function readSessionList(raw: string | null, legacyRaw: string | null = null): AgentSessionRecord[] {
  const parsed = parseSessions(raw);
  if (parsed.length || !legacyRaw) return parsed;
  try {
    const legacy = JSON.parse(legacyRaw) as Array<{ id?: unknown; title?: unknown }>;
    return Array.isArray(legacy) ? legacySessions(legacy) : [];
  } catch {
    return [];
  }
}

function parseSessions(raw: string | null): AgentSessionRecord[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown[];
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((item) => {
      if (!item || typeof item !== 'object') return [];
      const session = item as Partial<AgentSessionRecord>;
      if (typeof session.id !== 'string' || typeof session.title !== 'string') return [];
      const phase: AgentSessionPhase = session.phase === 'asking' || session.phase === 'writing' || session.phase === 'done' ? session.phase : 'idle';
      return [{
        id: session.id,
        title: session.title,
        updatedAt: typeof session.updatedAt === 'number' ? session.updatedAt : Date.now(),
        request: typeof session.request === 'string' ? session.request : session.title,
        phase,
        interview: session.interview ?? null,
        choices: record(session.choices),
        custom: record(session.custom),
        codebase: session.codebase ?? null,
        error: typeof session.error === 'string' ? session.error : '',
        openFile: typeof session.openFile === 'string' ? session.openFile : '',
        sentAttachments: Array.isArray(session.sentAttachments) ? session.sentAttachments.flatMap((file) => {
          if (!file || typeof file !== 'object') return [];
          const name = (file as { name?: unknown }).name;
          const type = (file as { type?: unknown }).type;
          return typeof name === 'string' ? [{ name, type: typeof type === 'string' ? type : 'file' }] : [];
        }) : [],
      }];
    }).slice(0, LIMIT);
  } catch {
    return [];
  }
}

function record(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
}
