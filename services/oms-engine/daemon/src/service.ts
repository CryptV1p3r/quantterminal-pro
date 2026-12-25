/**
 * The daemon's RPC methods: the venue contract the OMS calls, and trading key management.
 *
 * Private keys never travel over RPC: `keys.prepare` generates a key inside the daemon and
 * returns only its public key and the authenticator the owner must add; importing an existing
 * key is a local CLI command (`keys import`, reading the key from stdin).
 */
import { VenueConfigError, InvalidParamsError } from './errors.ts';
import type { DydxGateway } from './gateway.ts';
import { integer, object, parsePreviewRequest, parseVenueOrder, string } from './protocol.ts';
import type { Handler } from './rpc.ts';

export const DAEMON_VERSION = '0.1.0';

function markets(raw: Record<string, unknown>): string[] {
  const value = raw['markets'] ?? [];
  if (!Array.isArray(value) || !value.every((m) => typeof m === 'string' && m !== '')) {
    throw new InvalidParamsError('markets must be a list of market names');
  }
  return value as string[];
}

export function methods(gateway: DydxGateway, network: string): Record<string, Handler> {
  return {
    hello: async () => ({
      venue: gateway.venue,
      network,
      version: DAEMON_VERSION,
      capabilities: gateway.capabilities,
    }),
    instrument: async (params) => gateway.instrument(string(object(params, 'params'), 'symbol')),
    place: async (params) => gateway.place(parseVenueOrder(object(params, 'params')['order'])),
    cancel: async (params) => gateway.cancel(parseVenueOrder(object(params, 'params')['order'])),
    amend: async () => {
      throw new VenueConfigError('dYdX orders are changed by cancel and place; amend is not supported');
    },
    lookup: async (params) => gateway.lookup(parseVenueOrder(object(params, 'params')['order'])),
    subscribe: async (params) => {
      await gateway.subscribe(string(object(params, 'params'), 'symbol'));
      return null;
    },
    positions: async (params) => gateway.positions(string(object(params, 'params'), 'account_id')),
    preview: async (params) => gateway.preview(parsePreviewRequest(object(params, 'params')['request'])),
    history: async (params) => {
      const raw = object(params, 'params');
      return gateway.history(string(raw, 'symbol'), string(raw, 'timeframe'), integer(raw, 'limit'));
    },
    'keys.prepare': async (params) => {
      const raw = object(params, 'params');
      return gateway.prepareKey(string(raw, 'owner'), integer(raw, 'subaccount', 0), markets(raw));
    },
    'keys.activate': async (params) => {
      const raw = object(params, 'params');
      return gateway.activateKey(string(raw, 'owner'), integer(raw, 'subaccount', 0));
    },
    'keys.list': async () => {
      await gateway.syncKeys();
      return gateway.listKeys();
    },
    'keys.forget': async (params) => {
      const raw = object(params, 'params');
      return gateway.forgetKey(string(raw, 'owner'), integer(raw, 'subaccount', 0));
    },
  };
}
