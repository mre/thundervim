// Thundervim compose-window adapter.
//
// This is the only part of the extension that touches Thunderbird / the DOM.
// It bridges the pure vim engine to the plain-text compose editor, which is a
// contenteditable document (`document.body`) whose newlines are <br> elements.
//
// Design:
//   * In INSERT mode the native editor owns typing (IME, spellcheck, quoting
//     all keep working); we only intercept the exit-to-normal keys.
//   * In NORMAL / VISUAL mode we intercept keys, run the engine, and write the
//     resulting text + caret back into the DOM.
//   * The mode status bar is attached to <html> (outside <body>) so it is
//     never serialized into the outgoing message.

import {
  MODE,
  createState,
  handleKey,
  finishInsert,
  setSearch,
  computeMatches,
  syncFromEditor,
  rebaseFromEditor,
  applyTextEdit,
  clampNormal,
  lineStartAt,
  lineEndAt,
} from "./engine.ts";
import { DEFAULT_CONFIG, loadConfig } from "./config.ts";
import { executeEx } from "./ex.ts";
import { beginExPrompt, updateExPrompt } from "./ex-prompt.ts";
import {
  clearHistoryGroups,
  createHistoryGroups,
  hasHistoryGroup,
  recordHistoryGroup,
  takeHistoryGroup,
} from "./history-groups.ts";
import { renderStatusBar } from "./statusbar.ts";
import {
  isComposeBlock,
  projectComposeBody,
} from "./dom-projection.ts";
import {
  nativeEditorCommand,
  nativeHistoryCommand,
  vimHistoryCommand,
} from "./shortcuts.ts";
import type { State, Mode, SearchInfo } from "./engine.ts";
import type { ThundervimConfig } from "./config.ts";
import type { ExAction, ExEdit } from "./ex.ts";
import type { ExPrompt } from "./ex-prompt.ts";
import type {
  DomBoundary as Boundary,
  DomPoint,
  TopLevelSpan as Span,
  ProjectionEntry,
  DomProjection,
} from "./dom-projection.ts";

// Diagnostic hook exposed on the window for manual bug reports (Ctrl-Alt-D).
declare global {
  interface Window {
    thundervim_dump?: (label?: string) => unknown;
  }
}

interface RuntimeApi {
  onMessage?: {
    addListener(listener: (message: unknown) => void | Promise<void>): void;
  };
  sendMessage(message: unknown): Promise<unknown>;
}

interface BrowserApi {
  runtime?: RuntimeApi;
}

function extensionApi(): BrowserApi | null {
  const globals = globalThis as typeof globalThis & {
    browser?: BrowserApi;
    messenger?: BrowserApi;
  };
  return globals.messenger ?? globals.browser ?? null;
}

// ------------------------------------------------------------------ config
let config: ThundervimConfig = DEFAULT_CONFIG;

function applyConfig(next: ThundervimConfig): void {
  config = next;
  state.shiftwidth = config.shiftWidth;
  state.textwidth = config.textWidth;
}

// The adapter's normalized key event: a structural superset of the engine's
// KeyEvent (it also carries `code`, used by the macOS debug chord).
interface NormKey {
  key: string;
  code: string;
  shift: boolean;
  ctrl: boolean;
  alt: boolean;
  meta: boolean;
}

const state: State = createState("", 0);
state.shiftwidth = config.shiftWidth;
state.textwidth = config.textWidth;
state.mode = config.defaultMode === "normal" ? MODE.NORMAL : MODE.INSERT;
let enabled = config.enableOnStart;
let lastInsert: { key: string | null; time: number } = { key: null, time: 0 };
// Snapshot of the buffer at the moment Insert mode is entered from a command,
// used to recover the typed text for dot-repeat when Insert mode exits.
let insertStart: { text: string; cursor: number } | null = null;
// Active `/` or `?` prompt: { dir: 1|-1, query: string }, or null.
let searching: { dir: number; query: string } | null = null;
// Active `:` prompt plus the Visual range captured when it was opened.
let commanding: {
  prompt: ExPrompt;
  visualRange?: LinearRange;
} | null = null;
// Transient status-bar note, shown until the next command.
let statusMsg = "";
// Set when we consume a key; used to cancel the editor's resulting text-input
// edit. Thunderbird's editor inserts characters via `beforeinput`, which a
// content-script `keydown` preventDefault() does not cancel on its own.
let suppressInput = false;
// Vim edits use Gecko transactions when available so native and Vim history
// keys traverse one timeline. A failed transaction disables the bridge for the
// rest of the compose session and falls back to the safe split-history path.
let sharedNativeHistory = true;
let applyingVimTransaction = false;
const nativeHistoryGroups = createHistoryGroups();
// Extra cursor offsets for multi-cursor Insert-mode mirroring. The primary
// cursor remains `state.cursor` so existing vim motions/operators keep working.
let extraCursors: number[] = [];

function allCursors(): number[] {
  return Array.from(new Set([state.cursor, ...extraCursors])).sort(
    (a, b) => a - b,
  );
}

function normalizeExtraCursors(): void {
  extraCursors = Array.from(new Set(extraCursors))
    .filter((pos) => pos !== state.cursor)
    .sort((a, b) => a - b);
}

function clearExtraCursors(): void {
  if (!extraCursors.length) return;
  extraCursors = [];
  render();
  updateBar();
}

function multiCursorCount(): number {
  return 1 + extraCursors.length;
}

// ---------------------------------------------------------- DOM <-> text


// Narrowing helpers that mirror the original numeric nodeType checks.
function isText(node: Node): node is Text {
  return node.nodeType === 3;
}
function isElement(node: Node): node is Element {
  return node.nodeType === 1;
}

// A serialized read of the editor body: linear text plus the caret offset.
interface ReadResult {
  text: string;
  caret: number;
}

// A [start, end) linear selection span.
interface LinearRange {
  start: number;
  end: number;
}


function isChromeOverlay(node: Node): boolean {
  return (
    isElement(node) &&
    (node.id === "thundervim-status" ||
      node.id === "thundervim-cursor" ||
      node.id === "thundervim-multi-cursors" ||
      node.id === "thundervim-highlights" ||
      node.id === "thundervim-dump")
  );
}

function rootOverlay(id: string): HTMLElement | null {
  const root = document.documentElement;
  const body = document.body;
  if (!root) return null;
  for (const child of Array.from(root.children)) {
    if (child !== body && child instanceof HTMLElement && child.id === id)
      return child;
  }
  return null;
}

// Serialize the editor body to a linear string and locate the caret offset.
// The projection virtualizes collapsible HTML whitespace without changing the
// source DOM, and is also the sole source of edit/cursor boundaries below.
function readBuffer(): ReadResult | null {
  const body = document.body;
  if (!body) return null;
  const sel = window.getSelection();
  const focusNode: Node | null = sel && sel.rangeCount ? sel.focusNode : null;
  const focusOffset = sel && sel.rangeCount ? sel.focusOffset : 0;
  const projection = projectComposeBody(body, focusNode, focusOffset);
  return { text: projection.text, caret: projection.caret };
}

const DEBUG_TRACE_LIMIT = 200;

interface DebugTraceEntry {
  seq: number;
  ms: number;
  event: string;
  mode: Mode;
  history: "native" | "split";
  cursor: number;
  model: string;
  dom: string | null;
  caret: number | null;
  structure: string;
  details: Record<string, string | number | boolean | null>;
}

let debugTraceStarted = Date.now();
const debugTrace: DebugTraceEntry[] = [];
let debugTraceSeq = 0;
let debugTracing = false;
let tracingDebugEvent = false;

function textFingerprint(text: string): string {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `${text.length}:${(hash >>> 0).toString(16).padStart(8, "0")}`;
}

function domStructure(): string {
  const body = document.body;
  if (!body) return "";
  function describe(node: Node, depth: number): string {
    if (isText(node)) return `#text(${node.data.length})`;
    if (!isElement(node) || isChromeOverlay(node)) return "";
    if (depth >= 4) return `<${node.tagName.toLowerCase()}>`;
    const children = Array.from(node.childNodes)
      .map((child) => describe(child, depth + 1))
      .filter(Boolean)
      .join("");
    return `<${node.tagName.toLowerCase()}>${children}</${node.tagName.toLowerCase()}>`;
  }
  return Array.from(body.childNodes)
    .map((node) => describe(node, 0))
    .filter(Boolean)
    .join("");
}

// Bounded, memory-only flight recorder. It intentionally stores fingerprints
// and DOM shape rather than message text; the explicit dump already carries the
// current text/HTML when the user chooses to copy it.
function traceDebug(
  event: string,
  details: Record<string, string | number | boolean | null> = {},
  captureDom = true,
): void {
  if (!debugTracing || tracingDebugEvent) return;
  tracingDebugEvent = true;
  try {
    const dom = captureDom ? readBuffer() : null;
    debugTrace.push({
      seq: ++debugTraceSeq,
      ms: Date.now() - debugTraceStarted,
      event,
      mode: state.mode,
      history: sharedNativeHistory ? "native" : "split",
      cursor: state.cursor,
      model: textFingerprint(state.text),
      dom: dom ? textFingerprint(dom.text) : null,
      caret: dom ? dom.caret : null,
      structure: captureDom ? domStructure() : "",
      details,
    });
    if (debugTrace.length > DEBUG_TRACE_LIMIT) debugTrace.shift();
  } finally {
    tracingDebugEvent = false;
  }
}

