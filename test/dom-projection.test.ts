/// <reference types="node" />
import test from "node:test";
import assert from "node:assert";
import { JSDOM } from "jsdom";
import { projectComposeBody } from "../src/dom-projection.ts";

function compose(html: string): JSDOM {
  return new JSDOM(`<!doctype html><html><body>${html}</body></html>`, {
    pretendToBeVisual: true,
    url: "https://compose.invalid/",
  });
}

function textProjection(html: string): string {
  const dom = compose(html);
  return projectComposeBody(dom.window.document.body).text;
}

function textNodes(root: Node, document: Document, showText: number): Node[] {
  const walker = document.createTreeWalker(root, showText);
  const nodes: Node[] = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode())
    nodes.push(node);
  return nodes;
}

test("projects pretty-printed rich HTML without changing source whitespace", () => {
  const dom = compose(`
    <div>
      Hello <strong> brave </strong>
      world
    </div>
    <blockquote type="cite">
      <div>quoted <em>message</em></div>
    </blockquote>
    <div class="moz-signature">-- <b>Matthias</b></div>
  `);
  const { document, MutationObserver } = dom.window;
  const body = document.body;
  const originalHtml = body.innerHTML;
  const originalTextNodes = textNodes(
    body,
    document,
    dom.window.NodeFilter.SHOW_TEXT,
  );
  const observer = new MutationObserver(() => undefined);
  observer.observe(body, {
    subtree: true,
    childList: true,
    characterData: true,
    attributes: true,
  });

  const projection = projectComposeBody(body);

  assert.strictEqual(
    projection.text,
    "Hello brave world\nquoted message\n-- Matthias",
  );
  assert.strictEqual(body.innerHTML, originalHtml);
  assert.deepStrictEqual(
    textNodes(body, document, dom.window.NodeFilter.SHOW_TEXT),
    originalTextNodes,
  );
  assert.deepStrictEqual(observer.takeRecords(), []);
});

test("collapses whitespace across inline node boundaries and maps the whole run", () => {
  const dom = compose(`<div>a 	<strong> \n </strong> b</div>`);
  const body = dom.window.document.body;
  const first = body.querySelector("div")!.firstChild as Text;
  const strongText = body.querySelector("strong")!.firstChild as Text;
  const last = body.querySelector("strong")!.nextSibling as Text;
  const projection = projectComposeBody(body);

  assert.strictEqual(projection.text, "a b");
  assert.strictEqual(projection.offsetAt(first, first.data.length), 2);
  assert.strictEqual(projection.offsetAt(strongText, 1), 2);
  assert.strictEqual(projection.offsetAt(last, 1), 2);
  assert.deepStrictEqual(projection.boundaryAt(1, "right"), {
    node: first,
    offset: 1,
  });
  assert.deepStrictEqual(projection.boundaryAt(2, "left"), {
    node: last,
    offset: 1,
  });
});

test("preserves preformatted whitespace, pre-wrap text, NBSP, and UTF-16 offsets", () => {
  const dom = compose(
    `<pre>  a\n b</pre><div style="white-space: pre-wrap"> x  y\n</div><div>A&nbsp;😀B</div>`,
  );
  const body = dom.window.document.body;
  const projection = projectComposeBody(body);
  const emojiText = body.lastElementChild!.firstChild as Text;

  assert.strictEqual(projection.text, "  a\n b\n x  y\nA\u00a0😀B");
  assert.strictEqual(projection.offsetAt(emojiText, 4), projection.text.indexOf("B"));
  assert.strictEqual(projection.entryAt(projection.text.indexOf("B"))?.char, "B");
});

test("uses the same newline grammar for text, points, boundaries, and top-level spans", () => {
  const dom = compose(`<p>one</p><p>two<br>three</p><br>`);
  const body = dom.window.document.body;
  const first = body.children[0];
  const second = body.children[1];
  const innerBr = second.querySelector("br")!;
  const trailingBr = body.lastChild!;
  const projection = projectComposeBody(body);

  assert.strictEqual(projection.text, "one\ntwo\nthree");
  assert.deepStrictEqual(
    projection.topLevelSpans.map(({ node, start, end, leadingBreak }) => ({
      node,
      start,
      end,
      leadingBreak,
    })),
    [
      { node: first, start: 0, end: 3, leadingBreak: false },
      { node: second, start: 3, end: 13, leadingBreak: true },
      { node: trailingBr, start: 13, end: 13, leadingBreak: false },
    ],
  );
  assert.strictEqual(projection.entryAt(3)?.kind, "synthetic");
  assert.strictEqual(projection.entryAt(7)?.node, innerBr);
  assert.strictEqual(projection.entryAt(7)?.kind, "br");
  assert.deepStrictEqual(projection.boundaryAt(3, "left"), {
    node: first.firstChild!,
    offset: 3,
  });
  assert.deepStrictEqual(projection.boundaryAt(4, "right"), {
    node: second.firstChild!,
    offset: 0,
  });
});

