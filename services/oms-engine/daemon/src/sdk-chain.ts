/**
 * The dYdX chain through `@dydxprotocol/v4-client-js`.
 *
 * Messages are composed from protocol units (`ChainOrder`), signed with the trading key under the
 * owner's authenticator, and broadcast: short-term orders with `broadcast_tx_sync` (CheckTx),
 * stateful ones with `broadcast_tx_commit` (waits for the block, so a DeliverTx failure is a
 * definitive refusal). Every call has a timeout. With timestamp nonces (the default) several
 * stateful orders can be in flight at once; signing is serialized so no two transactions share a
 * millisecond nonce. Without them, stateful sends are serialized end to end (account sequence).
 */
import Long from 'long';

import type { BroadcastMode, CompositeClient, LocalWallet } from '@dydxprotocol/v4-client-js';

import {
  type Chain,
  type ChainCancel,
  type ChainOrder,
  NotSentError,
  SHORT_TERM,
  type Signer,
  type TxOutcome,
} from './chain.ts';
import { VenueConfigError, VenueUnavailableError, describe } from './errors.ts';
import type { FeeRates } from './indexer.ts';
import { type AuthorizedKey, authorizedKeys } from './keys.ts';
import { sdk } from './sdk.ts';

export interface SdkChainOptions {
  network: 'mainnet' | 'testnet';
  /** Validator RPC endpoint; the SDK's default for the network when omitted. */
  validatorUrl?: string;
  chainId?: string;
  indexerUrl?: string;
  indexerWsUrl?: string;
  useTimestampNonce?: boolean;
  /** How long `broadcast_tx_commit` waits for the block. */
  broadcastTimeoutMs?: number;
  requestTimeoutMs?: number;
  memo?: string;
}

const SIDE = { BUY: 1, SELL: 2 } as const;
const TIME_IN_FORCE = { UNSPECIFIED: 0, IOC: 1, POST_ONLY: 2, FILL_OR_KILL: 3 } as const;
const CONDITION = { UNSPECIFIED: 0, STOP_LOSS: 1, TAKE_PROFIT: 2 } as const;
const SYNC = 'broadcast_tx_sync' as unknown as BroadcastMode;
const COMMIT = 'broadcast_tx_commit' as unknown as BroadcastMode;

function long(value: bigint): Long {
  return Long.fromString(value.toString(), true);
}

