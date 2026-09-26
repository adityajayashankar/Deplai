'use client';

import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { ArrowUp, ChevronDown, FileIcon, Paperclip, Square, X } from 'lucide-react';
import { AgentNoticeCard } from './AgentTimelineParts';
import { aw, awFocus } from './tokens';

export type AgentMode = 'auto' | 'build' | 'secure' | 'deploy';

export type ComposerAttachment = {
  id: string;
  file: File;
  previewUrl?: string;
};

const MAX_ATTACHMENTS = 5;
const MAX_BYTES = 10 * 1024 * 1024;

const VIDEO_EXT = new Set([
  'mp4', 'webm', 'mov', 'avi', 'mkv', 'm4v', 'mpg', 'mpeg', 'wmv', 'flv', '3gp', 'ogv', 'ts', 'm2ts',
]);

const BLOCKED_MIME_PREFIXES = ['video/'];

function extensionOf(name: string) {
  const i = name.lastIndexOf('.');
  return i >= 0 ? name.slice(i + 1).toLowerCase() : '';
}

export function isVideoAttachment(file: File) {
  const mime = (file.type || '').toLowerCase();
  if (BLOCKED_MIME_PREFIXES.some((p) => mime.startsWith(p))) return true;
  return VIDEO_EXT.has(extensionOf(file.name));
}

export function isAllowedAttachment(file: File) {
  if (isVideoAttachment(file)) return false;
  if (file.size <= 0 || file.size > MAX_BYTES) return false;
  return true;
}

const MODES: Array<{ id: AgentMode; label: string; hint: string }> = [
  { id: 'auto', label: 'Auto', hint: 'Build from the request' },
  { id: 'build', label: 'Build', hint: 'Questions, implementation, and review' },
  { id: 'secure', label: 'Secure', hint: 'Security review is a separate workflow' },
  { id: 'deploy', label: 'Deploy', hint: 'Deploy stays a separate confirmation' },
];

