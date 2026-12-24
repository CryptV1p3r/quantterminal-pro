import type { ScriptDiagnostic } from '@quantterminal/quant-wasm';
import type { NormalizedBar } from '@quantterminal/sdk';
import { ChevronDown, CircleAlert, CircleCheck, Copy, Download, Ellipsis, FileUp, LoaderCircle, Plus, SquareCode, Trash2, TriangleAlert, Undo2 } from 'lucide-react';
import { Suspense, lazy, useDeferredValue, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';

import type { DateStyle } from '../chart/dateStyle.ts';
import { axisTimeLabel } from '../chart/timeFormat.ts';
import { downloadFile } from '../data/download.ts';
import type { ChartIndicator } from '../indicators/instance.ts';
import { cn } from '../ui/cn.ts';
import { EMPTY_ACTION } from '../ui/EmptyState.tsx';
import { Dialog, DialogContent, Menu, MenuContent, MenuItem, MenuLabel, MenuSeparator, MenuTrigger, Tip } from '../ui/primitives.tsx';
import type { Jump } from './ScriptEditor.tsx';
import { MAX_SOURCE, SAMPLES, STARTER, checkScript, namedApart, type UserScript } from './model.ts';
import type { ScriptBook } from './useScripts.ts';

const ScriptEditor = lazy(() => import('./ScriptEditor.tsx'));

interface ScriptPanelProps {
  book: ScriptBook;
  coreReady: boolean;
  /** The script in the editor, `null` for the list. */
  open: string | null;
  onOpen: (id: string | null) => void;
  /** What a script shows on the active chart, `null` when it is not on it. */
  onChart: (id: string) => ChartIndicator | null;
  /** Bars of the active chart, none while it is empty. */
  bars: readonly NormalizedBar[];
  timeZone: string;
  dates: DateStyle;
  onAdd: (id: string) => void;
  /** Deletes a script and takes it off every chart. */
  onDelete: (id: string) => void;
  notice: (text: string) => void;
}

/** Opens a file with code as a new script. */
function useFiles(p: Pick<ScriptPanelProps, 'book' | 'onOpen' | 'notice'>): { input: ReactNode; pick: () => void } {
  const file = useRef<HTMLInputElement>(null);
  const input = (
    <input
      ref={file}
      type="file"
      accept=".pine,.txt,text/plain"
      className="sr-only"
      tabIndex={-1}
      aria-hidden="true"
      data-testid="script-file"
      onChange={(e) => {
        const picked = e.target.files?.[0];
        e.target.value = '';
        if (picked === undefined) return;
        void picked.text().then((text) => {
          if (text.length > MAX_SOURCE) return p.notice(`${picked.name} is too long for a script`);
          p.onOpen(p.book.create(text.replaceAll('\r\n', '\n')).id);
        });
      }}
    />
  );
  return { input, pick: () => file.current?.click() };
}

/** The user's own indicators: the list of them, and the editor of the one that is open. */
export function ScriptPanel(p: ScriptPanelProps) {
  const script = p.open === null ? undefined : p.book.byId.get(p.open);
  const files = useFiles(p);
  if (!p.coreReady || !p.book.loaded) return <p className="p-4 text-[14px] text-ink-muted">Loading your scripts…</p>;
  return (
    <div data-testid="script-panel" data-script={script?.id ?? ''} className="flex h-full min-h-0 flex-col">
      {files.input}
      {script === undefined ? <ScriptList {...p} onFile={files.pick} /> : <OpenScript key={script.id} {...p} script={script} onFile={files.pick} />}
    </div>
  );
}

function ScriptList({ book, onOpen, onFile }: ScriptPanelProps & { onFile: () => void }) {
  const start = (source: string) => onOpen(book.create(namedApart(source, book.list)).id);
  const row = 'flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-left hover:bg-panel-hover';
  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-1 pt-2 pb-6 @[760px]:px-4">
      <div className="flex flex-wrap items-center gap-2 px-3 pb-4">
        <p className="min-w-0 flex-1 basis-72 text-[14px] leading-relaxed text-ink-muted">Write an indicator, or paste one: code in the Pine language, versions 4 to 6, runs here on your own bars, also offline.</p>
        <button type="button" data-testid="script-import" className="h-8 rounded-md bg-panel-raised px-3 text-[14px] text-ink hover:bg-panel-hover" onClick={onFile}>
          Open a file
        </button>
        <button type="button" data-testid="script-new" className={EMPTY_ACTION} onClick={() => start(STARTER)}>
          <Plus className="size-4" />
          New script
        </button>
      </div>
      {book.list.length > 0 && (
        <section aria-label="My scripts" className="pb-4">
          <h3 className="px-3 pb-1 text-[13px] text-ink-faint">My scripts</h3>
          {book.list.map((s) => (
            <button key={s.id} type="button" data-testid="script-row" className={row} onClick={() => onOpen(s.id)}>
              <SquareCode className="size-[18px] shrink-0 text-ink-muted" strokeWidth={1.5} />
              <span className="min-w-0 flex-1 truncate text-[14px] text-ink">{s.name}</span>
              <span className="shrink-0 text-[13px] text-ink-faint">{book.draft(s.id) === null ? '' : 'Edited'}</span>
            </button>
          ))}
        </section>
      )}
      <section aria-label="Examples">
        <h3 className="px-3 pb-1 text-[13px] text-ink-faint">Start from an example</h3>
        {SAMPLES.map((s) => (
          <button key={s.id} type="button" data-testid="script-sample" data-sample={s.id} className={row} onClick={() => start(s.source)}>
            <span className="min-w-0 flex-1">
              <span className="block text-[14px] text-ink">{s.name}</span>
              <span className="block text-[13px] text-ink-muted">{s.about}</span>
            </span>
          </button>
        ))}
      </section>
    </div>
  );
}

