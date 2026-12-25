/** Promise-based access to the Strategy Tester's worker, and the sandboxes that worker asks for: only a page can open a frame. */

import type { RequestType, RoomOpened, RoomRequest, WorkerRequest, WorkerRequests, WorkerResponse } from './protocol.ts';
import { openSandbox } from './sandbox.ts';

export class TesterClient {
  /** Runs from the first request on, and again after a `terminate` if one follows it. */
  private worker: Worker | null = null;
  private nextId = 1;
  private readonly sandboxes = new Map<number, Promise<() => void>>();
  private readonly pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();

  private start(): Worker {
    const worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module', name: 'strategy-tester' });
    worker.addEventListener('message', (event: MessageEvent<WorkerResponse | RoomRequest>) => {
      const response = event.data;
      if ('open' in response) return this.open(worker, response.open, response.script);
      if ('close' in response) return this.close(response.close);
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

  private open(worker: Worker, room: number, script: string): void {
    this.sandboxes.set(
      room,
      openSandbox(script).then(({ port, close }) => {
        worker.postMessage({ room } satisfies RoomOpened, [port]);
        return close;
      }),
    );
  }

  private close(room: number): void {
    void this.sandboxes.get(room)?.then((close) => close());
    this.sandboxes.delete(room);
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
    for (const room of [...this.sandboxes.keys()]) this.close(room);
    for (const waiter of this.pending.values()) waiter.reject(new Error('strategy worker stopped'));
    this.pending.clear();
  }
}
