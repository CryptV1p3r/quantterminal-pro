/** Venue payload parsing: Binance combined streams and REST, Hyperliquid channels and candles. */

import { deflateRawSync } from 'node:zlib';

import { describe, expect, it } from 'vitest';
import {
  BINANCE_MAX_STREAMS_PER_SOCKET,
  binanceCombinedUrl,
  binanceControl,
  binanceDepthUrl,
  binanceKlinesUrl,
  binanceStreams,
  parseBinanceDepth,
  parseBinanceFrame,
  parseBinanceKlines,
} from '../src/live/binance.ts';
import { hyperliquidCandleRequest, hyperliquidStreams, hyperliquidSubscribe, inflateHyperliquid, isHyperliquidCoin, parseHyperliquidCandles, parseHyperliquidFrame } from '../src/live/hyperliquid.ts';
import { LiveParseError, type LiveEvent } from '../src/live/types.ts';
import { validateNormalizedBar } from '../src/validation.ts';
import { fixtureFrames, fixtureJson } from './live-helpers.ts';

describe('Binance streams and frames', () => {
  it('names streams in lowercase and builds the combined URL', () => {
    const streams = binanceStreams('BTCUSDT', { timeframes: ['1m', '4h'], depth: true });
    expect(streams).toEqual(['btcusdt@aggTrade', 'btcusdt@bookTicker', 'btcusdt@depth@100ms', 'btcusdt@kline_1m', 'btcusdt@kline_4h']);
    expect(binanceCombinedUrl(streams)).toBe('wss://data-stream.binance.vision:443/stream?streams=btcusdt@aggTrade/btcusdt@bookTicker/btcusdt@depth@100ms/btcusdt@kline_1m/btcusdt@kline_4h');
    expect(binanceStreams('ETHUSDT', { trades: 'trade', timeframes: [], bookTicker: false })).toEqual(['ethusdt@trade']);
    expect(() => binanceStreams('btc usdt', { timeframes: [] })).toThrow(RangeError);
    expect(() => binanceStreams('BTCUSDT', { timeframes: ['7m'] })).toThrow(/no 7m klines/);
    expect(() => binanceCombinedUrl(Array.from({ length: BINANCE_MAX_STREAMS_PER_SOCKET + 1 }, (_, i) => `s${i}@trade`))).toThrow(/1024/);
    expect(JSON.parse(binanceControl('SUBSCRIBE', 7, ['btcusdt@trade']))).toEqual({ method: 'SUBSCRIBE', params: ['btcusdt@trade'], id: 7 });
    expect(JSON.parse(binanceControl('LIST_SUBSCRIPTIONS', 3))).toEqual({ method: 'LIST_SUBSCRIPTIONS', id: 3 });
  });

  it('parses every documented payload', () => {
    const agg = parseBinanceFrame('{"stream":"btcusdt@aggTrade","data":{"e":"aggTrade","E":1672515782136,"s":"BTCUSDT","a":12345,"p":"0.001","q":"100","f":100,"l":105,"T":1672515782136,"m":true,"M":true}}', 5);
    expect(agg).toEqual([
      {
        kind: 'trade',
        recvMs: 5,
        trade: { venue: 'binance', symbol: 'BTCUSDT', tradeId: '12345', firstSeq: 100, lastSeq: 105, count: 6, tsMs: 1672515782136, eventMs: 1672515782136, price: 0.001, size: 100, side: 'SELL' },
      },
    ]);
    const raw = parseBinanceFrame('{"e":"trade","E":2,"s":"BNBBTC","t":12345,"p":"0.001","q":"100","T":1,"m":false,"M":true}', 5);
    expect(raw[0]).toMatchObject({ kind: 'trade', trade: { tradeId: 't12345', firstSeq: 12345, lastSeq: 12345, side: 'BUY' } });
    const kline = parseBinanceFrame(
      '{"stream":"bnbbtc@kline_1m","data":{"e":"kline","E":1672515782136,"s":"BNBBTC","k":{"t":1672515780000,"T":1672515839999,"s":"BNBBTC","i":"1m","f":100,"L":200,"o":"0.0010","c":"0.0020","h":"0.0025","l":"0.0015","v":"1000","n":100,"x":false,"q":"1.0000","V":"500","Q":"0.500","B":"123456"}}}',
      9,
    );
    expect(kline[0]).toMatchObject({ kind: 'kline', kline: { timeframe: '1m', openMs: 1672515780000, open: 0.001, high: 0.0025, low: 0.0015, close: 0.002, volume: 1000, quoteVolume: 1, trades: 100, final: false, firstSeq: 100, lastSeq: 200 } });
    const top = parseBinanceFrame('{"stream":"bnbusdt@bookTicker","data":{"u":400900217,"s":"BNBUSDT","b":"25.35190000","B":"31.21000000","a":"25.36520000","A":"40.66000000"}}', 1_000, 250);
    expect(top[0]).toEqual({ kind: 'top', recvMs: 1_000, top: { venue: 'binance', symbol: 'BNBUSDT', tsMs: 1_250, seq: 400900217, bid: { price: 25.3519, size: 31.21 }, ask: { price: 25.3652, size: 40.66 } } });
    const depth = parseBinanceFrame('{"stream":"bnbbtc@depth20@100ms","data":{"lastUpdateId":160,"bids":[["0.0024","10"]],"asks":[["0.0026","100"]]}}', 7);
    expect(depth[0]).toMatchObject({ kind: 'depth', depth: { symbol: 'BNBBTC', seq: 160, tsMs: 7, bids: [{ price: 0.0024, size: 10 }], asks: [{ price: 0.0026, size: 100 }] } });
    const change = parseBinanceFrame('{"stream":"bnbbtc@depth@100ms","data":{"e":"depthUpdate","E":1672515782136,"s":"BNBBTC","U":157,"u":160,"b":[["0.0024","10"]],"a":[["0.0026","0"]]}}', 7);
    expect(change).toEqual([
      { kind: 'diff', recvMs: 7, diff: { venue: 'binance', symbol: 'BNBBTC', tsMs: 1672515782136, firstSeq: 157, lastSeq: 160, bids: [{ price: 0.0024, size: 10 }], asks: [{ price: 0.0026, size: 0 }], removed: null } },
    ]);
    expect(parseBinanceFrame('{"stream":"!serverShutdown","data":{"e":"serverShutdown","E":1,"T":300}}', 2)).toEqual([{ kind: 'shutdown', atMs: 300, recvMs: 2 }]);
    expect(parseBinanceFrame('{"result":null,"id":1}', 3)).toEqual([{ kind: 'control', id: 1, result: null, error: null, recvMs: 3 }]);
    expect(parseBinanceFrame('{"result":["btcusdt@trade"],"id":3}', 3)[0]).toMatchObject({ result: ['btcusdt@trade'] });
    expect(parseBinanceFrame('{"error":{"code":2,"msg":"Invalid request: unknown variant"},"id":4}', 3)[0]).toMatchObject({ kind: 'control', error: { code: 2, msg: 'Invalid request: unknown variant' } });
  });

  it('refuses malformed frames with a parse error', () => {
    for (const bad of ['not json', '[1,2]', '{"stream":"x@aggTrade","data":{"e":"aggTrade","p":"abc"}}', '{"e":"kline","k":{"x":"yes"}}', '{"e":"depthUpdate"}', '{"e":"depthUpdate","E":1,"s":"X","U":9,"u":8,"b":[],"a":[]}', '{"hello":1}']) {
      expect(() => parseBinanceFrame(bad, 0), bad).toThrow(LiveParseError);
    }
  });

  it('parses every frame of the recorded session', () => {
    const kinds = new Map<string, number>();
    for (const f of fixtureFrames('binance-btcusdt.jsonl')) {
      for (const e of parseBinanceFrame(f.frame, f.recv_ms)) kinds.set(e.kind, (kinds.get(e.kind) ?? 0) + 1);
    }
    expect([...kinds.keys()].sort()).toEqual(['depth', 'diff', 'kline', 'shutdown', 'top', 'trade']);
  });

  it('asks for the whole book and reads the answer', () => {
    expect(binanceDepthUrl('BTCUSDT')).toBe('https://data-api.binance.vision/api/v3/depth?symbol=BTCUSDT&limit=5000');
    expect(() => binanceDepthUrl('BTCUSDT', 5001)).toThrow(RangeError);
    expect(() => binanceDepthUrl('btc/usdt')).toThrow(RangeError);
    expect(parseBinanceDepth({ lastUpdateId: 1027024, bids: [['4.00000000', '431.00000000']], asks: [['4.00000200', '12.00000000']] }, 'X', 50)).toEqual({ venue: 'binance', symbol: 'X', tsMs: 50, seq: 1027024, bids: [{ price: 4, size: 431 }], asks: [{ price: 4.000002, size: 12 }] });
    expect(() => parseBinanceDepth({ code: -1121, msg: 'Invalid symbol.' }, 'X', 0)).toThrow(LiveParseError);
  });

  it('turns REST klines into valid bars and spots the forming one', () => {
    expect(binanceKlinesUrl({ symbol: 'BTCUSDT', interval: '1m', endTime: 1_000 })).toBe('https://data-api.binance.vision/api/v3/klines?symbol=BTCUSDT&interval=1m&limit=1000&endTime=1000');
    expect(() => binanceKlinesUrl({ symbol: 'BTCUSDT', interval: '1m', limit: 1001 })).toThrow(RangeError);
    const rest = fixtureJson<Record<string, { recv_ms: number; rows: unknown[] }>>('binance-btcusdt-rest.json');
    const page = rest['1m'] as { recv_ms: number; rows: unknown[] };
    const parsed = parseBinanceKlines(page.rows, 'BTCUSDT', '1m', page.recv_ms);
    expect(parsed.bars.length).toBe(page.rows.length);
    expect(parsed.forming).toBe(parsed.bars.at(-1)?.ts_open);
    for (const bar of parsed.bars) expect(validateNormalizedBar(bar)).toEqual([]);
    expect(parseBinanceKlines(page.rows.slice(0, -1), 'BTCUSDT', '1m', page.recv_ms).forming).toBeNull();
    expect(() => parseBinanceKlines([[1, '1', '1', '1', '1', '1', 2, '1']], 'BTCUSDT', '1m', 0)).toThrow(/fewer than 9/);
    expect(() => parseBinanceKlines([page.rows[1], page.rows[0]], 'BTCUSDT', '1m', 0)).toThrow(/ascending/);
  });
});