// Rebuild the editor body from a linear string and place the caret. This is the
// last-resort path for an explicit Vim edit only. Keep pre-wrap local to the new
// block instead of changing body presentation attributes that become message
// content.
function writeBuffer(text: string, caret: number): void {
  const body = document.body;
  if (!body) return;
  const block = document.createElement("div");
  block.style.whiteSpace = "pre-wrap";
  const textNode = document.createTextNode(text);
  block.appendChild(textNode);
  body.replaceChildren(block);
  const off = caret < 0 ? 0 : caret > text.length ? text.length : caret;
  const range = document.createRange();
  range.setStart(textNode, off);
  range.collapse(true);
  const sel = window.getSelection()!;
  sel.removeAllRanges();
  sel.addRange(range);
}

// ------------------------------------------------ formatting-preserving write

function commonPrefixLen(a: string, b: string): number {
  const m = Math.min(a.length, b.length);
  let i = 0;
  while (i < m && a.charCodeAt(i) === b.charCodeAt(i)) i++;
  return i;
}
function commonSuffixLen(a: string, b: string, prefix: number): number {
  const m = Math.min(a.length, b.length) - prefix;
  let s = 0;
  while (
    s < m &&
    a.charCodeAt(a.length - 1 - s) === b.charCodeAt(b.length - 1 - s)
  )
    s++;
  return s;
}

interface TextDiff {
  start: number;
  oldEnd: number;
  replacement: string;
}

// Repeated characters can produce two equally small diffs. Anchor the choice to
// the resulting Vim cursor so an edit beside a textless element stays on the
// side the user targeted instead of jumping across that element.
function textDiff(oldText: string, newText: string, caret: number): TextDiff {
  function fromPrefix(prefix: number, suffix: number): TextDiff {
    return {
      start: prefix,
      oldEnd: oldText.length - suffix,
      replacement: newText.slice(prefix, newText.length - suffix),
    };
  }

  const leading = commonPrefixLen(oldText, newText);
  const prefixFirst = fromPrefix(
    leading,
    commonSuffixLen(oldText, newText, leading),
  );
  const trailing = commonSuffixLen(oldText, newText, 0);
  const prefixLimit = Math.min(
    oldText.length - trailing,
    newText.length - trailing,
  );
  let alternatePrefix = 0;
  while (
    alternatePrefix < prefixLimit &&
    oldText.charCodeAt(alternatePrefix) === newText.charCodeAt(alternatePrefix)
  )
    alternatePrefix++;
  const suffixFirst = fromPrefix(alternatePrefix, trailing);

  function distance(diff: TextDiff): number {
    const newEnd = diff.start + diff.replacement.length;
    return Math.min(Math.abs(diff.start - caret), Math.abs(newEnd - caret));
  }
  return distance(suffixFirst) < distance(prefixFirst)
    ? suffixFirst
    : prefixFirst;
}

// Gecko may preserve an inserted space at a block join as NBSP. That is the
// same rendered edit and must not disable the native history bridge. Keep the
// actual DOM spelling in the model after accepting this equivalence.
function nativeTextEquivalent(expected: string, actual: string): boolean {
  if (expected.length !== actual.length) return false;
  for (let i = 0; i < expected.length; i++) {
    const a = expected.charAt(i);
    const b = actual.charAt(i);
    if (a === b) continue;
    if ((a === " " && b === "\u00a0") || (a === "\u00a0" && b === " "))
      continue;
    return false;
  }
  return true;
}

function disableNativeHistoryBridge(reason = "unavailable"): void {
  if (!sharedNativeHistory) return;
  sharedNativeHistory = false;
  clearHistoryGroups(nativeHistoryGroups);
  traceDebug("history:split", { reason });
  if (typeof console !== "undefined" && console.warn) {
    console.warn(
      "thundervim: native undo bridge unavailable; using split history",
    );
  }
}

// Submit a Vim text change to Gecko as one editor transaction. Unlike direct
// DOM mutation, execCommand preserves contenteditable's native undo buffer.
// The API is deprecated on the open web, but remains the only transaction API
// exposed by Thunderbird's compose editor to a content script.
function applyNativeTransaction(
  oldText: string,
  newText: string,
  caret: number,
  placeCaret: boolean,
): boolean {
  if (!sharedNativeHistory || oldText === newText) return false;
  const { start: p, oldEnd: qOld, replacement: repl } = textDiff(
    oldText,
    newText,
    caret,
  );
  traceDebug("native-edit:start", {
    start: p,
    oldEnd: qOld,
    replacementLength: repl.length,
    old: textFingerprint(oldText),
    next: textFingerprint(newText),
  });
  const body = document.body;
  if (
    body &&
    projectComposeBody(body).atomicOffsets.some(
      (offset) => p < offset && offset < qOld,
    )
  ) {
    disableNativeHistoryBridge("atomic-range");
    return false;
  }
  if (!selectRangeInDom(p, qOld)) {
    disableNativeHistoryBridge("range-selection-failed");
    return false;
  }

  let applied = false;
  applyingVimTransaction = true;
  try {
    applied = repl
      ? document.execCommand("insertText", false, repl)
      : document.execCommand("delete", false);
  } catch {
    applied = false;
  } finally {
    applyingVimTransaction = false;
  }

  const current = readBuffer();
  const exact = !!current && current.text === newText;
  const equivalent = !!current && nativeTextEquivalent(newText, current.text);
  traceDebug("native-edit:end", {
    applied,
    exact,
    equivalent,
    current: current ? textFingerprint(current.text) : null,
  });
  if (!applied || !equivalent) {
    disableNativeHistoryBridge("native-result-mismatch");
    return false;
  }
  if (!exact) state.text = current.text;
  if (placeCaret) setNativeCaret(caret);
  return true;
}

// Collapse the native selection to a single linear offset.
function setNativeCaret(offset: number): void {
  const b = domBoundary(offset);
  if (!b) return;
  try {
    const range = document.createRange();
    range.setStart(b.node, b.offset);
    range.collapse(true);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);
  } catch {
    /* boundary went stale; ignore */
  }
}

// Replace linear span [start, end) through the projection entries. Deleting
// each represented character separately preserves images and other DOM nodes
// that intentionally contribute no text to the Vim model. The returned restore
// function puts the containing block back exactly if projection verification
// fails, so structural fallbacks never inspect a partially edited tree.
function generalReplace(
  start: number,
  end: number,
  repl: string,
): (() => void) | null {
  const body = document.body;
  if (!body) return null;
  const projection = projectComposeBody(body);
  if (start < 0 || end < start || end > projection.entries.length) return null;

  const insertion =
    start < end
      ? projection.entries[start].start
      : projection.boundaryAt(start, "left");
  const finalBoundary =
    start < end ? projection.entries[end - 1].end : insertion;
  if (!insertion || !finalBoundary) return null;
  const block = nearestBlock(insertion.node);
  if (!block || block !== nearestBlock(finalBoundary.node)) return null;
  const snapshot = block.cloneNode(true) as Element;
  const restore = () => {
    block.replaceChildren(...Array.from(snapshot.childNodes));
  };

  try {
    for (let i = end - 1; i >= start; i--) {
      const entry = projection.entries[i];
      const range = document.createRange();
      range.setStart(entry.start.node, entry.start.offset);
      range.setEnd(entry.end.node, entry.end.offset);
      range.deleteContents();
    }
    if (repl) {
      const range = document.createRange();
      range.setStart(insertion.node, insertion.offset);
      range.collapse(true);
      const fragment = document.createDocumentFragment();
      const lines = repl.split("\n");
      for (let i = 0; i < lines.length; i++) {
        if (lines[i]) fragment.appendChild(document.createTextNode(lines[i]));
        if (i + 1 < lines.length) fragment.appendChild(document.createElement("br"));
      }
      range.insertNode(fragment);
    }
    return restore;
  } catch {
    restore();
    return null;
  }
}

// Nearest ancestor block element (stops at body). Text nodes resolve to their
// parent's block. Returns null if the node lives directly under body with no
// block wrapper.
function nearestBlock(node: Node): Element | null {
  let n: Node | null = node && isText(node) ? node.parentNode : node;
  while (n && n !== document.body) {
    if (isElement(n) && isComposeBlock(n)) return n;
    n = n.parentNode;
  }
  return null;
}

// True if the changed span [p, qOld) crosses a block boundary, i.e. the block
// holding the last unchanged char before the edit differs from the one holding
// the first unchanged char after it. A stray body-level node (whitespace, an
// inserted separator) resolves to a null block, which also counts as crossing.
function editCrossesBlock(p: number, qOld: number, oldLen: number): boolean {
  const pa = domPointAt(p > 0 ? p - 1 : 0);
  const pb = domPointAt(qOld < oldLen ? qOld : oldLen);
  const ba = pa ? nearestBlock(pa.node) : null;
  const bb = pb ? nearestBlock(pb.node) : null;
  return ba !== bb;
}

// Linear [start, end) span of every direct child of body. It comes from the
// same projection as reads and boundaries, so whitespace/newline rules cannot
// drift between rich-DOM preservation and editing.
function topLevelSpans(): Span[] | null {
  const body = document.body;
  return body ? Array.from(projectComposeBody(body).topLevelSpans) : null;
}

// Index of the span whose [start, end) contains offset o, else the last span
// starting at or before o.
function childIndexContaining(spans: Span[], o: number): number {
  let best = -1;
  for (let i = 0; i < spans.length; i++) {
    if (spans[i].start <= o && o < spans[i].end) return i;
    if (spans[i].start <= o) best = i;
  }
  return best;
}

