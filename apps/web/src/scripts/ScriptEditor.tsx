import { indentWithTab } from '@codemirror/commands';
import { EditorState, Prec } from '@codemirror/state';
import { keymap } from '@codemirror/view';
import { EditorView, basicSetup } from 'codemirror';
import { useEffect, useRef } from 'react';

import { codeLook } from '../ui/codeTheme.ts';
import { pineSupport } from './language.ts';

/** A place to put the cursor; `seq` tells two asks for the same place apart. */
export interface Jump {
  seq: number;
  /** UTF-16 units from the start. */
  at: number;
}

interface ScriptEditorProps {
  value: string;
  onChange: (text: string) => void;
  /** Ctrl+S and Ctrl+Enter. */
  onApply: () => void;
  jump: Jump | null;
}

/** The code of one script. Another script is another editor: give it a `key`. */
export default function ScriptEditor({ value, onChange, onApply, jump }: ScriptEditorProps) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const latest = useRef({ onChange, onApply });
  latest.current = { onChange, onApply };

  useEffect(() => {
    if (host.current === null) return undefined;
    const apply = () => {
      latest.current.onApply();
      return true;
    };
    const editor = new EditorView({
      parent: host.current,
      state: EditorState.create({
        doc: value,
        extensions: [
          Prec.high(
            keymap.of([
              { key: 'Mod-s', preventDefault: true, run: apply },
              { key: 'Mod-Enter', run: apply },
            ]),
          ),
          basicSetup,
          keymap.of([indentWithTab]),
          pineSupport,
          codeLook,
          EditorView.contentAttributes.of({ 'aria-label': 'Code', autocapitalize: 'off', autocorrect: 'off', spellcheck: 'false' }),
          EditorView.updateListener.of((update) => {
            if (update.docChanged) latest.current.onChange(update.state.doc.toString());
          }),
        ],
      }),
    });
    view.current = editor;
    return () => {
      editor.destroy();
      view.current = null;
    };
    // The editor is made once; a text set from outside is put in below.
  }, []);

  // A text set from outside (the saved code again, a file) replaces the one shown, and can be undone.
  useEffect(() => {
    const editor = view.current;
    if (editor === null || editor.state.doc.toString() === value) return;
    editor.dispatch({ changes: { from: 0, to: editor.state.doc.length, insert: value } });
  }, [value]);

  useEffect(() => {
    const editor = view.current;
    if (editor === null || jump === null) return;
    const at = Math.min(jump.at, editor.state.doc.length);
    editor.dispatch({ selection: { anchor: at }, effects: EditorView.scrollIntoView(at, { y: 'center' }) });
    editor.focus();
  }, [jump]);

  return <div ref={host} data-testid="script-editor" className="h-full min-h-0 overflow-hidden" />;
}
