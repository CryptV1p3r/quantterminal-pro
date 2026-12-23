import { ArrowLeft, BellRing, ChartCandlestick, Grid3x3, LayoutGrid, List, Search, X, type LucideIcon } from 'lucide-react';
import type { ReactNode } from 'react';

import { MODULES } from '../shell/RightDock.tsx';
import { cn } from '../ui/cn.ts';
import { isTabPage, type PhonePage, type TabPage } from './phonePages.ts';
import type { Phone } from './usePhone.ts';

const TITLES: Partial<Record<PhonePage, string>> = {
  home: 'Watchlist',
  heatmap: 'Markets',
  objects: 'Objects',
  details: 'Symbol details',
  data: 'Data and files',
  account: 'Order server',
  tester: 'Strategy tester',
  agent: 'Chart to backtest',
  trade: 'Trade',
};
const titleOf = (page: PhonePage): string => TITLES[page] ?? MODULES.find((m) => m.id === page)?.label ?? page;

interface PhoneShellProps {
  phone: Phone;
  chart: ReactNode;
  /** Laid over the chart: the bar of favorite tools. */
  over: ReactNode;
  /** Between the chart and the bars at the bottom: a replay's controls. */
  under: ReactNode;
  bar: ReactNode;
  /** The contents of a page. */
  renderPage: (page: PhonePage) => ReactNode;
  toasts: ReactNode;
  /** Whether something new waits among the alerts. */
  alerted: boolean;
}

/**
 * The phone layout: one chart over the whole screen with its two bars in reach of a thumb, and
 * everything else on pages and sheets over it. The chart stays mounted under them, so coming back
 * to it shows it as it was.
 */
export function PhoneShell({ phone, chart, over, under, bar, renderPage, toasts, alerted }: PhoneShellProps) {
  const { page } = phone;
  return (
    <div data-testid="phone" data-page={page ?? 'chart'} className="relative isolate flex h-(--phone-height) flex-col overflow-hidden bg-canvas text-ink">
      <div inert={page !== null} className={cn('relative flex min-h-0 flex-1 flex-col', page !== null && 'invisible')}>
        <div aria-hidden="true" className="absolute inset-0 -z-10 bg-panel-raised" />
        <main className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-b-[22px] bg-canvas" style={{ paddingTop: 'env(safe-area-inset-top)' }}>
          <div className="relative min-h-0 flex-1" style={{ marginInline: 'env(safe-area-inset-left) env(safe-area-inset-right)' }}>
            {chart}
            {over}
            <button
              type="button"
              data-testid="phone-close"
              aria-label={`Close the chart, back to ${titleOf(phone.behind ?? 'home')}`}
              className="absolute top-2 right-1.5 z-[4] grid size-[43px] place-items-center rounded-full bg-panel-raised text-ink active:bg-panel-hover short:size-9"
              onClick={phone.behind === null ? () => phone.open('home') : phone.back}
            >
              <X className="size-[23px]" strokeWidth={1.6} />
            </button>
          </div>
        </main>
        {under}
        {bar}
      </div>
      {phone.alive.map((id) => (
        <Page key={id} page={id} shown={id === page} phone={phone} alerted={alerted}>
          {renderPage(id)}
        </Page>
      ))}
      <div className="pointer-events-none absolute inset-x-3 z-30 flex flex-col items-center gap-2" style={{ bottom: 'calc(86px + env(safe-area-inset-bottom))' }}>
        {toasts}
      </div>
    </div>
  );
}

/** One page over the whole screen. It stays as it is while another one or the chart is shown. */
function Page({ page, shown, phone, alerted, children }: { page: PhonePage; shown: boolean; phone: Phone; alerted: boolean; children: ReactNode }) {
  const isTab = isTabPage(page);
  return (
    <section
      {...(shown ? { 'data-testid': 'phone-page' } : { hidden: true })}
      data-page={page}
      aria-label={titleOf(page)}
      className="absolute inset-0 z-20 flex animate-fade-in flex-col bg-canvas [&[hidden]]:hidden"
      style={{ paddingTop: 'env(safe-area-inset-top)' }}
    >
      {shown && !isTab && (
        <header className="flex h-[54px] shrink-0 items-center gap-1 border-b border-panel-edge pr-4 pl-1.5 short:h-11">
          <button type="button" data-testid="phone-back" aria-label="Back" className="grid size-11 shrink-0 place-items-center rounded-full text-ink active:bg-panel-hover" onClick={phone.back}>
            <ArrowLeft className="size-[23px]" strokeWidth={1.6} />
          </button>
          <h1 className="truncate text-[18px] font-semibold">{titleOf(page)}</h1>
        </header>
      )}
      {/* The watchlist and the heatmap have headings of their own. */}
      {page === 'alerts' && (
        <header className="flex h-[58px] shrink-0 items-center px-4 short:h-11">
          <h1 className="truncate text-[24px] font-semibold short:text-[18px]">{titleOf(page)}</h1>
        </header>
      )}
      {/* Panels lay themselves out by the width they get, as they do beside the chart. */}
      <div className="touch @container flex min-h-0 flex-1 flex-col overflow-hidden" style={{ paddingInline: 'env(safe-area-inset-left) env(safe-area-inset-right)', paddingBottom: isTab ? 0 : 'env(safe-area-inset-bottom)' }}>
        {children}
      </div>
      {isTab && shown && <TabBar page={page} phone={phone} alerted={alerted} />}
    </section>
  );
}

