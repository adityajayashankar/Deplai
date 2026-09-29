import net from 'node:net';

export function isLoopbackPreviewUrl(value: string, pathnames: string[] = ['/', '/health', '/backend/health']): boolean {
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:') return false;
    if (url.hostname !== '127.0.0.1' && url.hostname !== 'localhost') return false;
    if (url.username || url.password || url.hash) return false;
    return pathnames.includes(url.pathname);
  } catch {
    return false;
  }
}

export function freeLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close((error) => (error ? reject(error) : resolve(port)));
    });
  });
}

export async function probeHttpHealth(url: string, expectedStatus: number, timeoutMs: number, signal?: AbortSignal): Promise<{ ok: boolean; status: number | null; summary: string }> {
  if (!isLoopbackPreviewUrl(url)) return { ok: false, status: null, summary: 'URL is not a loopback preview health check.' };
  if (!Number.isInteger(expectedStatus) || expectedStatus < 100 || expectedStatus > 599) return { ok: false, status: null, summary: 'Expected status is not an HTTP status code.' };
  const timeout = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  try {
    const response = await fetch(url, { method: 'GET', redirect: 'manual', signal: combined, cache: 'no-store' });
    if (response.status >= 300 && response.status < 400) return { ok: false, status: response.status, summary: 'Health check redirected and was rejected.' };
    const ok = response.status === expectedStatus;
    return { ok, status: response.status, summary: ok ? `HTTP ${response.status}` : `HTTP ${response.status}, expected ${expectedStatus}` };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Health check failed';
    const cause = error instanceof Error && error.cause instanceof Error ? error.cause.message : '';
    const code = error instanceof Error && error.cause && typeof error.cause === 'object' && 'code' in error.cause ? String((error.cause as { code?: unknown }).code ?? '') : '';
    return { ok: false, status: null, summary: [message, code, cause].filter(Boolean).join(' ').slice(0, 400) };
  }
}