const ICON_BUTTON = 'grid size-8 shrink-0 place-items-center rounded-lg text-ink-muted hover:bg-panel-hover hover:text-ink data-[state=open]:bg-panel-hover';

function OpenScript({ book, script, onOpen, onChart, bars, timeZone, dates, onAdd, onDelete, notice, onFile }: ScriptPanelProps & { script: UserScript; onFile: () => void }) {
  const [text, setText] = useState(() => book.draft(script.id) ?? script.source);
  const [deleting, setDeleting] = useState(false);
  const [jump, setJump] = useState<Jump | null>(null);
  const waiting = useRef<number | null>(null);
  const newest = useRef(text);
  newest.current = text;
  const edited = text !== script.source;

  // What is typed is kept a moment later, and at the latest when the page or the panel closes.
  const keep = useRef(() => undefined as void);
  keep.current = () => {
    if (waiting.current === null) return;
    window.clearTimeout(waiting.current);
    waiting.current = null;
    book.setDraft(script.id, newest.current === script.source ? null : newest.current);
  };
  useEffect(() => {
    const flush = () => keep.current();
    window.addEventListener('pagehide', flush);
    return () => {
      window.removeEventListener('pagehide', flush);
      flush();
    };
  }, []);
  const change = (next: string) => {
    setText(next);
    newest.current = next;
    if (waiting.current !== null) window.clearTimeout(waiting.current);
    waiting.current = window.setTimeout(() => keep.current(), 300);
  };

  const calm = useDeferredValue(text);
  const info = useMemo(() => checkScript(calm), [calm]);
  const chart = onChart(script.id);
  const tooLong = text.length > MAX_SOURCE;
  const label = chart === null ? 'Add to chart' : 'Update on chart';
  const blocked = tooLong ? 'This script is too long' : !info.ok ? 'Fix the mistakes first' : chart !== null && !edited ? 'The chart shows this code' : chart === null && bars.length === 0 ? 'Open a chart first' : null;
  const apply = () => {
    // The button follows the text a moment later; the keys may be faster.
    if (newest.current.length > MAX_SOURCE || !checkScript(newest.current).ok) return;
    if (waiting.current !== null) window.clearTimeout(waiting.current);
    waiting.current = null;
    if (newest.current !== script.source) book.save(script.id, newest.current);
    if (chart === null && bars.length > 0) onAdd(script.id);
  };

  return (
    <>
      <div className="flex h-12 shrink-0 items-center gap-1.5 border-b border-panel-edge px-3">
        <Menu modal={false}>
          <MenuTrigger asChild>
            <button type="button" data-testid="script-picker" className="flex h-8 min-w-0 items-center gap-1.5 rounded-lg px-2 text-[15px] font-medium text-ink hover:bg-panel-hover data-[state=open]:bg-panel-hover">
              <span className="truncate">{info.title.trim() || script.name}</span>
              <ChevronDown className="size-4 shrink-0 text-ink-muted" />
            </button>
          </MenuTrigger>
          <MenuContent className="max-w-80 min-w-64" data-testid="script-picker-menu">
            <MenuItem data-testid="script-menu-new" onSelect={() => onOpen(book.create(namedApart(STARTER, book.list)).id)}>
              <Plus />
              New script
            </MenuItem>
            <MenuItem onSelect={onFile}>
              <FileUp />
              Open a file
            </MenuItem>
            <MenuItem data-testid="script-menu-all" onSelect={() => onOpen(null)}>
              <SquareCode />
              All scripts and examples
            </MenuItem>
            {book.list.length > 1 && (
              <>
                <MenuSeparator />
                <MenuLabel>My scripts</MenuLabel>
                {book.list
                  .filter((s) => s.id !== script.id)
                  .map((s) => (
                    <MenuItem key={s.id} data-testid="script-menu-script" onSelect={() => onOpen(s.id)}>
                      <span className="truncate">{s.name}</span>
                    </MenuItem>
                  ))}
              </>
            )}
          </MenuContent>
        </Menu>
        <span data-testid="script-state" className="shrink-0 text-[13px] text-ink-faint">
          {edited ? 'Edited' : 'Saved'}
        </span>
        <div className="flex-1" />
        <Menu modal={false}>
          <Tip label="More">
            <MenuTrigger asChild>
              <button type="button" data-testid="script-more" aria-label="More" className={ICON_BUTTON}>
                <Ellipsis className="size-[18px]" strokeWidth={1.6} />
              </button>
            </MenuTrigger>
          </Tip>
          <MenuContent align="end" className="min-w-56">
            <MenuItem data-testid="script-revert" disabled={!edited} onSelect={() => change(script.source)}>
              <Undo2 />
              Back to the saved code
            </MenuItem>
            <MenuItem data-testid="script-copy" onSelect={() => onOpen(book.create(namedApart(text, book.list)).id)}>
              <Copy />
              Make a copy
            </MenuItem>
            <MenuItem
              data-testid="script-download"
              onSelect={() => {
                const name = `${(info.title.trim() || script.name).replace(/[^\p{L}\p{N}._-]+/gu, '_')}.pine`;
                downloadFile(new TextEncoder().encode(text), name, 'text/plain');
                notice(`Saved ${name}`);
              }}
            >
              <Download />
              Save as a file
            </MenuItem>
            <MenuSeparator />
            <MenuItem data-testid="script-delete" onSelect={() => setDeleting(true)}>
              <Trash2 />
              Delete
            </MenuItem>
          </MenuContent>
        </Menu>
        <Tip label={blocked ?? (chart === null ? 'Saves the code and draws it (Ctrl+S)' : 'Saves the code and draws it again (Ctrl+S)')}>
          <button
            type="button"
            data-testid="script-apply"
            aria-disabled={blocked !== null}
            className="h-8 shrink-0 rounded-md bg-ink px-3 text-[14px] font-medium text-canvas hover:bg-accent-strong aria-disabled:cursor-default aria-disabled:bg-panel-raised aria-disabled:text-ink-muted"
            onClick={() => blocked === null && apply()}
          >
            {label}
          </button>
        </Tip>
      </div>
      <div className="min-h-0 flex-1">
        <Suspense fallback={<p className="p-4 text-[14px] text-ink-muted">Opening the editor…</p>}>
          <ScriptEditor value={text} onChange={change} onApply={apply} jump={jump} />
        </Suspense>
      </div>
      <Findings text={calm} diagnostics={info.diagnostics} chart={edited ? null : chart} bars={bars} timeZone={timeZone} dates={dates} onJump={(line, column) => setJump((j) => ({ seq: (j?.seq ?? 0) + 1, at: placeOf(calm, line, column) }))} />
      {deleting && (
        <Dialog open onOpenChange={setDeleting}>
          <DialogContent title={`Delete ${script.name}?`} data-testid="script-delete-dialog" className="w-[min(400px,calc(100vw-2rem))]">
            <p className="px-4 pb-1 text-[14px] leading-relaxed text-ink-muted">This deletes its code for good and takes it off your charts. Save it as a file first if you may want it back.</p>
            <div className="flex h-14 shrink-0 items-center justify-end gap-2 px-4">
              <button type="button" className="h-8 rounded-md bg-panel-hover px-3 text-[14px] hover:bg-edge-strong" onClick={() => setDeleting(false)}>
                Cancel
              </button>
              <button
                type="button"
                data-testid="script-delete-confirm"
                className="h-8 rounded-md bg-down px-3.5 text-[14px] font-medium text-ink hover:opacity-90"
                onClick={() => {
                  // Nothing typed is kept any more.
                  if (waiting.current !== null) window.clearTimeout(waiting.current);
                  waiting.current = null;
                  onDelete(script.id);
                }}
              >
                Delete
              </button>
            </div>
          </DialogContent>
        </Dialog>
      )}
    </>
  );
}

