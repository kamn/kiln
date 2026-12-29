// std.dom emits real elements so native keyboard navigation, accessibility,
// focus, form controls and CSS continue to work. Templates and image sources
// are provided by the page, never interpreted from command text as markup.
import type { Bindings } from "./bind";

const elements = new Set(("a article aside b br button canvas caption code dd div dl dt em fieldset figcaption figure " +
  "footer form h1 h2 h3 h4 h5 h6 header hr i img input kbd label legend li main meter nav ol option output p pre " +
  "progress section select small span strong sub sup table tbody td textarea th thead tr ul").split(" "));
const attribute = /^(?:aria-[a-z-]+|data-[a-z0-9-]+|id|title|class|role|alt|type|width|height|name|value|for|min|max|step|tabindex|disabled|placeholder|autocomplete|inputmode|readonly|checked|selected|multiple|dir|lang)$/;

export function domPorts(root: Document | Element = document, images: Record<string, string> = {}, buffers?: Bindings["buffers"]) {
  const doc = root.ownerDocument ?? document;
  const parents: HTMLElement[] = [];
  let current: HTMLElement | undefined, top = 0;
  const node = () => {
    if (!current) throw new Error("Dom command needs a selected element");
    return current;
  };
  function select(selector: string, index?: number) {
    const el = index === undefined ? root.querySelector<HTMLElement>(selector) :
      root.querySelectorAll<HTMLElement>(selector)[index];
    if (!el) throw new Error("Dom target missing: " + selector + (index === undefined ? "" : " at " + index));
    parents.length = 0;
    current = el;
  }
  function place(x?: number, y?: number) {
    const el = node();
    if (x === undefined && !el.style.left) return;
    const rect = el.getBoundingClientRect();
    el.style.left = Math.max(0, Math.min(innerWidth - rect.width, x ?? rect.left)) + "px";
    el.style.top = Math.max(0, Math.min(innerHeight - rect.height, y ?? rect.top)) + "px";
    el.style.right = "auto";
  }
  return {
    "Dom.place": place,
    "Dom.contain": () => place(),
    "Dom.find": (selector: string) => select(selector),
    "Dom.nth": (selector: string, i: number) => select(selector, i),
    "Dom.open": (tag: string, classes: string) => {
      if (!elements.has(tag)) throw new Error("Unsupported Dom element " + tag);
      const child = doc.createElement(tag);
      if (classes) child.className = classes;
      parents.push(node());
      node().append(child);
      current = child;
    },
    "Dom.close": () => {
      if (!parents.length) throw new Error("Dom.close without Dom.open");
      current = parents.pop();
    },
    "Dom.clear": () => node().replaceChildren(),
    "Dom.remove": () => { node().remove(); current = parents.pop(); },
    "Dom.content": (value: string) => { if (node().textContent !== value) node().textContent = value; },
    "Dom.append": (value: string) => node().append(value),
    "Dom.stamp": (id: string) => {
      const template = doc.getElementById(id);
      if (!(template instanceof HTMLTemplateElement)) throw new Error("Dom template missing: " + id);
      node().append(template.content.cloneNode(true));
    },
    "Dom.attr": (name: string, value: string) => {
      if (!attribute.test(name)) throw new Error("Unsupported Dom attribute " + name);
      const el = node();
      if (el.getAttribute(name) !== value) el.setAttribute(name, value);
    },
    "Dom.style": (name: string, value: string) => node().style.setProperty(name, value),
    "Dom.toggle": (name: string, on: boolean) => node().classList.toggle(name, on),
    "Dom.hidden": (yes: boolean) => { if (node().hidden !== yes) node().hidden = yes; },
    "Dom.value": (value: string) => {
      const el = node() as HTMLInputElement;
      if (el.value !== value) el.value = value;
    },
    "Dom.image": (key: string) => {
      if (!Object.hasOwn(images, key)) throw new Error("Dom image missing: " + key);
      (node() as HTMLImageElement).src = images[key];
    },
    "Dom.scroll": () => node().scrollIntoView({ block: "nearest" }),
    "Dom.remember": (selector: string) => { top = root.querySelector(selector)?.scrollTop ?? 0; },
    "Dom.restore": (selector: string) => {
      const el = root.querySelector(selector);
      if (el && top) el.scrollTop = top;
    },
    "Dom.measure": (slot: number, offset: number) => {
      if (!buffers) throw new Error("Dom.measure needs a buffers device");
      const el = node(), r = el.getBoundingClientRect();
      buffers.floats(slot).set([el.offsetWidth, el.offsetHeight, r.left, r.right, r.top, r.bottom], offset);
    },
    "Dom.restart": () => { for (const a of node().getAnimations()) { a.cancel(); a.play(); } },
  };
}
