export interface DomBoundary {
  node: Node;
  offset: number;
}

export interface DomPoint extends DomBoundary {
  br?: boolean;
  synthetic?: boolean;
}

export interface ProjectionEntry {
  char: string;
  start: DomBoundary;
  end: DomBoundary;
  kind: "text" | "br" | "synthetic";
  node: Node;
}

export interface TopLevelSpan {
  node: ChildNode;
  start: number;
  end: number;
  leadingBreak: boolean;
}

export interface AtomicPoint {
  node: Element;
  offset: number;
}

export interface DomProjection {
  text: string;
  caret: number;
  entries: readonly ProjectionEntry[];
  topLevelSpans: readonly TopLevelSpan[];
  atomicOffsets: readonly number[];
  atomicPoints: readonly AtomicPoint[];
  offsetAt(node: Node | null, offset: number): number;
  pointAt(offset: number, affinity?: "left" | "right"): DomPoint | null;
  boundaryAt(offset: number, affinity?: "left" | "right"): DomBoundary | null;
  entryAt(offset: number): ProjectionEntry | null;
}

const BLOCK_TAGS = new Set([
  "DIV",
  "P",
  "BLOCKQUOTE",
  "PRE",
  "LI",
  "H1",
  "H2",
  "H3",
  "H4",
  "H5",
  "H6",
  "TR",
]);

const ATOMIC_TAGS = new Set([
  "AUDIO",
  "CANVAS",
  "EMBED",
  "HR",
  "IFRAME",
  "IMG",
  "INPUT",
  "OBJECT",
  "SVG",
  "VIDEO",
]);

const CHROME_IDS = new Set([
  "thundervim-status",
  "thundervim-status-host",
  "thundervim-cursor",
  "thundervim-multi-cursors",
  "thundervim-highlights",
  "thundervim-dump",
]);

interface PendingWhitespace {
  start: DomBoundary;
  end: DomBoundary;
  positions: DomBoundary[];
  owner: ChildNode | null;
}

interface OwnedEntry extends ProjectionEntry {
  owner: ChildNode | null;
}

interface TopRecord {
  node: ChildNode;
  fallbackStart: number;
}

function isText(node: Node): node is Text {
  return node.nodeType === 3;
}

function isElement(node: Node): node is Element {
  return node.nodeType === 1;
}

function isChrome(node: Node): boolean {
  return isElement(node) && CHROME_IDS.has(node.id);
}

function isCollapsible(element: Element | null): boolean {
  if (!element) return true;
  const view = element.ownerDocument.defaultView;
  const whiteSpace = view?.getComputedStyle(element).whiteSpace ?? "";
  return whiteSpace === "" || whiteSpace === "normal" || whiteSpace === "nowrap";
}

function childIndex(node: Node): number {
  const parent = node.parentNode;
  return parent ? Array.prototype.indexOf.call(parent.childNodes, node) : -1;
}

function isBogusTrailingBr(root: HTMLElement, node: Node): boolean {
  return (
    isElement(node) &&
    node.tagName === "BR" &&
    node.parentNode === root &&
    root.lastChild === node
  );
}

export function isComposeBlock(node: Element): boolean {
  return BLOCK_TAGS.has(node.tagName);
}

function hasBlockBreakAfter(node: Element): boolean {
  if (!isComposeBlock(node)) return false;
  let next = node.nextSibling;
  while (next) {
    if (isText(next)) {
      if (!next.data.length) {
        next = next.nextSibling;
        continue;
      }
      if (isCollapsible(next.parentElement)) {
        if (/^[\t\n\f\r ]+$/.test(next.data)) {
          next = next.nextSibling;
          continue;
        }
        return true;
      }
      return next.data.charAt(0) !== "\n";
    }
    if (!isElement(next) || isChrome(next)) {
      next = next.nextSibling;
      continue;
    }
    if (next.tagName === "BR") return false;
    return !isComposeBlock(next);
  }
  return false;
}