// Structural edit that re-renders only the top-level blocks the change spans,
// replacing them with a single pre-wrap <div> of the corresponding slice of
// newText. Sibling nodes (quoted reply, signature blocks below) are untouched,
// so a cross-block join no longer flattens the whole body. Returns true once
// the DOM matches newText.
function scopedRewrite(
  oldText: string,
  newText: string,
  p: number,
  qOld: number,
  caret: number,
  placeCaret: boolean,
): boolean {
  const body = document.body;
  if (!body) return false;
  const spans = topLevelSpans();
  if (!spans || !spans.length) return false;
  let i0 = childIndexContaining(spans, p > 0 ? p - 1 : p);
  let i1: number;
  // A previous whole-line deletion leaves an empty fallback block behind. Use
  // that block for a subsequent undo insertion instead of consuming the rich
  // quote/signature whose projected content starts at the same offset.
  if (p === qOld) {
    const emptyBlock = spans.findIndex(
      (span) =>
        span.start === p &&
        span.end === p &&
        isElement(span.node) &&
        isComposeBlock(span.node),
    );
    if (emptyBlock >= 0) i0 = emptyBlock;
    i1 = i0;
  } else {
    const lastOld = oldText.length > 0 ? oldText.length - 1 : 0;
    i1 = childIndexContaining(
      spans,
      qOld < oldText.length ? qOld : lastOld,
    );
  }
  if (i0 < 0 || i1 < 0 || i1 < i0) return false;

  const pureDeletion = newText.length === oldText.length - (qOld - p);
  const preservedNext = pureDeletion
    ? spans.findIndex(
        (span, index) =>
          index > i0 &&
          span.start + (span.leadingBreak ? 1 : 0) === qOld,
      )
    : -1;
  const affectedContentStart =
    spans[i0].start + (spans[i0].leadingBreak ? 1 : 0);
  const keepEmptyBlock =
    preservedNext > i0 && p <= affectedContentStart && preservedNext <= i1;
  if (keepEmptyBlock) i1 = preservedNext - 1;

  const startOff = spans[i0].start;
  const endOff = spans[i1].end;
  const newEndOff = endOff + (newText.length - oldText.length);
  if (!keepEmptyBlock && newEndOff < startOff) return false;
  // A top-level block span owns the synthetic newline emitted when entering
  // that block. The replacement block emits it too, so do not duplicate it in
  // the replacement text node.
  const sliceStart = startOff + (spans[i0].leadingBreak ? 1 : 0);
  const slice = keepEmptyBlock ? "" : newText.slice(sliceStart, newEndOff);
  const parent = spans[i0].node.parentNode!;
  const stop = spans[i1].node.nextSibling;
  const anchor = spans[i0].node;
  if (slice.length > 0 || keepEmptyBlock) {
    const div = document.createElement("div");
    div.style.whiteSpace = "pre-wrap";
    div.appendChild(document.createTextNode(slice));
    parent.insertBefore(div, anchor);
  }
  let cur: ChildNode | null = anchor;
  while (cur && cur !== stop) {
    const next: ChildNode | null = cur.nextSibling;
    parent.removeChild(cur);
    cur = next;
  }
  const chk = readBuffer();
  if (!chk || chk.text !== newText) return false;
  if (placeCaret) setNativeCaret(caret);
  return true;
}

// Bring the DOM in line with `newText` by applying only the changed span, so
// untouched markup (quote levels, bold, links, ...) is preserved. Falls back
// to a full flat rewrite only if a general edit can't reproduce newText.
function applyEdit(
  oldText: string,
  newText: string,
  caret: number,
  placeCaret: boolean,
): void {
  if (oldText === newText) {
    if (placeCaret) setNativeCaret(caret);
    return;
  }
  const { start: p, oldEnd: qOld, replacement: repl } = textDiff(
    oldText,
    newText,
    caret,
  );

  // Fast path: the whole changed span lives inside one text node. Verify the
  // projected result because a normal-flow node can collapse newly inserted
  // whitespace differently from the Vim buffer.
  const a = domPointAt(p);
  const b = domPointAt(qOld);
  if (
    a &&
    b &&
    !a.br &&
    !b.br &&
    a.node === b.node &&
    isText(a.node) &&
    !repl.includes("\n") &&
    a.offset <= b.offset
  ) {
    const d = a.node.data;
    a.node.data = d.slice(0, a.offset) + repl + d.slice(b.offset);
    const check = readBuffer();
    if (check?.text === newText) {
      if (placeCaret) setNativeCaret(caret);
      traceDebug("dom-edit:text-splice", { start: p, oldEnd: qOld });
      return;
    }
    // Restore the exact source node before trying a structural fallback. This
    // keeps source indentation intact and gives scopedRewrite clean spans.
    a.node.data = d;
    const rewritten = scopedRewrite(
      oldText,
      newText,
      p,
      qOld,
      caret,
      placeCaret,
    );
    traceDebug("dom-edit:scoped-after-text-splice", { rewritten });
    if (rewritten) return;
  }

  // A cross-block edit (e.g. J joining two <p>) can't be spliced: deleting
  // across the boundary strands two blocks and leaves a synthetic newline that
  // no longer matches the model. Re-render just the affected top-level blocks,
  // leaving quoted-reply and other siblings intact. Decide before mutating the
  // DOM so scopedRewrite reads a clean tree.
  if (editCrossesBlock(p, qOld, oldText.length)) {
    const rewritten = scopedRewrite(
      oldText,
      newText,
      p,
      qOld,
      caret,
      placeCaret,
    );
    traceDebug("dom-edit:scoped-rewrite", { rewritten });
    if (rewritten) return;
  } else {
    const restore = generalReplace(p, qOld, repl);
    if (restore) {
      // Within-block cross-boundary edit (e.g. spanning a <br> or inline tag).
      // The range surgery preserves surrounding formatting when it reproduces
      // newText exactly.
      const check = readBuffer();
      const matched = !!check && check.text === newText;
      traceDebug("dom-edit:range", { matched });
      if (matched) {
        if (placeCaret) setNativeCaret(caret);
        return;
      }
      restore();
    }
    // The splice didn't reproduce newText; try the scoped re-render from the
    // restored tree before the last-resort flat writer.
    const rewritten = scopedRewrite(
      oldText,
      newText,
      p,
      qOld,
      caret,
      placeCaret,
    );
    traceDebug("dom-edit:scoped-after-range", { rewritten });
    if (rewritten) return;
  }
  if (typeof console !== "undefined" && console.warn) {
    console.warn(
      "thundervim: flat-render fallback for a structural edit\n" +
        "oldText=" +
        JSON.stringify(oldText) +
        "\nnewText=" +
        JSON.stringify(newText) +
        "\nbodyHTML=" +
        (document.body ? document.body.innerHTML : ""),
    );
  }
  traceDebug("dom-edit:flat-rewrite", {
    old: textFingerprint(oldText),
    next: textFingerprint(newText),
  });
  writeBuffer(newText, caret);
}

// Render the engine's buffer into the live DOM, preserving formatting.
// `placeCaret` positions the native caret (needed when entering Insert mode).
function syncDom(placeCaret: boolean): void {
  if (!document.body) return;
  const cur = readBuffer();
  const oldText = cur ? cur.text : "";
  const textChanged = oldText !== state.text;
  const attemptedNative = sharedNativeHistory && textChanged;
  const appliedNative =
    oldText !== state.text &&
    applyNativeTransaction(oldText, state.text, state.cursor, placeCaret);
  if (oldText !== state.text && !appliedNative) {
    // Re-read after a failed native attempt in case Gecko partially changed the
    // DOM, then repair it through the existing formatting-preserving writer.
    const latest = readBuffer();
    applyEdit(
      latest ? latest.text : oldText,
      state.text,
      state.cursor,
      placeCaret,
    );
    // applyNativeTransaction materializes a real DOM selection before calling
    // Gecko. Do not leave that failed edit range active in Normal mode.
    if (attemptedNative && !placeCaret) setNativeCaret(state.cursor);
  } else if (oldText === state.text && placeCaret) {
    setNativeCaret(state.cursor);
  }
  if (appliedNative) recordHistoryGroup(nativeHistoryGroups, 1);
  if (textChanged) {
    syncEditorPad(state.text);
    if (placeCaret) setNativeCaret(state.cursor);
  }
}

// Gecko needs a final bogus <br> to make an empty trailing line caret-reachable.
// Add it only as part of an explicit edit/history operation; reads, rendering,
// startup, and navigation never create or remove message nodes.
function syncEditorPad(text: string): void {
  const body = document.body;
  if (!body) return;
  const last = body.lastChild;
  const hasPad = !!last && isElement(last) && last.tagName === "BR";
  const needsPad = text.length === 0 || text.endsWith("\n");
  if (needsPad && !hasPad) body.appendChild(document.createElement("br"));
  if (!needsPad && hasPad) body.removeChild(last);
}

// After the app handled a native paste/cut/undo in Normal mode, pull the
// engine's buffer back in line with the DOM. Gecko's undo manager is separate
// from Vim's, so a native text change starts a fresh Vim-history baseline. A
// formatting or copy command leaves the text unchanged and preserves history.
function resyncFromDom(): void {
  const b = readBuffer();
  if (!b || b.text === state.text) {
    traceDebug("native-command:resync", { changed: false });
    return;
  }
  rebaseFromEditor(state, b.text, b.caret);
  state.mode = MODE.NORMAL;
  extraCursors = [];
  syncDom(false);
  updateBar();
  traceDebug("native-command:resync", { changed: true });
}

// After a native command applied to the Vim visual selection: formatting/copy
// leaves the text intact (land on the selection start, like a Vim operator),
// while paste/cut replaces it and rebases history. Either way, return to Normal
// mode and collapse the native selection.
function afterVisualNativeCommand(caretOffset: number): void {
  const b = readBuffer();
  if (!b) return;
  if (b.text !== state.text) {
    rebaseFromEditor(state, b.text, b.caret);
  } else {
    state.text = b.text;
    const last = b.text.length > 0 ? b.text.length - 1 : 0;
    state.cursor = caretOffset < last ? caretOffset : last;
  }
  state.mode = MODE.NORMAL;
  state.anchor = null;
  extraCursors = [];
  setNativeCaret(state.cursor);
  syncDom(false);
  updateBar();
}


