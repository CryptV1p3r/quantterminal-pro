import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { CONDITIONAL, LONG_TERM, SHORT_TERM } from '../src/chain.ts';
import { VenueConfigError, VenueUnavailableError } from '../src/errors.ts';
import { tickerOf, parseAccount } from '../src/gateway.ts';
import { newTradingKey } from '../src/keys.ts';
import { clientIdOf } from '../src/numeric.ts';
import { BTC } from './fake-dydx.ts';
import { type Harness, harness, ofKind, venueOrder } from './helpers.ts';

let h: Harness;

beforeEach(async () => {
  h = await harness();
});

afterEach(async () => {
  await h.close();
});

describe('names', () => {
  it('maps OMS symbols and accounts to dYdX', () => {
    expect(tickerOf('BTC-USD')).toBe('BTC-USD');
    expect(tickerOf('btc/usd')).toBe('BTC-USD');
    expect(tickerOf('BTC/USD:USD')).toBe('BTC-USD');
    expect(tickerOf('ETHUSD')).toBe('ETH-USD');
    expect(() => parseAccount('0xabc')).toThrow(VenueConfigError);
  });
});

describe('trading keys', () => {
  it('prepares, waits for the owner, activates, and never exposes the private key', async () => {
    const prepared = await h.gateway.prepareKey(h.owner, 0, ['BTC-USD']);
    expect(prepared.key.status).toBe('pending');
    expect(prepared.key.markets).toEqual(['BTC-USD']);
    expect(prepared.authenticator.type).toBe('AllOf');
    const order = venueOrder(h.owner);
    await expect(h.gateway.place(order)).rejects.toThrow(/not active yet/);
    await expect(h.gateway.activateKey(h.owner, 0)).rejects.toThrow(/has not authorized/);

    h.fake.addAuthenticator(h.owner, 'AllOf', Buffer.from(prepared.authenticator.data_base64, 'base64'));
    const active = await h.gateway.activateKey(h.owner, 0);
    expect(active.status).toBe('active');
    expect(active.authenticatorId).toBe('1');

    const record = h.keys.get(h.owner, 0);
    const secret = record?.privateKey.reveal().slice(2) ?? 'missing';
    expect(JSON.stringify(h.gateway.listKeys())).not.toContain(secret);
    expect(await readFile(join(h.dir, 'keys.json'), 'utf8')).not.toContain(secret);
    await expect(h.gateway.prepareKey(h.owner, 0, [])).rejects.toThrow(/already has an active trading key/);
  });

  it('imports only keys the owner authorized, never the owner key itself', async () => {
    await expect(h.gateway.importKey(h.owner, 0, h.ownerKey)).rejects.toThrow(/owner key/);
    const outside = await newTradingKey();
    await expect(h.gateway.importKey(h.owner, 0, outside.privateKey)).rejects.toThrow(/not an authorized trading key/);

    const prepared = await h.gateway.prepareKey(h.owner, 0, []);
    h.fake.addAuthenticator(h.owner, 'AllOf', Buffer.from(prepared.authenticator.data_base64, 'base64'));
    const pending = h.keys.get(h.owner, 0);
    if (pending === undefined) throw new Error('no pending key');
    const imported = await h.gateway.importKey(h.owner, 0, pending.privateKey);
    expect(imported.status).toBe('active');
    expect((await h.gateway.forgetKey(h.owner, 0)).removed).toBe(true);
    expect(h.gateway.listKeys()).toEqual([]);
  });

  it('is refused by the chain outside the markets it was authorized for', async () => {
    await h.activate(0, ['BTC-USD']);
    const events = await h.gateway.place(venueOrder(h.owner, { symbol: 'ETH-USD', price: 2_900, qty: 0.1 }));
    expect(events).toMatchObject([{ kind: 'rejected', reason: 'clob pair not allowed' }]);
  });

  it('is refused once the owner revokes it', async () => {
    await h.activate();
    const id = h.keys.get(h.owner, 0)?.authenticatorId;
    h.fake.removeAuthenticator(h.owner, Number(id));
    const events = await h.gateway.place(venueOrder(h.owner));
    expect(events).toMatchObject([{ kind: 'rejected', reason: 'authenticator not found' }]);
  });
});

