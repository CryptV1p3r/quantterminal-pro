import { SESSION_TEMPLATES, SessionTemplateError, type SessionTemplate } from '@quantterminal/sdk';
import { useState, type FormEvent } from 'react';

import type { FiredAlert, PaneSessions } from './compute.ts';
import { EVENT_KINDS, EVENT_LABELS, allTemplates, customSession, formatPrice, type SessionSetup } from './model.ts';

interface Props {
  setup: SessionSetup;
  onSetup: (next: SessionSetup) => void;
  /** Sessions of the active pane, and what it shows. */
  active: PaneSessions | null;
  activeLabel: string | null;
  /** Alerts fired while data advanced, newest first. */
  fired: readonly FiredAlert[];
  onClearFired: () => void;
}

const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'] as const;
const ZONES = ['UTC', 'America/New_York', 'America/Chicago', 'Europe/London', 'Europe/Berlin', 'Asia/Tokyo', 'Asia/Hong_Kong', 'Asia/Singapore', 'Australia/Sydney'];
const BUILT_IN = new Set(SESSION_TEMPLATES.map((t) => t.id));

const describeDays = (days: readonly number[]) => {
  const key = days.join(',');
  if (key === '1,2,3,4,5') return 'Mon–Fri';
  if (key === '1,2,3,4,5,6,7') return 'every day';
  return days.map((d) => WEEKDAYS[d - 1]).join(' ');
};

const describe = (t: SessionTemplate) =>
  `${t.start}–${t.end}${t.days > 0 ? ` (+${t.days}d)` : ''} ${t.time_zone === 'UTC' ? 'UTC' : t.time_zone.split('/').pop()?.replaceAll('_', ' ')} · opens ${describeDays(t.weekdays)}`;

const time = (ms: number) => new Date(ms).toISOString().slice(0, 16).replace('T', ' ');
const price = (x: number | null) => (x === null ? '—' : formatPrice(x));

const CARD = 'flex min-w-0 flex-col gap-2.5 rounded-md border border-panel-edge p-3';
const HEADING = 'text-[12px] font-semibold text-ink';
const LABEL = 'flex min-w-0 flex-col gap-1 text-ink-muted';
const FIELD = 'h-7 w-full rounded border border-panel-edge bg-panel px-1.5 text-ink';

/**
 * The session template manager: which sessions shade the charts (built-in templates and the
 * user's own windows), which one drives session VWAP with σ bands, the initial balance and
 * session volume profiles, and which session events raise alerts.
 */
