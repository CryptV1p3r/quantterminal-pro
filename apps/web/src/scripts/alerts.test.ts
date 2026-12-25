import { beforeAll, describe, expect, it } from 'vitest';

import { ALERT_CALLS, MOST_AT_ONCE, MOST_SAID, QUIET_MS, ScriptRings, alertMessage, callsAlert, lookAt, type AlertRound } from './alerts.ts';
import { MINUTE, START, loadCore, runOn, waves } from './testing.ts';

beforeAll(loadCore);

/** A round on the first `count` bars; `into` is how far the clock is into the last of them. */
function round(body: string, count: number, into = MINUTE): AlertRound {
  const bars = waves(count);
  return { run: runOn(bars, body).run, bars, now: START + (count - 1) * MINUTE + into };
}
const ODD = 'alertcondition(bar_index % 2 == 1, "Odd", "bar {{close}}")';
const ringsAt = (hits: { at: number }[]) => hits.map((h) => h.at);

describe('alerts of scripts', () => {
  it('never ring for what was there when they were switched on', () => {
    const { look, hits } = lookAt('Odd', 'close', round(ODD, 10), null);
    expect(hits).toEqual([]);
    expect(look).toMatchObject({ time: START + 9 * MINUTE, said: ['bar {{close}}'] });
    expect(lookAt('Odd', 'close', round(ODD, 10), look).hits).toEqual([]);
  });

  it('wait for the bar to close, when they are told to', () => {
    const first = lookAt('Odd', 'close', round(ODD, 11), null).look;
    // Bar 11 holds the condition and still trades.
    const trading = lookAt('Odd', 'close', round(ODD, 12, 5_000), first);
    expect(trading.hits).toEqual([]);
    expect(ringsAt(lookAt('Odd', 'close', round(ODD, 12), trading.look).hits)).toEqual([11]);
  });

  it('ring once as soon as the condition holds, when they are told to', () => {
    const first = lookAt('Odd', 'now', round(ODD, 11, 5_000), null).look;
    const now = lookAt('Odd', 'now', round(ODD, 12, 5_000), first);
    expect(ringsAt(now.hits)).toEqual([11]);
    expect(lookAt('Odd', 'now', round(ODD, 12, 50_000), now.look).hits).toEqual([]);
    // The next bar does not hold it, and says nothing about the one before.
    expect(lookAt('Odd', 'now', round(ODD, 13, 5_000), now.look).hits).toEqual([]);
  });

  it('ring for the newest of several bars that came at once', () => {
    const first = lookAt('Odd', 'close', round(ODD, 4), null).look;
    expect(ringsAt(lookAt('Odd', 'close', round(ODD, 11), first).hits)).toEqual([9]);
  });

  it('send every new text of alert(), also a second one on the same bar', () => {
    const body = (texts: string[]) => `if barstate.islast\n${texts.map((t) => `    alert("${t}", alert.freq_all)`).join('\n')}`;
    const first = lookAt(ALERT_CALLS, 'now', round('plot(close)', 20, 1_000), null).look;
    const one = lookAt(ALERT_CALLS, 'now', round(body(['up']), 21, 1_000), first);
    expect(one.hits.map((h) => h.text)).toEqual(['up']);
    const two = lookAt(ALERT_CALLS, 'now', round(body(['up', 'down']), 21, 9_000), one.look);
    expect(two.hits.map((h) => h.text)).toEqual(['down']);
  });

  it('stop listening to a bar on which a script never stops talking', () => {
    const first = lookAt(ALERT_CALLS, 'now', round('plot(close)', 20, 1_000), null).look;
    const talk = (from: number) => `if barstate.islast\n    for i = ${from} to ${from + 299}\n        alert(str.tostring(i), alert.freq_all)`;
    const one = lookAt(ALERT_CALLS, 'now', round(talk(0), 21, 1_000), first);
    expect(one.hits).toHaveLength(MOST_SAID);
    expect(one.look.said).toHaveLength(MOST_SAID);
    const two = lookAt(ALERT_CALLS, 'now', round(talk(1_000), 21, 2_000), one.look);
    expect(two.hits).toEqual([]);
    expect(two.look.said).toHaveLength(MOST_SAID);
    // The next bar is listened to again.
    expect(lookAt(ALERT_CALLS, 'now', round(talk(0), 22, 1_000), two.look).hits).toHaveLength(MOST_SAID);
  });

  it('have nothing to say about no bars', () => {
    const { run } = round(ODD, 5);
    expect(lookAt('Odd', 'close', { run, bars: [], now: 0 }, null)).toEqual({ look: { time: 0, said: [] }, hits: [] });
  });

  it('fill in what their message asks for', () => {
    const message = '{{ticker}} on {{exchange}}, {{interval}}: {{close}} at {{time}}, average {{plot_0}} and {{plot("High")}}, {{ unknown }}, {{plot("None")}}';
    const { run, bars } = round(`plot(7.5, "Average")\nplot(12, "High")\nalertcondition(true, "All", "${message.replaceAll('"', '\\"')}")`, 5);
    const bar = bars[4];
    if (bar === undefined) throw new Error('no bar');
    const text = run.alerts[0]?.message ?? '';
    expect(alertMessage('All', { bar, at: 4, text }, run)).toBe(`BTCUSDT on BINANCE, 1m: ${bar.close} at 2026-11-02T00:04:00Z, average 7.5 and 12, {{ unknown }}, na`);
    expect(alertMessage('All', { bar, at: 4, text: ' ' }, run)).toBe('All');
    // What a script wrote itself is sent as it is.
    expect(alertMessage(ALERT_CALLS, { bar, at: 4, text: '{{close}}' }, run)).toBe('{{close}}');
  });

  it('answer at once whatever the message is, and never at length', () => {
    const { run, bars } = round('plot(close)', 5);
    const bar = bars[4];
    if (bar === undefined) throw new Error('no bar');
    for (const text of [`{{${' '.repeat(20_000)}`, '{{'.repeat(20_000), `{{${'a '.repeat(10_000)}`, 'x'.repeat(100_000)]) {
      const started = performance.now();
      expect(alertMessage('All', { bar, at: 4, text }, run).length).toBeLessThanOrEqual(1_000);
      expect(alertMessage(ALERT_CALLS, { bar, at: 4, text }, run).length).toBeLessThanOrEqual(1_000);
      expect(performance.now() - started).toBeLessThan(100);
    }
    // Names that every object has are no placeholders.
    expect(alertMessage('All', { bar, at: 4, text: '{{constructor}}' }, run)).toBe('{{constructor}}');
  });
});

