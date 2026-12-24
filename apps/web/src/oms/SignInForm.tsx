/**
 * The OMS sign-in form: the top bar's OMS menu shows it, and so does the phone layout (which has
 * no top bar). Both sign in to the same session (`useOms`).
 */

import { LoaderCircle } from 'lucide-react';
import { useState } from 'react';

import { cn } from '../ui/cn.ts';
import { sendsInTheClear } from './address.ts';
import { useOms } from './session.tsx';

const FIELD = 'h-8 w-full rounded-md border border-edge-strong bg-canvas px-2 text-[14px] text-ink placeholder:text-ink-faint focus:outline-none';

export function OmsSignInForm({ onSignedIn, className }: { onSignedIn?: () => void; className?: string }) {
  const { session } = useOms();
  const [url, setUrl] = useState(session.connection.url);
  const [token, setToken] = useState('');
  // Agreed to for one address: another one asks again.
  const [agreed, setAgreed] = useState<string | null>(null);
  const clear = sendsInTheClear(url);
  const busy = session.status === 'connecting';
  return (
    <form
      className={cn('flex flex-col gap-2.5', className)}
      onSubmit={(e) => {
        e.preventDefault();
        void session.signIn(url, token, clear && agreed === url).then((ok) => {
          if (!ok) return;
          setToken('');
          onSignedIn?.();
        });
      }}
    >
      <label className="flex flex-col gap-1 text-[13px] text-ink-muted">
        Address
        <input
          aria-label="OMS URL"
          data-testid="oms-url"
          className={cn(FIELD, 'tnum')}
          value={url}
          spellCheck={false}
          autoComplete="off"
          onChange={(e) => setUrl(e.target.value)}
        />
      </label>
      <label className="flex flex-col gap-1 text-[13px] text-ink-muted">
        Token
        <input
          aria-label="OMS token"
          data-testid="oms-token"
          type="password"
          autoComplete="off"
          placeholder="Paste the bearer token"
          className={FIELD}
          value={token}
          onChange={(e) => setToken(e.target.value)}
        />
      </label>
      <p className="text-[12px] leading-snug text-ink-faint">
        The launcher writes it to <span className="font-mono text-ink-muted">~/.quantterminal/oms.token</span>. This tab keeps it in memory and does not save it.
      </p>
      {clear && (
        <label data-testid="oms-plain-http" className="flex items-start gap-2 text-[13px] leading-snug text-warn">
          <input type="checkbox" className="mt-0.5" checked={agreed === url} onChange={(e) => setAgreed(e.target.checked ? url : null)} />
          This address has no encryption: anyone on the network in between can read the token and place orders with it. Send it anyway.
        </label>
      )}
      {session.error !== null && (
        <p data-testid="oms-error" role="alert" className="text-[13px] text-down">
          {session.error}
        </p>
      )}
      <button
        type="submit"
        data-testid="oms-sign-in"
        disabled={busy || url.trim() === '' || token.trim() === '' || (clear && agreed !== url)}
        className="flex h-8 items-center justify-center gap-2 rounded-md bg-accent text-[14px] font-semibold text-canvas hover:bg-accent-strong disabled:opacity-40"
      >
        {busy && <LoaderCircle className="size-3.5 animate-spin" />}
        {busy ? 'Signing in' : 'Sign in'}
      </button>
    </form>
  );
}
