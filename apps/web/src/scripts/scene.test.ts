import { beforeAll, describe, expect, it } from 'vitest';

import type { OutputStyle } from '../indicators/instance.ts';
import { css, legendSeries, newestColor, onPrice, plotLooks, plotNames, priceRange, recolor, scriptScene, type ScriptScene } from './scene.ts';
import { START, loadCore, runOn, waves } from './testing.ts';

beforeAll(loadCore);
const bars = waves(120);

function sceneOf(body: string, options?: string, styles: Record<string, OutputStyle> = {}): ScriptScene {
  const { run, info } = runOn(bars, body, options);
  expect(run.error).toBeNull();
  return scriptScene(run, START, info, styles);
}

describe('colours', () => {
  it('keep their opacity, and their gaps, under another hue', () => {
    expect(recolor(0x11223380, '#abcdef')).toBe(0xabcdef80);
    expect(recolor(0, '#abcdef')).toBe(0xabcdefff);
    expect([...(recolor(Uint32Array.of(0x112233ff, 0, 0x11223340), '#abcdef') as Uint32Array)]).toEqual([0xabcdefff, 0, 0xabcdef40]);
  });

  it('are written for the canvas and named by the newest one', () => {
    expect(css(0x0a0b0c80)).toBe('#0a0b0c80');
    expect(newestColor(Uint32Array.of(0x111111ff, 0x222222ff, 0), '#ffffff')).toBe('#222222');
    expect(newestColor(0, '#ffffff')).toBe('#ffffff');
  });
});

describe('scenes', () => {
  it('name every plot, by its kind when it has no title and with a number when two share one', () => {
    expect(plotNames([{ kind: 'line', title: 'Fast' }, { kind: 'line', title: '' }, { kind: 'line', title: 'Fast' }, { kind: 'background', title: ' ' }, { kind: 'line', title: '' }])).toEqual(['Fast', 'Plot', 'Fast 2', 'Background', 'Plot 2']);
  });

  it('read what a script says about its plots', () => {
    const scene = sceneOf(
      [
        'plot(close, "Line", color.red, 3, plot.style_stepline, offset = 2, show_last = 10)',
        'plot(open, "Out of sight", display = display.none)',
        'hline(100, "Level", color.blue, hline.style_dashed)',
        'plotshape(close > open, "Up", shape.triangleup, location.belowbar, color.green, text = "up", size = size.small)',
        'plotchar(close < open, "Down", "x", location.top)',
        'bgcolor(close > open ? color.new(color.green, 90) : na)',
      ].join('\n'),
    );
    const [line, hidden, level, up, down, back] = scene.plots;
    expect(line).toMatchObject({ kind: 'line', name: 'Line', style: 'stepline', width: 3, offset: 2, last: 10, hidden: false });
    expect(hidden).toMatchObject({ hidden: true });
    expect(level).toMatchObject({ kind: 'level', price: 100, dash: 'dashed' });
    expect(up).toMatchObject({ kind: 'shape', shape: 'triangleup', location: 'belowbar', text: 'up', size: 'small', char: null });
    expect(down).toMatchObject({ kind: 'shape', char: 'x', location: 'top' });
    expect(back?.kind).toBe('background');
  });

  it('put the choices of the user over those of the script', () => {
    const body = 'plot(close, "Line", color.new(color.red, 50), 3)\nplot(open, "Other")';
    const [line, other] = sceneOf(body, undefined, { Line: { color: '#00ff00', width: 1, dash: 'dotted', kind: 'area' }, Other: { hidden: true } }).plots;
    expect(line).toMatchObject({ width: 1, dash: 'dotted', style: 'area' });
    // Fifty percent opacity is the script's own choice and stays.
    expect(newestColor((line as { color: number }).color, '')).toBe('#00ff00');
    expect(((line as { color: number }).color as number) & 255).toBeGreaterThan(120);
    expect(other?.hidden).toBe(true);
  });

  it('leave out the kinds of drawings that are switched off', () => {
    const body = 'if barstate.islast\n    line.new(0, 100, 10, 101)\n    label.new(5, 100, "Here")\n    box.new(0, 101, 10, 99)\n    table.cell(table.new(position.top_right, 1, 1), 0, 0, "x")';
    const count = ({ drawings: d }: ScriptScene) => [d.lines.length, d.labels.length, d.boxes.length, d.tables.length];
    expect(count(sceneOf(body))).toEqual([1, 1, 1, 1]);
    expect(count(sceneOf(body, undefined, { $labels: { hidden: true }, $tables: { hidden: true } }))).toEqual([1, 0, 1, 0]);
  });

  it('lie behind the bars unless the script wants the front or has a pane of its own', () => {
    expect(sceneOf('plot(close)').behind).toBe(true);
    expect(sceneOf('plot(close)', 'overlay = true, behind_chart = false').behind).toBe(false);
    expect(sceneOf('plot(close)', 'overlay = false').behind).toBe(false);
  });

  it('send to the price what a script with its own pane forces there', () => {
    const scene = sceneOf('plot(ta.rsi(close, 14), "RSI")\nplot(close, "Close", force_overlay = true)\nbarcolor(color.red)', 'overlay = false');
    expect(scene.plots.map((p) => onPrice(scene, p))).toEqual([false, true, true]);
  });
});

