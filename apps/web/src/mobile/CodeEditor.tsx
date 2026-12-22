/**
 * A CodeMirror 6 editor for strategy sources (JSON, TypeScript, Python) with syntax
 * highlighting in the workstation's dark palette. It is touch friendly: CodeMirror uses the
 * platform's own text input, so the phone's keyboard, selection handles and autocorrect-free
 * typing all work.
 */

import { json } from '@codemirror/lang-json';
import { javascript } from '@codemirror/lang-javascript';
import { python } from '@codemirror/lang-python';
import { Compartment, EditorState } from '@codemirror/state';
import { basicSetup, EditorView } from 'codemirror';
import { useEffect, useRef } from 'react';

import type { StrategyLanguage } from '../tester/protocol.ts';
import { codeLook } from '../ui/codeTheme.ts';

function languageOf(language: StrategyLanguage) {
  if (language === 'json') return json();
  if (language === 'python') return python();
  return javascript({ typescript: true });
}

interface CodeEditorProps {
  value: string;
  language: StrategyLanguage;
  onChange: (value: string) => void;
  testId?: string;
}

export function CodeEditor({ value, language, onChange, testId }: CodeEditorProps) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const languageSlot = useRef(new Compartment());
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  useEffect(() => {
    const parent = host.current;
    if (parent === null) return undefined;
    const editor = new EditorView({
      parent,
      state: EditorState.create({
        doc: value,
        extensions: [
          basicSetup,
          languageSlot.current.of(languageOf(language)),
          codeLook,
          EditorView.lineWrapping,
          EditorView.contentAttributes.of({ autocapitalize: 'off', autocorrect: 'off', spellcheck: 'false' }),
          EditorView.updateListener.of((update) => {
            if (update.docChanged) onChangeRef.current(update.state.doc.toString());
          }),
        ],
      }),
    });
    view.current = editor;
    return () => {
      editor.destroy();
      view.current = null;
    };
    // The editor is created once; value and language changes are applied below.
  }, []);

  useEffect(() => {
    view.current?.dispatch({ effects: languageSlot.current.reconfigure(languageOf(language)) });
  }, [language]);

  // A value set from outside (a sample, another language) replaces the document.
  useEffect(() => {
    const editor = view.current;
    if (editor === null) return;
    const current = editor.state.doc.toString();
    if (current !== value) editor.dispatch({ changes: { from: 0, to: current.length, insert: value } });
  }, [value]);

  return <div ref={host} data-testid={testId} className="h-full min-h-0 overflow-hidden rounded-md bg-panel-raised" />;
}