// ---------------------------------------------------- block cursor overlay

// Map a linear offset through the shared read-only projection.
function domPointAt(target: number, preferNext = false): DomPoint | null {
  const body = document.body;
  return body
    ? projectComposeBody(body).pointAt(target, preferNext ? "right" : "left")
    : null;
}

function domBoundary(offset: number): Boundary | null {
  const body = document.body;
  return body ? projectComposeBody(body).boundaryAt(offset, "left") : null;
}

function rangeRect(range: Range): DOMRect | null {
  const rects = range.getClientRects();
  const rect = rects.length
    ? rects[rects.length - 1]
    : range.getBoundingClientRect();
  return rect && (rect.width > 0 || rect.height > 0) ? rect : null;
}

function entryRect(entry: ProjectionEntry): DOMRect | null {
  const range = document.createRange();
  try {
    range.setStart(entry.start.node, entry.start.offset);
    range.setEnd(entry.end.node, entry.end.offset);
    return rangeRect(range);
  } catch {
    return null;
  }
}

function selectedNodeRect(node: Node): DOMRect | null {
  const range = document.createRange();
  try {
    range.selectNode(node);
    return rangeRect(range);
  } catch {
    return null;
  }
}

function lineMetrics(boundary: Boundary): {
  left: number;
  top: number;
  height: number;
} {
  const body = document.body;
  const element =
    boundary.node instanceof Element
      ? boundary.node
      : boundary.node.parentElement || body;
  const style = element ? window.getComputedStyle(element) : null;
  const fontSize = Number.parseFloat(style?.fontSize || "") || 16;
  const parsedLineHeight = Number.parseFloat(style?.lineHeight || "");
  const height = Number.isFinite(parsedLineHeight)
    ? parsedLineHeight
    : Math.max(16, fontSize * 1.2);
  const rect = (nearestBlock(boundary.node) || element || body)?.getBoundingClientRect();
  const paddingLeft = Number.parseFloat(style?.paddingLeft || "") || 0;
  return {
    left: (rect?.left ?? 0) + paddingLeft,
    top: rect?.top ?? 0,
    height,
  };
}

function collapsedRangeRect(boundary: Boundary): DOMRect | null {
  const range = document.createRange();
  try {
    range.setStart(boundary.node, boundary.offset);
    range.collapse(true);
    return rangeRect(range);
  } catch {
    return null;
  }
}

function zeroWidthRect(left: number, top: number, height: number): DOMRect {
  return new DOMRect(left, top, 0, height);
}

function isLineBreakEntry(entry: ProjectionEntry | null): boolean {
  return (
    !!entry &&
    (entry.kind === "br" ||
      entry.kind === "synthetic" ||
      (entry.kind === "text" && entry.char === "\n"))
  );
}

// Read-only geometry for the Normal-mode cursor. Normal characters use their
// exact Range fragments. Newlines and empty/end positions are derived from the
// adjacent character, <br>, or containing block; no marker enters the message.
function cursorRectAt(
  pos: number,
  projection?: DomProjection,
): { rect: DOMRect; collapsed: boolean } | null {
  const body = document.body;
  if (!body) return null;
  const currentProjection = projection ?? projectComposeBody(body);
  const entry = currentProjection.entryAt(pos);
  if (entry && entry.kind === "text" && entry.char !== "\n") {
    const rect = entryRect(entry);
    if (rect) return { rect, collapsed: false };
  }

  const boundary =
    (entry ? entry.start : currentProjection.boundaryAt(pos, "left")) || {
      node: body,
      offset: 0,
    };
  const previous = pos > 0 ? currentProjection.entryAt(pos - 1) : null;

  // A cursor on a line break sits at the right edge of the preceding rendered
  // character, including the final visual fragment of a wrapped line.
  if (isLineBreakEntry(entry)) {
    const previousRect =
      previous && !isLineBreakEntry(previous) ? entryRect(previous) : null;
    if (previousRect)
      return {
        rect: zeroWidthRect(previousRect.right, previousRect.top, previousRect.height),
        collapsed: true,
      };
    const breakRect =
      entry?.kind === "br" ? selectedNodeRect(entry.node) : entryRect(entry!);
    if (breakRect)
      return {
        rect: zeroWidthRect(breakRect.left, breakRect.top, breakRect.height),
        collapsed: true,
      };
  }

  // After a real or pre-wrap line break there is no character to measure.
  // Advance by one computed line height and use the block's content edge.
  if (isLineBreakEntry(previous)) {
    const metrics = lineMetrics(boundary);
    const breakRect =
      previous?.kind === "br"
        ? selectedNodeRect(previous.node)
        : entryRect(previous!);
    const top = breakRect
      ? breakRect.height > 0
        ? breakRect.bottom
        : breakRect.top + metrics.height
      : metrics.top + metrics.height;
    return {
      rect: zeroWidthRect(
        metrics.left,
        top,
        breakRect?.height || metrics.height,
      ),
      collapsed: true,
    };
  }

  const collapsed = collapsedRangeRect(boundary);
  if (collapsed) return { rect: collapsed, collapsed: true };

  if (previous) {
    const previousRect = entryRect(previous);
    if (previousRect)
      return {
        rect: zeroWidthRect(previousRect.right, previousRect.top, previousRect.height),
        collapsed: true,
      };
  }

  const metrics = lineMetrics(boundary);
  return {
    rect: zeroWidthRect(metrics.left, metrics.top, metrics.height),
    collapsed: true,
  };
}

function cursorRect(
  projection?: DomProjection,
): { rect: DOMRect; collapsed: boolean } | null {
  return cursorRectAt(state.cursor, projection);
}

function ensureCursor(): HTMLElement | null {
  const root = document.documentElement;
  if (!root) return null;
  let el = rootOverlay("thundervim-cursor");
  if (!el) {
    el = document.createElement("div");
    el.id = "thundervim-cursor";
    el.setAttribute("contenteditable", "false");
    root.appendChild(el);
  }
  return el;
}

function ensureMultiCursors(): HTMLElement | null {
  const root = document.documentElement;
  if (!root) return null;
  let el = rootOverlay("thundervim-multi-cursors");
  if (!el) {
    el = document.createElement("div");
    el.id = "thundervim-multi-cursors";
    el.setAttribute("contenteditable", "false");
    root.appendChild(el);
  }
  return el;
}

function drawCursor(
  el: HTMLElement,
  cr: { rect: DOMRect; collapsed: boolean },
): void {
  const r = cr.rect;
  el.style.display = "block";
  el.style.left = r.left + "px";
  el.style.top = r.top + "px";
  el.style.width = (!cr.collapsed && r.width > 0 ? r.width : 8) + "px";
  const height = cr.collapsed ? Math.max(r.height, 16) : r.height || 16;
  el.style.height = height + "px";
}

function updateExtraCursors(projection?: DomProjection): void {
  const cont = ensureMultiCursors();
  if (!cont) return;
  while (cont.firstChild) cont.removeChild(cont.firstChild);
  if (!enabled || !extraCursors.length) {
    cont.style.display = "none";
    return;
  }
  cont.style.display = "block";
  for (const pos of extraCursors) {
    const cr = cursorRectAt(pos, projection);
    if (!cr) continue;
    const el = document.createElement("div");
    el.className = "thundervim-extra-cursor";
    drawCursor(el, cr);
    cont.appendChild(el);
  }
}

function updateCursor(projection?: DomProjection): void {
  const el = ensureCursor();
  const normalish = enabled && state.mode !== MODE.INSERT;
  // Keep caret presentation on extension-owned <html> state. Body attributes
  // are serialized as message content and observed by interoperability guards.
  if (normalish)
    document.documentElement?.setAttribute("data-thundervim-hide-caret", "");
  else document.documentElement?.removeAttribute("data-thundervim-hide-caret");
  if (!el) return;
  if (!normalish) {
    el.style.display = "none";
    updateExtraCursors(projection);
    return;
  }
  const cr = cursorRect(projection);
  if (!cr || !cr.rect) {
    el.style.display = "none";
    updateExtraCursors(projection);
    return;
  }
  drawCursor(el, cr);
  updateExtraCursors(projection);
}

// Keep a Vim motion's fake cursor inside the compose viewport. The cursor is a
// fixed overlay, so it cannot rely on native selection scrolling.
function scrollCursorIntoView(): void {
  const point = domPointAt(state.cursor);
  const block = point ? nearestBlock(point.node) : null;
  block?.scrollIntoView({ block: "nearest", inline: "nearest" });

  const cr = cursorRect();
  if (!cr) return;

  const margin = 8;
  const statusHeight =
    document.getElementById("thundervim-status")?.getBoundingClientRect()
      .height ?? 0;
  const visibleTop = margin;
  const visibleBottom = window.innerHeight - statusHeight - margin;
  let delta = 0;
  if (cr.rect.top < visibleTop) delta = cr.rect.top - visibleTop;
  else if (cr.rect.bottom > visibleBottom)
    delta = cr.rect.bottom - visibleBottom;
  if (delta) window.scrollBy(0, delta);
}

// ------------------------------------------------ visual selection overlay

// The selected linear range [start, end) for the current visual mode.
function selectionRange(): LinearRange | null {
  if (state.anchor == null) return null;
  if (state.mode === MODE.VISUAL) {
    return {
      start: Math.min(state.anchor, state.cursor),
      end: Math.max(state.anchor, state.cursor) + 1,
    };
  }
  if (state.mode === MODE.VLINE) {
    const text = state.text;
    const lo = Math.min(state.anchor, state.cursor);
    const hi = Math.max(state.anchor, state.cursor);
    return {
      start: lineStartAt(text, lo),
      end: lineEndAt(text, hi),
    };
  }
  return null;
}

