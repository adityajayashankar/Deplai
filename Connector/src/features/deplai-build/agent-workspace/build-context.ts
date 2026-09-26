export type BuildContextPhase = 'idle' | 'asking' | 'writing' | 'done';

export type BuildContextQuality = {
  runtime: boolean;
  intent: boolean;
  coverage: boolean;
  visual: boolean;
  identity: boolean;
  assumptions?: boolean;
  product?: boolean;
  code?: boolean;
  responsive?: boolean;
};

export type BuildContextInput = {
  request: string;
  phase: BuildContextPhase;
  busy: boolean;
  error: string;
  interview: {
    understanding: string;
    questions: Array<{
      id: string;
      prompt: string;
      recommendationId: string;
      options: Array<{ id: string; label: string }>;
    }>;
  } | null;
  choices: Record<string, string>;
  custom: Record<string, string>;
  codebase: {
    note: string;
    decisions: Array<{ question: string; answer: string }>;
    diagnostics?: {
      version: number;
      buildSpecId: string;
      plannerSummary?: string;
    };
    quality?: BuildContextQuality;
  } | null;
};

export type BuildContextNote = {
  id: string;
  label: string;
  detail?: string;
  state: 'done' | 'current';
};

export type BuildContextSection = {
  id: string;
  heading: string;
  items: Array<{ id: string; title: string; body: string }>;
};

export type BuildContextModel = {
  title: string;
  summary: string;
  stage: string;
  notes: BuildContextNote[];
  sections: BuildContextSection[];
};

export const QUALITY_LABELS: Array<{ key: keyof BuildContextQuality; label: string }> = [
  { key: 'intent', label: 'Intent matches the request' },
  { key: 'assumptions', label: 'Assumptions are safe' },
  { key: 'coverage', label: 'Requirements are covered' },
  { key: 'runtime', label: 'Runtime structure was checked' },
  { key: 'identity', label: 'Preview belongs to this build' },
  { key: 'product', label: 'Product review passed' },
  { key: 'visual', label: 'Rendered visual review passed' },
  { key: 'code', label: 'Code review passed' },
  { key: 'responsive', label: 'Responsive review passed' },
];

export function qualityReady(quality: BuildContextQuality | undefined): boolean {
  if (!quality) return false;
  return QUALITY_LABELS.every((item) => quality[item.key] === true);
}

function titleFrom(request: string) {
  const cleaned = request.replace(/\s+/g, ' ').trim();
  if (!cleaned) return 'New conversation';
  return cleaned.length > 72 ? `${cleaned.slice(0, 69)}…` : cleaned;
}

function stageLabel(input: BuildContextInput, ready: boolean) {
  if (/paused/i.test(input.error)) return 'Build paused';
  if (input.error) return 'Blocked';
  if (input.busy && input.phase === 'asking' && !input.interview) return 'Working';
  if (input.phase === 'writing' || (input.busy && input.phase === 'asking' && input.interview)) return input.phase === 'writing' ? 'Building' : 'Working';
  if (input.phase === 'asking') return 'Clarifying';
  if (input.phase === 'done' && ready) return 'Ready to review';
  if (input.phase === 'done') return 'Blocked';
  return 'Ready';
}

function answerLabel(input: BuildContextInput, questionId: string, recommendationId: string, options: Array<{ id: string; label: string }>) {
  const typed = input.custom[questionId]?.trim();
  if (typed) return typed;
  const selected = input.choices[questionId];
  return options.find((option) => option.id === selected)?.label
    || options.find((option) => option.id === recommendationId)?.label
    || '';
}

export function toBuildContext(input: BuildContextInput): BuildContextModel | null {
  const request = input.request.trim();
  if (!request && input.phase === 'idle' && !input.error) return null;

  const ready = qualityReady(input.codebase?.quality);
  const notes: BuildContextNote[] = [];
  const sections: BuildContextSection[] = [];

  if (request) {
    sections.push({
      id: 'specification',
      heading: 'Build specification',
      items: [{
        id: 'request',
        title: input.codebase?.diagnostics ? `Version ${input.codebase.diagnostics.version}` : 'Request',
        body: input.codebase?.diagnostics?.plannerSummary
          ? `${request}\n\n${input.codebase.diagnostics.plannerSummary}`
          : request,
      }],
    });
  }

  if (input.codebase?.diagnostics) {
    notes.push({
      id: 'spec',
      label: `Specification v${input.codebase.diagnostics.version}`,
      state: 'done',
    });
  }

  if (input.codebase?.decisions.length) {
    notes.push(...input.codebase.decisions.map((decision, index) => ({
      id: `decision-${index}`,
      label: decision.answer,
      detail: decision.question,
      state: 'done' as const,
    })));
    sections.push({
      id: 'decisions',
      heading: 'Accepted decisions',
      items: input.codebase.decisions.map((decision, index) => ({
        id: `decision-${index}`,
        title: decision.question,
        body: decision.answer,
      })),
    });
  } else if (input.interview?.questions.length) {
    const selected = input.interview.questions.flatMap((question) => {
      const label = answerLabel(input, question.id, question.recommendationId, question.options);
      if (!label) return [];
      return [{
        id: question.id,
        label,
        detail: question.prompt,
        state: input.phase === 'asking' ? 'current' as const : 'done' as const,
      }];
    });
    notes.push(...selected);
    if (selected.length) {
      sections.push({
        id: 'decisions',
        heading: input.phase === 'asking' ? 'Selected answers' : 'Accepted decisions',
        items: selected.map((item) => ({ id: item.id, title: item.detail || item.label, body: item.label })),
      });
    }
  }

  if (input.phase === 'writing') {
    notes.push({ id: 'building', label: 'Build in progress', state: 'current' });
  }

  if (input.codebase?.quality) {
    notes.push({
      id: 'quality',
      label: ready ? 'Quality checks passed' : 'Quality checks incomplete',
      state: ready ? 'done' : 'current',
    });
    sections.push({
      id: 'quality',
      heading: 'Quality checks',
      items: QUALITY_LABELS.map((item) => ({
        id: item.key,
        title: item.label,
        body: input.codebase?.quality?.[item.key] ? 'Passed' : 'Not passed',
      })),
    });
  }

  if (input.error) {
    notes.push({
      id: 'error',
      label: /paused/i.test(input.error) ? 'Build paused' : 'Blocked',
      detail: input.error.split('\n')[0],
      state: 'current',
    });
  }

  if (!notes.length && request) {
    notes.push({ id: 'request', label: titleFrom(request), state: 'current' });
  }

  const summary = input.codebase?.note || input.interview?.understanding || '';

  return {
    title: titleFrom(request),
    summary,
    stage: stageLabel(input, ready),
    notes,
    sections,
  };
}
