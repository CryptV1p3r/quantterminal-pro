/**
 * The real daemon (gateway, keystore, RPC server) in front of the simulated dYdX chain and
 * indexer, for the OMS's cross-language tests (`services/oms-engine/tests/test_remote.py`).
 *
 *   node test/serve-fake.ts
 *
 * Prints one JSON line on stdout, `{"url", "token", "owner"}`, once it is listening; logs go to
 * stderr. A trading key for a generated owner is authorized and active (subaccount 0), so the OMS
 * can trade `${owner}/0` straight away. Besides the venue methods it serves test controls:
 * `test.set_oracle {ticker, price}`, `test.block {}`, `test.drop_sockets {}` and `test.placed {}`.
 * Exits on SIGTERM, SIGINT or when stdin closes (the parent test process went away).
 */
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { InvalidParamsError } from '../src/errors.ts';
import { DydxGateway } from '../src/gateway.ts';
import { IndexerClient } from '../src/indexer-client.ts';
import { newTradingKey } from '../src/keys.ts';
import { KeyStore } from '../src/keystore.ts';
import { object, string } from '../src/protocol.ts';
import { RpcServer, type Handler } from '../src/rpc.ts';
import { Secret } from '../src/secret.ts';
import { methods } from '../src/service.ts';
import { FakeDydx } from './fake-dydx.ts';

function log(message: string): void {
  process.stderr.write(`${new Date().toISOString()} serve-fake ${message}\n`);
}

async function main(): Promise<void> {
  const fake = new FakeDydx();
  const urls = await fake.start();
  const dir = await mkdtemp(join(tmpdir(), 'qt-daemon-serve-'));
  const keys = await KeyStore.open(join(dir, 'keys.json'), {
    kind: 'key',
    key: new Secret(randomBytes(32).toString('base64')),
  });
  let server: RpcServer | undefined;
  const gateway = new DydxGateway(
    {
      chain: fake,
      indexer: new IndexerClient(urls.rest, 2_000),
      websocketUrl: urls.ws,
      keys,
      blockTimeMs: 5,
      stream: { backoffMs: [20] },
      log,
    },
    (event) => server?.notify('event', event),
  );
  await gateway.start();

  // The owner's key exists only to stand in for the wallet that adds the authenticator; it is
  // never given to the daemon.
  const owner = await newTradingKey();
  const prepared = await gateway.prepareKey(owner.address, 0, []);
  fake.addAuthenticator(owner.address, 'AllOf', Buffer.from(prepared.authenticator.data_base64, 'base64'));
  await gateway.activateKey(owner.address, 0);

  const controls: Record<string, Handler> = {
    'test.set_oracle': async (params) => {
      const raw = object(params, 'params');
      const price = raw['price'];
      if (typeof price !== 'number' || !Number.isFinite(price) || price <= 0) {
        throw new InvalidParamsError('price must be a positive number');
      }
      fake.setOracle(string(raw, 'ticker'), price);
      return null;
    },
    'test.block': async () => {
      fake.block();
      return fake.height;
    },
    'test.drop_sockets': async () => {
      fake.dropSockets();
      return null;
    },
    'test.placed': async () =>
      fake.placed.map((order) => ({
        clob_pair_id: order.clobPairId,
        client_id: order.clientId,
        order_flags: order.orderFlags,
        side: order.side,
        quantums: order.quantums.toString(),
        subticks: order.subticks.toString(),
        time_in_force: order.timeInForce,
        reduce_only: order.reduceOnly,
        trigger_subticks: order.triggerSubticks.toString(),
      })),
  };

  const token = new Secret(randomBytes(24).toString('hex'));
  server = new RpcServer({ host: '127.0.0.1', port: 0, token, log }, { ...methods(gateway, 'fake'), ...controls });
  const rpc = server;
  const address = await rpc.start();
  process.stdout.write(
    `${JSON.stringify({ url: `ws://${address.host}:${address.port}`, token: token.reveal(), owner: owner.address })}\n`,
  );

  let stopping = false;
  const shutdown = async (why: string): Promise<void> => {
    if (stopping) return;
    stopping = true;
    log(`${why}: stopping`);
    await rpc.stop();
    await gateway.stop();
    await fake.stop();
    await rm(dir, { recursive: true, force: true });
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.stdin.on('end', () => void shutdown('stdin closed'));
  process.stdin.resume();
}

main().catch((error: unknown) => {
  log(error instanceof Error ? (error.stack ?? error.message) : String(error));
  process.exit(1);
});
