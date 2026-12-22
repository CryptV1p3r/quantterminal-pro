/**
 * The touch-first workstation for phones and small tablets. It runs the same Rust/WASM core
 * and browser lake as the desktop layout:
 *
 * * **Charts**: a swipeable deck of full-width charts (one per series, scroll-snapped; the card
 *   on screen and its neighbours read their bars from the lake),
 *   with Rust/WASM indicators toggled by chips and the workspace's drawings. A swipe on a card's
 *   title strip (or a tap on the dots) changes card; on the chart itself a drag pans and a
 *   pinch zooms, as on any chart;
 * * **Strategy**: a CodeMirror editor (JSON, TypeScript or Python, highlighted), the compiled
 *   strategy's parameters as sliders, and backtests run on the device in the strategy worker;
 * * **Alerts**: Web Push from the OMS's smart alerts.
 */

import type { IndicatorSpec } from '@quantterminal/quant-wasm';
import type { StrategyBacktest, StrategySample, StrategySpec } from '@quantterminal/quant-wasm/strategy';
import type { NormalizedBar } from '@quantterminal/sdk';
import { Bell, ChartCandlestick, FlaskConical } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react';

import { pushSupported, subscribeToPush } from '../alerts/smartAlerts.ts';
import { ChartPane } from '../chart/ChartPane.tsx';
import { PairMark } from '../coins/PairMark.tsx';
import { isStored, type CatalogSeries } from '../data/lakeSeries.ts';
import type { Drawing } from '../drawings/model.ts';
import type { ChartIndicator } from '../indicators/instance.ts';
import { toBarArrays } from '../indicators/series.ts';
import { venueLabel } from '../live/markets.ts';
import { OmsSignInForm } from '../oms/SignInForm.tsx';
import { useOms } from '../oms/session.tsx';
import { TesterClient } from '../tester/client.ts';
import { specToSource } from '../tester/codegen.ts';
import type { Compiled, StrategyLanguage } from '../tester/protocol.ts';
import { periodsPerYear } from '../tester/StrategyTester.tsx';
import { LineChart } from '../ui/charts.tsx';
import { formatNumber, formatPercent } from '../ui/format.ts';
import { input } from '../ui/panelStyles.ts';
import { BrandMark } from '../shell/icons.tsx';
import { instrumentOf, summaryOf } from '../workspace/catalog.ts';
import { CodeEditor } from './CodeEditor.tsx';

interface MobileWorkstationProps {
  series: readonly CatalogSeries[];
  /** Tells the app which series' bars the deck shows, so it reads them from the lake. */
  onNeed: (keys: readonly string[]) => void;
  catalog: readonly IndicatorSpec[] | null;
  indicatorsFor: (bars: readonly NormalizedBar[], ids: readonly string[]) => ChartIndicator[];
  drawings: readonly Drawing[];
  onFile: (event: ChangeEvent<HTMLInputElement>) => void;
  status: string;
  offline: boolean;
}

type Tab = 'charts' | 'strategy' | 'alerts';

/** Indicators offered as one-tap chips (any catalog id works; these are the common ones). */
const CHIPS: Record<string, string> = { ema: 'EMA', sma: 'SMA', bbands: 'Bollinger', rsi: 'RSI', macd: 'MACD', vwap: 'VWAP', atr: 'ATR' };
const MAX_CARDS = 16;
const big = 'min-h-10 rounded-lg px-3 text-sm font-medium disabled:opacity-40';
const quiet = `${big} bg-panel-raised text-ink-muted active:bg-panel-hover`;
const chosen = `${big} bg-edge-strong text-ink`;
const primary = `${big} bg-ink text-canvas active:bg-ink/85`;

