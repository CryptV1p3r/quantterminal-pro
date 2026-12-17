/**
 * A value that must never reach a log, an error message or an RPC response.
 *
 * `String(secret)`, `JSON.stringify(secret)` and `util.inspect(secret)` all print
 * `[redacted]`; only {@link Secret.reveal} returns the value, and only the signing code calls it.
 */
import { inspect } from 'node:util';

export class Secret {
  readonly #value: string;

  constructor(value: string) {
    this.#value = value;
  }

  reveal(): string {
    return this.#value;
  }

  toString(): string {
    return '[redacted]';
  }

  toJSON(): string {
    return '[redacted]';
  }

  [inspect.custom](): string {
    return 'Secret([redacted])';
  }
}
