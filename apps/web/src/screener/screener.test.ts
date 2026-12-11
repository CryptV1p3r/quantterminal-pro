import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { ScreenerCompileError, loadQuantCoreSync, screenerCompile } from '@quantterminal/quant-wasm';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { NEW_STATE, dueAlerts, eventText, formatValue, newAlert, readAlerts, recordScan, splitAtSpan, type LocalAlert } from './alerts.ts';
import { OmsError, createOmsAlert, omsBase, omsError } from './omsAlerts.ts';

beforeAll(() => {
  const wasm = fileURLToPath(new URL('../../../../packages/quant-wasm/pkg/quant_core_bg.wasm', import.meta.url));
  loadQuantCoreSync(readFileSync(wasm));
});

const row = (symbol: string, extra: Record<string, unknown> = {}) => ({ symbol, venue: 'binance', asset_class: 'CRYPTO', ts_ms: 0, ...extra });
const alert = (trigger: 'enter' | 'every' = 'enter'): LocalAlert =>
  newAlert({ query: 'coins with rsi < 30', options: { timeframe: '1d' }, trigger, intervalS: 30 }, 'a1', 1000);

describe('local screener alerts', () => {
  it('keeps the question, not SQL, and checks the interval', () => {
    const a = alert();
    expect(a).toEqual({ id: 'a1', name: 'coins with rsi < 30', query: 'coins with rsi < 30', options: { timeframe: '1d' }, trigger: 'enter', intervalS: 30, enabled: true, createdAt: 1000 });
    expect(() => newAlert({ query: ' ', options: {}, trigger: 'enter', intervalS: 30 }, 'x', 0)).toThrow(/needs a query/);
    expect(() => newAlert({ query: 'rsi < 30', options: {}, trigger: 'enter', intervalS: 1 }, 'x', 0)).toThrow(/every 5 seconds/);
    expect(newAlert({ query: 'x'.repeat(80), options: {}, trigger: 'enter', intervalS: 5 }, 'x', 0).name).toHaveLength(58);
  });

  it('reads stored alerts back, dropping malformed ones and unknown options', () => {
    const stored = JSON.stringify([
      { ...alert(), options: { timeframe: '4h', sql: 'DROP TABLE x', intraday_timeframe: 'bad tf' } },
      { id: 'a1', name: 'duplicate', query: 'rsi < 30' },
      { id: 'a2', name: 'no query' },
      { id: 'a3', name: 'paused', query: 'rsi > 70', enabled: false, intervalS: 2 },
      { id: 'a4', name: 'kept', query: 'rsi > 70', enabled: false, trigger: 'every', intervalS: 10 },
    ]);
    const alerts = readAlerts(stored);
    expect(alerts.map((a) => a.id)).toEqual(['a1', 'a4']);
    expect(alerts[0]?.options).toEqual({ timeframe: '4h' });
    expect(alerts[1]).toMatchObject({ enabled: false, trigger: 'every', intervalS: 10 });
    expect(readAlerts('{')).toEqual([]);
    expect(readAlerts('{"a": 1}')).toEqual([]);
  });

  it('schedules enabled alerts by their interval', () => {
    const a = alert();
    const paused = { ...a, id: 'p', enabled: false };
    expect(dueAlerts([a, paused], new Map(), 0).map((x) => x.id)).toEqual(['a1']);
    const states = new Map([['a1', { ...NEW_STATE, lastRunAt: 10_000 }]]);
    expect(dueAlerts([a], states, 39_999)).toEqual([]);
    expect(dueAlerts([a], states, 40_000)).toHaveLength(1);
  });

  it('fires for symbols entering the result; the first scan reports every match', () => {
    const a = alert();
    const first = recordScan(a, NEW_STATE, { rows: [row('BTC'), row('ETH')], elapsedMs: 3 }, 100, 1);
    expect(first.event).toMatchObject({ kind: 'triggered', matches: 2, enteredCount: 2, leftCount: 0, seq: 1 });
    const same = recordScan(a, first.state, { rows: [row('ETH'), row('BTC')], elapsedMs: 2 }, 200, 2);
    expect(same.event).toBeNull();
    const changed = recordScan(a, same.state, { rows: [row('ETH'), row('SOL', { rsi_14: 25 })], elapsedMs: 2 }, 300, 3);
    expect(changed.event?.entered).toEqual([row('SOL', { rsi_14: 25 })]);
    expect(changed.event?.left).toEqual(['BTC@binance']);
    expect(changed.state.matched).toEqual(['ETH@binance', 'SOL@binance']);
    expect(eventText(changed.event!)).toBe('coins with rsi < 30: SOL');
  });

  it("with 'every' reports each scan that matches", () => {
    const a = alert('every');
    const first = recordScan(a, NEW_STATE, { rows: [row('BTC')], elapsedMs: 1 }, 1, 1);
    const again = recordScan(a, first.state, { rows: [row('BTC')], elapsedMs: 1 }, 2, 2);
    expect(again.event).toMatchObject({ kind: 'triggered', enteredCount: 1 });
    expect(recordScan(a, again.state, { rows: [], elapsedMs: 1 }, 3, 3).event).toBeNull();
  });

  it('reports an error once and the recovery after it', () => {
    const a = alert();
    const ok = recordScan(a, NEW_STATE, { rows: [], elapsedMs: 1 }, 1, 1);
    expect(ok.event).toBeNull();
    const failed = recordScan(a, ok.state, { error: 'Catalog Error: table x' }, 2, 2);
    expect(failed.event).toMatchObject({ kind: 'error', error: 'Catalog Error: table x' });
    expect(recordScan(a, failed.state, { error: 'Catalog Error: table x' }, 3, 3).event).toBeNull();
    const back = recordScan(a, failed.state, { rows: [], elapsedMs: 1 }, 4, 4);
    expect(back.event).toMatchObject({ kind: 'recovered', matches: 0 });
    expect(back.state.lastError).toBeNull();
  });
});

