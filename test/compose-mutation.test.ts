/// <reference types="node" />
import test from "node:test";
import assert from "node:assert";
import { JSDOM } from "jsdom";
import { projectComposeBody } from "../src/dom-projection.ts";
import type { ThundervimConfig } from "../src/config.ts";

const FIXTURE = `
  <div>Reply <strong>text</strong> <img id="reply-image" src="cid:reply-image" alt="reply image"> tail</div>
  <div><br></div>
  <blockquote type="cite">
    <div>Quoted <em>message</em></div>
    <img src="cid:inline-image" alt="inline">
  </blockquote>
  <div class="moz-signature">-- <b>Signature</b></div>
  <div id="thundervim-status">legacy status</div>
  <div id="thundervim-dump">legacy dump</div>
  <div id="trailing-line">a<br></div>
  <br>`;

let importSequence = 0;

function installGlobal(name: string, value: unknown): void {
  Object.defineProperty(globalThis, name, {
    configurable: true,
    writable: true,
    value,
  });
}

async function nextTask(): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
}

function press(document: Document, key: string, code: string): void {
  document.dispatchEvent(
    new document.defaultView!.KeyboardEvent("keydown", {
      key,
      code,
      bubbles: true,
      cancelable: true,
    }),
  );
}

function textBefore(node: ChildNode): string {
  const siblings = Array.from(node.parentNode?.childNodes ?? []);
  return siblings
    .slice(0, siblings.indexOf(node))
    .map((sibling) => sibling.textContent ?? "")
    .join("");
}

