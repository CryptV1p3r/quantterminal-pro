/**
 * A CodeMirror 6 editor for strategy sources (JSON, TypeScript, Python) with syntax
 * highlighting in the workstation's dark palette. It is touch friendly: CodeMirror uses the
 * platform's own text input, so the phone's keyboard, selection handles and autocorrect-free
 * typing all work.
 */

import { json } from '@codemirror/lang-json';
import { javascript } from '@codemirror/lang-javascript';
import { python } from '@codemirror/lang-python';
import { HighlightStyle, syntaxHighlighting } from '@codemirror/language';
import { Compartment, EditorState } from '@codemirror/state';
import { tags } from '@lezer/highlight';
import { basicSetup, EditorView } from 'codemirror';
import { useEffect, useRef } from 'react';

import type { StrategyLanguage } from '../tester/protocol.ts';
import { PALETTE } from '../ui/palette.ts';

const highlight = HighlightStyle.define([
  { tag: [tags.keyword, tags.controlKeyword, tags.definitionKeyword, tags.moduleKeyword], color: '#c792ea' },
  { tag: [tags.string, tags.special(tags.string)], color: '#c3e88d' },
  { tag: [tags.number, tags.bool, tags.null], color: '#f78c6c' },
  { tag: [tags.propertyName, tags.attributeName], color: '#82aaff' },
  { tag: [tags.function(tags.variableName), tags.function(tags.propertyName)], color: '#ffcb6b' },
  { tag: [tags.comment, tags.lineComment, tags.blockComment], color: PALETTE.faint, fontStyle: 'italic' },
  { tag: [tags.typeName, tags.className], color: PALETTE.mark },
  { tag: [tags.operator, tags.punctuation, tags.bracket], color: PALETTE.muted },
  { tag: tags.variableName, color: PALETTE.ink },
]);

const theme = EditorView.theme(
  {
    '&': { backgroundColor: PALETTE.panel, color: PALETTE.ink, fontSize: '13px', height: '100%' },
    '.cm-content': { caretColor: PALETTE.mark, fontFamily: '"IBM Plex Mono", ui-monospace, SFMono-Regular, Menlo, monospace' },
    '.cm-gutters': { backgroundColor: PALETTE.panel, color: PALETTE.faint, border: 'none' },
    '.cm-activeLine, .cm-activeLineGutter': { backgroundColor: PALETTE.raised },
    '&.cm-focused .cm-selectionBackground, .cm-selectionBackground': { backgroundColor: PALETTE.edge },
    '.cm-scroller': { overflow: 'auto' },
  },
  { dark: true },
);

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
          syntaxHighlighting(highlight),
          theme,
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
