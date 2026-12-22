/** The page's side of the order flow worker: one request at a time per kind, always the newest. */

import { useEffect, useRef, useState } from 'react';

import type { FlowRequests } from './flow.ts';

type Kind = keyof FlowRequests;
export type FlowRequest = { [K in Kind]: { id: number; type: K; args: FlowRequests[K]['args'] } }[Kind];
export type FlowResponse = { id: number; ok: true; result: unknown } | { id: number; ok: false; error: string };

export class FlowClient {
  private readonly worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module', name: 'order-flow' });
  private readonly waiting = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  private nextId = 1;

  constructor() {
    this.worker.addEventListener('message', (event: MessageEvent<FlowResponse>) => {
      const waiter = this.waiting.get(event.data.id);
      this.waiting.delete(event.data.id);
      if (event.data.ok) waiter?.resolve(event.data.result);
      else waiter?.reject(new Error(event.data.error));
    });
    this.worker.addEventListener('error', (event) => this.fail(`order flow worker failed: ${event.message}`));
  }

  private fail(reason: string): void {
    for (const waiter of this.waiting.values()) waiter.reject(new Error(reason));
    this.waiting.clear();
  }

  request<K extends Kind>(type: K, args: FlowRequests[K]['args']): Promise<FlowRequests[K]['result']> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.waiting.set(id, { resolve: resolve as (value: unknown) => void, reject });
      this.worker.postMessage({ id, type, args } as FlowRequest);
    });
  }

  terminate(): void {
    this.worker.terminate();
    this.fail('order flow worker stopped');
  }
}

export interface Answer<K extends Kind> {
  /** The newest finished result; it stays while the next one is worked out. */
  result: FlowRequests[K]['result'] | null;
  /** What `result` was computed from. */
  args: FlowRequests[K]['args'] | null;
  error: string | null;
}

/**
 * The worker's answer for the newest `args` (`null`: nothing to do, the last answer is dropped).
 * While one request runs, later ones wait and only the last of them is sent, so a tape that grows
 * faster than it is analysed is never behind by more than one answer.
 */
export function useFlow<K extends Kind>(client: FlowClient | null, kind: K, args: FlowRequests[K]['args'] | null): Answer<K> {
  const [answer, setAnswer] = useState<Answer<K>>({ result: null, args: null, error: null });
  const latest = useRef(args);
  latest.current = args;
  /** Newest arguments not sent yet, and the client whose request is running. */
  const next = useRef<FlowRequests[K]['args'] | null>(null);
  const running = useRef<FlowClient | null>(null);
  useEffect(() => {
    if (client === null) return;
    next.current = args;
    if (args === null) {
      setAnswer((a) => (a.args === null && a.error === null ? a : { result: null, args: null, error: null }));
      return;
    }
    if (running.current === client) return;
    running.current = client;
    void (async () => {
      while (next.current !== null && running.current === client) {
        const now = next.current;
        next.current = null;
        const answered = await client.request(kind, now).then(
          (result): Answer<K> => ({ result, args: now, error: null }),
          (error: unknown): Answer<K> => ({ result: null, args: now, error: error instanceof Error ? error.message : String(error) }),
        );
        // Another client took over, or there is nothing to show any more.
        if (running.current === client && latest.current !== null) setAnswer(answered);
      }
      if (running.current === client) running.current = null;
    })();
  }, [client, kind, args]);
  useEffect(
    () => () => {
      running.current = null;
    },
    [client],
  );
  return answer;
}

/** A worker for as long as the component is shown. */
export function useFlowClient(): FlowClient | null {
  const [client, setClient] = useState<FlowClient | null>(null);
  useEffect(() => {
    const c = new FlowClient();
    setClient(c);
    return () => {
      setClient(null);
      c.terminate();
    };
  }, []);
  return client;
}
