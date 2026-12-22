/**
 * The drawings behind the icons on the new tab page: what each tool shows, in greys. Every one
 * fills the same 300 × 178 box, and its middle is covered by the tool's icon.
 */

import type { ReactNode } from 'react';

import type { DockId } from './BottomBar.tsx';
import type { PageModule } from './pages.ts';

export type ToolId = PageModule | Exclude<DockId, 'replay' | 'trade'>;

const [DIM, MID, LIT] = ['#1b1b1b', '#2b2b2b', '#454545'];
const TEXT = { fontFamily: 'var(--font-sans)', fontWeight: 600, textAnchor: 'middle' as const, fill: '#5a5a5a' };

/** Heights that look like a market without being one: the same every time. */
const wave = (i: number, seed: number) => Math.sin(i * 0.9 + seed) * 0.5 + Math.sin(i * 0.37 + seed * 2.1) * 0.35 + Math.sin(i * 2.3 + seed) * 0.15;
const range = (n: number) => Array.from({ length: n }, (_, i) => i);
const line = (n: number, seed: number, mid: number, size: number, drift = 0) => range(n).map((i) => `${(i * 300) / (n - 1)},${(mid + drift * (i / n) - wave(i, seed) * size).toFixed(1)}`).join(' ');

const TILES = [
  [0, 0, 84, 96, DIM, 'NVDA'], [0, 100, 84, 78, MID, 'BTC'], [88, 0, 52, 40, MID, ''], [144, 0, 68, 40, DIM, ''], [216, 0, 84, 62, MID, 'AAPL'], [216, 66, 40, 50, DIM, ''], [260, 66, 40, 50, LIT, ''],
  [216, 120, 84, 58, DIM, 'ETH'], [88, 140, 60, 38, DIM, ''], [152, 140, 60, 38, MID, ''],
] as const;