function TabBar({ page, phone, alerted }: { page: TabPage; phone: Phone; alerted: boolean }) {
  const tab = (id: string, label: string, Icon: LucideIcon, onClick: () => void, chosen = false, dot = false) => (
    <button
      type="button"
      data-testid={`phone-tab-${id}`}
      aria-current={chosen ? 'page' : undefined}
      className={cn('relative flex h-[56px] min-w-0 flex-1 flex-col items-center justify-center gap-1 text-[12px] active:text-ink short:h-11 short:flex-row short:gap-2', chosen ? 'font-medium text-ink' : 'text-ink-muted')}
      onClick={onClick}
    >
      <Icon className="size-[23px]" strokeWidth={chosen ? 1.9 : 1.5} />
      {label}
      {dot && <span className="absolute top-2 left-[calc(50%+9px)] size-2 rounded-full bg-warn" />}
    </button>
  );
  return (
    <nav aria-label="Main" className="flex shrink-0 border-t border-panel-edge bg-canvas px-1" style={{ paddingBottom: 'env(safe-area-inset-bottom)' }}>
      {tab('home', 'Watchlist', List, () => phone.tab('home'), page === 'home')}
      {tab('chart', 'Chart', ChartCandlestick, phone.toChart)}
      {tab('heatmap', 'Markets', Grid3x3, () => phone.tab('heatmap'), page === 'heatmap')}
      {tab('alerts', 'Alerts', BellRing, () => phone.tab('alerts'), page === 'alerts', alerted && page !== 'alerts')}
      {tab('tools', 'Tools', LayoutGrid, () => phone.setSheet('tools'))}
    </nav>
  );
}

/** The phone's first page: search and the watchlist. */
export function PhoneHome({ live, onLive, onSearch, children }: { live: { on: boolean; text: string; dot: string }; onLive: () => void; onSearch: () => void; children: ReactNode }) {
  return (
    <>
      <div className="flex shrink-0 items-center gap-2 px-3 pt-2.5 pb-1">
        <button type="button" data-testid="phone-search" className="flex h-11 min-w-0 flex-1 items-center gap-3 rounded-full bg-panel-raised px-4 text-left text-[16px] text-ink-muted active:bg-panel-hover" onClick={onSearch}>
          <Search className="size-[19px] shrink-0" strokeWidth={1.7} />
          <span className="truncate">Search symbols</span>
        </button>
        <button
          type="button"
          role="switch"
          aria-checked={live.on}
          data-testid="phone-live"
          title={live.text}
          className="flex h-11 shrink-0 items-center gap-2 rounded-full bg-panel-raised px-4 text-[15px] text-ink active:bg-panel-hover"
          onClick={onLive}
        >
          <span className={cn('size-2 rounded-full', live.dot)} />
          {live.on ? 'Live' : 'Live off'}
        </button>
      </div>
      {children}
    </>
  );
}

/** A bar replay's controls under the chart it plays on. */
export function PhoneReplay({ onClose, children }: { onClose: () => void; children: ReactNode }) {
  return (
    <section data-testid="phone-replay" className="touch relative mx-2 mt-2 flex max-h-[46%] shrink-0 flex-col overflow-hidden rounded-2xl bg-canvas">
      <button type="button" data-testid="phone-replay-close" aria-label="Close the replay" className="absolute top-2.5 right-1.5 z-10 grid size-11 place-items-center rounded-full bg-canvas text-ink-muted active:bg-panel-hover" onClick={onClose}>
        <X className="size-5" strokeWidth={1.6} />
      </button>
      <div className="min-h-0 overflow-y-auto overscroll-contain">{children}</div>
    </section>
  );
}