describe('what one script rings', () => {
  it('is told at once, a few texts at a time, and the rest is counted', () => {
    const rings = new ScriptRings();
    expect(rings.due(1_000)).toBeNull();
    rings.add(['a', 'b']);
    expect(rings.due(1_000)).toEqual({ texts: ['a', 'b'], left: 0 });
    rings.add(Array.from({ length: 50 }, (_, i) => `t${i}`));
    expect(rings.due(1_000 + QUIET_MS)).toEqual({ texts: ['t0', 't1', 't2'].slice(0, MOST_AT_ONCE), left: 50 - MOST_AT_ONCE });
    expect(rings.due(9e9)).toBeNull();
  });

  it('waits while the last notice is fresh, and is not lost', () => {
    const rings = new ScriptRings();
    rings.add(['a']);
    rings.due(1_000);
    expect(rings.wait(1_000)).toBeNull();
    rings.add(['b']);
    expect(rings.due(2_000)).toBeNull();
    expect(rings.wait(2_000)).toBe(QUIET_MS - 1_000);
    expect(rings.due(1_000 + QUIET_MS)).toEqual({ texts: ['b'], left: 0 });
  });
});

describe('callsAlert', () => {
  it('sees calls, not words', () => {
    expect(callsAlert('if up\n    alert("Up")')).toBe(true);
    expect(callsAlert('alertcondition(up, "Up")')).toBe(false);
    expect(callsAlert('// alert("Up")\nx = "alert(1)"\nmy.alert(2)')).toBe(false);
  });
});
