/**
 * Builds the coin icon sheet: `src/coins/coins.webp` (one picture with every icon) and
 * `src/coins/sheet.json` (which icon sits where), from the packages and the list pinned in
 * `coin-icons.lock.json`. Both are committed, so the app needs neither the packages nor the network.
 *
 * The list names the source of every icon by hand-checked coin name: tickers are not unique, and
 * a wrong logo is worse than the lettered mark a coin without an icon gets. After adding a
 * coin, run it with `--preview DIR` and look at the labelled sheet it writes there.
 *
 *   node scripts/coin-icons.ts [--preview DIR]
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { chromium } from '@playwright/test';

interface Lock {
  packages: Record<string, { name: string; version: string; license: string; tarball: string; integrity: string }>;
  /** Ticker → `web3icons:<token>`, `network:<chain>` (same package) or `bitgo:<file>`. */
  coins: Record<string, string>;
  /** Currency → country of its flag. */
  fiat: Record<string, string>;
  /** Countries without a currency of their own, whose flags the economic calendar shows. */
  countries: string[];
}

const ROOT = resolve(import.meta.dirname, '..');
/** Pixels of one icon: 24 CSS pixels on a 3× phone, 28 on a 2× screen with room to spare. */
const CELL = 72;
const COLUMNS = 24;

const lock = JSON.parse(readFileSync(join(ROOT, 'coin-icons.lock.json'), 'utf8')) as Lock;
const previewAt = process.argv.indexOf('--preview');
const previewDir = previewAt < 0 ? null : resolve(process.argv[previewAt + 1] ?? '.');

