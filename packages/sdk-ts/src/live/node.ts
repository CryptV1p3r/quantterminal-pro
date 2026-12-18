/**
 * Node sockets for the live feed (`@quantterminal/sdk/live/node`) on the `ws` package.
 *
 * Automatic pongs are off: every protocol ping is answered here, immediately, with a pong that
 * echoes the ping's payload (RFC 6455 §5.5.3, and Binance's rule: a pong carrying a copy of the
 * ping's payload within one minute), and reported to the connection so it counts as liveness.
 * Pass an `agent` to go through an HTTP proxy. `nodeFetch` is the REST side with the same agent
 * (Node's built-in `fetch` ignores `HTTPS_PROXY`).
 */

import type { Agent } from 'node:http';
import { request } from 'node:https';
import WebSocket from 'ws';
import type { FetchLike, FetchResponseLike } from './backfill.ts';
import type { SocketFactory } from './connection.ts';

export interface NodeSocketOptions {
  agent?: Agent;
  /** Called after each pong is sent (tests and smoke checks). */
  onPong?: (payload: Uint8Array) => void;
}

export function nodeSocketFactory(options: NodeSocketOptions = {}): SocketFactory {
  return (url, handlers) => {
    const ws = new WebSocket(url, { autoPong: false, perMessageDeflate: false, ...(options.agent === undefined ? {} : { agent: options.agent }) });
    ws.on('open', () => handlers.open());
    ws.on('message', (data, isBinary) => {
      if (isBinary) return;
      handlers.message(Array.isArray(data) ? Buffer.concat(data).toString('utf8') : Buffer.from(data as ArrayBuffer).toString('utf8'));
    });
    ws.on('ping', (payload: Buffer) => {
      ws.pong(payload);
      options.onPong?.(payload);
      handlers.ping?.(payload);
    });
    ws.on('close', (code: number, reason: Buffer) => handlers.close(code, reason.toString('utf8')));
    ws.on('error', (error: Error) => handlers.error(error));
    return {
      send: (data) => ws.send(data),
      close: (code, reason) => {
        if (ws.readyState === WebSocket.CONNECTING) ws.terminate();
        else ws.close(code, reason);
      },
    };
  };
}

/** REST requests over `node:https` (through `agent` when given), shaped like `fetch`. */
export function nodeFetch(options: { agent?: Agent; timeoutMs?: number } = {}): FetchLike {
  const timeoutMs = options.timeoutMs ?? 15_000;
  return (url, init) =>
    new Promise<FetchResponseLike>((resolve, reject) => {
      const req = request(
        url,
        {
          method: init?.method ?? 'GET',
          headers: { accept: 'application/json', ...(init?.headers ?? {}) },
          timeout: timeoutMs,
          ...(options.agent === undefined ? {} : { agent: options.agent }),
          ...(init?.signal === undefined ? {} : { signal: init.signal }),
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('error', reject);
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            const status = res.statusCode ?? 0;
            resolve({
              ok: status >= 200 && status < 300,
              status,
              headers: {
                get: (name) => {
                  const value = res.headers[name.toLowerCase()];
                  return value === undefined ? null : Array.isArray(value) ? value.join(', ') : value;
                },
              },
              json: () => Promise.resolve(JSON.parse(text) as unknown),
            });
          });
        },
      );
      req.on('timeout', () => req.destroy(new Error(`request timed out after ${timeoutMs} ms: ${url}`)));
      req.on('error', reject);
      if (init?.body !== undefined) req.write(init.body);
      req.end();
    });
}
