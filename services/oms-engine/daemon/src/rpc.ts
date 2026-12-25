/**
 * JSON-RPC 2.0 over a loopback WebSocket.
 *
 * - Listens on loopback addresses only.
 * - Every connection must present `Authorization: Bearer <token>`; the token is compared in
 *   constant time. Requests that carry an `Origin` header (i.e. from a browser page) are refused,
 *   so a web page cannot reach the daemon even on the same machine.
 * - Requests run concurrently; responses carry the request id. Venue events go to every client
 *   as `event` notifications.
 * - Errors: -32700 parse, -32600 invalid request, -32601 unknown method, -32602 invalid params,
 *   -32603 internal, -32001 venue unavailable (outcome unknown: look the order up),
 *   -32002 configuration (missing key, unknown market, unsupported operation).
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { type IncomingMessage, type Server, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';

import WebSocket, { WebSocketServer } from 'ws';

import { InvalidParamsError, VenueConfigError, VenueUnavailableError, describe } from './errors.ts';
import { KeystoreError } from './keystore.ts';
import type { Secret } from './secret.ts';

export type Handler = (params: unknown) => Promise<unknown>;

export const RPC_ERRORS = {
  PARSE: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL: -32603,
  VENUE_UNAVAILABLE: -32001,
  VENUE_CONFIG: -32002,
} as const;

export interface RpcServerOptions {
  host: string;
  /** 0 picks a free port. */
  port: number;
  token: Secret;
  log?: (message: string) => void;
  heartbeatMs?: number;
  /** A client whose unsent notifications exceed this is disconnected. */
  maxBufferedBytes?: number;
}

const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);

function digest(text: string): Buffer {
  return createHash('sha256').update(text, 'utf8').digest();
}

export function errorOf(error: unknown): { code: number; message: string } {
  if (error instanceof InvalidParamsError) return { code: RPC_ERRORS.INVALID_PARAMS, message: error.message };
  if (error instanceof VenueUnavailableError) return { code: RPC_ERRORS.VENUE_UNAVAILABLE, message: error.message };
  if (error instanceof VenueConfigError || error instanceof KeystoreError) {
    return { code: RPC_ERRORS.VENUE_CONFIG, message: error.message };
  }
  return { code: RPC_ERRORS.INTERNAL, message: describe(error) };
}

export class RpcServer {
  readonly #options: Required<Omit<RpcServerOptions, 'log'>> & { log: (message: string) => void };
  readonly #handlers: Readonly<Record<string, Handler>>;
  readonly #server: Server;
  readonly #wss: WebSocketServer;
  readonly #clients = new Set<WebSocket>();
  readonly #alive = new WeakSet<WebSocket>();
  readonly #tokenDigest: Buffer;
  #heartbeat: NodeJS.Timeout | undefined;