const temp = mkdtempSync(join(tmpdir(), 'coin-icons-'));
const dirs: Record<string, string> = {};
try {
  await Promise.all(
    Object.entries(lock.packages).map(([key, p]) => {
      const dir = join(temp, key);
      const file = `${dir}.tgz`;
      mkdirSync(dir);
      // curl, because Node's fetch ignores HTTPS_PROXY.
      execFileSync('curl', ['-fsSL', '--retry', '3', '-o', file, p.tarball]);
      const [algorithm = '', digest = ''] = p.integrity.split(/-(.*)/s);
      if (createHash(algorithm).update(readFileSync(file)).digest('base64') !== digest) throw new Error(`${p.name} ${p.version}: the download does not match its pinned hash`);
      execFileSync('tar', ['xzf', file, '-C', dir]);
      dirs[key] = join(dir, 'package');
    }),
  );

  /** The SVG in a `@web3icons/core` module, read as text: nothing downloaded is executed. */
  const fromModule = (path: string): string => {
    const literal = /=\s*'((?:[^'\\]|\\.)*)'/s.exec(readFileSync(path, 'utf8'))?.[1];
    if (literal === undefined) throw new Error(`${path}: no SVG found`);
    return literal.replace(/\\(.)/gs, (_, c: string) => (c === 'n' ? '\n' : c === 't' ? '\t' : c));
  };
  const svgOf = (source: string): string => {
    const [kind = '', name = ''] = source.split(':');
    if (kind === 'web3icons') return fromModule(join(dirs.web3icons ?? '', 'dist/svgs/tokens/background', `${name}.svg.js`));
    if (kind === 'network') return fromModule(join(dirs.web3icons ?? '', 'dist/svgs/networks/background', `${name}.svg.js`));
    if (kind === 'bitgo') return readFileSync(join(dirs.bitgo ?? '', 'svg/color', `${name}.svg`), 'utf8');
    if (kind === 'flag') return readFileSync(join(dirs.flags ?? '', 'flags', `${name}.svg`), 'utf8');
    throw new Error(`Unknown icon source ${source}`);
  };

  const coins = Object.keys(lock.coins).sort();
  const fiat = Object.keys(lock.fiat).sort();
  const flags = [...fiat.map((t) => lock.fiat[t] ?? ''), ...lock.countries];
  const icons = [...coins.map((t) => [t, lock.coins[t] ?? ''] as const), ...flags.map((c) => [c.toUpperCase(), `flag:${c}`] as const)].map(([label, source]) => ({
    label,
    source,
    url: `data:image/svg+xml;base64,${Buffer.from(svgOf(source)).toString('base64')}`,
  }));

  const browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL ?? 'chrome' });
  const page = await browser.newPage();
  const draw = async (labelled: boolean): Promise<Buffer> => {
    const data = await page.evaluate(
      async ({ icons, cell, columns, labelled }) => {
        const pitch = cell + (labelled ? 24 : 0);
        const canvas = document.createElement('canvas');
        canvas.width = columns * pitch;
        canvas.height = Math.ceil(icons.length / columns) * pitch;
        const ctx = canvas.getContext('2d');
        if (ctx === null) throw new Error('No canvas');
        ctx.imageSmoothingQuality = 'high';
        const scratch = document.createElement('canvas');
        scratch.width = scratch.height = cell;
        const probe = scratch.getContext('2d', { willReadFrequently: true });
        if (probe === null) throw new Error('No canvas');
        if (labelled) {
          ctx.fillStyle = '#101113';
          ctx.fillRect(0, 0, canvas.width, canvas.height);
        }
        await Promise.all(
          icons.map(async (icon, i) => {
            const image = new Image();
            image.src = icon.url;
            await image.decode().catch(() => {
              throw new Error(`${icon.label} (${icon.source}) does not decode`);
            });
            const x = (i % columns) * pitch;
            const y = Math.floor(i / columns) * pitch;
            ctx.save();
            ctx.beginPath();
            ctx.arc(x + cell / 2, y + cell / 2, cell / 2, 0, 2 * Math.PI);
            ctx.clip();
            // Most sources fill the whole circle. A bare logo gets a plate that it stands out from.
            probe.clearRect(0, 0, cell, cell);
            probe.drawImage(image, 0, 0, cell, cell);
            const px = probe.getImageData(0, 0, cell, cell).data;
            let inside = 0;
            let covered = 0;
            let light = 0;
            for (let row = 0; row < cell; row++) {
              for (let col = 0; col < cell; col++) {
                if (Math.hypot(col + 0.5 - cell / 2, row + 0.5 - cell / 2) > cell / 2 - 1) continue;
                const at = (row * cell + col) * 4;
                const a = (px[at + 3] ?? 0) / 255;
                inside++;
                covered += a;
                light += (a * (0.299 * (px[at] ?? 0) + 0.587 * (px[at + 1] ?? 0) + 0.114 * (px[at + 2] ?? 0))) / 255;
              }
            }
            const bare = covered / inside < 0.9;
            if (bare) {
              ctx.fillStyle = light / covered < 0.6 ? '#ffffff' : '#000000';
              ctx.fillRect(x, y, cell, cell);
            }
            const inset = covered / inside < 0.7 ? cell * 0.15 : 0;
            ctx.drawImage(image, x + inset, y + inset, cell - 2 * inset, cell - 2 * inset);
            ctx.restore();
            if (labelled) {
              ctx.fillStyle = icon.source.startsWith('web3icons') ? '#8d9299' : '#eba53a';
              ctx.font = '12px sans-serif';
              ctx.fillText(icon.label.slice(0, 11), x, y + cell + 14);
            }
          }),
        );
        return canvas.toDataURL(labelled ? 'image/png' : 'image/webp', 0.86).split(',')[1] ?? '';
      },
      { icons, cell: CELL, columns: COLUMNS, labelled },
    );
    return Buffer.from(data, 'base64');
  };
  if (previewDir !== null) {
    mkdirSync(previewDir, { recursive: true });
    writeFileSync(join(previewDir, 'coins.png'), await draw(true));
  }
  const sheet = await draw(false);
  await browser.close();

  const out = join(ROOT, 'src/coins');
  writeFileSync(join(out, 'coins.webp'), sheet);
  writeFileSync(join(out, 'sheet.json'), `${JSON.stringify({ columns: COLUMNS, coins: coins.join(' '), fiat: fiat.join(' '), flags: flags.join(' ').toUpperCase() }, null, 2)}\n`);
  console.log(`${coins.length} coins and ${flags.length} flags, ${(sheet.length / 1024).toFixed(0)} KB`);
} finally {
  rmSync(temp, { recursive: true, force: true });
}
