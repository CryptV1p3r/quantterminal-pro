/** Small choices of the phone layout, kept in this browser. */

export function readStored(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

export function writeStored(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Storage unavailable: the choice lasts for this page.
  }
}

export const readFlag = (key: string, otherwise: boolean): boolean => {
  const raw = readStored(key);
  return raw === null ? otherwise : raw === 'on';
};
export const writeFlag = (key: string, on: boolean): void => writeStored(key, on ? 'on' : 'off');
