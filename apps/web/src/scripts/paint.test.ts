import { beforeAll, describe, expect, it } from 'vitest';

import type { Ctx, Frame } from './canvas.ts';
import { SAMPLES } from './model.ts';
import { paintDrawings, paintTables, type Tip } from './paintDrawings.ts';
import { paintBars, paintBehind, paintPlots } from './paintPlots.ts';
import { scriptScene, type ScriptScene } from './scene.ts';
import { MINUTE, START, loadCore, runOn, waves } from './testing.ts';

beforeAll(loadCore);

const bars = waves(120);

/** Calls and settings a canvas got, in order. */
type Step = [name: string, ...args: unknown[]];

/** A frame of 600 by 400 pixels with the bars `first..first + 60`, prices 80 to 120, and what is painted in it. */
function frame(first = 60): { f: Frame; steps: Step[]; of: (name: string) => Step[] } {
  const steps: Step[] = [];
  const gradient = { addColorStop: (...args: unknown[]) => steps.push(['addColorStop', ...args]) };
  const ctx = new Proxy({} as Record<string, unknown>, {
    get: (kept, name: string) =>
      name in kept
        ? kept[name]
        : (...args: unknown[]) => {
            for (const arg of args) if (typeof arg === 'number' && !Number.isFinite(arg)) throw new Error(`${name}(${args.join(', ')})`);
            steps.push([name, ...args]);
            return name === 'createLinearGradient' ? gradient : name === 'measureText' ? { width: 10 } : undefined;
          },
    set: (kept, name: string, value) => {
      kept[name] = value;
      steps.push([`${name}=`, value]);
      return true;
    },
  }) as unknown as Ctx;
  const f: Frame = {
    ctx,
    width: 600,
    height: 400,
    ratio: 1,
    x: (bar) => (bar - first) * 10 + 5,
    y: (price) => (120 - price) * 10,
    barAt: (time) => (time - START) / MINUTE,
    bar: (i) => bars[i] ?? null,
    spacing: 10,
    first: first - 1,
    last: first + 61,
  };
  return { f, steps, of: (name) => steps.filter(([n]) => n === name) };
}

function sceneOf(body: string, options?: string): ScriptScene {
  const { run, info } = runOn(bars, body, options);
  expect(run.error).toBeNull();
  return scriptScene(run, START, info, {});
}

