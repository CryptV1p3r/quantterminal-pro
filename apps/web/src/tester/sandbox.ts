/**
 * The sandbox strategies run in: a hidden frame without `allow-same-origin`, so its origin is
 * nobody's, with a worker in it. The user's data is out of its reach (no lake, no IndexedDB, no
 * storage, no worker of ours), its policy lets it load nothing from any network, and taking the
 * frame out of the page ends whatever still runs in it.
 */

/** All the frame does: start the script it is sent in a worker, and hand on the port. A classic worker, as module workers do not start in a frame like this. */
export const SHELL = 'onmessage=(e)=>{if(e.source!==parent||!e.ports[0])return;onmessage=null;new Worker(URL.createObjectURL(new Blob([e.data],{type:"text/javascript"}))).postMessage(null,[e.ports[0]])}';
/** The policies below and the one of the desktop app name the script by its hash (`apps/desktop/src-tauri/tauri.conf.json`); the workers inherit both. */
export const SHELL_HASH = 'sha256-J3G0mK2HumCZi9nOgigg9F/xxhJW1O7gOS+o6N5zc3I=';
/** `unsafe-eval` is for strategies in TypeScript and for WebAssembly, `blob:` for the worker and for Pyodide's own modules. */
export const ROOM_CSP = `default-src 'none'; script-src '${SHELL_HASH}' 'unsafe-eval' blob:; worker-src blob:`;

/** Opens a sandbox that runs `script`; the port leads to it. */
export async function openSandbox(script: string): Promise<{ port: MessagePort; close: () => void }> {
  const frame = document.createElement('iframe');
  frame.setAttribute('sandbox', 'allow-scripts');
  frame.hidden = true;
  frame.srcdoc = `<!doctype html><meta http-equiv="Content-Security-Policy" content="${ROOM_CSP}"><script>${SHELL}</script>`;
  const loaded = new Promise((resolve) => frame.addEventListener('load', resolve, { once: true }));
  document.body.append(frame);
  await loaded;
  const { port1, port2 } = new MessageChannel();
  // The frame has no origin to name; nobody else can be in it.
  frame.contentWindow?.postMessage(script, '*', [port2]);
  return { port: port1, close: () => frame.remove() };
}
