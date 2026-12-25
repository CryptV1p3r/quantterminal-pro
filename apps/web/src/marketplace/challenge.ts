/**
 * The text that proves an account to the OMS, before a wallet is asked to sign it. The OMS writes
 * it, so a hostile or impersonating one could ask for a signature of anything: the page takes
 * only the exact text it knows, for this account, this user and this OMS's key.
 */

const TEXT =
  /^QuantTerminal track record verification\nAccount: (0x[0-9a-f]{40})\nUser: (\S+)\nServer: ([0-9a-f]+)\nNonce: [0-9a-f]{32}\nExpires: \d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ\nSigning proves control of the account\. It does not authorize any transaction\.$/;

/** Why this text must not be signed, or `null` when it may be. */
export function challengeProblem(message: string, expected: { address: string; userId: string; serverKeys: readonly string[] }): string | null {
  const [, account, user, server] = TEXT.exec(message) ?? [];
  if (account === undefined || user === undefined || server === undefined) return 'The OMS sent another text than the expected one. Do not sign it.';
  if (account !== expected.address.toLowerCase()) return 'The text names another account. Do not sign it.';
  if (user !== expected.userId) return 'The text names another user. Do not sign it.';
  if (!expected.serverKeys.includes(server)) return 'The text names another OMS than the one you signed in to. Do not sign it.';
  return null;
}
