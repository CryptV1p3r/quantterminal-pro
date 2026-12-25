/**
 * The Strategy Tester's worker: compiles strategy sources (JSON, TypeScript through Sucrase,
 * Python through Pyodide, loaded on first use from this app's own files) and runs backtests and
 * the six checks in the Rust core's WebAssembly build, off the page's thread. The code of a
 * strategy never runs here, but in a sandbox (`sandbox.ts`) that answers with JSON.
 */

import { backtestStrategy, loadQuantCore, strategyInfo, strategySamples, validateStrategy } from '@quantterminal/quant-wasm';
import type { StrategySpec } from '@quantterminal/quant-wasm/strategy';

import strategyHelpers from '../../../../packages/sdk-python/src/quantterminal/strategy.py?raw';
import { StrategySourceError, guestScript, parseJson, transpile } from './compile.ts';
import { GuestRoom, type Opened } from './guestRoom.ts';
import type { Compiled, PyodideFiles, RoomOpened, RoomRequest, WorkerRequest, WorkerResponse } from './protocol.ts';

const scope = globalThis as unknown as {
  postMessage(message: WorkerResponse | RoomRequest): void;
  addEventListener(type: 'message', listener: (event: MessageEvent<WorkerRequest | RoomOpened>) => void): void;
  location: { href: string };
};

const core = loadQuantCore();

let rooms = 0;
/** Sandboxes the page was asked for. */
const opening = new Map<number, (port: MessagePort) => void>();
let script: string | null = null;

function openRoom(): GuestRoom {
  const room = ++rooms;
  const opened = new Promise<Opened>((resolve) => {
    opening.set(room, (port) => resolve({ port, close: () => scope.postMessage({ close: room }) }));
  });
  scope.postMessage({ open: room, script: (script ??= guestScript()) });
  return new GuestRoom(opened);
}

let running: GuestRoom | null = null;

/** Every version of a TypeScript strategy gets a sandbox of its own, and ends that of the version before. */
async function compileTypeScript(source: string): Promise<StrategySpec> {
  const typescript = transpile(source);
  running?.close();
  const room = openRoom();
  running = room;
  try {
    return parseJson(await room.run({ typescript }));
  } finally {
    room.close();
  }
}

const PYODIDE = ['pyodide.mjs', 'pyodide.asm.mjs', 'pyodide.asm.wasm', 'python_stdlib.zip', 'pyodide-lock.json'];
let pyodide: Promise<PyodideFiles> | null = null;

/** Pyodide's files, fetched once: the sandbox has no network to get them from. */
function pyodideFiles(): Promise<PyodideFiles> {
  pyodide ??= Promise.all(
    PYODIDE.map(async (name) => {
      const response = await fetch(new URL(`${import.meta.env.BASE_URL}pyodide/${name}`, scope.location.href));
      if (!response.ok) throw new StrategySourceError(`Python: ${name} could not be loaded (${response.status})`);
      return [name, await response.arrayBuffer()] as const;
    }),
  ).then((files) => Object.fromEntries(files));
  pyodide.catch(() => {
    pyodide = null;
  });
  return pyodide;
}

/** Python takes seconds to start, so its sandbox stays for the next version of a strategy and goes when nobody has asked for a while. */
const PYTHON_IDLE_MS = 120_000;
let python: GuestRoom | null = null;
let idle: ReturnType<typeof setTimeout> | undefined;
/** Python runs one version after another. */
let turn: Promise<unknown> = Promise.resolve();
let newest = 0;

async function compilePython(source: string): Promise<StrategySpec> {
  const mine = ++newest;
  const before = turn;
  const run = (async () => {
    await before.catch(() => undefined);
    if (mine !== newest) throw new StrategySourceError('there is a newer version');
    clearTimeout(idle);
    if (python === null || python.closed) {
      const files = await pyodideFiles();
      const room = openRoom();
      try {
        await room.prepare({ pyodide: files, helpers: strategyHelpers });
      } catch (error) {
        room.close();
        throw error;
      }
      python = room;
    }
    const room = python;
    try {
      return parseJson(await room.run({ python: source }));
    } finally {
      idle = setTimeout(() => room.close(), PYTHON_IDLE_MS);
    }
  })();
  turn = run;
  return run;
}

async function compile(language: 'json' | 'typescript' | 'python', source: string): Promise<Compiled> {
  const spec = language === 'json' ? parseJson(source) : language === 'typescript' ? await compileTypeScript(source) : await compilePython(source);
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
  if ('room' in request) {
    const [port] = event.ports;
    if (port !== undefined) opening.get(request.room)?.(port);
    opening.delete(request.room);
    return;
  }
  handle(request).then(
    (result) => scope.postMessage({ id: request.id, ok: true, result }),
    (error: unknown) => scope.postMessage({ id: request.id, ok: false, error: error instanceof Error ? error.message : String(error) }),
  );
});
