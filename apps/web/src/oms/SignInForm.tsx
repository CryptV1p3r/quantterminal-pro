/**
 * The OMS sign-in form: the top bar's OMS menu shows it, and so does the phone layout (which has
 * no top bar). Both sign in to the same session (`useOms`).
 */

import { LoaderCircle } from 'lucide-react';
import { useState } from 'react';

import { cn } from '../ui/cn.ts';
import { useOms } from './session.tsx';

const FIELD = 'h-8 w-full rounded-md border border-edge-strong bg-canvas px-2 text-[13px] text-ink placeholder:text-ink-faint focus:border-accent focus:outline-none';

export function OmsSignInForm({ onSignedIn, className }: { onSignedIn?: () => void; className?: string }) {
  const { session } = useOms();
  const [url, setUrl] = useState(session.connection.url);
  const [token, setToken] = useState('');
  const busy = session.status === 'connecting';
  return (
    <form
      className={cn('flex flex-col gap-2.5', className)}
      onSubmit={(e) => {
        e.preventDefault();
        void session.signIn(url, token).then((ok) => {
          if (!ok) return;
          setToken('');
          onSignedIn?.();
        });
      }}
    >
      <label className="flex flex-col gap-1 text-[12px] text-ink-muted">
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
      <label className="flex flex-col gap-1 text-[12px] text-ink-muted">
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
      <p className="text-[11px] leading-snug text-ink-faint">
        The launcher writes it to <span className="font-mono text-ink-muted">~/.quantterminal/oms.token</span>. It stays in this tab&apos;s memory and is never saved.
      </p>
      {session.error !== null && (
        <p data-testid="oms-error" role="alert" className="text-[12px] text-down">
          {session.error}
        </p>
      )}
      <button
        type="submit"
        data-testid="oms-sign-in"
        disabled={busy || url.trim() === '' || token.trim() === ''}
        className="flex h-8 items-center justify-center gap-2 rounded-md bg-accent text-[13px] font-semibold text-[#0b1218] hover:bg-accent-strong disabled:opacity-40"
      >
        {busy && <LoaderCircle className="size-3.5 animate-spin" />}
        {busy ? 'Signing in' : 'Sign in'}
      </button>
    </form>
  );
}
