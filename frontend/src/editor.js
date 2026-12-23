// Loaded only the first time edit mode is entered, so view mode never pays for CodeMirror.
import { EditorState, Annotation } from "@codemirror/state";
import { EditorView, keymap, drawSelection, highlightActiveLine } from "@codemirror/view";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { syntaxHighlighting, HighlightStyle } from "@codemirror/language";
import { markdown } from "@codemirror/lang-markdown";
import { search, searchKeymap } from "@codemirror/search";
import { tags as t } from "@lezer/highlight";

// Colours come from the page's CSS variables, so the editor follows OS light/dark for free.
const theme = EditorView.theme({
  "&": { color: "var(--fg)", backgroundColor: "var(--bg)", height: "100%", fontSize: "14px" },
  "&.cm-focused": { outline: "none" },
  ".cm-scroller": { fontFamily: "ui-monospace, SFMono-Regular, Consolas, monospace", lineHeight: "1.55" },
  ".cm-content": { padding: "16px 0", caretColor: "var(--fg)" },
  ".cm-line": { padding: "0 20px" },
  ".cm-cursor": { borderLeftColor: "var(--fg)" },
  ".cm-activeLine": { backgroundColor: "color-mix(in srgb, var(--fg) 5%, transparent)" },
  ".cm-selectionBackground, &.cm-focused .cm-selectionBackground": {
    backgroundColor: "color-mix(in srgb, var(--link) 28%, transparent)",
  },
  ".cm-panels": { backgroundColor: "var(--code)", color: "var(--fg)", borderColor: "var(--border)" },
  ".cm-panels input, .cm-panels button": { font: "inherit", color: "var(--fg)", background: "var(--bg)", border: "1px solid var(--border)", borderRadius: "4px" },
  ".cm-searchMatch": { backgroundColor: "color-mix(in srgb, #d4a72c 35%, transparent)" },
  ".cm-searchMatch-selected": { backgroundColor: "color-mix(in srgb, #d4a72c 65%, transparent)" },
});

const highlight = HighlightStyle.define([
  { tag: t.heading, color: "var(--fg)", fontWeight: "700" },
  { tag: t.strong, fontWeight: "700" },
  { tag: t.emphasis, fontStyle: "italic" },
  { tag: t.strikethrough, textDecoration: "line-through" },
  { tag: [t.link, t.url], color: "var(--link)" },
  { tag: t.monospace, color: "var(--h-str)" },
  { tag: t.quote, color: "var(--muted)", fontStyle: "italic" },
  { tag: [t.processingInstruction, t.meta, t.contentSeparator], color: "var(--h-com)" },
  { tag: t.list, color: "var(--h-kw)" },
  { tag: t.keyword, color: "var(--h-kw)" },
  { tag: [t.string, t.attributeValue], color: "var(--h-str)" },
  { tag: t.comment, color: "var(--h-com)" },
]);

const fromOutside = Annotation.define();

export function createEditor(parent, { doc, onChange, onScroll }) {
  const view = new EditorView({
    parent,
    state: EditorState.create({
      doc,
      extensions: [
        history(),
        drawSelection(),
        highlightActiveLine(),
        search({ top: true }),
        markdown(),
        EditorView.lineWrapping,
        keymap.of([...searchKeymap, ...historyKeymap, indentWithTab, ...defaultKeymap]),
        theme,
        syntaxHighlighting(highlight),
        EditorView.updateListener.of((u) => {
          // Programmatic replacements (reload from disk) are not user edits.
          if (u.docChanged && !u.transactions.some((tr) => tr.annotation(fromOutside))) onChange();
        }),
      ],
    }),
  });
  // Reports the (fractional, 0-based) source line at the top of the view, for the preview to follow.
  view.scrollDOM.addEventListener("scroll", () => {
    const { scrollTop, scrollHeight, clientHeight } = view.scrollDOM;
    const height = view.scrollDOM.getBoundingClientRect().top - view.documentTop;
    const block = view.lineBlockAtHeight(height);
    const within = block.height > 0 ? Math.min(1, Math.max(0, (height - block.top) / block.height)) : 0;
    onScroll({
      line: view.state.doc.lineAt(block.from).number - 1 + within,
      lines: view.state.doc.lines,
      atTop: scrollTop <= 0,
      atEnd: scrollTop >= scrollHeight - clientHeight - 1,
    });
  });
  return {
    view,
    getDoc: () => view.state.doc.toString(),
    // Replaces only the part that differs, so the cursor and the scroll position stay put.
    setDoc(text) {
      const old = view.state.doc.toString();
      if (text === old) return;
      let from = 0;
      const shorter = Math.min(old.length, text.length);
      while (from < shorter && old[from] === text[from]) from++;
      let tail = 0;
      while (tail < shorter - from && old[old.length - 1 - tail] === text[text.length - 1 - tail]) tail++;
      view.dispatch({
        changes: { from, to: old.length - tail, insert: text.slice(from, text.length - tail) },
        annotations: fromOutside.of(true),
      });
    },
    focus: () => view.focus(),
    // The (0-based) source line at the top of the editor. scrollIntoView leaves 5 px above the line
    // it was given, which must not count as being on the line before.
    topLine() {
      const block = view.lineBlockAtHeight(view.scrollDOM.getBoundingClientRect().top - view.documentTop + 6);
      return view.state.doc.lineAt(block.from).number - 1;
    },
    // Puts a (0-based) source line at the top of the editor.
    scrollToLine(line) {
      const pos = view.state.doc.line(Math.min(view.state.doc.lines, line + 1)).from;
      view.dispatch({ selection: { anchor: pos }, effects: EditorView.scrollIntoView(pos, { y: "start" }) });
    },
    // The same for entering edit mode: the cursor only moves if it would be out of sight.
    showLine(line) {
      const { doc, selection } = view.state;
      const pos = doc.line(Math.min(doc.lines, line + 1)).from;
      const cursor = doc.lineAt(selection.main.head).number - 1;
      const inSight = cursor >= line && cursor <= line + 15;
      view.dispatch({
        selection: inSight ? undefined : { anchor: pos },
        effects: line > 0 ? EditorView.scrollIntoView(pos, { y: "start" }) : [],
      });
      if (line === 0) view.scrollDOM.scrollTop = 0; // the very top, padding included
    },
    // Used by the context menu, which can't rely on the browser's own clipboard commands.
    getSelection: () => view.state.sliceDoc(view.state.selection.main.from, view.state.selection.main.to),
    replaceSelection(text) {
      view.dispatch(view.state.replaceSelection(text), { scrollIntoView: true, userEvent: "input" });
      view.focus();
    },
    selectAll() {
      view.dispatch({ selection: { anchor: 0, head: view.state.doc.length } });
      view.focus();
    },
  };
}
