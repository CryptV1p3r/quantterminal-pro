/**
 * The guest: the one place where the code of a strategy runs. Strategies are pasted from anywhere,
 * so this file runs in a worker inside a sandboxed frame (`sandbox.ts`) that has an origin of its
 * own and no network: no lake, no storage, no session of the user is in reach. It is given one
 * strategy at a time and answers with the JSON of its specification, which the trusted side parses
 * and checks like any other text.
 *
 * `compile.ts` reads this file as text and sends it to the frame: nothing imports it, and all it
 * may import itself is `./builder.ts`.
 */

import type { PyodideAPI } from 'pyodide';
import type { PyProxy } from 'pyodide/ffi';

import * as builder from './builder.ts';
import type { GuestAnswer, GuestTask, PyodideFiles } from './protocol.ts';

/** Something to tell the user as it is. */
class Told extends Error {}
const told = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Runs a module compiled to CommonJS, with `@quantterminal/strategy` as its only import. */
function runTypeScript(code: string): string {
  const module = { exports: {} as Record<string, unknown> };
  const require = (name: string) => {
    if (name === '@quantterminal/strategy') return builder;
    throw new Told(`only '@quantterminal/strategy' can be imported (not '${name}')`);
  };
  try {
    new Function('exports', 'module', 'require', code)(module.exports, module, require);
  } catch (error) {
    if (error instanceof Told) throw error;
    throw new Told(`running the strategy module failed: ${told(error)}`);
  }
  const exported = module.exports.default ?? module.exports.spec;
  if (typeof exported !== 'object' || exported === null || Array.isArray(exported)) throw new Told('the module must `export default strategy({...})` (or export `spec`)');
  const json: unknown = JSON.stringify(exported);
  if (typeof json !== 'string') throw new Told('the specification cannot be written as JSON');
  return json;
}

/** Where Pyodide believes its files are: `fetch` answers for this address from what the guest was given. */
const PYODIDE_BASE = 'https://pyodide.invalid/';

let python: PyodideAPI | null = null;

/** Starts Pyodide from its files, with `quantterminal.strategy` importable. */
async function startPython(files: PyodideFiles, helpers: string): Promise<void> {
  const load = (name: string): Promise<Record<string, unknown>> => {
    const file = files[name];
    if (file === undefined) throw new Told(`${name} is missing`);
    return import(URL.createObjectURL(new Blob([file], { type: 'text/javascript' })));
  };
  globalThis.fetch = async (input) => {
    const name = String(input).slice(PYODIDE_BASE.length);
    const file = files[name];
    if (file === undefined) throw new TypeError(`${name} is missing`);
    return new Response(file, { headers: { 'Content-Type': name.endsWith('.wasm') ? 'application/wasm' : 'application/octet-stream' } });
  };
  const { loadPyodide } = (await load('pyodide.mjs')) as typeof import('pyodide');
  const { default: createPyodideModule } = (await load('pyodide.asm.mjs')) as { default: NonNullable<NonNullable<Parameters<typeof loadPyodide>[0]>['createPyodideModule']> };
  const py = await loadPyodide({ indexURL: PYODIDE_BASE, createPyodideModule });
  py.FS.mkdirTree('/quantterminal-site/quantterminal');
  py.FS.writeFile('/quantterminal-site/quantterminal/__init__.py', '');
  py.FS.writeFile('/quantterminal-site/quantterminal/strategy.py', helpers);
  py.runPython("import sys\nsys.path.insert(0, '/quantterminal-site')");
  python = py;
}

/** Runs a Python strategy module; its global `spec` is the specification. */
function runPython(source: string): string {
  if (python === null) throw new Told('Python has not started');
  // A fresh namespace per run, so one strategy's names do not leak into the next.
  const globals = python.toPy({}) as PyProxy;
  try {
    python.runPython(source, { globals });
    const json: unknown = python.runPython("import json\n_value = globals().get('spec')\nNone if _value is None else json.dumps(_value, allow_nan=False)", { globals });
    if (typeof json !== 'string') throw new Told('the Python module must define `spec = strategy(...)`');
    return json;
  } catch (error) {
    if (error instanceof Told) throw error;
    // Python tracebacks end with the line that matters.
    throw new Told(`Python: ${told(error).trim().split('\n').slice(-3).join('\n')}`);
  } finally {
    globals.destroy();
  }
}

async function answer(task: GuestTask): Promise<GuestAnswer> {
  try {
    if ('typescript' in task) return { json: runTypeScript(task.typescript) };
    if ('python' in task) return { json: runPython(task.python) };
    await startPython(task.pyodide, task.helpers);
    return { ready: true };
  } catch (error) {
    return { error: told(error) };
  }
}

// The frame starts the worker and hands on the port that leads to the tester's own worker.
globalThis.addEventListener('message', (first) => {
  const port = (first as MessageEvent).ports[0];
  if (port === undefined) return;
  port.onmessage = ({ data }: MessageEvent<GuestTask>) => void answer(data).then((said) => port.postMessage(said));
  port.postMessage({ ready: true } satisfies GuestAnswer);
}, { once: true });
