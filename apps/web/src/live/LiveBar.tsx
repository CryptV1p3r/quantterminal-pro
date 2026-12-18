import { liveIntervals, type LiveVenue, type LiveVenueStatus } from '@quantterminal/sdk/live';
import { useEffect, useRef, useState } from 'react';

import { DEFAULT_MARKETS, VENUE_LABELS, liveMarketOf, normalizeSymbol, toggleFavorite, type LiveSettings } from './markets.ts';
import type { LiveTap } from './store.ts';
import type { LivePersisted } from './useLiveFeed.ts';

interface LiveBarProps {
  settings: LiveSettings;
  onSettings: (settings: LiveSettings) => void;
  /** Point the active pane at `symbol@venue` in `timeframe`. */
  onShow: (venue: LiveVenue, symbol: string, timeframe: string) => void;
  status: Partial<Record<LiveVenue, LiveVenueStatus>>;
  online: boolean;
  error: string | null;
  tap: LiveTap;
  /** Series key of the active pane, when it is live (`BTCUSDT@binance 1m`). */
  activeKey: string | null;
  /** What the feed saved to the browser lake so far. */
  persisted: LivePersisted;
}

type Badge = 'off' | 'live' | 'reconnecting' | 'offline';

const BADGE_STYLE: Record<Badge, string> = {
  off: 'border-panel-edge text-ink-muted',
  live: 'border-up/60 bg-up/15 text-up',
  reconnecting: 'border-amber-400/60 bg-amber-400/15 text-amber-300',
  offline: 'border-down/60 bg-down/15 text-down',
};
const BADGE_TEXT: Record<Badge, string> = { off: 'Live off', live: 'Live', reconnecting: 'Reconnecting', offline: 'Offline' };

function badgeOf(enabled: boolean, online: boolean, s: LiveVenueStatus | undefined): Badge {
  if (!enabled) return 'off';
  if (!online || s?.state === 'offline') return 'offline';
  if (s?.state === 'live') return 'live';
  return 'reconnecting';
}

const select = 'rounded border border-panel-edge bg-panel px-1.5 py-0.5';

/**
 * The live controls of the top bar: the On/Off switch, venue and symbol (with a watchlist of
 * favourites), timeframe, the connection badge with the measured latency, and the active
 * pane's last price, which flashes green or red on every trade.
 */
export function LiveBar({ settings, onSettings, onShow, status, online, error, tap, activeKey, persisted }: LiveBarProps) {
  const { venue, symbol, timeframe, enabled } = settings;
  const [draft, setDraft] = useState(symbol);
  useEffect(() => setDraft(symbol), [symbol]);
  const s = status[venue];
  const badge = badgeOf(enabled, online, s);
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

  const show = (next: Partial<Pick<LiveSettings, 'venue' | 'symbol' | 'timeframe'>>) => {
    const v = next.venue ?? venue;
    const sym = next.symbol ?? (next.venue !== undefined && next.venue !== venue ? (DEFAULT_MARKETS[v][0] ?? symbol) : symbol);
    const intervals = liveIntervals(v);
    const tf = intervals.includes(next.timeframe ?? timeframe) ? (next.timeframe ?? timeframe) : '1m';
    onSettings({ ...settings, venue: v, symbol: sym, timeframe: tf });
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
          onSettings({ ...settings, enabled: !enabled });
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
          const sym = normalizeSymbol(venue, draft);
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
            const sym = normalizeSymbol(venue, draft);
            if (sym !== null && sym !== symbol) show({ symbol: sym });
            else setDraft(symbol);
          }}
        />
        <datalist id="live-symbols">
          {DEFAULT_MARKETS[venue].map((m) => (
            <option key={m} value={m} />
          ))}
        </datalist>
      </form>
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
        title={error ?? s?.lastError ?? (s ? `${s.connections} connection(s), ${s.streams} streams, ${s.reconnects} reconnects` : '')}
        className={`flex items-center gap-1 rounded border px-1.5 py-0.5 ${BADGE_STYLE[badge]}`}
      >
        <span className={`inline-block h-1.5 w-1.5 rounded-full ${badge === 'live' ? 'animate-pulse bg-up' : badge === 'off' ? 'bg-ink-muted' : badge === 'offline' ? 'bg-down' : 'bg-amber-300'}`} />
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
