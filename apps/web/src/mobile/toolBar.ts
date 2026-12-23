/** The small bar of favorite drawing tools over a phone's chart: what is on it, where it is, whether it shows. */

import { useCallback, useEffect, useMemo, useState } from 'react';

import { TOOL_LABELS, type ChartTool } from '../drawings/model.ts';
import { readStored, writeStored } from './storage.ts';

const KEY = 'qt.phone.tool-bar';
/** More would not fit beside each other on a small phone. */
export const MAX_BAR_TOOLS = 5;

export interface ToolBarState {
  shown: boolean;
  tools: readonly ChartTool[];
  /** Its place as shares of the free space, from the left and from the top. */
  x: number;
  y: number;
}

export const FIRST_BAR: ToolBarState = { shown: true, tools: ['rectangle', 'long_position', 'short_position', 'hline', 'date_price_range'], x: 0.6, y: 0.14 };

const share = (v: unknown, otherwise: number): number => (typeof v === 'number' && v >= 0 && v <= 1 ? v : otherwise);

/** What storage holds; anything it cannot read becomes the bar of the first visit. */
export function readToolBar(raw: string | null): ToolBarState {
  let stored: unknown;
  try {
    stored = JSON.parse(raw ?? 'null');
  } catch {
    return FIRST_BAR;
  }
  if (typeof stored !== 'object' || stored === null) return FIRST_BAR;
  const v = stored as Record<string, unknown>;
  const tools = Array.isArray(v.tools) ? [...new Set(v.tools.filter((t): t is ChartTool => typeof t === 'string' && Object.hasOwn(TOOL_LABELS, t)))].slice(0, MAX_BAR_TOOLS) : FIRST_BAR.tools;
  return { shown: v.shown !== false, tools, x: share(v.x, FIRST_BAR.x), y: share(v.y, FIRST_BAR.y) };
}

/** `tools` with `tool` put on the bar or taken off it. On a full bar it takes the place of the last one. */
export function toggleTool(tools: readonly ChartTool[], tool: ChartTool): readonly ChartTool[] {
  return tools.includes(tool) ? tools.filter((t) => t !== tool) : [...tools.slice(0, MAX_BAR_TOOLS - 1), tool];
}

export interface ToolBarBook extends ToolBarState {
  show: (on: boolean) => void;
  toggle: (tool: ChartTool) => void;
  move: (x: number, y: number) => void;
}

export function useToolBar(): ToolBarBook {
  const [state, setState] = useState(() => readToolBar(readStored(KEY)));
  useEffect(() => writeStored(KEY, JSON.stringify(state)), [state]);
  const show = useCallback((shown: boolean) => setState((s) => ({ ...s, shown })), []);
  const toggle = useCallback((tool: ChartTool) => setState((s) => ({ ...s, shown: true, tools: toggleTool(s.tools, tool) })), []);
  const move = useCallback((x: number, y: number) => setState((s) => ({ ...s, x, y })), []);
  return useMemo(() => ({ ...state, show, toggle, move }), [state, show, toggle, move]);
}