describe('screener display', () => {
  it('formats metric values in their units', () => {
    expect(formatValue(2.346, 'percent')).toBe('2.35%');
    expect(formatValue(0.0001, 'fraction')).toBe('0.01%');
    expect(formatValue(3.25, 'multiple')).toBe('3.25×');
    expect(formatValue(1_250_000_000, 'money')).toBe('$1.25B');
    expect(formatValue(523_000, 'quantity')).toBe('523k');
    expect(formatValue(28.4567, 'index')).toBe('28.46');
    expect(formatValue(97_123.456, 'price')).toBe('97,123.46');
    expect(formatValue(0.000012346, 'price')).toBe('0.00001235');
    expect(formatValue(null, 'price')).toBe('–');
  });

  it('highlights compile errors by character, not UTF-16 unit', () => {
    const query = 'coins 📈 with rsi < banana';
    let error: unknown;
    try {
      screenerCompile(query);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(ScreenerCompileError);
    const e = error as ScreenerCompileError;
    const [, marked] = splitAtSpan(query, e.start, e.end);
    expect(marked.length).toBeGreaterThan(0);
    expect(query.includes(marked)).toBe(true);
    expect(splitAtSpan('a📈b', 1, 2)).toEqual(['a', '📈', 'b']);
    expect(splitAtSpan('abc', 5, 9)).toEqual(['abc', '', '']);
  });
});

describe('OMS alerts client', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('accepts http(s) addresses only', () => {
    expect(omsBase(' http://127.0.0.1:8710/// ')).toBe('http://127.0.0.1:8710');
    expect(() => omsBase('file:///etc/passwd')).toThrow(OmsError);
    expect(() => omsBase('not a url')).toThrow(/not a URL/);
  });

  it('reads the OMS error shapes', () => {
    expect(omsError(404, { detail: 'screener alerts need an [alerts] lake on this server' }).message).toMatch(/\[alerts\] lake/);
    const compile = omsError(422, { detail: { message: 'unknown metric', start: 3, end: 7 } });
    expect([compile.message, compile.span]).toEqual(['unknown metric', [3, 7]]);
    expect(omsError(422, { detail: [{ loc: ['body', 'interval_s'], msg: 'must be > 0' }] }).message).toBe('body.interval_s: must be > 0');
    expect(omsError(500, null).message).toBe('the OMS answered 500');
  });

  it('sends the English query and options with the bearer token, and no SQL', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ alert_id: 'x', name: 'n', interval_s: 30, webhook: true }), { status: 201 });
    });
    const created = await createOmsAlert({ url: 'http://127.0.0.1:8710/', token: 's3cret' }, { query: 'coins with rsi < 30', options: { timeframe: '4h' }, trigger: 'enter', intervalS: 30, webhook: true });
    expect(created.alert_id).toBe('x');
    expect(calls[0]?.url).toBe('http://127.0.0.1:8710/v1/alerts');
    expect((calls[0]?.init.headers as Record<string, string>).Authorization).toBe('Bearer s3cret');
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({ query: 'coins with rsi < 30', timeframe: '4h', trigger: 'enter', interval_s: 30, webhook: true });
  });
});
