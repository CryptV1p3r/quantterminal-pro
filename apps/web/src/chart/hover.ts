/** The bar under the crosshair of the active chart, outside React state so moving the pointer renders only what shows it. */

export interface HoverStore {
  set(index: number | null): void;
  get(): number | null;
  subscribe(listener: () => void): () => void;
}

export function createHoverStore(): HoverStore {
  let index: number | null = null;
  const listeners = new Set<() => void>();
  return {
    set(next) {
      if (next === index) return;
      index = next;
      for (const listener of listeners) listener();
    },
    get: () => index,
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
}
