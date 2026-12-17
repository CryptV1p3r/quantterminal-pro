import { useEffect, useMemo, useRef, useState } from 'react';

import { rankCommands, type Command } from './commands.ts';

interface CommandPaletteProps {
  commands: readonly Command[];
  onClose: () => void;
}

/** The Cmd/Ctrl+K palette: type to filter every workspace command, Enter runs the highlighted one. */
export function CommandPalette({ commands, onClose }: CommandPaletteProps) {
  const [query, setQuery] = useState('');
  const [highlight, setHighlight] = useState(0);
  const listRef = useRef<HTMLUListElement>(null);
  const matches = useMemo(() => rankCommands(commands, query), [commands, query]);

  useEffect(() => setHighlight(0), [query]);
  useEffect(() => {
    listRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [highlight]);

  function run(command: Command | undefined) {
    if (command === undefined) return;
    onClose();
    command.run();
  }

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center bg-black/50 pt-24" onPointerDown={onClose}>
      <div
        data-testid="command-palette"
        role="dialog"
        aria-label="Command palette"
        className="w-[36rem] max-w-[90vw] overflow-hidden rounded-lg border border-panel-edge bg-panel-raised shadow-2xl"
        onPointerDown={(e) => e.stopPropagation()}
      >
        <input
          data-testid="palette-input"
          aria-label="Search commands"
          // The palette exists to take typing at once.
          autoFocus
          value={query}
          placeholder="Search layouts, symbols, timeframes, tools, indicators, panels…"
          className="w-full border-b border-panel-edge bg-transparent px-4 py-3 text-sm outline-none"
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown') {
              e.preventDefault();
              setHighlight((h) => Math.min(h + 1, matches.length - 1));
            } else if (e.key === 'ArrowUp') {
              e.preventDefault();
              setHighlight((h) => Math.max(h - 1, 0));
            } else if (e.key === 'Enter') {
              e.preventDefault();
              run(matches[highlight]);
            } else if (e.key === 'Escape') {
              e.preventDefault();
              onClose();
            }
          }}
        />
        <ul ref={listRef} role="listbox" className="max-h-80 overflow-y-auto py-1 text-sm">
          {matches.map((command, i) => (
            <li
              key={command.id}
              data-testid="palette-item"
              role="option"
              aria-selected={i === highlight}
              className={`flex cursor-pointer items-center gap-3 px-4 py-1.5 ${i === highlight ? 'bg-panel-edge' : ''}`}
              onPointerEnter={() => setHighlight(i)}
              onClick={() => run(command)}
            >
              <span className="w-20 shrink-0 text-xs text-ink-muted">{command.group}</span>
              <span className="flex-1 truncate">{command.title}</span>
              {command.hint !== undefined && <span className="text-xs text-ink-muted">{command.hint}</span>}
            </li>
          ))}
          {matches.length === 0 && <li className="px-4 py-2 text-ink-muted">No matching command</li>}
        </ul>
      </div>
    </div>
  );
}
