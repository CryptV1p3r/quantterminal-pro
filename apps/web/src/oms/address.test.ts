import { describe, expect, it } from 'vitest';

import { sendsInTheClear } from './address.ts';

describe('sendsInTheClear', () => {
  it.each(['http://127.0.0.1:8710', 'http://localhost:8710/', 'http://127.8.0.1', 'http://[::1]:8710', 'https://desk.example', ' https://10.0.0.5:8710 '])('is false for %s', (url) => {
    expect(sendsInTheClear(url)).toBe(false);
  });

  it.each(['http://desk.example', 'http://192.168.1.20:8710', 'http://localhost.example:8710', 'http://127.0.0.1.example', 'http://[fe80::1]:8710'])('is true for %s', (url) => {
    expect(sendsInTheClear(url)).toBe(true);
  });

  it('leaves what is no address to the sign-in', () => {
    expect(sendsInTheClear('desk')).toBe(false);
  });
});