function buildDomRange(
  start: number,
  end: number,
  projection?: DomProjection,
): Range | null {
  const body = document.body;
  if (!body) return null;
  const currentProjection = projection ?? projectComposeBody(body);
  // Non-empty selections use the exact source boundaries of their projected
  // characters. This keeps textless elements between adjacent entries out of a
  // native edit while retaining synthetic block-break ranges.
  const ps =
    end > start
      ? currentProjection.entries[start]?.start
      : currentProjection.boundaryAt(start, "left");
  const pe =
    end > start
      ? currentProjection.entries[end - 1]?.end
      : currentProjection.boundaryAt(end, "left");
  if (!ps || !pe) return null;
  const r = document.createRange();
  try {
    r.setStart(ps.node, ps.offset);
    r.setEnd(pe.node, pe.offset);
  } catch {
    return null;
  }
  return r;
}

// Put the real DOM selection over [start, end) so a native command issued next
// (Cmd+B/I/U, copy, cut, paste) acts on the vim visual selection -- which is
// otherwise only an overlay while the native selection stays collapsed.
function selectRangeInDom(start: number, end: number): boolean {
  const r = buildDomRange(start, end);
  if (!r) return false;
  try {
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(r);
    return true;
  } catch {
    return false;
  }
}

function ensureHighlights(): HTMLElement | null {
  const root = document.documentElement;
  if (!root) return null;
  let el = rootOverlay("thundervim-highlights");
  if (!el) {
    el = document.createElement("div");
    el.id = "thundervim-highlights";
    el.setAttribute("contenteditable", "false");
    root.appendChild(el);
  }
  return el;
}

function updateHighlights(projection?: DomProjection): void {
  const cont = ensureHighlights();
  if (!cont) return;
  while (cont.firstChild) cont.removeChild(cont.firstChild);
  if (!enabled) {
    cont.style.display = "none";
    return;
  }

  const ranges: { start: number; end: number; cls: string }[] = [];
  // Search matches: live preview while typing a query, else persisted hits.
  const sq = searching
    ? searching.query
    : state.hlsearch
      ? state.search.query
      : "";
  if (sq) {
    // A live query being typed is always a plain substring; a committed
    // search may be whole-word (from `*` / `#`).
    const whole = searching ? false : state.search.wholeWord;
    const matches = computeMatches(state.text, sq, whole);
    for (let mi = 0; mi < matches.length; mi++) {
      ranges.push({
        start: matches[mi].start,
        end: matches[mi].end,
        cls: "thundervim-search-hl",
      });
    }
  }
  // Visual selection.
  const visual = state.mode === MODE.VISUAL || state.mode === MODE.VLINE;
  if (visual) {
    const sr = selectionRange();
    if (sr) ranges.push({ start: sr.start, end: sr.end, cls: "thundervim-hl" });
  }

  if (!ranges.length) {
    cont.style.display = "none";
    return;
  }
  cont.style.display = "block";
  for (let ri = 0; ri < ranges.length; ri++) {
    const range = buildDomRange(
      ranges[ri].start,
      ranges[ri].end,
      projection,
    );
    if (!range) continue;
    const rects = range.getClientRects();
    for (let i = 0; i < rects.length; i++) {
      const r = rects[i];
      if (r.height <= 0) continue;
      const d = document.createElement("div");
      d.className = ranges[ri].cls;
      d.style.left = r.left + "px";
      d.style.top = r.top + "px";
      d.style.width = (r.width > 0 ? r.width : 8) + "px";
      d.style.height = r.height + "px";
      cont.appendChild(d);
    }
  }
}

function render(): void {
  const needsCursorProjection =
    enabled && (state.mode !== MODE.INSERT || extraCursors.length > 0);
  const projection =
    document.body && needsCursorProjection
      ? projectComposeBody(document.body)
      : undefined;
  updateCursor(projection);
  updateHighlights(projection);
}

function removeChromeOverlays(): void {
  document.documentElement?.removeAttribute("data-thundervim-hide-caret");
  for (const id of [
    "thundervim-status",
    "thundervim-status-host",
    "thundervim-cursor",
    "thundervim-multi-cursors",
    "thundervim-highlights",
    "thundervim-dump",
  ]) {
    rootOverlay(id)?.remove();
  }
}

function beforeSendCleanup(): void {
  removeChromeOverlays();
  window.setTimeout(() => {
    if (document.body?.isConnected) updateBar();
  }, 1000);
}

// ----------------------------------------------------------- mode indicator

function setStatusText(
  leftText: string,
  rightText: string,
  mode: string,
): void {
  renderStatusBar(document, leftText, rightText, mode);
}

function sendModeUpdate(
  leftText: string,
  rightText: string,
  mode: string,
): void {
  const runtime = extensionApi()?.runtime;
  if (!runtime) return;
  void runtime.sendMessage({
    type: "thundervim:mode",
    mode,
    left: leftText,
    right: rightText,
  });
}

function setBar(leftText: string, rightText: string, mode: string): void {
  setStatusText(leftText, rightText || "", mode);
  sendModeUpdate(leftText, rightText || "", mode);
  render();
}
function modeLabel(): string {
  switch (state.mode) {
    case MODE.NORMAL:
      return "NORMAL";
    case MODE.INSERT:
      return "INSERT";
    case MODE.VISUAL:
      return "VISUAL";
    case MODE.VLINE:
      return "VISUAL LINE";
    default:
      return state.mode;
  }
}
function pendingHint(): string {
  const p = state.pending;
  let s = (p.count || "") + (p.op || "") + (p.opCount || "");
  if (p.g) s += "g";
  if (p.replace) s += "r";
  return s ? "  " + s : "";
}
// vim-style ruler: 1-based line and column of `pos`, plus a Top/Bot/All/
// percentage indicator of how far that line sits through `text`.
function rulerFor(text: string, pos: number): string {
  if (pos < 0) pos = 0;
  if (pos > text.length) pos = text.length;
  const ls = text.lastIndexOf("\n", pos - 1) + 1;
  const nlEnd = text.indexOf("\n", pos);
  const le = nlEnd === -1 ? text.length : nlEnd;
  const lineNum = text.slice(0, pos).split("\n").length;
  const totalLines = text.split("\n").length;
  // vim shows `0-1` on an empty line (byte col 0, virtual col 1).
  const colText = le - ls === 0 ? "0-1" : String(pos - ls + 1);
  let pos3: string;
  if (totalLines <= 1) pos3 = "All";
  else if (lineNum === 1) pos3 = "Top";
  else if (lineNum === totalLines) pos3 = "Bot";
  else pos3 = Math.floor(((lineNum - 1) * 100) / (totalLines - 1)) + "%";
  return lineNum + "," + colText + "   " + pos3;
}
function ruler(): string {
  return rulerFor(state.text, state.cursor);
}
// In Insert mode the engine's cursor is stale (the native editor owns the
// caret), so recompute the ruler from the live DOM caret on every caret move.
function updateRulerLive(): void {
  if (!enabled || state.mode !== MODE.INSERT) return;
  const b = readBuffer();
  if (!b) return;
  setBar("-- INSERT --", rulerFor(b.text, b.caret), MODE.INSERT);
}
function updateBar(): void {
  if (!enabled) {
    setBar("-- vim off --", "", "off");
    return;
  }
  if (searching) {
    setBar((searching.dir > 0 ? "/" : "?") + searching.query, "", "search");
    return;
  }
  if (commanding) {
    setBar(":" + commanding.prompt.query, "", "command");
    return;
  }
  const left =
    "-- " +
    modeLabel() +
    " --" +
    pendingHint() +
    (multiCursorCount() > 1 ? "  " + multiCursorCount() + " cursors" : "") +
    (statusMsg ? "  " + statusMsg : "");
  setBar(left, ruler(), state.mode);
}

interface MultiEditOp {
  start: number;
  end: number;
  repl: string;
  primary: boolean;
}


function targetColumn(pos: number): number {
  return pos - lineStartAt(state.text, pos);
}

function cursorLine(pos: number): number {
  return state.text.slice(0, pos).split("\n").length - 1;
}

function lineSpanAtIndex(line: number): { start: number; end: number } | null {
  if (line < 0) return null;
  let start = 0;
  let current = 0;
  for (let i = 0; i <= state.text.length; i++) {
    if (i === state.text.length || state.text[i] === "\n") {
      if (current === line) return { start, end: i };
      start = i + 1;
      current++;
    }
  }
  return null;
}

function offsetAtLineColumn(line: number, col: number): number | null {
  const span = lineSpanAtIndex(line);
  if (!span) return null;
  return clampNormal(state.text, Math.min(span.start + col, span.end));
}

function addVerticalCursor(delta: -1 | 1): boolean {
  if (!enabled) return false;
  const cursors = allCursors();
  const base = delta > 0 ? cursors[cursors.length - 1] : cursors[0];
  const target = offsetAtLineColumn(
    cursorLine(base) + delta,
    targetColumn(base),
  );
  if (target == null) return false;
  extraCursors = cursors.filter((pos) => pos !== target);
  state.cursor = target;
  normalizeExtraCursors();
  setNativeCaret(state.cursor);
  render();
  updateBar();
  return true;
}

function isMacOS(): boolean {
  return /Mac|iPhone|iPad|iPod/.test(navigator.platform);
}

function primaryModifier(ev: NormKey): boolean {
  return isMacOS() ? ev.meta : ev.ctrl;
}

function nonPrimaryModifier(ev: NormKey): boolean {
  return isMacOS() ? ev.ctrl : ev.meta;
}

