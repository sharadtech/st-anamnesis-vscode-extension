/**
 * In-page find bar for the AI Context preview and the rendered compare view (Chrome-style: highlight every
 * match, count "3/17", Enter / Shift+Enter, scroll to the current match).
 *
 * Why not the IDE's webview find widget (`enableFindWidget`): in the desktop apps it hands the search to
 * Electron's `findInFrame` for the webview frame, which did not highlight or move to matches in this panel
 * (reported 2026-12-13 for 1.4.18-SNAPSHOT), while the page's own DOM search works. This bar runs inside the
 * page, so it behaves the same in VS Code and Cursor and can be tested in a browser.
 *
 * Highlights use the CSS Custom Highlight API (no change to the page's DOM); without it, the current match is
 * shown as the text selection. Plain JS for webviews: no backticks or `${` in this file's strings.
 */

export const PAGE_FIND_CSS = `
    ::highlight(anm-find) { background-color: var(--vscode-editor-findMatchHighlightBackground, rgba(234, 92, 0, 0.33)); }
    ::highlight(anm-find-current) { background-color: var(--vscode-editor-findMatchBackground, #9e6a03); color: inherit; }
    .anm-find { position: fixed; top: 8px; right: 18px; z-index: 50; display: flex; align-items: center; gap: 4px; padding: 4px 6px;
      background: var(--vscode-editorWidget-background, #252526); color: var(--vscode-editorWidget-foreground, inherit);
      border: 1px solid var(--vscode-editorWidget-border, #454545); border-radius: 4px; box-shadow: 0 2px 8px var(--vscode-widget-shadow, rgba(0,0,0,0.36)); }
    .anm-find[hidden] { display: none; }
    .anm-find input { width: 220px; padding: 3px 6px; font: inherit; font-size: 13px; color: var(--vscode-input-foreground); background: var(--vscode-input-background);
      border: 1px solid var(--vscode-input-border, transparent); border-radius: 2px; outline: none; }
    .anm-find input:focus { border-color: var(--vscode-focusBorder, #0078d4); }
    .anm-find.none input { border-color: var(--vscode-inputValidation-errorBorder, #be1100); }
    .anm-find .anm-find-count { min-width: 64px; font-size: 12px; color: var(--vscode-descriptionForeground); text-align: center; }
    .anm-find button { width: 24px; height: 22px; padding: 0; border: none; border-radius: 3px; cursor: pointer; font-size: 13px; line-height: 1;
      background: transparent; color: var(--vscode-icon-foreground, inherit); }
    .anm-find button:hover:not(:disabled) { background: var(--vscode-toolbar-hoverBackground, rgba(90,93,94,0.31)); }
    .anm-find button:disabled { opacity: 0.4; cursor: default; }
`;

