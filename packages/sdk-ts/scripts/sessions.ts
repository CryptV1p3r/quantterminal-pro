/**
 * Prints the windows of every built-in session template over [start_ms, end_ms) as JSON, for
 * the Python suite to compare with its own expansion
 * (`packages/sdk-python/tests/test_cross_language.py`).
 *
 *   node --experimental-transform-types scripts/sessions.ts <start_ms> <end_ms>
 */

import { SESSION_TEMPLATES, templateWindows } from '../src/sessions/sessions.ts';

const [start, end] = process.argv.slice(2).map(Number) as [number, number];
const out = Object.fromEntries(SESSION_TEMPLATES.map((t) => [t.id, templateWindows(t, start, end)]));
process.stdout.write(JSON.stringify(out));