export function MobileWorkstation({ series, onNeed, catalog, indicatorsFor, drawings, onFile, status, offline }: MobileWorkstationProps) {
  const [tab, setTab] = useState<Tab>('charts');
  const [card, setCard] = useState(0);
  const [chips, setChips] = useState<string[]>(['ema']);
  const deck = useRef<HTMLDivElement>(null);
  const cards = series.slice(0, MAX_CARDS);
  const isNear = (i: number) => Math.abs(i - card) <= 1; // only nearby cards keep a live chart
  const near = cards.filter((_, i) => isNear(i)).map((s) => s.key);
  const nearKey = JSON.stringify(near);
  useEffect(() => onNeed(JSON.parse(nearKey) as string[]), [onNeed, nearKey]);
  const current = cards[Math.min(card, cards.length - 1)];
  const known = useMemo(() => new Set((catalog ?? []).map((s) => s.id)), [catalog]);
  const chipIds = Object.keys(CHIPS).filter((id) => known.has(id));

  function onScroll() {
    const el = deck.current;
    if (el === null || el.clientWidth === 0) return;
    setCard(Math.round(el.scrollLeft / el.clientWidth));
  }

  function goTo(index: number) {
    const el = deck.current;
    if (el === null) return;
    el.scrollTo({ left: index * el.clientWidth, behavior: 'smooth' });
  }

  return (
    <div data-testid="mobile-workstation" className="flex h-full flex-col bg-canvas text-ink" style={{ paddingTop: 'env(safe-area-inset-top)' }}>
      <header className="flex items-center gap-2 px-3 py-2 text-sm">
        <BrandMark className="size-[18px] shrink-0 text-ink" />
        <span className="font-semibold">QuantTerminal</span>
        <span data-testid="mobile-status" className="min-w-0 flex-1 truncate text-xs text-ink-muted">
          {status}
        </span>
        {offline && (
          <span data-testid="mobile-offline" className="rounded bg-down/20 px-1.5 text-xs text-down">
            offline
          </span>
        )}
        <label className={`${quiet} flex cursor-pointer items-center`}>
          Open
          <input data-testid="file-input" type="file" accept="application/json,.json" className="hidden" onChange={onFile} />
        </label>
      </header>

      <main className="min-h-0 flex-1">
        {tab === 'charts' && (
          <div className="flex h-full flex-col">
            {cards.length === 0 ? (
              <div className="flex flex-1 items-center justify-center p-6 text-center text-sm text-ink-muted">Open a JSON array of NormalizedBar rows to chart it. Bars stay in this phone's lake.</div>
            ) : (
              <div
                ref={deck}
                data-testid="mobile-deck"
                data-card={card}
                onScroll={onScroll}
                className="flex min-h-0 flex-1 snap-x snap-mandatory overflow-x-auto overflow-y-hidden"
                style={{ scrollbarWidth: 'none', overscrollBehaviorX: 'contain' }}
              >
                {cards.map((s, i) => {
                  const summary = summaryOf(s);
                  const instrument = summary === null ? null : instrumentOf(summary);
                  const change = summary !== null && summary.firstOpen !== 0 ? summary.lastClose / summary.firstOpen - 1 : null;
                  return (
                    <section key={s.key} data-testid="mobile-card" data-key={s.key} className="flex h-full w-full shrink-0 snap-center snap-always flex-col">
                      <div data-testid="mobile-card-header" className="flex min-h-13 items-center gap-3 px-3">
                        {instrument !== null && <PairMark instrument={instrument} size={30} />}
                        <span className="flex min-w-0 flex-1 flex-col">
                          <span className="truncate text-[15px] leading-tight font-semibold">{summary?.symbol ?? s.key}</span>
                          <span className="truncate text-xs text-ink-muted">{summary === null ? '' : `${venueLabel(summary.venue)}, ${summary.timeframe}`}</span>
                        </span>
                        <span className="flex flex-col items-end tabular-nums">
                          <span className="text-[15px] leading-tight font-medium">{formatNumber(summary?.lastClose, 2)}</span>
                          <span className={`text-xs ${change !== null && change < 0 ? 'text-down' : 'text-up'}`}>{formatPercent(change, 2, true)}</span>
                        </span>
                      </div>
                      <div className="min-h-0 flex-1">
                        {isNear(i) && s.bars === null && (
                          <div data-testid="mobile-loading" className="flex h-full items-center justify-center p-6 text-center text-sm text-ink-muted">
                            {isStored(s) && s.error !== null ? `The saved bars could not be read: ${s.error}` : 'Loading bars…'}
                          </div>
                        )}
                        {isNear(i) && s.bars !== null && (
                          <ChartPane
                            paneId={`m${i}`}
                            instrument={instrument}
                            bars={s.bars}
                            dataKey={s.key}
                            indicators={catalog === null ? [] : indicatorsFor(s.bars, chips)}
                            drawings={drawings.filter((d) => d.instrument === instrument && d.room === undefined)}
                          />
                        )}
                      </div>
                    </section>
                  );
                })}
              </div>
            )}
            <div className="flex items-center justify-center gap-1.5 py-1" data-testid="mobile-dots">
              {cards.map((s, i) => (
                <button
                  key={s.key}
                  type="button"
                  aria-label={`Chart ${i + 1}: ${s.key}`}
                  className={`h-1.5 rounded-full ${i === card ? 'w-5 bg-ink' : 'w-1.5 bg-edge-strong'}`}
                  onClick={() => goTo(i)}
                />
              ))}
            </div>
            <div className="flex gap-1.5 overflow-x-auto px-3 pb-2" data-testid="mobile-chips">
              {chipIds.map((id) => {
                const on = chips.includes(id);
                return (
                  <button
                    key={id}
                    type="button"
                    data-testid={`chip-${id}`}
                    aria-pressed={on}
                    className={`${on ? chosen : quiet} shrink-0`}
                    onClick={() => setChips(on ? chips.filter((c) => c !== id) : [...chips, id])}
                  >
                    {CHIPS[id]}
                  </button>
                );
              })}
            </div>
          </div>
        )}
        {tab === 'strategy' && <MobileStrategy bars={current?.bars ?? null} label={current?.key ?? null} />}
        {tab === 'alerts' && <MobileAlerts />}
      </main>

      <nav className="grid grid-cols-3 bg-panel" style={{ paddingBottom: 'env(safe-area-inset-bottom)' }} aria-label="Workstation">
        {(
          [
            ['charts', 'Charts', ChartCandlestick],
            ['strategy', 'Strategy', FlaskConical],
            ['alerts', 'Alerts', Bell],
          ] as const
        ).map(([id, label, Icon]) => (
          <button
            key={id}
            type="button"
            data-testid={`mobile-tab-${id}`}
            aria-pressed={tab === id}
            className={`flex min-h-14 flex-col items-center justify-center gap-1 text-xs ${tab === id ? 'text-ink' : 'text-ink-faint'}`}
            onClick={() => setTab(id)}
          >
            <Icon className="size-5" />
            {label}
          </button>
        ))}
      </nav>
    </div>
  );
}