function isAddCursorBelow(ev: NormKey): boolean {
  return (
    primaryModifier(ev) &&
    ev.alt &&
    !ev.shift &&
    !nonPrimaryModifier(ev) &&
    (ev.key === "ArrowDown" || ev.code === "ArrowDown")
  );
}

function isAddCursorAbove(ev: NormKey): boolean {
  return (
    primaryModifier(ev) &&
    ev.alt &&
    !ev.shift &&
    !nonPrimaryModifier(ev) &&
    (ev.key === "ArrowUp" || ev.code === "ArrowUp")
  );
}

function multiEditOps(input: InputEvent): MultiEditOp[] | null {
  const cursors = allCursors();
  if (cursors.length <= 1) return null;
  const data = input.data ?? "";
  switch (input.inputType) {
    case "insertText":
    case "insertCompositionText":
    case "insertReplacementText":
      return data
        ? cursors.map((pos) => ({
            start: pos,
            end: pos,
            repl: data,
            primary: pos === state.cursor,
          }))
        : null;
    case "insertLineBreak":
    case "insertParagraph":
      return cursors.map((pos) => ({
        start: pos,
        end: pos,
        repl: "\n",
        primary: pos === state.cursor,
      }));
    case "deleteContentBackward":
      return cursors
        .filter((pos) => pos > 0)
        .map((pos) => ({
          start: pos - 1,
          end: pos,
          repl: "",
          primary: pos === state.cursor,
        }));
    case "deleteContentForward":
      return cursors
        .filter((pos) => pos < state.text.length)
        .map((pos) => ({
          start: pos,
          end: pos + 1,
          repl: "",
          primary: pos === state.cursor,
        }));
    default:
      return null;
  }
}

function cloneStateForCursor(
  text: string,
  cursor: number,
  source: State,
): State {
  const clone = createState(text, cursor);
  clone.mode = source.mode;
  clone.desiredCol = source.desiredCol;
  clone.anchor = source.anchor;
  clone.lastFind = source.lastFind ? { ...source.lastFind } : null;
  clone.shiftwidth = source.shiftwidth;
  clone.textwidth = source.textwidth;
  clone.search = { ...source.search };
  clone.hlsearch = source.hlsearch;
  clone.lastSearchInfo = source.lastSearchInfo
    ? { ...source.lastSearchInfo }
    : null;
  clone.pending = { ...source.pending };
  return clone;
}

function mirrorExtraCursorMotion(
  ev: NormKey,
  before: State,
  beforeExtraCursors: number[],
): void {
  if (!beforeExtraCursors.length || state.text !== before.text) return;
  const next: number[] = [];
  for (const cursor of beforeExtraCursors) {
    const clone = cloneStateForCursor(before.text, cursor, before);
    const result = handleKey(clone, ev);
    if (!result.handled || clone.text !== before.text) return;
    next.push(clone.cursor);
  }
  extraCursors = next;
  normalizeExtraCursors();
}

function applyMultiEdit(ops: MultiEditOp[]): void {
  const ordered = ops
    .slice()
    .sort((a, b) => a.start - b.start || a.end - b.end)
    .filter((op, idx, arr) => idx === 0 || op.start >= arr[idx - 1].end);
  let out = "";
  let last = 0;
  let delta = 0;
  const nextPositions: number[] = [];
  let primary = state.cursor;
  for (const op of ordered) {
    out += state.text.slice(last, op.start) + op.repl;
    const next = op.start + delta + op.repl.length;
    nextPositions.push(next);
    if (op.primary) primary = next;
    delta += op.repl.length - (op.end - op.start);
    last = op.end;
  }
  out += state.text.slice(last);
  state.text = out;
  state.cursor = primary;
  extraCursors = nextPositions.filter((pos) => pos !== primary);
  normalizeExtraCursors();
  syncDom(true);
  updateBar();
}

// --------------------------------------------------------- key handling

function normalize(e: KeyboardEvent): NormKey {
  return {
    key: e.key,
    code: e.code,
    shift: e.shiftKey,
    ctrl: e.ctrlKey,
    alt: e.altKey,
    meta: e.metaKey,
  };
}
function swallow(e: Event): void {
  e.preventDefault();
  e.stopPropagation();
  if (e.stopImmediatePropagation) e.stopImmediatePropagation();
  suppressInput = true;
  // Clear on the next tick so ONLY the input events synchronously produced by
  // this key (keypress + beforeinput) are cancelled. Otherwise the flag would
  // linger and cancel unrelated input in the window before the next keydown
  // (e.g. clicking the Bold/Italic toolbar button, paste, or IME), which
  // silently breaks those actions.
  setTimeout(function () {
    suppressInput = false;
  }, 0);
}

// Input types produced by the plain character insertion / deletion that a
// swallowed vim key would otherwise cause. Only these are cancelled while
// `suppressInput` is set. Everything else (formatBold/Italic/Underline,
// historyUndo/Redo, insertFromPaste, ...) must always go through, so Cmd+B/I/U
// and the formatting toolbar keep working.
const TEXT_EDIT_INPUT_TYPES: Record<string, number> = {
  insertText: 1,
  insertCompositionText: 1,
  insertReplacementText: 1,
  insertLineBreak: 1,
  insertParagraph: 1,
  deleteContent: 1,
  deleteContentBackward: 1,
  deleteContentForward: 1,
  deleteWordBackward: 1,
  deleteWordForward: 1,
};

// Cancel the editor edit that a swallowed key would otherwise produce. This
// fires after our keydown handler ran and set `suppressInput`. The flag stays
// set only for the current tick (see `swallow`), so both keypress and
// beforeinput for the same key are cancelled without affecting later,
// unrelated input events.
function onInputEvent(e: Event): void {
  if (e.type === "beforeinput") {
    const input = e as InputEvent;
    traceDebug(
      "beforeinput",
      {
        inputType: input.inputType || "",
        nativeTransaction: applyingVimTransaction,
      },
      false,
    );
  }
  if (applyingVimTransaction) return;

  if (
    e.type === "beforeinput" &&
    enabled &&
    state.mode === MODE.INSERT &&
    extraCursors.length > 0
  ) {
    const ops = multiEditOps(e as InputEvent);
    if (ops) {
      e.preventDefault();
      e.stopPropagation();
      if (e.stopImmediatePropagation) e.stopImmediatePropagation();
      applyMultiEdit(ops);
      return;
    }
  }

  if (!suppressInput) return;
  // A `beforeinput` carries an inputType; only suppress genuine text edits.
  // Formatting/clipboard/history commands (which have no keypress) pass.
  if (
    e.type === "beforeinput" &&
    (e as InputEvent).inputType &&
    !TEXT_EDIT_INPUT_TYPES[(e as InputEvent).inputType]
  ) {
    return;
  }
  e.preventDefault();
  e.stopPropagation();
  if (e.stopImmediatePropagation) e.stopImmediatePropagation();
}

function onInputCommitted(e: Event): void {
  if (applyingVimTransaction) return;
  // Toolbar, context-menu, and other native edits can add unknown Gecko undo
  // transactions without a corresponding keydown in this content script.
  clearHistoryGroups(nativeHistoryGroups);
  if (!debugTracing) return;
  const inputType = (e as InputEvent).inputType || "";
  setTimeout(() => traceDebug("input", { inputType }), 0);
}

function isToggle(ev: NormKey): boolean {
  const t = config.toggle;
  return (
    !!t.ctrl === primaryModifier(ev) &&
    !!t.alt === ev.alt &&
    !!t.shift === !!ev.shift &&
    !nonPrimaryModifier(ev) &&
    ev.key.toLowerCase() === t.key.toLowerCase()
  );
}

// The net text inserted between two buffer snapshots (common prefix/suffix).
function diffInsert(before: string, after: string): string {
  const max = Math.min(before.length, after.length);
  let p = 0;
  while (p < max && before.charCodeAt(p) === after.charCodeAt(p)) p++;
  let sfx = 0;
  while (
    sfx < max - p &&
    before.charCodeAt(before.length - 1 - sfx) ===
      after.charCodeAt(after.length - 1 - sfx)
  )
    sfx++;
  return after.slice(p, after.length - sfx);
}

// Report the text typed during the just-ended Insert session to the engine so
// `.` can replay it, then clear the snapshot.
function finalizeInsert(finalText: string): void {
  if (insertStart) {
    finishInsert(state, diffInsert(insertStart.text, finalText));
    insertStart = null;
  }
}

// Handle the "jk" style escape sequence while in Insert mode. Returns true if
// the event was consumed.
function handleInsertEscape(e: KeyboardEvent, ev: NormKey): boolean {
  const seq = config.insertEscapeSequence;
  if (!seq || seq.length !== 2) return false;
  if (ev.ctrl || ev.alt || ev.meta || ev.key.length !== 1) {
    lastInsert = { key: null, time: 0 };
    return false;
  }
  const now = Date.now();
  if (
    ev.key === seq[1] &&
    lastInsert.key === seq[0] &&
    now - lastInsert.time < config.escapeTimeoutMs
  ) {
    // The first key (seq[0]) was already typed natively; remove it, then exit.
    swallow(e);
    const buf = readBuffer()!;
    let text = buf.text;
    let caret = buf.caret;
    if (caret > 0 && text[caret - 1] === seq[0]) {
      text = text.slice(0, caret - 1) + text.slice(caret);
      caret = caret - 1;
    }
    finalizeInsert(text);
    syncFromEditor(state, text, caret);
    state.mode = MODE.NORMAL;
    state.cursor = clampNormal(text, caret - 1);
    syncDom(false);
    updateBar();
    lastInsert = { key: null, time: 0 };
    return true;
  }
  lastInsert = { key: ev.key, time: now };
  return false;
}

// ------------------------------------------------------------ search prompt

function beginSearch(dir: number): void {
  searching = { dir: dir, query: "" };
  statusMsg = "";
  updateBar();
}

