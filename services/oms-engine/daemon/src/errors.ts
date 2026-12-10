/** Error kinds the RPC layer reports with distinct codes (see `rpc.ts`). */

/** The request may or may not have reached the venue (timeout, disconnect, 5xx); the caller
 * looks the order up before sending again. */
export class VenueUnavailableError extends Error {
  override name = 'VenueUnavailableError';
}

/** Something the daemon needs is missing or wrong: no active trading key for the account, an
 * unknown market, an operation the venue does not support. */
export class VenueConfigError extends Error {
  override name = 'VenueConfigError';
}

/** Bad request parameters. */
export class InvalidParamsError extends Error {
  override name = 'InvalidParamsError';
}

/** The message of an error without its stack, for logs and RPC errors. */
export function describe(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}`;
  return String(error);
}
