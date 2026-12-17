import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { IssueCode, PrimitiveName } from '../src/index.ts';

export const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
export const CONFORMANCE_DIR = join(REPO_ROOT, 'schemas', 'conformance');
export const CANONICAL_DDL_PATH = join(REPO_ROOT, 'schemas', 'duckdb', '001_canonical_primitives.sql');

const FILES: Record<PrimitiveName, string> = {
  NormalizedBar: 'bars.json',
  NormalizedTick: 'ticks.json',
  BracketOrder: 'bracket_orders.json',
  PortfolioPosition: 'portfolio_positions.json',
  VerifiedSignal: 'verified_signals.json',
};

export interface NamedCase {
  name: string;
  value: unknown;
}

export interface InvalidCase extends NamedCase {
  issues: Array<{ code: IssueCode; field: string }>;
}

export interface Suite {
  primitive: PrimitiveName;
  valid: NamedCase[];
  invalid: InvalidCase[];
  malformed: NamedCase[];
}

export function loadSuite(kind: PrimitiveName): Suite {
  const suite = JSON.parse(readFileSync(join(CONFORMANCE_DIR, FILES[kind]), 'utf8')) as Suite;
  if (suite.primitive !== kind) throw new Error(`${FILES[kind]} names ${suite.primitive}, expected ${kind}`);
  return suite;
}