export function SessionsPanel({ setup, onSetup, active, activeLabel, fired, onClearFired }: Props) {
  const templates = allTemplates(setup);
  const [form, setForm] = useState({ name: '', start: '13:30', end: '20:00', timeZone: 'UTC', weekdays: [1, 2, 3, 4, 5], color: '#f472b6' });
  const [formError, setFormError] = useState<string | null>(null);
  const [bandsText, setBandsText] = useState(setup.bands.join(', '));

  const update = (changes: Partial<SessionSetup>) => onSetup({ ...setup, ...changes });
  const toggleShade = (id: string, on: boolean) => update({ shaded: on ? [...setup.shaded, id] : setup.shaded.filter((x) => x !== id) });

  function addSession(event: FormEvent) {
    event.preventDefault();
    try {
      const t = customSession(form, templates.map((x) => x.id));
      setFormError(null);
      onSetup({ ...setup, custom: [...setup.custom, t], shaded: [...setup.shaded, t.id] });
      setForm((f) => ({ ...f, name: '' }));
    } catch (error) {
      setFormError(error instanceof SessionTemplateError || error instanceof Error ? error.message : String(error));
    }
  }

  function removeSession(id: string) {
    const { [id]: _dropped, ...colors } = setup.colors;
    onSetup({
      ...setup,
      custom: setup.custom.filter((t) => t.id !== id),
      shaded: setup.shaded.filter((x) => x !== id),
      colors,
      analytics: setup.analytics === id ? null : setup.analytics,
    });
  }

  function onBands(text: string) {
    setBandsText(text);
    const values = text
      .split(/[\s,]+/)
      .filter((x) => x !== '')
      .map(Number);
    if (values.length > 0 && values.length <= 5 && values.every((x) => Number.isFinite(x) && x > 0 && x <= 10)) {
      update({ bands: [...new Set(values)].sort((a, b) => a - b) });
    }
  }

  const history = active?.alerts ?? [];

  return (
    <div data-testid="sessions-panel" className="@container h-full min-h-0 overflow-y-auto text-xs">
      <div className="grid gap-4 p-4 @3xl:grid-cols-2">
        <div className="flex min-w-0 flex-col gap-4">
          <section className={CARD}>
            <h3 className={HEADING}>Session templates</h3>
            <ul className="divide-y divide-panel-edge">
              {templates.map((t) => (
                <li key={t.id} data-testid="session-template" data-id={t.id} className="flex items-center gap-2.5 py-1.5">
                  <input
                    type="checkbox"
                    data-testid={`session-shade-${t.id}`}
                    aria-label={`Shade ${t.name}`}
                    checked={setup.shaded.includes(t.id)}
                    onChange={(e) => toggleShade(t.id, e.target.checked)}
                  />
                  <input
                    type="color"
                    aria-label={`${t.name} colour`}
                    className="h-4 w-5 cursor-pointer border-0 bg-transparent p-0"
                    value={t.color.slice(0, 7)}
                    onChange={(e) => update({ colors: { ...setup.colors, [t.id]: e.target.value } })}
                  />
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="text-ink">{t.name}</span>
                    <span className="text-[11px] text-ink-muted">{describe(t)}</span>
                  </span>
                  {!BUILT_IN.has(t.id) && (
                    <button type="button" data-testid={`session-remove-${t.id}`} className="text-ink-muted hover:text-down" onClick={() => removeSession(t.id)}>
                      Remove
                    </button>
                  )}
                </li>
              ))}
            </ul>
          </section>

          <section className={CARD}>
            <h3 className={HEADING}>New session</h3>
            <form data-testid="session-form" className="grid grid-cols-2 gap-x-3 gap-y-2.5" onSubmit={addSession}>
              <label className={`${LABEL} col-span-2`}>
                Name
                <input
                  data-testid="session-name"
                  aria-label="Session name"
                  placeholder="New York cash"
                  className={FIELD}
                  value={form.name}
                  onChange={(e) => setForm({ ...form, name: e.target.value })}
                />
              </label>
              <label className={LABEL}>
                Opens
                <input
                  data-testid="session-start"
                  aria-label="Opens"
                  type="time"
                  className={`${FIELD} tnum`}
                  value={form.start}
                  onChange={(e) => setForm({ ...form, start: e.target.value })}
                />
              </label>
              <label className={LABEL}>
                Closes
                <input
                  data-testid="session-end"
                  aria-label="Closes"
                  type="time"
                  className={`${FIELD} tnum`}
                  value={form.end}
                  onChange={(e) => setForm({ ...form, end: e.target.value })}
                />
              </label>
              <label className={`${LABEL} col-span-2`}>
                Time zone
                <select data-testid="session-zone" aria-label="Time zone" className={FIELD} value={form.timeZone} onChange={(e) => setForm({ ...form, timeZone: e.target.value })}>
                  {ZONES.map((z) => (
                    <option key={z} value={z}>
                      {z}
                    </option>
                  ))}
                </select>
              </label>
              <span className={`${LABEL} col-span-2`}>
                Opens on
                <span className="flex items-center gap-1" role="group" aria-label="Opens on">
                  {WEEKDAYS.map((d, i) => {
                    const on = form.weekdays.includes(i + 1);
                    return (
                      <button
                        key={d}
                        type="button"
                        aria-pressed={on}
                        className={`h-7 flex-1 rounded border ${on ? 'border-accent/50 bg-accent/15 text-accent' : 'border-panel-edge text-ink-muted hover:bg-panel-edge'}`}
                        onClick={() => setForm({ ...form, weekdays: on ? form.weekdays.filter((x) => x !== i + 1) : [...form.weekdays, i + 1] })}
                      >
                        {d.slice(0, 2)}
                      </button>
                    );
                  })}
                </span>
              </span>
              <div className="col-span-2 flex items-center gap-3">
                <label className="flex items-center gap-2 text-ink-muted">
                  Colour
                  <input
                    type="color"
                    aria-label="New session colour"
                    className="h-5 w-7 cursor-pointer border-0 bg-transparent p-0"
                    value={form.color}
                    onChange={(e) => setForm({ ...form, color: e.target.value })}
                  />
                </label>
                <button type="submit" data-testid="session-add" className="ml-auto h-7 rounded-md bg-accent px-3 font-semibold text-[#0b1218] hover:bg-accent-strong">
                  Add session
                </button>
              </div>
              {formError !== null && (
                <span data-testid="session-form-error" className="col-span-2 text-down">
                  {formError}
                </span>
              )}
            </form>
          </section>
        </div>

        <div className="flex min-w-0 flex-col gap-4">
          <section className={CARD}>
            <h3 className={HEADING}>Session analytics</h3>
            <label className="flex items-center gap-2 text-ink-muted">
              Session
              <select
                data-testid="session-analytics"
                className="rounded border border-panel-edge bg-panel px-1 py-0.5 text-ink"
                value={setup.analytics ?? ''}
                onChange={(e) => update({ analytics: e.target.value === '' ? null : e.target.value })}
              >
                <option value="">None</option>
                {templates.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name}
                  </option>
                ))}
              </select>
            </label>
            <div className="flex flex-wrap items-center gap-3 text-ink-muted">
              <label className="flex items-center gap-1">
                σ bands
                <input
                  data-testid="session-bands"
                  className="w-16 rounded border border-panel-edge bg-panel px-1 py-0.5 text-ink"
                  value={bandsText}
                  onChange={(e) => onBands(e.target.value)}
                />
              </label>
              <label className="flex items-center gap-1">
                IB minutes
                <input
                  data-testid="session-ib-minutes"
                  type="number"
                  min={1}
                  max={1440}
                  className="w-14 rounded border border-panel-edge bg-panel px-1 py-0.5 text-ink"
                  value={setup.ibMinutes}
                  onChange={(e) => update({ ibMinutes: Math.min(1440, Math.max(1, Math.round(Number(e.target.value) || 1))) })}
                />
              </label>
              <label className="flex items-center gap-1">
                Profile rows
                <input
                  type="number"
                  min={4}
                  max={200}
                  className="w-14 rounded border border-panel-edge bg-panel px-1 py-0.5 text-ink"
                  value={setup.profileRows}
                  onChange={(e) => update({ profileRows: Math.min(200, Math.max(4, Math.round(Number(e.target.value) || 4))) })}
                />
              </label>
            </div>
            <div className="flex flex-wrap gap-3 text-ink-muted">
              {(
                [
                  ['showVwap', 'VWAP'],
                  ['showBands', 'Bands'],
                  ['showIb', 'Initial balance'],
                  ['showProfiles', 'Volume profiles'],
                  ['showMarkers', 'Alert markers'],
                ] as const
              ).map(([key, label]) => (
                <label key={key} className="flex items-center gap-1">
                  <input type="checkbox" data-testid={`session-${key}`} checked={setup[key]} onChange={(e) => update({ [key]: e.target.checked })} />
                  {label}
                </label>
              ))}
            </div>
            <div data-testid="session-summary" className="rounded border border-panel-edge p-2 text-ink-muted">
              {active === null || activeLabel === null ? (
                'No chart selected.'
              ) : active.note !== null ? (
                <span data-testid="session-note">{active.note}</span>
              ) : active.summary === null ? (
                setup.analytics === null ? (
                  `Choose a session to anchor VWAP, bands, the initial balance and profiles on ${activeLabel}.`
                ) : (
                  'Loading the core…'
                )
              ) : (
                <>
                  <div className="text-ink">
                    {active.summary.name} on {activeLabel}: {active.summary.sessions} sessions
                  </div>
                  <div>
                    Last session VWAP{' '}
                    <span data-testid="session-last-vwap" className="text-ink">
                      {price(active.summary.lastVwap)}
                    </span>
                    {active.summary.lastIb !== null && (
                      <>
                        {' '}
                        · IB <span className="text-ink">{price(active.summary.lastIb[0])}</span>–<span className="text-ink">{price(active.summary.lastIb[1])}</span>
                      </>
                    )}
                  </div>
                  <div>
                    {active.scene.shading.length} shaded windows · {active.lines.length} lines · {active.scene.profiles.length} profiles · {active.scene.ib.length} IB ranges
                  </div>
                </>
              )}
            </div>
          </section>

          <section className={CARD}>
            <h3 className={HEADING}>Session alerts</h3>
            <div className="grid grid-cols-2 gap-x-2 gap-y-0.5 text-ink-muted">
              {EVENT_KINDS.map((kind) => (
                <label key={kind} className="flex items-center gap-1">
                  <input
                    type="checkbox"
                    data-testid={`session-alert-${kind}`}
                    checked={setup.alerts.includes(kind)}
                    onChange={(e) => update({ alerts: e.target.checked ? [...setup.alerts, kind] : setup.alerts.filter((k) => k !== kind) })}
                  />
                  {EVENT_LABELS[kind]}
                </label>
              ))}
            </div>
            <div className="flex items-center justify-between border-t border-panel-edge pt-1">
              <span className="text-ink-muted">
                Fired <span data-testid="session-fired-count">{fired.length}</span> · on this chart <span data-testid="session-history-count">{history.length}</span>
              </span>
              {fired.length > 0 && (
                <button type="button" className="text-ink-muted hover:text-ink" onClick={onClearFired}>
                  Clear
                </button>
              )}
            </div>
            <ul data-testid="session-alert-log" className="max-h-64 space-y-0.5 overflow-auto">
              {fired.map((a) => (
                <li key={`${a.pane}:${a.series}:${a.key}`} data-testid="session-fired" className="text-ink">
                  <span className="text-accent">●</span> {time(a.time)} {a.text}
                </li>
              ))}
              {history
                .slice(-100)
                .reverse()
                .map((a) => (
                  <li key={a.key} data-testid="session-history" className="text-ink-muted">
                    {time(a.time)} {a.text}
                  </li>
                ))}
            </ul>
          </section>
        </div>
      </div>
    </div>
  );
}
