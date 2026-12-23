import { Check, ChevronDown, PencilLine, RotateCcw, Save, Trash2 } from 'lucide-react';
import { useState } from 'react';

import { NameDialog } from '../shell/LayoutMenu.tsx';
import { cn } from '../ui/cn.ts';
import { Menu, MenuContent, MenuItem, MenuLabel, MenuSeparator, MenuTrigger } from '../ui/primitives.tsx';
import { templateOf, type ChartTemplate, type TemplateBook } from '../workspace/templateBook.ts';
import { withLook, type ChartSettings } from './settings.ts';

interface TemplateMenuProps {
  book: TemplateBook;
  settings: ChartSettings;
  onChange: (settings: ChartSettings) => void;
  onReset: () => void;
}

const ICON = 'grid size-6 shrink-0 place-items-center rounded text-ink-muted hover:bg-edge-strong hover:text-ink phone:size-9';

/** The saved looks of the charts, in the foot of the settings: choose, save, rename and remove them, or go back to the defaults. */
export function TemplateMenu({ book, settings, onChange, onReset }: TemplateMenuProps) {
  const [naming, setNaming] = useState<ChartTemplate | 'new' | null>(null);
  const current = templateOf(book.templates, settings);
  const names = (but?: string) => book.templates.filter((t) => t.id !== but).map((t) => t.name);
  return (
    <>
      <Menu modal={false}>
        <MenuTrigger asChild>
          <button type="button" data-testid="template-button" data-name={current?.name ?? ''} className="flex h-8 max-w-48 items-center gap-1.5 rounded-md px-2.5 text-[14px] text-ink-muted hover:bg-panel-hover hover:text-ink data-[state=open]:bg-panel-hover">
            <span className="truncate">{current?.name ?? 'Template'}</span>
            <ChevronDown className="size-3.5 shrink-0" />
          </button>
        </MenuTrigger>
        <MenuContent side="top" className="w-[280px]">
          <MenuLabel>Templates</MenuLabel>
          {book.templates.length === 0 && <p className="px-2 pb-2 text-[13px] leading-snug text-ink-muted">Save these colors, lines and labels under a name to switch back to them later.</p>}
          <div className="max-h-56 overflow-y-auto">
            {book.templates.map((t) => (
              <MenuItem key={t.id} data-testid="template" data-name={t.name} onSelect={() => onChange(withLook(settings, t.look))}>
                <Check className={cn(current?.id !== t.id && 'invisible')} />
                <span className="min-w-0 flex-1 truncate">{t.name}</span>
                <button
                  type="button"
                  data-testid="template-rename"
                  aria-label={`Rename ${t.name}`}
                  title="Rename"
                  className={ICON}
                  onClick={(e) => {
                    e.stopPropagation();
                    setNaming(t);
                  }}
                >
                  <PencilLine className="size-3.5" />
                </button>
                <button
                  type="button"
                  data-testid="template-remove"
                  aria-label={`Delete ${t.name}`}
                  title="Delete"
                  className={ICON}
                  onClick={(e) => {
                    e.stopPropagation();
                    book.remove(t.id);
                  }}
                >
                  <Trash2 className="size-3.5" />
                </button>
              </MenuItem>
            ))}
          </div>
          <MenuSeparator />
          <MenuItem data-testid="template-save" onSelect={() => setNaming('new')}>
            <Save />
            Save as a template
          </MenuItem>
          <MenuItem data-testid="settings-reset" onSelect={onReset}>
            <RotateCcw />
            Back to the defaults
          </MenuItem>
        </MenuContent>
      </Menu>
      {naming === 'new' && <NameDialog what="template" title="Save template" action="Save" initial="" taken={names()} replaces onName={(name) => book.save(name, settings)} onClose={() => setNaming(null)} />}
      {naming !== null && naming !== 'new' && <NameDialog what="template" title="Rename template" action="Rename" initial={naming.name} taken={names(naming.id)} onName={(name) => book.rename(naming.id, name)} onClose={() => setNaming(null)} />}
    </>
  );
}
