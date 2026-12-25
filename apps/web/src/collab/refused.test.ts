import { expect, test, vi } from 'vitest';
import { WebsocketProvider } from 'y-websocket';
import * as Y from 'yjs';

import { onRefused } from './refused.ts';

/** A socket that opens at once and hands the page what the test sends. */
class Wire {
  static last: Wire;
  readyState = 1;
  binaryType = '';
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: { data: ArrayBuffer }) => void) | null = null;

  constructor() {
    Wire.last = this;
  }

  send(): void {}
  close(): void {}
}

test('says when the server drops an edit', () => {
  const doc = new Y.Doc();
  const provider = new WebsocketProvider('ws://test', 'room:a', doc, { disableBc: true, WebSocketPolyfill: Wire as unknown as typeof WebSocket });
  const refused = vi.fn();
  onRefused(provider, refused);
  Wire.last.onopen?.();
  expect(refused).not.toHaveBeenCalled();
  const reason = new TextEncoder().encode('the document is full');
  Wire.last.onmessage?.({ data: new Uint8Array([2, 0, reason.length, ...reason]).buffer });
  expect(refused).toHaveBeenCalledTimes(1);
  provider.destroy();
  doc.destroy();
});
