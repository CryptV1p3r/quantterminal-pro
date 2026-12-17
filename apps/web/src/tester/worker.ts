/**
 * The Strategy Tester's worker: compiles strategy sources (JSON, TypeScript through Sucrase,
 * Python through Pyodide, loaded on first use from this app's own files) and runs backtests and
 * the six checks in the Rust core's WebAssembly build, off the page's thread.
 */

import { backtestStrategy, loadQuantCore, strategyInfo, strategySamples, validateStrategy } from '@quantterminal/quant-wasm';
import type { StrategySpec } from '@quantterminal/quant-wasm/strategy';
import type { PyodideAPI } from 'pyodide';
import type { PyProxy } from 'pyodide/ffi';

import strategyHelpers from '../../../../packages/sdk-python/src/quantterminal/strategy.py?raw';
import { StrategySourceError, compileTypeScript, parseJson } from './compile.ts';
import type { Compiled, WorkerRequest, WorkerResponse } from './protocol.ts';

const scope = globalThis as unknown as {
  postMessage(message: WorkerResponse): void;
  addEventListener(type: 'message', listener: (event: MessageEvent<WorkerRequest>) => void): void;
  location: { href: string };
};

const core = loadQuantCore();
let python: Promise<PyodideAPI> | null = null;

/** Pyodide with `quantterminal.strategy` importable, loaded once. */
function loadPython(): Promise<PyodideAPI> {
  python ??= (async () => {
    const base = new URL(`${import.meta.env.BASE_URL}pyodide/`, scope.location.href).href;
    const { loadPyodide } = (await import(/* @vite-ignore */ `${base}pyodide.mjs`)) as typeof import('pyodide');
    const py = await loadPyodide({ indexURL: base });
    py.FS.mkdirTree('/quantterminal-site/quantterminal');
    py.FS.writeFile('/quantterminal-site/quantterminal/__init__.py', '');
    py.FS.writeFile('/quantterminal-site/quantterminal/strategy.py', strategyHelpers);
    py.runPython("import sys\nsys.path.insert(0, '/quantterminal-site')");
    return py;
  })();
  python.catch(() => {
    python = null;
  });
  return python;
}

/** Runs a Python strategy module; its global `spec` is the specification. */
async function compilePython(source: string): Promise<StrategySpec> {
  const py = await loadPython();
  // A fresh namespace per compile, so one strategy's names never leak into the next.
  const globals = py.toPy({}) as PyProxy;
  try {
    py.runPython(source, { globals });
    const text = py.runPython(
      "import json\n_value = globals().get('spec')\nNone if _value is None else json.dumps(_value, allow_nan=False)",
      { globals },
    ) as string | undefined;
    if (text === undefined || text === null) throw new StrategySourceError('the Python module must define `spec = strategy(...)`');
    return parseJson(text);
  } catch (error) {
    if (error instanceof StrategySourceError) throw error;
    const message = error instanceof Error ? error.message : String(error);
    // Python tracebacks end with the line that matters.
    throw new StrategySourceError(`Python: ${message.trim().split('\n').slice(-3).join('\n')}`);
  } finally {
    globals.destroy();
  }
}

async function compile(language: 'json' | 'typescript' | 'python', source: string): Promise<Compiled> {
  const spec = language === 'json' ? parseJson(source) : language === 'typescript' ? compileTypeScript(source) : await compilePython(source);
  await core;
  return { spec, info: strategyInfo(spec) };
}

async function handle(request: WorkerRequest): Promise<unknown> {
  switch (request.type) {
    case 'samples':
      await core;
      return strategySamples();
    case 'compile':
      return compile(request.args.language, request.args.source);
    case 'backtest': {
      await core;
      const { spec, bars, config, mode } = request.args;
      return backtestStrategy(spec, bars, { config, mode });
    }
    case 'validate': {
      await core;
      const { spec, bars, config } = request.args;
      return validateStrategy(spec, bars, config);
    }
  }
}

scope.addEventListener('message', (event) => {
  const request = event.data;
  handle(request).then(
    (result) => scope.postMessage({ id: request.id, ok: true, result }),
    (error: unknown) => scope.postMessage({ id: request.id, ok: false, error: error instanceof Error ? error.message : String(error) }),
  );
});
