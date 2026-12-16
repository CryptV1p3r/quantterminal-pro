/**
 * Smart alerts on the OMS: English rules the server compiles and evaluates on its own lake,
 * with an optional bracket the alert sends when it fires (Alert → Bracket), webhooks and Web
 * Push. Only the English text and the bracket template leave the browser; the bearer token
 * comes from React state and is never stored.
 */

import type { AlertNodeState } from '@quantterminal/quant-wasm';

import { omsRequest, type OmsConnection } from '../screener/omsAlerts.ts';

export type Side = 'BUY' | 'SELL';

export interface StopRule {
  kind: 'percent' | 'atr';
  value: number;
  atr_period?: number;
}

export interface TargetRule {
  r: number;
  qty_fraction: number;
}

/** The bracket an armed alert sends when it fires on the latest bar. */
export interface BracketAction {
  account_id: string;
  venue: string;
  symbol: string;
  side: Side;
  qty: number;
  entry_type: 'MARKET' | 'LIMIT';
  limit_offset_bps: number;
  stop: StopRule;
  targets: TargetRule[];
  trailing?: { trail_type: 'PERCENT' | 'ABSOLUTE'; trail_value: number } | null;
  strategy_hash?: string | null;
  armed: boolean;
  max_fires: number;
  fired?: number;
}

export interface SmartAlert {
  alert_id: string;
  name: string;
  text: string;
  explain: string;
  symbol: string;
  venue: string;
  timeframe: string;
  trigger: 'edge' | 'every_bar';
  interval_s: number;
  cooldown_s: number;
  webhook: boolean;
  push: boolean;
  enabled: boolean;
  action: BracketAction | null;
  created_at: number;
  updated_at: number;
  last_run_at: number | null;
  last_bar_ts: number | null;
  last_value: number | null;
  last_fired_bar_ts: number | null;
  fired_count: number;
  last_error: string | null;
}

export interface BracketPlan {
  side: Side;
  qty: number;
  entry_type: string;
  entry_price: number;
  stop_price: number;
  target_prices: number[];
  risk_per_unit: number;
}

export interface ActionOutcome {
  status: 'pending' | 'submitted' | 'failed' | 'skipped' | 'abandoned';
  order_id: string | null;
  account_id: string | null;
  venue: string | null;
  reason: string | null;
  plan: BracketPlan | null;
}

export interface SmartAlertEvent {
  seq: number;
  alert_id: string;
  name: string;
  text: string;
  explain: string;
  symbol: string;
  venue: string;
  timeframe: string;
  kind: 'fired' | 'error' | 'recovered';
  ts: number;
  bar_ts: number | null;
  close: number | null;
  state: AlertNodeState | null;
  missing: string[];
  error: string | null;
  action: ActionOutcome | null;
  webhook: Record<string, unknown> | null;
  push: Record<string, unknown> | null;
}

/** What a new alert carries. */
export interface SmartAlertFields {
  text: string;
  name?: string;
  symbol?: string;
  venue?: string;
  timeframe?: string;
  trigger: 'edge' | 'every_bar';
  interval_s?: number;
  cooldown_s: number;
  webhook: boolean;
  push: boolean;
  action: BracketAction | null;
}

const path = (id: string, rest = '') => `/v1/smart-alerts/${encodeURIComponent(id)}${rest}`;

export const createSmartAlert = (conn: OmsConnection, fields: SmartAlertFields) =>
  omsRequest<SmartAlert>(conn, 'POST', '/v1/smart-alerts', fields);

export const listSmartAlerts = (conn: OmsConnection) => omsRequest<SmartAlert[]>(conn, 'GET', '/v1/smart-alerts');

export const armSmartAlert = (conn: OmsConnection, id: string, armed: boolean) =>
  omsRequest<SmartAlert>(conn, 'POST', path(id, '/arm'), { armed });

export const runSmartAlert = (conn: OmsConnection, id: string) =>
  omsRequest<{ alert: SmartAlert; event: SmartAlertEvent | null }>(conn, 'POST', path(id, '/run'));

export const deleteSmartAlert = (conn: OmsConnection, id: string) => omsRequest<void>(conn, 'DELETE', path(id));

export const setSmartAlertEnabled = (conn: OmsConnection, id: string, enabled: boolean) =>
  omsRequest<SmartAlert>(conn, 'PATCH', path(id), { enabled });

/** Events of every smart alert after `after` (oldest first), or the latest (newest first). */
export const smartAlertEvents = (conn: OmsConnection, after: number | null) =>
  omsRequest<SmartAlertEvent[]>(conn, 'GET', `/v1/smart-alerts/events${after === null ? '?limit=50' : `?after=${after}&limit=200`}`);

/** One line for a fire, as the toast and the event list show it. */
export function smartEventText(event: SmartAlertEvent): string {
  if (event.kind === 'error') return `${event.name}: ${event.error ?? 'evaluation failed'}`;
  if (event.kind === 'recovered') return `${event.name}: evaluating again`;
  const action = event.action;
  const bracket =
    action === null
      ? ''
      : action.status === 'submitted'
        ? `; bracket ${action.order_id ?? ''} sent to ${action.venue ?? ''}`
        : `; bracket ${action.status}${action.reason === null ? '' : ` (${action.reason})`}`;
  return `${event.name} fired on ${event.symbol} ${event.timeframe} at ${event.close ?? '—'}${bracket}`;
}

// -- Web Push --------------------------------------------------------------------------------

function base64UrlBytes(text: string): Uint8Array<ArrayBuffer> {
  const padded = text.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(text.length / 4) * 4, '=');
  const raw = atob(padded);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

/** Whether this browser can receive Web Push (service workers, PushManager, a secure context). */
export function pushSupported(): boolean {
  return typeof window !== 'undefined' && window.isSecureContext && 'serviceWorker' in navigator && 'PushManager' in window;
}

/**
 * Subscribes this browser to the OMS's notifications: registers `/push-sw.js`, asks for
 * permission, subscribes with the server's VAPID key and registers the subscription.
 */
export async function subscribeToPush(conn: OmsConnection, label: string): Promise<void> {
  if (!pushSupported()) throw new Error('this browser cannot receive push notifications here (it needs HTTPS or localhost)');
  const { public_key: key } = await omsRequest<{ public_key: string }>(conn, 'GET', '/v1/push/vapid');
  if ((await Notification.requestPermission()) !== 'granted') throw new Error('notifications are blocked for this page');
  const registration = await navigator.serviceWorker.register('/push-sw.js');
  await navigator.serviceWorker.ready;
  const subscription = await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: base64UrlBytes(key) });
  await omsRequest(conn, 'POST', '/v1/push/subscriptions', { ...subscription.toJSON(), label });
}