function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new VenueUnavailableError(`${what} timed out after ${ms} ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function broadcastRefusal(error: unknown): TxOutcome | null {
  // BroadcastErrorObject (CheckTx returned a non-zero code) is not exported by the SDK.
  if (typeof error !== 'object' || error === null || !('result' in error)) return null;
  const { code, codespace, message } = error as { code?: unknown; codespace?: unknown; message?: unknown };
  if (typeof code !== 'number') return null;
  return {
    ok: false,
    code,
    codespace: typeof codespace === 'string' ? codespace : '',
    log: typeof message === 'string' ? message : 'refused by CheckTx',
  };
}

export class SdkChain implements Chain {
  readonly network: string;
  readonly #options: Required<Omit<SdkChainOptions, 'validatorUrl' | 'chainId' | 'indexerUrl' | 'indexerWsUrl'>> &
    SdkChainOptions;
  #client: Promise<CompositeClient> | undefined;
  readonly #wallets = new Map<string, Promise<LocalWallet>>();
  #signing: Promise<unknown> = Promise.resolve();
  #lastSignedMs = 0;
  #sending: Promise<unknown> = Promise.resolve();

  constructor(options: SdkChainOptions) {
    this.network = options.network;
    this.#options = {
      useTimestampNonce: true,
      broadcastTimeoutMs: 15_000,
      requestTimeoutMs: 10_000,
      memo: 'QuantTerminal Pro',
      ...options,
    };
  }

  #connect(): Promise<CompositeClient> {
    if (this.#client === undefined) {
      const { CompositeClient, Network, IndexerConfig, ValidatorConfig } = sdk();
      const base = this.#options.network === 'mainnet' ? Network.mainnet() : Network.testnet();
      const o = this.#options;
      const network = new Network(
        base.env,
        new IndexerConfig(
          o.indexerUrl ?? base.indexerConfig.restEndpoint,
          o.indexerWsUrl ?? base.indexerConfig.websocketEndpoint,
        ),
        new ValidatorConfig(
          o.validatorUrl ?? base.validatorConfig.restEndpoint,
          o.chainId ?? base.validatorConfig.chainId,
          base.validatorConfig.denoms,
          { broadcastPollIntervalMs: 300, broadcastTimeoutMs: o.broadcastTimeoutMs },
          o.memo,
          o.useTimestampNonce,
        ),
      );
      const connecting = withTimeout(
        CompositeClient.connect(network),
        this.#options.requestTimeoutMs,
        'connecting to the dYdX validator',
      );
      this.#client = connecting;
      connecting.catch(() => {
        if (this.#client === connecting) this.#client = undefined;
      });
    }
    return this.#client;
  }

  async #wallet(signer: Signer): Promise<LocalWallet> {
    let wallet = this.#wallets.get(signer.address);
    if (wallet === undefined) {
      const { LocalWallet: Wallet, BECH32_PREFIX } = sdk();
      wallet = Wallet.fromPrivateKey(signer.privateKey.reveal(), BECH32_PREFIX);
      this.#wallets.set(signer.address, wallet);
    }
    const resolved = await wallet;
    if (resolved.address !== signer.address) {
      this.#wallets.delete(signer.address);
      throw new VenueConfigError('the stored trading key does not match its recorded address');
    }
    return resolved;
  }

  async latestHeight(): Promise<number> {
    const client = await this.#connect();
    return withTimeout(
      client.validatorClient.get.latestBlockHeight(),
      this.#options.requestTimeoutMs,
      'latest block height',
    );
  }

  async place(signer: Signer, order: ChainOrder): Promise<TxOutcome> {
    const client = await this.#connectOrNotSent();
    const composer = client.validatorClient.post.composer;
    let message;
    try {
      message = composer.composeMsgPlaceOrder(
        signer.owner,
        signer.subaccount,
        order.clientId,
        order.clobPairId,
        order.orderFlags,
        order.goodTilBlock,
        order.goodTilBlockTime,
        SIDE[order.side],
        long(order.quantums),
        long(order.subticks),
        TIME_IN_FORCE[order.timeInForce],
        order.reduceOnly,
        order.clientMetadata,
        CONDITION[order.conditionType],
        long(order.triggerSubticks),
      );
    } catch (error) {
      return { ok: false, code: -1, codespace: 'client', log: describe(error) };
    }
    return this.#send(client, signer, message, order.orderFlags);
  }

  async cancel(signer: Signer, cancel: ChainCancel): Promise<TxOutcome> {
    const client = await this.#connectOrNotSent();
    let message;
    try {
      message = client.validatorClient.post.composer.composeMsgCancelOrder(
        signer.owner,
        signer.subaccount,
        cancel.clientId,
        cancel.clobPairId,
        cancel.orderFlags,
        cancel.goodTilBlock,
        cancel.goodTilBlockTime,
      );
    } catch (error) {
      return { ok: false, code: -1, codespace: 'client', log: describe(error) };
    }
    return this.#send(client, signer, message, cancel.orderFlags);
  }

  async authorizedKeys(owner: string): Promise<AuthorizedKey[]> {
    const client = await this.#connect();
    const response = await withTimeout(
      client.getAuthenticators(owner),
      this.#options.requestTimeoutMs,
      'authenticators query',
    );
    return authorizedKeys(response.accountAuthenticators);
  }

  async feeRates(owner: string): Promise<FeeRates> {
    const client = await this.#connect();
    const response = await withTimeout(
      client.validatorClient.get.getUserFeeTier(owner),
      this.#options.requestTimeoutMs,
      'fee tier query',
    );
    const tier = response.tier;
    if (tier === undefined) throw new VenueUnavailableError('the validator returned no fee tier');
    return { maker: tier.makerFeePpm / 1e6, taker: tier.takerFeePpm / 1e6 };
  }

  async #connectOrNotSent(): Promise<CompositeClient> {
    try {
      return await this.#connect();
    } catch (error) {
      throw new NotSentError(describe(error));
    }
  }

  async #send(
    client: CompositeClient,
    signer: Signer,
    message: Awaited<ReturnType<CompositeClient['validatorClient']['post']['composer']['composeMsgCancelOrder']>>,
    orderFlags: number,
  ): Promise<TxOutcome> {
    const stateful = orderFlags !== SHORT_TERM;
    const run = async (): Promise<TxOutcome> => {
      const post = client.validatorClient.post;
      const { SubaccountInfo } = sdk();
      let subaccount;
      let account;
      try {
        const wallet = await this.#wallet(signer);
        subaccount = SubaccountInfo.forPermissionedWallet(wallet, signer.owner, signer.subaccount, [
          Long.fromString(signer.authenticatorId, true),
        ]);
        account = await withTimeout(
          post.account(signer.owner, orderFlags),
          this.#options.requestTimeoutMs,
          'account lookup',
        );
      } catch (error) {
        if (error instanceof VenueConfigError) throw error;
        throw new NotSentError(describe(error));
      }
      let signed: Uint8Array;
      try {
        signed = await this.#sign(() =>
          post.sign(subaccount, () => Promise.resolve([message]), true, undefined, this.#options.memo, () =>
            Promise.resolve(account),
          ),
        );
      } catch (error) {
        return { ok: false, code: -1, codespace: 'client', log: describe(error) };
      }
      let result;
      try {
        result = await withTimeout(
          post.sendSignedTransaction(signed, stateful ? COMMIT : SYNC),
          this.#options.broadcastTimeoutMs + this.#options.requestTimeoutMs,
          'broadcast',
        );
      } catch (error) {
        const refusal = broadcastRefusal(error);
        if (refusal !== null) return refusal;
        throw new VenueUnavailableError(`broadcast outcome unknown: ${describe(error)}`);
      }
      const { code, rawLog, hash } = result as { code?: number; rawLog?: string; hash: string | Uint8Array };
      if (typeof code === 'number' && code !== 0) {
        return { ok: false, code, codespace: '', log: rawLog ?? `DeliverTx code ${code}` };
      }
      return { ok: true, hash: typeof hash === 'string' ? hash : Buffer.from(hash).toString('hex').toUpperCase() };
    };
    if (stateful && !this.#options.useTimestampNonce) {
      // Account sequences: one stateful transaction at a time.
      const next = this.#sending.then(run, run);
      this.#sending = next.catch(() => undefined);
      return next;
    }
    return run();
  }

  /** Signs one transaction at a time, each in a later millisecond than the previous one, so
   * timestamp nonces never repeat. */
  #sign(sign: () => Promise<Uint8Array>): Promise<Uint8Array> {
    const next = this.#signing.then(async () => {
      while (Date.now() <= this.#lastSignedMs) {
        await new Promise((resolve) => setTimeout(resolve, 1));
      }
      try {
        return await sign();
      } finally {
        this.#lastSignedMs = Date.now();
      }
    });
    this.#signing = next.catch(() => undefined);
    return next;
  }
}
