import { describe, expect, it } from 'vitest';

import { alertIdOf, alertText, dragged, fired, fires, isComplete, isExpired, levelsOf, readAlerts, resumed, type PriceAlert, type Seen } from './priceAlerts.ts';

const seen = (price: number, more: Partial<Seen> = {}): Seen => ({ series: 'X@v 1m', ts: 0, price, high: price, low: price, ...more });
const alert = (condition: PriceAlert['condition'], price = 100, more: Partial<PriceAlert> = {}): PriceAlert => ({
  id: 'a',
  instrument: 'BTCUSDT@binance',
  condition,
  price,
  price2: null,
  percent: null,
  message: '',
  once: true,
  sound: false,
  active: true,
  createdAt: 1,
  expiresAt: null,
  firedAt: null,
  firedPrice: null,
  fires: 0,
  ...more,
});
const channel = (condition: 'entering' | 'leaving') => alert(condition, 110, { price2: 100 });
const move = (condition: 'rising' | 'falling' | 'moving', more: Partial<PriceAlert> = {}) => alert(condition, 200, { percent: 5, ...more });

describe('price alerts', () => {
  it('fire when the price crosses the level, in the direction asked for', () => {
    expect(fires(alert('crossing'), seen(99), seen(101))).toBe(true);
    expect(fires(alert('crossing'), seen(101), seen(99))).toBe(true);
    expect(fires(alert('crossing_up'), seen(99), seen(100))).toBe(true);
    expect(fires(alert('crossing_up'), seen(101), seen(99))).toBe(false);
    expect(fires(alert('crossing_down'), seen(101), seen(99))).toBe(true);
    expect(fires(alert('crossing'), seen(98), seen(99))).toBe(false);
    // Nothing was seen before: there is nothing to cross yet.
    expect(fires(alert('crossing'), null, seen(100))).toBe(false);
  });

  it('see a wick that came and went between two looks', () => {
    expect(fires(alert('crossing_up'), seen(99), seen(98, { high: 102 }))).toBe(true);
    expect(fires(alert('crossing_down'), seen(103), seen(104, { ts: 60_000, low: 99 }))).toBe(true);
    // The bar's high was already there at the last look, so it is not news.
    expect(fires(alert('crossing_up'), seen(99, { high: 102 }), seen(98, { high: 102 }))).toBe(false);
    // Another interval's bar reaches back before the last look.
    expect(fires(alert('crossing_up'), seen(99), seen(98, { series: 'X@v 1d', high: 150 }))).toBe(false);
  });

  it('fire on entering a state, not on staying in it', () => {
    expect(fires(alert('above'), null, seen(101))).toBe(true);
    expect(fires(alert('above'), seen(100), seen(101))).toBe(true);
    expect(fires(alert('above'), seen(101), seen(105))).toBe(false);
    expect(fires(alert('below'), seen(100), seen(99))).toBe(true);
    expect(fires(alert('below'), seen(99), seen(98))).toBe(false);
  });

  it('stop after firing once, or keep counting', () => {
    expect(fired(alert('above'), 50, 101)).toMatchObject({ active: false, fires: 1, firedAt: 50, firedPrice: 101, price: 100 });
    expect(fired(alert('above', 100, { once: false }), 50, 101)).toMatchObject({ active: true, fires: 1, price: 100 });
  });

  it('watch a channel for the price coming in or going out', () => {
    expect(fires(channel('entering'), seen(99), seen(105))).toBe(true);
    expect(fires(channel('entering'), seen(112), seen(110))).toBe(true);
    expect(fires(channel('entering'), seen(105), seen(106))).toBe(false);
    expect(fires(channel('entering'), seen(99), seen(98))).toBe(false);
    // Straight through and out on the other side: it was inside in between.
    expect(fires(channel('entering'), seen(99), seen(112))).toBe(true);
    expect(fires(channel('leaving'), seen(105), seen(111))).toBe(true);
    expect(fires(channel('leaving'), seen(105), seen(104, { low: 99 }))).toBe(true);
    expect(fires(channel('leaving'), seen(105), seen(110))).toBe(false);
    expect(fires(channel('leaving'), seen(120), seen(130))).toBe(false);
    // Being inside on the first look is not coming in.
    expect(fires(channel('entering'), null, seen(105))).toBe(false);
  });

  it('measure a move in percent from its price', () => {
    expect(fires(move('rising'), seen(200), seen(209.9))).toBe(false);
    expect(fires(move('rising'), seen(200), seen(210))).toBe(true);
    expect(fires(move('falling'), seen(200), seen(210))).toBe(false);
    expect(fires(move('falling'), seen(200), seen(201, { low: 189 }))).toBe(true);
    expect(fires(move('moving'), seen(200), seen(190))).toBe(true);
    expect(fires(move('moving'), seen(200), seen(210))).toBe(true);
    // The market moved while the page was closed.
    expect(fires(move('rising'), null, seen(230))).toBe(true);
  });

  it('measure the next move from where the last one was noticed', () => {
    const again = fired(move('rising', { once: false }), 50, 212);
    expect(again).toMatchObject({ active: true, price: 212, fires: 1 });
    expect(fires(again, null, seen(212))).toBe(false);
    const stopped = fired(move('rising'), 50, 212);
    expect(stopped).toMatchObject({ active: false, price: 200 });
    expect(resumed(stopped, 60)).toEqual({ active: true, price: 212 });
  });

  it('end at their time and can be taken up again without it', () => {
    const ends = alert('above', 100, { expiresAt: 500, active: false });
    expect([isExpired(ends, 499), isExpired(ends, 500), isExpired(alert('above'), 1e15)]).toEqual([false, true, false]);
    expect(resumed(ends, 400)).toEqual({ active: true });
    expect(resumed(ends, 600)).toEqual({ active: true, expiresAt: null });
  });

  it('are only complete with numbers that make sense', () => {
    expect(isComplete(alert('crossing', -37.63))).toBe(true);
    expect(isComplete(alert('entering', 100))).toBe(false);
    expect(isComplete(alert('entering', 100, { price2: 100 }))).toBe(false);
    expect(isComplete(move('rising', { percent: 0 }))).toBe(false);
    expect(isComplete(move('rising', { percent: 250 }))).toBe(true);
    expect(isComplete(move('falling', { percent: 100 }))).toBe(false);
    expect(isComplete(move('moving', { price: -5 }))).toBe(false);
  });

  it('draw a line for every price they wait for, which can be dragged', () => {
    const ids = (a: PriceAlert) => levelsOf(a).map((l) => [l.id, Math.round(l.price * 100) / 100]);
    expect(ids(alert('crossing'))).toEqual([['a', 100]]);
    expect(ids(channel('leaving'))).toEqual([['a', 110], ['a/2', 100]]);
    expect(ids(move('moving'))).toEqual([['a', 210], ['a/2', 190]]);
    expect(ids(move('falling'))).toEqual([['a/2', 190]]);
    expect([alertIdOf('a'), alertIdOf('a/2')]).toEqual(['a', 'a']);
    expect(dragged(channel('leaving'), 'a/2', 95)).toEqual({ price2: 95 });
    expect(dragged(alert('crossing'), 'a', 95)).toEqual({ price: 95 });
    expect(dragged(move('rising'), 'a', 220)).toEqual({ percent: 10 });
    expect(dragged(move('falling'), 'a/2', 180)).toEqual({ percent: 10 });
    expect(dragged(move('rising'), 'a', 190)).toBeNull();
  });

  it('say what happened in the user’s words or their own', () => {
    expect(alertText(alert('crossing_up'), (p) => p.toFixed(2))).toBe('BTCUSDT crosses up through 100.00');
    expect(alertText({ ...alert('crossing'), message: 'Take a look' }, String)).toBe('Take a look');
    expect(alertText(channel('entering'), String)).toBe('BTCUSDT enters 100 to 110');
    expect(alertText(move('falling'), String)).toBe('BTCUSDT falls 5% from 200');
  });

  it('come back from storage field by field', () => {
    const list = [alert('crossing'), { ...alert('below'), id: 'b', once: false, fires: 3, firedAt: 9, firedPrice: 98, sound: true, expiresAt: 77 }, { ...channel('entering'), id: 'c' }, { ...move('moving'), id: 'd' }];
    expect(readAlerts(JSON.stringify(list))).toEqual(list);
    // Alerts saved before there were channels, sounds and ends.
    const { price2, percent, sound, expiresAt, firedPrice, ...old } = alert('crossing');
    expect(readAlerts(JSON.stringify([old]))).toEqual([alert('crossing')]);
    expect(readAlerts(JSON.stringify([{ ...channel('entering'), price2: 'x' }, { ...move('rising'), percent: null }]))).toEqual([]);
    expect(readAlerts(null)).toEqual([]);
    expect(readAlerts('{')).toEqual([]);
    expect(readAlerts(JSON.stringify([{ ...alert('crossing'), price: 'high' }, { ...alert('crossing'), instrument: 'BTC' }, { ...alert('crossing'), condition: 'moon' }, 5]))).toEqual([]);
  });
});