function searchMessage(info: SearchInfo | null): string {
  if (!info || !info.found) {
    return "Pattern not found: " + (state.search.query || "");
  }
  if (info.wrapped) {
    return state.search.dir > 0
      ? "search hit BOTTOM, continuing at TOP"
      : "search hit TOP, continuing at BOTTOM";
  }
  return "";
}

// Consume a key while the `/`|`?` prompt is open. Returns nothing; always
// swallows the event.
function handleSearchKey(e: KeyboardEvent, ev: NormKey): void {
  const s = searching;
  if (!s) return;
  swallow(e);
  if (ev.key === "Escape") {
    searching = null;
    statusMsg = "";
    updateBar();
    return;
  }
  if (ev.key === "Enter") {
    const q = s.query;
    const dir = s.dir;
    searching = null;
    const info = setSearch(state, q, dir);
    statusMsg = searchMessage(info);
    syncDom(false);
    updateBar();
    return;
  }
  if (ev.key === "Backspace") {
    if (s.query.length > 0) {
      s.query = s.query.slice(0, -1);
    } else {
      searching = null; // backspace past the prompt cancels
    }
    updateBar();
    return;
  }
  if (!ev.ctrl && !ev.meta && !ev.alt && ev.key.length === 1) {
    s.query += ev.key;
    updateBar();
    return;
  }
  // Ignore anything else (arrows, function keys) but keep the prompt open.
}

function beginCommand(): void {
  const visual = state.mode === MODE.VISUAL || state.mode === MODE.VLINE;
  const visualRange = visual ? selectionRange() : null;
  commanding = {
    prompt: beginExPrompt(visual),
    ...(visualRange ? { visualRange } : {}),
  };
  statusMsg = "";
  updateBar();
}

async function dispatchExAction(
  action: ExAction,
  successMessage: string,
): Promise<void> {
  const runtime = extensionApi()?.runtime;
  if (!runtime) {
    statusMsg = "Compose action is unavailable";
    updateBar();
    return;
  }
  try {
    await runtime.sendMessage({ type: "thundervim:ex-action", action });
    if (successMessage) {
      statusMsg = successMessage;
      updateBar();
    }
  } catch (error) {
    statusMsg = error instanceof Error ? error.message : String(error);
    updateBar();
  }
}

function syncExEdits(edits: ExEdit[]): void {
  const intendedText = state.text;
  let nativeTransactions = 0;
  for (let index = edits.length - 1; index >= 0; index--) {
    const edit = edits[index];
    const current = readBuffer();
    if (!current) break;
    const nextText =
      current.text.slice(0, edit.start) +
      edit.replacement +
      current.text.slice(edit.end);
    const attemptedNative = sharedNativeHistory;
    const appliedNative = applyNativeTransaction(
      current.text,
      nextText,
      state.cursor,
      false,
    );
    if (appliedNative) nativeTransactions++;
    else {
      const latest = readBuffer();
      applyEdit(
        latest ? latest.text : current.text,
        nextText,
        state.cursor,
        false,
      );
      if (attemptedNative) setNativeCaret(state.cursor);
    }
    // applyNativeTransaction can adopt Gecko's NBSP spelling for an
    // intermediate edit. The Ex result remains authoritative until all spans
    // have been applied.
    state.text = intendedText;
  }

  const finalBuffer = readBuffer();
  if (finalBuffer && nativeTextEquivalent(intendedText, finalBuffer.text)) {
    state.text = finalBuffer.text;
  } else if (finalBuffer && finalBuffer.text !== intendedText) {
    applyEdit(finalBuffer.text, intendedText, state.cursor, false);
  }
  if (sharedNativeHistory && nativeTransactions > 0) {
    recordHistoryGroup(nativeHistoryGroups, nativeTransactions);
  }
  syncEditorPad(state.text);
  setNativeCaret(state.cursor);
}

function executeCommand(command: string, visualRange?: LinearRange): void {
  const result = executeEx(command, {
    text: state.text,
    cursor: state.cursor,
    textwidth: state.textwidth,
    shiftwidth: state.shiftwidth,
    hlsearch: state.hlsearch,
    ...(visualRange ? { visualRange } : {}),
  });
  if (!result.ok) {
    statusMsg = result.message;
    updateBar();
    return;
  }

  const textChanged = result.text !== state.text;
  applyTextEdit(state, result.text, result.cursor);
  state.textwidth = result.textwidth;
  state.shiftwidth = result.shiftwidth;
  state.hlsearch = result.hlsearch;
  extraCursors = [];
  statusMsg = result.action ? "" : result.message;
  if (textChanged && result.edits.length > 0) syncExEdits(result.edits);
  else syncDom(false);
  updateBar();
  if (textChanged) scrollCursorIntoView();
  if (result.action) {
    void dispatchExAction(result.action, result.message);
  }
}

function handleCommandKey(e: KeyboardEvent, ev: NormKey): void {
  const active = commanding;
  if (!active) return;
  swallow(e);
  const update = updateExPrompt(active.prompt, ev);
  if (update.kind === "continue") {
    active.prompt = update.prompt;
    updateBar();
    return;
  }
  commanding = null;
  if (update.kind === "cancel") {
    updateBar();
    return;
  }
  executeCommand(update.command, active.visualRange);
}

function toggleEnabled(): void {
  enabled = !enabled;
  if (enabled) {
    const b = readBuffer();
    rebaseFromEditor(state, b ? b.text : "", b ? b.caret : 0);
    state.mode = MODE.NORMAL;
    syncDom(false);
  } else {
    extraCursors = [];
    render();
  }
  updateBar();
}

function messageType(message: unknown): string | null {
  return typeof message === "object" && message !== null
    ? (((message as { type?: unknown }).type as string | undefined) ?? null)
    : null;
}

extensionApi()?.runtime?.onMessage?.addListener((message) => {
  switch (messageType(message)) {
    case "thundervim:toggle":
      toggleEnabled();
      break;
    case "thundervim:before-send":
      removeChromeOverlays();
      break;
  }
});

function canRunNativeVimUndo(): boolean {
  const p = state.pending;
  return !p.op && !p.g && !p.replace && !p.textobj && !p.find;
}

function toggleDebugTrace(): void {
  if (debugTracing) {
    traceDebug("trace:stop");
    debugTracing = false;
    dumpState("manual");
    return;
  }

  debugTrace.length = 0;
  debugTraceSeq = 0;
  debugTraceStarted = Date.now();
  debugTracing = true;
  traceDebug("trace:start");
  const chord = isMacOS() ? "Ctrl-Option-D" : "Ctrl-Alt-D";
  setBar(`-- thundervim: trace recording (${chord} to stop) --`, "", "normal");
}

function resyncInsertAfterNativeHistory(): void {
  const b = readBuffer();
  if (!b) return;
  state.text = b.text;
  state.cursor = b.caret;
  // Native undo may change text lengths independently at every cursor. Keep the
  // primary native caret and drop offsets that can no longer be reconstructed.
  extraCursors = [];
  updateBar();
  traceDebug("insert-history:resync");
}

function runNativeHistory(command: "undo" | "redo", count: number): void {
  traceDebug("native-history:start", { command, count });
  applyingVimTransaction = true;
  try {
    let failed = false;
    for (let group = 0; group < count && !failed; group++) {
      const transactions = takeHistoryGroup(nativeHistoryGroups, command);
      for (let transaction = 0; transaction < transactions; transaction++) {
        if (!document.execCommand(command)) {
          clearHistoryGroups(nativeHistoryGroups);
          failed = true;
          break;
        }
      }
    }
  } catch {
    // A failed native history command is a no-op. Once native Vim edits have
    // succeeded, falling back to the engine stack would traverse a stale copy.
    clearHistoryGroups(nativeHistoryGroups);
  } finally {
    applyingVimTransaction = false;
  }

  const b = readBuffer();
  if (b) rebaseFromEditor(state, b.text, b.caret);
  state.mode = MODE.NORMAL;
  state.anchor = null;
  state.desiredCol = null;
  state.pending.count = "";
  state.pending.op = null;
  state.pending.opCount = "";
  state.pending.g = false;
  state.pending.replace = false;
  state.pending.textobj = null;
  state.pending.find = null;
  state._hadCount = false;
  state._seq = [];
  extraCursors = [];
  syncEditorPad(state.text);
  setNativeCaret(state.cursor);
  updateBar();
  traceDebug("native-history:end", { command, count });
}

