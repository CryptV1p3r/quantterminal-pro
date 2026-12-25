/** A sandbox as the tester's worker uses it: asks its guest one thing at a time, checks what it says and ends it when it takes too long. */

import { StrategySourceError } from './compile.ts';
import type { GuestAnswer, GuestTask } from './protocol.ts';

export interface Opened {
  /** Leads to the guest. */
  port: MessagePort;
  /** Ends the sandbox with all that runs in it. */
  close: () => void;
}

/** Milliseconds a guest may take to come up, and to run a strategy. */
export const LIMITS = { start: 15_000, run: 10_000 };
/** Python has 13 MB to compile before it runs anything. */
export const PYTHON_START_MS = 120_000;
const LONGEST_JSON = 2_000_000;
const LONGEST_ERROR = 4_000;

export class GuestRoom {
  /** Whether the sandbox was ended: a new strategy needs a new one. */
  closed = false;
  private opened: Opened | null = null;
  private readonly ready: Promise<void>;
  private readonly waiting: { answer: (said: GuestAnswer) => void; stop: () => void }[] = [];

  constructor(
    opening: Promise<Opened>,
    private readonly limits = LIMITS,
  ) {
    this.ready = this.answer(
      () =>
        void opening.then((opened) => {
          this.opened = opened;
          // Asked for and given up before it came.
          if (this.closed) return opened.close();
          opened.port.onmessage = ({ data }: MessageEvent<GuestAnswer>) => this.waiting.shift()?.answer(data);
        }),
      limits.start,
      'the sandbox for strategies did not start in this browser',
    ).then(() => undefined);
    // Whoever runs something hears of it.
    this.ready.catch(() => undefined);
  }

  /** Loads what the guest needs before it can run a strategy. */
  async prepare(task: GuestTask, limit = PYTHON_START_MS): Promise<void> {
    await this.ready;
    const said = await this.answer(() => this.opened?.port.postMessage(task), limit, 'Python did not start');
    if (!('ready' in said)) throw new StrategySourceError('error' in said ? this.cut(said.error) : 'Python did not start');
  }

  /** The JSON of the specification a strategy makes. */
  async run(task: GuestTask): Promise<string> {
    await this.ready;
    const said = await this.answer(() => this.opened?.port.postMessage(task), this.limits.run, `the strategy ran for more than ${this.limits.run / 1_000} seconds and was stopped`);
    if ('error' in said) throw new StrategySourceError(this.cut(said.error));
    const json: unknown = 'json' in said ? said.json : null;
    if (typeof json !== 'string') throw new StrategySourceError('the strategy gave no specification');
    if (json.length > LONGEST_JSON) throw new StrategySourceError('the specification is too large');
    return json;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.opened?.port.close();
    this.opened?.close();
    for (const { stop } of this.waiting.splice(0)) stop();
  }

  private readonly cut = (error: unknown): string => String(error).slice(0, LONGEST_ERROR);

  /** The next answer after `ask`; none within `limit` ends the sandbox. */
  private answer(ask: () => void, limit: number, late: string): Promise<GuestAnswer> {
    return new Promise((resolve, reject) => {
      const stopped = () => reject(new StrategySourceError('the strategy was stopped'));
      if (this.closed) return stopped();
      const timer = setTimeout(() => {
        reject(new StrategySourceError(late));
        this.close();
      }, limit);
      this.waiting.push({
        answer: (said) => {
          clearTimeout(timer);
          resolve(typeof said === 'object' && said !== null ? said : { error: 'the strategy gave no specification' });
        },
        stop: () => {
          clearTimeout(timer);
          stopped();
        },
      });
      ask();
    });
  }
}