describe('painting', () => {
  it('paints the examples with finite numbers only, wherever the chart is', () => {
    for (const { name, source } of SAMPLES) {
      const [, , ...body] = source.split('\n');
      const scene = sceneOf(body.join('\n'), /overlay = true/.test(source) ? 'overlay = true' : 'overlay = false');
      let painted = 0;
      for (const first of [-40, 60, 110, 500]) {
        const { f, steps } = frame(first);
        const tips: Tip[] = [];
        for (const price of [true, false]) {
          paintBehind(scene, price, f);
          paintPlots(scene, price, f);
          paintDrawings(scene, price, f, tips);
          paintTables(scene, price, f, tips);
        }
        paintBars(scene, f, 'candle');
        painted += steps.length;
      }
      expect(painted, name).toBeGreaterThan(100);
    }
  });

  it('puts every plot of a pane where it belongs and nowhere else', () => {
    const scene = sceneOf('plot(50, "Own")\nplot(close, "Price", force_overlay = true)\nbgcolor(color.red)', 'overlay = false');
    const [own, price] = [frame(), frame()];
    paintBehind(scene, false, own.f);
    paintBehind(scene, true, price.f);
    expect(own.of('fillRect').length).toBeGreaterThan(0);
    expect(price.steps).toEqual([]);
    paintPlots(scene, true, price.f);
    expect(price.of('stroke').length).toBeGreaterThan(0);
  });

  it('draws lines, boxes and labels at their bars and prices, and keeps tooltips at hand', () => {
    const scene = sceneOf('if barstate.islast\n    line.new(70, 100, 80, 110, color = color.red)\n    box.new(90, 110, 100, 100, bgcolor = color.blue)\n    label.new(105, 105, "Here", tooltip = "Why")');
    const { f, of } = frame();
    const tips: Tip[] = [];
    paintDrawings(scene, true, f, tips);
    // Bar 70 is the tenth on screen, price 100 stands 200 pixels down.
    expect(of('moveTo')).toContainEqual(['moveTo', 105, 200]);
    expect(of('lineTo')).toContainEqual(['lineTo', 205, 100]);
    expect(of('fillRect')).toContainEqual(['fillRect', 305, 100, 100, 100]);
    expect(tips).toHaveLength(1);
    expect(tips[0]?.text).toBe('Why');
    expect(tips[0]?.x).toBeLessThan(455);
    expect((tips[0]?.x ?? 0) + (tips[0]?.width ?? 0)).toBeGreaterThan(455);
  });

  it('draws the lines first and the labels last', () => {
    const scene = sceneOf('if barstate.islast\n    label.new(80, 105, "L", color = #111111)\n    box.new(70, 110, 100, 100, bgcolor = #222222, border_color = na)\n    line.new(70, 100, 80, 110, color = #333333)');
    const { f, steps } = frame();
    paintDrawings(scene, true, f, []);
    const at = (color: string) => steps.findIndex(([, value]) => value === color);
    expect(at('#333333ff')).toBeGreaterThanOrEqual(0);
    expect(at('#333333ff')).toBeLessThan(at('#222222ff'));
    expect(at('#222222ff')).toBeLessThan(at('#111111ff'));
  });

  it('shows one table a corner, the newest one', () => {
    const scene = sceneOf('if barstate.islast\n    table.cell(table.new(position.top_right, 1, 1), 0, 0, "Old", text_color = color.white)\n    table.cell(table.new(position.top_right, 1, 1), 0, 0, "New", text_color = color.white)\n    table.cell(table.new(position.bottom_left, 1, 1), 0, 0, "Other", text_color = color.white)');
    const { f, of } = frame();
    paintTables(scene, true, f, []);
    expect(of('fillText').map(([, text]) => text)).toEqual(['New', 'Other']);
  });

  it('lays a table out once, whatever is painted how often', () => {
    const scene = sceneOf('if barstate.islast\n    t = table.new(position.top_right, 100, 100)\n    for c = 0 to 99\n        for r = 0 to 99\n            table.cell(t, c, r, "x", text_color = color.white, bgcolor = color.blue)\n    for c = 0 to 48\n        for r = 0 to 48\n            table.merge_cells(t, c * 2, r * 2, c * 2 + 1, r * 2 + 1)');
    const { f, of } = frame();
    paintTables(scene, true, f, []);
    // Only what is on the canvas of 600 by 400 pixels, not ten thousand cells.
    expect(of('fillText').length).toBeGreaterThan(100);
    expect(of('fillText').length).toBeLessThan(2_000);
    const started = performance.now();
    for (let i = 0; i < 5; i++) paintTables(scene, true, frame().f, []);
    expect(performance.now() - started).toBeLessThan(300);
  });

  it('gives a merged cell the room of those it covers', () => {
    const scene = sceneOf('if barstate.islast\n    t = table.new(position.top_left, 2, 2)\n    table.cell(t, 0, 0, "Head", text_color = color.white, bgcolor = #111111)\n    table.cell(t, 1, 0, "Gone", text_color = color.white)\n    table.cell(t, 0, 1, "a", width = 10, height = 5, text_color = color.white)\n    table.cell(t, 1, 1, "b", width = 10, height = 5, text_color = color.white)\n    table.merge_cells(t, 0, 0, 1, 0)');
    const { f, of } = frame();
    paintTables(scene, true, f, []);
    expect(of('fillText').map(([, text]) => text)).toEqual(['Head', 'a', 'b']);
    // Two columns of a tenth of 600 pixels, from the margin on.
    expect(of('fillRect')).toContainEqual(['fillRect', 8, 8, 120, expect.any(Number)]);
  });

  it('colours the bars the script gives a colour', () => {
    const scene = sceneOf('barcolor(bar_index == 80 ? #123456 : na)');
    const { f, of } = frame();
    paintBars(scene, f, 'candle');
    expect(new Set(of('fillStyle=').map(([, color]) => color))).toEqual(new Set(['#123456ff']));
    // Bar 80 stands between the pixels 200 and 210, its high and low where the chart has them.
    const rects = of('fillRect') as [string, number, number, number, number][];
    expect(rects.length).toBeGreaterThan(0);
    expect(rects.every(([, x, , width]) => x >= 200 && x + width <= 210)).toBe(true);
    const { high = 0, low = 0 } = bars[80] ?? {};
    expect(Math.min(...rects.map(([, , y]) => y))).toBeCloseTo(f.y(high), -0.5);
    expect(Math.max(...rects.map(([, , y, , height]) => y + height))).toBeCloseTo(f.y(low), -0.5);
  });
});
