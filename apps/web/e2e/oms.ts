/**
 * A real `quantterminal-oms` process for E2E specs: a temporary directory with its own
 * configuration (paper venue only, CORS for the preview origin), SQLite databases, attestation
 * key and, optionally, a server lake filled from bars. The administrator token comes from an
 * environment variable, as in production; user tokens come from `POST /v1/users`.
 */

import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const ROOT = join(import.meta.dirname, '..', '..', '..');
export const ORIGIN = 'http://127.0.0.1:4173';

export interface BarRow {
  symbol: string;
  venue: string;
  asset_class: string;
  timeframe: string;
  ts_open: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  quote_volume: number;
  trades_count: number;
}

/** CSV the `quantterminal import` command reads (times as ISO text, i.e. UTC). */
export function barsCsv(rows: readonly BarRow[]): string {
  const columns = ['symbol', 'venue', 'asset_class', 'timeframe', 'ts_open', 'open', 'high', 'low', 'close', 'volume', 'quote_volume', 'trades_count'] as const;
  const lines = rows.map((r) => columns.map((c) => (c === 'ts_open' ? new Date(r.ts_open).toISOString() : String(r[c]))).join(','));
  return `${columns.join(',')}\n${lines.join('\n')}\n`;
}

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => (typeof address === 'object' && address !== null ? resolve(address.port) : reject(new Error('no port'))));
    });
  });
}

export interface OmsOptions {
  /** Prefix of the temporary directory. */
  name: string;
  /** Paper venue instruments (tick 0.1, lot 0.001). */
  instruments: readonly string[];
  /** Bars for the server lake ([graduation] and the marketplace audits read it). */
  lakeBars?: readonly BarRow[];
  /** More TOML lines, appended as they are. */
  extra?: readonly string[];
}

export interface OmsUser {
  id: string;
  name: string;
  token: string;
}

export class Oms {
  readonly url: string;
  readonly token: string;
  readonly dir: string;
  private readonly process: ChildProcess;
  private log = '';

  constructor(url: string, token: string, dir: string, process: ChildProcess) {
    this.url = url;
    this.token = token;
    this.dir = dir;
    this.process = process;
    process.stdout?.on('data', (chunk: Buffer) => (this.log += chunk.toString()));
    process.stderr?.on('data', (chunk: Buffer) => (this.log += chunk.toString()));
  }

  output(): string {
    return this.log;
  }

  running(): boolean {
    return this.process.exitCode === null;
  }

  /** A JSON request; throws with the response body on a non-2xx status. */
  async request<T>(method: string, path: string, body?: unknown, token: string = this.token): Promise<T> {
    const response = await fetch(`${this.url}${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${text}`);
    return (text === '' ? null : JSON.parse(text)) as T;
  }

  /** A user with their own token (the administrator creates them). */
  async user(name: string, accounts: readonly string[]): Promise<OmsUser> {
    const created = await this.request<{ user: { user_id: string; name: string }; token: string }>('POST', '/v1/users', { name, accounts });
    return { id: created.user.user_id, name: created.user.name, token: created.token };
  }

  /** A book snapshot for a paper instrument (fills resting orders it crosses). */
  async book(symbol: string, bids: [number, number][], asks: [number, number][]): Promise<void> {
    await this.request('POST', `/v1/venues/paper/market/${symbol}/book`, { bids, asks, ts: Date.now() });
  }

  /** A trade print on a paper instrument (marks positions, triggers stops). */
  async trade(symbol: string, price: number, aggressor: 'BUY' | 'SELL' = 'SELL'): Promise<void> {
    await this.request('POST', `/v1/venues/paper/market/${symbol}/trade`, { price, size: 0.001, aggressor, ts: Date.now() });
  }

  async stop(): Promise<void> {
    if (this.process.exitCode !== null) return;
    const exited = new Promise((resolve) => this.process.once('exit', resolve));
    this.process.kill('SIGTERM');
    await exited;
  }
}

/** Starts an OMS and waits until it answers. */
export async function startOms(options: OmsOptions): Promise<Oms> {
  const dir = mkdtempSync(join(tmpdir(), `qt-${options.name}-`));
  const port = await freePort();
  const token = `e2e-${options.name}-admin-token-0123456789abcdef`;
  const lake = join(dir, 'lake.duckdb');
  if (options.lakeBars !== undefined) {
    writeFileSync(join(dir, 'bars.csv'), barsCsv(options.lakeBars));
    execFileSync('uv', ['run', '--quiet', 'quantterminal', 'import', lake, 'NormalizedBar', join(dir, 'bars.csv')], { cwd: ROOT });
  }
  const instruments = options.instruments.map((s) => `"${s}" = { tick_size = 0.1, lot_size = 0.001, min_qty = 0.001 }`).join(', ');
  writeFileSync(
    join(dir, 'oms.toml'),
    [
      '[server]',
      'host = "127.0.0.1"',
      `port = ${port}`,
      `database = "${join(dir, 'oms.sqlite')}"`,
      'token_env = "QT_E2E_OMS_TOKEN"',
      `cors_origins = ["${ORIGIN}"]`,
      '',
      '[venues.paper]',
      'kind = "paper"',
      `instruments = { ${instruments} }`,
      '',
      ...(options.lakeBars === undefined ? [] : ['[graduation]', `lake = "${lake}"`, '', '[graduation.validation]', 'max_trials = 12', '']),
      ...(options.extra ?? []),
      '',
    ].join('\n'),
    { mode: 0o600 },
  );
  const child = spawn('uv', ['run', '--quiet', 'quantterminal-oms', '--config', join(dir, 'oms.toml')], {
    cwd: ROOT,
    env: { ...process.env, QT_E2E_OMS_TOKEN: token },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const oms = new Oms(`http://127.0.0.1:${port}`, token, dir, child);
  const deadline = Date.now() + 90_000;
  for (;;) {
    try {
      const response = await fetch(`${oms.url}/health`, { headers: { Authorization: `Bearer ${token}` } });
      if (response.ok) return oms;
    } catch {
      // Not listening yet.
    }
    if (!oms.running() || Date.now() > deadline) throw new Error(`the OMS did not start:\n${oms.output()}`);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}
