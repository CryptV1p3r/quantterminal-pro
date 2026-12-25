import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { describe, expect, it, vi } from 'vitest';

import { StrategySourceError, transpile } from './compile.ts';
import { GuestRoom, type Opened } from './guestRoom.ts';
import { ROOM_CSP, SHELL, SHELL_HASH } from './sandbox.ts';
import { askGuest } from './testing.ts';

const typescript = (source: string) => askGuest({ typescript: transpile(source) });

describe('the guest', () => {
  it('answers with the JSON of what a TypeScript module exports, and with nothing else', async () => {
    const source = "import { atr, param, strategy } from '@quantterminal/strategy';\nexport default strategy({ name: 'X', stop: atr(14, param('n')) } as never);";
    expect(await typescript(source)).toEqual({ json: '{"name":"X","stop":{"atr":{"period":14,"multiple":{"param":"n"}}}}' });
    expect(await typescript("export const spec = { name: 'Y' };")).toEqual({ json: '{"name":"Y"}' });
  });

  it('tells what is wrong with a module', async () => {
    expect(await typescript('export default 42;')).toEqual({ error: expect.stringContaining('export default strategy') });
    expect(await typescript("import fs from 'node:fs'; export default { name: String(fs) };")).toEqual({ error: "only '@quantterminal/strategy' can be imported (not 'node:fs')" });
    expect(await typescript("throw new Error('boom')")).toEqual({ error: 'running the strategy module failed: boom' });
    expect(await typescript('export default { toJSON: () => undefined };')).toEqual({ error: expect.any(String) });
    expect(() => transpile('export default strategy({')).toThrow(StrategySourceError);
  });
});

describe('the room of a guest', () => {
  /** A room whose other side is the test. */
  function room(limits?: { start: number; run: number }) {
    const { port1, port2 } = new MessageChannel();
    const close = vi.fn<() => void>();
    const opened: Opened = { port: port1, close };
    return { room: new GuestRoom(Promise.resolve(opened), limits), other: port2, close };
  }

  it('hands over the task once the guest is there, and checks that the answer is a text', async () => {
    const { room: one, other } = room();
    other.onmessage = (event) => other.postMessage({ json: JSON.stringify(event.data) });
    other.postMessage({ ready: true });
    await expect(one.run({ typescript: 'a' })).resolves.toBe('{"typescript":"a"}');
    other.onmessage = () => other.postMessage({ json: { name: 'no text' } });
    await expect(one.run({ typescript: 'a' })).rejects.toThrow(StrategySourceError);
    other.onmessage = () => other.postMessage({ json: 'x'.repeat(2_000_001) });
    await expect(one.run({ typescript: 'a' })).rejects.toThrow(/too large/);
    other.onmessage = () => other.postMessage({ error: 'e'.repeat(1_000_000) });
    await expect(one.run({ typescript: 'a' })).rejects.toThrow(/^e{4000}$/);
    other.close();
  });

  it('stops a strategy that never ends', async () => {
    const { room: one, other, close } = room({ start: 1_000, run: 30 });
    other.postMessage({ ready: true });
    await expect(one.run({ typescript: 'while (true) {}' })).rejects.toThrow(/stopped/);
    expect(close).toHaveBeenCalledOnce();
    expect(one.closed).toBe(true);
    other.close();
  });

  it('lets go of whoever waits when it is closed', async () => {
    const { room: one, other, close } = room();
    other.postMessage({ ready: true });
    const running = one.run({ typescript: 'a' });
    await new Promise((resolve) => (other.onmessage = resolve));
    one.close();
    one.close();
    await expect(running).rejects.toThrow(/stopped/);
    await expect(one.run({ typescript: 'b' })).rejects.toThrow(/stopped/);
    expect(close).toHaveBeenCalledOnce();
    other.close();
  });

  it('says so when no guest ever comes', async () => {
    const { room: one, other, close } = room({ start: 30, run: 1_000 });
    await expect(one.run({ typescript: 'a' })).rejects.toThrow(/sandbox/);
    expect(close).toHaveBeenCalledOnce();
    other.close();
  });
});

describe('the sandbox', () => {
  it('lets in its own script and workers only', () => {
    expect(SHELL_HASH).toBe(`sha256-${createHash('sha256').update(SHELL).digest('base64')}`);
    expect(ROOM_CSP).toBe(`default-src 'none'; script-src '${SHELL_HASH}' 'unsafe-eval' blob:; worker-src blob:`);
  });

  it('is allowed by the desktop app', () => {
    const config = JSON.parse(readFileSync(fileURLToPath(new URL('../../../desktop/src-tauri/tauri.conf.json', import.meta.url)), 'utf8')) as { app: { security: { csp: Record<string, string> } } };
    const { csp } = config.app.security;
    expect(csp['script-src']?.split(' ')).toEqual(expect.arrayContaining([`'${SHELL_HASH}'`, "'unsafe-eval'", 'blob:']));
    expect(csp['worker-src']?.split(' ')).toContain('blob:');
  });
});