describe('orders', () => {
  beforeEach(async () => {
    await h.activate();
  });

  it('runs a bracket: limit entry, native stop, take-profit, cancel', async () => {
    const entry = venueOrder(h.owner, { price: 59_000, qty: 0.02 });
    const accepted = await h.gateway.place(entry);
    expect(accepted).toMatchObject([{ kind: 'accepted', client_id: entry.client_id }]);
    const sent = h.fake.placed.at(-1);
    expect(sent).toMatchObject({ orderFlags: LONG_TERM, timeInForce: 'UNSPECIFIED', reduceOnly: false, clientMetadata: 0 });
    expect(sent?.clientId).toBe(clientIdOf(entry.client_id));
    expect(sent?.subticks).toBe(5_900_000_000n);
    expect(sent?.quantums).toBe(200_000_000n);

    h.fake.setOracle('BTC-USD', 58_990);
    await h.waitFor((e) => ofKind(e, 'filled', entry.client_id).length === 1);
    expect(ofKind(h.events, 'filled', entry.client_id)[0]).toMatchObject({ qty: 0.02, price: 59_000, liquidity: 'MAKER' });
    expect(ofKind(h.events, 'filled', entry.client_id)[0]?.fee).toBeCloseTo(-0.118, 9);

    const stop = venueOrder(h.owner, {
      client_id: `${entry.order_id}.stop.0`,
      order_id: entry.order_id,
      role: 'STOP',
      side: 'SELL',
      type: 'STOP_MARKET',
      qty: 0.02,
      price: null,
      trigger_price: 58_000,
    });
    expect(await h.gateway.place(stop)).toMatchObject([{ kind: 'accepted' }]);
    expect(h.fake.placed.at(-1)).toMatchObject({
      orderFlags: CONDITIONAL,
      conditionType: 'STOP_LOSS',
      timeInForce: 'IOC',
      reduceOnly: true,
      triggerSubticks: 5_800_000_000n,
      // Worst price 5% through the trigger, rounded away from the market.
      subticks: 5_510_000_000n,
      clientMetadata: 1,
    });

    const tp = venueOrder(h.owner, {
      client_id: `${entry.order_id}.tp1.0`,
      order_id: entry.order_id,
      role: 'TAKE_PROFIT',
      side: 'SELL',
      type: 'LIMIT',
      qty: 0.02,
      price: 60_000,
    });
    expect(await h.gateway.place(tp)).toMatchObject([{ kind: 'accepted' }]);
    // Resting orders cannot be reduce-only on dYdX.
    expect(h.fake.placed.at(-1)).toMatchObject({ orderFlags: LONG_TERM, reduceOnly: false });

    h.fake.setOracle('BTC-USD', 60_010);
    await h.waitFor((e) => ofKind(e, 'filled', tp.client_id).length === 1);
    expect(await h.gateway.cancel(stop)).toMatchObject([{ kind: 'cancelled', client_id: stop.client_id }]);
    // The stream's report of the same cancel is not repeated.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(ofKind(h.events, 'cancelled', stop.client_id)).toHaveLength(0);

    expect(await h.gateway.positions(`${h.owner}/0`)).toEqual([]);
    expect(h.fake.positions.get(`${h.owner}/0/BTC-USD`)?.realized).toBeCloseTo(0.02 * 1_000 + 0.118 + 0.12, 6);
  });

  it('reports a triggered stop and its fill', async () => {
    const entry = venueOrder(h.owner, { price: 60_100, qty: 0.01 });
    await h.gateway.place(entry);
    await h.waitFor((e) => ofKind(e, 'filled', entry.client_id).length === 1);
    const stop = venueOrder(h.owner, {
      role: 'STOP',
      side: 'SELL',
      type: 'STOP_MARKET',
      price: null,
      trigger_price: 59_500,
    });
    await h.gateway.place(stop);
    const open = await h.gateway.lookup(stop);
    expect(open).toMatchObject({ status: 'OPEN', triggered: false, price: null, trigger_price: 59_500 });

    h.fake.setOracle('BTC-USD', 59_400);
    await h.waitFor((e) => ofKind(e, 'filled', stop.client_id).length === 1);
    expect(ofKind(h.events, 'triggered', stop.client_id)).toHaveLength(1);
    expect(ofKind(h.events, 'filled', stop.client_id)[0]).toMatchObject({ price: 59_400, liquidity: 'TAKER' });
    expect(await h.gateway.lookup(stop)).toMatchObject({ status: 'FILLED', triggered: true, fills: [{ qty: 0.01 }] });
  });

  it('sends market orders as short-term IOC orders with a worst price', async () => {
    const order = venueOrder(h.owner, { type: 'MARKET', price: null, qty: 0.6 });
    const height = h.fake.height;
    expect(await h.gateway.place(order)).toMatchObject([{ kind: 'accepted' }]);
    expect(h.fake.placed.at(-1)).toMatchObject({
      orderFlags: SHORT_TERM,
      timeInForce: 'IOC',
      goodTilBlock: height + 15,
      goodTilBlockTime: 0,
      // Best ask 60001 + 5% = 63001.05, rounded up to the tick: 63002.
      subticks: 6_300_200_000n,
      reduceOnly: false,
    });
    await h.waitFor((e) => ofKind(e, 'filled', order.client_id).length === 2);
    expect(ofKind(h.events, 'filled', order.client_id).map((f) => [f.qty, f.price])).toEqual([
      [0.5, 60_001],
      [0.1, 60_002],
    ]);

    const flatten = venueOrder(h.owner, { role: 'FLATTEN', side: 'SELL', type: 'MARKET', price: null, qty: 0.6 });
    await h.gateway.place(flatten);
    expect(h.fake.placed.at(-1)).toMatchObject({ reduceOnly: true, timeInForce: 'IOC' });
    await h.waitFor((e) => ofKind(e, 'filled', flatten.client_id).length === 2);
  });

  it('reports an IOC remainder cancelled only after its good-til-block', async () => {
    const order = venueOrder(h.owner, { type: 'MARKET', price: null, qty: 3 });
    await h.gateway.place(order);
    await h.waitFor((e) => ofKind(e, 'filled', order.client_id).length === 5);
    // The indexer says BEST_EFFORT_CANCELED, but another proposer could still match it.
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(ofKind(h.events, 'cancelled', order.client_id)).toHaveLength(0);
    expect(await h.gateway.lookup(order)).toMatchObject({ status: 'OPEN' });

    for (let i = 0; i < 16; i += 1) h.fake.block();
    await h.waitFor((e) => ofKind(e, 'cancelled', order.client_id).length === 1);
    expect(await h.gateway.lookup(order)).toMatchObject({ status: 'CANCELLED', fills: { length: 5 } });
  });

  it('rejects what the venue cannot take and keeps unknown outcomes unknown', async () => {
    const offStep = venueOrder(h.owner, { qty: 0.00015 });
    const before = h.fake.placed.length;
    expect(await h.gateway.place(offStep)).toMatchObject([{ kind: 'rejected', reason: /step 0.0001/ }]);
    expect(h.fake.placed.length).toBe(before);

    h.fake.refuseNext('insufficient collateral');
    expect(await h.gateway.place(venueOrder(h.owner))).toMatchObject([
      { kind: 'rejected', reason: 'insufficient collateral' },
    ]);

    const twice = venueOrder(h.owner);
    await h.gateway.place(twice);
    await expect(h.gateway.place(twice)).rejects.toThrow(VenueUnavailableError);

    const lost = venueOrder(h.owner);
    h.fake.failNext('place', 'unknown');
    await expect(h.gateway.place(lost)).rejects.toThrow(VenueUnavailableError);
    await expect(h.gateway.lookup(lost)).rejects.toThrow(/not indexed yet/);
    h.clock.now += 31_000;
    expect(await h.gateway.lookup(lost)).toBeNull();

    const unsent = venueOrder(h.owner);
    h.fake.failNext('place', 'not-sent');
    await expect(h.gateway.place(unsent)).rejects.toThrow(/not sent/);
    expect(await h.gateway.lookup(unsent)).toBeNull();

    const market = h.fake.markets.get('BTC-USD');
    if (market !== undefined) market.status = 'CANCEL_ONLY';
    h.clock.now += 61_000;
    expect(await h.gateway.place(venueOrder(h.owner))).toMatchObject([{ kind: 'rejected', reason: 'BTC-USD is CANCEL_ONLY' }]);
  });

  it('waits out indexer lag before saying an order is gone', async () => {
    const order = venueOrder(h.owner);
    await h.gateway.place(order);
    const id = [...h.fake.orders.values()].find((o) => o.clientId === clientIdOf(order.client_id))?.id ?? '';
    h.fake.hidden.add(id);
    await expect(h.gateway.lookup(order)).rejects.toThrow(/not indexed yet/);
    h.fake.hidden.delete(id);
    expect(await h.gateway.lookup(order)).toMatchObject({ status: 'OPEN', price: 59_000, qty: 0.01 });
  });

  it('answers a cancel of a filled order with its fills', async () => {
    const order = venueOrder(h.owner, { price: 60_500 });
    await h.gateway.place(order);
    await h.waitFor((e) => ofKind(e, 'filled', order.client_id).length === 1);
    const events = await h.gateway.cancel(order);
    expect(events.map((e) => e.kind)).toEqual(['accepted', 'filled']);
  });

  it('catches up after the indexer websocket drops', async () => {
    const order = venueOrder(h.owner, { price: 59_500 });
    await h.gateway.place(order);
    h.fake.dropSockets();
    h.fake.setOracle('BTC-USD', 59_400);
    expect(ofKind(h.events, 'filled', order.client_id)).toHaveLength(0);
    await h.waitFor((e) => ofKind(e, 'filled', order.client_id).length === 1);
    expect(h.gateway.streamConnections).toBeGreaterThanOrEqual(2);
  });

  it('streams oracle prices for subscribed symbols', async () => {
    await h.gateway.subscribe('BTC/USD');
    expect(ofKind(h.events, 'price')[0]).toMatchObject({ symbol: 'BTC/USD', price: 60_000, venue: 'dydx' });
    await new Promise((resolve) => setTimeout(resolve, 50));
    h.fake.setOracle('BTC-USD', 60_250);
    await h.waitFor((e) => ofKind(e, 'price').some((p) => p.price === 60_250));
  });

  it('reports positions with the oracle as mark', async () => {
    const order = venueOrder(h.owner, { price: 60_500, qty: 0.5 });
    await h.gateway.place(order);
    h.fake.setOracle('BTC-USD', 61_000);
    const [position] = await h.gateway.positions(`${h.owner}/0`);
    expect(position).toMatchObject({
      account_id: `${h.owner}/0`,
      venue: 'dydx',
      asset_class: 'CRYPTO',
      symbol: 'BTC-USD',
      net_qty: 0.5,
      avg_entry: 60_000,
      mark_price: 61_000,
      unrealized_pnl: 500,
      margin_used: 0.5 * 61_000 * BTC.initialMarginFraction,
      delta_exposure: 30_500,
    });
  });
});

