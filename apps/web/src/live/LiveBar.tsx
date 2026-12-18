import { liveIntervals, type LiveVenue, type LiveVenueStatus } from '@quantterminal/sdk/live';
import { useEffect, useMemo, useRef, useState } from 'react';

import { listedSymbol } from './browse.ts';
import { badgeOf, controlsOf, type Badge, type LiveChart } from './controls.ts';
import { DEFAULT_MARKETS, VENUE_LABELS, liveMarketOf, normalizeSymbol, toggleFavorite, type LiveSettings } from './markets.ts';
import { MarketBrowser } from './MarketBrowser.tsx';
import type { LiveTap } from './store.ts';
import type { LivePersisted } from './useLiveFeed.ts';
import { useMarketList } from './useMarketList.ts';

interface LiveBarProps {
  settings: LiveSettings;
  onSettings: (settings: LiveSettings) => void;
  /** Point the active pane at `symbol@venue` in `timeframe`. */
  onShow: (venue: LiveVenue, symbol: string, timeframe: string) => void;
  status: Partial<Record<LiveVenue, LiveVenueStatus>>;
  /** The active chart's market, when it is on a live venue: the pickers and the badge describe it. */
  chart: LiveChart | null;
  online: boolean;
  error: string | null;
  tap: LiveTap;
  /** Series key of the active pane, when it is live (`BTCUSDT@binance 1m`). */
  activeKey: string | null;
  /** What the feed saved to the browser lake so far. */
  persisted: LivePersisted;
}

const BADGE_STYLE: Record<Badge, string> = {
  off: 'border-panel-edge text-ink-muted',
  idle: 'border-panel-edge text-ink-muted',
  connecting: 'border-amber-400/60 bg-amber-400/15 text-amber-300',
  live: 'border-up/60 bg-up/15 text-up',
  reconnecting: 'border-amber-400/60 bg-amber-400/15 text-amber-300',
  offline: 'border-down/60 bg-down/15 text-down',
};
const BADGE_TEXT: Record<Badge, string> = {
  off: 'Live off',
  idle: 'Not live',
  connecting: 'Connecting',
  live: 'Live',
  reconnecting: 'Reconnecting',
  offline: 'Offline',
};
const BADGE_DOT: Record<Badge, string> = {
  off: 'bg-ink-muted',
  idle: 'bg-ink-muted',
  connecting: 'bg-amber-300',
  live: 'animate-pulse bg-up',
  reconnecting: 'bg-amber-300',
  offline: 'bg-down',
};
const IDLE_TITLE = 'The active chart is not a live market: pick a venue, symbol and timeframe to stream it';

const select = 'rounded border border-panel-edge bg-panel px-1.5 py-0.5';

/**
 * The live controls of the top bar: the On/Off switch, venue and symbol (with a watchlist of
 * favourites), timeframe, the connection badge with the measured latency, and the active
 * pane's last price, which flashes green or red on every trade. Venue, symbol, timeframe and
 * badge follow the active chart (`controlsOf`); the saved settings fill them when the active
 * chart is not on a live venue.
 */