function formatSize(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function AgentComposer({
  value,
  onChange,
  onSubmit,
  onStop,
  disabled,
  inputDisabled,
  canSendOverride,
  working,
  mode,
  onModeChange,
  attachments,
  onAttachmentsChange,
  placeholder = 'Ask DeplAI to help with anything…',
}: {
  value: string;
  onChange: (next: string) => void;
  onSubmit: () => void;
  onStop?: () => void;
  disabled?: boolean;
  inputDisabled?: boolean;
  canSendOverride?: boolean;
  working?: boolean;
  mode: AgentMode;
  onModeChange: (mode: AgentMode) => void;
  attachments: ComposerAttachment[];
  onAttachmentsChange: (next: ComposerAttachment[]) => void;
  placeholder?: string;
}) {
  const [modeOpen, setModeOpen] = useState(false);
  const [attachError, setAttachError] = useState('');
  const taRef = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const inputId = useId();
  const canSend = Boolean(canSendOverride) && !disabled && !working;
  const modeMeta = MODES.find((m) => m.id === mode) || MODES[0];
  const atLimit = attachments.length >= MAX_ATTACHMENTS;
  const attachDisabled = Boolean(disabled || inputDisabled || working || atLimit);

  useEffect(() => {
    const el = taRef.current;
    if (!el) return;
    el.style.height = 'auto';
    const next = Math.min(el.scrollHeight, 140);
    el.style.height = `${Math.max(next, 88)}px`;
  }, [value]);

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      if (canSend) onSubmit();
    }
  };

  const addFiles = (list: FileList | File[]) => {
    setAttachError('');
    const incoming = Array.from(list);
    if (!incoming.length) return;

    const next = [...attachments];
    const rejected: string[] = [];

    for (const file of incoming) {
      if (next.length >= MAX_ATTACHMENTS) {
        rejected.push(`Limit is ${MAX_ATTACHMENTS} files.`);
        break;
      }
      if (isVideoAttachment(file)) {
        rejected.push(`${file.name}: videos are not allowed.`);
        continue;
      }
      if (file.size > MAX_BYTES) {
        rejected.push(`${file.name}: max size is 10 MB.`);
        continue;
      }
      if (file.size <= 0) {
        rejected.push(`${file.name}: empty file.`);
        continue;
      }
      const duplicate = next.some((item) => item.file.name === file.name && item.file.size === file.size);
      if (duplicate) continue;

      const isImage = (file.type || '').startsWith('image/');
      next.push({
        id: `${file.name}-${file.size}-${file.lastModified}-${Math.random().toString(36).slice(2, 8)}`,
        file,
        previewUrl: isImage ? URL.createObjectURL(file) : undefined,
      });
    }

    onAttachmentsChange(next);
    if (rejected.length) setAttachError(rejected[0]);
    if (fileRef.current) fileRef.current.value = '';
  };

  const removeAttachment = (id: string) => {
    const target = attachments.find((item) => item.id === id);
    if (target?.previewUrl) URL.revokeObjectURL(target.previewUrl);
    onAttachmentsChange(attachments.filter((item) => item.id !== id));
    setAttachError('');
  };

  return (
    <div className="mx-auto w-full max-w-[760px]">
      <div
        className="relative rounded-2xl border focus-within:border-[#CFCAC0]"
        style={{
          borderColor: aw.border,
          background: aw.raised,
          boxShadow: aw.shadowSoft,
        }}
      >
        {attachments.length ? (
          <ul className="flex flex-wrap gap-2 px-4 pt-4" aria-label="Attachments">
            {attachments.map((item) => (
              <li
                key={item.id}
                className="inline-flex max-w-full items-center gap-2 rounded-[12px] border px-2 py-1.5"
                style={{ borderColor: aw.border, background: aw.surface }}
              >
                {item.previewUrl ? (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img src={item.previewUrl} alt="" className="h-7 w-7 rounded object-cover" />
                ) : (
                  <FileIcon className="h-3.5 w-3.5 shrink-0" style={{ color: aw.muted }} />
                )}
                <span className="min-w-0 truncate text-[12px]" style={{ color: aw.soft }} title={item.file.name}>
                  {item.file.name}
                </span>
                <span className="shrink-0 text-[10px]" style={{ color: aw.muted }}>{formatSize(item.file.size)}</span>
                <button
                  type="button"
                  onClick={() => removeAttachment(item.id)}
                  className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-md hover:bg-black/[0.05] ${awFocus}`}
                  style={{ color: aw.muted }}
                  aria-label={`Remove ${item.file.name}`}
                  disabled={Boolean(disabled || working)}
                >
                  <X className="h-3 w-3" />
                </button>
              </li>
            ))}
          </ul>
        ) : null}

        <textarea
          ref={taRef}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={onKeyDown}
          rows={1}
          disabled={inputDisabled || disabled}
          placeholder={placeholder}
          className="max-h-40 min-h-[88px] w-full resize-none overflow-y-auto bg-transparent px-5 pb-14 pt-5 text-[14px] leading-relaxed outline-none placeholder:text-[#A3A8A5] disabled:opacity-50"
          style={{ color: aw.text }}
          aria-label="Message DeplAI"
        />
        <div className="absolute inset-x-0 bottom-0 flex items-center justify-between gap-2 px-4 py-3">
          <div className="flex items-center gap-2">
            <input
              ref={fileRef}
              id={inputId}
              type="file"
              className="sr-only"
              multiple
              accept="image/*,.pdf,.txt,.md,.csv,.json,.xml,.html,.css,.js,.ts,.tsx,.jsx,.py,.go,.rs,.java,.c,.cpp,.h,.yaml,.yml,.toml,.sql,.log,.zip,.doc,.docx,.xls,.xlsx,.ppt,.pptx,application/pdf,text/*,application/json,application/zip"
              onChange={(e) => {
                if (e.target.files) addFiles(e.target.files);
              }}
            />
            <button
              type="button"
              onClick={() => fileRef.current?.click()}
              className={`inline-flex h-9 w-9 items-center justify-center rounded-[12px] transition-colors hover:bg-black/[0.04] disabled:cursor-not-allowed disabled:opacity-40 ${awFocus}`}
              style={{ color: aw.soft }}
              title={atLimit ? `Maximum ${MAX_ATTACHMENTS} files` : 'Attach files'}
              aria-label="Attach files"
              disabled={attachDisabled}
            >
              <Paperclip className="h-4 w-4" />
            </button>
            {attachments.length ? (
              <span className="text-[11px]" style={{ color: aw.muted }}>
                {attachments.length}/{MAX_ATTACHMENTS}
              </span>
            ) : null}
          </div>

          <div className="flex items-center gap-2">
            <div className="relative">
              <button
                type="button"
                onClick={() => setModeOpen((v) => !v)}
                className={`inline-flex h-8 items-center gap-1 rounded-[10px] px-2 text-[12px] font-medium ${awFocus}`}
                style={{ color: aw.soft }}
                aria-haspopup="listbox"
                aria-expanded={modeOpen}
              >
                {modeMeta.label}
                <ChevronDown className="h-3.5 w-3.5" />
              </button>
              {modeOpen ? (
                <div
                  className="absolute bottom-full right-0 z-20 mb-2 w-48 overflow-hidden rounded-[14px] border py-1"
                  style={{ borderColor: aw.borderStrong, background: aw.surface, boxShadow: aw.shadow }}
                  role="listbox"
                >
                  {MODES.map((m) => (
                    <button
                      key={m.id}
                      type="button"
                      role="option"
                      aria-selected={m.id === mode}
                      className={`flex w-full flex-col items-start px-3 py-2 text-left hover:bg-black/[0.03] ${awFocus}`}
                      onClick={() => {
                        onModeChange(m.id);
                        setModeOpen(false);
                      }}
                    >
                      <span className="text-[13px] font-medium" style={{ color: aw.text }}>{m.label}</span>
                      <span className="text-[11px]" style={{ color: aw.muted }}>{m.hint}</span>
                    </button>
                  ))}
                </div>
              ) : null}
            </div>

            {working ? (
              <button
                type="button"
                onClick={onStop}
                disabled={!onStop}
                className={`inline-flex h-9 w-9 items-center justify-center rounded-[12px] border disabled:opacity-40 ${awFocus}`}
                style={{ borderColor: aw.borderStrong, background: aw.bg, color: aw.text }}
                aria-label="Stop"
              >
                <Square className="h-3.5 w-3.5 fill-current" />
              </button>
            ) : (
              <button
                type="button"
                disabled={!canSend}
                onClick={onSubmit}
                className={`inline-flex h-8 w-8 items-center justify-center rounded-lg bg-[#2A4235] text-white transition-colors motion-reduce:transition-none hover:bg-[#1F3128] disabled:cursor-not-allowed disabled:opacity-40 ${awFocus}`}
                aria-label="Send"
              >
                <ArrowUp className="h-4 w-4" strokeWidth={2.25} />
              </button>
            )}
          </div>
        </div>
      </div>
      {attachError ? (
        <div className="mt-2">
          <AgentNoticeCard tone="warning" title="Attachment" body={attachError} />
        </div>
      ) : null}
    </div>
  );
}
