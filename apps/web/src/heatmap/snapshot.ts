/** The heatmap as a picture to keep or share: its title, the map, the colour scale and where the figures come from. */

import { CANVAS_SANS, PALETTE } from '../ui/palette.ts';
import { MAP_COLORS } from './paint.ts';
import { HEAT, stepLabel, type Steps } from './scale.ts';

const HEADER = 60;
const FOOTER = 44;

export async function composeHeatmap(map: HTMLCanvasElement, ratio: number, title: string, details: string, source: string, steps: Steps): Promise<Blob> {
  await document.fonts.load(`600 20px ${CANVAS_SANS}`);
  const out = document.createElement('canvas');
  out.width = map.width;
  out.height = map.height + (HEADER + FOOTER) * ratio;
  const ctx = out.getContext('2d');
  if (ctx === null) throw new Error('this browser cannot draw the picture');
  ctx.fillStyle = MAP_COLORS.ground;
  ctx.fillRect(0, 0, out.width, out.height);
  ctx.drawImage(map, 0, HEADER * ratio);
  ctx.scale(ratio, ratio);
  const width = out.width / ratio;
  const height = out.height / ratio;
  ctx.textBaseline = 'middle';
  ctx.fillStyle = PALETTE.ink;
  ctx.font = `600 20px ${CANVAS_SANS}`;
  ctx.fillText(title, 14, HEADER / 2 + 1);
  const end = 14 + ctx.measureText(title).width;
  ctx.fillStyle = PALETTE.muted;
  ctx.font = `400 14px ${CANVAS_SANS}`;
  ctx.fillText(details, end + 14, HEADER / 2 + 2);
  const cell = 52;
  HEAT.forEach((color, i) => {
    const at = i - 3;
    ctx.fillStyle = color;
    ctx.fillRect(14 + i * cell, height - 14, cell - 2, 5);
    ctx.fillStyle = PALETTE.ink;
    ctx.font = `400 12px ${CANVAS_SANS}`;
    ctx.textAlign = 'center';
    ctx.fillText(stepLabel(at === 0 ? 0 : (steps[Math.abs(at) - 1] ?? 0) * Math.sign(at)), 14 + i * cell + cell / 2 - 1, height - 26);
  });
  ctx.textAlign = 'right';
  ctx.fillStyle = PALETTE.muted;
  ctx.fillText(source, width - 14, height - 18);
  return new Promise((resolve, reject) => out.toBlob((blob) => (blob === null ? reject(new Error('the picture could not be written')) : resolve(blob)), 'image/png'));
}
