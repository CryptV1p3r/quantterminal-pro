/**
 * The Pine language for CodeMirror: colours, suggestions, help on hover and while typing a call,
 * mistakes, folding and indentation. What there is to suggest and to say comes from the engine
 * itself (`scriptReference`), so the editor never offers what a script cannot use.
 */

import { insertCompletionText, pickedCompletion, type Completion, type CompletionContext, type CompletionResult } from '@codemirror/autocomplete';
import { StreamLanguage, foldService, indentService, indentUnit, syntaxTree, type StringStream } from '@codemirror/language';
import { lintGutter, linter, type Diagnostic } from '@codemirror/lint';
import { Prec, StateEffect, StateField, type EditorState, type Extension, type Text } from '@codemirror/state';
import { Decoration, EditorView, ViewPlugin, WidgetType, hoverTooltip, keymap, showTooltip, type DecorationSet, type Tooltip, type ViewUpdate } from '@codemirror/view';
import { tags } from '@lezer/highlight';
import { scriptReference, type ScriptDiagnostic } from '@quantterminal/quant-wasm';

import { checkScript } from './model.ts';

interface Entry {
  name: string;
  kind: 'function' | 'variable' | 'constant' | 'keyword' | 'type';
  /** What it gives: a type, or a constant's value. */
  type: string;
  doc: string;
  overloads: { params: string; returns: string }[];
}

interface Language {
  entries: ReadonlyMap<string, Entry>;
  keywords: ReadonlySet<string>;
  types: ReadonlySet<string>;
  /** `ta`, `color`, `chart.point`: what stands before the dot of a built-in name. */
  namespaces: ReadonlySet<string>;
}

let known: Language | null = null;
/** The engine's reference by name. */
export function language(): Language {
  if (known !== null) return known;
  const ref = scriptReference();
  const entries = new Map<string, Entry>();
  const add = (e: Entry) => entries.has(e.name) || entries.set(e.name, e);
  for (const f of ref.functions) add({ name: f.name, kind: 'function', type: f.overloads[0]?.returns ?? '', doc: f.doc, overloads: f.overloads });
  for (const v of ref.variables) add({ name: v.name, kind: 'variable', type: v.type, doc: v.doc, overloads: [] });
  for (const c of ref.constants) add({ name: c.name, kind: 'constant', type: c.type, doc: c.type === 'color' ? String(c.value).slice(0, 7) : '', overloads: [] });
  for (const name of ref.types) add({ name, kind: 'type', type: '', doc: '', overloads: [] });
  for (const name of ref.keywords) add({ name, kind: 'keyword', type: '', doc: '', overloads: [] });
  const namespaces = new Set([...entries.keys()].flatMap((name) => (name.includes('.') ? [name.slice(0, name.lastIndexOf('.'))] : [])));
  known = { entries, keywords: new Set(ref.keywords), types: new Set(ref.types), namespaces };
  return known;
}

interface Reading {
  /** The quote a long text (three of them) waits for. */
  long: string | null;
}