export function LiveBar({ settings, onSettings, onShow, status, chart, online, error, tap, activeKey, persisted }: LiveBarProps) {
  const { enabled } = settings;
  const { venue, symbol, timeframe, streaming } = controlsOf(settings, chart);
  const [draft, setDraft] = useState(symbol);
  const [browsing, setBrowsing] = useState(false);
  // Every market of the venue for the symbol box's suggestions (the 8 defaults until it loads).
  const list = useMarketList(venue, enabled);
  const listed = useMemo(() => list.markets?.map((m) => m.symbol) ?? null, [list.markets]);
  const suggestions = listed ?? DEFAULT_MARKETS[venue];
  /** The symbol a typed one means, in the venue's spelling (`xyz:sp500` → `xyz:SP500` once the list is in). */
  const typed = (text: string): string | null => {
    const sym = normalizeSymbol(venue, text);
    return sym === null ? null : listedSymbol(sym, listed);
  };
  useEffect(() => setDraft(symbol), [symbol]);
  const s = streaming ? status[venue] : undefined;
  const badge = badgeOf(enabled, online, streaming, s);
  const market = `${symbol}@${venue}`;
  const starred = settings.favorites.includes(market);

  // The last price ticks outside React: a text node and a flash class set on every trade.
  const priceRef = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const el = priceRef.current;
    if (el === null || activeKey === null) return undefined;
    let previous: number | null = tap.latest(activeKey)?.close ?? null;
    el.textContent = previous === null ? '–' : String(previous);
    let timer = 0;
    let frame = 0;
    const paint = () => {
      frame = 0;
      const close = tap.latest(activeKey)?.close ?? null;
      if (close === null) return;
      el.textContent = String(close);
      if (previous !== null && close !== previous) {
        const up = close > previous;
        el.dataset.flash = up ? 'up' : 'down';
        el.className = `font-mono tabular-nums transition-colors duration-300 ${up ? 'text-up' : 'text-down'}`;
        window.clearTimeout(timer);
        timer = window.setTimeout(() => {
          el.className = 'font-mono tabular-nums transition-colors duration-300 text-ink';
        }, 350);
      }
      previous = close;
    };
    const unsubscribe = tap.subscribe(activeKey, () => {
      if (frame === 0) frame = requestAnimationFrame(paint);
    });
    return () => {
      unsubscribe();
      cancelAnimationFrame(frame);
      window.clearTimeout(timer);
    };
  }, [tap, activeKey, enabled]);

  /** Point the active chart at a market; `start` also switches Live on (a pick from the market browser). */
  const show = (next: Partial<Pick<LiveSettings, 'venue' | 'symbol' | 'timeframe'>>, start = false) => {
    const v = next.venue ?? venue;
    const sym = next.symbol ?? (next.venue !== undefined && next.venue !== venue ? (DEFAULT_MARKETS[v][0] ?? symbol) : symbol);
    const intervals = liveIntervals(v);
    const tf = intervals.includes(next.timeframe ?? timeframe) ? (next.timeframe ?? timeframe) : '1m';
    onSettings({ ...settings, venue: v, symbol: sym, timeframe: tf, enabled: enabled || start });
    onShow(v, sym, tf);
  };

  const latency = s?.latencyMs;
  return (
    <span data-testid="live-bar" className="flex items-center gap-1.5">
      <button
        type="button"
        data-testid="live-toggle"
        role="switch"
        aria-checked={enabled}
        title="Stream live market data (no API key)"
        className={`relative h-5 w-9 rounded-full border transition-colors ${enabled ? 'border-up bg-up/40' : 'border-panel-edge bg-panel'}`}
        onClick={() => {
          // Switching on streams what the active chart shows when it is a live market.
          onSettings(enabled ? { ...settings, enabled: false } : { ...settings, enabled: true, venue, symbol, timeframe });
          if (!enabled) onShow(venue, symbol, timeframe);
        }}
      >
        <span className={`absolute top-0.5 h-3.5 w-3.5 rounded-full bg-ink transition-all ${enabled ? 'left-[18px]' : 'left-0.5'}`} />
      </button>
      <select data-testid="live-venue" aria-label="Live venue" className={select} value={venue} onChange={(e) => show({ venue: e.target.value as LiveVenue })}>
        {(Object.keys(VENUE_LABELS) as LiveVenue[]).map((v) => (
          <option key={v} value={v}>
            {VENUE_LABELS[v]}
          </option>
        ))}
      </select>
      <form
        className="flex items-center"
        onSubmit={(e) => {
          e.preventDefault();
          const sym = typed(draft);
          if (sym !== null) show({ symbol: sym });
        }}
      >
        <input
          data-testid="live-symbol"
          aria-label="Live symbol"
          list="live-symbols"
          className={`${select} w-24 font-mono`}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={() => {
            const sym = typed(draft);
            if (sym !== null && sym !== symbol) show({ symbol: sym });
            else setDraft(symbol);
          }}
        />
        <datalist id="live-symbols">
          {suggestions.map((m) => (
            <option key={m} value={m} />
          ))}
        </datalist>
      </form>
      <button
        type="button"
        data-testid="live-markets"
        title={`Browse every ${VENUE_LABELS[venue]} market${list.markets === null ? '' : ` (${list.markets.length.toLocaleString('en-US')})`}`}
        className={`${select} hover:bg-panel-edge`}
        onClick={() => setBrowsing(true)}
      >
        Markets
      </button>
      {browsing && (
        <MarketBrowser
          venue={venue}
          current={chart === null ? null : `${chart.symbol}@${chart.venue}`}
          favorites={settings.favorites}
          onToggleFavorite={(m) => onSettings(toggleFavorite(settings, m))}
          onPick={(v, sym) => show({ venue: v, symbol: sym }, true)}
          onClose={() => setBrowsing(false)}
        />
      )}
      <button
        type="button"
        data-testid="live-favorite"
        aria-pressed={starred}
        title={starred ? 'Remove from watchlist' : 'Add to watchlist'}
        className={`px-0.5 ${starred ? 'text-amber-300' : 'text-ink-muted hover:text-ink'}`}
        onClick={() => onSettings(toggleFavorite(settings, market))}
      >
        {starred ? '★' : '☆'}
      </button>
      <select
        data-testid="live-watchlist"
        aria-label="Watchlist"
        className={select}
        value=""
        onChange={(e) => {
          const m = liveMarketOf(e.target.value);
          if (m !== null) show({ venue: m.venue, symbol: m.symbol });
        }}
      >
        <option value="">Watchlist ({settings.favorites.length})</option>
        {settings.favorites.map((f) => (
          <option key={f} value={f}>
            {f}
          </option>
        ))}
      </select>
      <select data-testid="live-timeframe" aria-label="Live timeframe" className={select} value={timeframe} onChange={(e) => show({ timeframe: e.target.value })}>
        {liveIntervals(venue).map((tf) => (
          <option key={tf} value={tf}>
            {tf}
          </option>
        ))}
      </select>
      <span
        data-testid="live-badge"
        data-state={badge}
        title={error ?? s?.lastError ?? (badge === 'idle' ? IDLE_TITLE : s ? `${VENUE_LABELS[venue]}: ${s.connections} connection(s), ${s.streams} streams, ${s.reconnects} reconnects` : '')}
        className={`flex items-center gap-1 rounded border px-1.5 py-0.5 ${BADGE_STYLE[badge]}`}
      >
        <span className={`inline-block h-1.5 w-1.5 rounded-full ${BADGE_DOT[badge]}`} />
        {BADGE_TEXT[badge]}
        {badge === 'live' && latency !== null && latency !== undefined && (
          <span data-testid="live-latency" className="tabular-nums">
            {Math.max(0, Math.round(latency))} ms
          </span>
        )}
      </span>
      {enabled && activeKey !== null && (
        <span ref={priceRef} data-testid="live-price" className="font-mono tabular-nums text-ink">
          –
        </span>
      )}
      {persisted.bars + persisted.ticks + persisted.book > 0 && (
        <span
          data-testid="live-persisted"
          data-bars={persisted.bars}
          data-ticks={persisted.ticks}
          data-book={persisted.book}
          className="text-ink-muted"
          title="Closed bars, trades and one book snapshot a second saved to the browser lake"
        >
          saved {persisted.bars} bars · {persisted.ticks} ticks{persisted.book > 0 ? ` · ${persisted.book} book rows` : ''}
        </span>
      )}
    </span>
  );
}