const ART: Record<ToolId, ReactNode> = {
  heatmap: TILES.map(([x, y, w, h, fill, label]) => (
    <g key={`${x}-${y}`}>
      <rect x={x} y={y} width={w} height={h} rx={6} fill={fill} />
      {label !== '' && <text x={x + w / 2} y={y + h / 2 + 5} fontSize={14} {...TEXT}>{label}</text>}
    </g>
  )),
  screener: range(5).map((i) => (
    <g key={i} transform={`translate(0 ${14 + i * 34})`} opacity={1 - Math.abs(i - 2) * 0.22}>
      <circle cx={28} cy={8} r={10} fill={LIT} />
      <rect x={50} y={2} width={[52, 40, 60, 46, 36][i]} height={11} rx={5.5} fill={MID} />
      <polyline points={range(9).map((k) => `${206 + k * 9},${8 - wave(k, i * 2) * 12}`).join(' ')} fill="none" stroke={LIT} strokeWidth={2.5} strokeLinejoin="round" />
    </g>
  )),
  calendar: range(15).map((i) => {
    const [col, row] = [i % 5, Math.floor(i / 5)];
    const today = i === 6;
    return (
      <g key={i} opacity={row === 1 ? 1 : 0.5}>
        <rect x={6 + col * 59} y={-18 + row * 74} width={53} height={66} rx={9} fill={today || i === 8 ? MID : DIM} />
        <text x={32.5 + col * 59} y={21 + row * 74} fontSize={21} {...TEXT} {...(today || i === 8 ? { fill: '#8a8a8a' } : {})}>
          {i + 9}
        </text>
      </g>
    );
  }),
  seasonals: range(60).map((i) => {
    const [col, row] = [i % 12, Math.floor(i / 12)];
    return <rect key={i} x={3 + col * 24.8} y={4 + row * 35} width={21.8} height={31} rx={4} fill={[DIM, DIM, MID, MID, LIT][Math.floor((wave(i, 3) + 1) * 2.49)] ?? DIM} />;
  }),
  fundamentals: (
    <>
      {range(9).map((i) => (
        <g key={i}>
          <rect x={10 + i * 33} y={150 - i * 12} width={12} height={60 + i * 12} rx={2} fill={MID} />
          <rect x={24 + i * 33} y={164 - i * 7} width={12} height={60 + i * 7} rx={2} fill={DIM} />
        </g>
      ))}
      <polyline points="16,122 49,114 82,98 115,92 148,72 181,66 214,44 247,40 280,20" fill="none" stroke={LIT} strokeWidth={3} strokeLinejoin="round" />
    </>
  ),
  orderflow: range(8).map((i) => {
    const [sell, buy] = [24 + ((i * 37) % 60), 24 + ((i * 53) % 68)];
    return (
      <g key={i} transform={`translate(0 ${4 + i * 22})`}>
        <rect x={146 - sell - 46} y={0} width={sell} height={17} rx={3} fill={i === 2 ? LIT : MID} />
        <rect x={200} y={0} width={buy} height={17} rx={3} fill={i === 5 ? LIT : DIM} />
        <text x={20} y={13} fontSize={11} {...TEXT}>{sell * 3}</text>
        <text x={282} y={13} fontSize={11} {...TEXT}>{buy * 3}</text>
      </g>
    );
  }),
  risk: (
    <>
      {range(29).map((i) => {
        const h = 150 * Math.exp(-(((i - 15) / 6.4) ** 2));
        return <rect key={i} x={4 + i * 10.2} y={170 - h} width={8} height={h + 10} rx={2} fill={i < 8 ? LIT : i % 2 === 0 ? DIM : MID} />;
      })}
      <path d="M85 0V178" stroke={LIT} strokeWidth={2} strokeDasharray="5 5" />
    </>
  ),
  alerts: (
    <>
      <polyline points={line(26, 1.2, 104, 46, -28)} fill="none" stroke={MID} strokeWidth={3} strokeLinejoin="round" />
      <path d="M0 52H300" stroke={LIT} strokeWidth={2} strokeDasharray="6 6" />
      {[62, 88, 114].map((r) => (
        <circle key={r} cx={150} cy={89} r={r} fill="none" stroke={MID} strokeWidth={2} opacity={1.2 - r / 110} />
      ))}
    </>
  ),
  sessions: (
    <>
      <rect x={0} y={0} width={86} height={178} fill={DIM} />
      <rect x={104} y={0} width={92} height={178} fill={MID} opacity={0.6} />
      <rect x={214} y={0} width={86} height={178} fill={DIM} />
      {range(30).map((i) => {
        const at = 92 - wave(i, 5) * 44;
        return (
          <g key={i} fill={i % 3 === 0 ? MID : LIT}>
            <rect x={5 + i * 10} y={at - 14} width={1.5} height={34} />
            <rect x={3 + i * 10} y={at - 7} width={5.5} height={18} rx={1} />
          </g>
        );
      })}
    </>
  ),
  collab: (
    <>
      <path d="M36 40C90 10 100 150 262 130M36 40C120 60 180 30 262 130M52 146C110 120 200 60 254 40" fill="none" stroke={MID} strokeWidth={2.5} />
      {[[36, 40], [52, 146], [254, 40], [262, 130]].map(([x, y], i) => (
        <g key={i}>
          <circle cx={x} cy={y} r={22} fill={i % 2 === 0 ? MID : DIM} />
          <circle cx={x} cy={(y ?? 0) - 5} r={6.5} fill={LIT} />
          <path d={`M${(x ?? 0) - 11} ${(y ?? 0) + 14}a11 9 0 0 1 22 0`} fill={LIT} />
        </g>
      ))}
    </>
  ),
  social: range(4).map((i) => (
    <g key={i} transform={`translate(0 ${10 + i * 43})`} opacity={1 - i * 0.18}>
      <text x={22} y={20} fontSize={16} {...TEXT}>{i + 1}</text>
      <circle cx={54} cy={14} r={13} fill={LIT} />
      <rect x={78} y={3} width={70} height={9} rx={4.5} fill={MID} />
      <rect x={78} y={18} width={44} height={7} rx={3.5} fill={DIM} />
      <rect x={206} y={7} width={[82, 64, 50, 34][i]} height={14} rx={3} fill={MID} />
    </g>
  )),
  market: range(10).map((i) => {
    const [col, row] = [i % 5, Math.floor(i / 5)];
    return (
      <g key={i} transform={`translate(${6 + col * 60} ${8 + row * 86})`}>
        <rect width={52} height={76} rx={9} fill={(col + row) % 2 === 0 ? DIM : MID} />
        <polyline points={range(6).map((k) => `${9 + k * 7},${30 - wave(k, i) * 13}`).join(' ')} fill="none" stroke={LIT} strokeWidth={2.5} strokeLinejoin="round" />
        <rect x={9} y={55} width={24} height={7} rx={3.5} fill={LIT} />
      </g>
    );
  }),
  workspace: (
    <>
      {[70, 104, 138, 172].map((r) => (
        <circle key={r} cx={150} cy={89} r={r} fill="none" stroke={r === 104 ? LIT : MID} strokeWidth={2} strokeDasharray="3 9" />
      ))}
      <rect x={18} y={60} width={58} height={40} rx={5} fill={MID} />
      <rect x={34} y={104} width={26} height={5} rx={2.5} fill={MID} />
      <rect x={236} y={56} width={30} height={56} rx={6} fill={MID} />
    </>
  ),
  scripts: (
    <>
      {[[0, 74, LIT], [0, 118, MID], [22, 86, MID], [22, 58, LIT], [44, 96, MID], [22, 40, MID], [0, 66, LIT]].map(([indent, width, fill], i) => (
        <g key={i}>
          <rect x={10} y={11 + i * 24} width={10} height={7} rx={3.5} fill={DIM} />
          <rect x={34 + Number(indent)} y={10 + i * 24} width={width} height={9} rx={4.5} fill={String(fill)} />
          {i % 2 === 1 && <rect x={42 + Number(indent) + Number(width)} y={10 + i * 24} width={34} height={9} rx={4.5} fill={DIM} />}
        </g>
      ))}
      <polyline points={range(14).map((k) => `${196 + k * 8},${88 - wave(k, 3.2) * 34 - k * 2}`).join(' ')} fill="none" stroke={LIT} strokeWidth={3} strokeLinejoin="round" />
    </>
  ),
  tester: (
    <>
      <path d={`M0 178L${line(40, 2.4, 128, 22, -96).replaceAll(' ', 'L')}L300 178Z`} fill={DIM} />
      <polyline points={line(40, 2.4, 128, 22, -96)} fill="none" stroke={LIT} strokeWidth={3} strokeLinejoin="round" />
      {range(20).map((i) => {
        const h = 6 + Math.abs(wave(i, 7)) * 26;
        return <rect key={i} x={4 + i * 15} y={178 - h} width={9} height={h} rx={2} fill={MID} />;
      })}
    </>
  ),
  agent: (
    <>
      <path d="M58 40H242M58 89H242M58 138H242M58 40V138M242 40V138" stroke={MID} strokeWidth={2.5} fill="none" />
      {[[58, 40], [58, 89], [58, 138], [150, 40], [150, 138], [242, 40], [242, 89], [242, 138]].map(([x, y], i) => (
        <g key={i}>
          <rect x={(x ?? 0) - 34} y={(y ?? 0) - 15} width={68} height={30} rx={8} fill={i % 3 === 0 ? MID : DIM} />
          <rect x={(x ?? 0) - 22} y={(y ?? 0) - 4} width={[44, 30, 38][i % 3]} height={8} rx={4} fill={LIT} />
        </g>
      ))}
    </>
  ),
};

export function ToolArt({ id }: { id: ToolId }) {
  return (
    <svg viewBox="0 0 300 178" preserveAspectRatio="xMidYMid slice" className="absolute inset-0 size-full" aria-hidden="true">
      {ART[id]}
    </svg>
  );
}
