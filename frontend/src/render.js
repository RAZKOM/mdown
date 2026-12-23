import MarkdownIt from "markdown-it";
import footnote from "markdown-it-footnote";
import taskLists from "markdown-it-task-lists";
import anchor from "markdown-it-anchor";
import frontMatter from "markdown-it-front-matter";
import DOMPurify from "dompurify";
import math from "./math.js";
import alerts from "./alerts.js";
import { showError, disposeAll, theme, printing } from "./blocks/lazy.js";
import { isModelUrl } from "./blocks/model.js";

// Stamps each block with the source line it starts on (data-line, 0-based), so the preview can
// follow the editor line by line and the outline can move the editor to a heading.
function sourceLines(md) {
  md.core.ruler.push("source_lines", (state) => {
    for (const t of state.tokens) {
      if (t.map && t.nesting >= 0 && t.type !== "inline") t.attrSet("data-line", String(t.map[0]));
    }
  });
}

// Heading ids the way GitHub makes them (punctuation dropped, spaces to hyphens), so a README's
// own table of contents works here too.
const slugify = (s) => s.trim().toLowerCase().replace(/[^\p{L}\p{M}\p{N}\p{Pc}\- ]/gu, "").replace(/ /g, "-");

const md = new MarkdownIt({ html: true, linkify: true, typographer: false })
  .use(math)
  .use(footnote)
  .use(taskLists, { enabled: false })
  .use(anchor, { tabIndex: false, slugify })
  .use(frontMatter, () => {})
  .use(alerts)
  .use(sourceLines);

const decode = (s) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