  constructor(options: RpcServerOptions, handlers: Readonly<Record<string, Handler>>) {
    if (!LOOPBACK.has(options.host)) {
      throw new Error(`the daemon listens on loopback only, not ${options.host}`);
    }
    if (options.token.reveal().length < 16) {
      throw new Error('the RPC token must be at least 16 characters');
    }
    this.#options = {
      heartbeatMs: 15_000,
      maxBufferedBytes: 8 * 1024 * 1024,
      log: () => undefined,
      ...options,
    };
    this.#handlers = handlers;
    this.#tokenDigest = digest(options.token.reveal());
    this.#server = createServer((_, response) => {
      response.writeHead(426, { 'content-type': 'text/plain' }).end('websocket only\n');
    });
    this.#wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
    this.#server.on('upgrade', (request: IncomingMessage, socket: Duplex, head: Buffer) =>
      this.#upgrade(request, socket, head),
    );
  }

  async start(): Promise<{ host: string; port: number }> {
    await new Promise<void>((resolve, reject) => {
      this.#server.once('error', reject);
      this.#server.listen(this.#options.port, this.#options.host, () => {
        this.#server.off('error', reject);
        resolve();
      });
    });
    this.#heartbeat = setInterval(() => this.#beat(), this.#options.heartbeatMs);
    this.#heartbeat.unref();
    const address = this.#server.address() as AddressInfo;
    return { host: address.address, port: address.port };
  }

  notify(method: string, params: unknown): void {
    const text = JSON.stringify({ jsonrpc: '2.0', method, params });
    for (const client of this.#clients) {
      if (client.readyState !== WebSocket.OPEN) continue;
      if (client.bufferedAmount > this.#options.maxBufferedBytes) {
        this.#options.log('disconnecting a client that is not reading its notifications');
        client.terminate();
        continue;
      }
      client.send(text);
    }
  }

  get clientCount(): number {
    return this.#clients.size;
  }

  async stop(): Promise<void> {
    clearInterval(this.#heartbeat);
    for (const client of this.#clients) client.terminate();
    this.#clients.clear();
    await new Promise<void>((resolve) => this.#wss.close(() => resolve()));
    await new Promise<void>((resolve) => this.#server.close(() => resolve()));
  }

  #authorized(request: IncomingMessage): boolean {
    const header = request.headers.authorization ?? '';
    const match = /^Bearer (.+)$/.exec(header);
    if (match === null) return false;
    return timingSafeEqual(digest(match[1] ?? ''), this.#tokenDigest);
  }

  #upgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void {
    // Node takes its own error handler off a socket that asks for an upgrade.
    socket.on('error', () => socket.destroy());
    const refuse = (status: number, text: string): void => {
      socket.once('finish', () => socket.destroy());
      socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    };
    if (request.headers.origin !== undefined) {
      refuse(403, 'Forbidden');
      return;
    }
    if (!this.#authorized(request)) {
      refuse(401, 'Unauthorized');
      return;
    }
    this.#wss.handleUpgrade(request, socket, head, (client) => this.#accept(client));
  }

  #accept(client: WebSocket): void {
    this.#clients.add(client);
    this.#alive.add(client);
    client.on('pong', () => this.#alive.add(client));
    client.on('close', () => this.#clients.delete(client));
    client.on('error', (error: Error) => this.#options.log(`rpc client: ${describe(error)}`));
    client.on('message', (data: WebSocket.RawData) => {
      void this.#handle(client, data.toString());
    });
  }

  #beat(): void {
    for (const client of this.#clients) {
      if (!this.#alive.has(client)) {
        client.terminate();
        continue;
      }
      this.#alive.delete(client);
      client.ping();
    }
  }

  async #handle(client: WebSocket, text: string): Promise<void> {
    let request: unknown;
    try {
      request = JSON.parse(text);
    } catch {
      this.#reply(client, null, undefined, { code: RPC_ERRORS.PARSE, message: 'parse error' });
      return;
    }
    if (request === null || typeof request !== 'object' || Array.isArray(request)) {
      this.#reply(client, null, undefined, { code: RPC_ERRORS.INVALID_REQUEST, message: 'expected one request object' });
      return;
    }
    const { jsonrpc, id, method, params } = request as Record<string, unknown>;
    const validId = typeof id === 'string' || (typeof id === 'number' && Number.isSafeInteger(id));
    if (jsonrpc !== '2.0' || typeof method !== 'string' || !validId) {
      this.#reply(client, validId ? (id as string | number) : null, undefined, {
        code: RPC_ERRORS.INVALID_REQUEST,
        message: 'expected {"jsonrpc":"2.0","id":…,"method":…}',
      });
      return;
    }
    const handler = Object.hasOwn(this.#handlers, method) ? this.#handlers[method] : undefined;
    if (handler === undefined) {
      this.#reply(client, id as string | number, undefined, {
        code: RPC_ERRORS.METHOD_NOT_FOUND,
        message: `unknown method ${method}`,
      });
      return;
    }
    try {
      const result = await handler(params ?? {});
      this.#reply(client, id as string | number, result ?? null);
    } catch (error) {
      const failure = errorOf(error);
      if (failure.code === RPC_ERRORS.INTERNAL) this.#options.log(`${method}: ${failure.message}`);
      this.#reply(client, id as string | number, undefined, failure);
    }
  }

  #reply(
    client: WebSocket,
    id: string | number | null,
    result: unknown,
    error?: { code: number; message: string },
  ): void {
    if (client.readyState !== WebSocket.OPEN) return;
    const body = error === undefined ? { jsonrpc: '2.0', id, result } : { jsonrpc: '2.0', id, error };
    client.send(JSON.stringify(body));
  }
}
