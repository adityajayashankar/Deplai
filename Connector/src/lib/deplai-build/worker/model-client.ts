import type { AgentModel, AgentModelTurn } from '../agent-model';
import type { ModelRequest, WorkerInbound, WorkerOutbound } from './protocol';

type Pending = { resolve: (turn: AgentModelTurn) => void; reject: (error: Error) => void };

/** AgentModel whose only transport is the worker's stdout/stdin. The control plane performs the gateway call. */
export class RelayModel implements AgentModel {
  private next = 0;
  private readonly pending = new Map<number, Pending>();

  constructor(private readonly send: (message: WorkerOutbound) => void) {}

  complete(input: Parameters<AgentModel['complete']>[0]): Promise<AgentModelTurn> {
    if (input.signal.aborted) return Promise.reject(Object.assign(new Error('cancelled'), { code: 'CANCELLED' }));
    const id = ++this.next;
    const request: ModelRequest = { model: input.model, messages: input.messages, tools: input.tools ?? [], maxTokens: input.maxTokens ?? 8_192, timeoutMs: input.timeoutMs };
    return new Promise<AgentModelTurn>((resolve, reject) => {
      const onAbort = () => {
        this.pending.delete(id);
        reject(Object.assign(new Error('cancelled'), { code: 'CANCELLED' }));
      };
      input.signal.addEventListener('abort', onAbort, { once: true });
      this.pending.set(id, {
        resolve: turn => { input.signal.removeEventListener('abort', onAbort); resolve(turn); },
        reject: error => { input.signal.removeEventListener('abort', onAbort); reject(error); },
      });
      this.send({ t: 'model_request', id, request });
    });
  }

  handle(message: WorkerInbound): void {
    if (message.t !== 'model_response' && message.t !== 'model_error') return;
    const pending = this.pending.get(message.id);
    if (!pending) return;
    this.pending.delete(message.id);
    if (message.t === 'model_response') pending.resolve(message.turn);
    else pending.reject(Object.assign(new Error(message.message), { code: message.code }));
  }

  failAll(code: string, message: string): void {
    for (const [id, pending] of this.pending) {
      this.pending.delete(id);
      pending.reject(Object.assign(new Error(message), { code }));
    }
  }
}

/** AgentModel that calls the Connector worker gateway route with the execution-scoped capability. */
export function httpModel(url: string, capability: string, fetchImpl: typeof fetch = fetch): AgentModel {
  return {
    async complete(input) {
      const request: ModelRequest = { model: input.model, messages: input.messages, tools: input.tools ?? [], maxTokens: input.maxTokens ?? 8_192, timeoutMs: input.timeoutMs };
      const response = await fetchImpl(url, {
        method: 'POST',
        headers: { authorization: `Bearer ${capability}`, 'content-type': 'application/json' },
        body: JSON.stringify(request),
        signal: AbortSignal.any([input.signal, AbortSignal.timeout(Math.max(5_000, input.timeoutMs))]),
      });
      const body = await response.json().catch(() => ({})) as { turn?: AgentModelTurn; code?: string; error?: string };
      if (!response.ok || !body.turn) throw Object.assign(new Error(body.error || `Gateway returned ${response.status}`), { code: body.code || (response.status === 429 ? 'RATE_LIMIT' : 'PROVIDER_UNAVAILABLE') });
      return body.turn;
    },
  };
}