test("keeps a real final empty line inside a block while ignoring Gecko's body sentinel", () => {
  const dom = compose(`<div>one<br></div><br>`);
  const body = dom.window.document.body;
  const innerBr = body.querySelector("div br")!;
  const projection = projectComposeBody(body);

  assert.strictEqual(projection.text, "one\n");
  assert.deepStrictEqual(projection.boundaryAt(projection.text.length), {
    node: innerBr.parentNode!,
    offset: 2,
  });
  assert.strictEqual(projection.entryAt(3)?.node, innerBr);
});

test("maps native selections without mutating empty blocks or ignored overlays", () => {
  const dom = compose(
    `<div></div><div id="thundervim-status">not mail</div><p><br></p>`,
  );
  const body = dom.window.document.body;
  const empty = body.firstChild!;
  const lastParagraph = body.lastChild as HTMLElement;
  const projection = projectComposeBody(body, lastParagraph, 0);

  assert.strictEqual(projection.text, "\n");
  assert.strictEqual(projection.caret, 0);
  assert.deepStrictEqual(projection.pointAt(0, "right"), {
    node: lastParagraph.firstChild!,
    offset: 0,
    br: true,
  });
  assert.strictEqual(projection.topLevelSpans[0].node, empty);
  assert.strictEqual(projection.topLevelSpans.length, 2);
  assert.strictEqual(projection.topLevelSpans[1].node, lastParagraph);
});

test("projection preserves quotes, signatures, images, attributes, and node identity", () => {
  const dom = compose(
    `<div>reply</div><blockquote type="cite"><img src="cid:logo" alt="logo"><div>old mail</div></blockquote><div class="moz-signature" data-id="sig">signature</div>`,
  );
  const { document, MutationObserver } = dom.window;
  const body = document.body;
  const quote = body.querySelector("blockquote")!;
  const signature = body.querySelector(".moz-signature")!;
  const image = body.querySelector("img")!;
  const nodes = Array.from(body.querySelectorAll("*"));
  const html = body.innerHTML;
  const observer = new MutationObserver(() => undefined);
  observer.observe(body, {
    subtree: true,
    childList: true,
    characterData: true,
    attributes: true,
  });

  const first = projectComposeBody(body);
  const second = projectComposeBody(body);

  assert.strictEqual(first.text, "reply\nold mail\nsignature");
  assert.strictEqual(second.text, first.text);
  assert.strictEqual(body.innerHTML, html);
  assert.strictEqual(body.querySelector("blockquote"), quote);
  assert.strictEqual(body.querySelector(".moz-signature"), signature);
  assert.strictEqual(body.querySelector("img"), image);
  assert.strictEqual(image.getAttribute("src"), "cid:logo");
  assert.deepStrictEqual(Array.from(body.querySelectorAll("*")), nodes);
  assert.deepStrictEqual(observer.takeRecords(), []);
});

test("textless content forms atomic boundaries between whitespace runs", () => {
  for (const html of [
    "<div>a <img src=\"cid:image\"> b</div>",
    "<div>a <hr> b</div>",
    "<div>a <input> b</div>",
    "<div>a <object></object> b</div>",
    "<div>a <svg></svg> b</div>",
  ]) {
    const dom = compose(html);
    const projection = projectComposeBody(dom.window.document.body);

    assert.strictEqual(projection.text, "a  b");
    assert.deepStrictEqual(projection.atomicOffsets, [2]);
    assert.notStrictEqual(
      projection.entries[1].end.node,
      projection.entries[2].start.node,
    );
  }
});

test("empty bodies have a stable read-only boundary", () => {
  const dom = compose("");
  const body = dom.window.document.body;
  const projection = projectComposeBody(body, body, 0);

  assert.strictEqual(projection.text, "");
  assert.strictEqual(projection.caret, 0);
  assert.deepStrictEqual(projection.boundaryAt(0), { node: body, offset: 0 });
  assert.deepStrictEqual(projection.pointAt(0), { node: body, offset: 0 });
});

test("block-to-inline boundaries and literal leading newlines are not doubled", () => {
  assert.strictEqual(textProjection(`<div>one</div>tail`), "one\ntail");
  assert.strictEqual(textProjection(`<div>one</div>\ntail`), "one\ntail");
  assert.strictEqual(textProjection(`prefix<div>two</div>`), "prefix\ntwo");
});
