/**
 * Screener alerts on the OMS server, which keeps scanning with no browser open and can sign
 * webhooks. The server receives the English query and compiles it itself; no SQL leaves the
 * browser. The bearer token is passed in from React state and never stored.
 */

import type { AlertTrigger, ScreenOptions } from './alerts.ts';

export interface OmsConnection {
  url: string;
  token: string;
}

export interface OmsAlert {
  alert_id: string;
  name: string;
  query: string;
  options: Record<string, string>;
  trigger: AlertTrigger;
  interval_s: number;
  webhook: boolean;
  enabled: boolean;
  created_at: number;
  updated_at: number;
  last_run_at: number | null;
  last_matches: number | null;
  last_elapsed_ms: number | null;
  last_error: string | null;
}

export interface OmsAlertEvent {
  seq: number;
  alert_id: string;
  name: string;
  query: string;
  kind: 'triggered' | 'error' | 'recovered';
  ts: number;
  matches: number;
  entered: Record<string, unknown>[];
  entered_count: number;
  left: { symbol: string; venue: string }[];
  left_count: number;
  elapsed_ms: number | null;
  error: string | null;
  webhook: Record<string, unknown> | null;
}

/** An OMS refusal, with the compile error's span when the server's compiler rejected the query. */
export class OmsError extends Error {
  readonly status: number;
  readonly span: [number, number] | null;
  /** The parsed response body, when the OMS sent one. */
  body: unknown = null;

  constructor(message: string, status: number, span: [number, number] | null = null) {
    super(message);
    this.name = 'OmsError';
    this.status = status;
    this.span = span;
  }
}

const TIMEOUT_MS = 15_000;

/** Base URL without trailing slashes; only http(s). */
export function omsBase(url: string): string {
  const trimmed = url.trim().replace(/\/+$/, '');
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new OmsError('the OMS address is not a URL', 0);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new OmsError('the OMS address must be http or https', 0);
  return trimmed;
}

/** The error a failed response carries (`{"detail": ...}` from the OMS). */
export function omsError(status: number, body: unknown): OmsError {
  const detail = typeof body === 'object' && body !== null ? (body as { detail?: unknown }).detail : undefined;
  if (typeof detail === 'string') return new OmsError(detail, status);
  if (typeof detail === 'object' && detail !== null) {
    const d = detail as { message?: unknown; start?: unknown; end?: unknown };
    if (typeof d.message === 'string') {
      return new OmsError(d.message, status, typeof d.start === 'number' && typeof d.end === 'number' ? [d.start, d.end] : null);
    }
    if (Array.isArray(detail)) {
      const first = detail[0] as { msg?: unknown; loc?: unknown } | undefined;
      if (first !== undefined && typeof first.msg === 'string') {
        return new OmsError(`${Array.isArray(first.loc) ? `${first.loc.join('.')}: ` : ''}${first.msg}`, status);
      }
    }
  }
  return new OmsError(`the OMS answered ${status}`, status);
}

/** One JSON call to the OMS API with the bearer token from React state; refusals become `OmsError`. */
export async function omsRequest<T>(conn: OmsConnection, method: string, path: string, body?: unknown): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetch(`${omsBase(conn.url)}${path}`, {
      method,
      headers: {
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...(conn.token === '' ? {} : { Authorization: `Bearer ${conn.token}` }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: controller.signal,
    });
  } catch (error) {
    if (error instanceof OmsError) throw error;
    throw new OmsError(controller.signal.aborted ? 'the OMS did not answer in time' : 'the OMS is unreachable (is it running, and is this page in server.cors_origins?)', 0);
  } finally {
    clearTimeout(timer);
  }
  if (response.status === 204) return undefined as T;
  const text = await response.text();
  let parsed: unknown = null;
  try {
    parsed = text === '' ? null : JSON.parse(text);
  } catch {
    parsed = null;
  }
  if (!response.ok) {
    const error = omsError(response.status, parsed);
    error.body = parsed;
    throw error;
  }
  return parsed as T;
}

export function createOmsAlert(
  conn: OmsConnection,
  fields: { name?: string; query: string; options: ScreenOptions; trigger: AlertTrigger; intervalS: number; webhook: boolean },
): Promise<OmsAlert> {
  return omsRequest(conn, 'POST', '/v1/alerts', {
    query: fields.query,
    ...(fields.name === undefined || fields.name.trim() === '' ? {} : { name: fields.name.trim() }),
    ...fields.options,
    trigger: fields.trigger,
    interval_s: fields.intervalS,
    webhook: fields.webhook,
  });
}

export const listOmsAlerts = (conn: OmsConnection) => omsRequest<OmsAlert[]>(conn, 'GET', '/v1/alerts');

export const deleteOmsAlert = (conn: OmsConnection, id: string) => omsRequest<void>(conn, 'DELETE', `/v1/alerts/${encodeURIComponent(id)}`);

export const setOmsAlertEnabled = (conn: OmsConnection, id: string, enabled: boolean) =>
  omsRequest<OmsAlert>(conn, 'PATCH', `/v1/alerts/${encodeURIComponent(id)}`, { enabled });

/** Events after `after` (oldest first), or the latest ones (newest first). */
export const omsAlertEvents = (conn: OmsConnection, after: number | null) =>
  omsRequest<OmsAlertEvent[]>(conn, 'GET', `/v1/alerts/events${after === null ? '?limit=50' : `?after=${after}&limit=200`}`);
