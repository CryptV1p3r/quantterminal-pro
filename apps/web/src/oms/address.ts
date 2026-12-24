/** Whether a token sent to this address would cross a network without encryption: plain `http`, and not to this computer. */
export function sendsInTheClear(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:') return false;
  // The URL parser writes every form of an IPv4 address with four decimal parts.
  return !(parsed.hostname === 'localhost' || parsed.hostname === '[::1]' || /^127\.\d+\.\d+\.\d+$/.test(parsed.hostname));
}