function sourceFor(spec: StrategySpec, language: StrategyLanguage): string {
  return language === 'json' ? `${JSON.stringify(spec, null, 2)}\n` : specToSource(spec, language);
}

/** The strategy editor and on-device backtests of the current deck card. */
function MobileStrategy({ bars, label }: { bars: readonly NormalizedBar[] | null; label: string | null }) {
  const client = useMemo(() => new TesterClient(), []);
  useEffect(() => () => client.terminate(), [client]);
  const [samples, setSamples] = useState<StrategySample[]>([]);
  const [sampleId, setSampleId] = useState('ema_cross');
  const [language, setLanguage] = useState<StrategyLanguage>('json');
  const [source, setSource] = useState('');
  const [compiled, setCompiled] = useState<Compiled | null>(null);
  const [params, setParams] = useState<Record<string, number>>({});
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<StrategyBacktest | null>(null);

  useEffect(() => {
    client.request('samples', {}).then(setSamples, (e: unknown) => setError(String(e)));
  }, [client]);
  useEffect(() => {
    const sample = samples.find((s) => s.id === sampleId);
    if (sample !== undefined) setSource(sourceFor(sample.spec, language));
    // Switching language rewrites the sample in it; edits stay until then.
  }, [samples, sampleId, language]);

  useEffect(() => {
    if (source === '') return undefined;
    let live = true;
    const timer = setTimeout(
      () => {
        client.request('compile', { language, source }).then(
          (out) => {
            if (!live) return;
            setCompiled(out);
            setError(null);
            setParams(Object.fromEntries(Object.entries(out.spec.params ?? {}).map(([k, p]) => [k, p.default])));
          },
          (e: unknown) => {
            if (!live) return;
            setCompiled(null);
            setError(e instanceof Error ? e.message : String(e));
          },
        );
      },
      language === 'python' ? 500 : 250,
    );
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [client, language, source]);

  async function run() {
    if (compiled === null || bars === null || bars.length < 2) return;
    setBusy(true);
    setError(null);
    try {
      const defs = compiled.spec.params ?? {};
      const spec: StrategySpec = {
        ...compiled.spec,
        params: Object.fromEntries(Object.entries(defs).map(([k, p]) => [k, { ...p, default: params[k] ?? p.default }])),
      };
      const out = await client.request('backtest', {
        spec,
        bars: toBarArrays(bars),
        config: { initial_equity: 100_000, periods_per_year: periodsPerYear(bars), costs: { fee_rate: 0.0005, spread_bps: 2, slippage_bps: 1 } },
        mode: 'bars',
      });
      setResult(out);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  const m = result?.metrics;
  return (
    <div className="flex h-full flex-col gap-2 overflow-y-auto p-3 text-sm" data-testid="mobile-strategy">
      <div className="flex gap-1.5">
        <select aria-label="Sample" className={`${input} min-h-10 flex-1`} value={sampleId} onChange={(e) => setSampleId(e.target.value)}>
          {samples.map((s) => (
            <option key={s.id} value={s.id}>
              {s.spec.name}
            </option>
          ))}
        </select>
        {(['json', 'typescript', 'python'] as const).map((l) => (
          <button key={l} type="button" data-testid={`mobile-lang-${l}`} aria-pressed={language === l} className={language === l ? chosen : quiet} onClick={() => setLanguage(l)}>
            {l === 'json' ? 'JSON' : l === 'typescript' ? 'TS' : 'Py'}
          </button>
        ))}
      </div>
      <div className="h-64 shrink-0">
        <CodeEditor value={source} language={language} onChange={setSource} testId="mobile-editor" />
      </div>
      {error !== null && (
        <span data-testid="mobile-strategy-error" className="text-down">
          {error}
        </span>
      )}
      {compiled !== null && (
        <div className="flex flex-col gap-1" data-testid="mobile-params">
          <span className="text-xs text-ink-muted">
            {compiled.spec.name} <span className="font-mono text-ink-faint">{compiled.info.strategy_hash.slice(0, 12)}</span>
          </span>
          {Object.entries(compiled.spec.params ?? {}).map(([name, def]) => (
            <label key={name} className="flex items-center gap-2">
              <span className="w-24 truncate">{name}</span>
              <input
                type="range"
                data-testid={`param-${name}`}
                className="h-8 flex-1 accent-ink"
                min={def.min}
                max={def.max}
                step={def.step}
                value={params[name] ?? def.default}
                onChange={(e) => setParams({ ...params, [name]: Number(e.target.value) })}
              />
              <span className="w-12 text-right tabular-nums">{params[name] ?? def.default}</span>
            </label>
          ))}
        </div>
      )}
      <button type="button" data-testid="mobile-run" className={primary} disabled={compiled === null || bars === null || busy} onClick={() => void run()}>
        {busy ? 'Backtesting on this device…' : `Backtest ${label ?? ''}`}
      </button>
      {result !== null && m !== undefined && (
        <div data-testid="mobile-result" data-trades={m.trade_count} data-hash={result.strategy_hash} className="flex flex-col gap-1">
          <LineChart values={result.equity} height={110} testId="mobile-equity" />
          <dl className="grid grid-cols-3 gap-1 text-xs">
            {(
              [
                ['Return', formatPercent(m.total_return, 2, true)],
                ['Sharpe', formatNumber(m.sharpe, 2)],
                ['Max DD', formatPercent(m.max_drawdown, 1)],
                ['Trades', String(m.trade_count)],
                ['Win rate', formatPercent(m.win_rate, 0)],
                ['Fees', formatNumber(m.fees, 0)],
              ] as const
            ).map(([k, v]) => (
              <div key={k} className="rounded-md bg-panel-raised p-1.5">
                <dt className="text-ink-muted">{k}</dt>
                <dd className="tabular-nums">{v}</dd>
              </div>
            ))}
          </dl>
        </div>
      )}
    </div>
  );
}

/** Web Push from the OMS (smart alerts fire on the phone's lock screen). */
function MobileAlerts() {
  const { session } = useOms();
  const oms = session.connection;
  const signedIn = session.me !== null && oms.token !== '';
  const [note, setNote] = useState<string | null>(null);
  const supported = pushSupported();
  return (
    <div className="flex flex-col gap-2 p-3 text-sm" data-testid="mobile-alerts">
      <span className="font-semibold">Push notifications</span>
      <span className="text-ink-muted">Smart alerts on the OMS notify this phone, even with the workstation closed.</span>
      {signedIn ? (
        <div className="flex items-center gap-2 text-ink-muted">
          <span data-testid="oms-me" className="min-w-0 flex-1 truncate">
            Signed in to the OMS as <span className="text-ink">{session.me?.name}</span>
          </span>
          <button type="button" data-testid="oms-sign-out" className="rounded px-2 py-1 text-[13px] hover:bg-panel-hover" onClick={session.signOut}>
            Sign out
          </button>
        </div>
      ) : (
        <OmsSignInForm className="rounded-md bg-panel-raised p-3" />
      )}
      <button
        type="button"
        data-testid="mobile-push"
        className={primary}
        disabled={!supported || !signedIn}
        onClick={() => {
          setNote('Subscribing…');
          subscribeToPush(oms, navigator.userAgent.slice(0, 60)).then(
            () => setNote('This device receives the OMS’s alerts.'),
            (e: unknown) => setNote(e instanceof Error ? e.message : String(e)),
          );
        }}
      >
        Enable push on this device
      </button>
      {!supported && <span className="text-ink-muted">Push needs the installed app or the production build on HTTPS.</span>}
      {note !== null && <span data-testid="mobile-push-note">{note}</span>}
    </div>
  );
}