function onKeydown(e: KeyboardEvent): void {
  suppressInput = false;
  const ev = normalize(e);

  const redactInsertKey =
    state.mode === MODE.INSERT &&
    ev.key.length === 1 &&
    !ev.ctrl &&
    !ev.alt &&
    !ev.meta;
  traceDebug("keydown", {
    key: redactInsertKey ? "<text>" : ev.key,
    code: redactInsertKey ? "" : ev.code,
    ctrl: ev.ctrl,
    alt: ev.alt,
    shift: ev.shift,
    meta: ev.meta,
  });

  // The enable/disable toggle works even while Thundervim is off.
  if (isToggle(ev)) {
    swallow(e);
    toggleEnabled();
    return;
  }

  if (
    enabled &&
    state.mode !== MODE.INSERT &&
    (isAddCursorBelow(ev) || isAddCursorAbove(ev))
  ) {
    swallow(e);
    const added = addVerticalCursor(isAddCursorBelow(ev) ? 1 : -1);
    // Gecko cannot group disjoint cursor ranges into one undo transaction.
    // Switch only after a cursor was actually activated, before any
    // multi-cursor command can mix the native and snapshot histories.
    if (added && sharedNativeHistory) {
      state.undoStack = [];
      state.redoStack = [];
      disableNativeHistoryBridge("multi-cursor-enabled");
    }
    traceDebug("multi-cursor", { added });
    return;
  }

  // Ctrl-Alt-D toggles the opt-in flight recorder. The first press starts a
  // fresh trace; the second stops it and opens the copyable dump. Match on the
  // physical key because macOS Option rewrites the logical key value.
  if (
    ev.ctrl &&
    ev.alt &&
    !ev.meta &&
    (ev.code === "KeyD" || ev.key.toLowerCase() === "d")
  ) {
    swallow(e);
    toggleDebugTrace();
    return;
  }

  if (!enabled) return;

  // Ignore standalone modifier presses. Their keydown fires between a prefix
  // key (r, i, a, ...) and the real character, and must not disturb pending
  // engine state (e.g. `rH` or `ci(` where the char needs Shift).
  if (
    ev.key === "Shift" ||
    ev.key === "Control" ||
    ev.key === "Alt" ||
    ev.key === "Meta" ||
    ev.key === "CapsLock" ||
    ev.key === "AltGraph"
  ) {
    return;
  }

  // Search and command-line prompts own every key while they are open.
  if (searching) {
    handleSearchKey(e, ev);
    return;
  }
  if (commanding) {
    handleCommandKey(e, ev);
    return;
  }

  // Reconcile native editor commands afterward so Gecko's independent undo
  // manager cannot leave stale Vim snapshots behind. Other primary-modifier
  // shortcuts (Send, Save, Find, etc.) pass through without mode side effects.
  const nativeHistory = nativeHistoryCommand(ev, isMacOS());
  if (
    sharedNativeHistory &&
    nativeHistory &&
    state.mode !== MODE.INSERT &&
    hasHistoryGroup(nativeHistoryGroups, nativeHistory)
  ) {
    swallow(e);
    runNativeHistory(nativeHistory, 1);
    return;
  }

  const nativeCommand = nativeEditorCommand(ev, isMacOS());
  if (nativeCommand) {
    // Untracked native formatting, clipboard, and history boundaries are not
    // observable precisely enough to retain transaction widths safely.
    clearHistoryGroups(nativeHistoryGroups);
    const vis = state.mode === MODE.VISUAL || state.mode === MODE.VLINE;
    if (vis) {
      const sr = selectionRange();
      const caret = sr ? sr.start : state.cursor;
      // Formatting and clipboard commands act on the Vim Visual range. Native
      // history commands operate on the editor history and need no selection.
      if (nativeCommand === "selection" && sr)
        selectRangeInDom(sr.start, sr.end);
      setTimeout(function () {
        afterVisualNativeCommand(caret);
      }, 0);
    } else if (state.mode === MODE.INSERT) {
      if (nativeCommand === "history")
        setTimeout(resyncInsertAfterNativeHistory, 0);
    } else {
      setTimeout(resyncFromDom, 0);
    }
    return;
  }

  const historyCommand = vimHistoryCommand(ev);
  const canRunHistory =
    historyCommand &&
    state.mode === MODE.NORMAL &&
    (historyCommand === "redo" || canRunNativeVimUndo());
  if (sharedNativeHistory && canRunHistory) {
    const count = Math.max(1, Number.parseInt(state.pending.count, 10) || 1);
    runNativeHistory(historyCommand, count);
    swallow(e);
    return;
  }

  if (state.mode === MODE.INSERT) {
    if (ev.key === "Escape") {
      const buf = readBuffer()!;
      finalizeInsert(buf.text);
      // Keep the raw insert caret (it may sit past the last char); the engine's
      // Escape handler performs the single Normal-mode "move left".
      state.text = buf.text;
      state.cursor = buf.caret;
      const insertCursors = extraCursors.slice();
      const r = handleKey(state, ev); // -> Normal, cursor left once
      if (r.handled) {
        extraCursors = insertCursors.map((pos) =>
          clampNormal(state.text, pos - 1),
        );
        normalizeExtraCursors();
        swallow(e);
        syncDom(false);
        updateBar();
        traceDebug("insert:escape");
      }
      return;
    }
    if (handleInsertEscape(e, ev)) return;
    return; // let the native editor type
  }

  if (
    state.mode === MODE.NORMAL &&
    ev.key === "Escape" &&
    extraCursors.length
  ) {
    swallow(e);
    clearExtraCursors();
    return;
  }

  // Open the search prompt (`/` forward, `?` backward) from Normal mode.
  if (state.mode === MODE.NORMAL && (ev.key === "/" || ev.key === "?")) {
    swallow(e);
    beginSearch(ev.key === "/" ? 1 : -1);
    return;
  }
  if (
    (state.mode === MODE.NORMAL ||
      state.mode === MODE.VISUAL ||
      state.mode === MODE.VLINE) &&
    ev.key === ":"
  ) {
    swallow(e);
    beginCommand();
    return;
  }
  // A fresh action clears any lingering status message.
  statusMsg = "";

  // Normal / Visual: the engine's state is authoritative here (we are the only
  // thing editing the buffer), so we do NOT re-read the caret from the DOM per
  // key — doing so lets Gecko's caret normalization on empty lines desync
  // vertical motion. Mouse repositioning is handled by the mouseup listener.
  const before = cloneStateForCursor(state.text, state.cursor, state);
  const beforeExtraCursors = extraCursors.slice();
  const res = handleKey(state, ev);
  if (!res.handled) {
    updateBar(); // reflect pending count/operator
    return; // modifier chords etc. pass through to Thunderbird
  }
  swallow(e);
  // n/N surface a wrap / not-found note in the status bar.
  if (ev.key === "n" || ev.key === "N") {
    statusMsg = searchMessage(state.lastSearchInfo);
  }
  // A command just entered Insert mode: snapshot the buffer so the typed text
  // can be recovered for dot-repeat when Insert mode exits. handleKey may have
  // switched the mode; cast past the stale narrowing from the earlier Insert
  // check above, which TS can't know handleKey invalidated.
  mirrorExtraCursorMotion(ev, before, beforeExtraCursors);
  const enteredInsert = (state.mode as Mode) === MODE.INSERT;
  if (enteredInsert) {
    insertStart = { text: state.text, cursor: state.cursor };
  }
  syncDom(enteredInsert);
  if (enteredInsert) clearHistoryGroups(nativeHistoryGroups);
  updateBar();
  if (!enteredInsert) scrollCursorIntoView();
  traceDebug("vim-command:end", {
    key: ev.key,
    enteredInsert,
    textChanged: before.text !== state.text,
  });
}

// ---------------------------------------------------------------- init

// Diagnostic: dump the live DOM and linear model into an extension-owned
// popup. It must never be mounted in the compose body: Thunderbird can autosave
// that body at any moment and would persist diagnostic UI as message content.
function dumpState(label?: string) {
  const b = readBuffer();
  const info = {
    label: label || "",
    mode: state.mode,
    history: sharedNativeHistory ? "native" : "split",
    cursor: state.cursor,
    text: b ? b.text : null,
    caret: b ? b.caret : null,
    html: document.body ? document.body.innerHTML : null,
    traceRecording: debugTracing,
    trace: debugTrace.slice(),
  };
  const json = JSON.stringify(info, null, 2);
  if (typeof console !== "undefined" && console.log)
    console.log("thundervim dump", info);
  void showDumpWindow(json);
  return info;
}

async function showDumpWindow(text: string): Promise<void> {
  const runtime = extensionApi()?.runtime;
  if (!runtime) {
    window.prompt("Copy the Thundervim diagnostic dump:", text);
    return;
  }
  try {
    await runtime.sendMessage({ type: "thundervim:debug-dump", text });
    setBar("-- thundervim: dump opened in a separate window --", "", "normal");
  } catch {
    // A native prompt is less convenient but still cannot be serialized into
    // the draft, unlike an element mounted in the compose body.
    window.prompt("Copy the Thundervim diagnostic dump:", text);
  }
}
if (typeof window !== "undefined") window.thundervim_dump = dumpState;

async function init(): Promise<void> {
  applyConfig(await loadConfig());
  const initial = readBuffer();
  rebaseFromEditor(
    state,
    initial ? initial.text : "",
    initial ? initial.caret : 0,
  );
  state.mode = config.defaultMode === "normal" ? MODE.NORMAL : MODE.INSERT;
  enabled = config.enableOnStart;
  document.addEventListener("keydown", onKeydown, true);
  document.addEventListener("keypress", onInputEvent, true);
  document.addEventListener("beforeinput", onInputEvent, true);
  document.addEventListener("input", onInputCommitted, true);
  // While typing in Insert mode the engine cursor is stale, so keep the ruler
  // live from the DOM caret. `selectionchange` covers typing, arrows and clicks.
  document.addEventListener("selectionchange", updateRulerLive);
  // Last line of defense: remove all Thundervim chrome before Thunderbird
  // serializes the compose document for sending. If sending is canceled, the
  // status bar is recreated shortly after.
  window.addEventListener("compose-send-message", beforeSendCleanup, true);
  window.addEventListener("beforeunload", removeChromeOverlays, true);
  window.addEventListener("pagehide", removeChromeOverlays, true);
  // Keep the block cursor and selection aligned when the view moves without
  // a keystroke.
  window.addEventListener("scroll", render, true);
  window.addEventListener("resize", render, true);
  document.addEventListener(
    "mouseup",
    function () {
      if (enabled && state.mode !== MODE.INSERT) {
        const b = readBuffer();
        if (b) syncFromEditor(state, b.text, b.caret);
        render();
        traceDebug("mouseup:resync");
      }
    },
    true,
  );
  updateBar();
  traceDebug("init");
}
if (document.readyState === "loading") {
  document.addEventListener(
    "DOMContentLoaded",
    () => {
      void init();
    },
    { once: true },
  );
} else {
  void init();
}