describe('Hyperliquid subscriptions and frames', () => {
  it('builds subscriptions with the l2 book, or fast l2Book where it is refused', () => {
    const streams = hyperliquidStreams('BTC', { timeframes: ['1m'], book: 'l2' });
    expect(streams.map((s) => JSON.parse(s) as unknown)).toEqual([
      { type: 'trades', coin: 'BTC' },
      { type: 'bbo', coin: 'BTC' },
      { type: 'l2', c: 'BTC' },
      { type: 'candle', coin: 'BTC', interval: '1m' },
    ]);
    expect(JSON.parse(hyperliquidSubscribe(streams[2] as string))).toEqual({ method: 'subscribe', subscription: { type: 'l2', c: 'BTC' } });
    expect(hyperliquidStreams('BTC', { timeframes: [], bbo: false, book: 'l2Book' }).map((s) => JSON.parse(s) as unknown)).toEqual([{ type: 'trades', coin: 'BTC' }, { type: 'l2Book', coin: 'BTC', fast: true }]);
    expect(JSON.parse(hyperliquidSubscribe(streams[0] as string, 'unsubscribe'))).toEqual({ method: 'unsubscribe', subscription: { type: 'trades', coin: 'BTC' } });
    expect(() => hyperliquidStreams('BTC', { timeframes: ['1s'] })).toThrow(/no 1s candles/);
    expect(hyperliquidCandleRequest('ETH', '15m', 1, 2)).toEqual({ type: 'candleSnapshot', req: { coin: 'ETH', interval: '15m', startTime: 1, endTime: 2 } });
  });

  it('takes builder-dex coins (dex:COIN) as Hyperliquid names them, and nothing looser', () => {
    for (const coin of ['BTC', 'kPEPE', 'xyz:SP500', 'xyz:XYZ100', 'flx:OIL']) expect(isHyperliquidCoin(coin), coin).toBe(true);
    for (const coin of ['', 'xyz:', ':SP500', 'XYZ:SP500', 'xyz:SP 500', 'xyz:sp500:1m', 'a:b:c', 'BTC-PERP', 'PURR/USDC', '@107']) expect(isHyperliquidCoin(coin), coin).toBe(false);
    expect(hyperliquidStreams('xyz:SP500', { timeframes: ['5m'] }).map((s) => JSON.parse(s) as unknown)).toEqual([
      { type: 'trades', coin: 'xyz:SP500' },
      { type: 'bbo', coin: 'xyz:SP500' },
      { type: 'candle', coin: 'xyz:SP500', interval: '5m' },
    ]);
    expect(hyperliquidCandleRequest('xyz:XYZ100', '1h', 1, 2).req.coin).toBe('xyz:XYZ100');
    const trade = parseHyperliquidFrame('{"channel":"trades","data":[{"coin":"xyz:XYZ100","side":"B","px":"27232.5","sz":"0.05","hash":"0xab","time":1700000000123,"tid":9,"users":["0x1","0x2"]}]}', 10)[0];
    expect(trade).toMatchObject({ kind: 'trade', trade: { venue: 'hyperliquid', symbol: 'xyz:XYZ100', price: 27232.5 } });
    expect(() => hyperliquidStreams('XYZ:SP500', { timeframes: ['1m'] })).toThrow(/not a Hyperliquid coin/);
  });

  it('parses trades, bbo, l2Book, candles, pong and subscription answers', () => {
    const trades = parseHyperliquidFrame(
      '{"channel":"trades","data":[{"coin":"BTC","side":"B","px":"97000.5","sz":"0.01","hash":"0xab","time":1700000000123,"tid":881,"users":["0x1","0x2"]},{"coin":"BTC","side":"A","px":"96999","sz":"0.2","hash":"0xac","time":1700000000124,"tid":882,"users":["0x1","0x2"]}]}',
      10,
    );
    expect(trades.map((e) => (e.kind === 'trade' ? [e.trade.tradeId, e.trade.side, e.trade.price, e.trade.size, e.trade.lastSeq] : null))).toEqual([
      ['881', 'BUY', 97000.5, 0.01, null],
      ['882', 'SELL', 96999, 0.2, null],
    ]);
    expect(parseHyperliquidFrame('{"channel":"bbo","data":{"coin":"BTC","time":5,"bbo":[{"px":"1","sz":"2","n":1},null]}}', 9)[0]).toEqual({ kind: 'top', recvMs: 9, top: { venue: 'hyperliquid', symbol: 'BTC', tsMs: 5, seq: null, bid: { price: 1, size: 2 }, ask: null } });
    const book = parseHyperliquidFrame('{"channel":"l2Book","data":{"coin":"BTC","time":6,"levels":[[{"px":"10","sz":"1","n":2}],[{"px":"11","sz":"3","n":1}]]}}', 9)[0] as Extract<LiveEvent, { kind: 'depth' }>;
    expect(book.depth).toEqual({ venue: 'hyperliquid', symbol: 'BTC', tsMs: 6, seq: null, bids: [{ price: 10, size: 1 }], asks: [{ price: 11, size: 3 }] });
    // The `l2` stream: a snapshot, then changes with positions of the levels that are gone.
    expect(parseHyperliquidFrame('{"channel":"l2","data":{"s":{"coin":"BTC","time":6,"levels":[[{"px":"10","sz":"1","n":2}],[]]}}}', 9)).toEqual([
      { kind: 'depth', recvMs: 9, depth: { venue: 'hyperliquid', symbol: 'BTC', tsMs: 6, seq: null, bids: [{ price: 10, size: 1 }], asks: [], base: true } },
    ]);
    const change = '{"c":"BTC","t":7,"l":[[{"p":"9.5","s":"2"}],[]],"r":[[0],[1,3]]}';
    const diff = { venue: 'hyperliquid', symbol: 'BTC', tsMs: 7, firstSeq: null, lastSeq: null, bids: [{ price: 9.5, size: 2 }], asks: [], removed: { bids: [0], asks: [1, 3] } };
    expect(parseHyperliquidFrame(`{"channel":"l2","data":{"u":${change}}}`, 9)).toEqual([{ kind: 'diff', recvMs: 9, diff }]);
    expect(parseHyperliquidFrame(JSON.stringify({ channel: 'l2', data: { c: deflateRawSync(Buffer.from(change)).toString('base64') } }), 9)).toEqual([{ kind: 'diff', recvMs: 9, diff }]);
    for (const c of ['%%%', Buffer.from('not deflate at all').toString('base64'), deflateRawSync(Buffer.from('{"c":')).toString('base64'), deflateRawSync(Buffer.alloc(1_000_000, 32)).toString('base64')]) {
      expect(() => inflateHyperliquid(c), c.slice(0, 20)).toThrow(LiveParseError);
    }
    const candle = parseHyperliquidFrame('{"channel":"candle","data":{"t":60000,"T":119999,"s":"BTC","i":"1m","o":"1","c":"2","h":"3","l":"0.5","v":"10","n":4}}', 70_000)[0];
    expect(candle).toMatchObject({ kind: 'kline', kline: { openMs: 60_000, high: 3, quoteVolume: null, final: false, lastSeq: null } });
    expect(parseHyperliquidFrame('{"channel":"pong"}', 1)).toEqual([{ kind: 'pong', recvMs: 1 }]);
    expect(parseHyperliquidFrame('{"channel":"subscriptionResponse","data":{"method":"subscribe"}}', 1)[0]).toMatchObject({ kind: 'subscription', ok: true });
    expect(parseHyperliquidFrame('{"channel":"error","data":"Invalid subscription"}', 1)[0]).toMatchObject({ kind: 'subscription', ok: false, detail: 'Invalid subscription' });
    for (const bad of ['{"channel":"trades","data":{}}', '{"channel":"bbo","data":{"coin":"BTC","time":1,"bbo":[]}}', '{"channel":"nope"}', '{"channel":"trades","data":[{"coin":"BTC","side":"X","px":"1","sz":"1","time":1,"tid":1}]}']) {
      expect(() => parseHyperliquidFrame(bad, 0), bad).toThrow(LiveParseError);
    }
  });

  it('parses every frame of the recorded session and the candle backfill', () => {
    let n = 0;
    for (const f of fixtureFrames('hyperliquid-btc.jsonl')) n += parseHyperliquidFrame(f.frame, f.recv_ms).length;
    expect(n).toBeGreaterThan(1500);
    const rest = fixtureJson<{ recv_ms: number; rows: unknown[] }>('hyperliquid-btc-rest.json');
    const page = parseHyperliquidCandles(rest.rows, 'BTC', '1m', rest.recv_ms);
    expect(page.bars.length).toBe(rest.rows.length);
    for (const bar of page.bars) {
      expect(validateNormalizedBar(bar)).toEqual([]);
      expect(bar.quote_volume).toBeCloseTo((bar.volume * (bar.high + bar.low + bar.close)) / 3, 6);
    }
    expect(() => parseHyperliquidCandles(rest.rows, 'BTC', '5m', rest.recv_ms)).toThrow(/interval/);
  });
});
