/**
 * Loads `@dydxprotocol/v4-client-js`.
 *
 * Its ESM build uses extensionless relative imports, which Node's native ESM loader refuses, so
 * the CommonJS build is loaded through `createRequire`; the types still come from the package's
 * declarations. Loading takes a moment (protobuf registries), so it happens on first use.
 */
import { createRequire } from 'node:module';

import type * as DydxSdk from '@dydxprotocol/v4-client-js';

export type Sdk = typeof DydxSdk;

let loaded: Sdk | undefined;

export function sdk(): Sdk {
  loaded ??= createRequire(import.meta.url)('@dydxprotocol/v4-client-js') as Sdk;
  return loaded;
}
