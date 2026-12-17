/**
 * Pins the OMS attestation key after sign-in: fetched once from `GET /v1/social/ledger/key`,
 * refused unless its id matches its bytes. Badges, track records and ledger entries are then
 * verified against this key in the browser.
 */

import { useEffect, useMemo, useRef, useState } from 'react';

import type { Me } from '../collab/api.ts';
import { omsRequest, type OmsConnection } from '../screener/omsAlerts.ts';
import { checkKey, type AttestationKey } from './attest.ts';

export interface PinnedKey {
  key: AttestationKey | null;
  problem: string | null;
  /** Key id → base64 public key, for `verifyEnvelope` and `verifyLedger`. */
  trusted: ReadonlyMap<string, string>;
}

export function useAttestationKey(oms: OmsConnection, me: Me | null): PinnedKey {
  const [key, setKey] = useState<AttestationKey | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  // Pinned again on each sign-in, from the server signed in to at that moment: editing the
  // address field afterwards does not re-pin.
  const omsRef = useRef(oms);
  omsRef.current = oms;

  useEffect(() => {
    if (me === null) {
      setKey(null);
      setProblem(null);
      return;
    }
    let live = true;
    void (async () => {
      try {
        const verdict = await checkKey(await omsRequest<AttestationKey>(omsRef.current, 'GET', '/v1/social/ledger/key'));
        if (!live) return;
        setKey(verdict.ok ? verdict.value : null);
        setProblem(verdict.ok ? null : verdict.problem);
      } catch (error) {
        if (live) setProblem(error instanceof Error ? error.message : String(error));
      }
    })();
    return () => {
      live = false;
    };
  }, [me]);

  const trusted = useMemo(() => (key === null ? new Map<string, string>() : new Map([[key.key_id, key.public_key]])), [key]);
  return { key, problem, trusted };
}
