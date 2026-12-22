/** How code looks in every editor: the workstation's black, its type, and one set of syntax colours. */

import { HighlightStyle, syntaxHighlighting } from '@codemirror/language';
import type { Extension } from '@codemirror/state';
import { tags } from '@lezer/highlight';
import { EditorView } from 'codemirror';

import { CANVAS_MONO, CANVAS_SANS, PALETTE, alpha } from './palette.ts';

const highlight = HighlightStyle.define([
  { tag: [tags.keyword, tags.controlKeyword, tags.definitionKeyword, tags.moduleKeyword], color: '#c792ea' },
  { tag: [tags.string, tags.special(tags.string)], color: '#c3e88d' },
  { tag: [tags.number, tags.bool, tags.null], color: '#f78c6c' },
  { tag: [tags.propertyName, tags.attributeName, tags.constant(tags.variableName)], color: '#82aaff' },
  { tag: [tags.function(tags.variableName), tags.function(tags.propertyName)], color: '#ffcb6b' },
  { tag: [tags.comment, tags.lineComment, tags.blockComment], color: PALETTE.faint, fontStyle: 'italic' },
  { tag: tags.meta, color: PALETTE.muted, fontStyle: 'italic' },
  { tag: [tags.typeName, tags.className], color: PALETTE.mark },
  { tag: [tags.operator, tags.punctuation, tags.bracket], color: PALETTE.muted },
  { tag: tags.variableName, color: PALETTE.ink },
]);

const theme = EditorView.theme(
  {
    '&': { backgroundColor: PALETTE.panel, color: PALETTE.ink, fontSize: '13px', height: '100%' },
    '&.cm-focused': { outline: 'none' },
    '.cm-content': { caretColor: PALETTE.mark, fontFamily: CANVAS_MONO },
    '.cm-gutters': { backgroundColor: PALETTE.panel, color: PALETTE.faint, border: 'none' },
    '.cm-activeLine': { backgroundColor: alpha(PALETTE.raised, 0.55) },
    '.cm-activeLineGutter': { backgroundColor: 'transparent', color: PALETTE.ink },
    '&.cm-focused .cm-selectionBackground, .cm-selectionBackground': { backgroundColor: PALETTE.edge },
    '&.cm-focused .cm-matchingBracket': { backgroundColor: PALETTE.edge },
    '&.cm-focused .cm-nonmatchingBracket': { backgroundColor: alpha(PALETTE.down, 0.35) },
    '.cm-selectionMatch': { backgroundColor: PALETTE.hover },
    '.cm-foldPlaceholder': { backgroundColor: PALETTE.hover, border: 'none', color: PALETTE.muted, padding: '0 6px' },
    '.cm-scroller': { overflow: 'auto' },
    // Menus, help and the search bar, in the interface's own type and greys.
    '.cm-tooltip': { backgroundColor: PALETTE.raised, border: `1px solid ${PALETTE.line}`, borderRadius: '8px', color: PALETTE.ink, fontFamily: CANVAS_SANS, overflow: 'hidden', boxShadow: '0 8px 24px rgb(0 0 0 / 0.5)' },
    '.cm-tooltip.cm-tooltip-autocomplete > ul': { fontFamily: CANVAS_MONO, fontSize: '12.5px', maxHeight: '244px', minWidth: '260px' },
    '.cm-tooltip.cm-tooltip-autocomplete > ul > li': { padding: '3px 10px', lineHeight: '1.5', display: 'flex', alignItems: 'baseline', gap: '8px' },
    '.cm-tooltip.cm-tooltip-autocomplete > ul > li[aria-selected]': { backgroundColor: PALETTE.edge, color: PALETTE.ink },
    '.cm-completionMatchedText': { textDecoration: 'none', color: PALETTE.mark },
    '.cm-completionDetail': { marginLeft: 'auto', fontStyle: 'normal', fontFamily: CANVAS_SANS, color: PALETTE.muted, fontSize: '12px' },
    '.cm-tooltip.cm-completionInfo': { padding: '8px 12px', maxWidth: '360px', overflow: 'visible' },
    '.cm-diagnostic': { padding: '6px 12px', borderLeft: 'none', fontFamily: CANVAS_SANS, fontSize: '13px' },
    '.cm-diagnostic-error': { color: PALETTE.ink },
    '.cm-lintRange-error': { backgroundImage: 'none', textDecoration: `underline wavy ${PALETTE.down} 1px`, textUnderlineOffset: '3px' },
    '.cm-lintRange-warning': { backgroundImage: 'none', textDecoration: `underline wavy ${PALETTE.warn} 1px`, textUnderlineOffset: '3px' },
    '.cm-panels': { backgroundColor: PALETTE.raised, color: PALETTE.ink, border: 'none', fontFamily: CANVAS_SANS },
    '.cm-panels.cm-panels-bottom': { borderTop: `1px solid ${PALETTE.line}` },
    '.cm-panel.cm-search': { padding: '8px 12px', fontSize: '13px' },
    '.cm-panel.cm-search label': { fontSize: '13px' },
    '.cm-textfield': { backgroundColor: PALETTE.hover, border: 'none', borderRadius: '6px', color: PALETTE.ink, padding: '4px 8px', fontSize: '13px' },
    '.cm-button': { backgroundColor: PALETTE.hover, backgroundImage: 'none', border: 'none', borderRadius: '6px', color: PALETTE.ink, padding: '4px 10px', fontSize: '13px' },
    '.cm-panel.cm-search [name=close]': { color: PALETTE.muted, fontSize: '18px', right: '8px', top: '6px' },
    '.cm-searchMatch': { backgroundColor: alpha(PALETTE.warn, 0.28) },
    '.cm-searchMatch-selected': { backgroundColor: alpha(PALETTE.warn, 0.55) },
  },
  { dark: true },
);

export const codeLook: Extension = [syntaxHighlighting(highlight), theme];
