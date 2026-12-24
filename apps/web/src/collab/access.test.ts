import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';

import { watchAccess, type AccessChange } from './access.ts';

function watched(before: Record<string, unknown> = {}) {
  const doc = new Y.Doc();
  const map = doc.getMap('access');
  for (const [id, value] of Object.entries(before)) map.set(id, value);
  const heard: AccessChange[][] = [];
  const watch = watchAccess(map, (changes) => heard.push([...changes]));
  return { map, heard, watch };
}

describe('changes of access in a room', () => {
  it('are heard as the server announces them', () => {
    const { map, heard, watch } = watched();
    watch.start();
    map.set('bob', { role: null, ended: true, change: '1' });
    map.set('eve', { role: 'edit', ended: true, change: '2' });
    map.set('dan', { role: 'view', ended: false, change: '3' });
    map.set('ann', { role: 'edit', ended: false, change: '4' });
    expect(heard).toEqual([
      [{ userId: 'bob', role: null, ended: true }],
      [{ userId: 'eve', role: 'edit', ended: true }],
      [{ userId: 'dan', role: 'view', ended: false }],
      [{ userId: 'ann', role: 'edit', ended: false }],
    ]);
    watch.stop();
    map.set('bob', { role: 'edit', ended: false, change: '5' });
    expect(heard).toHaveLength(4);
  });

  it('start from who is no member any more, not from connections that ended earlier', () => {
    const { heard, watch } = watched({ bob: { role: null, ended: true, change: '1' }, eve: { role: 'edit', ended: true, change: '2' } });
    expect(heard).toEqual([]);
    watch.start();
    expect(heard).toEqual([[{ userId: 'bob', role: null, ended: true }]]);
  });

  it('count as an end when an entry cannot be read', () => {
    const { map, heard, watch } = watched();
    watch.start();
    map.set('bob', { role: 'owner' });
    expect(heard).toEqual([[{ userId: 'bob', role: null, ended: true }]]);
  });
});
