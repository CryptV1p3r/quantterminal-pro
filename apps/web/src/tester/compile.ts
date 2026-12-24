/**
 * Prepares strategy sources in the tester's worker, which never runs them: Sucrase strips the types
 * of the TypeScript tab, and what comes out is run by the guest (`guest.ts`) in the sandbox. Whatever
 * language a strategy is written in, all that comes back is JSON, read by {@link parseJson}.
 */

import type { StrategySpec } from '@quantterminal/quant-wasm/strategy';
import { transform } from 'sucrase';

import builderSource from './builder.ts?raw';
import guestSource from './guest.ts?raw';

export class StrategySourceError extends Error {
  override name = 'StrategySourceError';
}

/** A TypeScript strategy as a CommonJS module. */
export function transpile(source: string): string {
  try {
    return transform(source, { transforms: ['typescript', 'imports'], filePath: 'strategy.ts' }).code;
  } catch (error) {
    throw new StrategySourceError(`TypeScript: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** The guest and the builder it imports as one classic script: a frame with an origin of its own can start no module worker and load no file of ours. */
export function guestScript(): string {
  const module = (source: string) => transform(source, { transforms: ['typescript', 'imports'], preserveDynamicImport: true }).code;
  return `const builder = {};\n(function (exports) {${module(builderSource)}\n})(builder);\n(function (exports, require) {${module(guestSource)}\n})({}, () => builder);\n`;
}

/** The specification in the JSON tab. */
export function parseJson(source: string): StrategySpec {
  let parsed: unknown;
  try {
    parsed = JSON.parse(source);
  } catch (error) {
    throw new StrategySourceError(`JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new StrategySourceError('JSON: the specification must be an object');
  }
  return parsed as StrategySpec;
}
