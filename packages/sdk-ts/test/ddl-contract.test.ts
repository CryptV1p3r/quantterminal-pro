import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { PRIMITIVE_NAMES, canonicalDdl, createTableSql } from '../src/index.ts';
import { CANONICAL_DDL_PATH } from './fixtures.ts';

const normalize = (sql: string): string => sql.trim().replace(/;$/, '').split(/\s+/).join(' ');

function canonicalStatements(): string[] {
  const text = readFileSync(CANONICAL_DDL_PATH, 'utf8')
    .split('\n')
    .map((line) => line.split('--')[0] ?? '')
    .join('\n');
  return text
    .split(';')
    .map(normalize)
    .filter((s) => s.length > 0);
}

describe('DuckDB DDL contract', () => {
  const canonical = canonicalStatements();

  it('has one statement per primitive', () => {
    expect(canonical).toHaveLength(PRIMITIVE_NAMES.length);
  });

  it.each(PRIMITIVE_NAMES.map((kind, i) => [kind, i] as const))('%s matches the canonical file', (kind, i) => {
    expect(normalize(createTableSql(kind))).toBe(canonical[i]);
  });

  it('renders all tables', () => {
    expect(canonicalDdl().match(/CREATE TABLE IF NOT EXISTS/g)).toHaveLength(5);
  });
});
