/**
 * The workstation's one OMS sign-in. Every server-backed panel (paper ticket, smart alerts,
 * screener alerts, risk, tester graduation, rooms, ledger, marketplace, offline workspace) reads
 * the same connection from here instead of keeping its own address and token fields.
 *
 * Signing in checks the token with `GET /v1/me` and then reads `GET /health` for the venues the
 * OMS trades, so the top bar can say whether it is a paper-only OMS. The bearer token lives in
 * React state only, never in storage; the address (not a secret) is remembered between visits.
 */

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';

import { unsubscribeFromPush } from '../alerts/push.ts';
import { whoAmI, type Me } from '../collab/api.ts';
import { forgetWorkspace } from '../offline/workspaceKey.ts';
import { OmsError, omsRequest, type OmsConnection } from '../screener/omsAlerts.ts';
import { sendsInTheClear } from './address.ts';

export const DEFAULT_OMS_URL = 'http://127.0.0.1:8710';
const URL_KEY = 'qt.oms.url';

export type OmsStatus = 'signed-out' | 'connecting' | 'connected' | 'unreachable';

export interface OmsVenues {
  all: readonly string[];
  simulated: readonly string[];
}

export interface OmsSession {
  /** The address and token requests go to (the token is empty until a sign-in). */
  connection: OmsConnection;
  status: OmsStatus;
  me: Me | null;
  /** The venues `/health` reported at sign-in, or `null` when it did not answer. */
  venues: OmsVenues | null;
  error: string | null;
  /** `inTheClear`: the user agreed to send the token over a network without encryption. */
  signIn(url: string, token: string, inTheClear?: boolean): Promise<boolean>;
  /** Checks the signed-in token again (after a restart of the OMS, say). */
  refresh(): Promise<void>;
  /** Ends the session, this browser's push notifications and the user's workspace, unlike a refused token or a reload, which keep it for offline work. */
  signOut(): void;
}

/** What the top bar says about the session. */
export function sessionLabel(session: Pick<OmsSession, 'status' | 'venues'>, online: boolean): { text: string; tone: 'off' | 'busy' | 'ok' | 'paper' | 'down' } {
  if (session.status === 'connecting') return { text: 'Connecting', tone: 'busy' };
  if (session.status === 'signed-out') return { text: 'Connect OMS', tone: 'off' };
  if (!online || session.status === 'unreachable') return { text: 'Offline', tone: 'down' };
  const v = session.venues;
  if (v !== null && v.all.length > 0 && v.all.every((name) => v.simulated.includes(name))) return { text: 'Paper', tone: 'paper' };
  return { text: 'Connected', tone: 'ok' };
}

function loadUrl(): string {
  try {
    return window.localStorage.getItem(URL_KEY) ?? DEFAULT_OMS_URL;
  } catch {
    return DEFAULT_OMS_URL;
  }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function readVenues(conn: OmsConnection): Promise<OmsVenues | null> {
  try {
    const health = await omsRequest<{
      venues?: unknown;
      simulated_venues?: unknown;
    }>(conn, 'GET', '/health');
    const list = (x: unknown) => (Array.isArray(x) ? x.filter((v): v is string => typeof v === 'string') : []);
    return {
      all: list(health.venues),
      simulated: list(health.simulated_venues),
    };
  } catch {
    return null;
  }
}

export function useOmsSession(): OmsSession {
  const [connection, setConnection] = useState<OmsConnection>(() => ({
    url: loadUrl(),
    token: '',
  }));
  const [status, setStatus] = useState<OmsStatus>('signed-out');
  const [me, setMe] = useState<Me | null>(null);
  const [venues, setVenues] = useState<OmsVenues | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Answers to an older sign-in (or one signed out of since) are dropped.
  const attempt = useRef(0);

  const signIn = useCallback(async (url: string, token: string, inTheClear = false) => {
    if (sendsInTheClear(url) && !inTheClear) {
      setError('This address has no encryption. Agree to send the token that way, or use https.');
      return false;
    }
    const id = ++attempt.current;
    const conn = { url: url.trim(), token: token.trim() };
    setStatus('connecting');
    setError(null);
    try {
      const who = await whoAmI(conn);
      const reported = await readVenues(conn);
      if (id !== attempt.current) return false;
      setConnection(conn);
      setMe(who);
      setVenues(reported);
      setStatus('connected');
      try {
        window.localStorage.setItem(URL_KEY, conn.url);
      } catch {
        // Storage unavailable: the address lasts for this page.
      }
      return true;
    } catch (e) {
      if (id !== attempt.current) return false;
      setConnection({ url: conn.url, token: '' });
      setMe(null);
      setVenues(null);
      setStatus('signed-out');
      setError(e instanceof OmsError && e.status === 401 ? 'The OMS refused this token.' : message(e));
      return false;
    }
  }, []);

  const refresh = useCallback(async () => {
    if (connection.token === '') return;
    const id = attempt.current;
    try {
      const who = await whoAmI(connection);
      if (id !== attempt.current) return;
      setMe(who);
      setStatus('connected');
      setError(null);
    } catch (e) {
      if (id !== attempt.current) return;
      if (e instanceof OmsError && e.status === 0) {
        setStatus('unreachable');
        setError(e.message);
      } else {
        setConnection((c) => ({ ...c, token: '' }));
        setMe(null);
        setVenues(null);
        setStatus('signed-out');
        setError(message(e));
      }
    }
  }, [connection]);

  const signOut = useCallback(() => {
    attempt.current += 1;
    forgetWorkspace();
    // Its request keeps the token it was made with.
    if (connection.token !== '') void unsubscribeFromPush(connection).catch(() => undefined);
    setConnection({ url: connection.url, token: '' });
    setMe(null);
    setVenues(null);
    setStatus('signed-out');
    setError(null);
  }, [connection]);

  return useMemo(() => ({ connection, status, me, venues, error, signIn, refresh, signOut }), [connection, status, me, venues, error, signIn, refresh, signOut]);
}

interface OmsContextValue {
  session: OmsSession;
  /** Opens the top bar's OMS menu (the "Connect OMS" buttons in panels call this). */
  openMenu: () => void;
}

const OmsContext = createContext<OmsContextValue | null>(null);

export function OmsProvider({ session, openMenu, children }: OmsContextValue & { children: ReactNode }) {
  const value = useMemo(() => ({ session, openMenu }), [session, openMenu]);
  return <OmsContext value={value}>{children}</OmsContext>;
}

export function useOms(): OmsContextValue {
  const value = useContext(OmsContext);
  if (value === null) throw new Error('useOms outside OmsProvider');
  return value;
}

/** Whether the browser reports a network (the OMS label reads Offline without one). */
export function useOnline(): boolean {
  const [online, setOnline] = useState(() => (typeof navigator === 'undefined' ? true : navigator.onLine));
  useEffect(() => {
    const up = () => setOnline(true);
    const down = () => setOnline(false);
    window.addEventListener('online', up);
    window.addEventListener('offline', down);
    return () => {
      window.removeEventListener('online', up);
      window.removeEventListener('offline', down);
    };
  }, []);
  return online;
}
