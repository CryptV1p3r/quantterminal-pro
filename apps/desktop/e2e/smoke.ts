/**
 * End-to-end check of the release desktop app, driven over WebDriver (tauri-driver in front of
 * WebKitWebDriver), with a fresh, empty app data directory:
 *
 * 1. The workstation loads with every resource served from the app bundle (no http or https
 *    request at all), opens a persistent lake and the WebAssembly core.
 * 2. Bars imported from a file are charted with an indicator, the Strategy Tester backtests
 *    them on the WebAssembly core, the code of strategies in TypeScript and Python runs in a
 *    sandbox without an origin, and the Offline & sync panel reports the bundled app.
 * 3. After a restart, the bars are still in the lake (WebView storage in the app data dir).
 *
 * Run: `xvfb-run -a node apps/desktop/e2e/smoke.ts` after
 * `cargo build --release --features tauri/custom-protocol --manifest-path apps/desktop/src-tauri/Cargo.toml`.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { swingDaily } from '../../web/e2e/fixtures.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const APP = process.env.QT_DESKTOP_APP ?? join(ROOT, 'apps/desktop/src-tauri/target/release/quantterminal-desktop');
const SHOTS = resolve(ROOT, 'apps/web', process.env.QT_SCREENSHOT_DIR ?? 'e2e/screenshots');
const PORT = 4444;
const BASE = `http://127.0.0.1:${PORT}`;
const ELEMENT = 'element-6066-11e4-a52e-4f735466cecf';

type Json = Record<string, unknown>;

async function wd(method: string, path: string, body?: Json): Promise<unknown> {
  const response = await fetch(`${BASE}${path}`, {
    method,
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const parsed = (await response.json()) as { value: unknown };
  if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${JSON.stringify(parsed.value)}`);
  return parsed.value;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until<T>(what: string, probe: () => Promise<T | null | undefined | false>, timeoutMs = 60_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown = null;
  while (Date.now() < deadline) {
    try {
      const value = await probe();
      if (value !== null && value !== undefined && value !== false) return value;
    } catch (error) {
      last = error;
    }
    await sleep(250);
  }
  throw new Error(`timed out waiting for ${what}${last === null ? '' : ` (${String(last)})`}`);
}

class Session {
  readonly id: string;

  constructor(id: string) {
    this.id = id;
  }

  static async start(): Promise<Session> {
    const value = (await wd('POST', '/session', { capabilities: { alwaysMatch: { 'tauri:options': { application: APP } } } })) as { sessionId: string };
    return new Session(value.sessionId);
  }

  async find(testId: string): Promise<string> {
    const value = (await wd('POST', `/session/${this.id}/element`, { using: 'css selector', value: `[data-testid="${testId}"]` })) as Record<string, string>;
    const id = value[ELEMENT];
    if (id === undefined) throw new Error(`no element ${testId}: ${JSON.stringify(value)}`);
    return id;
  }

  /**
   * The text of an element whether or not it is shown. The status lines live in the closed `⋯`
   * Data menu, and WebDriver's element text is the rendered text only (empty while hidden).
   */
  async content(testId: string): Promise<string | null> {
    return this.script<string | null>('return document.querySelector(`[data-testid="${arguments[0]}"]`)?.textContent ?? null', testId);
  }

  async exists(selector: string): Promise<boolean> {
    return this.script<boolean>('return document.querySelector(arguments[0]) !== null', selector);
  }

  /**
   * Clicks an element once its box has stopped moving. WebDriver clicks at the coordinates it
   * computed for the element, so a layout shift in between (an indicator legend wrapping onto a
   * new header line, say) lands the click on a neighbour. This is Playwright's "stable" check.
   */
  async click(selector: string): Promise<void> {
    // WebKit takes an element of which a sliver shows for one in view, and then finds its middle covered.
    await this.script("document.querySelector(arguments[0])?.scrollIntoView({ block: 'nearest', inline: 'nearest' })", selector);
    const box = `const r = document.querySelector(arguments[0])?.getBoundingClientRect(); return r ? [r.x, r.y, r.width, r.height].join(',') : null;`;
    let last: string | null = null;
    await until(`${selector} to stop moving`, async () => {
      const now = await this.script<string | null>(box, selector);
      const settled = now !== null && now === last;
      last = now;
      return settled;
    });
    const value = (await wd('POST', `/session/${this.id}/element`, { using: 'css selector', value: selector })) as Record<string, string>;
    await wd('POST', `/session/${this.id}/element/${value[ELEMENT]}/click`, {});
  }

  /** Opens a panel tab and waits until the app shows it as open. */
  async openPanel(id: string): Promise<void> {
    await this.click(`[data-testid="panel-${id}"]`);
    await until(`the ${id} panel`, async () => (await this.script<string | null>(`return document.querySelector('[data-testid="panel-${id}"]')?.getAttribute('aria-pressed') ?? null`)) === 'true', 10_000);
  }

  async script<T>(script: string, ...args: unknown[]): Promise<T> {
    return (await wd('POST', `/session/${this.id}/execute/sync`, { script, args })) as T;
  }

  async screenshot(file: string): Promise<void> {
    const png = (await wd('GET', `/session/${this.id}/screenshot`)) as string;
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, Buffer.from(png, 'base64'));
  }

  async close(): Promise<void> {
    await wd('DELETE', `/session/${this.id}`);
  }
}

