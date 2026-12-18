import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import vm from "node:vm";

/**
 * Refs from browser_snapshot stay with their element. When the element is
 * gone, or the ref now sits on something else, using it must fail with
 * STALE_REF and point at the closest current element rather than act on the
 * wrong thing. These tests run the real page prelude against a tiny fake DOM.
 */

const source = fs.readFileSync(new URL("../extension/background.js", import.meta.url), "utf8");
const start = source.indexOf("function functionExpression(");
const end = source.indexOf("\nfunction ", start + 1);
const functionExpression = new Function(`${source.slice(start, end)}\nreturn functionExpression;`)();

const REF = "data-latch-ref";

function element(tag, text, attributes = {}) {
  const attrs = new Map(Object.entries(attributes));
  return {
    tagName: tag.toUpperCase(),
    innerText: text,
    shadowRoot: null,
    dataset: {},
    getAttribute: (name) => (attrs.has(name) ? attrs.get(name) : null),
    setAttribute: (name, value) => attrs.set(name, String(value)),
  };
}

/** A page whose body is a mutable list of elements, with a persistent window. */
function fakePage(elements) {
  const page = { elements };
  const document = {
    body: { innerText: "" },
    querySelectorAll(selector) {
      if (selector === "*") return page.elements;
      const attribute = selector.match(/^\[([\w-]+)="([^"]*)"\]$/);
      if (attribute) return page.elements.filter((node) => node.getAttribute(attribute[1]) === attribute[2]);
      if (selector.startsWith("#")) return page.elements.filter((node) => node.getAttribute("id") === selector.slice(1));
      return page.elements.filter((node) => node.tagName === selector.toUpperCase());
    },
  };
  const context = vm.createContext({ document, CSS: { escape: (value) => value } });
  context.window = context;
  page.run = (fn, ...args) => vm.runInContext(functionExpression(fn, ...args), context);
  /** What a snapshot does: give the element a ref and remember its fingerprint. */
  page.assignRef = (index) =>
    page.run(
      function assign(index, refAttribute) {
        const registry = __latchRefs();
        const node = document.querySelectorAll("*")[index];
        const ref = "e" + ++registry.next;
        node.setAttribute(refAttribute, ref);
        registry.prints.set(ref, __latchPrint(node));
        return ref;
      },
      index,
      REF,
    );
  /** Resolve a target; returns the element or the structured failure. */
  page.find = (target) => {
    try {
      return { element: page.run((target, refAttribute) => __latchFind(target, refAttribute), target, REF) };
    } catch (error) {
      const marker = "__LATCH__";
      assert.ok(error.message.startsWith(marker), `unexpected error: ${error.message}`);
      return { failure: JSON.parse(error.message.slice(marker.length)) };
    }
  };
  return page;
}

test("a ref keeps working while its element stays, even if its label changes a little", () => {
  const button = element("button", "Start job", { id: "start" });
  const page = fakePage([element("a", "Home"), button]);
  const ref = page.assignRef(1);

  assert.equal(page.find({ ref }).element, button);
  button.innerText = "Start job again";
  assert.equal(page.find({ ref }).element, button);
});

test("a ref whose element was replaced fails with STALE_REF and suggests the new one", () => {
  const page = fakePage([element("a", "Home"), element("button", "Start job")]);
  const ref = page.assignRef(1);
  const replacement = element("button", "Start job");
  page.elements[1] = replacement;

  const { failure } = page.find({ ref });
  assert.equal(failure.code, "STALE_REF");
  assert.match(failure.message, /no longer on the page/);
  assert.equal(failure.details.was.name, "Start job");
  assert.ok(failure.details.suggestion.ref && failure.details.suggestion.ref !== ref);
  // The suggested ref is real: it resolves to the replacement.
  assert.equal(page.find({ ref: failure.details.suggestion.ref }).element, replacement);
});

test("a ref copied onto a different element is not followed", () => {
  const page = fakePage([element("button", "Delete account"), element("button", "Save draft")]);
  const ref = page.assignRef(1);
  // The app re-rendered and the attribute ended up on another control.
  page.elements[1] = element("button", "Publish now");
  page.elements[0].setAttribute(REF, ref);

  const { failure } = page.find({ ref });
  assert.equal(failure.code, "STALE_REF");
  assert.match(failure.message, /now names a different element/);
});

test("refs from another page and missing selectors fail clearly", () => {
  const page = fakePage([element("button", "Go")]);

  const unknown = page.find({ ref: "e41" });
  assert.equal(unknown.failure.code, "STALE_REF");
  assert.match(unknown.failure.message, /not on this page/);

  const missing = page.find({ selector: "#nope" });
  assert.equal(missing.failure.code, "ELEMENT_NOT_FOUND");

  const none = page.find({});
  assert.equal(none.failure.code, "INVALID_TARGET");
});
