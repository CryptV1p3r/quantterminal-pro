import { useEffect, useRef, useState } from 'react';

import { logos } from './logos.ts';
import type { Tile } from './model.ts';

/** A tile's logo outside the map: the same round picture, or its first letters. */
export function TileMark({ tile, size }: { tile: Pick<Tile, 'image' | 'instrument' | 'label'>; size: number }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const [drawn, setDrawn] = useState(false);
  useEffect(() => {
    const draw = () => {
      const canvas = ref.current;
      const px = Math.round(size * window.devicePixelRatio);
      const picture = logos.get(tile.image, tile.instrument, px);
      const ctx = canvas?.getContext('2d') ?? null;
      setDrawn(picture !== null && ctx !== null);
      if (canvas === null || ctx === null || picture === null) return;
      canvas.width = px;
      canvas.height = px;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(picture, 0, 0, px, px);
    };
    draw();
    return logos.onReady(draw);
  }, [tile.image, tile.instrument, size]);
  return (
    <span className="relative grid shrink-0 place-items-center overflow-hidden rounded-full bg-panel-hover text-ink-muted" style={{ width: size, height: size, fontSize: size * 0.36 }} aria-hidden="true">
      {!drawn && tile.label.slice(0, 2)}
      <canvas ref={ref} className="absolute inset-0 size-full" hidden={!drawn} />
    </span>
  );
}
