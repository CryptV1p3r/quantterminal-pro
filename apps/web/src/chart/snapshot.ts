/** The chart as a picture: what is on screen under a line that says what it is. */

import { CANVAS_SANS, neutralsOn } from '../ui/palette.ts';

export interface SnapshotLabel {
  symbol: string;
  venue: string;
  timeframe: string;
  /** `O 86,900.10  H …`. */
  values: string;
  /** Indicators on the chart. */
  indicators: string;
  time: string;
}

/** `chart` (device pixels) with its header, as a PNG. */
export async function composeSnapshot(chart: HTMLCanvasElement, label: SnapshotLabel, background: string): Promise<Blob> {
  await document.fonts.load(`600 15px ${CANVAS_SANS}`);
  const scale = Math.max(1, Math.round(chart.width / Math.max(1, chart.clientWidth || chart.width / window.devicePixelRatio)));
  const header = (label.indicators === '' ? 44 : 62) * scale;
  const canvas = document.createElement('canvas');
  canvas.width = chart.width;
  canvas.height = chart.height + header;
  const ctx = canvas.getContext('2d');
  if (ctx === null) throw new Error('this browser cannot draw the picture');
  ctx.fillStyle = background;
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(chart, 0, header);
  const text = (value: string, x: number, y: number, size: number, color: string, weight = 400) => {
    ctx.font = `${weight} ${size * scale}px ${CANVAS_SANS}`;
    ctx.fillStyle = color;
    ctx.fillText(value, x, y * scale);
    return x + ctx.measureText(value).width;
  };
  const { ink, muted } = neutralsOn(background);
  ctx.textBaseline = 'alphabetic';
  const left = 16 * scale;
  const gap = 10 * scale;
  let x = text(label.symbol, left, 28, 16, ink, 600);
  x = text(`${label.timeframe}, ${label.venue}`, x + gap, 28, 13, muted);
  text(label.values, x + gap * 1.6, 28, 13, ink);
  if (label.indicators !== '') text(label.indicators, left, 48, 12, muted);
  ctx.textAlign = 'right';
  text(label.time, canvas.width - left, 28, 12, muted);
  return new Promise((resolve, reject) => canvas.toBlob((blob) => (blob === null ? reject(new Error('the picture could not be written')) : resolve(blob)), 'image/png'));
}
