/**
 * dYdX permissioned trading keys.
 *
 * dYdX v4 signs Cosmos transactions, not EIP-712 messages; its delegated "session key" is a
 * permissioned key: a fresh secp256k1 key that the account owner authorizes on chain with an
 * authenticator (`MsgAddAuthenticator`, signed in the owner's own wallet). The authenticator built
 * here lets the key do exactly two things: place and cancel orders, on one subaccount and,
 * optionally, a fixed set of markets. It cannot withdraw, transfer or add other keys, and the
 * owner revokes it with `MsgRemoveAuthenticator` at any time. The owner's key never reaches the
 * daemon.
 */
import { type Sdk, sdk } from './sdk.ts';
import { Secret } from './secret.ts';

export interface NewTradingKey {
  address: string;
  /** Compressed secp256k1 public key, base64. */
  publicKey: string;
  privateKey: Secret;
}

/** A sub-authenticator as dYdX's `x/accountplus` reads it: config is base64 except for the
 * public key of `SignatureVerification`, which is already base64. */
export interface AuthenticatorNode {
  type: string;
  config: string;
}

export interface AuthorizeArguments {
  /** `MsgAddAuthenticator.authenticator_type`. */
  type: 'AllOf';
  /** `MsgAddAuthenticator.data`: UTF-8 JSON of {@link nodes}. */
  data: Uint8Array;
  nodes: AuthenticatorNode[];
}

export interface AuthorizedKey {
  id: string;
  address: string;
  publicKey: string;
}

const encoder = new TextEncoder();

function base64(text: string): string {
  return Buffer.from(encoder.encode(text)).toString('base64');
}

/** Generates a trading key in memory. Only the private key is kept (encrypted, see
 * `keystore.ts`); the mnemonic the SDK derives it from is dropped here. */
export async function newTradingKey(): Promise<NewTradingKey> {
  const wallet = await sdk().tradingKeyUtils.createNewRandomDydxWallet();
  if (wallet === undefined) {
    throw new Error('could not generate a trading key');
  }
  return {
    address: wallet.address,
    publicKey: wallet.publicKey,
    privateKey: new Secret(wallet.privateKeyHex),
  };
}

/** The dYdX address of a private key. */
export async function addressOfKey(privateKey: Secret): Promise<{ address: string; publicKey: string }> {
  const { LocalWallet, BECH32_PREFIX } = sdk();
  const wallet = await LocalWallet.fromPrivateKey(privateKey.reveal(), BECH32_PREFIX);
  if (wallet.address === undefined || wallet.pubKey === undefined) {
    throw new Error('not a valid secp256k1 private key');
  }
  return { address: wallet.address, publicKey: wallet.pubKey.value };
}

/** The authenticator that lets `publicKey` place and cancel orders on `subaccount` (and only on
 * `clobPairIds`, when given) of the account that adds it. */
export function authorizeTradingKey(
  publicKey: string,
  subaccount: number,
  clobPairIds: readonly number[] = [],
): AuthorizeArguments {
  if (!Number.isInteger(subaccount) || subaccount < 0 || subaccount > 128_000) {
    throw new RangeError(`invalid subaccount number ${subaccount}`);
  }
  const { AuthenticatorType, TYPE_URL_MSG_PLACE_ORDER, TYPE_URL_MSG_CANCEL_ORDER } = sdk();
  const messages: AuthenticatorNode[] = [
    { type: AuthenticatorType.MESSAGE_FILTER, config: base64(TYPE_URL_MSG_PLACE_ORDER) },
    { type: AuthenticatorType.MESSAGE_FILTER, config: base64(TYPE_URL_MSG_CANCEL_ORDER) },
  ];
  const nodes: AuthenticatorNode[] = [
    { type: AuthenticatorType.SIGNATURE_VERIFICATION, config: publicKey },
    { type: AuthenticatorType.ANY_OF, config: base64(JSON.stringify(messages)) },
    { type: AuthenticatorType.SUBACCOUNT_FILTER, config: base64(String(subaccount)) },
  ];
  if (clobPairIds.length > 0) {
    const ids = [...new Set(clobPairIds)].sort((a, b) => a - b);
    nodes.push({ type: AuthenticatorType.CLOB_PAIR_ID_FILTER, config: base64(ids.join(',')) });
  }
  return { type: 'AllOf', data: encoder.encode(JSON.stringify(nodes)), nodes };
}

export type AccountAuthenticators = Parameters<
  Sdk['tradingKeyUtils']['getAuthorizedTradingKeysMetadata']
>[0];

/** The trading keys among an account's authenticators (the `AllOf` ones with a public key). */
export function authorizedKeys(authenticators: AccountAuthenticators): AuthorizedKey[] {
  return sdk()
    .tradingKeyUtils.getAuthorizedTradingKeysMetadata(authenticators)
    .map((k) => ({ id: k.id, address: k.address, publicKey: k.publicKey }));
}