async function runScenario(
  config: ThundervimConfig,
  exerciseEdits = false,
  exerciseNativeAtomicEdit = false,
): Promise<void> {
  const dom = new JSDOM(`<!doctype html><html><body>${FIXTURE}</body></html>`, {
    pretendToBeVisual: true,
    url: "https://compose.invalid/",
  });
  const { window } = dom;
  const { document } = window;
  const body = document.body;

  for (const [name, value] of Object.entries({
    window,
    document,
    navigator: window.navigator,
    Node: window.Node,
    Element: window.Element,
    HTMLElement: window.HTMLElement,
    Text: window.Text,
    Range: window.Range,
    KeyboardEvent: window.KeyboardEvent,
  })) {
    installGlobal(name, value);
  }
  installGlobal("DOMRect", window.DOMRect as unknown);
  Object.defineProperty(window.Element.prototype, "scrollIntoView", {
    configurable: true,
    value: () => undefined,
  });
  Object.defineProperty(window, "scrollBy", {
    configurable: true,
    value: () => undefined,
  });
  installGlobal("messenger", {
    storage: {
      local: {
        get: () => Promise.resolve({ config }),
        set: () => Promise.resolve(),
      },
    },
  });
  installGlobal("browser", undefined);
  let nativeEditCalls = 0;
  if (exerciseNativeAtomicEdit) {
    Object.defineProperty(document, "execCommand", {
      configurable: true,
      value(command: string) {
        nativeEditCalls++;
        const range = window.getSelection()?.getRangeAt(0);
        if (command === "delete" && range) range.deleteContents();
        return true;
      },
    });
  }

  const firstText = body.querySelector("div")!.firstChild!;
  const selection = window.getSelection()!;
  const initialRange = document.createRange();
  initialRange.setStart(firstText, 0);
  initialRange.collapse(true);
  selection.removeAllRanges();
  selection.addRange(initialRange);

  const originalHtml = body.innerHTML;
  const originalChildren = Array.from(body.childNodes);
  const originalElements = Array.from(body.querySelectorAll("*"));
  const originalAttributes = Array.from(body.attributes).map((attribute) => [
    attribute.name,
    attribute.value,
  ]);
  const originalSelection = {
    anchorNode: selection.anchorNode,
    anchorOffset: selection.anchorOffset,
    focusNode: selection.focusNode,
    focusOffset: selection.focusOffset,
  };
  const image = body.querySelector("#reply-image")!;
  const quote = body.querySelector("blockquote")!;
  const signature = body.querySelector(".moz-signature")!;
  const observer = new window.MutationObserver(() => undefined);
  observer.observe(body, {
    subtree: true,
    childList: true,
    characterData: true,
    attributes: true,
  });

  await import(`../src/compose.ts?mutation-scenario=${importSequence++}`);
  for (let i = 0; i < 10 && !document.getElementById("thundervim-status"); i++)
    await nextTask();

  window.dispatchEvent(new window.Event("scroll"));
  window.dispatchEvent(new window.Event("resize"));
  document.dispatchEvent(new window.Event("selectionchange"));
  window.dispatchEvent(new window.Event("resize"));

  if (config.enableOnStart && config.defaultMode === "normal") {
    document.dispatchEvent(
      new window.KeyboardEvent("keydown", {
        key: "l",
        code: "KeyL",
        bubbles: true,
        cancelable: true,
      }),
    );
    document.dispatchEvent(
      new window.KeyboardEvent("keydown", {
        key: "j",
        code: "KeyJ",
        bubbles: true,
        cancelable: true,
      }),
    );
  }
  await nextTask();

  assert.strictEqual(body.innerHTML, originalHtml);
  assert.deepStrictEqual(Array.from(body.childNodes), originalChildren);
  assert.deepStrictEqual(Array.from(body.querySelectorAll("*")), originalElements);
  assert.deepStrictEqual(
    Array.from(body.attributes).map((attribute) => [
      attribute.name,
      attribute.value,
    ]),
    originalAttributes,
  );
  assert.strictEqual(body.querySelector("img"), image);
  assert.strictEqual(image.getAttribute("src"), "cid:reply-image");
  assert.deepStrictEqual(observer.takeRecords(), []);
  assert.strictEqual(selection.anchorNode, originalSelection.anchorNode);
  assert.strictEqual(selection.anchorOffset, originalSelection.anchorOffset);
  assert.strictEqual(selection.focusNode, originalSelection.focusNode);
  assert.strictEqual(selection.focusOffset, originalSelection.focusOffset);
  assert.ok(
    Array.from(document.documentElement.children).some(
      (child) =>
        child !== body &&
        child.id === "thundervim-status" &&
        child.parentNode === document.documentElement,
    ),
  );
  assert.ok(
    Array.from(document.documentElement.children).some(
      (child) =>
        child !== body &&
        child.id === "thundervim-cursor" &&
        child.parentNode === document.documentElement,
    ),
  );

  if (exerciseNativeAtomicEdit) {
    const initialText = projectComposeBody(body).text;
    for (const [key, code] of [
      ["g", "KeyG"],
      ["g", "KeyG"],
      ["1", "Digit1"],
      ["0", "Digit0"],
      ["l", "KeyL"],
      ["2", "Digit2"],
      ["x", "KeyX"],
    ])
      press(document, key, code);
    assert.strictEqual(
      projectComposeBody(body).text,
      initialText.slice(0, 10) + initialText.slice(12),
    );
    assert.strictEqual(body.querySelector("#reply-image"), image);
    assert.strictEqual(nativeEditCalls, 0);
  }

  if (exerciseEdits) {
    observer.disconnect();
    const initialText = projectComposeBody(body).text;
    for (const key of ["g", "g"]) {
      document.dispatchEvent(
        new window.KeyboardEvent("keydown", {
          key,
          code: "KeyG",
          bubbles: true,
          cancelable: true,
        }),
      );
    }
    document.dispatchEvent(
      new window.KeyboardEvent("keydown", {
        key: "x",
        code: "KeyX",
        bubbles: true,
        cancelable: true,
      }),
    );
    assert.notStrictEqual(projectComposeBody(body).text, initialText);
    document.dispatchEvent(
      new window.KeyboardEvent("keydown", {
        key: "u",
        code: "KeyU",
        bubbles: true,
        cancelable: true,
      }),
    );
    assert.strictEqual(projectComposeBody(body).text, initialText);

    for (const [key, code] of [
      ["g", "KeyG"],
      ["g", "KeyG"],
      ["1", "Digit1"],
      ["0", "Digit0"],
      ["l", "KeyL"],
      ["x", "KeyX"],
    ])
      press(document, key, code);
    assert.strictEqual(
      projectComposeBody(body).text,
      initialText.slice(0, 10) + initialText.slice(11),
    );
    assert.strictEqual(body.querySelector("#reply-image"), image);
    assert.strictEqual(textBefore(image), "Reply text");
    assert.strictEqual(image.nextSibling?.textContent, " tail");

    press(document, "u", "KeyU");
    assert.strictEqual(projectComposeBody(body).text, initialText);
    assert.strictEqual(body.querySelector("#reply-image"), image);
    assert.strictEqual(textBefore(image), "Reply text ");
    assert.strictEqual(image.nextSibling?.textContent, " tail");

    for (const [key, code] of [
      ["g", "KeyG"],
      ["g", "KeyG"],
      ["5", "Digit5"],
      ["l", "KeyL"],
      ["2", "Digit2"],
      ["r", "KeyR"],
      ["Enter", "Enter"],
    ])
      press(document, key, code);
    assert.strictEqual(
      projectComposeBody(body).text,
      initialText.slice(0, 5) + "\n" + initialText.slice(7),
    );
    assert.strictEqual(body.querySelector("#reply-image"), image);
    assert.strictEqual(body.querySelector("blockquote"), quote);
    assert.strictEqual(body.querySelector(".moz-signature"), signature);

    press(document, "u", "KeyU");
    assert.strictEqual(projectComposeBody(body).text, initialText);
    assert.strictEqual(body.querySelector("#reply-image"), image);
    assert.strictEqual(body.querySelector("blockquote"), quote);
    assert.strictEqual(body.querySelector(".moz-signature"), signature);

    press(document, "g", "KeyG");
    press(document, "g", "KeyG");
    document.dispatchEvent(
      new window.KeyboardEvent("keydown", {
        key: "r",
        code: "KeyR",
        bubbles: true,
        cancelable: true,
      }),
    );
    document.dispatchEvent(
      new window.KeyboardEvent("keydown", {
        key: "Enter",
        code: "Enter",
        bubbles: true,
        cancelable: true,
      }),
    );
    assert.strictEqual(projectComposeBody(body).text, `\neply${initialText.slice(5)}`);
    assert.strictEqual(body.querySelector("blockquote"), quote);
    assert.strictEqual(body.querySelector(".moz-signature"), signature);

    document.dispatchEvent(
      new window.KeyboardEvent("keydown", {
        key: "u",
        code: "KeyU",
        bubbles: true,
        cancelable: true,
      }),
    );
    assert.strictEqual(projectComposeBody(body).text, initialText);
    assert.strictEqual(body.querySelector("blockquote"), quote);
    assert.strictEqual(body.querySelector(".moz-signature"), signature);

    for (const [key, code] of [
      ["g", "KeyG"],
      ["g", "KeyG"],
      ["2", "Digit2"],
      ["d", "KeyD"],
      ["d", "KeyD"],
    ]) {
      document.dispatchEvent(
        new window.KeyboardEvent("keydown", {
          key,
          code,
          bubbles: true,
          cancelable: true,
        }),
      );
    }
    const afterLineDelete = initialText.slice(initialText.indexOf("Quoted"));
    assert.strictEqual(projectComposeBody(body).text, afterLineDelete);
    assert.strictEqual(body.querySelector("blockquote"), quote);
    assert.strictEqual(body.querySelector(".moz-signature"), signature);

    document.dispatchEvent(
      new window.KeyboardEvent("keydown", {
        key: "u",
        code: "KeyU",
        bubbles: true,
        cancelable: true,
      }),
    );
    assert.strictEqual(projectComposeBody(body).text, initialText);
    assert.strictEqual(body.querySelector("blockquote"), quote);
    assert.strictEqual(body.querySelector(".moz-signature"), signature);

    document.dispatchEvent(
      new window.KeyboardEvent("keydown", {
        key: "r",
        code: "KeyR",
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    assert.strictEqual(projectComposeBody(body).text, afterLineDelete);
    assert.strictEqual(body.querySelector("blockquote"), quote);
    assert.strictEqual(body.querySelector(".moz-signature"), signature);

    document.dispatchEvent(
      new window.KeyboardEvent("keydown", {
        key: "u",
        code: "KeyU",
        bubbles: true,
        cancelable: true,
      }),
    );
    for (const [key, code] of [
      ["g", "KeyG"],
      ["g", "KeyG"],
      ["j", "KeyJ"],
      ["d", "KeyD"],
      ["d", "KeyD"],
    ]) {
      document.dispatchEvent(
        new window.KeyboardEvent("keydown", {
          key,
          code,
          bubbles: true,
          cancelable: true,
        }),
      );
    }
    assert.strictEqual(
      projectComposeBody(body).text,
      initialText.replace("\n\n", "\n"),
    );
    assert.strictEqual(body.querySelector("blockquote"), quote);
    assert.strictEqual(body.querySelector(".moz-signature"), signature);

    document.dispatchEvent(
      new window.KeyboardEvent("keydown", {
        key: "u",
        code: "KeyU",
        bubbles: true,
        cancelable: true,
      }),
    );
    assert.strictEqual(projectComposeBody(body).text, initialText);
    assert.strictEqual(body.querySelector("blockquote"), quote);
    assert.strictEqual(body.querySelector(".moz-signature"), signature);

    press(document, "G", "KeyG");
    press(document, "k", "KeyK");
    press(document, "J", "KeyJ");
    assert.strictEqual(projectComposeBody(body).text, initialText.slice(0, -1));
    assert.notStrictEqual((body.lastChild as Element | null)?.tagName, "BR");

    press(document, "u", "KeyU");
    assert.strictEqual(projectComposeBody(body).text, initialText);
    assert.strictEqual((body.lastChild as Element | null)?.tagName, "BR");
  }
}

const baseConfig: ThundervimConfig = {
  enableOnStart: true,
  defaultMode: "insert",
  toggle: { ctrl: true, alt: true, shift: false, key: "v" },
  insertEscapeSequence: "",
  escapeTimeoutMs: 500,
  shiftWidth: 4,
  textWidth: 72,
};

test("Insert-mode startup and rendering leave the compose body untouched", async () => {
  await runScenario(baseConfig);
});

test("Normal-mode startup, navigation, and rendering leave the compose body untouched", async () => {
  await runScenario({ ...baseConfig, defaultMode: "normal" }, true);
});

test("disabled startup leaves the compose body untouched", async () => {
  await runScenario({ ...baseConfig, enableOnStart: false });
});

test("native edits spanning an image fall back without deleting it", async () => {
  await runScenario(
    { ...baseConfig, defaultMode: "normal" },
    false,
    true,
  );
});
