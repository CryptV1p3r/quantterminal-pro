import { Check, ChevronDown, Copy, Maximize, PencilLine, Save, Trash2 } from 'lucide-react';
import { useState } from 'react';

import { cn } from '../ui/cn.ts';
import { formatTime } from '../ui/format.ts';
import { Dialog, DialogContent, Menu, MenuContent, MenuItem, MenuLabel, MenuSeparator, MenuShortcut, MenuTrigger, Tip } from '../ui/primitives.tsx';
import { FIELD } from '../ui/style.tsx';
import { MAX_NAME, type LayoutBook, type NamedLayout } from '../workspace/layoutBook.ts';
import { LAYOUTS } from '../workspace/layouts.ts';
import { LayoutIcon } from './icons.tsx';

interface LayoutMenuProps {
  layoutId: string;
  onLayout: (id: string) => void;
  book: LayoutBook;
  /** The named layout open now. */
  current: NamedLayout | null;
  onOpen: (layout: NamedLayout) => void;
  /** Saves over the open layout, or asks for a name when there is none. */
  onSave: () => void;
  onSaveAs: () => void;
  maximized: boolean;
  onMaximize: () => void;
}

const ICON = 'grid size-6 shrink-0 place-items-center rounded text-ink-muted opacity-0 group-hover:opacity-100 hover:bg-edge-strong hover:text-ink focus-visible:opacity-100';

/** How many charts and how they sit, and the workspaces saved under a name. */
export function LayoutMenu({ layoutId, onLayout, book, current, onOpen, onSave, onSaveAs, maximized, onMaximize }: LayoutMenuProps) {
  const [renaming, setRenaming] = useState<NamedLayout | null>(null);
  const layout = LAYOUTS.find((l) => l.id === layoutId) ?? LAYOUTS[0];
  const several = (layout?.cells.length ?? 1) > 1;
  return (
    <>
      <Menu modal={false}>
        <Tip label="Layout">
          <MenuTrigger asChild>
            <button
              type="button"
              data-testid="layout-button"
              data-layout={layoutId}
              data-name={current?.name ?? ''}
              aria-label="Layout"
              className="flex h-8 max-w-44 items-center gap-1.5 rounded-md px-1.5 text-[14px] text-ink-muted hover:bg-panel-hover hover:text-ink data-[state=open]:bg-panel-hover"
            >
              {layout !== undefined && <LayoutIcon layout={layout} />}
              {current !== null && <span className="truncate">{current.name}</span>}
              <ChevronDown className="size-3 shrink-0" />
            </button>
          </MenuTrigger>
        </Tip>
        <MenuContent align="end" className="w-[300px] p-2">
          <MenuLabel className="px-1 pt-0">Charts on screen</MenuLabel>
          <div className="grid grid-cols-6 gap-1">
            {LAYOUTS.map((l) => (
              <MenuItem
                key={l.id}
                data-testid={`layout-option-${l.id}`}
                aria-checked={l.id === layoutId}
                title={l.label}
                className={cn('h-10 justify-center px-0 [&_svg]:size-5', l.id === layoutId && 'bg-edge-strong [&_svg]:text-ink')}
                onSelect={() => onLayout(l.id)}
              >
                <LayoutIcon layout={l} className="size-5" />
              </MenuItem>
            ))}
          </div>
          {several && (
            <MenuItem data-testid="layout-maximize" className="mt-1" onSelect={onMaximize}>
              <Maximize />
              {maximized ? 'Show every chart' : 'Maximize this chart'}
              <MenuShortcut>Alt+Enter</MenuShortcut>
            </MenuItem>
          )}
          <MenuSeparator />
          <MenuLabel className="px-1">Saved layouts</MenuLabel>
          {book.layouts.length === 0 && <p className="px-2 pb-2 text-[13px] leading-snug text-ink-muted">Save this workspace under a name to come back to its charts, indicators and colors later.</p>}
          <div className="max-h-56 overflow-y-auto">
            {book.layouts.map((l) => (
              <MenuItem key={l.id} data-testid="saved-layout" data-name={l.name} className="group" onSelect={() => onOpen(l)}>
                <Check className={cn(current?.id !== l.id && 'invisible')} />
                <span className="min-w-0 flex-1">
                  <span className="block truncate">{l.name}</span>
                  <span className="block text-[12.5px] text-ink-faint">Saved {formatTime(l.savedAt)} UTC</span>
                </span>
                <button
                  type="button"
                  data-testid="saved-layout-rename"
                  aria-label={`Rename ${l.name}`}
                  title="Rename"
                  className={ICON}
                  onClick={(e) => {
                    e.stopPropagation();
                    setRenaming(l);
                  }}
                >
                  <PencilLine className="size-3.5" />
                </button>
                <button
                  type="button"
                  data-testid="saved-layout-remove"
                  aria-label={`Delete ${l.name}`}
                  title="Delete"
                  className={ICON}
                  onClick={(e) => {
                    e.stopPropagation();
                    book.remove(l.id);
                  }}
                >
                  <Trash2 className="size-3.5" />
                </button>
              </MenuItem>
            ))}
          </div>
          <MenuItem data-testid="layout-save" onSelect={onSave}>
            <Save />
            {current === null ? 'Save this layout' : `Save to ${current.name}`}
            <MenuShortcut>Ctrl+S</MenuShortcut>
          </MenuItem>
          {current !== null && (
            <MenuItem data-testid="layout-save-as" onSelect={onSaveAs}>
              <Copy />
              Save as a new layout
            </MenuItem>
          )}
        </MenuContent>
      </Menu>
      {renaming !== null && <NameDialog title="Rename layout" action="Rename" initial={renaming.name} taken={book.layouts.filter((l) => l.id !== renaming.id).map((l) => l.name)} onName={(name) => book.rename(renaming.id, name)} onClose={() => setRenaming(null)} />}
    </>
  );
}

interface NameDialogProps {
  /** What gets the name. */
  what?: 'layout' | 'template';
  title: string;
  action: string;
  initial: string;
  /** Names of the others: saving under one of them replaces it, and says so; renaming to one is refused. */
  taken: readonly string[];
  replaces?: boolean;
  onName: (name: string) => void;
  onClose: () => void;
}

export function NameDialog({ what = 'layout', title, action, initial, taken, replaces = false, onName, onClose }: NameDialogProps) {
  const [name, setName] = useState(initial);
  const clash = taken.some((t) => t.toLowerCase() === name.trim().toLowerCase());
  const ok = name.trim() !== '' && (replaces || !clash);
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent title={title} data-testid={`${what}-name-dialog`} className="w-[min(360px,calc(100vw-2rem))]">
        <form
          className="flex flex-col gap-2 px-4 pb-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (!ok) return;
            onName(name.trim());
            onClose();
          }}
        >
          <div className="flex gap-2">
            <input aria-label={what === 'layout' ? 'Layout name' : 'Template name'} data-testid={`${what}-name`} autoFocus maxLength={MAX_NAME} placeholder="Name" className={cn(FIELD, 'h-9 min-w-0 flex-1')} value={name} onChange={(e) => setName(e.target.value)} />
            <button type="submit" data-testid={`${what}-name-save`} disabled={!ok} className="h-9 rounded-md bg-ink px-3.5 text-[14px] font-medium text-canvas hover:bg-accent-strong disabled:opacity-40">
              {action}
            </button>
          </div>
          {clash && <p className="text-[13px] text-ink-muted">{replaces ? `This replaces the ${what} named ${name.trim()}.` : `Another ${what} has that name.`}</p>}
        </form>
      </DialogContent>
    </Dialog>
  );
}
