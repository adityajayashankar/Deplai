export type PreviewFramePolicy = {
  mount: boolean;
  sandbox: string;
  separateOrigin: boolean;
  reason: string;
};

export function runtimePreviewUrl(origin: string, executionId: string, revisionId: string): string {
  const url = new URL(origin);
  const identity = new URLSearchParams();
  identity.set('execution', executionId);
  identity.set('revision', revisionId);
  url.hash = identity.toString();
  return url.toString();
}

/** Mount a preview only when its server-issued identity matches the execution on screen. */
export function previewMountDecision(input: { previewUrl: string | null; executionId: string }): { mount: boolean; src: string; reason: string } {
  const previewUrl = input.previewUrl?.trim() || '';
  if (!previewUrl) return { mount: false, src: '', reason: 'Preview URL is missing.' };
  if (!/^https?:\/\//i.test(previewUrl)) {
    const joined = previewUrl.includes('execution=')
      ? previewUrl
      : `${previewUrl}${previewUrl.includes('?') ? '&' : '?'}execution=${encodeURIComponent(input.executionId)}`;
    return { mount: true, src: joined, reason: 'Document preview stays on the control origin.' };
  }
  let url: URL;
  try {
    url = new URL(previewUrl);
  } catch {
    return { mount: false, src: '', reason: 'Preview URL is not valid.' };
  }
  const identity = new URLSearchParams(url.hash.replace(/^#/, ''));
  const executionId = identity.get('execution');
  const revisionId = identity.get('revision');
  if (!executionId || !revisionId) return { mount: false, src: '', reason: 'Runtime preview identity is missing.' };
  if (executionId !== input.executionId) return { mount: false, src: '', reason: 'Preview execution does not match the active execution.' };
  return { mount: true, src: previewUrl, reason: 'Runtime preview identity matches this execution.' };
}

export function previewFramePolicy(previewUrl: string, controlOrigin: string): PreviewFramePolicy {
  let preview: URL;
  let control: URL;
  try {
    control = new URL(controlOrigin);
    preview = new URL(previewUrl, control);
  } catch {
    return { mount: false, sandbox: '', separateOrigin: false, reason: 'Preview URL is not a valid http(s) URL.' };
  }
  if (preview.protocol !== 'http:' && preview.protocol !== 'https:') {
    return { mount: false, sandbox: '', separateOrigin: false, reason: 'Preview URL must use http or https.' };
  }
  if (preview.origin !== control.origin) {
    return {
      mount: true,
      sandbox: 'allow-scripts allow-forms allow-same-origin',
      separateOrigin: true,
      reason: 'The preview origin is distinct from the control plane.',
    };
  }
  if (/^https?:\/\//i.test(previewUrl)) {
    return { mount: false, sandbox: '', separateOrigin: false, reason: 'An application preview on the control-plane origin is not embedded.' };
  }
  return {
    mount: true,
    sandbox: 'allow-forms allow-same-origin allow-scripts',
    separateOrigin: false,
    reason: 'Document previews stay on the control origin.',
  };
}