describe('the scale', () => {
  it('holds the plots between the bars on screen, moved as they are drawn', () => {
    const scene = sceneOf('plot(bar_index, "Count", offset = 5)', 'overlay = false');
    expect(priceRange(scene, false, 10, 20)).toEqual([5, 15]);
    expect(priceRange(scene, true, 10, 20)).toBeNull();
    // Bars without the plot ask for nothing.
    expect(priceRange(scene, false, -20, 3)).toBeNull();
  });

  it('holds the levels, and the base of columns, in a pane of its own only', () => {
    expect(priceRange(sceneOf('plot(50 + bar_index)\nhline(200)', 'overlay = false'), false, 0, 10)).toEqual([50, 200]);
    expect(priceRange(sceneOf('plot(50 + bar_index)\nhline(200)'), true, 0, 10)).toEqual([50, 60]);
    expect(priceRange(sceneOf('plot(50 + bar_index, style = plot.style_columns)', 'overlay = false'), false, 0, 10)).toEqual([0, 60]);
  });

  it('leaves out what is hidden or has no colour', () => {
    expect(priceRange(sceneOf('plot(bar_index, "Count")\nplot(1000, "Far", color = na)', 'overlay = false'), false, 0, 10)).toEqual([0, 10]);
    expect(priceRange(sceneOf('plot(bar_index, "Count")', 'overlay = false', { Count: { hidden: true } }), false, 0, 10)).toBeNull();
  });

  it('holds the drawings of a pane that has nothing else', () => {
    expect(priceRange(sceneOf('if barstate.islast\n    line.new(0, 4, 10, 9)\n    box.new(0, 12, 10, 3)', 'overlay = false'), false, 0, 10)).toEqual([3, 12]);
  });
});

describe('legend and settings', () => {
  it('list the values a script shows', () => {
    const { run } = runOn(bars, 'plot(close, "Close", offset = 3)\nplot(open, "Open", display = display.pane)\nplotshape(close > open, "Up")\nplot(high, "High", display = display.data_window)');
    expect(legendSeries(run).map((s) => [s.name, s.offset])).toEqual([['Close', 3], ['High', 0]]);
    expect(legendSeries(run)[0]?.values.at(-1)).toBe(bars.at(-1)?.close);
  });

  it('start the Style tab from what the script draws', () => {
    const { run } = runOn(bars, 'plot(close, "Close", color.red, 9, plot.style_columns)\nhline(5, "Five", color.blue, hline.style_dotted)');
    expect(plotLooks(run, { Five: { width: 2 } }, ['#123456'])).toMatchObject({
      Close: { kind: 'histogram', width: 4, dash: 'solid', hidden: false },
      Five: { kind: 'line', width: 2, dash: 'dotted' },
    });
  });
});
