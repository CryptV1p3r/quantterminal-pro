/**
 * A document of the OMS that is full. The server drops an edit that does not fit and says so with
 * the protocol's "permission denied" message, which y-websocket only writes to the console.
 */

import { messageAuth, type WebsocketProvider } from 'y-websocket';

/** Calls `listener` when the server drops an edit of this connection. It takes none after that one either. */
export function onRefused(provider: WebsocketProvider, listener: () => void): void {
  provider.messageHandlers[messageAuth] = () => listener();
}
