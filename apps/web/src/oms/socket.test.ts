import { describe, expect, it } from 'vitest';

import { omsSocketBase, socketProtocols } from './socket.ts';

describe('OMS sockets', () => {
  const conn = { url: 'https://desk.example/oms/', token: 'qtu_example-0123456789+/=é' };

  it('keep the token out of the address', () => {
    expect(omsSocketBase(conn, '/v1/stream')).toBe('wss://desk.example/oms/v1/stream');
    expect(omsSocketBase({ url: 'http://127.0.0.1:8710', token: 'example' }, '/v1/stream')).toBe('ws://127.0.0.1:8710/v1/stream');
  });

  it('send it as a subprotocol beside the one the server answers with', () => {
    const [named, bearer] = socketProtocols(conn);
    expect(named).toBe('qt.v1');
    // The characters a subprotocol may have (RFC 7230 token), and what the server decodes.
    expect(bearer).toMatch(/^qt\.bearer\.[A-Za-z0-9_-]+$/);
    expect(Buffer.from((bearer ?? '').slice('qt.bearer.'.length), 'base64url').toString()).toBe(conn.token);
  });

  it('offer no token when there is none', () => {
    expect(socketProtocols({ ...conn, token: '' })).toEqual(['qt.v1']);
  });
});
