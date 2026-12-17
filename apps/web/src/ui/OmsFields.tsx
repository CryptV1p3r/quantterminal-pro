/** The OMS address and bearer token fields the server-backed panels share (React state only). */

import type { OmsConnection } from '../screener/omsAlerts.ts';

export const input = 'rounded border border-panel-edge bg-panel px-1.5 py-0.5';
export const button = 'rounded border border-panel-edge px-2 py-0.5 hover:bg-panel-edge disabled:opacity-40';
export const card = 'flex min-w-0 flex-col gap-1.5 rounded border border-panel-edge bg-panel p-2';

export function OmsFields({ oms, onOms, testId }: { oms: OmsConnection; onOms: (oms: OmsConnection) => void; testId: string }) {
  return (
    <>
      <input aria-label="OMS URL" data-testid={`${testId}-oms-url`} className={`${input} w-40`} value={oms.url} onChange={(e) => onOms({ ...oms, url: e.target.value })} />
      <input
        aria-label="OMS token"
        data-testid={`${testId}-oms-token`}
        type="password"
        autoComplete="off"
        placeholder="token"
        className={`${input} w-28`}
        value={oms.token}
        onChange={(e) => onOms({ ...oms, token: e.target.value })}
      />
    </>
  );
}
