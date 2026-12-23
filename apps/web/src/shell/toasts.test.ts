import { describe, expect, it } from 'vitest';

import { withoutToast, withToast, type Toast } from './toasts.ts';

const toast = (key: string, stays: boolean): Toast => ({ key, text: key, panel: stays ? 'alerts' : null, stays });
const keys = (list: readonly Toast[]) => list.map((t) => t.key);

describe('messages in the corner', () => {
  it('replace the one before when they pass', () => {
    expect(keys(withToast([toast('a', false)], toast('b', false)))).toEqual(['b']);
  });

  it('pile up when they stay, each only once and the newest last', () => {
    const list = ['a', 'b', 'a'].reduce<readonly Toast[]>((all, key) => withToast(all, toast(key, true)), []);
    expect(keys(list)).toEqual(['b', 'a']);
    // A plain notice comes and goes beside them.
    const noticed = withToast(withToast(list, toast('n1', false)), toast('n2', false));
    expect(keys(noticed)).toEqual(['b', 'a', 'n2']);
    expect(keys(withoutToast(noticed, 'b'))).toEqual(['a', 'n2']);
  });

  it('do not grow without end', () => {
    const list = Array.from({ length: 80 }, (_, i) => toast(String(i), true)).reduce<readonly Toast[]>(withToast, []);
    expect(list).toHaveLength(50);
    expect(list.at(-1)?.key).toBe('79');
  });
});
