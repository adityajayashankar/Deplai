import { randomUUID } from 'node:crypto';
import { inferField } from './assumption-policy';
import { classifyRequest } from './product-analyst';

export type InterviewOption = { id: string; label: string; detail: string };
export type InterviewQuestion = { id: string; field: string; prompt: string; recommendationId: string; options: InterviewOption[] };
export type ProductInterview = { id: string; understanding: string; questions: InterviewQuestion[] };
export type InterviewAnswer = { questionId: string; choice: string };
export type ProductDecision = { question: string; answer: string; choiceId: string; field: string };

type StoredInterview = ProductInterview & { userId: string; request: string; kind: ReturnType<typeof classifyRequest> };

const interviews = new Map<string, StoredInterview>();

export function acceptInterview(userId: string, request: string, modelOutput: string): ProductInterview {
  const text = request.trim();
  if (text.length < 8 || text.length > 2000) throw new Error('Describe the product in one specific request.');
  const parsed = parseInterview(modelOutput);
  const interview: StoredInterview = { id: randomUUID(), userId, request: text, kind: classifyRequest(text), understanding: parsed.understanding, questions: parsed.questions };
  interviews.set(interview.id, interview);
  if (interviews.size > 40) {
    const oldest = interviews.keys().next().value;
    if (oldest) interviews.delete(oldest);
  }
  return { id: interview.id, understanding: interview.understanding, questions: interview.questions };
}

export function parseInterview(modelOutput: string): { understanding: string; questions: InterviewQuestion[] } {
  const parsed = readJson(modelOutput);
  const understanding = typeof parsed.understanding === 'string' ? parsed.understanding.trim() : '';
  const questions = Array.isArray(parsed.questions) ? parsed.questions : [];
  if (understanding.length < 12 || understanding.length > 600) throw new Error('The model did not explain what it understood.');
  if (questions.length > 6) throw new Error('Ask at most six questions in one round.');
  return { understanding, questions: questions.map(parseQuestion) };
}

export function restoreInterview(userId: string, interview: ProductInterview, request: string) {
  const text = request.trim();
  if (text.length < 8 || text.length > 2000 || !interview?.id) throw new Error('These questions belong to another idea. Start again from your description.');
  const stored: StoredInterview = { id: interview.id, userId, request: text, kind: classifyRequest(text), understanding: interview.understanding, questions: interview.questions };
  interviews.set(stored.id, stored);
}

export function takeAnswers(userId: string, interviewId: string, answers: InterviewAnswer[]): { request: string; kind: StoredInterview['kind']; decisions: ProductDecision[] } {
  const interview = interviews.get(interviewId);
  if (!interview || interview.userId !== userId) throw new Error('These questions belong to another idea. Start again from your description.');
  if (!Array.isArray(answers)) throw new Error('Answer each question before any files are written.');
  if (!interview.questions.length) return { request: interview.request, kind: interview.kind, decisions: [] };
  const decisions = interview.questions.map(question => {
    const answer = answers.find(item => item.questionId === question.id);
    if (!answer || typeof answer.choice !== 'string') throw new Error('Answer each question before any files are written.');
    if (answer.choice.startsWith('custom:')) {
      const custom = answer.choice.slice('custom:'.length).trim().replace(/\s+/g, ' ').slice(0, 160);
      if (custom.length < 2) throw new Error('Type a short answer, or keep the recommendation.');
      return { question: question.prompt, answer: custom, choiceId: 'custom', field: question.field };
    }
    const option = question.options.find(item => item.id === answer.choice);
    if (!option) throw new Error('Choose one of the options, or type your own answer.');
    return { question: question.prompt, answer: option.label, choiceId: option.id, field: question.field };
  });
  return { request: interview.request, kind: interview.kind, decisions };
}

function parseQuestion(value: unknown, index: number): InterviewQuestion {
  const question = record(value);
  const id = slug(question.id, `question ${index + 1}`, `q${index + 1}`);
  const prompt = shortText(question.prompt, 140, `Question ${index + 1} is not a simple prompt.`);
  const options = Array.isArray(question.options) ? question.options.map((option, optionIndex) => parseOption(option, optionIndex)) : [];
  if (options.length < 2 || options.length > 6) throw new Error('Each question needs two to six options.');
  if (new Set(options.map(option => option.id)).size !== options.length) throw new Error('Option ids must be unique.');
  let recommendationId = slug(question.recommendationId, 'recommendation', options[0]?.id);
  if (!options.some(option => option.id === recommendationId)) recommendationId = options[0].id;
  const promptField = inferField(prompt);
  const field = typeof question.field === 'string' && question.field.trim() ? slug(question.field, 'field', promptField === 'note' ? id : promptField) : promptField === 'note' ? id : promptField;
  return { id, field, prompt, recommendationId, options };
}

function parseOption(value: unknown, index: number): InterviewOption {
  const option = record(value);
  return { id: slug(option.id, 'option', `option-${index + 1}`), label: shortText(option.label, 80, 'An option needs a short label.'), detail: shortText(option.detail, 180, 'An option needs a short explanation.') };
}

function readJson(modelOutput: string): Record<string, unknown> {
  const text = modelOutput.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  try {
    return record(JSON.parse(text));
  } catch {
    throw new Error('The model did not return JSON.');
  }
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('The model did not return an object.');
  return value as Record<string, unknown>;
}

function slug(value: unknown, label: string, fallback?: string) {
  const normalized = typeof value === 'string' ? value.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 41) : '';
  if (/^[a-z0-9][a-z0-9-]{0,40}$/.test(normalized)) return normalized;
  if (fallback && /^[a-z0-9][a-z0-9-]{0,40}$/.test(fallback)) return fallback;
  throw new Error(`Invalid ${label}.`);
}

function shortText(value: unknown, max: number, message: string) {
  if (typeof value !== 'string') throw new Error(message);
  const text = value.trim().replace(/\s+/g, ' ');
  if (text.length < 2 || text.length > max) throw new Error(message);
  return text;
}