describe('previews and history', () => {
  it('previews a market order against the book, with zero gas', async () => {
    const preview = await h.gateway.preview({ account_id: `${h.owner}/0`, symbol: 'BTC-USD', side: 'BUY', qty: 0.7, limit_price: null });
    expect(preview.mid_price).toBe(60_000);
    expect(preview.expected_avg_price).toBeCloseTo((0.5 * 60_001 + 0.2 * 60_002) / 0.7, 9);
    expect(preview.worst_price).toBe(60_002);
    expect(preview.slippage_bps).toBeCloseTo(((preview.expected_avg_price - 60_000) / 60_000) * 10_000, 9);
    expect(preview.fee_rate).toBe(0.0005);
    expect(preview).toMatchObject({ fillable_qty: 0.7, gas_units: 0, gas_fee: 0, gas_asset: 'USDC' });
    expect(preview.notes).toContain('dYdX charges no gas for placing or cancelling orders');

    const resting = await h.gateway.preview({ account_id: `${h.owner}/0`, symbol: 'BTC-USD', side: 'SELL', qty: 1, limit_price: 61_000 });
    expect(resting).toMatchObject({ expected_avg_price: 61_000, fee_rate: -0.0001, fillable_qty: 1 });
    expect(resting.notes[0]).toBe('rests on the book as a maker order');

    const thin = await h.gateway.preview({ account_id: `${h.owner}/0`, symbol: 'BTC-USD', side: 'SELL', qty: 4, limit_price: 59_997 });
    expect(thin.fillable_qty).toBe(1.5);
    expect(thin.notes[0]).toMatch(/only 1.5 of 4/);
  });

  it('returns closed candles, oldest first', async () => {
    const minute = 60_000;
    const start = Math.floor(h.clock.now / minute) * minute;
    h.fake.candles.set(
      'BTC-USD|1MIN',
      [3, 2, 1, 0].map((k) => ({
        startedAt: start - k * minute,
        open: 100 + k,
        high: 110 + k,
        low: 90 + k,
        close: 105 + k,
        volume: 2,
        trades: 7,
      })),
    );
    const bars = await h.gateway.history('BTC-USD', '1m', 2);
    expect(bars.map((b) => b.ts_open)).toEqual([start - 2 * minute, start - minute]);
    expect(bars[1]).toMatchObject({ venue: 'dydx', timeframe: '1m', open: 101, close: 106, volume: 2, quote_volume: 212, trades_count: 7 });
    expect(await h.gateway.history('BTC-USD', '3m', 2)).toEqual([]);
  });
});