/** Where line `line`, character `column` (both from 1, in characters) stands in UTF-16 units. */
function placeOf(text: string, line: number, column: number): number {
  let at = 0;
  for (let n = 1; n < line; n++) {
    const next = text.indexOf('\n', at);
    if (next < 0) break;
    at = next + 1;
  }
  const end = text.indexOf('\n', at);
  const units = Array.from(text.slice(at, end < 0 ? undefined : end)).slice(0, column - 1).join('').length;
  return at + units;
}

const duration = (ms: number): string => (ms < 1000 ? `${Math.max(1, Math.round(ms))} ms` : `${(ms / 1000).toFixed(1)} s`);
const count = (n: number, one: string): string => `${n.toLocaleString('en-US')} ${one}${n === 1 ? '' : 's'}`;
/** Messages listed at once, the newest. */
const MOST_MESSAGES = 300;

interface FindingsProps {
  text: string;
  diagnostics: readonly ScriptDiagnostic[];
  /** What the saved code shows on the active chart. */
  chart: ChartIndicator | null;
  bars: readonly NormalizedBar[];
  timeZone: string;
  dates: DateStyle;
  onJump: (line: number, column: number) => void;
}

/** The line under the code: what is wrong with it, and how its run on the chart went. */
function Findings({ diagnostics, chart, bars, timeZone, dates, onJump }: FindingsProps) {
  const [open, setOpen] = useState<'problems' | 'messages' | null>(null);
  const script = chart?.script;
  const run = script?.result?.run ?? null;
  const stopped = run?.error ?? null;
  const problems = [...diagnostics, ...(stopped === null ? [] : [stopped])];
  const mistakes = problems.filter((d) => d.severity === 'error').length;
  const [first] = problems.toSorted((a, b) => Number(a.severity === 'warning') - Number(b.severity === 'warning'));
  const messages = run?.messages ?? [];
  const Mark = first === undefined ? CircleCheck : first.severity === 'error' ? CircleAlert : TriangleAlert;
  const tone = first === undefined ? 'text-ink-faint' : first.severity === 'error' ? 'text-down' : 'text-warn';
  const failure = stopped === null && script?.pending === false ? script.error : null;
  return (
    <div data-testid="script-findings" className="shrink-0 border-t border-panel-edge text-[13px]">
      {open === 'problems' && problems.length > 0 && (
        <ul className="max-h-44 overflow-y-auto py-1">
          {problems.map((d, i) => (
            <li key={i}>
              <button type="button" data-testid="script-problem" data-severity={d.severity} className="flex w-full items-baseline gap-3 px-3 py-1 text-left hover:bg-panel-hover" onClick={() => onJump(d.line, d.column)}>
                <span className="tnum w-14 shrink-0 text-ink-faint">Line {d.line}</span>
                <span className={cn('min-w-0 flex-1', d.severity === 'error' ? 'text-ink' : 'text-ink-muted')}>{d.message}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {open === 'messages' && messages.length > 0 && (
        <ul className="max-h-44 overflow-y-auto py-1 font-mono text-[12.5px]">
          {messages.slice(-MOST_MESSAGES).toReversed().map((m, i) => (
            <li key={i} data-testid="script-message" data-level={m.level} className="flex items-baseline gap-3 px-3 py-0.5">
              <span className="tnum shrink-0 text-ink-faint">{timeOf(bars[(script?.shift ?? 0) + m.bar], timeZone, dates)}</span>
              <span className={cn('min-w-0 flex-1 break-words whitespace-pre-wrap', m.level === 'error' ? 'text-down' : m.level === 'warning' ? 'text-warn' : 'text-ink-muted')}>{m.text}</span>
            </li>
          ))}
        </ul>
      )}
      <div className="flex h-9 items-center gap-2 px-3">
        <button
          type="button"
          data-testid="script-problems"
          data-mistakes={mistakes}
          aria-expanded={open === 'problems'}
          disabled={first === undefined}
          className="flex h-7 min-w-0 flex-1 items-center gap-2 rounded-md text-left text-ink-muted enabled:hover:text-ink"
          onClick={() => setOpen((o) => (o === 'problems' ? null : 'problems'))}
        >
          <Mark className={cn('size-4 shrink-0', tone)} strokeWidth={1.75} />
          <span className="truncate">{first === undefined ? (failure ?? 'No mistakes') : `Line ${first.line}: ${first.message}`}</span>
          {problems.length > 1 && <span className="shrink-0 text-ink-faint">and {problems.length - 1} more</span>}
        </button>
        {messages.length > 0 && (
          <button type="button" data-testid="script-messages" aria-expanded={open === 'messages'} className="h-7 shrink-0 rounded-md px-2 text-ink-muted hover:bg-panel-hover hover:text-ink aria-expanded:bg-panel-hover" onClick={() => setOpen((o) => (o === 'messages' ? null : 'messages'))}>
            {count(messages.length, 'message')}
          </button>
        )}
        {script?.pending === true && <LoaderCircle aria-label="Running" className="size-4 shrink-0 animate-spin text-ink-faint" />}
        {script?.result != null && (
          <span data-testid="script-run" data-bars={script.result.run.bars} className="tnum shrink-0 text-ink-faint">
            {count(script.result.run.bars, 'bar')} in {duration(script.result.ms)}{script.result.left > 0 ? `, ${script.result.left.toLocaleString('en-US')} older ones left out` : ''}
          </span>
        )}
      </div>
    </div>
  );
}

const timeOf = (bar: NormalizedBar | undefined, timeZone: string, dates: DateStyle): string => (bar === undefined ? '' : axisTimeLabel(bar.ts_open, timeZone, dates));