export function projectComposeBody(
  root: HTMLElement,
  focusNode: Node | null = null,
  focusOffset = 0,
): DomProjection {
  const chars: string[] = [];
  const entries: OwnedEntry[] = [];
  const offsets = new WeakMap<Node, number[]>();
  const topRecords: TopRecord[] = [];
  const atomicOffsets: number[] = [];
  const atomicPoints: AtomicPoint[] = [];
  let pending: PendingWhitespace | null = null;
  let currentTop: ChildNode | null = null;
  let lastEnd: DomBoundary = { node: root, offset: 0 };

  function setOffset(node: Node, offset: number, value: number): void {
    let values = offsets.get(node);
    if (!values) {
      values = [];
      offsets.set(node, values);
    }
    values[offset] = value;
  }

  function recordBoundary(node: Node, offset: number): void {
    const boundary = { node, offset };
    if (pending) pending.positions.push(boundary);
    else setOffset(node, offset, chars.length);
  }

  function append(
    char: string,
    start: DomBoundary,
    end: DomBoundary,
    kind: ProjectionEntry["kind"],
    node: Node,
    owner = currentTop,
  ): void {
    chars.push(char);
    entries.push({ char, start, end, kind, node, owner });
    lastEnd = end;
  }

  function flushWhitespace(atLineBoundary: boolean): void {
    if (!pending) return;
    const run = pending;
    pending = null;
    const keep =
      !atLineBoundary && chars.length > 0 && chars[chars.length - 1] !== "\n";
    const before = chars.length;
    if (keep) append(" ", run.start, run.end, "text", run.start.node, run.owner);
    const after = chars.length;
    for (let i = 0; i < run.positions.length; i++) {
      const position = run.positions[i];
      setOffset(position.node, position.offset, keep && i > 0 ? after : before);
    }
  }

  function appendSyntheticBreak(
    end: DomBoundary,
    node: Node,
    owner = currentTop,
  ): void {
    flushWhitespace(true);
    if (chars.length === 0 || chars[chars.length - 1] === "\n") return;
    append("\n", lastEnd, end, "synthetic", node, owner);
  }

  function visitText(node: Text): void {
    const collapse = isCollapsible(node.parentElement);
    if (!collapse) flushWhitespace(false);
    recordBoundary(node, 0);
    for (let i = 0; i < node.data.length; i++) {
      const char = node.data.charAt(i);
      const start = { node, offset: i };
      const end = { node, offset: i + 1 };
      if (collapse && /[\t\n\f\r ]/.test(char)) {
        if (!pending) {
          pending = {
            start,
            end,
            positions: [start],
            owner: currentTop,
          };
        }
        pending.end = end;
        pending.positions.push(end);
        continue;
      }
      flushWhitespace(false);
      setOffset(node, i, chars.length);
      append(char, start, end, "text", node);
      setOffset(node, i + 1, chars.length);
    }
  }

  function visit(node: Node): void {
    if (isText(node)) {
      visitText(node);
      return;
    }
    if (!isElement(node) || isChrome(node)) return;

    // Replaced elements such as images interrupt whitespace collapsing even
    // though they contribute no character to the Vim text model. Flush the
    // pending run on each side so an edit to adjacent spaces cannot span and
    // accidentally remove the element.
    if (ATOMIC_TAGS.has(node.localName.toUpperCase())) {
      flushWhitespace(false);
      atomicOffsets.push(chars.length);
      atomicPoints.push({ node, offset: chars.length });
      setOffset(node, 0, chars.length);
      return;
    }

    if (node.tagName === "BR") {
      setOffset(node, 0, chars.length);
      flushWhitespace(true);
      if (isBogusTrailingBr(root, node)) return;
      const index = childIndex(node);
      if (index < 0 || !node.parentNode) return;
      const start = { node: node.parentNode, offset: index };
      const end = { node: node.parentNode, offset: index + 1 };
      append("\n", start, end, "br", node);
      return;
    }

    if (isComposeBlock(node))
      appendSyntheticBreak({ node, offset: 0 }, node);

    const children = node.childNodes;
    recordBoundary(node, 0);
    for (let i = 0; i < children.length; i++) {
      recordBoundary(node, i);
      visit(children[i]);
      recordBoundary(node, i + 1);
    }
    recordBoundary(node, children.length);

    if (hasBlockBreakAfter(node)) {
      const parent = node.parentNode;
      const index = childIndex(node);
      const end =
        parent && index >= 0
          ? { node: parent, offset: index + 1 }
          : { node, offset: children.length };
      appendSyntheticBreak(end, node);
    }
  }

  recordBoundary(root, 0);
  for (let i = 0; i < root.childNodes.length; i++) {
    const child = root.childNodes[i];
    recordBoundary(root, i);
    const previousTop: ChildNode | null = currentTop;
    currentTop = child;
    if (!isChrome(child))
      topRecords.push({ node: child, fallbackStart: chars.length });
    visit(child);
    currentTop = previousTop;
    recordBoundary(root, i + 1);
  }
  flushWhitespace(true);
  recordBoundary(root, root.childNodes.length);

  const text = chars.join("");
  const topLevelSpans = topRecords.map(({ node, fallbackStart }) => {
    let start = -1;
    let end = -1;
    let leadingBreak = false;
    for (let i = 0; i < entries.length; i++) {
      if (entries[i].owner !== node) continue;
      if (start < 0) {
        start = i;
        leadingBreak = entries[i].kind === "synthetic" && entries[i].char === "\n";
      }
      end = i + 1;
    }
    return {
      node,
      start: start < 0 ? fallbackStart : start,
      end: end < 0 ? fallbackStart : end,
      leadingBreak,
    };
  });

  function offsetAt(node: Node | null, offset: number): number {
    if (!node) return text.length;
    const values = offsets.get(node);
    if (!values) return text.length;
    const clamped = Math.max(0, Math.min(offset, values.length - 1));
    if (values[clamped] !== undefined) return values[clamped];
    for (let distance = 1; distance < values.length; distance++) {
      const left = clamped - distance;
      if (left >= 0 && values[left] !== undefined) return values[left];
      const right = clamped + distance;
      if (right < values.length && values[right] !== undefined)
        return values[right];
    }
    return text.length;
  }

  function boundaryAt(
    offset: number,
    affinity: "left" | "right" = "left",
  ): DomBoundary | null {
    if (entries.length === 0) return { node: root, offset: 0 };
    const clamped = Math.max(0, Math.min(offset, entries.length));
    if (affinity === "right" && clamped < entries.length)
      return entries[clamped].start;
    if (clamped > 0) return entries[clamped - 1].end;
    return entries[0].start;
  }

  function pointAt(
    offset: number,
    affinity: "left" | "right" = "left",
  ): DomPoint | null {
    if (entries.length === 0) return { node: root, offset: 0 };
    const clamped = Math.max(0, Math.min(offset, entries.length));
    if (affinity === "right" && clamped < entries.length) {
      const entry = entries[clamped];
      if (entry.kind === "br") return { node: entry.node, offset: 0, br: true };
      return {
        ...entry.start,
        synthetic: entry.kind === "synthetic" || undefined,
      };
    }
    const boundary = boundaryAt(clamped, "left");
    if (!boundary) return null;
    if (clamped < entries.length && entries[clamped].kind === "br")
      return { node: entries[clamped].node, offset: 0, br: true };
    return {
      ...boundary,
      synthetic:
        clamped < entries.length && entries[clamped].kind === "synthetic"
          ? true
          : undefined,
    };
  }

  function entryAt(offset: number): ProjectionEntry | null {
    return offset >= 0 && offset < entries.length ? entries[offset] : null;
  }

  return {
    text,
    caret: offsetAt(focusNode, focusOffset),
    entries,
    topLevelSpans,
    atomicOffsets,
    atomicPoints,
    offsetAt,
    pointAt,
    boundaryAt,
    entryAt,
  };
}
