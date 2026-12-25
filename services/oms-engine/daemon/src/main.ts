#!/usr/bin/env node
/**
 * quantterminal-oms-daemon: dYdX v4 execution for the QuantTerminal OMS.
 *
 *   quantterminal-oms-daemon serve
 *   quantterminal-oms-daemon keys prepare --owner dydx1… [--subaccount 0] [--market BTC-USD …]
 *   quantterminal-oms-daemon keys activate --owner dydx1… [--subaccount 0]
 *   quantterminal-oms-daemon keys import --owner dydx1… [--subaccount 0] < trading-key.txt
 *   quantterminal-oms-daemon keys list
 *   quantterminal-oms-daemon keys forget --owner dydx1… [--subaccount 0]
 *
 * Configuration comes from the environment (see `config.ts`).
 */
import { parseArgs } from 'node:util';

import { ConfigError, keystoreSecret, loadConfig, rpcToken } from './config.ts';
import { describe } from './errors.ts';
import { DydxGateway } from './gateway.ts';
import { IndexerClient } from './indexer-client.ts';
import { KeyStore } from './keystore.ts';
import { RpcServer } from './rpc.ts';
import { SdkChain } from './sdk-chain.ts';
import { Secret } from './secret.ts';
import type { VenueEvent } from './protocol.ts';
import { methods } from './service.ts';

const USAGE = `usage:
  quantterminal-oms-daemon serve
  quantterminal-oms-daemon keys prepare --owner <dydx1…> [--subaccount N] [--market BTC-USD …]
  quantterminal-oms-daemon keys activate --owner <dydx1…> [--subaccount N]
  quantterminal-oms-daemon keys import --owner <dydx1…> [--subaccount N] < trading-key.txt
  quantterminal-oms-daemon keys list
  quantterminal-oms-daemon keys forget --owner <dydx1…> [--subaccount N]`;

function log(message: string): void {
  process.stderr.write(`${new Date().toISOString()} ${message}\n`);
}

type Config = ReturnType<typeof loadConfig>;

async function build(config: Config, emit: (event: VenueEvent) => void): Promise<DydxGateway> {
  const keys = await KeyStore.open(config.keystorePath, keystoreSecret());
  const chain = new SdkChain({
    network: config.network,
    ...(config.validatorUrl === undefined ? {} : { validatorUrl: config.validatorUrl }),
    ...(config.chainId === undefined ? {} : { chainId: config.chainId }),
    indexerUrl: config.indexerUrl,
    indexerWsUrl: config.indexerWsUrl,
    useTimestampNonce: config.useTimestampNonce,
  });
  return new DydxGateway(
    {
      chain,
      indexer: new IndexerClient(config.indexerUrl),
      websocketUrl: config.indexerWsUrl,
      keys,
      venue: config.venue,
      slippage: config.slippage,
      oracleBand: config.oracleBand,
      log,
    },
    emit,
  );
}

async function serve(): Promise<void> {
  const token = rpcToken();
  const config = loadConfig();
  let server: RpcServer | undefined;
  const gateway = await build(config, (event) => server?.notify('event', event));
  server = new RpcServer({ host: config.host, port: config.port, token, log }, methods(gateway, config.network));
  const rpc = server;
  await gateway.start();
  const address = await rpc.start();
  log(`dYdX ${config.network} daemon listening on ws://${address.host}:${address.port}`);
  const active = gateway.listKeys().filter((k) => k.status === 'active');
  log(`${active.length} active trading key(s)`);
  let stopping = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (stopping) return;
    stopping = true;
    log(`${signal}: stopping (resting orders stay at the venue)`);
    await rpc.stop();
    await gateway.stop();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8').trim();
}

async function keys(args: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args,
    options: {
      owner: { type: 'string' },
      subaccount: { type: 'string', default: '0' },
      market: { type: 'string', multiple: true, default: [] },
    },
    allowPositionals: true,
  });
  const [action] = positionals;
  const subaccount = Number(values.subaccount);
  if (!Number.isInteger(subaccount) || subaccount < 0) throw new ConfigError('--subaccount must be a number');
  const owner = (): string => {
    if (values.owner === undefined) throw new ConfigError('--owner is required');
    return values.owner;
  };
  const gateway = await build(loadConfig(), () => undefined);
  const print = (value: unknown): void => {
    process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
  };
  switch (action) {
    case 'prepare': {
      const prepared = await gateway.prepareKey(owner(), subaccount, values.market);
      print(prepared);
      log(
        `next: from the owner's wallet, send MsgAddAuthenticator { sender: ${prepared.key.owner}, ` +
          `authenticator_type: "AllOf", data: <authenticator.data_base64 decoded> }, ` +
          `then run "keys activate --owner ${prepared.key.owner} --subaccount ${subaccount}"`,
      );
      break;
    }
    case 'activate':
      print(await gateway.activateKey(owner(), subaccount));
      break;
    case 'import': {
      if (process.stdin.isTTY) {
        throw new ConfigError('pipe the trading key on stdin (e.g. "< trading-key.txt"), not as an argument');
      }
      const text = await readStdin();
      if (!/^(0x)?[0-9a-fA-F]{64}$/.test(text)) throw new ConfigError('stdin is not a hex private key');
      print(await gateway.importKey(owner(), subaccount, new Secret(text.startsWith('0x') ? text : `0x${text}`)));
      break;
    }
    case 'list':
      print(gateway.listKeys());
      break;
    case 'forget': {
      const result = await gateway.forgetKey(owner(), subaccount);
      print(result);
      if (result.authenticator_id !== null) {
        log(
          `the key is gone from this machine; to revoke it on chain, send MsgRemoveAuthenticator ` +
            `{ sender: ${owner()}, id: ${result.authenticator_id} } from the owner's wallet`,
        );
      }
      break;
    }
    default:
      throw new ConfigError(USAGE);
  }
}

async function main(argv: string[]): Promise<void> {
  const [command = 'serve', ...rest] = argv;
  switch (command) {
    case 'serve':
      await serve();
      return;
    case 'keys':
      await keys(rest);
      process.exit(0);
      return;
    case 'help':
    case '--help':
    case '-h':
      process.stdout.write(`${USAGE}\n`);
      return;
    default:
      throw new ConfigError(USAGE);
  }
}

main(process.argv.slice(2)).catch((error: unknown) => {
  log(error instanceof ConfigError ? error.message : describe(error));
  process.exit(error instanceof ConfigError ? 2 : 1);
});