// Relative URLs go through the asset routes, which the Rust side confines to the document's
// git repository (or its folder, outside one). The browser would fold leading "../" segments
// into the URL path, so they travel as a count: "../../img/a.png" becomes "/up/2/img/a.png".
// Relative references inside a model (a .gltf's textures) then still resolve as they should.
export function assetUrl(src) {
  if (/^([a-z][a-z0-9+.-]*:|\/\/|#)/i.test(src)) return src;
  const path = src.split(/[?#]/)[0];
  if (path.startsWith("/")) return "/a/" + encodeURIComponent(decode(path)); // absolute: refused
  const parts = [];
  let up = 0;
  for (const seg of path.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") parts.length ? parts.pop() : up++;
    else parts.push(encodeURIComponent(decode(seg)));
  }
  return (up ? `/up/${up}/` : "/a/") + parts.join("/");
}

// srcset is "url descriptor, url descriptor, ..."; only the URLs change.
function rewriteSrcset(srcset) {
  const out = [];
  for (const [, url, descriptor] of srcset.matchAll(/([^\s,](?:\S*[^\s,])?)(?:\s+([^,]*))?/g)) {
    out.push(descriptor?.trim() ? assetUrl(url) + " " + descriptor.trim() : assetUrl(url));
  }
  return out.join(", ");
}

// A <picture> that switches on the OS colour scheme (the usual way a README shows a light or
// a dark image) follows the app's theme instead, and paper always gets the light one.
const sourceMedia = new WeakMap();
export function themePictures() {
  const forced = printing.on ? "light" : theme.mode === "system" ? null : theme.mode;
  for (const source of document.querySelectorAll("picture > source[media]")) {
    if (!sourceMedia.has(source)) sourceMedia.set(source, source.media);
    const media = sourceMedia.get(source);
    const scheme = /prefers-color-scheme:\s*(dark|light)/i.exec(media)?.[1].toLowerCase();
    if (scheme) source.media = !forced ? media : scheme === forced ? "all" : "not all";
  }
}

function rewriteAssets(el) {
  // <picture><source srcset="./hero-dark.svg"> would otherwise be fetched from the app's own
  // origin, where there is no such file, and the picture shows as a broken image.
  for (const node of el.querySelectorAll("img[srcset], source[srcset]")) {
    node.setAttribute("srcset", rewriteSrcset(node.getAttribute("srcset")));
  }
  for (const img of el.querySelectorAll("img[src]")) {
    const url = assetUrl(img.getAttribute("src"));
    if (isModelUrl(url)) {
      // ![alt](part.glb) becomes an interactive viewer instead of a broken image.
      const box = document.createElement("div");
      box.className = "model";
      box.dataset.src = url;
      box.setAttribute("role", "img");
      box.setAttribute("aria-label", img.alt || "3D model");
      box.textContent = img.alt ? "Loading " + img.alt + "…" : "Loading 3D model…";
      img.replaceWith(box);
    } else {
      img.src = url;
      // A themed <picture> may have to swap its image right before printing, so it loads up front.
      img.loading = img.closest("picture") ? "eager" : "lazy";
    }
  }
}

// The page's own elements share one set of ids with the document's headings, so "## Editor" would
// pick up the editor pane's styles and "## Dialog" would be taken for the dialog. Those few ids get
// the prefix GitHub uses, and links to them follow.
const OWN_IDS = new Set(["app", "banner", "editor", "preview", "content", "dialog", "toast", "find", "outline", "menu", "lightbox"]);
function keepIdsApart(root) {
  for (const attr of ["id", "name"]) {
    for (const el of root.querySelectorAll(`[${attr}]`)) {
      const value = el.getAttribute(attr);
      if (OWN_IDS.has(value)) el.setAttribute(attr, "user-content-" + value);
    }
  }
  for (const a of root.querySelectorAll('a[href^="#"]')) {
    const id = decode(a.getAttribute("href").slice(1));
    if (OWN_IDS.has(id)) a.setAttribute("href", "#user-content-" + id);
  }
}

let generation = 0;

// Paint the core markdown first; heavy blocks hydrate afterwards, each independently so a
// failing block (or failing library load) never takes the rest of the page down.
// `scroll` is { get(), set(y), moves() } for whichever element currently scrolls the preview;
// moves() counts the times the reader has scrolled.
export async function renderInto(root, text, scroll) {
  const gen = ++generation;
  // A form has nowhere to go here, and submitting one would replace the page.
  const html = DOMPurify.sanitize(md.render(text), { ADD_ATTR: ["target"], FORBID_TAGS: ["form"] });
  const y = scroll.get();
  const moves = scroll.moves();
  // Hold the old height until diagrams and charts are back, or the scroll position gets clamped.
  root.style.minHeight = root.offsetHeight + "px";
  disposeAll();
  root.innerHTML = html;
  // markdown-it puts a fence's attributes on <code>; the line belongs to the whole block.
  for (const code of root.querySelectorAll("pre > code[data-line]")) {
    code.parentElement.dataset.line = code.dataset.line;
    code.removeAttribute("data-line");
  }
  keepIdsApart(root);
  rewriteAssets(root);
  themePictures();
  scroll.set(y);
  await hydrate(root, gen);
  if (gen === generation) {
    root.style.minHeight = "";
    // Diagrams can take seconds; don't pull back someone who has scrolled on in the meantime.
    if (scroll.moves() === moves) scroll.set(y);
  }
}

function hydrate(root, gen) {
  const stale = () => gen !== generation;
  const fenced = (lang) => [...root.querySelectorAll(`pre > code.language-${lang}`)];
  const mermaidBlocks = fenced("mermaid");
  const chartBlocks = fenced("chart");
  const special = new Set([...mermaidBlocks, ...chartBlocks]);
  const codeBlocks = [...root.querySelectorAll("pre > code[class*='language-']")].filter((c) => !special.has(c));
  const mathNodes = [...root.querySelectorAll(".math")];
  const modelBoxes = [...root.querySelectorAll("div.model")];

  const run = (items, what, load) => {
    if (!items.length) return Promise.resolve();
    return load()
      .then((fn) => !stale() && fn(items))
      .catch((err) => items.forEach((el) => !stale() && el.isConnected && showError(el.closest("pre") || el, what, err)));
  };
  return Promise.allSettled([
    run(codeBlocks, "Code highlighting", async () => (await import("./blocks/code.js")).highlightAll),
    run(mathNodes, "Math", async () => (await import("./blocks/math.js")).renderMath),
    run(mermaidBlocks, "Mermaid", async () => (await import("./blocks/mermaid.js")).renderMermaid),
    run(chartBlocks, "Chart", async () => (await import("./blocks/chart.js")).renderCharts),
    run(modelBoxes, "3D viewer", async () => (await import("./blocks/model.js")).renderModels),
  ]);
}

export async function rethemeAll() {
  themePictures();
  const jobs = [];
  if (document.querySelector("figure.mermaid")) jobs.push(import("./blocks/mermaid.js").then((m) => m.rethemeMermaid()));
  if (document.querySelector("figure.chart")) jobs.push(import("./blocks/chart.js").then((m) => m.rethemeCharts()));
  await Promise.allSettled(jobs);
}

matchMedia("(prefers-color-scheme: dark)").addEventListener("change", rethemeAll);
