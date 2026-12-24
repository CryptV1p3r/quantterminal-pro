/** The workstation's keyboard. `ShortcutsDialog` lists the same keys: change both together. */

import { useEffect, useRef } from 'react';

import type { ChartTool } from '../drawings/model.ts';

export interface ShortcutActions {
  palette: () => void;
  undo: () => void;
  redo: () => void;
  tool: (tool: ChartTool) => void;
  /** Back to the cursor, nothing selected; leaves a maximized chart. */
  escape: () => void;
  /** Whether a drawing is selected (Delete, arrows and Ctrl+C act on it). */
  selected: () => boolean;
  deleteSelected: () => void;
  copy: () => boolean;
  paste: () => boolean;
  /** A letter opens symbol search with it, a digit the interval box. */
  search: (text: string) => void;
  interval: (digit: string) => void;
  indicators: () => void;
  resetView: () => void;
  goTo: () => void;
  newest: () => void;
  maximize: () => void;
  invert: () => void;
  scale: (mode: 'log' | 'percent') => void;
  watchlist: () => void;
  alert: () => void;
  snapshot: () => void;
  hideDrawings: () => void;
  saveLayout: () => void;
  fullScreen: () => void;
  shortcuts: () => void;
  /** Arrow keys: `dx` bars and `dy` steps up; `far` with Ctrl. */
  arrow: (dx: number, dy: number, far: boolean) => boolean;
  /** Plays or steps the running replay; `false` when there is none. */
  replay: (move: ReplayMove) => boolean;
}

/** The same keys while a page hides the chart: what acts on the chart does nothing. */
export function withoutChart(actions: ShortcutActions): ShortcutActions {
  const none = () => undefined;
  const no = () => false;
  return {
    ...actions,
    ...{ undo: none, redo: none, tool: none, escape: none, selected: no, deleteSelected: none, copy: no, paste: no, interval: none, indicators: none, resetView: none, goTo: none },
    ...{ newest: none, maximize: none, invert: none, scale: none, alert: none, snapshot: none, hideDrawings: none, saveLayout: none, arrow: no, replay: no },
  };
}

export type ReplayMove = 'play' | 'forward' | 'back';

/** Alt with a key, by `KeyboardEvent.code` (letters move around between keyboard layouts and Alt changes them on a Mac). */
const ALT_TOOLS: Record<string, ChartTool> = { KeyT: 'trendline', KeyH: 'hline', KeyJ: 'hray', KeyV: 'vline', KeyC: 'crossline', KeyF: 'fib', KeyB: 'brush' };
const ARROWS: Record<string, readonly [number, number]> = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, 1], ArrowDown: [0, -1] };
/** With Shift, arrow keys drive a running replay. */
const REPLAY_KEYS: Record<string, ReplayMove> = { ArrowDown: 'play', ArrowRight: 'forward', ArrowLeft: 'back' };

const isTyping = (target: EventTarget | null) => target instanceof HTMLElement && (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName));
/** A dialog or menu on screen takes the keyboard. */
const OPEN_LAYER = '[role="dialog"]:not([data-state="closed"], [data-floating]), [role="menu"]';
/** A settings window beside the chart takes it only while it is being used itself. */
const inWindow = (target: EventTarget | null) => target instanceof Element && target.closest('[data-floating]') !== null;
/** Parts of the page where arrow keys already mean something: panels scroll, sliders move. */
const OWN_ARROWS = 'aside, [data-testid="dock"], [role="slider"], [role="listbox"], [role="separator"]';

/** What `event` asks for, or `null`. Exported for tests. */
export function shortcutOf(event: Pick<KeyboardEvent, 'key' | 'code' | 'altKey' | 'ctrlKey' | 'metaKey' | 'shiftKey'>): ((a: ShortcutActions) => boolean | void) | null {
  const { key, code, altKey: alt, shiftKey: shift } = event;
  const mod = event.ctrlKey || event.metaKey;
  if (mod && alt) {
    if (code === 'KeyH') return (a) => a.hideDrawings();
    if (code === 'KeyS') return (a) => a.snapshot();
    return null;
  }
  const arrow = ARROWS[code];
  if (mod) {
    if (code === 'KeyZ') return (a) => (shift ? a.redo() : a.undo());
    if (code === 'KeyY') return (a) => a.redo();
    if (code === 'KeyS') return (a) => a.saveLayout();
    if (code === 'KeyC') return (a) => a.copy();
    if (code === 'KeyV') return (a) => a.paste();
    if (key === '/') return (a) => a.shortcuts();
    if (arrow !== undefined) return (a) => a.arrow(arrow[0], arrow[1], true);
    return null;
  }
  if (alt) {
    if (shift) {
      if (code === 'KeyR') return (a) => a.tool('rectangle');
      if (code === 'ArrowRight') return (a) => a.newest();
      return null;
    }
    const tool = ALT_TOOLS[code];
    if (tool !== undefined) return (a) => a.tool(tool);
    switch (code) {
      case 'KeyR':
        return (a) => a.resetView();
      case 'KeyG':
        return (a) => a.goTo();
      case 'KeyI':
        return (a) => a.invert();
      case 'KeyL':
        return (a) => a.scale('log');
      case 'KeyP':
        return (a) => a.scale('percent');
      case 'KeyA':
        return (a) => a.alert();
      case 'KeyW':
        return (a) => a.watchlist();
      case 'Enter':
        return (a) => a.maximize();
      default:
        return null;
    }
  }
  if (shift && arrow !== undefined) {
    const move = REPLAY_KEYS[code];
    // Without a replay, Shift changes nothing about an arrow key.
    return (a) => (move !== undefined && a.replay(move) ? true : a.arrow(arrow[0], arrow[1], false));
  }
  if (arrow !== undefined) return (a) => a.arrow(arrow[0], arrow[1], false);
  if (key === 'Delete' || key === 'Backspace') return (a) => (a.selected() ? (a.deleteSelected(), true) : false);
  if (key === 'Escape') return (a) => (a.escape(), false);
  if (key === '/') return (a) => a.indicators();
  if (key === '?') return (a) => a.shortcuts();
  if (shift && code === 'KeyF') return (a) => a.fullScreen();
  if (/^[1-9]$/.test(key)) return (a) => a.interval(key);
  if (/^\p{L}$/u.test(key)) return (a) => a.search(key.toUpperCase());
  return null;
}

/** Runs `actions` from the keyboard, except while something is being typed or a dialog or menu is open. */
export function useShortcuts(actions: ShortcutActions): void {
  const latest = useRef(actions);
  latest.current = actions;
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.isComposing) return;
      if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        latest.current.palette();
        return;
      }
      if (isTyping(event.target)) return;
      const run = shortcutOf(event);
      if (run === null) return;
      if (event.key !== 'Escape' && (inWindow(event.target) || document.querySelector(OPEN_LAYER) !== null)) return;
      if (event.code.startsWith('Arrow') && event.target instanceof Element && event.target.closest(OWN_ARROWS) !== null) {
        // The replay's own panel keeps its keys.
        const move = event.shiftKey ? REPLAY_KEYS[event.code] : undefined;
        if (move !== undefined && latest.current.replay(move)) event.preventDefault();
        return;
      }
      // `false`: there was nothing to do, so the browser keeps the key.
      if (run(latest.current) !== false) event.preventDefault();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
}