function startDriver(dataDir: string): ChildProcess {
  const driver = spawn('tauri-driver', ['--port', String(PORT), '--native-driver', process.env.QT_WEBKIT_DRIVER ?? '/usr/bin/WebKitWebDriver'], {
    stdio: ['ignore', 'inherit', 'inherit'],
    // A throwaway profile: WebView storage (OPFS, IndexedDB, local storage) lives under these.
    env: { ...process.env, XDG_DATA_HOME: join(dataDir, 'data'), XDG_CONFIG_HOME: join(dataDir, 'config'), XDG_CACHE_HOME: join(dataDir, 'cache') },
  });
  return driver;
}

async function main(): Promise<void> {
  const dataDir = mkdtempSync(join(tmpdir(), 'qt-desktop-'));
  const barsFile = join(dataDir, 'swing.json');
  writeFileSync(barsFile, JSON.stringify(swingDaily(600)));
  const driver = startDriver(dataDir);
  let current: Session | null = null;
  try {
    await until('tauri-driver', async () => (await fetch(`${BASE}/status`)).ok, 20_000);

    // 1. A fresh start: bundled assets only, a persistent lake, the WebAssembly core.
    let s = await Session.start();
    current = s;
    const lake = await until('a persistent lake', async () => {
      const t = (await s.content('lake-status')) ?? '';
      return /bars saved in this browser/.test(t) ? t : null;
    });
    console.log(`lake: ${lake}`);
    await until('the indicator catalog', async () => s.script<boolean>("return document.querySelector('[data-testid=indicators-button]')?.disabled === false"));

    // 2. Import, chart, indicator, backtest.
    const input = await s.find('file-input');
    await wd('POST', `/session/${s.id}/element/${input}/value`, { text: barsFile });
    await until('the imported bars', async () => ((await s.content('status')) ?? '').startsWith('600 bars'));
    await s.click('[data-testid="indicators-button"]');
    const listed = await until('the indicator dialog', async () => {
      const n = await s.script<number>("return document.querySelectorAll('[data-testid=indicator-option]').length");
      return n > 0 ? n : null;
    });
    if (listed < 60) throw new Error(`the indicator dialog lists ${listed} indicators`);
    await s.click('[data-testid="indicator-option"][data-indicator="ema"]');
    await until('the EMA legend', async () => ((await s.content('indicator-status')) ?? '').startsWith('Exponential Moving Average'));
    await s.click('[data-testid="indicator-dialog"] button[aria-label="Close"]');
    await until('the indicator dialog to close', async () => !(await s.exists('[data-testid="indicator-dialog"]')), 10_000);
    await s.openPanel('tester');
    await until('the strategy hash', async () => /^[0-9a-f]{64}$/.test((await s.script<string | null>("return document.querySelector('[data-testid=tester-hash]')?.title ?? null")) ?? ''), 90_000);
    await s.click('[data-testid="tester-run"]');
    const trades = await until('the backtest', async () => {
      const t = await s.script<string | null>("return document.querySelector('[data-testid=tester-trades]')?.textContent ?? null");
      return t === null ? null : Number(t);
    }, 90_000);
    if (!(trades > 0)) throw new Error(`the backtest made ${trades} trades`);
    console.log(`backtest: ${trades} trades`);
    await s.screenshot(join(SHOTS, 'desktop-shell.png'));

    // The code of a strategy runs in the sandbox, whose origin is nobody's: it says so itself.
    for (const [language, source, says] of [
      ['typescript', 'throw new Error(`origin ${self.origin}`)', 'origin null'],
      ['python', 'import js\nraise Exception(f"origin {js.self.origin}")', 'origin null'],
    ] as const) {
      await s.click(`[data-testid="tester-lang-${language}"]`);
      await until(`the ${language} editor`, async () => s.script<boolean>("return (document.querySelector('[data-testid=tester-editor]')?.value ?? '').includes(arguments[0])", language === 'python' ? 'from quantterminal' : '@quantterminal'));
      await s.script("const e = document.querySelector('[data-testid=tester-editor]'); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(e, arguments[0]); e.dispatchEvent(new Event('input', { bubbles: true }));", source);
      const said = await until(`the ${language} strategy to run`, async () => {
        const t = await s.script<string | null>("return document.querySelector('[data-testid=tester-compile-error]')?.textContent ?? null");
        return t !== null && (t.includes('origin') || t.includes('sandbox') || t.includes('start')) ? t : null;
      }, 90_000);
      if (!said.includes(says)) throw new Error(`the ${language} strategy said: ${said}`);
    }
    console.log('strategies in TypeScript and Python run in the sandbox');

    await s.openPanel('workspace');
    await until('the Offline & sync panel to say the app is bundled', async () =>
      (await s.script<string | null>("return document.querySelector('[data-testid=pwa-state]')?.dataset.state ?? null")) === 'bundled' ? true : null,
    );

    // Nothing came from the network: the page and every resource are on Tauri's protocol.
    const urls = await s.script<string[]>("return [location.href, ...performance.getEntriesByType('resource').map((e) => e.name)]");
    const remote = urls.filter((u) => /^(https?|wss?):/.test(u) && !u.startsWith('http://tauri.localhost/'));
    if (remote.length > 0) throw new Error(`network requests: ${remote.join(', ')}`);
    console.log(`${urls.length} resources, all from the app bundle (${urls[0]})`);
    await s.close();

    // 3. A restart finds the lake where it was left.
    s = await Session.start();
    current = s;
    const kept = await until('the saved bars after a restart', async () => {
      const m = /Lake: (\d+) bars saved/.exec((await s.content('lake-status')) ?? '');
      return m === null ? null : Number(m[1]);
    });
    if (kept < 600) throw new Error(`only ${kept} bars survived the restart`);
    console.log(`after restart: ${kept} bars in the lake`);
    await s.close();
    console.log('desktop smoke test passed');
  } catch (error) {
    if (current !== null) {
      // What the window showed when the check failed.
      const page = await current
        .script<string>("return `${location.href}\\n${document.title}\\n${document.body?.innerText.slice(0, 1500) ?? ''}`")
        .catch((e: unknown) => `(no page: ${String(e)})`);
      console.error(`page at failure:\n${page}`);
      await current.screenshot(join(SHOTS, 'desktop-shell-failure.png')).catch(() => undefined);
    }
    throw error;
  } finally {
    await stopDriver(driver);
    // WebKit's helper processes can still be flushing the profile for a moment after the driver
    // exits (ENOTEMPTY); rmSync retries those with a growing delay. A profile that still cannot
    // be removed is a leftover temp directory, not a failed check, so it is reported and kept.
    try {
      rmSync(dataDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
    } catch (e) {
      console.warn(`left the throwaway WebKit profile at ${dataDir}: ${String(e)}`);
    }
  }
}

async function stopDriver(driver: ChildProcess): Promise<void> {
  if (driver.exitCode !== null || driver.signalCode !== null) return;
  const exited = new Promise<void>((resolve) => driver.once('exit', () => resolve()));
  driver.kill();
  await Promise.race([exited, sleep(10_000)]);
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
