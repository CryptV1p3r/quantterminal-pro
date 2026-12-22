import type { NormalizedBar } from '@quantterminal/sdk';
import { useCallback, useEffect, useMemo, useReducer, useRef, useState, type RefObject } from 'react';

import {
  ReplayEngine,
  playbackSteps,
  type OrderRequest,
  type RecordedTrade,
  type ReplayCosts,
  type ReplayMode,
  type ReplaySnapshot,
} from './engine.ts';

/** A replay running in one pane. */
export interface ReplaySession {
  engine: ReplayEngine;
  paneId: string;
  /** Series key of the pane when the replay started. */
  key: string;
}

export interface StartReplay {
  bars: readonly NormalizedBar[];
  start: number;
  paneId: string;
  key: string;
  mode: ReplayMode;
  costs: ReplayCosts;
  recorded?: ReadonlyMap<number, readonly RecordedTrade[]>;
}

export interface ReplayControls {
  session: ReplaySession | null;
  snapshot: ReplaySnapshot | null;
  playing: boolean;
  speed: number;
  mode: ReplayMode;
  start(options: StartReplay): void;
  stop(): void;
  stepForward(): void;
  stepBack(): void;
  setMode(mode: ReplayMode): void;
  setSpeed(speed: number): void;
  togglePlay(): void;
  /** Places an order; returns the refusal reason, or `null` once placed. */
  place(request: OrderRequest): string | null;
  cancel(id: string): void;
  /** The chart waits for a click on the bar to start from. */
  picking: boolean;
  setPicking(on: boolean): void;
  /** Called with the time of the clicked bar; set by the panel, which knows how the replay is to be run. */
  onPicked: RefObject<((time: number) => void) | null>;
}

/** Replay state for the workspace: one session at a time, played back on animation frames. */
export function useReplay(): ReplayControls {
  const [session, setSession] = useState<ReplaySession | null>(null);
  const [version, bump] = useReducer((n: number) => n + 1, 0);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState(1);
  const [mode, setModeState] = useState<ReplayMode>('bar');
  const carry = useRef(0);
  const [picking, setPicking] = useState(false);
  const onPicked = useRef<((time: number) => void) | null>(null);

  const snapshot = useMemo(() => (session === null ? null : session.engine.snapshot()), [session, version]);

  useEffect(() => {
    if (!playing || session === null) return undefined;
    let frame = 0;
    let last = performance.now();
    carry.current = 0;
    const tick = (now: number) => {
      const due = playbackSteps(carry.current, now - last, speed);
      last = now;
      carry.current = due.carry;
      let moved = false;
      for (let i = 0; i < due.steps; i += 1) moved = session.engine.stepForward() || moved;
      if (moved) bump();
      if (session.engine.done) {
        setPlaying(false);
        return;
      }
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [playing, session, speed]);

  const start = useCallback((options: StartReplay) => {
    const engine = new ReplayEngine(options.bars, options.start, {
      mode: options.mode,
      costs: options.costs,
      ...(options.recorded === undefined ? {} : { recorded: options.recorded }),
    });
    setModeState(options.mode);
    setPlaying(false);
    setPicking(false);
    setSession({ engine, paneId: options.paneId, key: options.key });
    bump();
  }, []);

  const stop = useCallback(() => {
    setPlaying(false);
    setSession(null);
  }, []);

  const step = useCallback(
    (forward: boolean) => {
      if (session === null) return;
      setPlaying(false);
      if (forward ? session.engine.stepForward() : session.engine.stepBack()) bump();
    },
    [session],
  );

  return {
    session,
    snapshot,
    playing,
    speed,
    mode,
    start,
    stop,
    stepForward: () => step(true),
    stepBack: () => step(false),
    setMode: (next) => {
      setModeState(next);
      if (session !== null) session.engine.mode = next;
    },
    setSpeed,
    togglePlay: () => {
      if (session === null) return;
      if (!playing && session.engine.done) return;
      setPlaying(!playing);
    },
    place: (request) => {
      if (session === null) return 'no replay running';
      try {
        session.engine.place(request);
        bump();
        return null;
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
    },
    cancel: (id) => {
      if (session !== null && session.engine.cancel(id)) bump();
    },
    picking,
    setPicking,
    onPicked,
  };
}
