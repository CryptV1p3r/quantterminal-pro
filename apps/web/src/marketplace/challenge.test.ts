import { describe, expect, it } from 'vitest';

import { challengeProblem } from './challenge.ts';

const address = '0xAb00000000000000000000000000000000000012';
const text = (change: Partial<Record<'account' | 'user' | 'server' | 'tail', string>> = {}) =>
  [
    'QuantTerminal track record verification',
    `Account: ${change.account ?? address.toLowerCase()}`,
    `User: ${change.user ?? 'u_1'}`,
    `Server: ${change.server ?? '0123456789abcdef'}`,
    'Nonce: 00112233445566778899aabbccddeeff',
    'Expires: 2026-12-24T23:59:59Z',
    `Signing proves control of the account. It does not authorize any transaction.${change.tail ?? ''}`,
  ].join('\n');
const expected = { address, userId: 'u_1', serverKeys: ['0123456789abcdef'] };

describe('the text a wallet is asked to sign', () => {
  it('is signed when it names this account, this user and this OMS', () => {
    expect(challengeProblem(text(), expected)).toBeNull();
  });

  it.each([
    ['another account', text({ account: '0x' + '1'.repeat(40) }), 'account'],
    ['another user', text({ user: 'u_2' }), 'user'],
    ['another OMS', text({ server: 'fedcba9876543210' }), 'OMS'],
    ['more text', text({ tail: '\nI agree to the terms.' }), 'expected'],
    ['a user id that adds a line', text({ user: 'u_1\nUser: u_1' }), 'expected'],
    ['other text', 'Sign in to example.com', 'expected'],
  ])('is refused for %s', (_, message, says) => {
    expect(challengeProblem(message, expected)).toContain(says);
  });

  it('is refused while the key of the OMS is unknown', () => {
    expect(challengeProblem(text(), { ...expected, serverKeys: [] })).toContain('OMS');
  });
});