/** One token of a line. Exported for tests. */
export function readToken(stream: StringStream, state: Reading): string | null {
  if (state.long !== null) {
    const end = state.long.repeat(3);
    if (stream.skipTo(end) === true) {
      stream.match(end);
      state.long = null;
    } else stream.skipToEnd();
    return 'string';
  }
  if (stream.eatSpace()) return null;
  if (stream.match('//')) {
    const note = stream.match(/^\s*@/, false) !== null;
    stream.skipToEnd();
    return note ? 'meta' : 'comment';
  }
  const quote = stream.peek();
  if (quote === '"' || quote === "'") {
    if (stream.match(quote.repeat(3))) {
      state.long = quote;
      return readToken(stream, state);
    }
    stream.next();
    for (let c = stream.next(); c !== undefined && c !== quote; c = stream.next()) if (c === '\\') stream.next();
    return 'string';
  }
  if (stream.match(/^#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6})\b/)) return 'color';
  if (stream.match(/^(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/)) return 'number';
  // A field or method after its owner's dot, whatever built-in name it shares.
  if (stream.string[stream.start - 1] === '.' && stream.match(/^[A-Za-z_]\w*/)) return stream.match(/^\s*\(/, false) ? 'function' : 'variable';
  if (stream.match(/^[A-Za-z_]\w*/)) {
    const { entries, keywords, types, namespaces } = language();
    // A built-in name is read whole, dots included; a field of the user's own is not.
    for (let word = stream.current(); namespaces.has(word) && stream.match(/^\.[A-Za-z_]\w*/); ) word = stream.current();
    const word = stream.current();
    if (word === 'true' || word === 'false' || word === 'na') return 'atom';
    if (keywords.has(word)) return 'keyword';
    const entry = entries.get(word);
    if (entry?.kind === 'constant') return entry.type === 'color' ? 'color' : 'constant';
    if (stream.match(/^\s*(?:<[\w\s,.<>]*>)?\s*\(/, false)) return 'function';
    if (types.has(word)) return 'type';
    if (entry?.kind === 'variable') return 'constant';
    return stream.match(/^\s*=(?!=)/, false) !== null && !startsLine(stream) ? 'argument' : 'variable';
  }
  if (stream.match(/^(?:=>|:=|[-+*/%]=|[=!<>]=|[-+*/%<>=?:])/)) return 'operator';
  stream.next();
  return 'punctuation';
}

/** Whether only a declaration's words stand before the token: `length = 5` names a variable, `sma(x, length = 5)` an argument. */
const startsLine = (stream: StringStream): boolean => !/[(,]/.test(stream.string.slice(0, stream.start));

const pine = StreamLanguage.define<Reading>({
  name: 'pine',
  startState: () => ({ long: null }),
  copyState: (state) => ({ ...state }),
  token: readToken,
  mergeTokens: false,
  languageData: { commentTokens: { line: '//' }, closeBrackets: { brackets: ['(', '[', "'", '"'] } },
  tokenTable: {
    atom: tags.bool,
    argument: tags.propertyName,
    color: tags.number,
    constant: tags.constant(tags.variableName),
    function: tags.function(tags.variableName),
    meta: tags.meta,
    type: tags.typeName,
    variable: tags.variableName,
  },
});

/** Names a script declares itself. */
interface Own {
  name: string;
  kind: 'function' | 'method' | 'variable' | 'type';
  /** The arguments of a function as they are written. */
  params: string;
}

const DECLARED = [
  { kind: 'function', at: /^[ \t]*(?:export[ \t]+)?(?!(?:if|for|while|switch|method)\b)([A-Za-z_]\w*)[ \t]*\(([^\n]*)\)[ \t]*=>/gm },
  { kind: 'method', at: /^[ \t]*(?:export[ \t]+)?method[ \t]+([A-Za-z_]\w*)[ \t]*\(([^\n]*)\)[ \t]*=>/gm },
  { kind: 'type', at: /^[ \t]*(?:export[ \t]+)?(?:type|enum)[ \t]+([A-Za-z_]\w*)/gm },
  // `x = `, `var float x = `, a field `float x`, and the names of `[a, b] = `.
  { kind: 'variable', at: /^[ \t]*(?:(?:var|varip|const|simple|series|input)[ \t]+)*(?:[A-Za-z_][\w.]*(?:<[^\n>]*>+)?(?:\[\])?[ \t]+)?([A-Za-z_]\w*)[ \t]*(?:=(?![=>])|$)/gm },
] as const;
const TUPLES = /^[ \t]*\[([\w \t,]+)\][ \t]*=/gm;

const declared = new WeakMap<Text, readonly Own[]>();
/** The functions, variables and types a document declares, the ones named first first. */
export function ownNames(doc: Text): readonly Own[] {
  let found = declared.get(doc);
  if (found !== undefined) return found;
  const text = doc.toString();
  const { keywords } = language();
  const names = new Map<string, Own>();
  const add = (own: Own) => own.name !== '' && !keywords.has(own.name) && !names.has(own.name) && names.set(own.name, own);
  for (const { kind, at } of DECLARED) for (const m of text.matchAll(at)) add({ name: m[1] ?? '', kind, params: m[2] ?? '' });
  for (const m of text.matchAll(TUPLES)) for (const name of (m[1] ?? '').split(',')) add({ name: name.trim(), kind: 'variable', params: '' });
  found = [...names.values()];
  declared.set(doc, found);
  return found;
}

/** `source: float, length: int` as its parts. Commas inside brackets and texts do not part them. */
export function splitParams(params: string): string[] {
  const out: string[] = [];
  let [depth, from] = [0, 0];
  let quoted = false;
  for (let i = 0; i < params.length; i++) {
    const c = params[i];
    if (c === '"') quoted = !quoted;
    else if (quoted) continue;
    else if (c === '(' || c === '[' || c === '<') depth++;
    else if (c === ')' || c === ']' || c === '>') depth--;
    else if (c === ',' && depth === 0) {
      out.push(params.slice(from, i).trim());
      from = i + 1;
    }
  }
  const last = params.slice(from).trim();
  return last === '' ? out : [...out, last];
}
const nameOfParam = (param: string): string => /^(?:[\w<>.[\], ]+\s)?([A-Za-z_]\w*)/.exec(param.includes(':') ? param.slice(0, param.indexOf(':')) : (param.split('=')[0] ?? '').trim())?.[1] ?? '';

export interface Call {
  /** The function as written. */
  name: string;
  /** Place of its opening bracket. */
  open: number;
  /** How many commas stand before the cursor. */
  index: number;
  /** The argument being given by name, when it is. */
  named: string | null;
}

/** How far back a call may open: a statement longer than this gets no help. */
const REACH = 6_000;
/** The longest name of a function that is looked for in front of a bracket, with what stands between `<` and `>`. */
const LONGEST_NAME = 200;

/** The name in front of the bracket at `at`, '' when none is: `array.new<float>(`. */
const nameBefore = (text: string, at: number): string => /([A-Za-z_][\w.]*)(?:<[\w\s,.<>]*>)?\s*$/.exec(text.slice(Math.max(0, at - LONGEST_NAME), at))?.[1] ?? '';

/** The call the place `at` is in, if any. */
export function callAt(doc: Text, at: number): Call | null {
  // From the start of a line, unless that line alone is longer than any call.
  const from = Math.max(doc.lineAt(Math.max(0, at - REACH)).from, at - REACH * 2);
  const text = doc.sliceString(from, at);
  const open: { name: string; at: number; index: number; from: number }[] = [];
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"' || c === "'") {
      const end = closing(text, i);
      if (end < 0) return null;
      i = end;
    } else if (c === '/' && text[i + 1] === '/') {
      const end = text.indexOf('\n', i);
      if (end < 0) return null;
      i = end;
    } else if (c === '(' || c === '[') open.push({ name: c === '(' ? nameBefore(text, i) : '', at: i, index: 0, from: i + 1 });
    else if (c === ')' || c === ']') open.pop();
    else if (c === ',') {
      const top = open.at(-1);
      if (top !== undefined) {
        top.index++;
        top.from = i + 1;
      }
    }
  }
  // Brackets around a value, `ta.sma((high + low) / 2|`, belong to the argument they are in.
  while (open.length > 0 && open.at(-1)?.name === '') open.pop();
  const top = open.at(-1);
  if (top === undefined) return null;
  return { name: top.name, open: from + top.at, index: top.index, named: /^\s*([A-Za-z_]\w*)\s*=(?!=)/.exec(text.slice(top.from))?.[1] ?? null };
}

/** Place of the quote that ends the text starting at `from`, −1 when it is still open. */
function closing(text: string, from: number): number {
  const quote = text[from] ?? '';
  if (text.startsWith(quote.repeat(3), from)) {
    const end = text.indexOf(quote.repeat(3), from + 3);
    return end < 0 ? -1 : end + 2;
  }
  for (let i = from + 1; i < text.length; i++) {
    if (text[i] === '\\') i++;
    else if (text[i] === quote) return i;
    else if (text[i] === '\n') return i;
  }
  return -1;
}

/** The ways to call what is named `name` in `doc`. */
function overloadsOf(doc: Text, name: string): { params: string; returns: string; doc: string }[] {
  const entry = language().entries.get(name);
  if (entry !== undefined && entry.overloads.length > 0) return entry.overloads.map((o) => ({ ...o, doc: entry.doc }));
  const own = ownNames(doc).find((o) => o.name === name && (o.kind === 'function' || o.kind === 'method'));
  return own === undefined ? [] : [{ params: own.params, returns: '', doc: '' }];
}

const element = (tag: string, className: string, text = ''): HTMLElement => {
  const out = document.createElement(tag);
  out.className = className;
  out.textContent = text;
  return out;
};

/** `name(a: int, b: int) → float`, with the argument at `at` in bold. */
function signature(name: string, params: string, returns: string, at = -1): HTMLElement {
  const line = element('div', 'cm-signature', `${name}(`);
  splitParams(params).forEach((param, i) => {
    if (i > 0) line.append(', ');
    line.append(i === at ? element('b', '', param) : param);
  });
  line.append(returns === '' || returns === 'void' ? ')' : `): ${returns}`);
  return line;
}

/** What a function does; the names in backquotes are set as code. */
function told(text: string): HTMLElement {
  const box = element('p', '');
  text.split('`').forEach((part, i) => part !== '' && box.append(i % 2 === 1 ? element('code', '', part) : part));
  return box;
}

/** Overloads a help shows at once. */
const MOST_SHOWN = 4;

function help(doc: Text, name: string): HTMLElement | null {
  const entry = language().entries.get(name);
  const own = entry === undefined ? ownNames(doc).find((o) => o.name === name) : undefined;
  if ((entry === undefined || entry.kind === 'keyword') && (own === undefined || own.params === '')) return null;
  const box = element('div', 'cm-help');
  const overloads = overloadsOf(doc, name);
  for (const o of overloads.slice(0, MOST_SHOWN)) box.append(signature(name, o.params, o.returns));
  if (entry !== undefined && overloads.length === 0) box.append(element('div', 'cm-signature', entry.type === '' ? name : `${name}: ${entry.type}`));
  if (entry !== undefined && entry.doc !== '') box.append(told(entry.doc));
  return box;
}

const ICONS: Record<Entry['kind'] | Own['kind'], string> = { function: 'function', method: 'method', variable: 'variable', constant: 'constant', keyword: 'keyword', type: 'type' };

/** Writes a function with its brackets and leaves the cursor between them. */
function applyCall(view: EditorView, completion: Completion, from: number, to: number): void {
  const called = view.state.sliceDoc(to, to + 1) === '(';
  const text = called ? completion.label : `${completion.label}()`;
  view.dispatch({
    ...insertCompletionText(view.state, text, from, to),
    selection: { anchor: from + completion.label.length + 1 },
    annotations: pickedCompletion.of(completion),
    userEvent: 'input.complete',
  });
}

let builtIn: Completion[] | null = null;
function builtIns(): Completion[] {
  builtIn ??= [...language().entries.values()].map((e) => ({
    label: e.name,
    type: ICONS[e.kind],
    detail: e.kind === 'keyword' ? '' : e.kind === 'type' ? 'type' : e.type === 'void' ? '' : e.type,
    ...(e.kind === 'function' ? { apply: applyCall } : {}),
    ...(e.doc === '' && e.overloads.length === 0 ? {} : { info: () => help(NO_TEXT, e.name) }),
  }));
  return builtIn;
}
const NO_TEXT = { toString: () => '' } as Text;

/** Methods of the built-in kinds, by the word after the dot: `push`, `set_xy1`, `get_x2`. */
let methods: Completion[] | null = null;
function builtInMethods(): Completion[] {
  if (methods !== null) return methods;
  const found = new Map<string, Completion>();
  for (const e of language().entries.values()) {
    const [, of, name] = /^(array|map|line|label|box|table|linefill|polyline)\.(\w+)$/.exec(e.name) ?? [];
    if (e.kind !== 'function' || of === undefined || name === undefined || /^(new|new_\w+|from)$/.test(name) || found.has(name)) continue;
    found.set(name, { label: name, type: 'method', detail: of, apply: applyCall, info: () => help(NO_TEXT, e.name) });
  }
  methods = [...found.values()];
  return methods;
}

/** Whether the place is inside a text or a comment, where nothing is suggested. */
const inText = (state: EditorState, at: number): boolean => ['string', 'comment', 'meta'].includes(syntaxTree(state).resolveInner(at, -1).name);

/** Suggestions for what is being typed: arguments of the call, the script's own names, everything built in. */
export function suggest(context: CompletionContext): CompletionResult | null {
  const word = context.matchBefore(/[A-Za-z_][\w.]*/);
  if ((word === null && !context.explicit) || inText(context.state, context.pos)) return null;
  const { doc } = context.state;
  const from = word?.from ?? context.pos;
  // Right after a digit or a closing bracket nothing starts; after `).` a method does.
  if (/[\d#]/.test(context.state.sliceDoc(from - 1, from))) return null;
  const own = ownNames(doc);
  const dot = word?.text.lastIndexOf('.') ?? -1;
  if (word !== null && dot >= 0 && !language().namespaces.has(word.text.slice(0, dot))) {
    const mine = own.filter((o) => o.kind !== 'type' && o.kind !== 'function').map((o): Completion => ({ label: o.name, type: ICONS[o.kind], boost: 2, ...(o.kind === 'method' ? { apply: applyCall } : {}) }));
    return { from: word.from + dot + 1, options: [...mine, ...builtInMethods()], validFor: /^\w*$/ };
  }
  if (word !== null && dot >= 0) {
    const space = word.text.slice(0, dot + 1);
    // `ta.e` asks for a function of `ta`, not for `table.new`.
    return { from, options: builtIns().filter((c) => c.label.startsWith(space)), validFor: (text) => text.startsWith(space) && /^\w*$/.test(text.slice(space.length)) };
  }
  const call = callAt(doc, from);
  const names = call === null || context.state.sliceDoc(from - 1, from) === '.' ? [] : [...new Set(overloadsOf(doc, call.name).flatMap((o) => splitParams(o.params).map(nameOfParam)))];
  const args = names.filter(Boolean).map((name): Completion => ({ label: name, displayLabel: `${name} =`, type: 'property', detail: 'argument', apply: `${name} = `, boost: 3 }));
  const mine = own.filter((o) => o.kind !== 'method').map((o): Completion => ({ label: o.name, type: ICONS[o.kind], boost: 2, ...(o.kind === 'function' ? { apply: applyCall } : {}) }));
  return { from, options: [...args, ...mine, ...builtIns()], validFor: /^\w*$/ };
}

/** The name at a place, with its dots. */
function nameAt(state: EditorState, at: number): { from: number; to: number; text: string } | null {
  const line = state.doc.lineAt(at);
  for (const m of line.text.matchAll(/[A-Za-z_][\w.]*/g)) {
    const [from, to] = [line.from + m.index, line.from + m.index + m[0].length];
    if (at >= from && at <= to) return { from, to, text: m[0] };
  }
  return null;
}

const helpOnHover = hoverTooltip((view, at) => {
  if (inText(view.state, at)) return null;
  const word = nameAt(view.state, at);
  if (word === null) return null;
  // `prices.push` is explained as `array.push` when nothing else has the name.
  const dom = help(view.state.doc, word.text) ?? (word.text.includes('.') ? help(view.state.doc, word.text.slice(word.text.lastIndexOf('.') + 1)) : null);
  return dom === null ? null : { pos: word.from, end: word.to, above: true, create: () => ({ dom }) };
});

const setFocus = StateEffect.define<boolean>();
const dismiss = StateEffect.define<number>();
interface Asked {
  focused: boolean;
  call: Call | null;
  /** The bracket of a call whose help was closed with Escape. */
  dismissed: number | null;
}

/** What the call at the cursor takes, above it while its arguments are written. */
const callHelp = StateField.define<Asked>({
  create: () => ({ focused: false, call: null, dismissed: null }),
  update(value, tr) {
    let { focused, call, dismissed } = value;
    if (dismissed !== null && tr.docChanged) dismissed = tr.changes.mapPos(dismissed);
    for (const e of tr.effects) {
      if (e.is(setFocus)) focused = e.value;
      if (e.is(dismiss)) dismissed = e.value;
    }
    if (tr.docChanged || tr.selection !== undefined) {
      const { main } = tr.state.selection;
      call = main.empty ? callAt(tr.state.doc, main.head) : null;
      if (call === null || call.open !== dismissed) dismissed = null;
    }
    return focused === value.focused && call === value.call && dismissed === value.dismissed ? value : { focused, call, dismissed };
  },
  provide: (field) => [
    showTooltip.from(field, ({ focused, call, dismissed }): Tooltip | null => {
      if (!focused || call === null || call.open === dismissed) return null;
      return {
        pos: call.open,
        above: true,
        create: (view) => ({ dom: callBox(view.state.doc, call) }),
      };
    }),
    EditorView.focusChangeEffect.of((_, focused) => setFocus.of(focused)),
  ],
});

function callBox(doc: Text, call: Call): HTMLElement {
  const box = element('div', 'cm-help cm-call');
  const overloads = overloadsOf(doc, call.name);
  if (overloads.length === 0) return element('div', 'cm-no-help');
  for (const o of overloads.slice(0, MOST_SHOWN)) {
    const names = splitParams(o.params).map(nameOfParam);
    box.append(signature(call.name, o.params, o.returns, call.named === null ? call.index : names.indexOf(call.named)));
  }
  if (overloads[0]?.doc) box.append(told(overloads[0].doc));
  return box;
}

const closeHelp = keymap.of([
  {
    key: 'Escape',
    run: (view) => {
      const { call, dismissed } = view.state.field(callHelp);
      if (call === null || call.open === dismissed || overloadsOf(view.state.doc, call.name).length === 0) return false;
      view.dispatch({ effects: dismiss.of(call.open) });
      return true;
    },
  },
]);

/** The engine counts characters, CodeMirror UTF-16 units: `places` of the first as the second. `places` must rise. */
export function unitsOf(text: string, places: readonly number[]): number[] {
  // Without characters beyond the basic plane they are the same.
  if (!/[\ud800-\udbff]/.test(text)) return places.map((p) => Math.min(p, text.length));
  const wanted = [...new Set(places)].toSorted((a, b) => a - b);
  const found = new Map<number, number>();
  let [units, points] = [0, 0];
  for (const place of wanted) {
    while (points < place && units < text.length) {
      units += (text.codePointAt(units) ?? 0) > 0xffff ? 2 : 1;
      points++;
    }
    found.set(place, units);
  }
  return places.map((p) => found.get(p) ?? text.length);
}

/** The engine's findings as CodeMirror marks them. */
export function marksOf(text: string, findings: readonly ScriptDiagnostic[]): Diagnostic[] {
  const places = unitsOf(text, findings.flatMap((d) => [d.start, d.end]));
  return findings.map((d, i) => {
    const from = places[2 * i] ?? 0;
    return { from, to: Math.max(from, places[2 * i + 1] ?? from), severity: d.severity, message: d.message };
  });
}

const mistakes = linter(
  (view) => {
    const text = view.state.doc.toString();
    return marksOf(text, checkScript(text).diagnostics);
  },
  { delay: 180 },
);

const UNIT = 4;
const OPENS_BLOCK = /(?:=>|^\s*(?:if|else|for|while|switch|type|enum)\b.*|(?::?=|\b(?:var|varip)\b.*=)\s*(?:if|for|while|switch)\b.*)$/;
const withoutComment = (line: string): string => line.replace(/(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^"'/]|\/(?!\/))*/y, '$&\n').split('\n')[0]?.trimEnd() ?? '';
const widthOf = (line: string): number => (/^[ \t]*/.exec(line)?.[0] ?? '').replaceAll('\t', '    ').length;

/** Brackets a line opens and leaves open, texts left out. */
function leftOpen(code: string): number {
  let open = 0;
  for (const c of code.replace(/"(?:\\.|[^"\\])*"?|'(?:\\.|[^'\\])*'?/g, '')) {
    if (c === '(' || c === '[') open++;
    else if (c === ')' || c === ']') open = Math.max(0, open - 1);
  }
  return open;
}

/** Spaces a new line at `at` starts with: one level more after what opens a block or a bracket, the same otherwise. */
export function indentAt(doc: Text, at: number): number {
  const line = doc.lineAt(at);
  const before = doc.sliceString(line.from, at);
  const code = withoutComment(before);
  const width = widthOf(before);
  if (code.trim() === '') return width;
  if (leftOpen(code) > 0) return width + UNIT;
  if (callAt(doc, at) !== null || code.endsWith(',')) return width;
  // The end of a call over several lines goes back to where its statement began.
  let first = line;
  for (let call = callAt(doc, first.from); call !== null; call = callAt(doc, first.from)) first = doc.lineAt(call.open);
  const statement = first === line ? code : [...Array(line.number - first.number).keys()].map((i) => withoutComment(doc.line(first.number + i).text)).join(' ') + code;
  const from = widthOf(first.text) - (widthOf(first.text) % UNIT);
  return OPENS_BLOCK.test(statement) ? from + UNIT : from;
}

/** Folds what is indented deeper than the line above it. */
const folding = foldService.of((state, from) => {
  const line = state.doc.lineAt(from);
  if (line.text.trim() === '') return null;
  const width = widthOf(line.text);
  let end = line.to;
  for (let n = line.number + 1; n <= state.doc.lines; n++) {
    const next = state.doc.line(n);
    if (next.text.trim() === '') continue;
    if (widthOf(next.text) <= width) break;
    end = next.to;
  }
  return end > line.to ? { from: line.to, to: end } : null;
});

/** The colour a token names, `#rrggbb` and the two digits of its opacity when it has them. */
function colorOf(text: string): { hex: string; alpha: string } | null {
  const hex = text.startsWith('#') ? text : `#${language().entries.get(text)?.doc.slice(1) ?? ''}`;
  return /^#[0-9a-fA-F]{6}/.test(hex) ? { hex: hex.slice(0, 7).toLowerCase(), alpha: text.startsWith('#') ? hex.slice(7) : '' } : null;
}

/** A square in the colour of the code after it; clicking it picks another. */
class Swatch extends WidgetType {
  constructor(
    private readonly hex: string,
    private readonly alpha: string,
    private readonly length: number,
  ) {
    super();
  }
  override eq(other: Swatch): boolean {
    return other.hex === this.hex && other.alpha === this.alpha && other.length === this.length;
  }
  override toDOM(view: EditorView): HTMLElement {
    const input = document.createElement('input');
    input.type = 'color';
    input.className = 'cm-swatch';
    input.value = this.hex;
    input.tabIndex = -1;
    input.setAttribute('aria-label', `Pick another color than ${this.hex}`);
    input.addEventListener('change', () => {
      const from = view.posAtDOM(input);
      view.dispatch({ changes: { from, to: from + this.length, insert: `${input.value.toUpperCase()}${this.alpha}` }, userEvent: 'input.color' });
    });
    return input;
  }
  override ignoreEvent(): boolean {
    return true;
  }
}

function swatchesOf(view: EditorView): DecorationSet {
  const marks: ReturnType<Decoration['range']>[] = [];
  for (const { from, to } of view.visibleRanges) {
    syntaxTree(view.state).iterate({
      from,
      to,
      enter: (node) => {
        if (node.name !== 'color') return;
        const color = colorOf(view.state.sliceDoc(node.from, node.to));
        if (color !== null) marks.push(Decoration.widget({ widget: new Swatch(color.hex, color.alpha, node.to - node.from), side: 1 }).range(node.from));
      },
    });
  }
  return Decoration.set(marks);
}

const swatches = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = swatchesOf(view);
    }
    update(update: ViewUpdate): void {
      if (update.docChanged || update.viewportChanged || syntaxTree(update.startState) !== syntaxTree(update.state)) this.decorations = swatchesOf(update.view);
    }
  },
  { decorations: (plugin) => plugin.decorations },
);

const look = EditorView.theme({
  '.cm-help': { padding: '8px 12px', maxWidth: '560px', fontSize: '13px', lineHeight: '1.45' },
  '.cm-help p': { margin: '4px 0 0', color: 'var(--color-ink-muted)' },
  '.cm-help code': { fontFamily: 'var(--font-mono)', fontSize: '12.5px', color: 'var(--color-ink)' },
  '.cm-completionInfo .cm-help': { padding: '0' },
  '.cm-signature': { fontFamily: 'var(--font-mono)', fontSize: '12.5px', color: 'var(--color-ink-muted)' },
  '.cm-signature b': { color: 'var(--color-ink)', fontWeight: '600' },
  '.cm-tooltip:has(> .cm-no-help), .cm-no-help': { display: 'none' },
  '.cm-swatch': { appearance: 'none', width: '10px', height: '10px', margin: '0 4px 0 1px', padding: '0', border: 'none', borderRadius: '2px', cursor: 'pointer', verticalAlign: '-1px', background: 'none' },
  '.cm-swatch::-webkit-color-swatch-wrapper': { padding: '0' },
  '.cm-swatch::-webkit-color-swatch': { border: '1px solid rgb(255 255 255 / 0.25)', borderRadius: '2px' },
  '.cm-lint-marker': { width: '7px', height: '7px', marginTop: '0', alignSelf: 'center', borderRadius: '50%', content: 'none' },
  '.cm-lint-marker-error': { backgroundColor: 'var(--color-down)' },
  '.cm-lint-marker-warning': { backgroundColor: 'var(--color-warn)' },
});

/** Everything the editor knows about the language. */
export const pineSupport: Extension = [
  pine,
  pine.data.of({ autocomplete: suggest }),
  indentUnit.of(' '.repeat(UNIT)),
  indentService.of((context, at) => {
    const line = context.lineAt(at, -1);
    // Asked about the line after a break at `at`; other lines keep what they have.
    return context.simulatedBreak === at ? indentAt(context.state.doc, at) : widthOf(line.text);
  }),
  folding,
  mistakes,
  lintGutter(),
  helpOnHover,
  callHelp,
  Prec.high(closeHelp),
  swatches,
  look,
];
