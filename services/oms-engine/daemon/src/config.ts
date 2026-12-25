/**
 * Daemon configuration, from environment variables.
 *
 * | Variable | Default | |
 * |---|---|---|
 * | `QT_DYDX_NETWORK` | `testnet` | `mainnet` or `testnet` |
 * | `QT_DYDX_VALIDATOR_URL`, `QT_DYDX_CHAIN_ID` | the SDK's for the network | |
 * | `QT_DYDX_INDEXER_URL`, `QT_DYDX_INDEXER_WS_URL` | the SDK's for the network | |
 * | `QT_DYDX_SLIPPAGE` | `0.05` | worst-price distance of market and stop-market orders |
 * | `QT_DYDX_ORACLE_BAND` | twice the slippage, at least `0.1` | a market order never accepts a price further than this from the oracle price |
 * | `QT_DYDX_TIMESTAMP_NONCE` | `1` | sign with timestamp nonces (`0`: account sequences) |
 * | `QT_DAEMON_VENUE` | `dydx` | venue name reported to the OMS |
 * | `QT_DAEMON_HOST`, `QT_DAEMON_PORT` | `127.0.0.1`, `8765` | loopback only |
 * | `QT_DAEMON_TOKEN` or `QT_DAEMON_TOKEN_FILE` | required for `serve` | RPC bearer token |
 * | `QT_DAEMON_KEYSTORE` | `~/.quantterminal/dydx-trading-keys.json` | encrypted trading keys |
 * | `QT_DAEMON_KEYSTORE_KEY` | | 32 bytes, base64 |
 * | `QT_DAEMON_KEYSTORE_PASSPHRASE` or `QT_DAEMON_KEYSTORE_PASSPHRASE_FILE` | | instead of a raw key |
 */
import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { defaultBand } from './gateway.ts';
import type { KeystoreSecret } from './keystore.ts';
import { sdk } from './sdk.ts';
import { Secret } from './secret.ts';

export interface DaemonConfig {
  network: 'mainnet' | 'testnet';
  validatorUrl: string | undefined;
  chainId: string | undefined;
  indexerUrl: string;
  indexerWsUrl: string;
  slippage: number;
  oracleBand: number;
  useTimestampNonce: boolean;
  venue: string;
  host: string;
  port: number;
  keystorePath: string;
}

export class ConfigError extends Error {
  override name = 'ConfigError';
}

type Env = Record<string, string | undefined>;

function value(env: Env, name: string): string | undefined {
  const v = env[name]?.trim();
  return v === undefined || v === '' ? undefined : v;
}

function secretFile(path: string, what: string): Secret {
  if (process.platform !== 'win32' && (statSync(path).mode & 0o077) !== 0) {
    throw new ConfigError(`${what} file ${path} is readable by other users; run chmod 600 on it`);
  }
  const text = readFileSync(path, 'utf8').trim();
  if (text === '') throw new ConfigError(`${what} file ${path} is empty`);
  return new Secret(text);
}

export function loadConfig(env: Env = process.env): DaemonConfig {
  const network = value(env, 'QT_DYDX_NETWORK') ?? 'testnet';
  if (network !== 'mainnet' && network !== 'testnet') {
    throw new ConfigError(`QT_DYDX_NETWORK must be mainnet or testnet, not ${network}`);
  }
  const { Network } = sdk();
  const base = network === 'mainnet' ? Network.mainnet() : Network.testnet();
  const slippage = Number(value(env, 'QT_DYDX_SLIPPAGE') ?? '0.05');
  if (!(slippage > 0 && slippage < 1)) throw new ConfigError('QT_DYDX_SLIPPAGE must be between 0 and 1');
  const oracleBand = Number(value(env, 'QT_DYDX_ORACLE_BAND') ?? defaultBand(slippage));
  if (!(oracleBand >= slippage && oracleBand < 1)) {
    throw new ConfigError('QT_DYDX_ORACLE_BAND must be at least QT_DYDX_SLIPPAGE and below 1');
  }
  const port = Number(value(env, 'QT_DAEMON_PORT') ?? '8765');
  if (!Number.isInteger(port) || port < 0 || port > 65_535) throw new ConfigError('QT_DAEMON_PORT is not a port');
  return {
    network,
    validatorUrl: value(env, 'QT_DYDX_VALIDATOR_URL'),
    chainId: value(env, 'QT_DYDX_CHAIN_ID'),
    indexerUrl: value(env, 'QT_DYDX_INDEXER_URL') ?? base.indexerConfig.restEndpoint,
    indexerWsUrl: value(env, 'QT_DYDX_INDEXER_WS_URL') ?? base.indexerConfig.websocketEndpoint,
    slippage,
    oracleBand,
    useTimestampNonce: (value(env, 'QT_DYDX_TIMESTAMP_NONCE') ?? '1') !== '0',
    venue: value(env, 'QT_DAEMON_VENUE') ?? 'dydx',
    host: value(env, 'QT_DAEMON_HOST') ?? '127.0.0.1',
    port,
    keystorePath:
      value(env, 'QT_DAEMON_KEYSTORE') ?? join(homedir(), '.quantterminal', 'dydx-trading-keys.json'),
  };
}

export function rpcToken(env: Env = process.env): Secret {
  const inline = value(env, 'QT_DAEMON_TOKEN');
  if (inline !== undefined) return new Secret(inline);
  const file = value(env, 'QT_DAEMON_TOKEN_FILE');
  if (file !== undefined) return secretFile(file, 'QT_DAEMON_TOKEN_FILE');
  throw new ConfigError('set QT_DAEMON_TOKEN or QT_DAEMON_TOKEN_FILE');
}

export function keystoreSecret(env: Env = process.env): KeystoreSecret {
  const key = value(env, 'QT_DAEMON_KEYSTORE_KEY');
  if (key !== undefined) return { kind: 'key', key: new Secret(key) };
  const passphrase = value(env, 'QT_DAEMON_KEYSTORE_PASSPHRASE');
  if (passphrase !== undefined) return { kind: 'passphrase', passphrase: new Secret(passphrase) };
  const file = value(env, 'QT_DAEMON_KEYSTORE_PASSPHRASE_FILE');
  if (file !== undefined) {
    return { kind: 'passphrase', passphrase: secretFile(file, 'QT_DAEMON_KEYSTORE_PASSPHRASE_FILE') };
  }
  throw new ConfigError(
    'set QT_DAEMON_KEYSTORE_KEY (32 bytes, base64) or QT_DAEMON_KEYSTORE_PASSPHRASE(_FILE) to unlock the key store',
  );
}