export const PAGE_FIND_JS = `
  (function () {
    let bar = null, input = null, countEl = null, ranges = [], idx = -1, timer = 0;
    const hasHL = typeof CSS !== "undefined" && !!CSS.highlights && typeof Highlight !== "undefined";
    const BLOCKS = "p, li, td, th, h1, h2, h3, h4, h5, h6, pre, blockquote, summary, .plan-name, .plan-overview, .plan-count, .tt, .mermaid-error";

    function build() {
      bar = document.createElement("div");
      bar.className = "anm-find";
      bar.setAttribute("role", "search");
      bar.hidden = true;
      bar.innerHTML =
        '<input type="text" placeholder="Find" aria-label="Find in this AI Context" spellcheck="false">' +
        '<span class="anm-find-count" aria-live="polite"></span>' +
        '<button type="button" data-act="prev" title="Previous match (Shift+Enter)" aria-label="Previous match">&#8593;</button>' +
        '<button type="button" data-act="next" title="Next match (Enter)" aria-label="Next match">&#8595;</button>' +
        '<button type="button" data-act="close" title="Close (Escape)" aria-label="Close find">&#10005;</button>';
      document.body.appendChild(bar);
      input = bar.querySelector("input");
      countEl = bar.querySelector(".anm-find-count");
      input.addEventListener("input", function () {
        clearTimeout(timer);
        timer = setTimeout(function () { search(); }, 120);
      });
      input.addEventListener("keydown", function (e) {
        if (e.key === "Enter") { e.preventDefault(); step(e.shiftKey ? -1 : 1); }
        else if (e.key === "Escape") { e.preventDefault(); close(); }
      });
      bar.addEventListener("click", function (e) {
        const b = e.target && e.target.closest ? e.target.closest("button[data-act]") : null;
        if (!b) return;
        const act = b.getAttribute("data-act");
        if (act === "prev") step(-1);
        else if (act === "next") step(1);
        else close();
      });
    }

    /** Visible text of every .md root as one string per root (blocks separated by a newline), mapped back to text nodes. */
    function collect(query) {
      const out = [];
      const q = query.toLowerCase();
      if (!q) return out;
      document.querySelectorAll(".md").forEach(function (root) {
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
          acceptNode: function (n) {
            const p = n.parentElement;
            if (!p || !n.nodeValue) return NodeFilter.FILTER_REJECT;
            if (p.closest("svg, script, style, .anm-find")) return NodeFilter.FILTER_REJECT;
            if (!p.getClientRects().length) return NodeFilter.FILTER_REJECT; // hidden (filtered / collapsed)
            return NodeFilter.FILTER_ACCEPT;
          },
        });
        let text = "";
        const parts = [];
        let lastBlock = null;
        for (let n = walker.nextNode(); n; n = walker.nextNode()) {
          const block = n.parentElement.closest(BLOCKS) || n.parentElement;
          if (lastBlock && block !== lastBlock) text += "\\n"; // no matches across blocks
          lastBlock = block;
          parts.push({ node: n, start: text.length });
          text += n.nodeValue;
        }
        const lower = text.toLowerCase();
        const locate = function (pos, isEnd) {
          for (let k = parts.length - 1; k >= 0; k--) {
            const p = parts[k];
            if (isEnd ? pos > p.start : pos >= p.start) return { node: p.node, offset: Math.min(pos - p.start, p.node.nodeValue.length) };
          }
          return null;
        };
        for (let i = lower.indexOf(q); i >= 0; i = lower.indexOf(q, i + q.length)) {
          const a = locate(i, false), b = locate(i + q.length, true);
          if (!a || !b) continue;
          const r = document.createRange();
          r.setStart(a.node, a.offset);
          r.setEnd(b.node, b.offset);
          out.push(r);
        }
      });
      return out;
    }

    function paint() {
      if (hasHL) {
        CSS.highlights.set("anm-find", new Highlight(...ranges));
        if (idx >= 0) CSS.highlights.set("anm-find-current", new Highlight(ranges[idx]));
        else CSS.highlights.delete("anm-find-current");
      } else if (idx >= 0) {
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(ranges[idx]);
      }
      const hasQuery = !!input.value;
      countEl.textContent = hasQuery ? (ranges.length ? idx + 1 + "/" + ranges.length : "No results") : "";
      bar.classList.toggle("none", hasQuery && !ranges.length);
      bar.querySelectorAll("button[data-act=prev], button[data-act=next]").forEach(function (b) { b.disabled = ranges.length < 2; });
    }

    function reveal() {
      if (idx < 0) return;
      const rect = ranges[idx].getBoundingClientRect();
      const top = rect.top, bottom = rect.bottom, h = window.innerHeight;
      if (top < 60 || bottom > h - 20) {
        const scroller = document.scrollingElement || document.documentElement;
        scroller.scrollTop += top - h / 3;
      }
    }

    function search() {
      ranges = collect(input.value);
      idx = -1;
      // Start at the first match at or below the top of the window, like a browser.
      for (let i = 0; i < ranges.length; i++) {
        if (ranges[i].getBoundingClientRect().bottom >= 0) { idx = i; break; }
      }
      if (idx < 0 && ranges.length) idx = 0;
      paint();
      reveal();
    }

    function step(d) {
      if (!ranges.length) { search(); return; }
      idx = (idx + d + ranges.length) % ranges.length;
      paint();
      reveal();
    }

    function open() {
      if (typeof showAllTasks === "function") showAllTasks();
      if (!bar) build();
      bar.hidden = false;
      const sel = String(window.getSelection() || "").trim();
      if (sel && sel.length <= 100 && sel.indexOf("\\n") < 0) input.value = sel;
      input.focus();
      input.select();
      if (input.value) search();
    }

    function close() {
      if (!bar) return;
      bar.hidden = true;
      if (hasHL) {
        CSS.highlights.delete("anm-find");
        CSS.highlights.delete("anm-find-current");
      }
      ranges = [];
      idx = -1;
    }

    /** The page changed (live refresh): find again, keeping the position. */
    function refresh() {
      if (!bar || bar.hidden || !input.value) return;
      const keep = idx;
      ranges = collect(input.value);
      idx = ranges.length ? Math.min(Math.max(keep, 0), ranges.length - 1) : -1;
      paint();
    }

    document.addEventListener("keydown", function (e) {
      const mod = e.metaKey || e.ctrlKey;
      if (mod && !e.altKey && (e.key === "f" || e.key === "F")) {
        e.preventDefault();
        open();
      } else if (bar && !bar.hidden && (e.key === "F3" || (mod && (e.key === "g" || e.key === "G")))) {
        e.preventDefault();
        step(e.shiftKey ? -1 : 1);
      } else if (e.key === "Escape" && bar && !bar.hidden) {
        close();
      }
    });

    window.anamnesisFind = { open: open, close: close, refresh: refresh };
  })();
`;
