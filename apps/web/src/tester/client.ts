/** Promise-based access to the Strategy Tester's worker. */

import type { RequestType, WorkerRequest, WorkerRequests, WorkerResponse } from './protocol.ts';

export class TesterClient {
  /** Runs from the first request on, and again after a `terminate` if one follows it. */
  private worker: Worker | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();

  private start(): Worker {
    const worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module', name: 'strategy-tester' });
    worker.addEventListener('message', (event: MessageEvent<WorkerResponse>) => {
      const response = event.data;
      const waiter = this.pending.get(response.id);
      if (waiter === undefined) return;
      this.pending.delete(response.id);
      if (response.ok) waiter.resolve(response.result);
      else waiter.reject(new Error(response.error));
    });
    worker.addEventListener('error', (event) => {
      const error = new Error(`strategy worker failed: ${event.message}`);
      for (const waiter of this.pending.values()) waiter.reject(error);
      this.pending.clear();
    });
    return worker;
  }

  request<K extends RequestType>(type: K, args: WorkerRequests[K]['args']): Promise<WorkerRequests[K]['result']> {
    const id = this.nextId++;
    const worker = (this.worker ??= this.start());
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject });
      worker.postMessage({ id, type, args } as WorkerRequest);
    });
  }

  terminate(): void {
    this.worker?.terminate();
    this.worker = null;
    for (const waiter of this.pending.values()) waiter.reject(new Error('strategy worker stopped'));
    this.pending.clear();
  }
}
