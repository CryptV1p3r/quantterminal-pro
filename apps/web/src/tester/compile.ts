/**
 * Compiles the Strategy Tester's TypeScript tab: Sucrase strips the types, and the module runs
 * with `@quantterminal/strategy` as its only import. Its default export (or an export named
 * `spec`) is the specification. Runs in the tester's worker, away from the page.
 */

import type { StrategySpec } from '@quantterminal/quant-wasm/strategy';
import { transform } from 'sucrase';

import * as builder from './builder.ts';

export class StrategySourceError extends Error {
  override name = 'StrategySourceError';
}

/** The specification a TypeScript strategy module exports. */
export function compileTypeScript(source: string): StrategySpec {
  let code: string;
  try {
    code = transform(source, { transforms: ['typescript', 'imports'], filePath: 'strategy.ts' }).code;
  } catch (error) {
    throw new StrategySourceError(`TypeScript: ${error instanceof Error ? error.message : String(error)}`);
  }
  const module = { exports: {} as Record<string, unknown> };
  const require = (name: string) => {
    if (name === '@quantterminal/strategy') return builder;
    throw new StrategySourceError(`only '@quantterminal/strategy' can be imported (not '${name}')`);
  };
  try {
    // The module body sees `exports`, `module` and `require` only; it runs in the tester's worker.
    new Function('exports', 'module', 'require', code)(module.exports, module, require);
  } catch (error) {
    if (error instanceof StrategySourceError) throw error;
    throw new StrategySourceError(`running the strategy module failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  const exported = module.exports.default ?? module.exports.spec;
  if (typeof exported !== 'object' || exported === null || Array.isArray(exported)) {
    throw new StrategySourceError('the module must `export default strategy({...})` (or export `spec`)');
  }
  return JSON.parse(JSON.stringify(exported)) as StrategySpec;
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
