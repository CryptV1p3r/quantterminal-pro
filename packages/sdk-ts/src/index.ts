/**
 * `@quantterminal/sdk`: canonical QuantTerminal Pro primitives for TypeScript.
 *
 * - Types: `NormalizedBar`, `NormalizedTick`, `BracketOrder`, `PortfolioPosition`, `VerifiedSignal`.
 * - `decode*` / `decode(kind, json)`: strict shape decoding of untrusted JSON.
 * - `validate*` / `validate(kind, value)`: business rules, identical to the Rust and Python SDKs.
 * - `toWire(value)`: JSON-safe wire form.
 * - `canonicalDdl()` / `TABLE_CONTRACTS`: DuckDB schema for DuckDB-WASM and Node.
 */

export * from './primitives.ts';
export * from './decode.ts';
export * from './validation.ts';
export * from './schema/columns.ts';
