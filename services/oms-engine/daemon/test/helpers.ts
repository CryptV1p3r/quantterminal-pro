import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { DydxGateway, type GatewayOptions } from '../src/gateway.ts';
import { IndexerClient } from '../src/indexer-client.ts';
import { newTradingKey } from '../src/keys.ts';
import { KeyStore } from '../src/keystore.ts';
import type { VenueEvent, VenueOrder } from '../src/protocol.ts';
import { Secret } from '../src/secret.ts';
import { FakeDydx } from './fake-dydx.ts';

export interface Harness {
  fake: FakeDydx;
  gateway: DydxGateway;
  keys: KeyStore;
  events: VenueEvent[];
  owner: string;
  ownerKey: Secret;
  dir: string;
  storeKey: Secret;
  clock: { now: number };
  urls: { rest: string; ws: string };
  /** Generates a trading key, has the owner authorize it, activates it. */
  activate(subaccount?: number, markets?: string[]): Promise<void>;
  waitFor(predicate: (events: VenueEvent[]) => boolean, timeoutMs?: number): Promise<void>;
  close(): Promise<void>;
}

let counter = 0;

export function venueOrder(owner: string, overrides: Partial<VenueOrder> = {}): VenueOrder {
  counter += 1;
  return {
    client_id: `b${counter}.entry.0`,
    order_id: `b${counter}`,
    account_id: `${owner}/0`,
    symbol: 'BTC-USD',
    role: 'ENTRY',
    side: 'BUY',
    type: 'LIMIT',
    qty: 0.01,
    price: 59_000,
    trigger_price: null,
    reduce_only: false,
    ...overrides,
  };
}

export async function harness(options: Partial<GatewayOptions> = {}): Promise<Harness> {
  const fake = new FakeDydx();
  const urls = await fake.start();
  const dir = await mkdtemp(join(tmpdir(), 'qt-daemon-'));
  const storeKey = new Secret(randomBytes(32).toString('base64'));
  const keys = await KeyStore.open(join(dir, 'keys.json'), { kind: 'key', key: storeKey });
  const owner = await newTradingKey();
  const events: VenueEvent[] = [];
  const clock = { now: Date.now() };
  const gateway = new DydxGateway(
    {
      chain: fake,
      indexer: new IndexerClient(urls.rest, 2_000),
      websocketUrl: urls.ws,
      keys,
      clock: () => clock.now,
      blockTimeMs: 5,
      stream: { backoffMs: [20] },
      ...options,
    },
    (event) => events.push(event),
  );
  await gateway.start();
  const h: Harness = {
    fake,
    gateway,
    keys,
    events,
    owner: owner.address,
    ownerKey: owner.privateKey,
    dir,
    storeKey,
    clock,
    urls,
    async activate(subaccount = 0, markets: string[] = []) {
      const prepared = await gateway.prepareKey(owner.address, subaccount, markets);
      fake.addAuthenticator(owner.address, 'AllOf', Buffer.from(prepared.authenticator.data_base64, 'base64'));
      await gateway.activateKey(owner.address, subaccount);
      await h.waitFor(() => fake.socketCount > 0);
      // Let the subaccount subscription land before trading.
      await new Promise((resolve) => setTimeout(resolve, 50));
    },
    async waitFor(predicate, timeoutMs = 3_000) {
      const deadline = Date.now() + timeoutMs;
      while (!predicate(events)) {
        if (Date.now() > deadline) {
          throw new Error(`timed out; events so far: ${JSON.stringify(events)}`);
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    },
    async close() {
      await gateway.stop();
      await fake.stop();
      await rm(dir, { recursive: true, force: true });
    },
  };
  return h;
}

export function ofKind<K extends VenueEvent['kind']>(
  events: VenueEvent[],
  kind: K,
  clientId?: string,
): Extract<VenueEvent, { kind: K }>[] {
  return events.filter(
    (e): e is Extract<VenueEvent, { kind: K }> =>
      e.kind === kind && (clientId === undefined || ('client_id' in e && e.client_id === clientId)),
  );
}
