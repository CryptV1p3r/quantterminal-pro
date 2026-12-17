/**
 * What the gateway needs from the dYdX chain: sign and broadcast with a trading key, and a few
 * validator queries. `sdk-chain.ts` implements it with `@dydxprotocol/v4-client-js`; tests use an
 * in-memory exchange with the same contract. Reads of orders, fills and markets go to the indexer
 * (`indexer-client.ts`).
 *
 * Contract for `place` and `cancel`: a definitive refusal (CheckTx or DeliverTx returned a
 * non-zero code, or signing refused the message) is a `{ ok: false }` outcome; `NotSentError`
 * means nothing was broadcast; any other thrown error means the outcome is unknown (the
 * transaction may or may not land).
 */
import type { FeeRates, Side } from './indexer.ts';
import type { AuthorizedKey } from './keys.ts';
import type { Secret } from './secret.ts';

/** A trading key acting for an owner's subaccount through an authenticator. */
export interface Signer {
  owner: string;
  subaccount: number;
  address: string;
  authenticatorId: string;
  privateKey: Secret;
}

export const SHORT_TERM = 0;
export const CONDITIONAL = 32;
export const LONG_TERM = 64;

export type OrderFlags = typeof SHORT_TERM | typeof CONDITIONAL | typeof LONG_TERM;

/** `MsgPlaceOrder.order` in protocol units (see `numeric.ts`). */
export interface ChainOrder {
  clobPairId: number;
  clientId: number;
  orderFlags: OrderFlags;
  side: Side;
  quantums: bigint;
  subticks: bigint;
  timeInForce: 'UNSPECIFIED' | 'IOC' | 'POST_ONLY' | 'FILL_OR_KILL';
  reduceOnly: boolean;
  /** Short-term orders: last block the order may be matched in (0 otherwise). */
  goodTilBlock: number;
  /** Stateful orders: expiry, epoch seconds (0 otherwise). */
  goodTilBlockTime: number;
  conditionType: 'UNSPECIFIED' | 'STOP_LOSS' | 'TAKE_PROFIT';
  /** Trigger price in subticks for conditional orders, 0 otherwise. */
  triggerSubticks: bigint;
  /** 1 marks market-style orders (the dYdX front end's convention), 0 otherwise. */
  clientMetadata: number;
}

/** `MsgCancelOrder` in protocol units. */
export interface ChainCancel {
  clobPairId: number;
  clientId: number;
  orderFlags: OrderFlags;
  /** Short-term orders: at least the order's own good-til-block (0 otherwise). */
  goodTilBlock: number;
  /** Stateful orders: expiry of the cancel itself, epoch seconds (0 otherwise). */
  goodTilBlockTime: number;
}

/** The transaction was certainly not broadcast (e.g. the account lookup before signing
 * failed): safe to send again at once. */
export class NotSentError extends Error {
  override name = 'NotSentError';
}

export type TxOutcome =
  | { ok: true; hash: string }
  | { ok: false; code: number; codespace: string; log: string };

export interface Chain {
  /** `mainnet`, `testnet`, ... */
  readonly network: string;

  latestHeight(): Promise<number>;
  /** Short-term orders return after CheckTx; stateful ones after the block that includes them. */
  place(signer: Signer, order: ChainOrder): Promise<TxOutcome>;
  cancel(signer: Signer, cancel: ChainCancel): Promise<TxOutcome>;
  /** The trading keys the owner has authorized (its `AllOf` authenticators). */
  authorizedKeys(owner: string): Promise<AuthorizedKey[]>;
  feeRates(owner: string): Promise<FeeRates>;
}
