#!/usr/bin/env node
'use strict';
// ccbb-mux-web — the browser client for a mux session.
//
// This is P3 of ccbb-mux-plan.md, and it is a SECOND renderer over the mux's own
// protocol, not a second copy of ccbb-web.js. Nothing here reads a tmux pane or a
// transcript JSONL; it attaches to `ws /mux` exactly the way ccbb-mux-tui.js does
// and renders the same normalized events. `ccbb-web.js` and `ccbb-mobile.js` (the
// tmux-path clients) are deliberately untouched — the two routes stay separate
// until this one is verified.
//
// Mounting, not serving. The mux already owns an HTTP server, a port and a token;
// standing up a second one would mean a second origin, CORS on the WebSocket and a
// token copied between two places. `mount(mux)` returns one request handler that
// ccbb-mux.js calls for requests its own /api routes did not claim, so the page,
// its assets and the socket all share one origin. That is also the whole of the
// edit to ccbb-mux.js: if the claim "the mux is renderer-agnostic" is true, adding
// a renderer must not cost the mux more than a single delegation.
//
// Fidelity target (plan §5, Amendment 2): the VS Code webview, not the terminal.
// The tool renderer registry below is a port of `nZ()` from
//   ~/.vscode/extensions/anthropic.claude-code-<v>/webview/index.js
// read at 2.1.245 and re-read at 2.1.252 — same 23 named renderers, same
// `Task`→`Agent` alias, same three-step fallback chain, so the shape is stable
// across builds rather than a snapshot of one.
//
// Where this deliberately DIVERGES from the plugin: the plugin's message dispatch
// drops any message carrying `parent_tool_use_id`, so subagent work is invisible.
// ccbb-mux-tui.js nests it under a rule instead, and two ccbb renderers disagreeing
// with each other is worse than one of them disagreeing with the plugin — so this
// nests too.

const ATTACH_PATHS = ['/', '/index.html'];
// The session pages, under the mux's prefix: a running session (/s/<id>), one that is not
// (/h/claude/<id>, /h/codex/<thread>), each also as the phone's (/m/ in front).
const PAGE_PATH = /^(\/m)?\/(?:s|h\/(?:claude|codex))\/[^/]+$/;

// ── Theme ────────────────────────────────────────────────────────────────────
// The plugin styles entirely from VS Code's CSS variables. Keeping the variable
// NAMES means a Dark+ mapping and a ccbb mapping are each one block, and a port of
// any further plugin CSS lands without renaming anything.
//
// Every rule is scoped under .muxv — the class the factory puts on its root — for
// one reason: this stylesheet is now loaded into ccbb-web.js's page alongside its
// own, and both files style a transcript. Unscoped, `.msg` and `@keyframes pulse`
// are defined by BOTH, and whichever loads second silently wins for both clients.
// The mux's inner classes that ccbb-web.js also uses (msg, wrap) carry an mx-
// prefix for the same reason: scoping stops this leaking OUT, prefixing stops
// ccbb-web.js's higher-specificity rules (.sv .msg) leaking IN.
//
// The five bare-element rules are hand-translated, not prefixed. `.muxv body`
// matches nothing, so mechanical prefixing would compile clean and drop the
// layout — the flex column that makes the transcript scroll instead of growing.
const APP_CSS = `
.muxv {
  --vscode-font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  --vscode-editor-font-family: ui-monospace, SFMono-Regular, "SF Mono", Menlo, monospace;
  --vscode-font-size: 14px;
  --vscode-editor-background: var(--bg, #ffffff);
  --vscode-editor-foreground: var(--ink, #1f2328);
  --vscode-sideBar-background: var(--bg-alt, #f6f7f9);
  --vscode-panel-border: var(--line, #d8dbe0);
  --vscode-descriptionForeground: var(--ink-soft, #6a737d);
  --vscode-textLink-foreground: #0a66c2;
  --vscode-textBlockQuote-background: var(--code-bg, #f2f4f7);
  --vscode-textCodeBlock-background: var(--code-bg, #f2f4f7);
  --vscode-button-background: #1f6feb;
  --vscode-button-foreground: #ffffff;
  --vscode-button-secondaryBackground: var(--line, #e6e8eb);
  --vscode-button-secondaryForeground: var(--ink, #1f2328);
  --vscode-input-background: var(--surface, #ffffff);
  --vscode-input-foreground: var(--ink, #1f2328);
  --vscode-input-border: var(--line, #d8dbe0);
  --vscode-focusBorder: #1f6feb;
  --vscode-charts-green: var(--ok, #1a7f37);
  --vscode-charts-red: var(--err, #cf222e);
  --vscode-charts-yellow: var(--warn, #9a6700);
  --vscode-diffEditor-insertedTextBackground: #e6ffec;
  --vscode-diffEditor-removedTextBackground: #ffebe9;
  --ccbb-accent: #b95d1f;
}
/* The vscode names above follow ccbb's own tokens, so the cards (a question, a permission)
   go dark with the page instead of staying a white panel under light ink. */
@supports (color: color-mix(in srgb, red 10%, blue)) {
  .muxv {
    --vscode-diffEditor-insertedTextBackground: color-mix(in srgb, var(--ok, #1a7f37) 15%, var(--bg, #fff));
    --vscode-diffEditor-removedTextBackground: color-mix(in srgb, var(--err, #cf222e) 15%, var(--bg, #fff));
  }
}
/* Was a bare  * { box-sizing }  on the page. Scoped to the subtree so embedding the view
   in ccbb-web.js cannot change the box model of anything outside it. */
.muxv, .muxv * { box-sizing: border-box; }
/* Was the html, body pair. The root is the flex column now, and min-height:0 is what lets
   the log scroll rather than push the composer off the bottom of the view. */
.muxv {
  /* Type and ground come from ccbb, not from the vscode vars: this subtree now renders
     ccbb's own .msg / .tool-card / .input-row, and those were drawn for ccbb's 15px
     sans on its warm ground. At 14px on a cool one they read as a foreign panel pasted
     into the page. Inherited rather than restated so the standalone page (which serves
     ccbb's stylesheet too) gets the same thing from body. */
  font-family: inherit; font-size: inherit;
  background: var(--bg); color: var(--ink);
  display: flex; flex-direction: column; min-height: 0; height: 100%;
}
.muxv a { color: var(--vscode-textLink-foreground); }
/* The mux's OWN buttons only — the bar, the permission cards, the question tabs.
   It used to be a bare .muxv button, which at (0,1,1) outranked ccbb's .send-btn,
   .exp-btn and .hist-btn at (0,1,0) and quietly repainted all three: the clay send
   button came out the same grey as everything else. */
.muxv .mx-bar button, .muxv .card button, .muxv .qtabs button {
  font: inherit; border: 1px solid transparent; border-radius: 5px; padding: 5px 11px;
  background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground);
  cursor: pointer;
}
.muxv .card button.primary { background: var(--vscode-button-background); color: var(--vscode-button-foreground); }
.muxv .mx-bar button:disabled, .muxv .card button:disabled { opacity: .5; cursor: default; }

/* ── chrome ─────────────────────────────────────────────────────────────── */
.muxv .mx-bar {
  display: flex; align-items: center; gap: 10px; padding: 7px 12px;
  background: var(--vscode-sideBar-background); border-bottom: 1px solid var(--vscode-panel-border);
  flex: 0 0 auto; font-size: 12px;
}
.muxv .mx-bar .label { font-weight: 600; font-size: 13px; }
.muxv .mx-bar .cwd { color: var(--vscode-descriptionForeground); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.muxv .mx-bar .mx-owner { font-size: 11px; padding: 0 6px; border-radius: 8px; border: 1px solid var(--vscode-descriptionForeground); color: var(--vscode-descriptionForeground); white-space: nowrap; }
.muxv .mx-bar .spacer { flex: 1 1 auto; }
.muxv .dot { width: 14px; height: 14px; border-radius: 50%; background: #57606a; flex: 0 0 auto; display: inline-block; }
.muxv .dot svg { display:block; width:10px; height:10px; margin:2px; }
.muxv .dot.idle { background: #d4a72c; }
.muxv .dot.busy { background: #2da44e; animation: mx-pulse 1.1s ease-in-out infinite; }
.muxv .dot.exited, .muxv .dot.gone { background: #57606a; }
/* mx-pulse, not pulse: ccbb-web.js defines its own @keyframes pulse, and keyframe
   names are global no matter how well the rules that use them are scoped. */
@keyframes mx-pulse { 50% { opacity: .3; } }
.muxv select { font: inherit; font-size: 12px; background: var(--vscode-input-background);
  color: var(--vscode-input-foreground); border: 1px solid var(--vscode-input-border);
  border-radius: 5px; padding: 3px 6px; }

.muxv .mx-log { flex: 1 1 auto; overflow-y: auto; min-height: 0; padding: 14px 0 8px; }
/* 740 + the padding, because that is the width ccbb gives .msg and .tool-card. At 900
   the column stayed left-aligned inside the wrap and the transcript sat off-centre
   with a gutter down the right-hand side. */
.muxv .mx-wrap { max-width: 772px; margin: 0 auto; padding: 0 16px; }
.muxv .thinking { color: var(--vscode-descriptionForeground); font-style: italic; }
/* A <task-notification> line. Transcript-sized, not footnote-sized: a backgrounded
   command reporting a failure is news, and the bullet is the only thing that says
   which way it went. */
.muxv .task-note { display: flex; gap: 8px; align-items: baseline; margin: 10px 0;
  width: 100%; max-width: 740px; line-height: 1.6; }
.muxv .task-note .bul { flex: 0 0 auto; color: var(--vscode-charts-green); }
.muxv .task-note.err .bul, .muxv .task-note.err .note-text { color: var(--vscode-charts-red); }
.muxv .task-note .dur { color: var(--vscode-descriptionForeground); font-size: 12px; }
.muxv .cseam { display: flex; align-items: center; gap: 10px; margin: 14px 0; }
.muxv .cseam::before, .muxv .cseam::after { content: ''; flex: 1 1 auto;
  border-top: 1px solid var(--vscode-panel-border); }
.muxv .cseam-lab { flex: 0 0 auto; background: none; border: 0; padding: 0; cursor: pointer;
  font: inherit; font-size: 12px; color: var(--vscode-descriptionForeground); }
.muxv .cseam-lab:hover { color: var(--vscode-foreground); }
.muxv .cseam-sum { white-space: pre-wrap; font-size: 12px; margin-bottom: 12px;
  color: var(--vscode-descriptionForeground); }
/* ccbb's stylesheet tints running/done/error; "background" is this client's own. */
.muxv .tool-status.background { background: var(--vscode-textBlockQuote-background);
  color: var(--vscode-descriptionForeground); }
.muxv .meta { color: var(--vscode-descriptionForeground); font-size: 12px; }
/* A subagent's own turns. The plugin hides these outright; ccbb nests them, the
   way the terminal client draws them under a rule. */
/* width:auto, because ccbb's .msg is width:100% and a percentage width does not know
   about the 26px of margin and padding this rule adds — on a phone that was four pixels
   of horizontal scroll on the whole transcript. */
.muxv .nested { margin-left: 14px; padding-left: 12px; border-left: 2px solid var(--vscode-panel-border); width: auto; }
/* An agent's lane: its own turns, inside its card, under the card's IN/OUT. */
.muxv .lane { margin: 6px 0 2px; padding-left: 10px; border-left: 2px solid var(--vscode-panel-border); font-family: var(--vscode-font-family); font-size: 13px; }
.muxv .lane:empty { display: none; }
.muxv .tool-hdr .tool-name { white-space: nowrap; flex-shrink: 0; }
.muxv .lane .nested { margin-left: 0; padding-left: 0; border-left: none; }
.muxv .lane .lane-more { background: none; border: none; color: var(--vscode-textLink-foreground); cursor: pointer; padding: 2px 0; font-size: 12px; }
.muxv .mx-dock { border-top: 1px solid var(--vscode-panel-border); padding: 4px 12px; font-size: 12px;
  max-height: 34vh; overflow-y: auto; flex: 0 0 auto; }
.muxv .mx-dock .dk-h { cursor: pointer; color: var(--vscode-descriptionForeground); user-select: none; padding: 2px 0; }
.muxv .mx-dock .dk-h b { color: var(--vscode-foreground); font-weight: 600; }
.muxv .mx-dock .dk-row { display: flex; gap: 6px; padding: 1px 0 1px 12px; min-width: 0; }
.muxv .mx-dock .dk-row .t { flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.muxv .mx-dock .dk-row .s { color: var(--vscode-descriptionForeground); flex: 0 0 auto; margin-left: auto; }
.muxv .mx-dock .dk-row.agent { cursor: pointer; }
.muxv .mx-dock .dk-row.done .t { text-decoration: line-through; color: var(--vscode-descriptionForeground); }
.muxv .mx-dock .dk-row.cancelled .t { text-decoration: line-through; opacity: .6; }
.muxv .mx-dock .dk-row.active .t { font-weight: 600; }
.muxv .mx-dock .dk-row .g { flex: 0 0 auto; width: 1.2em; }
.muxv .mx-dock.ed .dk-row.todo .g { cursor: pointer; }
.muxv .mx-dock.ed .dk-row.todo .t { cursor: text; }
.muxv .mx-dock .dk-row .x { flex: 0 0 auto; border: none; background: none; color: var(--vscode-descriptionForeground); cursor: pointer; padding: 0 4px; font: inherit; visibility: hidden; }
.muxv .mx-dock .dk-row:hover .x, .muxv .mx-dock .dk-row:focus-within .x { visibility: visible; }
.muxv .mx-dock .dk-row input { flex: 1 1 auto; min-width: 0; font: inherit; color: inherit; background: var(--vscode-input-background, transparent);
  border: 1px solid var(--vscode-focusBorder, var(--ccbb-accent)); border-radius: 3px; padding: 0 4px; }
/* After the input rule: its font shorthand would reset the 16px that keeps iOS from zooming. */
@media (hover: none) { .muxv .mx-dock .dk-row input { font-size: 16px; } .muxv .mx-dock .dk-row .x { visibility: visible; padding: 0 12px; } .muxv .mx-dock.ed .dk-row.todo, .muxv .mx-dock .dk-add { padding-top: 4px; padding-bottom: 4px; } }
.muxv .mx-dock .dk-add { color: var(--vscode-descriptionForeground); cursor: pointer; }
.muxv .mx-dock .dk-h .dk-plus { float: right; border: none; background: none; color: var(--vscode-descriptionForeground); cursor: pointer; padding: 0 4px; font: inherit; font-weight: 600; }
.muxv .mx-dock .dk-h .dk-plus:hover { color: var(--vscode-foreground); }
@media (hover: none) { .muxv .mx-dock .dk-h .dk-plus { padding: 0 12px; } }
.muxv .mx-dock .dk-h .unsent { color: var(--vscode-descriptionForeground); font-weight: normal; }
.muxv .handback { cursor: pointer; }
.muxv .handback .hb-body { display: none; white-space: normal; margin: 4px 0 0 18px; }
.muxv .handback.open .hb-body { display: block; }
.muxv .tool-hdr .secondary { color: var(--vscode-descriptionForeground); font-family: var(--vscode-editor-font-family);
  font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.muxv .tool-hdr .who { color: var(--vscode-descriptionForeground); font-size: 11px; }
/* The header is one line and three things want it: the argument on the left, the
   outcome on the right. Both may shrink; the tool's NAME may not, because a header
   that has ellipsized its own name says nothing at all. */
.muxv .tool-hdr .secondary { flex: 0 1 auto; min-width: 0; }
.muxv .tool-hdr .tool-meta { min-width: 0; }
/* On a phone an agent card's stats ("25k tok · 3 tools · 10s") would wrap into a
   column; they stay one line and give way to the outcome summary first. */
.muxv .tool-hdr .tool-time { white-space: nowrap; min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.muxv .tool-hdr .tool-sum { flex-shrink: 8; }
.muxv .tool-hdr .tool-status { flex-shrink: 0; }
.muxv .tool-sum { flex: 0 1 auto; min-width: 0; font-size: 11.5px;
  font-family: var(--vscode-editor-font-family); color: var(--vscode-descriptionForeground);
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.muxv .tool-sum.err { color: var(--vscode-charts-red); }
.muxv .tool-body { padding: 0 10px 9px; font-family: var(--vscode-editor-font-family); font-size: 12.5px; }
.muxv .tool-body pre { margin: 4px 0; white-space: pre-wrap; overflow-wrap: anywhere; }
.muxv .tool-body .row { display: grid; grid-template-columns: 26px 1fr; gap: 6px; margin: 4px 0; }
.muxv .tool-body .rowlabel { color: var(--vscode-descriptionForeground); font-size: 11px; padding-top: 2px; }
.muxv .tool-body .out { max-height: 320px; overflow: auto; }
.muxv .diff { border-radius: 5px; overflow: hidden; }
.muxv .diff div { padding: 0 6px; white-space: pre-wrap; overflow-wrap: anywhere; }
.muxv .diff .add { background: var(--vscode-diffEditor-insertedTextBackground); }
.muxv .diff .del { background: var(--vscode-diffEditor-removedTextBackground); }
.muxv .diff .ln { color: var(--vscode-descriptionForeground); display: inline-block;
  width: 3.5em; text-align: right; margin-right: 8px; user-select: none; }
.muxv .todos { list-style: none; padding: 0; margin: 4px 0; }
.muxv .todos li.done { color: var(--vscode-descriptionForeground); text-decoration: line-through; }
.muxv .todos li.active { color: var(--ccbb-accent); font-weight: 600; }

/* ── cards ──────────────────────────────────────────────────────────────── */
/* The spinner. Its own row, not a card: it is transient state, so it sits between the
   transcript and whatever is asking for an answer, and disappears with the turn. */
/* [hidden] is what paintBusy toggles; a bare display:flex here outranks the UA's
   [hidden]{display:none}, which left the row on screen, frozen at its last count, after
   every turn. */
.muxv .mx-busy[hidden] { display: none; }
.muxv .mx-busy { flex: 0 0 auto; display: flex; align-items: baseline; gap: 8px;
  padding: 6px 16px 8px; font-size: 12.5px; color: var(--vscode-descriptionForeground); }
.muxv .mx-busy .mx-spin { color: var(--ccbb-accent); font-size: 13px; }
/* Inside .mx-log now, so it neither scrolls nor sizes itself — the transcript does
   both for it. The bottom padding is what keeps a card clear of the composer. */
.muxv .mx-cards { padding-bottom: 6px; }
.muxv .card { border: 1px solid var(--ccbb-accent); border-radius: 8px; margin: 8px 0;
  background: var(--vscode-sideBar-background); overflow: hidden; }
.muxv .card .head { padding: 9px 12px 4px; font-weight: 600; }
.muxv .card .detail { padding: 0 12px; font-family: var(--vscode-editor-font-family); font-size: 12.5px;
  white-space: pre-wrap; overflow-wrap: anywhere; max-height: 260px; overflow: auto; }
.muxv .card .buttons { display: flex; gap: 8px; padding: 10px 12px; flex-wrap: wrap; }
.muxv .card .claim { color: var(--vscode-descriptionForeground); font-size: 12px; padding: 0 12px 8px; }
.muxv .qtabs { display: flex; gap: 6px; padding: 6px 12px 0; flex-wrap: wrap; }
.muxv .qtabs button.on { background: var(--vscode-button-background); color: var(--vscode-button-foreground); }
.muxv .qbody { padding: 6px 12px; }
.muxv .qbody label { display: flex; gap: 8px; align-items: flex-start; padding: 4px 0; cursor: pointer; }
.muxv .qbody .desc { color: var(--vscode-descriptionForeground); font-size: 12px; }
.muxv .qbody input[type=text] { width: 100%; font: inherit; padding: 5px 8px; border-radius: 5px;
  background: var(--vscode-input-background); color: var(--vscode-input-foreground);
  border: 1px solid var(--vscode-input-border); }
/* ── ccbb's own components ───────────────────────────────────────────────────
   The composer, the status line, the tool card and the message bubbles are
   ccbb-web.js's, class for class: .input-area/.input-row/.input-box/.send-btn,
   .sv-foot .sl, .tool-card/.tool-hdr/.tool-body, .msg/.msg-body. Those rules
   are UNSCOPED in ccbb's stylesheet, so they reach in here on their own and the
   standalone page serves the same sheet (hostCss()). What is left below is only
   what ccbb has no equivalent for, plus the maximize chain — ccbb keys that on
   .view-body.input-max and this root is .muxv. */
.muxv .tool-hdr .secondary { color: var(--vscode-descriptionForeground);
  font-family: var(--vscode-editor-font-family); font-size: 12px;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.muxv .tool-hdr .who { color: var(--vscode-descriptionForeground); font-size: 11px; }
/* Dimmed rather than hidden-until-hover: this view is also read on a phone, where there
   is no hover and a button that only appears on one is a button that does not exist. */
.muxv .tool-hdr .tool-btns { flex: 0 0 auto; display: inline-flex; gap: 0; opacity: .35; }
.muxv .tool-hdr .tool-btns .flw-btn { padding: 2px 5px; font-size: 12px; }
.muxv .tool-hdr:hover .tool-btns, .muxv .tool-hdr .tool-btns:hover { opacity: 1; }
/* Typed output on a card: the panel's renderer inside the card's body. The body keeps
   its own padding, so the renderer's is dropped; a long result scrolls inside a cap
   rather than pushing the whole transcript. */
.muxv .tool-body.cmd-out { max-height: 45vh; overflow: auto; }
.muxv .tool-body > .cmd-content { padding: 0; overflow: visible; }
/* The card is the box. A second bordered, padded box inside it is a frame around a
   frame, so the output sits flat on the card. */
.muxv .tool-body > .cmd-content pre { border: none; background: none; border-radius: 0; padding: 0; margin: 0; }
.muxv .tool-body > .cmd-content.md { padding: 2px 0 0; }
.muxv .tool-body > .cmd-content.html { height: 360px; }
/* Maximized: the card leaves the transcript and takes the viewport, the way the
   docked panel does. */
.muxv .tool-card.max { position: fixed; inset: 0; z-index: 50; margin: 0; border-radius: 0;
  max-width: none; width: auto; display: flex; flex-direction: column; background: var(--bg); }
.muxv .tool-card.max .tool-body { flex: 1 1 auto; max-height: none; min-height: 0; overflow: auto; display: block; }
.muxv .tool-card.max .tool-body > .cmd-content.html { height: 100%; }
/* Own line rather than ccbb's .msg-label, which is uppercase and letterspaced for a
   role ("YOU"). This is a person's name, and shouting it would be wrong. */
.muxv .msg .by { font-size: 11px; color: var(--vscode-descriptionForeground); }
.muxv .msg.you .by { align-self: flex-end; }

/* Maximize. ccbb's rules are the same chain against .view-body.input-max; the bug
   this replaces was setting height:auto on the editable, which in a flex column
   left a 40px box at the bottom of an empty panel — the log gone and nothing in
   its place. flex:1 on .input-box is the line that actually makes it fill. */
.muxv.input-max .mx-log, .muxv.input-max .mx-cards, .muxv.input-max .sv-foot { display: none; }
.muxv.input-max .input-area { flex: 1 1 auto; min-height: 0; border-top: none; }
.muxv.input-max .input-inner { max-width: none; height: 100%; display: flex; flex-direction: column; }
.muxv.input-max .input-row { flex: 1 1 auto; min-height: 0; display: flex; flex-direction: column; }
.muxv.input-max .input-box { flex: 1 1 auto; min-height: 0; max-height: none; padding-bottom: 32px; }
.muxv.input-max .input-box::after { display: none; }
.muxv.input-max .input-tools { position: static; margin: 0 0 5px; justify-content: flex-end;
  opacity: 1; transform: none; pointer-events: auto; }
.muxv.input-max .input-tools > * { pointer-events: auto; }

/* The standalone session index is a .muxv only to inherit the theme: it is a
   document, not a live view, so it must not become the flex column. */
.muxv .sv-foot .sl { flex: 1 1 auto; }

.muxv.plain { display: block; height: auto; overflow: auto; }

/* ── session list ───────────────────────────────────────────────────────── */
.muxv .sessions { max-width: 760px; margin: 40px auto; padding: 0 16px; }
.muxv .sessions h1 { font-size: 18px; }
.muxv .sessions a.row { display: flex; gap: 10px; align-items: baseline; padding: 10px 12px;
  border: 1px solid var(--vscode-panel-border); border-radius: 7px; margin: 8px 0;
  text-decoration: none; color: inherit; }
.muxv .sessions a.row:hover { border-color: var(--vscode-focusBorder); }
.muxv .sessions .id { font-family: var(--vscode-editor-font-family); font-size: 12px;
  color: var(--vscode-descriptionForeground); }
`;

// The page-level rules the standalone client needs and an embedded view must NOT
// have: inside ccbb-web.js the host owns the body. Served only by mount().
const PAGE_CSS = `
html, body { height: 100%; margin: 0; }
body { display: flex; flex-direction: column; }
body > .muxv { flex: 1 1 auto; min-height: 0; }
`;

// ── The client ───────────────────────────────────────────────────────────────
// A FACTORY, not a page script. window.createMuxView(root, opts) mounts one
// session's client into one element and hands back a handle. The standalone page
// is a thin caller of it and ccbb-web.js is another — which is what lets a mux
// session be a VIEW in ccbb web's stack rather than a navigation away from it,
// without a second copy of this renderer existing to drift from the first.
//
// Everything that used to be module state — S, WS, the node index, the socket
// timer — now lives inside this function, so two views on one page are two
// independent clients. Element lookup goes through Q(), scoped to root:
// document.getElementById would have found the FIRST view's log for every view,
// and the failure looks like "the second session renders into the first".
//
// Two house rules, both inherited from ccbb-web.js: this is a template literal, so
// every backslash is doubled and there are no ${...} or backticks in the client
// source (BT below is how the markdown renderer gets one).
const APP_JS_SRC = `
(function () {
'use strict';
var BT = String.fromCharCode(96), BT3 = BT + BT + BT;
// Handed in from ccbb-mux.js at assembly time — see the replace() under APP_JS.
var SPIN_VERBS = __SPIN_VERBS__, SPIN_FRAMES = __SPIN_FRAMES__;

// The shell, built here rather than shipped as HTML: ccbb-web.js would otherwise
// carry a second copy of this markup, and the ids it used to have cannot survive
// more than one view on a page anyway.
function shell(bar, base) {
  return (bar ? '<div class="mx-bar">' +
      '<span class="dot"></span>' +
      '<span class="label"></span>' +
      '<span class="cwd"></span>' +
      '<span class="spacer"></span>' +
      '<select class="mx-mode" title="permission mode">' +
        '<option value="default">default</option>' +
        '<option value="acceptEdits">acceptEdits</option>' +
        '<option value="plan">plan</option>' +
        '<option value="bypassPermissions">bypassPermissions</option>' +
      '</select>' +
      '<button class="mx-stop" title="interrupt (Esc)">Stop</button>' +
      // base + '/': the session list beside this page — /mux/ under ccbb web, which is
      // all the public name serves, and / on a standalone mux.
      '<a class="mx-up" href="' + String((base || '') + '/').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;') + '">sessions</a>' +
    '</div>' : '') +
    // The cards live INSIDE the log, after the messages, rather than in a pane of their
    // own beneath it. A permission or a question belongs where it happened — that is
    // where the CLI and the plugin put it — and a second scroll region under the first
    // meant the transcript and the thing asking you about it scrolled independently,
    // so reading the tool call a card was about moved the card off screen.
    '<div class="mx-log"><div class="mx-wrap"></div>' +
      '<div class="mx-cards"><div class="mx-wrap"></div></div></div>' +
    // The CLI's spinner, in its own row under the log rather than as the log's last
    // child: it must not scroll away while a turn is in flight, which is the one
    // moment it is worth having.
    // Running agents and the session's todo list, pinned under the log: both are state
    // the reader wants while scrolled anywhere, not events that scroll away.
    '<div class="mx-dock" hidden></div>' +
    '<div class="mx-busy" hidden><span class="mx-spin"></span><span class="mx-verb"></span></div>' +

    // ccbb-web.js's composer, class for class, so its stylesheet dresses this one
    // and asTextarea() (hoisted into ccbb's SHARED_JS) gives the editable the three
    // textarea properties the code below talks to. The tools row is absolute and
    // appears on :focus-within; the send button sits in a notch cut out of the last
    // line. Both are ccbb's behaviour, not an imitation of it.
    '<div class="input-area"><div class="input-inner">' +
      '<div class="input-tools">' +
        '<button class="hist-btn" data-h="prev" title="' + HIST_PREV_TIP + '">&#9650;</button>' +
        '<button class="hist-btn" data-h="next" title="' + HIST_NEXT_TIP + '">&#9660;</button>' +
        '<span class="tool-gap"></span>' +
        '<button class="exp-btn" title="' + EXPAND_TIP + '">&#9633;</button>' +
      '</div>' +
      '<div class="input-row">' +
        '<div class="input-box" data-ph="Message Claude\u2026  (/ for the child, // for ccbb, Ctrl+Enter to send)"></div>' +
        '<button class="send-btn" title="' + SEND_TIP + '">&#8593;</button>' +
        '<button class="stop-btn" title="Stop (Esc)" hidden><i></i></button>' +
      '</div>' +
    '</div></div>' +
    '<div class="sv-foot"><span class="sl"></span></div>';
}

window.createMuxView = function (root, opts) {
opts = opts || {};
// BASE and SESSION are handed in, not parsed from location: embedded in ccbb web
// the page URL is the session LIST, and there may be two views open at once.
var BASE = opts.base || '';
var SESSION = opts.session || '';
var TOKEN = opts.token || '';
var LABEL = opts.label || 'web';
// The ccbb server this session lives on, for titling output that leaves the view.
var MACHINE = opts.machine || '';
// HAS_BAR, not CHROME — the renderer below already binds CHROME to the
// mcp__claude-in-chrome__ tool prefix, and shadowing it would break the fallback
// chain for exactly one family of tools.
var HAS_BAR = opts.bar !== false;
var ON_CHROME = typeof opts.onChrome === 'function' ? opts.onChrome : null;
// /exit closes the view the way its X does, so the host that owns the X does it.
var ON_EXIT = typeof opts.onExit === 'function' ? opts.onExit : null;
// Framed by a host that ends sessions itself (zdte): /exit and the stops are its to act on.
var ON_END = typeof opts.onEnd === 'function' ? opts.onEnd : null;
var ON_MISSING = typeof opts.onMissing === 'function' ? opts.onMissing : null;
// The session went away under an attached page (stopped elsewhere, a ccbb restart): the
// reconnect is refused. Without this the view would retry forever on a dead id.
var ON_GONE = typeof opts.onGone === 'function' ? opts.onGone : null;
// The session ended while this page watched (stopped from anywhere): once.
var ON_ENDED = typeof opts.onEnded === 'function' ? opts.onEnded : null;
// The host's header block wants the whole stats object, not the handful of numbers the
// status line prints. Separate from onChrome because it changes on a different clock.
var ON_STATS = typeof opts.onStats === 'function' ? opts.onStats : null;
var ERRORS = [];
var dead = false, reconnectTimer = null, activityTimer = null;
// Set by wire(); called when a snapshot lands so the composer's ↑ history reaches the
// turns that were sent before this page existed.
var ON_HISTORY = null;
root.className = (root.className ? root.className + ' ' : '') + 'muxv';
root.innerHTML = shell(HAS_BAR, BASE);
function Q(sel) { return root.querySelector(sel); }

// ── DOM helpers ────────────────────────────────────────────────────────────
function el(tag, cls, text) {
  var n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
}
function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
function txt(v) {
  // Tool results arrive as a string, or as the Anthropic content-block array.
  if (v == null) return '';
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) return v.map(function (b) {
    return typeof b === 'string' ? b : (b && b.type === 'text' ? b.text : JSON.stringify(b));
  }).join('\\n');
  if (typeof v === 'object' && v.type === 'text') return v.text || '';
  return JSON.stringify(v, null, 2);
}
function base(p) { return String(p || '').split('/').pop() || String(p || ''); }
// Same rounding ccbb web's footer uses, so a session read in both places shows one
// number rather than two that nearly agree.
function fmtTokShort(t) {
  t = t || 0;
  if (t >= 1e9) return (t / 1e9).toFixed(1) + 'B';
  if (t >= 1e6) return (t / 1e6).toFixed(1) + 'M';
  if (t >= 1e3) return Math.round(t / 1e3) + 'k';
  return String(t);
}

// ── Markdown ───────────────────────────────────────────────────────────────
// The plugin uses marked; shipping a parser is not worth a dependency for the
// subset a Claude turn actually emits. Everything is escaped BEFORE any markup is
// introduced, so no path here can inject HTML from model output.
function md(src) {
  // unjoinTables comes from ccbb's SHARED_JS, when the host included it.
  if (typeof unjoinTables === 'function') src = unjoinTables(src);
  var lines = String(src == null ? '' : src).split('\\n');
  var SEP = /^\\s*\\|?\\s*:?-+:?\\s*(\\|\\s*:?-+:?\\s*)*\\|?\\s*$/;
  function cells(s) {
    s = s.trim().replace(/\\\\\\|/g, '\\0');
    if (s[0] === '|') s = s.slice(1);
    if (s[s.length - 1] === '|') s = s.slice(0, -1);
    return s.split('|').map(function (c) { return c.replace(/\\0/g, '|').trim(); });
  }
  var out = [], i = 0;
  function inline(s) {
    s = esc(s);
    s = s.replace(new RegExp(BT + '([^' + BT + ']+)' + BT, 'g'), '<code>$1</code>');
    s = s.replace(/\\*\\*([^*]+)\\*\\*/g, '<strong>$1</strong>');
    s = s.replace(/(^|[^*])\\*([^*\\n]+)\\*/g, '$1<em>$2</em>');
    s = s.replace(/\\[([^\\]]+)\\]\\((https?:[^)\\s]+)\\)/g,
      '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
    return s;
  }
  while (i < lines.length) {
    var l = lines[i];
    if (l.slice(0, 3) === BT3) {
      var lang = l.slice(3).trim(), buf = [];
      i++;
      while (i < lines.length && lines[i].slice(0, 3) !== BT3) { buf.push(lines[i]); i++; }
      i++;
      out.push('<pre><code data-lang="' + esc(lang) + '">' + esc(buf.join('\\n')) + '</code></pre>');
      continue;
    }
    var hm = /^(#{1,6})\\s+(.*)$/.exec(l);
    if (hm) { var lv = Math.min(6, hm[1].length + 2); out.push('<h' + lv + '>' + inline(hm[2]) + '</h' + lv + '>'); i++; continue; }
    if (/^\\s*([-*+]|\\d+\\.)\\s+/.test(l)) {
      var ord = /^\\s*\\d+\\./.test(l), items = [];
      while (i < lines.length && /^\\s*([-*+]|\\d+\\.)\\s+/.test(lines[i])) {
        items.push('<li>' + inline(lines[i].replace(/^\\s*([-*+]|\\d+\\.)\\s+/, '')) + '</li>');
        i++;
      }
      out.push((ord ? '<ol>' : '<ul>') + items.join('') + (ord ? '</ol>' : '</ul>'));
      continue;
    }
    if (l.indexOf('|') >= 0 && i + 1 < lines.length && SEP.test(lines[i + 1]) && lines[i + 1].indexOf('|') >= 0) {
      var head = cells(l), al = cells(lines[i + 1]).map(function (c) {
        var a = c[0] === ':', b = c[c.length - 1] === ':';
        return a && b ? 'center' : b ? 'right' : a ? 'left' : '';
      });
      var tr = function (cs, tag) {
        return '<tr>' + head.map(function (_, k) {
          return '<' + tag + (al[k] ? ' style="text-align:' + al[k] + '"' : '') + '>' + inline(cs[k] || '') + '</' + tag + '>';
        }).join('') + '</tr>';
      };
      var body = [];
      i += 2;
      while (i < lines.length && lines[i].trim() && lines[i].indexOf('|') >= 0) { body.push(tr(cells(lines[i]), 'td')); i++; }
      out.push('<table><thead>' + tr(head, 'th') + '</thead><tbody>' + body.join('') + '</tbody></table>');
      continue;
    }
    if (/^\\s*>\\s?/.test(l)) {
      var q = [];
      while (i < lines.length && /^\\s*>\\s?/.test(lines[i])) { q.push(lines[i].replace(/^\\s*>\\s?/, '')); i++; }
      out.push('<blockquote>' + inline(q.join('\\n')) + '</blockquote>');
      continue;
    }
    if (!l.trim()) { i++; continue; }
    var para = [];
    while (i < lines.length && lines[i].trim() && lines[i].slice(0, 3) !== BT3 &&
           !/^(#{1,6})\\s|^\\s*([-*+]|\\d+\\.)\\s|^\\s*>/.test(lines[i]) &&
           !(lines[i].indexOf('|') >= 0 && i + 1 < lines.length && SEP.test(lines[i + 1]) && lines[i + 1].indexOf('|') >= 0)) { para.push(lines[i]); i++; }
    out.push('<p>' + inline(para.join('\\n')) + '</p>');
  }
  // Escaped already; safeHtml (SHARED_JS) is the second gate every innerHTML site
  // shares, so a slip in the converter above cannot become markup on its own.
  return typeof safeHtml === 'function' ? safeHtml(out.join('')) : out.join('');
}

// ── Tool renderers ─────────────────────────────────────────────────────────
// Ported from nZ() in the extension's webview bundle (read at 2.1.245, re-read at
// 2.1.252 — identical). header() returns [name, secondary] the way the plugin
// splits toolNameText from toolNameTextSecondary; body() returns a node, or null
// to fall through to the generic IN/OUT renderer that the plugin's base class uses.
function row(label, node) {
  var r = el('div', 'row');
  r.appendChild(el('div', 'rowlabel', label));
  var c = el('div');
  c.appendChild(node);
  r.appendChild(c);
  return r;
}
function pre(text, cls) {
  var p = el('pre', cls || null);
  p.textContent = text;
  return p;
}
function diffNode(patch) {
  // structuredPatch, as the child sends it on tool_use_result for Edit/Write.
  var box = el('div', 'diff');
  (patch || []).forEach(function (h) {
    var oldN = h.oldStart || 1, newN = h.newStart || h.oldStart || 1;
    (h.lines || []).forEach(function (line) {
      var sign = line.charAt(0), body = line.slice(1);
      var d = el('div', sign === '+' ? 'add' : sign === '-' ? 'del' : null);
      var n = sign === '+' ? newN++ : sign === '-' ? oldN++ : (oldN++, newN++);
      d.appendChild(el('span', 'ln', String(n)));
      d.appendChild(document.createTextNode((sign === ' ' ? ' ' : sign) + body));
      box.appendChild(d);
    });
  });
  return box;
}
function outBlock(result, isError) {
  var t = txt(result);
  if (!t) return null;
  var p = pre(t);
  p.className = 'out';
  if (isError) p.style.color = 'var(--vscode-charts-red)';
  return p;
}

var REG = {
  // hidden: the plugin renders nothing for these at all.
  AgentOutputTool: { hidden: true },
  'Codex command': { header: function(i){return ['Command',firstLine(i.command)];}, body:function(i,result){var f=document.createDocumentFragment();f.appendChild(pre(i.command||''));if(result)f.appendChild(outBlock(result,false));return f;} },
  'Codex file changes': { header:function(i){return ['File changes',(i.changes||[]).map(function(c){return base(c.path);}).join(', ')];}, body:function(i,result){return pre(result||JSON.stringify(i,null,2));} },
  ToolSearch: { hidden: true, header: function (i) { return ['Search tools', i && i.query ? '"' + i.query + '"' : '"…"']; } },

  Artifact: { header: function (i) { return ['Artifact', i.file_path]; } },
  Bash: {
    // The description first — it is the one line written to say what the call is FOR —
    // and the command itself when there is none. Claude Code always has something here
    // (it titles the card Bash(<command>)); this used to fall back to an empty string,
    // so every Bash call the model described in no words at all was a card labelled
    // "Bash" and nothing else.
    header: function (i) { return ['Bash', i.description || firstLine(i.command)]; },
    body: function (i, result, meta, isError) {
      var f = document.createDocumentFragment();
      if (i.command) f.appendChild(row('$', pre(i.command)));
      var o = outBlock(result, isError);
      if (o) f.appendChild(row('', o));
      return f;
    },
  },
  PowerShell: { header: function (i) { return ['PowerShell', i.description || firstLine(i.command)]; } },
  // The subagent's report, sent back as a tool call: the Agent card's OUT and the
  // "Report from" line already carry it.
  SubagentHandback: { hidden: true },
  TaskOutput: { header: function (i) { return ['TaskOutput', i.task_id ? 'task: "' + i.task_id + '"' : '']; } },
  Agent: {
    // Task is aliased to Agent by the registry lookup, exactly as the plugin does.
    header: function (i) { return ['Agent:', i.description || i.subagent_type || firstLine(i.prompt)]; },
    body: function (i, result, meta, isError, blk) {
      var f = document.createDocumentFragment();
      if (i.prompt) f.appendChild(row('IN', pre(i.prompt)));
      // A backgrounded agent has no result yet — it reports back later as its own
      // user message. Say so rather than showing an empty card.
      var tk = blk && blk.task;
      if (meta && meta.isAsync) f.appendChild(row('', el('div', 'meta', 'Backgrounded agent' + (meta.agentId ? ' · ' + meta.agentId : '') +
        (tk && tk.status ? ' · ' + tk.status : '') + (tk && taskStats(tk) ? ' · ' + taskStats(tk) : ''))));
      if (tk && tk.status === 'running' && tk.activity) f.appendChild(row('NOW', el('div', 'meta', tk.activity + (tk.lastTool ? ' (' + tk.lastTool + ')' : ''))));
      if (tk && tk.result) { var rd = el('div', 'msg-body'); rd.innerHTML = md(tk.result); f.appendChild(row('OUT', rd)); return f; }
      var o = outBlock(result, isError);
      if (o) f.appendChild(row('OUT', o));
      return f;
    },
  },
  TaskCreate: { header: function (i) { return ['Task +', i.subject || '']; },
    body: function (i, result, meta) { return row('', el('div', 'meta', (meta && meta.task ? '#' + meta.task.id + ' ' : '') + (i.description || ''))); } },
  TaskUpdate: { header: function (i) { return ['Task #' + (i.taskId || '?'), taskUpdateText(i)]; },
    body: function (i) { return row('', pre(JSON.stringify(i, null, 2))); } },
  TaskGet: { header: function (i) { return ['Task #' + (i.taskId || '?'), 'get']; } },
  TaskList: { header: function () { return ['Tasks', 'list']; },
    body: function (i, result, meta) {
      if (!meta || !Array.isArray(meta.tasks)) return null;
      var ul = el('ul', 'todos');
      meta.tasks.forEach(function (t) {
        var li = el('li', t.status === 'completed' ? 'done' : t.status === 'in_progress' ? 'active' : null);
        li.textContent = todoGlyph(t.status) + ' #' + t.id + ' ' + (t.subject || '') + (t.blockedBy && t.blockedBy.length ? '  (blocked by ' + t.blockedBy.join(', ') + ')' : '');
        ul.appendChild(li);
      });
      return ul;
    } },
  TodoWrite: {
    header: function () { return ['Update Todos', '']; },
    body: function (i) {
      if (!i || !Array.isArray(i.todos)) return null;
      var ul = el('ul', 'todos');
      i.todos.forEach(function (t) {
        var st = t.status || 'pending';
        var li = el('li', st === 'completed' ? 'done' : st === 'in_progress' ? 'active' : null);
        li.textContent = (st === 'completed' ? '\\u2612 ' : st === 'in_progress' ? '\\u2192 ' : '\\u2610 ') +
          (st === 'in_progress' && t.activeForm ? t.activeForm : t.content || '');
        ul.appendChild(li);
      });
      return ul;
    },
  },
  Read: {
    header: function (i) {
      var extra = '';
      if (i.offset !== undefined && i.limit !== undefined) extra = ' (lines ' + (i.offset + 1) + '-' + (i.offset + i.limit) + ')';
      else if (i.offset !== undefined) extra = ' (from line ' + (i.offset + 1) + ')';
      return ['Read', base(i.file_path) + extra];
    },
    // The line count moved to the header (toolSummary), so the body is the FILE now.
    // It used to be the count and nothing else, which made opening a Read card show
    // you the one thing the collapsed card was already telling you.
    body: function (i, result, meta, isError) {
      return outBlock(result, isError);
    },
  },
  ReadCoalesced: { header: function (i) { return ['Read', base(i.file_path)]; } },
  Write: {
    header: function (i) { return ['Write', base(i.file_path)]; },
    body: function (i, result, meta, isError) {
      if (isError) return outBlock(result, true);
      if (meta && meta.structuredPatch && meta.structuredPatch.length) return diffNode(meta.structuredPatch);
      return i.content ? pre(i.content) : null;
    },
  },
  Edit: {
    header: function (i) { return ['Edit', base(i.file_path)]; },
    body: function (i, result, meta, isError) {
      if (isError) return outBlock(result, true);
      if (meta && meta.structuredPatch && meta.structuredPatch.length) return diffNode(meta.structuredPatch);
      // No patch on the wire: synthesise the two-sided view the plugin draws from
      // old_string/new_string so an edit is never a blank card.
      return diffNode([{ oldStart: 1, newStart: 1, lines:
        String(i.old_string || '').split('\\n').map(function (l) { return '-' + l; })
          .concat(String(i.new_string || '').split('\\n').map(function (l) { return '+' + l; })) }]);
    },
  },
  NotebookEdit: { header: function (i) { return ['NotebookEdit', base(i.notebook_path)]; } },
  Glob: { header: function (i) { return ['Glob', 'pattern: "' + (i.pattern || '') + '"']; } },
  Grep: {
    header: function (i) {
      var bits = [];
      if (i.path) bits.push('in ' + i.path);
      if (i.glob) bits.push('glob: ' + i.glob);
      if (i.type) bits.push('type: ' + i.type);
      return ['Grep', '"' + (i.pattern || '') + '"' + (bits.length ? ' (' + bits.join(', ') + ')' : '')];
    },
  },
  Search: { header: function (i) { return ['Search', 'pattern: "' + (i.pattern || '') + '"']; } },
  WebFetch: { header: function (i) { return ['Web Fetch', i.url || '']; } },
  WebSearch: { header: function (i) { return ['Web Search', i.query || '']; } },
  Skill: {
    header: function (i) { return [String(i.skill || '').replace(/^\\//, ''), ' skill']; },
    body: function () { return null; },
  },
  REPL: { header: function () { return ['REPL', '']; } },
  SandboxNetworkAccess: { header: function () { return ['Sandbox network access', '']; } },
  ExitPlanMode: {
    header: function (i) { return [i && i.plan ? 'Claude\\u2019s Plan' : 'Plan Mode', '']; },
    body: function (i) { var d = el('div', 'text'); d.innerHTML = md(i.plan || ''); return d; },
  },
  AskUserQuestion: { header: function () { return ['Question', '']; } },
};

var MCP = 'mcp__', CHROME = 'mcp__claude-in-chrome__';
var ACRONYM = { Github: 'GitHub', Pubmed: 'PubMed', Ai: 'AI' };
function humanize(s) {
  return String(s).split('_').map(function (w) {
    var t = w.charAt(0).toUpperCase() + w.slice(1).toLowerCase();
    return ACRONYM[t] || t;
  }).join(' ');
}
// The plugin picks the first present of these as an MCP call's secondary text.
var MCP_HINT = ['query', 'message', 'channel', 'repo', 'url', 'path', 'title', 'search', 'text'];
function mcpHint(input) {
  for (var k = 0; k < MCP_HINT.length; k++) {
    var v = input && input[MCP_HINT[k]];
    if (typeof v !== 'string' || !v) continue;
    if (MCP_HINT[k] === 'channel') return '#' + v;
    if (MCP_HINT[k] === 'url') { try { return new URL(v).hostname; } catch (e) { return v.slice(0, 30); } }
    return v.length > 40 ? v.slice(0, 40) + '\\u2026' : v;
  }
  return '';
}
// The fallback chain, in the plugin's order: named renderer (Task aliased to
// Agent), then chrome, then any MCP tool, then a generic card titled by name.
function rendererFor(name) {
  var key = name === 'Task' ? 'Agent' : name;
  if (REG[key]) return REG[key];
  if (String(name).indexOf(CHROME) === 0) {
    var t = String(name).slice(CHROME.length);
    return { header: function (i) { return ['Chrome [' + t + ']', mcpHint(i)]; } };
  }
  if (String(name).indexOf(MCP) === 0) {
    var rest = String(name).slice(MCP.length);
    var server = humanize(rest.split('__')[0] || '');
    var tool = rest.split('__').slice(1).join('__');
    return { header: function (i) { return [server + ' [' + tool + ']', mcpHint(i)]; } };
  }
  // Named by the tool and by whatever argument identifies the call. A bare tool name
  // says which tool ran and nothing about what it was asked to do, and half the cards in
  // a long session are tools with no renderer of their own.
  return { header: function (i) { return [name, mcpHint(i) || firstLine(i && (i.description || i.path || i.file_path || i.query || i.prompt))]; } };
}

// ── Store ──────────────────────────────────────────────────────────────────
// One reducer over the mux's event stream. The delta path is the one that has
// already broken once (it made the terminal client's prose vanish outright), so
// it is modelled explicitly rather than left to fall out of the render:
// content_block_deltas accumulate into a PROVISIONAL message keyed by the API
// message id, and the authoritative 'message' event REPLACES it — never appends
// beside it. Messages are keyed by the mux's own uuid, deltas reconcile on apiId,
// and an apiId that has already been finalized ignores any late delta.
var S = {
  seq: 0, info: {}, msgs: [], byId: {}, tools: {},
  stream: {}, final: {}, pending: {}, clients: [], notes: [],
  // Which collapsed cards the reader has opened, by tool/command id. Deliberately
  // NOT cleared by reset(): a snapshot replay rebuilds every node, and a card that
  // closed itself because the socket blinked would be the reconnect making itself
  // felt in the one place it should not.
  open: {}, cmds: [],
  // Which cards the reader has actually clicked. A card follows its RUN by default —
  // open while the tool works, shut once it lands, which is where the CLI's attention
  // is — and only stops following it once somebody says otherwise. Without this the
  // two rules fight: an expansion made mid-run would snap shut on the result.
  touched: {},
};
var nodes = {}, REV = 0;
// Agent lanes: per Agent tool id, the persistent element its card shows the agent's own
// messages in, the nodes painted into it, and whether the reader asked for all of them.
var lanes = {}, LANE_CAP = 30;
var historyStart = null, historyExpanded = false, historyFetching = false;
var following = true, scrollFrame = null, logObserver = null, gapObserver = null;
var historyHead = 5, historyTail = opts.historyTail || 25;
// The gap has two parts: messages this page holds but is not drawing, and messages the
// mux never sent (S.omitted — a windowed snapshot ships the head and the tail). Both sit
// right after the head, so one marker counts and loads them, local ones first.
function gapIndex(list) {
  if (S.omittedAfter) { var a = list.findIndex(function(m){return m.id === S.omittedAfter;}); if (a >= 0) return a + 1; }
  return Math.min(historyHead, list.length);
}
function historyWindow(list) {
  var at = gapIndex(list), from = at;
  if (!historyExpanded && list.length > at + historyTail) {
    from = list.findIndex(function(m){return m.id === historyStart;});
    if (from < 0) { from = Math.max(at, list.length - historyTail); historyStart = list[from].id; }
    if (from < at) from = at;
  }
  var hidden = from - at + (S.omitted || 0);
  if (hidden <= 0) return list;
  return list.slice(0, at).concat([{id:'ccbb:history-gap', _rev:hidden, historyGap:hidden}],list.slice(from));
}
function loadOlder(all) {
  var list = displayList(), at = gapIndex(list), from = list.findIndex(function(m){return m.id === historyStart;});
  if (!historyExpanded && from > at) {
    var log = Q('.mx-log'), oldHeight = log.scrollHeight, oldTop = log.scrollTop;
    following = false;
    from = all ? at : Math.max(at, from - 25);
    historyStart = list[from].id; historyExpanded = from === at;
    paintAll();
    log.scrollTop = oldTop + log.scrollHeight - oldHeight;
    if (!all) return;
  }
  if (!S.omitted || historyFetching) return;
  historyFetching = request({ op: 'history', after: S.omittedAfter, before: S.gapBefore, limit: all ? 1000000 : 25 });
}
// Paging and elided results ride the socket. A read-only history view has none, so it
// asks the URL its snapshot came from, which answers the same two shapes.
function request(o) {
  if (WS) {
    // Not open yet (or closing): say nothing was sent, so no flag is left set. A
    // card still open when the socket comes up is fetched by retryFetches().
    if (WS.readyState !== 1) return false;
    send(o); return true;
  }
  var url = opts.snapshot && opts.snapshot.historyUrl;
  if (!url) return false;
  var q = o.op === 'tool_result' ? 'tool=' + encodeURIComponent(o.toolUseId)
    : 'after=' + encodeURIComponent(o.after || '') + '&before=' + encodeURIComponent(o.before) + '&limit=' + o.limit;
  fetch(url + '?' + q).then(function (r) { return r.json(); }).then(function (m) {
    if (m.op === 'history') onHistory(m);
    else if (m.op === 'tool_result') onToolResult(m);
    else throw new Error(m.error || 'bad reply');
  }).catch(function (e) {
    if (o.op === 'history') historyFetching = false;
    else { var t = S.tools[o.toolUseId]; if (t) t.block.fetching = false; }
    note('could not load: ' + e.message);
  });
  return true;
}
// The mux's answer to loadOlder: the slice just above the gap, spliced in above the
// message the gap ended at, with the reading position held while the page grows.
function onHistory(m) {
  historyFetching = false;
  if (!m.before || m.before !== S.gapBefore || !S.byId[m.before]) return;
  var log = Q('.mx-log'), oldHeight = log.scrollHeight, oldTop = log.scrollTop;
  var add = (m.messages || []).filter(function (x) { return !S.byId[x.id]; });
  var at = S.msgs.indexOf(S.byId[m.before]);
  S.msgs.splice.apply(S.msgs, [at, 0].concat(add));
  add.forEach(function (x) { S.byId[x.id] = x; indexTools(x); bump(x); });
  S.omitted = m.remaining || 0;
  if (add.length) { S.gapBefore = add[0].id; if (!historyExpanded) historyStart = add[0].id; }
  following = false;
  if (ON_HISTORY) ON_HISTORY();
  paintAll();
  log.scrollTop = oldTop + log.scrollHeight - oldHeight;
}
// An elided tool result, fetched because its card was opened.
function onToolResult(m) {
  var t = S.tools[m.toolUseId];
  if (!t || !t.block.elided) return;
  t.block.fetching = false;
  if (m.missing) t.block.elided.missing = true;
  else { t.block.result = m.result; t.block.resultMeta = m.meta; delete t.block.elided; }
  bump(t.msg);
  paintAll();
}
function historyGapNode(m) {
  var gap = el('div', 'hist-gap');
  gap.innerHTML = '<span>'+m.historyGap+' earlier messages</span> <button>Show '+Math.min(25,m.historyGap)+' more</button> <button>Show all</button>';
  var buttons = gap.querySelectorAll('button');
  buttons[0].onclick = function(){loadOlder(false);};
  buttons[1].onclick = function(){loadOlder(true);};
  if (gapObserver) gapObserver.observe(gap);
  return gap;
}
function pinBottom() {
  if (dead || !following || scrollFrame != null) return;
  scrollFrame = requestAnimationFrame(function(){scrollFrame=null;if(!dead && following)scrollDown();});
}


function bump(m) { m._rev = ++REV; }
function indexTools(m) {
  (m.blocks || []).forEach(function (b) {
    if (b.type === 'tool_use') S.tools[b.id] = { block: b, msg: m };
  });
}
function upsert(m) {
  if (S.byId[m.id]) {
    var at = S.msgs.indexOf(S.byId[m.id]);
    S.msgs[at] = m;
  } else S.msgs.push(m);
  S.byId[m.id] = m;
  indexTools(m);
  bump(m);
}
function provisional(apiId, parent) {
  if (!S.stream[apiId]) {
    S.stream[apiId] = { id: 'stream:' + apiId, apiId: apiId, role: 'assistant',
      parentToolUseId: parent || null, blocks: [], provisional: true };
    bump(S.stream[apiId]);
  }
  return S.stream[apiId];
}

// Streamed entries only live until their real message lands. One that never does — an
// interrupt mid-reply, a tool_pending for an id that already finished — used to sit
// after every message forever, and a // command anchored to it sank below every later
// turn with it. A finished turn is proof nothing is still streaming.
function clearStream() {
  for (var k in S.stream) S.final[k] = 1;
  S.stream = {};
}

function reset(snap) {
  S.seq = snap.seq || 0;
  // Whose count that seq is. Sent back on the next reconnect so the mux can tell a
  // resume that continues THIS session process from one that would splice a new
  // process's events onto a dead one's transcript.
  S.epoch = snap.epoch || null;
  S.info = snap.state || {};
  if (ON_STATS && S.info.stats) ON_STATS(S.info.stats);
  // Attaching to a session that is already working: the spinner starts from the mux's
  // own turn clock, not from the moment this page opened.
  setBusy(S.info.status === 'busy');
  if (S.info.turnStartedAt) turnStart = S.info.turnStartedAt;
  // Attaching to a session that already ended: no status event will say so.
  if (!opts.snapshot && S.info.status === 'exited' && ON_ENDED) {
    var ended = ON_ENDED; ON_ENDED = null; setTimeout(ended, 0);
  }
  S.msgs = []; S.byId = {}; S.tools = {}; S.stream = {}; S.final = {};
  S.todos = snap.todos || null;
  (snap.messages || []).forEach(function (m) { upsert(m); });
  S.omitted = snap.omitted || 0; S.omittedAfter = S.omitted ? snap.omittedAfter : null; S.gapBefore = null;
  if (S.omitted) {
    var ga = S.msgs.indexOf(S.byId[S.omittedAfter]);
    if (snap.gapBefore && S.byId[snap.gapBefore]) S.gapBefore = snap.gapBefore;
    else if (ga >= 0 && S.msgs[ga + 1]) S.gapBefore = S.msgs[ga + 1].id; else S.omitted = 0;
  }
  historyFetching = false;
  S.pending = {};
  (snap.pending || []).forEach(function (p) { S.pending[p.requestId] = p; });
  S.clients = snap.clients || [];
  nodes = {}; lanes = {};
  if (gapObserver) gapObserver.disconnect();
  Q('.mx-log').firstChild.innerHTML = '';
  // The transcript IS the prompt history, so ↑ reaches past this page's own turns to
  // whatever was sent before it existed. Re-seeded on every snapshot rather than
  // appended to, because a snapshot is the authority on what the session contains.
  if (ON_HISTORY) ON_HISTORY();
  paintAll();
  // A snapshot can carry cards that were opened before this client existed. The
  // whole point of the mux's pending list is that a late joiner can answer a
  // request it never saw arrive, so painting the transcript without also painting
  // the cards silently drops the feature.
  paintCards();
  // A dead session's snapshot carries why it died; the live stderr events that said so
  // went out before this page attached. Skipped if a reconnect already noted it.
  (snap.stderr || []).slice(-5).forEach(function (t) {
    t = String(t || '').trim();
    if (t && !S.notes.some(function (n) { return n.text === t; })) note(t);
  });
}

function apply(ev) {
  if (ev.seq) S.seq = ev.seq;
  switch (ev.kind) {
    case 'init':
      S.info = ev.state || S.info;
      return paintChrome();

    case 'message': {
      var m = ev.message;
      // A rewrite of a message in the part of history this page was never sent. Pushing
      // it would surface an old turn at the bottom; the page that holds it will carry it.
      if (ev.replaced && !S.byId[m.id] && S.omitted) return;
      if (m.apiId) { S.final[m.apiId] = 1; delete S.stream[m.apiId]; }
      upsert(m);
      return paintAll();
    }

    case 'delta': {
      var id = ev.messageId;
      if (!id || S.final[id]) return;             // the real message already landed
      var p = provisional(id, ev.parentToolUseId);
      var type = ev.deltaKind === 'thinking' ? 'thinking' : ev.deltaKind === 'input' ? 'input' : 'text';
      var b = p.blocks[ev.index];
      if (!b || b.type !== type) { b = { type: type, text: '' }; p.blocks[ev.index] = b; }
      b.text += ev.text;
      bump(p);
      return paintAll();
    }

    case 'tool_pending': {
      if (!ev.messageId || S.final[ev.messageId]) return;
      var pm = provisional(ev.messageId, ev.parentToolUseId);
      if (!pm.blocks.some(function (x) { return x && x.id === ev.id; }))
        pm.blocks.push({ type: 'tool_use', id: ev.id, name: ev.name, input: {}, status: 'running' });
      bump(pm);
      return paintAll();
    }

    case 'tool_start':
      return;                                     // the message event already carried the block

    // An agent's (or background task's) live state: activity line, counters, status,
    // and finally its report. Lives on the block like everything else a card shows.
    case 'task_update': {
      var tk = S.tools[ev.toolUseId];
      if (!tk) return;
      tk.block.task = ev.task;
      bump(tk.msg);
      return paintAll();
    }
    case 'todos':
      S.todos = ev.todos || null;
      return paintDock();

    // The only word the child gives while a tool is actually RUNNING — there is no
    // stdout on the wire until the result lands. What it buys is the difference
    // between "queued" and "executing", which was three seconds in the probe and
    // used to look exactly like a hung session.
    case 'tool_run': {
      var tr = S.tools[ev.toolUseId];
      if (!tr) return;
      // 'started' is the clock's zero. It used to be cleared again on 'finished',
      // which threw away the only start time there is — a finished card could never
      // say how long it took, which is the one thing .tool-time exists to show.
      if (ev.phase === 'started') { tr.block.runAt = Date.now(); tr.block.runDesc = ev.description || ''; }
      else {
        // A BACKGROUNDED tool answered its tool_result the moment it was launched and
        // has been settled for minutes; its notification is not the end of a call that
        // was still open. Stamping endAt again turned a 200ms Bash into "312.0s" —
        // .tool-time measures the call, and the call ended when the result landed.
        if (tr.block.status === 'running') { tr.block.endAt = Date.now(); tr.block.runDesc = ev.description || ''; }
        // What the background run finally did, which is the outcome the card should
        // show in place of the "done" it earned by launching successfully.
        else tr.block.bg = { status: ev.status || 'completed', description: ev.description || '' };
      }
      bump(tr.msg);
      return paintAll();
    }

    case 'tool_end': {
      var t = S.tools[ev.toolUseId];
      if (!t) return;
      t.block.status = ev.status;
      t.block.endAt = t.block.endAt || Date.now();
      t.block.result = ev.result;
      t.block.resultMeta = ev.meta;
      delete t.block.elided;
      bump(t.msg);
      return paintAll();
    }

    case 'request':
      S.pending[ev.requestId] = { requestId: ev.requestId, requestKind: ev.requestKind, payload: ev.payload };
      return paintCards();

    case 'request_resolved':
      delete S.pending[ev.requestId];
      note((ev.by || 'someone') + ' answered: ' + (ev.decision || 'done'));
      return paintCards();

    case 'request_cancelled':
      delete S.pending[ev.requestId];
      note('request withdrawn');
      return paintCards();

    case 'status':
      // The mux normalizes this to busy/idle and names what the session is DOING
      // separately — 'requesting' for a turn, 'compacting' for a compaction. The word
      // used to land in status itself, where 'compacting' matched neither branch: no
      // spinner, no dot, no sign the session was working at all.
      S.info.status = ev.status;
      S.info.activity = ev.activity || null;
      S.info.turnStartedAt = ev.turnStartedAt || null;
      if (ev.exit) S.info.exit = ev.exit;
      if (ev.status === 'exited' && ON_ENDED) { var ended = ON_ENDED; ON_ENDED = null; setTimeout(ended, 0); }
      setBusy(S.info.status === 'busy');
      if (S.info.status !== 'busy' && Object.keys(S.stream).length) { clearStream(); return paintAll(); }
      return paintChrome();

    // A compaction that ended. Success is visible on its own (the context figure in the
    // footer drops); a failure said nothing anywhere, which is how a compaction aborted
    // one second in looked exactly like one that never started.
    case 'compact_done':
      if (ev.result !== 'success') {
        S.msgs.push(noticeEntry('Compaction ' + (ev.result || 'failed') +
          (ev.error ? ' \u2014 ' + ev.error : ''), true));
        paintAll();
      }
      return;

    // The counter the CLI prints beside its spinner. The mux coalesces the child's
    // events down to a few a second before any of this is reached.
    // The main agent's last response, timed off the stream: time to first token and the
    // decode rate after it. Subagents' are on the wire too but would make the figure jump.
    case 'gen':
      if (ev.parentToolUseId) return;
      S.info.lastResultAt = Date.parse(ev.ts) || Date.now();
      return paintChrome();

    case 'thinking_tokens':
      S.info.outTokens = ev.tokens || 0;
      return paintBusy();

    case 'result': {
      if (Object.keys(S.stream).length) { clearStream(); paintAll(); }
      S.info.status = 'idle';
      S.info.activity = null;
      setBusy(false);
      // ev.live: the mux already moved cost, turns and context response by response
      // (its 'stats' events), so adding the turn's totals here would count it twice.
      if (!ev.live && ev.costUsd) S.info.cost = (S.info.cost || 0) + ev.costUsd;
      // Context is what the last API call actually carried. The peak is kept because a
      // /compact drops the current figure and the number you want then is what it was.
      var u = ev.usage || {};
      var ctx = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
      if (!ev.live && ctx) {
        S.info.contextTokens = ctx;
        S.info.contextPeak = Math.max(S.info.contextPeak || 0, ctx);
      }
      if (!ev.live) S.info.turns = (S.info.turns || 0) + 1;
      S.info.lastResultAt = Date.parse(ev.ts) || Date.now();
      if (ev.isError && ev.result) note('error: ' + txt(ev.result));
      return paintChrome();
    }

    // The event is {permissionMode, by} — NOT {mode}. Reading ev.mode left the
    // selector on 'default' after a plan accept, which looks exactly like the
    // accept not having taken.
    // The transcript's own numbers, recomputed by the mux after each turn. They REPLACE
    // the provisional ones above rather than adding to them — same source as ccbb's
    // session page, so the footer here and the header block there agree.
    case 'stats': {
      S.info.stats = ev.stats || S.info.stats;
      ['title', 'cost', 'tokens', 'turns', 'subTurns', 'contextTokens', 'contextPeak',
       'contextMax', 'contextPostCompact'].forEach(function (k) {
        if (ev[k] != null) S.info[k] = ev[k];
      });
      if (ON_STATS && ev.stats) ON_STATS(S.info.stats);
      return paintChrome();
    }
    case 'mode':   S.info.permissionMode = ev.permissionMode; return paintChrome();
    case 'model':  S.info.model = ev.model; return paintChrome();
    case 'compact_at': S.info.compactAt = ev.compactAt; S.info.compactSource = ev.source; return paintChrome();
    case 'commands': S.info.commands = ev.commands || []; return;
    case 'submitted':
      if (!ev.accepted) note('submission refused — the child is not accepting input');
      return;
    // In the transcript, not only in the status line's transient note: an interrupt is
    // what ends a turn or aborts a compaction, and a 20-second note at the far right of
    // a footer is not where you look for the reason something stopped.
    case 'interrupted':
      note('interrupted by ' + (ev.by || 'someone'));
      S.msgs.push(noticeEntry('Interrupted by ' + (ev.by || 'someone'), true));
      clearStream();
      return paintAll();
    case 'auth':
      // A credential refresh mid-turn is indistinguishable from a hang unless the
      // UI says so — the reason the mux forwards auth_status at all.
      S.info.auth = ev.body;
      return paintChrome();
    case 'retry':  note('retrying the API call'); return paintChrome();
    case 'rate_limit':
      // Sent every turn on a plan, mostly with status "allowed": the windows are news, the
      // note only when a limit actually bit.
      // Stamped with the server's time: it is compared with SUB.fetchedAt, also the server's.
      if (ev.windows && (ev.windows.fiveHour || ev.windows.sevenDay)) {
        S.info.planWindows = ev.windows;
        S.info.planWindowsAt = ev.at || Date.parse(ev.ts) || Date.now();
      }
      if (ev.info && ev.info.status === 'rejected') note('rate limited', true);
      return paintChrome();
    case 'stderr': note(String(ev.text || '').trim()); return;
    case 'hook': case 'goal': case 'autocompact': case 'system': case 'unknown': case 'turn_start':
      return;
    default: return;
  }
}

// pinned means the note outranks whatever transient thing happened after it. Only rate
// limiting qualifies: it is the one note that explains a session sitting still, and it
// was being pushed out of the line by the retry message it causes.
function note(text, pinned) {
  if (!text) return;
  S.notes.push({ text: text, at: Date.now(), pinned: !!pinned });
  if (S.notes.length > 5) S.notes.shift();
  paintChrome();
}

// ── Rendering ──────────────────────────────────────────────────────────────
function toolNode(b) {
  var r = rendererFor(b.name);
  if (r.hidden) return null;
  var input = b.input || {};
  var head = (r.header || function () { return [b.name, '']; })(input);
  var isError = b.status === 'error';

  // ccbb-web.js's card: .tool-card > .tool-hdr + .tool-body, toggled by its own
  // toggleTool(). Collapsed by default — a turn that reads twenty files used to open
  // twenty cards and bury the prose between them; what a reader wants at a glance is
  // WHICH tools ran and how they went, with the body one click away. Which ones are
  // open is remembered per tool id, because a card is rebuilt when its result lands
  // and an expansion made while waiting would otherwise snap shut as it filled.
  // .hist goes on the CARD, not on the message around it: ccbb dims a seeded turn with
  // '.msg.hist .msg-body, .tool-card.hist' — the card is named on its own, so a class
  // left on the wrapper dims the prose and leaves the cards at full strength.
  var d = el('div', 'tool-card' + (b.hist ? ' hist' : ''));
  d.dataset.tid = b.id;                          // refold() matches old card to new by this
  var hdr = el('div', 'tool-hdr');
  var tw = el('span', 'tool-toggle');
  tw.innerHTML = '&#9654;';
  hdr.appendChild(tw);
  hdr.appendChild(el('span', 'tool-name', head[0]));
  // While the tool RUNS the child's own one-line description of the run is the most
  // informative thing there is about it (the tool_use input is what the model asked
  // for; runDesc is what is actually happening), so it takes the secondary slot and
  // the argument stands down. It used to sit in a RUN row inside the body, where a
  // collapsed card hid it exactly while it mattered.
  var sec = (b.status === 'running' && b.runDesc) ? b.runDesc : head[1];
  if (b.task && b.task.type && /^(Agent|Task)$/.test(b.name)) hdr.querySelector('.tool-name').textContent = b.task.type;
  if (sec) hdr.appendChild(el('span', 'secondary', sec));
  var meta = el('div', 'tool-meta');
  // What the call actually did, on the header, the way the CLI writes it under a
  // finished tool ("Read 12 lines", "+18 -4", "3 matches"). A collapsed card said only
  // that something had finished; the outcome was a click away for every one of them.
  var sum = toolSummary(b, input, isError);
  if (sum) meta.appendChild(el('span', 'tool-sum' + (isError ? ' err' : ''), sum));
  var ela = (b.task && taskStats(b.task)) || elapsed(b);
  if (ela) meta.appendChild(el('span', 'tool-time', ela));
  // The word, not just the pill's tint: a colour alone is invisible to a reader who
  // cannot separate the hues, and "running" is the state somebody is waiting on.
  // "background" is a fourth state, not a shade of done: the call succeeded, the WORK
  // has not finished, and until its task_notification lands there is nothing to report.
  // Once it does, the card takes the background run's outcome rather than the launch's.
  var st = b.status === 'running' ? 'running' : isError ? 'error' : 'done';
  if (isBackgrounded(b)) {
    st = !b.bg ? 'background'
      : (b.bg.status === 'failed' || b.bg.status === 'error') ? 'error' : 'done';
  }
  if (isAgentTask(b)) st = taskState(b.task) || st;
  meta.appendChild(el('span', 'tool-status ' + st, st));
  hdr.appendChild(meta);
  hdr.addEventListener('click', function () {
    toggleTool(hdr);
    S.open[b.id] = body.classList.contains('open');
    S.touched[b.id] = true;
    if (S.open[b.id]) fetchResult(b);
  });
  d.appendChild(hdr);

  var body = el('div', 'tool-body');
  // A windowed snapshot leaves big results behind; the card fetches its own on opening.
  var made = b.elided ? el('div', 'meta', b.elided.missing ? '(output no longer held)' : 'loading…')
    : r.body ? r.body(input, b.result, b.resultMeta, isError, b) : null;
  if (made) body.appendChild(made);
  else {
    // The plugin's base renderer: the input as pretty JSON, then the output.
    if (Object.keys(input).length) body.appendChild(row('IN', pre(JSON.stringify(input, null, 2))));
    var o = outBlock(b.result, isError);
    if (o) body.appendChild(row('OUT', o));
  }
  // Always appended, even empty: toggleTool() reaches the body through the header's
  // nextElementSibling, and a card without one is a header that cannot open.
  if (!body.firstChild) body.appendChild(el('div', 'meta', b.status === 'running' ? 'running\u2026' : '(no output)'));
  if (isAgentCall(b)) body.appendChild(laneEl(b.id));
  d.appendChild(body);
  // Open while it runs, shut when it lands — unless the reader has taken the card over.
  // A backgrounded agent's call lands at once; its card stays open while the agent works.
  var open = S.touched[b.id] ? !!S.open[b.id] : b.status === 'running' || (isAgentTask(b) && b.task.status === 'running');
  if (open) { body.classList.add('open'); tw.innerHTML = '&#9660;'; fetchResult(b); }
  return d;
}
// A socket that dropped took its unanswered requests with it. Clear their flags, and
// once it is back re-ask for the results of cards the reader still has open.
function dropFetches() {
  historyFetching = false;
  for (var k in S.tools) S.tools[k].block.fetching = false;
}
function retryFetches() {
  for (var k in S.tools) { var b = S.tools[k].block; if (b.elided && S.open[b.id]) fetchResult(b); }
}
function fetchResult(b) {
  if (!b.elided || b.elided.missing || b.fetching) return;
  b.fetching = request({ op: 'tool_result', toolUseId: b.id });
}

// The line the CLI prints under a settled tool call. Per-renderer where the tool has a
// natural unit (lines read, hunks written, matches found) and the result's own first
// line otherwise, which is what the CLI falls back to as well. Nothing while it runs:
// the status pill already says running, and a summary of a result that does not exist
// yet would only be a guess.
var SUM_MAX = 60;
function clip(s) {
  s = String(s == null ? '' : s).replace(/\\s+/g, ' ').trim();
  return s.length > SUM_MAX ? s.slice(0, SUM_MAX - 1) + '\u2026' : s;
}
function firstLine(v) {
  var t = txt(v).split('\\n');
  for (var i = 0; i < t.length; i++) if (t[i].trim()) return clip(t[i]);
  return '';
}
function countLines(v) {
  return txt(v).split('\\n').filter(function (x) { return x.trim(); }).length;
}
// Launched, not finished. Two carriers say so: an async agent's own result metadata,
// and the sentence a backgrounded Bash answers with. DERIVED rather than stamped on the
// block when the result lands, because a client that attaches later is handed the mux's
// normalized messages and never sees that moment — the two must read the same block the
// same way or a reattach quietly changes what the card says.
function isBackgrounded(b) {
  return !!(b.resultMeta && b.resultMeta.isAsync) || !!(b.elided && b.elided.background) ||
    /^Command running in background/.test(txt(b.result));
}
function toolSummary(b, input, isError) {
  if (b.status === 'running') return '';
  // A backgrounded call's summary is the news it eventually sent back, not the
  // "Command running in background with ID: bzxsnq2zc" it answered with at launch.
  if (isAgentTask(b) && b.task.status === 'running') return clip(taskActivity(b) || 'running\u2026');
  if (b.task && b.task.result) return clip(firstLine(b.task.result));
  if (isBackgrounded(b)) return b.bg ? clip(b.bg.description) : 'running in background\u2026';
  if (b.elided) return elidedSummary(b, input, isError);
  if (isError) return firstLine(b.result) || 'failed';
  var meta = b.resultMeta || {};
  var name = b.name === 'Task' ? 'Agent' : b.name;
  switch (name) {
    case 'Read': {
      var n = meta.file && meta.file.numLines != null ? meta.file.numLines : countLines(b.result);
      return n + ' line' + (n === 1 ? '' : 's');
    }
    case 'Write': case 'Edit': case 'NotebookEdit': {
      var add = 0, del = 0;
      (meta.structuredPatch || []).forEach(function (h) {
        (h.lines || []).forEach(function (l) {
          if (l.charAt(0) === '+') add++; else if (l.charAt(0) === '-') del++;
        });
      });
      if (add || del) return '+' + add + ' \u2212' + del;
      return name === 'Write' ? countLines(input.content) + ' lines' : '';
    }
    case 'Grep': case 'Search': {
      // The tool answers in one of three shapes depending on output_mode; counting the
      // non-empty lines is the one reading that is right for all of them.
      var t = txt(b.result);
      if (/^No (matches|files) found/i.test(t.trim())) return 'no matches';
      var n = countLines(t);
      return n + ' match' + (n === 1 ? '' : 'es');
    }
    case 'Glob': {
      var t2 = txt(b.result);
      if (/^No files found/i.test(t2.trim())) return 'no files';
      var g = countLines(t2);
      return g + ' path' + (g === 1 ? '' : 's');
    }
    case 'TodoWrite': {
      var todos = input.todos || [];
      var done = todos.filter(function (t3) { return t3.status === 'completed'; }).length;
      return done + '/' + todos.length + ' done';
    }
    // A shell command's output is not a summary of itself. One line is worth showing —
    // that is the whole answer — but the first line of forty is a fragment ("PID STARTED
    // ELAPSED CMD", "{", "8"), which is worse than saying how much there is.
    case 'Bash': case 'PowerShell': {
      var n2 = countLines(b.result);
      return n2 <= 1 ? firstLine(b.result) : n2 + ' lines';
    }
    // These render their whole point in the body; a one-line echo of it on the header
    // would be the same words twice.
    case 'TaskCreate': return meta.task ? '#' + meta.task.id : '';
    case 'SubagentHandback': return meta.success === false ? firstLine(b.result) : 'delivered';
    case 'ExitPlanMode': case 'AskUserQuestion': case 'Skill': case 'TaskUpdate': case 'TaskGet': return '';
    default: return firstLine(b.result);
  }
}

// toolSummary for a card whose result the mux held back: the same lines, read off the
// counts it sent in place of the result.
function elidedSummary(b, input, isError) {
  var e = b.elided, name = b.name === 'Task' ? 'Agent' : b.name;
  if (isError) return clip(e.first) || 'failed';
  switch (name) {
    case 'Read': {
      var n = b.resultMeta && b.resultMeta.file && b.resultMeta.file.numLines != null ? b.resultMeta.file.numLines : e.lines;
      return n + ' line' + (n === 1 ? '' : 's');
    }
    case 'Write': case 'Edit': case 'NotebookEdit':
      if (e.add || e.del) return '+' + e.add + ' −' + e.del;
      return name === 'Write' ? countLines(input.content) + ' lines' : '';
    case 'Grep': case 'Search': return e.lines + ' match' + (e.lines === 1 ? '' : 'es');
    case 'Glob': return e.lines + ' path' + (e.lines === 1 ? '' : 's');
    case 'Bash': case 'PowerShell': return e.lines <= 1 ? clip(e.first) : e.lines + ' lines';
    case 'ExitPlanMode': case 'AskUserQuestion': case 'Skill': case 'TaskUpdate': case 'TaskGet': return '';
    default: return clip(e.first);
  }
}

// How long the tool took, for .tool-time. Only the child's task_started /
// task_notification pair can say — a tool_use block is written when the model asks,
// which in the probe was three seconds before execution began — so a card whose run
// was never announced (a seeded history entry, say) simply has no time to show.
function elapsed(b) {
  if (b.status === 'running') return b.runAt ? Math.max(0, Math.round((Date.now() - b.runAt) / 1000)) + 's' : '';
  if (!b.runAt || !b.endAt || b.endAt <= b.runAt) return '';
  var ms = b.endAt - b.runAt;
  return ms < 1000 ? ms + 'ms' : (ms / 1000).toFixed(1) + 's';
}

// Backgrounded work — an agent, or a shell command started with run_in_background —
// reports back as an ordinary user message carrying the whole <task-notification>
// envelope. Rendering it verbatim leaks harness plumbing into the transcript, which is
// the leak the terminal client had to fix too.
//
// It is drawn the way the CLI draws it: the bullet, then the summary, at the size of
// everything else in the transcript. It used to be a .meta line — 12px, grey, no
// spacing, wedged under the card above it — which reads as a footnote, and a background
// command reporting that it FAILED is not a footnote. The envelope's <status> says which
// way it went, and the bullet carries that.
// Elapsed time is TRUNCATED, not rounded — 18625ms reads 18s.
function taskNotice(text) {
  var grab = function (re) { var m = re.exec(text); return m ? m[1] : null; };
  var summary = (grab(/<summary>([\\s\\S]*?)<\\/summary>/) || 'Task finished').trim();
  var ms = Number(grab(/<duration_ms>(\\d+)<\\/duration_ms>/) || 0);
  var status = (grab(/<status>([\\s\\S]*?)<\\/status>/) || '').trim();
  var bad = status === 'failed' || status === 'error' || /failed/.test(summary);
  var d = el('div', 'task-note' + (bad ? ' err' : ''));
  d.appendChild(el('span', 'bul', '⏺'));
  var body = el('span', 'note-text', summary);
  if (ms) body.appendChild(el('span', 'dur', ' · ' + Math.floor(ms / 1000) + 's'));
  d.appendChild(body);
  return d;
}
// An agent, or anything that runs on in the background: the tasks worth a live line.
function isAgentTask(b) {
  return !!(b.task && b.task.status && (b.task.taskType === 'local_agent' || b.task.background || isBackgrounded(b)));
}
// The live activity line, unless it only repeats the call's own description (a
// background shell's progress events carry nothing else).
function taskActivity(b) {
  var a = b.task && b.task.activity, d = b.input && b.input.description;
  return a && a !== d ? a : '';
}
function taskState(t) {
  return t.status === 'running' ? 'running' : t.status === 'completed' ? 'done'
    : /^(failed|error|killed|stopped|interrupted)$/.test(t.status) ? 'error' : null;
}
function fmtDur(ms) {
  var s = Math.round((ms || 0) / 1000);
  return s < 60 ? s + 's' : s < 3600 ? Math.floor(s / 60) + 'm' + (s % 60 ? ' ' + (s % 60) + 's' : '') : Math.floor(s / 3600) + 'h ' + Math.floor(s % 3600 / 60) + 'm';
}
function taskStats(t) {
  var bits = [];
  if (t.tokens) bits.push(fmtTokShort(t.tokens) + ' tok');
  if (t.toolUses) bits.push(t.toolUses + ' tool' + (t.toolUses === 1 ? '' : 's'));
  var ms = t.status === 'running' && t.startedAt ? Date.now() - t.startedAt : t.durationMs;
  if (ms) bits.push(fmtDur(ms));
  return bits.join(' \u00b7 ');
}
function todoGlyph(st) {
  return st === 'completed' ? '\u2612' : st === 'in_progress' ? '\u2192' : st === 'cancelled' ? '\u2715' : '\u2610';
}
function taskUpdateText(i) {
  var b = [];
  if (i.status) b.push(i.status);
  if (i.subject) b.push('"' + i.subject + '"');
  if (i.owner) b.push('owner ' + i.owner);
  if (i.addBlockedBy) b.push('blocked by ' + i.addBlockedBy.join(', '));
  if (i.addBlocks) b.push('blocks ' + i.addBlocks.join(', '));
  return b.join(' \u00b7 ');
}
// A subagent's report, delivered as a synthetic user turn: one line naming the agent,
// the report folded behind a click (it is also on the agent's own card).
function handbackNode(h) {
  var blk = h.toolUseId && S.tools[h.toolUseId] ? S.tools[h.toolUseId].block : null;
  var who = (blk && blk.input && (blk.input.description || blk.input.subagent_type)) || h.name || h.from || 'agent';
  var d = el('div', 'task-note handback');
  d.appendChild(el('span', 'bul', '\u21a9'));
  var t = el('span', 'note-text', 'Report from ' + who + (h.text ? ': ' + clip(firstLine(h.text)) : ''));
  d.appendChild(t);
  var body = el('div', 'hb-body msg-body');
  body.innerHTML = md(h.text || '');
  d.appendChild(body);
  d.addEventListener('click', function (e) { if (!body.contains(e.target)) d.classList.toggle('open'); });
  return d;
}

// The dock: running agents and the todo list. Rebuilt only when what it shows changes.
var dockKey = '', dockTimer = null, dockFold = {};
try { dockFold = JSON.parse(localStorage.getItem('ccbb.dockFold') || '{}') || {}; } catch (e) {}
function runningAgents() {
  var out = [];
  Object.keys(S.tools).forEach(function (id) {
    var b = S.tools[id].block;
    if (isAgentTask(b) && b.task.status === 'running') out.push(b);
  });
  return out.sort(function (a, b) { return (a.task.startedAt || 0) - (b.task.startedAt || 0); });
}
function paintDock() {
  var dock = Q('.mx-dock');
  if (!dock) return;
  var agents = runningAgents();
  var todos = S.todos && S.todos.items ? S.todos.items : [];
  // The agents' running stats tick every second: patched in place below, not a rebuild.
  var key = JSON.stringify([dockFold, agents.map(function (b) { return [b.id, b.task.activity]; }),
    todos.map(function (t) { return [t.id, t.text, t.status, t.activeForm, t.owner, t.blockedBy, t.description]; }),
    S.todos && [S.todos.editable, S.todos.pending, S.todos.explanation], !!WS]);
  if (agents.length && !dockTimer) dockTimer = setInterval(function () { if (!document.hidden) paintDock(); }, 1000);
  if (!agents.length && dockTimer) { clearInterval(dockTimer); dockTimer = null; }
  // An item being renamed holds the dock still; the add box rides along (below).
  if (key === dockKey || (dockEditing && !dockEditing.add)) {
    // The card's current block, not the one the row was built from: a replaced message
    // brings new block objects.
    Array.prototype.forEach.call(dock.querySelectorAll('.dk-row.agent'), function (r) {
      var cur = S.tools[r._id] && S.tools[r._id].block;
      if (cur && cur.task) r.querySelector('.s').textContent = taskStats(cur.task);
    });
    return;
  }
  var carry = dockEditing && dockEditing.add ? dockEditing : null;
  var hadFocus = !!carry && document.activeElement === carry.inp;
  if (carry) carry.moving = true;
  dockKey = key;
  dock.hidden = !agents.length && !todos.length && !(WS && S.todos && S.todos.editable);
  dock.innerHTML = '';
  function section(name, label, rows, tail, btn) {
    var h = el('div', 'dk-h');
    h.innerHTML = (dockFold[name] ? '&#9656; ' : '&#9662; ') + label;
    if (tail) h.appendChild(document.createTextNode(tail));
    if (btn) h.insertBefore(btn, h.firstChild);
    h.onclick = function () {
      dockFold[name] = !dockFold[name];
      try { localStorage.setItem('ccbb.dockFold', JSON.stringify(dockFold)); } catch (e) {}
      paintDock();
    };
    dock.appendChild(h);
    if (!dockFold[name]) rows.forEach(function (r) { dock.appendChild(r); });
  }
  var nAgents = agents.filter(function (b) { return b.task.taskType === 'local_agent'; }).length;
  var nOther = agents.length - nAgents;
  if (agents.length) section('agents', [nAgents && '<b>' + nAgents + '</b> agent' + (nAgents === 1 ? '' : 's'),
    nOther && '<b>' + nOther + '</b> background task' + (nOther === 1 ? '' : 's')].filter(Boolean).join(', ') + ' running',
    agents.map(function (b) {
      var r = el('div', 'dk-row agent');
      r._id = b.id;
      r.appendChild(el('span', 'g', b.task.taskType === 'local_agent' ? '\u25c6' : '\u25cb'));
      var who = (b.task.type || b.name) + ': ' + ((b.input && b.input.description) || '');
      var act = taskActivity(b);
      r.appendChild(el('span', 't', who + (act ? ' \u2014 ' + act : '')));
      r.appendChild(el('span', 's', taskStats(b.task)));
      r.onclick = function () {
        var card = Q('.mx-log').querySelector('.tool-card[data-tid="' + b.id + '"]');
        if (card) card.scrollIntoView({ block: 'center' });
      };
      return r;
    }));
  var editable = !!(WS && S.todos && S.todos.editable);
  dock.classList.toggle('ed', editable);
  if (todos.length || editable) {
    var done = todos.filter(function (t) { return t.status === 'completed'; }).length;
    var live = todos.filter(function (t) { return t.status !== 'cancelled'; }).length;
    var unsent = S.todos && S.todos.pending ? ' <span class="unsent" title="Sent with your next message">\u00b7 ' + S.todos.pending + ' unsent</span>' : '';
    var rows = todos.map(function (t) {
      var cls = t.status === 'completed' ? 'done' : t.status === 'in_progress' ? 'active' : t.status === 'cancelled' ? 'cancelled' : '';
      var r = el('div', 'dk-row todo ' + cls);
      var g = el('span', 'g', todoGlyph(t.status));
      r.appendChild(g);
      var tx = el('span', 't', (t.status === 'in_progress' && t.activeForm ? t.activeForm : t.text) +
        (t.blockedBy ? '  (blocked by ' + t.blockedBy.join(', ') + ')' : ''));
      r.appendChild(tx);
      if (t.owner) r.appendChild(el('span', 's', t.owner));
      if (t.description && t.description !== t.text) r.title = t.description;
      if (editable) {
        g.title = 'Change status';
        g.onclick = function () {
          var nx = { pending: 'in_progress', in_progress: 'completed', completed: 'pending', cancelled: 'pending' }[t.status] || 'pending';
          todoOp({ op: 'update', id: t.id, status: nx });
        };
        tx.onclick = function () { todoInput(r, tx, t.text, function (v) { if (v && v !== t.text) todoOp({ op: 'update', id: t.id, text: v }); }); };
        var x = el('button', 'x', '\u00d7');
        x.title = 'Remove'; x.setAttribute('aria-label', 'Remove todo');
        x.onclick = function () { todoOp({ op: 'remove', id: t.id }); };
        r.appendChild(x);
      }
      return r;
    });
    // The add row exists only while adding: opened by the header's +, kept across repaints
    // as the carried input, gone once that input closes.
    var plus = null, add = null, opening = editable && dockAddReq && !carry;
    dockAddReq = false;
    if (editable) {
      plus = el('button', 'dk-plus', '+');
      plus.title = 'Add a todo'; plus.setAttribute('aria-label', 'Add a todo');
      plus.onclick = function (e) {
        e.stopPropagation();
        if (dockEditing && dockEditing.add) { dockEditing.inp.focus(); return; }
        if (dockFold.todos) { dockFold.todos = false; try { localStorage.setItem('ccbb.dockFold', JSON.stringify(dockFold)); } catch (er) {} }
        dockAddReq = true; dockKey = null; paintDock();
      };
      if (carry || opening) {
        add = el('div', 'dk-row dk-add');
        add.appendChild(el('span', 'g', '+'));
        add.appendChild(carry ? carry.inp : el('span', 't', ''));
        rows.push(add);
      }
    }
    section('todos', (todos.length ? 'Todos <b>' + done + '/' + live + '</b>' : 'Todos') + unsent, rows,
      S.todos && S.todos.explanation ? ' \u2014 ' + S.todos.explanation : '', plus);
    if (opening) todoInput(add, add.querySelector('.t'), '', function (v) { if (v) todoOp({ op: 'add', text: v }); }, true);
  }
  // Focus only once it is back in the document; a detached input will not take it.
  if (carry && carry.inp.isConnected) { if (hadFocus) carry.inp.focus(); carry.moving = false; }
  else if (carry) { carry.moving = false; dockEditing = null; }
}

// Dock edits. The dock repaints on every todos event; while an input is open it holds
// still (dockEditing), so a push from the agent cannot eat what is being typed — except
// the add box, which is moved into the new dock so a run of adds shows as it goes.
var dockEditing = null, dockAddReq = false;
function todoOp(edit) { send({ op: 'todo', id: 'todo-' + Date.now(), edit: edit }); }
function todoInput(row, span, value, done, again) {
  var inp = document.createElement('input');
  inp.value = value; inp.setAttribute('enterkeyhint', 'done');
  span.replaceWith(inp);
  var ed = dockEditing = { add: !!again, inp: inp, moving: false };
  var over = false;
  function end(save, more) {
    if (over) return;
    var v = inp.value.replace(/\\s+/g, ' ').trim();
    if (save) done(v);
    // Enter in the add box: keep it open and empty for the next one. Blur closes it.
    if (save && more && again && v) { inp.value = ''; return; }
    over = true; dockEditing = null;
    dockKey = null; paintDock();
  }
  inp.onkeydown = function (e) {
    if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); end(true, true); }
    else if (e.key === 'Escape') { e.preventDefault(); end(false); }
  };
  inp.onblur = function () { if (!ed.moving) end(true); };
  inp.onclick = function (e) { e.stopPropagation(); };
  inp.focus();
}

// A line the CLIENT puts in the transcript — an interrupt, a failed compaction. Shaped
// like a message so it takes its place in the flow and survives a repaint, and rendered
// by the same .task-note the child's own notifications use, because to a reader they are
// the same kind of thing: something happened to this session that nobody typed.
var NOTICE_SEQ = 0;
function noticeEntry(text, bad) {
  return { id: 'notice-' + (++NOTICE_SEQ), _rev: ++REV, role: 'notice', notice: { text: text, bad: !!bad } };
}

// The child injects this paragraph as the tool result when a permission is
// denied. It is coaching aimed at the model, not at the person who just clicked
// No, and echoing it back reads as the model scolding them.
var REJECTED = /^The user (doesn't want to proceed with this tool use|doesn't want to take this action)/;

// A local command and its output, collapsed like a tool card. Both kinds land here:
// the child's own /cost and /compact (normalized by the mux, whichever carrier they
// arrived in) and ccbb's // commands, which are synthesized locally. To a reader they
// are the same act, so they get the same shape rather than two.
function cmdNode(c) {
  var key = 'cmd:' + (c.id || c.name);
  var d = el('div', 'tool-card');
  d.dataset.tid = key;
  var hdr = el('div', 'tool-hdr');
  var tw = el('span', 'tool-toggle');
  tw.innerHTML = '&#9654;';
  hdr.appendChild(tw);
  // Output whose invocation this client never saw — attaching to a session mid-command,
  // most often — has no name to print, and a bare "/" is not a command anybody typed.
  hdr.appendChild(el('span', 'tool-name', c.name
    ? (c.local ? '//' : '/') + c.name + (c.args ? ' ' + c.args : '')
    : 'local command'));
  // Only when it was somebody else: your own label beside every command you ran is
  // noise, and the terminal client makes the same distinction.
  if (c.by && c.by !== LABEL) hdr.appendChild(el('span', 'who', c.by));
  // The docked panel's controls, on the card: minimize (the title bar alone), maximize
  // (the card takes the viewport), and detach (a window of its own, so a long //ihtml
  // report or a wall of //sh output stays up while the transcript scrolls underneath).
  var label = (c.local ? '//' : '/') + (c.name || 'command') + (c.args ? ' ' + c.args : '');
  var out = c.out || { kind: c.html ? 'html' : 'console', content: c.text || '' };
  if (c.state !== 'running') {
    var btns = el('span', 'tool-btns');
    btns.innerHTML = (c.rerun ? '<button class="flw-btn" data-c="reload" title="Run again">&#8635;</button>' : '')+
      '<button class="flw-btn" data-c="min" title="Minimize">&#8211;</button>'+
      '<button class="flw-btn" data-c="max" title="Maximize">&#9633;</button>'+
      '<button class="flw-btn" data-c="pop" title="Detach to a floating window">&#10697;</button>';
    btns.addEventListener('click', function (e) {
      var b = e.target.closest('.flw-btn');
      if (!b) return;
      e.stopPropagation();
      if (b.dataset.c === 'pop') {
        floatWin((MACHINE ? MACHINE + ' ' : '') + sessionName(S.info) + ': ' + label,
          function (host) { host.appendChild(renderCmdOutput(out)); }, root, null, c.rerun && { reload: function (host) {
            c.rerun(function (o) { var y = host.scrollTop; host.innerHTML = ''; host.appendChild(renderCmdOutput(o)); host.scrollTop = y; });
          } });
      } else if (b.dataset.c === 'reload') {
        c.rerun();
      } else if (b.dataset.c === 'max') {
        var on = !d.classList.contains('max');
        d.classList.toggle('max', on);
        b.innerHTML = on ? '&#10064;' : '&#9633;'; b.title = on ? 'Restore' : 'Maximize';
        if (on && !body.classList.contains('open')) { body.classList.add('open'); tw.innerHTML = '&#9660;'; S.open[key] = true; }
      } else {
        d.classList.remove('max');
        if (body.classList.contains('open')) { toggleTool(hdr); S.open[key] = false; }
      }
    });
    hdr.appendChild(btns);
  }
  var meta = el('div', 'tool-meta');
  // ccbb has three pills — running, done, error. A command that worked says "ok"
  // rather than "done" because that is the word the state list asked for; the class
  // stays 'done' so it is ccbb's pill and not a fourth colour invented here.
  var word = c.noOutput ? 'local' : c.state;
  meta.appendChild(el('span', 'tool-status ' + (c.state === 'ok' ? 'done' : c.state), word));
  hdr.appendChild(meta);
  hdr.addEventListener('click', function () {
    toggleTool(hdr);
    S.open[key] = body.classList.contains('open');
  });
  d.appendChild(hdr);
  var body = el('div', 'tool-body');
  // The child's output carries real ANSI (that is how /cost colours its columns) and
  // a browser has nowhere to put it, so it is stripped rather than shown as literal
  // escape bytes. Nothing is lost that a reader could have used: the colour was the
  // only carrier, and the words are all still here.
  var t = String(c.text == null ? '' : c.text).replace(/\\u001b\\[[0-9;]*[A-Za-z]/g, '');
  // A ccbb // command came back typed — markdown, source, a document — and is drawn by
  // the same renderer as the docked panel. The child's own /commands are plain text.
  if (c.out && c.state !== 'running') { body.className += ' cmd-out'; body.appendChild(renderCmdOutput(c.out)); }
  else if (t.trim()) body.appendChild(pre(t.replace(/\\s+$/, '')));
  else body.appendChild(el('div', 'meta', c.state === 'running' ? 'running\u2026'
    : c.noOutput ? 'ran in the terminal \u2014 its output is not on the wire' : '(no output)'));
  d.appendChild(body);
  if (S.open[key]) { body.classList.add('open'); tw.innerHTML = '&#9660;'; }
  return d;
}

function msgNode(m) {
  // ccbb-web.js's message shape. .msg.you right-aligns and gives .msg-body the
  // bubble; a plain .msg is the model's prose at full width. .hist dims a turn that
  // came from the transcript on disk rather than from this run of the child.
  var wrap = el('div', 'msg' + (m.hist ? ' hist' : '') + (m.parentToolUseId ? ' nested' : ''));
  // Before the role branch on purpose: a command's result arrives as an assistant
  // message when it succeeds and as a replayed USER message after /compact, and
  // neither is a turn anybody said. Rendering it as one is what produced
  // "<local-command-stdout>Compacted </local-command-stdout>" in a speech bubble.
  if (m.notice) {
    var nd = el('div', 'task-note' + (m.notice.bad ? ' err' : ''));
    nd.appendChild(el('span', 'bul', '⏺'));
    nd.appendChild(el('span', 'note-text', m.notice.text));
    wrap.appendChild(nd);
    return wrap;
  }
  // The seam a compaction leaves. The summary behind it is the whole conversation and
  // nobody typed it, so it reads as a rule across the transcript with the numbers on it
  // — what went in, what came out, how long it took — and the text folded away behind a
  // click for when you want to see what was kept.
  if (m.compact) {
    var k = m.compact;
    var bits = [k.trigger === 'auto' ? 'auto' : 'manual'];
    if (k.preTokens) bits.push(fmtTokShort(k.preTokens) + ' \u2192 ' + fmtTokShort(k.postTokens) + ' tokens');
    if (k.durationMs) bits.push(Math.round(k.durationMs / 1000) + 's');
    var seam = el('div', 'cseam');
    var lab = el('button', 'cseam-lab', 'compacted \u00b7 ' + bits.join(' \u00b7 '));
    var sum = el('div', 'cseam-sum');
    sum.hidden = true;
    (m.blocks || []).forEach(function (blk) {
      if (blk && blk.type === 'text') sum.appendChild(document.createTextNode(blk.text || ''));
    });
    lab.onclick = function () { sum.hidden = !sum.hidden; };
    seam.appendChild(lab);
    wrap.appendChild(seam);
    wrap.appendChild(sum);
    return wrap;
  }
  if (m.command) {
    var c = m.command;
    wrap.appendChild(cmdNode({ id: m.id, name: c.name || '', args: c.args || '', by: m.by || '',
      local: !!c.local,
      // 'run' is the invocation with no result yet (a replayed <command-name> block);
      // stderr is the ONLY thing on the wire that says a command failed.
      state: c.kind === 'running' || c.kind === 'run' ? 'running'
        : c.stream === 'stderr' ? 'error' : 'ok',
      // A command the CLI answers in its OWN terminal (/usage, /context and their kind)
      // sends nothing back over stream-json. The mux settles the card when the next
      // message arrives and says so here, rather than leaving it spinning for output
      // that will never come.
      noOutput: !!c.noOutput,
      out: c.out || null,
      rerun: c.call ? function (then) { execLocal(m, then); } : null,
      text: c.text || '' }));
    return wrap;
  }
  if (m.role === 'user') {
    // Harness plumbing the model reads and nobody typed (system reminders, the tool list
    // a compaction kept); the TUI drops these too.
    if ((m.isMeta || m.isSynthetic) && !m.handback) return null;
    var whole = (m.blocks || []).map(function (b) { return b && b.type === 'text' ? b.text || '' : ''; }).join('');
    // Anchored: a notification IS the message. Matching the tag anywhere in the text
    // swallowed any turn that quoted it — a 30k-character compaction summary of a
    // conversation about this very code rendered as the two words "Task finished".
    if (/^<task-notification>[\\s\\S]*<\\/task-notification>$/.test(whole.trim())) {
      wrap.appendChild(taskNotice(whole)); return wrap; }
    if (REJECTED.test(whole)) {
      wrap.appendChild(el('div', 'meta', 'Interrupted \u00b7 What should Claude do instead?'));
      return wrap;
    }
    if (m.handback) { wrap.appendChild(handbackNode(m.handback)); return wrap; }
    // A synthetic user turn is the harness talking to the model, not a person.
    wrap.className += ' you';
    if (m.by) wrap.appendChild(el('div', 'by', m.by));
    var b = el('div', 'msg-body');
    (m.blocks || []).forEach(function (blk) {
      if (blk && blk.type === 'text') b.appendChild(document.createTextNode(blk.text || ''));
    });
    wrap.appendChild(b);
    return wrap;
  }
  (m.blocks || []).forEach(function (blk) {
    if (!blk) return;
    if (blk.type === 'text') {
      var t = el('div', 'msg-body');
      t.innerHTML = md(blk.text || '');
      wrap.appendChild(t);
    } else if (blk.type === 'thinking') {
      if (!(blk.text || '').trim()) return;
      var th = el('div', 'msg-body thinking');
      th.innerHTML = md(blk.text);
      wrap.appendChild(th);
    } else if (blk.type === 'tool_use') {
      var n = toolNode(blk);
      if (n) wrap.appendChild(n);
    } else if (blk.type === 'input') {
      return;                                  // partial tool JSON; the card shows it
    } else if (blk.type === 'image') {
      wrap.appendChild(el('div', 'meta', '[image]'));
    }
  });
  return wrap.firstChild ? wrap : null;
}

function isAgentCall(b) { return b && (b.name === 'Agent' || b.name === 'Task'); }
// The Agent card a message belongs inside, if that card is on this page.
// A message whose card is not loaded yet (above the history window) is still the
// agent's, not the conversation's: it waits in its lane for the card to arrive.
function laneOf(m) {
  if (!m || !m.parentToolUseId) return null;
  var t = S.tools[m.parentToolUseId];
  return !t || isAgentCall(t.block) ? m.parentToolUseId : null;
}
function laneEl(id) {
  var L = lanes[id] || (lanes[id] = { el: el('div', 'lane'), nodes: {}, all: false });
  return L.el;
}
// The same incremental paint as paintAll, once per lane. A lane is capped to its last
// LANE_CAP messages: a long agent run would otherwise put hundreds of cards inside one.
// The subagent's prompt (a user turn) is the card's IN already, so it is not repeated.
function paintLanes() {
  var by = {};
  var extra = [];
  for (var k in S.stream) extra.push(S.stream[k]);
  S.msgs.concat(extra).forEach(function (m) {
    var id = laneOf(m);
    if (id && !(m.role === 'user' && !m.handback && !m.notice)) (by[id] = by[id] || []).push(m);
  });
  Object.keys(lanes).forEach(function (id) { if (!by[id]) by[id] = []; });
  Object.keys(by).forEach(function (id) {
    var L = lanes[id]; laneEl(id); L = lanes[id];
    var list = by[id], hidden = L.all ? 0 : Math.max(0, list.length - LANE_CAP);
    if (hidden) list = list.slice(hidden);
    var host = L.el, prev = null, live = {};
    var more = host.querySelector(':scope > .lane-more');
    if (hidden) {
      if (!more) { more = el('button', 'lane-more'); more.onclick = function () { L.all = true; paintLanes(); }; }
      more.textContent = '\u2026 ' + hidden + ' earlier step' + (hidden === 1 ? '' : 's');
      if (host.firstChild !== more) host.insertBefore(more, host.firstChild);
      prev = more;
    } else if (more) host.removeChild(more);
    list.forEach(function (m) {
      live[m.id] = 1;
      var n = L.nodes[m.id];
      if (!n || n._rev !== m._rev) {
        var made = msgNode(m);
        if (!made) { if (n && n.parentNode) n.parentNode.removeChild(n); delete L.nodes[m.id]; return; }
        made._rev = m._rev;
        if (n && n.parentNode) { host.replaceChild(made, n); refold(n, made); }
        L.nodes[m.id] = made; n = made;
      }
      if (prev ? prev.nextSibling !== n : host.firstChild !== n) host.insertBefore(n, prev ? prev.nextSibling : host.firstChild);
      prev = n;
    });
    Object.keys(L.nodes).forEach(function (mid) {
      if (!live[mid]) { var x = L.nodes[mid]; if (x.parentNode) x.parentNode.removeChild(x); delete L.nodes[mid]; }
    });
  });
}

function displayList() {
  var extra = [];
  for (var k in S.stream) extra.push(S.stream[k]);
  // ccbb's own // commands, which the child never sees and the mux never stores. Each
  // one is pinned to the message that was last on screen when it was run, so it stays
  // where you ran it: parked at the end, every later turn slid in above them and the
  // transcript read as if the model had answered a command it never saw. One with no
  // message before it leads; one whose anchor is gone (a /clear, a shorter snapshot)
  // trails. They survive reset() either way, so a reconnect does not swallow an answer.
  // One run while a reply was still streaming is pinned to the reply's API id (the
  // only id it has before it lands), so it follows the whole reply once every piece
  // of it has arrived: text and tool calls from one API message land as several
  // entries sharing that id, and the command belongs after the last of them, not
  // between them — which is where it went when it was pinned to whatever was last
  // FINISHED, with the words the reader had just watched sliding in underneath it.
  var byAfter = {}, lead = [], orphan = [], hold = null, heldApi = null;
  S.cmds.forEach(function (c) {
    if (!c.after) lead.push(c);
    else (byAfter[c.after] = byAfter[c.after] || []).push(c);
  });
  var out = lead;
  function flush() { if (hold) { out = out.concat(hold); hold = null; heldApi = null; } }
  S.msgs.concat(extra).forEach(function (m) {
    if (laneOf(m)) return;
    if (hold && m.apiId !== heldApi) flush();
    out.push(m);
    if (byAfter[m.id]) { out = out.concat(byAfter[m.id]); delete byAfter[m.id]; }
    var ak = m.apiId ? 'api:' + m.apiId : null;
    if (ak && byAfter[ak]) { hold = (hold || []).concat(byAfter[ak]); heldApi = m.apiId; delete byAfter[ak]; }
  });
  flush();
  // An anchor that is gone (a restart reissued its id, a snapshot no longer reaches it)
  // falls back to the clock: the card goes before the first message newer than it, not
  // to the end, where every later turn would slide in above it.
  for (var id in byAfter) orphan = orphan.concat(byAfter[id]);
  orphan.forEach(function (c) {
    var at = -1;
    if (c.at) for (var i = 0; i < out.length; i++) if (!out[i].command && out[i].ts && out[i].ts > c.at) { at = i; break; }
    if (at < 0) out.push(c); else out.splice(at, 0, c);
  });
  return out;
}

function paintAll() {
  var host = Q('.mx-log').firstChild;
  var list = historyWindow(displayList());
  var atBottom = following;
  var prev = null;
  list.forEach(function (m) {
    var n = nodes[m.id];
    if (!n || n._rev !== m._rev) {
      if (n && m.historyGap && gapObserver) gapObserver.unobserve(n);
      var made = m.historyGap ? historyGapNode(m) : msgNode(m);
      if (!made) { if (n && n.parentNode) n.parentNode.removeChild(n); delete nodes[m.id]; return; }
      made._rev = m._rev;
      if (n && n.parentNode) { host.replaceChild(made, n); refold(n, made); } else host.appendChild(made);
      nodes[m.id] = made;
      n = made;
    }
    // Keep DOM order in step with the model without rebuilding untouched nodes.
    if (prev ? prev.nextSibling !== n : host.firstChild !== n) host.insertBefore(n, prev ? prev.nextSibling : host.firstChild);
    prev = n;
  });
  paintLanes();
  var live = {};
  list.forEach(function (m) { live[m.id] = 1; });
  Object.keys(nodes).forEach(function (id) {
    if (!live[id]) { if (gapObserver) gapObserver.unobserve(nodes[id]); if (nodes[id].parentNode) nodes[id].parentNode.removeChild(nodes[id]); delete nodes[id]; }
  });
  if (atBottom) { scrollDown(); pinBottom(); }
  paintChrome();
}

// A card is rebuilt from scratch on every change to its message, and a rebuilt card
// starts in whatever fold state the model says — open while it runs, shut once it lands.
// So the moment a tool finished, a card the reader was looking into snapped shut in one
// frame and everything under it jumped up. The same fold the reader would have made by
// clicking slides; this makes the one the code makes slide too: the fresh card is put
// back into the state the old one showed, then toggled the way a click would be.
function refold(oldNode, newNode) {
  var was = {};
  var olds = oldNode.querySelectorAll('.tool-card[data-tid]');
  for (var i = 0; i < olds.length; i++) {
    var ob = olds[i].querySelector('.tool-body');
    if (ob) was[olds[i].dataset.tid] = ob.classList.contains('open');
  }
  var news = newNode.querySelectorAll('.tool-card[data-tid]');
  for (var j = 0; j < news.length; j++) {
    var card = news[j], tid = card.dataset.tid;
    if (!(tid in was)) continue;
    var hdr = card.querySelector('.tool-hdr'), body = hdr && hdr.nextElementSibling;
    if (!body || !body.classList.contains('tool-body')) continue;
    var open = body.classList.contains('open');
    if (was[tid] === open) continue;
    body.classList.toggle('open', was[tid]);
    toggleTool(hdr);
  }
}

function nearBottom() {
  var l = Q('.mx-log');
  return l.scrollHeight - l.scrollTop - l.clientHeight < 80;
}
function scrollDown() {
  var l = Q('.mx-log');
  l.scrollTop = l.scrollHeight;
}

// ── The spinner ────────────────────────────────────────────────────────────
// "\u273b Mulling\u2026 (12s \u00b7 \u2193 1.2k tokens)" — the CLI's own line, from the CLI's own
// vocabulary (SPIN_VERBS/SPIN_FRAMES, handed in from ccbb-mux.js so the terminal
// client and this one spin on one list). The verb turns over every four seconds and
// the frame at 8Hz, both keyed off wall-clock rather than a counter, so two clients
// watching one session animate together.
var busyTimer = null, turnStart = 0;
function setBusy(busy) {
  if (busy && !busyTimer) {
    turnStart = Date.now();
    busyTimer = setInterval(paintBusy, 120);
  }
  if (!busy && busyTimer) { clearInterval(busyTimer); busyTimer = null; }
  paintBusy();
}
// The spinner's animation must follow the STATE, never the arrival of an event. It used
// to start on a status message and stop on another, which worked only because the child
// repeated 'requesting' several times a second — remove that flood (the mux dedupes it
// now) or attach to a turn already in flight, and the row would sit there frozen on the
// first verb it ever painted, at 0s, for the rest of the turn. Called from paintChrome,
// which every event reaches.
function syncBusy() {
  // Same test paintBusy paints from, so the timer and the row can never disagree — a
  // page with no socket cannot know a session is working, and must not animate as if it did.
  var want = (S.info || {}).status === 'busy' && !!(WS && WS.readyState === 1);
  if (want !== !!busyTimer) setBusy(want);
}
function paintBusy() {
  var row = Q('.mx-busy');
  if (!row) return;
  // A spinner says the session is working RIGHT NOW, which a page with no socket
  // cannot know. Left running while the connection is gone it ticks on forever with
  // whatever verb the session had when the wire went quiet.
  var busy = (S.info || {}).status === 'busy' && !!(WS && WS.readyState === 1);
  row.hidden = !busy;
  // Stop replaces send for as long as the turn runs. Before the composer's own control
  // said so, interrupting meant knowing about Esc or finding the button in the bar the
  // phone does not draw.
  var sb = Q('.send-btn'), kb = Q('.stop-btn');
  if (sb) sb.hidden = busy;
  if (kb) kb.hidden = !busy;
  if (!busy) return;
  var t = Date.now();
  // The mux's own turn clock wins: this page may have opened halfway through the turn.
  var started = (S.info || {}).turnStartedAt || turnStart;
  var secs = started ? Math.max(0, Math.round((t - started) / 1000)) : 0;
  // U+2733 otherwise becomes a green emoji on some phones. Keep text presentation
  // local to the web painter: the TUI consumes the shared frames as terminal cells.
  row.querySelector('.mx-spin').textContent = SPIN_FRAMES[Math.floor(t / 120) % SPIN_FRAMES.length] + '\uFE0E';
  var tok = (S.info || {}).outTokens;
  // The whimsical verbs are for an ordinary turn, where the CLI has nothing better to
  // say. When the child DOES name what it is doing — compacting, most of all, which
  // takes half a minute and used to look like a hung session — that word wins.
  var act = (S.info || {}).activity;
  var verb = (act && act !== 'requesting')
    ? act.charAt(0).toUpperCase() + act.slice(1)
    : SPIN_VERBS[Math.floor(t / 4000) % SPIN_VERBS.length];
  row.querySelector('.mx-verb').textContent =
    verb + '\u2026 (' + secs + 's' +
    (tok ? ' \u00b7 \u2193 ' + fmtTokShort(tok) + ' tokens' : '') + ')';
}

// One name for this session, everywhere it is drawn. The transcript's title is what
// ccbb's session list shows and what every non-mux session page shows; the mux's label
// is an ADDRESS (the name ccbb attach takes), and it stood in as the page's heading
// only because the title was not on the wire. It is now, so the label is not a name
// anything displays — it is only the fallback for a session too new to have a title.
function sessionName(i) {
  return (i && (i.title || i.label)) || shortSessionId(SESSION);
}

// The plan windows that apply to this session. A Claude session's own (its
// rate_limit_event) beat the account read: they are per turn, and on ANTHROPIC_AUTH_TOKEN
// they are the only reading there is. Codex has its own rate limits.
function muxSub(i) {
  if (i.agent === 'codex') return { windows: typeof codexWindows === 'function' ? codexWindows(i.rateLimits || (SUB && SUB.rateLimits)) : {} };
  return i.planWindows && (!SUB || !SUB.windows || !SUB.fetchedAt || (i.planWindowsAt || 0) >= SUB.fetchedAt)
    ? Object.assign({}, SUB, { windows: i.planWindows, fetchedAt: i.planWindowsAt || null, source: 'session' }) : SUB;
}
// The status line: ccbb's shared one (cost, plan, turns, ctx) when the host page carries
// SHARED_JS; the standalone page gets the bare numbers.
function footHtml(i, lvl, st, sub) {
  if (typeof siFootHtml === 'function') return siFootHtml({ st: st, sub: sub, approx: i.agent === 'codex', lastAt: i.lastResultAt }, lvl);
  return '<b>' + (i.cost == null ? 'cost: —' : '$' + Number(i.cost).toFixed(2)) + '</b> <span><b>' + (i.turns || 0) + '</b></span>' +
    (i.contextTokens ? ' <span class="sl-ctx">ctx:<b>' + fmtTokShort(i.contextTokens) + '</b></span>' : '');
}

function paintChrome() {
  paintDock();
  var i = S.info || {};
  var connected = !!opts.snapshot || !!(WS && WS.readyState === 1);
  var live = opts.snapshot ? !!i.live : connected && !['exited','gone','disconnected'].includes(i.status);
  var activityStatus = opts.snapshot ? (i.liveStatus || 'gone') : (i.status || 'idle');
  syncBusy();
  // Guarded, not assumed: mounted inside ccbb web the bar belongs to the host view,
  // so none of these elements exist. Unguarded this threw on the first paint and
  // took the whole transcript with it.
  var bar = Q('.mx-bar');
  if (bar) {
    bar.querySelector('.label').textContent = sessionName(i);
    bar.querySelector('.label').title = 'Click to rename';
    bar.querySelector('.label').style.cursor = i.agent === 'codex' ? 'text' : '';
    bar.querySelector('.cwd').textContent = i.cwd || '';
    var dot = bar.querySelector('.dot');
    dot.innerHTML = activityGlyph(i.agent, !opts.snapshot);
    dot.className = 'dot ' + (live ? (activityStatus === 'idle' ? 'idle' : 'busy') : 'gone');
    dot.title = connected ? (i.status || '') : 'disconnected';
  }
  var reconnect = Q('.codex-reconnect');
  if (i.agent === 'codex' && i.status === 'disconnected' && !opts.snapshot) {
    if (!reconnect) {
      reconnect = el('button', 'codex-reconnect', 'Reconnect Codex');
      Q('.sv-foot').appendChild(reconnect);
      reconnect.onclick = function () {
        reconnect.disabled = true;
        fetch(BASE + '/api/sessions', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ agent: 'codex', resume: SESSION })
        }).then(function (r) { return r.json(); })
          .then(function (d) { if (d.error) throw new Error(d.error); })
          .catch(function (e) { note(e.message); reconnect.disabled = false; });
      };
    }
  } else if (reconnect) reconnect.remove();
  var mode = Q('.mx-mode');
  // An owned session's mode is its owner's to set (the mux refuses set_mode without
  // the key), so the picker goes and a badge says who drives it.
  if (mode) mode.hidden = i.agent === 'codex' || !!i.owner;
  if (bar) {
    var badge = bar.querySelector('.mx-owner');
    if (i.owner && !badge) { badge = el('span', 'mx-owner'); bar.querySelector('.cwd').after(badge); }
    if (badge) { badge.hidden = !i.owner; badge.textContent = i.owner || ''; badge.title = i.owner ? 'Driven by ' + i.owner : ''; }
  }
  if (i.agent === 'codex') { var inp = Q('.input-box'); if (inp) inp.dataset.ph = 'Message Codex… (Ctrl+Enter to send; queued while busy; /steer to interrupt direction)'; }
  if (mode && mode.value !== (i.permissionMode || 'default')) mode.value = i.permissionMode || 'default';

  var st = typeof siLiveStats === 'function' ? siLiveStats(i) : null;
  var sub = muxSub(i);
  if (st && typeof siOnPlan === 'function' && i.agent !== 'codex' && (st.providers || []).length) sub = siOnPlan(st, sub);
  var sl = Q('.sv-foot .sl');
  if (sl && typeof fitFoot === 'function') fitFoot(sl, function (lvl) { sl.innerHTML = footHtml(i, lvl, st, sub); });
  else if (sl) sl.innerHTML = footHtml(i, 0, st, sub);
  // Pushed OUT through one callback rather than letting the host reach into this
  // instance for it. One seam to keep correct, and the standalone page just does
  // not pass onChrome.
  if (ON_CHROME) ON_CHROME({
    title: sessionName(i), label: i.label || '', cwd: i.cwd || '',
    live: live, status: live ? activityStatus : 'gone', activity: i.activity || null,
    permissionMode: i.agent === 'codex' ? null : (i.permissionMode || 'default'),
    connected: connected, clients: S.clients.slice(), info: i, stats: st, sub: sub,
  });
}

// ── Request cards ──────────────────────────────────────────────────────────
// Three kinds arrive on one 'request' event and are told apart by requestKind,
// because the mux gives clients one answer op rather than the child's three
// response envelopes. Getting the branch wrong is the one place a card can look
// right and answer the wrong thing.
function send(obj) { if (WS && WS.readyState === 1) WS.send(JSON.stringify(obj)); }

function permissionCard(p) {
  var input = p.payload.input || {};
  var name = p.payload.tool_name || 'tool';
  var isPlan = name === 'ExitPlanMode';
  var r = rendererFor(name);
  var head = (r.header || function () { return [name, '']; })(input);

  var c = el('div', 'card');
  c.appendChild(el('div', 'head', isPlan ? 'Ready to code?' : 'Allow ' + head[0] + (head[1] ? ' ' + head[1] : '') + '?'));
  var detail = el('div', 'detail');
  var made = r.body ? r.body(input, null, null, false) : null;
  if (made) detail.appendChild(made);
  else detail.appendChild(pre(JSON.stringify(input, null, 2)));
  c.appendChild(detail);

  if (p.payload.codexDecisions && p.payload.codexDecisions.length) {
    var choices = el('div', 'buttons');
    p.payload.codexDecisions.forEach(function(decision){
      var names = {accept:'Allow once',acceptForSession:'Allow for session',decline:'Deny',cancel:'Cancel turn'};
      var label = typeof decision === 'string' ? names[decision] || decision :
        decision.acceptWithExecpolicyAmendment ? 'Allow and save command rule' : 'Allow proposed network rule';
      var button = el('button', decision === 'accept' ? 'primary' : '', label);
      button.onclick = function(){send({op:'answer',requestId:p.requestId,decision:decision,allow:decision !== 'decline' && decision !== 'cancel'});};
      choices.appendChild(button);
    });
    c.appendChild(choices); return c;
  }
  var suggestions = p.payload.permission_suggestions || p.payload.permissionSuggestions;
  var bs = el('div', 'buttons');
  var yes = el('button', 'primary', isPlan ? 'Yes, and auto-accept' : 'Yes');
  yes.onclick = function () {
    // A plan accept is two actions, not one: allow the tool AND put the session
    // into acceptEdits. The mux does the second half only if planMode is sent,
    // and without it the next edit prompts again — the accept reads as not taken.
    send({ op: 'answer', requestId: p.requestId, allow: true, planMode: isPlan ? 'acceptEdits' : undefined });
  };
  bs.appendChild(yes);
  if (suggestions && suggestions.length) {
    var always = el('button', null, "Yes, and don't ask again");
    always.onclick = function () {
      send({ op: 'answer', requestId: p.requestId, allow: true, updatedPermissions: suggestions });
    };
    bs.appendChild(always);
  }
  var no = el('button', null, isPlan ? 'No, keep planning' : 'No');
  no.onclick = function () {
    send({ op: 'answer', requestId: p.requestId, allow: false, message: 'Denied from ccbb web' });
  };
  bs.appendChild(no);
  c.appendChild(bs);
  if (p.claimedBy) c.appendChild(el('div', 'claim', 'claimed by ' + p.claimedBy));
  return c;
}

function questionCard(p) {
  // AskUserQuestion is a tool, not a dialog: one tab per question, radio or
  // checkbox from multiSelect, plus the synthetic "Other" the plugin always adds.
  var input = p.payload.input || {};
  var qs2 = input.questions || [];
  var picks = {};
  qs2.forEach(function (q) { picks[q.id || q.question] = { set: {}, other: '' }; });
  var tab = 0;

  var c = el('div', 'card');
  c.appendChild(el('div', 'head', S.info.agent === 'codex' ? 'Codex has a question' : 'Claude has a question'));
  var tabs = el('div', 'qtabs'), body = el('div', 'qbody');
  var submit = el('button', 'primary', 'Submit answers');

  function chosen(q) {
    var st = picks[q.id || q.question];
    var out = Object.keys(st.set).filter(function (k) { return st.set[k]; });
    // An "Other" pick is REPLACED by the typed text, not accompanied by it.
    var i = out.indexOf('__other__');
    if (i >= 0) { out.splice(i, 1); if (st.other.trim()) out.push(st.other.trim()); }
    return out;
  }
  function valid() { return qs2.every(function (q) { return chosen(q).length > 0; }); }
  function drawBody() {
    body.innerHTML = '';
    var q = qs2[tab];
    if (!q) return;
    body.appendChild(el('div', null, q.question));
    var multi = !!q.multiSelect;
    (q.options || []).concat([{ label: '__other__', description: 'Other (type your own)' }]).forEach(function (o) {
      var lab = el('label');
      var inp = document.createElement('input');
      inp.type = multi ? 'checkbox' : 'radio';
      inp.name = 'q' + tab;
      inp.checked = !!picks[q.id || q.question].set[o.label];
      inp.onchange = function () {
        if (!multi) picks[q.id || q.question].set = {};
        picks[q.id || q.question].set[o.label] = inp.checked;
        drawBody(); redraw();
      };
      lab.appendChild(inp);
      var t = el('div');
      t.appendChild(el('div', null, o.label === '__other__' ? 'Other' : o.label));
      if (o.description) t.appendChild(el('div', 'desc', o.description));
      lab.appendChild(t);
      body.appendChild(lab);
      if (o.label === '__other__' && picks[q.id || q.question].set['__other__']) {
        var free = document.createElement('input');
        free.type = 'text';
        free.value = picks[q.id || q.question].other;
        free.placeholder = 'Your answer';
        free.oninput = function () { picks[q.id || q.question].other = free.value; redraw(); };
        body.appendChild(free);
        free.focus();
      }
    });
  }
  function redraw() {
    tabs.innerHTML = '';
    qs2.forEach(function (q, n) {
      var b = el('button', n === tab ? 'on' : null, (q.header || 'Q' + (n + 1)) + (chosen(q).length ? ' \\u2713' : ''));
      b.onclick = function () { tab = n; drawBody(); redraw(); };
      tabs.appendChild(b);
    });
    submit.disabled = !valid();
  }
  submit.onclick = function () {
    var out = {};
    qs2.forEach(function (q) { out[q.id || q.question] = chosen(q); });
    send({ op: 'answer', requestId: p.requestId, picks: out });
  };

  c.appendChild(tabs); c.appendChild(body);
  var bs = el('div', 'buttons');
  bs.appendChild(submit);
  c.appendChild(bs);
  drawBody(); redraw();
  return c;
}

function elicitationCard(p) {
  var request = p.payload.codexElicitation;
  var card = el('form', 'card');
  card.appendChild(el('div', 'head', request.serverName + ': ' + request.message));
  var fields = {}, schema = request.requestedSchema || {}, supported = true;
  if (request.mode === 'url') {
    try {
      var url = new URL(request.url);
      if (url.protocol === 'https:' || url.protocol === 'http:') {
        var link = el('a', '', 'Open requested page'); link.href = url.href; link.target = '_blank'; link.rel = 'noopener noreferrer'; card.appendChild(link);
      } else supported = false;
    } catch(e) { supported = false; }
  } else {
    Object.keys(schema.properties || {}).forEach(function(key){
      var spec = schema.properties[key], label = el('label', '', spec.title || key);
      var input;
      if (spec.enum) {
        input = el('select'); spec.enum.forEach(function(v){var o=el('option','',String(v));o.value=String(v);input.appendChild(o);});
      } else {
        input = el('input');
        input.type = spec.type === 'boolean' ? 'checkbox' : ['number','integer'].indexOf(spec.type)>=0 ? 'number' : 'text';
        if (spec.type && ['string','boolean','number','integer'].indexOf(spec.type)<0) supported=false;
        if (spec.minimum != null) input.min=spec.minimum;
        if (spec.maximum != null) input.max=spec.maximum;
        if (spec.type==='integer')input.step='1';
      }
      input.required = input.type !== 'checkbox' && (schema.required || []).indexOf(key)>=0;
      label.appendChild(input); if(spec.description)label.appendChild(el('small','',spec.description));
      card.appendChild(label); fields[key]={input:input,spec:spec};
    });
  }
  var buttons=el('div','buttons');
  if (supported) {
    var accept=el('button','primary',request.mode==='url'?'Completed':'Submit'); accept.type='submit'; buttons.appendChild(accept);
  } else card.appendChild(el('div','','This form requires another Codex client. You can decline or cancel here.'));
  ['decline','cancel'].forEach(function(action){var b=el('button','',action==='decline'?'Decline':'Cancel');b.type='button';b.onclick=function(){send({op:'answer',requestId:p.requestId,payload:{action:action}});};buttons.appendChild(b);});
  card.appendChild(buttons);
  card.onsubmit=function(e){e.preventDefault();if(!supported || !card.reportValidity())return;var content={};
    Object.keys(fields).forEach(function(key){var f=fields[key],v=f.input.value;if(f.spec.type==='boolean')content[key]=f.input.checked;else if(v!=='')content[key]=['number','integer'].indexOf(f.spec.type)>=0?Number(v):v;});
    send({op:'answer',requestId:p.requestId,payload:{action:'accept',content:request.mode==='url'?null:content}});
  };
  return card;
}
function dialogCard(p) {
  if (p.payload.codexElicitation) return elicitationCard(p);
  // Only two dialog kinds ship today, and an unhandled one is PARKED by the child
  // rather than failed — so a wrong answer is worse than none. ccbb shows it and
  // offers only cancel; a more capable client can still settle it.
  var c = el('div', 'card');
  c.appendChild(el('div', 'head', 'Dialog: ' + (p.payload.kind || p.payload.dialog_kind || 'unknown')));
  c.appendChild(pre(JSON.stringify(p.payload, null, 2)));
  var bs = el('div', 'buttons');
  var x = el('button', null, 'Cancel');
  x.onclick = function () { send({ op: 'answer', requestId: p.requestId, payload: { behavior: 'cancelled' } }); };
  bs.appendChild(x);
  c.appendChild(bs);
  return c;
}

function paintCards() {
  var host = Q('.mx-cards').firstChild;
  host.innerHTML = '';
  Object.keys(S.pending).forEach(function (id) {
    var p = S.pending[id];
    host.appendChild(p.requestKind === 'question' ? questionCard(p)
      : p.requestKind === 'dialog' ? dialogCard(p) : permissionCard(p));
  });
  if (host.firstChild) scrollDown();
}

// ── Socket ─────────────────────────────────────────────────────────────────
var WS = null, retry = 0;
function connect() {
  if (opts.snapshot) return;
  if (dead) return;
  var proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  var u = proto + '//' + location.host + BASE + '/mux?session=' + encodeURIComponent(SESSION) +
    '&label=' + encodeURIComponent(LABEL) + '&kind=web&win=' + historyHead + ',' + historyTail;
  // sinceSeq is what makes a backgrounded phone cheap to bring back: the mux
  // replays only what was missed, or falls back to a snapshot if the ring moved on.
  if (S.seq && S.epoch) u += '&since=' + S.seq + '&epoch=' + encodeURIComponent(S.epoch);
  if (TOKEN) u += '&token=' + encodeURIComponent(TOKEN);
  var ws = new WebSocket(u);
  WS = ws;
  ws.onopen = function () { retry = 0; paintChrome(); paintBusy(); };
  ws.onmessage = function (e) {
    var m;
    try { m = JSON.parse(e.data); } catch (err) { return; }
    if (m.op === 'snapshot') return reset(m);
    if (m.op === 'resumed') {
      // A resume that hands back a seq BEHIND this page's own means the mux restarted
      // under us: our transcript is from a process that no longer exists. Ask for a
      // snapshot outright rather than sit on it.
      if (m.seq != null && m.seq < S.seq) { S.seq = 0; send({ op: 'snapshot' }); return; }
      S.epoch = m.epoch || S.epoch;
      S.seq = m.from || S.seq; retryFetches(); return paintChrome();
    }
    if (m.op === 'presence') { S.clients = m.clients || []; return paintChrome(); }
    if (m.op === 'ack') {
      // The eager attach refused before any snapshot: the session is gone, not lagging.
      if (m.error === 'no such session' && !S.epoch && ON_MISSING) { dead = true; try { ws.close(); } catch (err) {} return ON_MISSING(); }
      if (m.error === 'no such session' && S.epoch && ON_GONE) { dead = true; try { ws.close(); } catch (err) {} return ON_GONE(); }
      if (m.error) note(m.error);
      else if (m.warn) note(m.warn);
      return;
    }
    if (m.op === 'event') return apply(m);
    if (m.op === 'history') return onHistory(m);
    if (m.op === 'tool_result') return onToolResult(m);
  };
  ws.onclose = function () {
    WS = null; dropFetches(); paintChrome(); paintBusy();
    if (dead) return;
    retry = Math.min(retry + 1, 6);
    reconnectTimer = setTimeout(connect, 250 * retry * retry);
  };
  ws.onerror = function () { try { ws.close(); } catch (e) {} };
}
// iOS freezes timers in a backgrounded tab, so the reconnect must also be driven
// by coming back to the foreground, not only by the socket's own close event.
function onVisible() { if (opts.snapshot) return; if (!document.hidden && !WS && !dead) connect(); }
document.addEventListener('visibilitychange', onVisible);

// ── Composer ───────────────────────────────────────────────────────────────
// ── ccbb's own commands ──────────────────────────────────────────────────────
// // runs against the ccbb server, not the child: //pwd, //cd, //help and whatever
// the install has configured. The route is ccbb web's, one level above the mux —
// BASE ends in /mux, so stripping that suffix reaches it from BOTH hosts, the tab
// inside ccbb web (where BASE may be /peer/<name>/mux) and the standalone page
// (where it is just /mux). Passing an explicit option instead would mean BOOT_JS
// had to compute the same thing and could compute it differently.
function ccbbBase() { return BASE.replace(/\\/mux$/, ''); }
// The few ccbb routes this page calls, through their /mux/api aliases on the standalone
// page ccbb web serves at /mux/s/<id> (BASE is /mux, with its own bar): that is the page
// the public name serves, and only /mux/* is served there. A view embedded in ccbb web's
// own page, and a peer's, keep the root path, which every ccbb (older peers too) answers.
// opts.aliased says the same for a bar-less page that is still the standalone one (the
// embed mode another app frames, zdte's: ?embed=1).
function ccbbApi(p) { return BASE === '/mux' && (HAS_BAR || opts.aliased) ? BASE + p : ccbbBase() + p; }
var CMD_SEQ = 0, CMD_CWD = '';
// The plan windows. Read from ccbb rather than from the mux: it is a whole-account
// fact, ccbb already computes it, and ccbbBase() reaches it from both hosts. Failure is
// silent and the pills simply do not appear — a machine on an API key has no windows,
// and neither does a ccbb that is not answering.
var SUB = null, subTimer = null, chromeTimer = null;
function loadSub() {
  fetch(ccbbApi((S.info.agent === 'codex' || SESSION.indexOf('codex:') === 0) ? '/api/codex/subscription' : '/api/subscription'), { headers: TOKEN ? { 'x-ccbb-token': TOKEN } : {} })
    .then(function (r) { return r.ok ? r.json() : null; })
    .then(function (d) { SUB = d && (d.account || d.rateLimits) ? d : null; paintChrome(); })
    .catch(function () {});
}

function runLocal(raw) {
  var b = raw.slice(2).trim();
  var sp = b.indexOf(' ');
  var name = sp === -1 ? b : b.slice(0, sp);
  var args = sp === -1 ? '' : b.slice(sp + 1);
  if (!name) return;
  // The phone's viewport readout (ccbb-mobile.js), not a shell command.
  if (name === 'vp' && window.ccbbVpToggle) return window.ccbbVpToggle();
  // Everything the renderer needs lives inside .command, exactly as it does for a
  // command the child answered — one shape, one renderer, and no second path that
  // can be styled differently by accident.
  // Anchored to a message the mux numbered, not a page-local notice: a notice's id is
  // reissued after a reconnect, and a card pinned to one would drift.
  // A reply still streaming is the last thing on screen, so the card goes under it —
  // by API id, since the streamed entry is replaced by the real message when it lands.
  var after = null, sk = Object.keys(S.stream).filter(function (k) { return S.stream[k].apiId; });
  if (sk.length) after = 'api:' + S.stream[sk[sk.length - 1]].apiId;
  for (var i = S.msgs.length - 1; i >= 0 && !after; i--) if (S.msgs[i].role !== 'notice') after = S.msgs[i].id;
  var entry = { id: 'local-' + (++CMD_SEQ), _rev: ++REV, after: after, at: new Date().toISOString(),
    command: { kind: 'running', name: name, args: args, local: true, stream: 'stdout', text: '',
      // Kept for ↻: the same command, in the directory it first ran in.
      call: { name: name, args: args, cwd: CMD_CWD || (S.info && S.info.cwd) || '' } } };
  // The pseudo-message the transcript renders. It is its own shape rather than a
  // faked child message: nothing downstream should mistake this for something the
  // session said.
  S.cmds.push(entry);
  S.open['cmd:' + entry.id] = true;              // you just asked for it; show it
  paintAll();
  execLocal(entry);
}
// Runs (or re-runs) a // card's command and settles the card with what came back.
// The callback gets the output as renderCmdOutput takes it, for a detached window to redraw.
function execLocal(entry, then) {
  var h = { 'content-type': 'application/json' };
  if (TOKEN) h['x-ccbb-token'] = TOKEN;
  function done() {
    entry._rev = ++REV;
    paintAll();
    if (then) then(entry.command.out || { kind: 'console', content: entry.command.text || '' });
  }
  fetch(ccbbApi('/api/session/' + encodeURIComponent(SESSION) + '/command'),
    { method: 'POST', headers: h, credentials: 'same-origin', body: JSON.stringify(entry.command.call) })
    .then(function (r) { return r.json(); })
    .then(function (d) {
      if (d && d.cwd) CMD_CWD = d.cwd;
      if (d && d.kind === 'clear') { S.cmds = []; nodes = {}; return paintAll(); }
      entry.command.kind = 'out';
      entry.command.stream = d && d.error ? 'stderr' : 'stdout';
      // The whole typed result rides along: kind and lang decide how the card draws it.
      entry.command.out = d && !d.error ? { kind: d.kind, lang: d.lang, content: d.content || '' } : null;
      entry.command.text = d && d.error ? d.error : (d && d.content) || '';
      done();
    })
    .catch(function (e) {
      entry.command.kind = 'out'; entry.command.stream = 'stderr';
      entry.command.text = String(e); done();
    });
}

// The child's own /exit would end the claude process under every attached client.
// /exit and /quit leave this view, as its X does — which ends the session only if
// nobody else is attached. /term, /terminate and /stop end it for everyone.
// Framed (onEnd), all five are the host's: it ends the session its own way.
function muxCommand(t) {
  if (opts.snapshot) return null;
  if (ON_END && ['/exit', '/quit', '/term', '/terminate', '/stop'].indexOf(t) >= 0) return ON_END;
  if (t === '/exit' || t === '/quit') return exitView;
  // An owned session is ended by its owner; the mux would refuse the op anyway, and
  // leaving the view on a refusal would read as if it had worked.
  if ((t === '/term' || t === '/terminate' || t === '/stop') && S.info && S.info.owner)
    return function () { note('Driven by ' + S.info.owner + ' \u2014 stop it there.'); };
  if (t === '/term' || t === '/terminate' || t === '/stop') return function () { send({ op: 'stop' }); exitView(); };
  return null;
}
function exitView() {
  if (ON_EXIT) return ON_EXIT();
  // The standalone page has no X to stand in for: close the session the way one would,
  // and leave the page saying so rather than a dead composer.
  handle.destroy({ closeSession: true });
  root.appendChild(el('div', 'mx-closed', 'Session closed. Reload to reattach.'));
}

function wire() {
  // asTextarea() comes from ccbb-web.js's SHARED_JS — the same call its own composer
  // makes. It is a contenteditable, not a textarea: the send button sits in a notch
  // cut out of the last line by a floated ::after, and nothing flows around a float
  // inside a textarea. Sizing is CSS (min-height/max-height), so the autoGrow this
  // used to call is gone — a div is exactly as tall as its text.
  var input = asTextarea(Q('.input-box'));
  var sendBtn = Q('.send-btn');
  var expBtn = Q('.exp-btn');
  var histPrev = Q('.hist-btn[data-h="prev"]');
  var histNext = Q('.hist-btn[data-h="next"]');
  function submit(tapped) {
    var text = input.value;
    if (!text.trim()) return;
    histAdd(text);
    // // is ccbb's; everything else, / included, is the child's to interpret — except
    // the few that are about the mux session rather than the conversation (muxCommand).
    var mc = muxCommand(text.trim());
    if (mc) { input.value = ''; return mc(); }
    if (text.trim().slice(0, 2) === '//') runLocal(text.trim());
    else send({ op: 'submit', text: text });
    input.value = '';
    setMax(false);
    // A tap on ↑ on a touch screen is "done typing": drop the focus so the on-screen
    // keyboard goes and the reply gets the screen. Ctrl/Cmd+Enter means a real keyboard
    // (an iPad's included), and a mouse click means a desk — the caret stays for both.
    if (tapped && matchMedia('(hover: none)').matches) input.blur();
    else input.focus();
  }
  sendBtn.addEventListener('click', function () { submit(true); });

  // — history —
  // Seeded from the turns already in the transcript, so the first ▲ reaches what was
  // sent before this page was opened rather than nothing. histDraft holds what you
  // had typed when you started walking back, so ▼ past the end returns it.
  var hist = [], histAt = -1, histDraft = '';
  function histAdd(t) {
    t = String(t || '').trim();
    if (!t) return;
    if (hist[hist.length - 1] !== t) hist.push(t);
    if (hist.length > 200) hist.shift();          // ccbb's cap, so both walk the same depth
    histAt = -1;
    syncHist();
  }
  function seedHistory() {
    hist = [];
    (S.msgs || []).forEach(function (m) {
      if (m.role !== 'user' || m.command) return;
      var t = (m.blocks || []).filter(function (b) { return b && b.type === 'text'; })
        .map(function (b) { return b.text || ''; }).join('').trim();
      if (t && t.charAt(0) !== '<' && hist[hist.length - 1] !== t) hist.push(t);
    });
    histAt = -1;
    syncHist();
  }
  function syncHist() {
    histPrev.disabled = !hist.length || histAt === 0;
    histNext.disabled = !hist.length || histAt === -1;
  }
  function histWalk(d) {
    if (!hist.length) return;
    if (histAt === -1) {
      if (d > 0) return;
      histDraft = input.value;
      histAt = hist.length - 1;
    } else {
      var next = histAt + d;
      if (next >= hist.length) { histAt = -1; input.value = histDraft; syncHist(); return; }
      histAt = Math.max(0, next);
    }
    input.value = hist[histAt];
    syncHist();
    try { input.setSelectionRange(input.value.length, input.value.length); } catch (e) {}
  }
  // mousedown is where the focus moves, so that is where it is refused: the caret stays
  // in the editable instead of being parked on the button, which is what makes a walk
  // back through the history leave you able to type. ccbb refuses it the same way.
  // (The row itself survives either way — these buttons are inside .input-inner, so
  // :focus-within still holds. Removing this handler fails nothing in the suite; it is
  // here because the caret is the point, not because the row would vanish.)
  Q('.input-tools').addEventListener('mousedown', function (e) {
    if (e.target.closest('.hist-btn,.exp-btn')) e.preventDefault();
  });
  // Clicking anywhere in the composer's frame — the padding, the gap beside the button —
  // means "I want to type here". Without this those pixels just drop the focus.
  Q('.input-row').addEventListener('mousedown', function (e) {
    if (e.target === input || e.target.closest('button')) return;
    e.preventDefault();
    input.focus();
  });
  histPrev.addEventListener('click', function () { histWalk(-1); input.focus(); });
  histNext.addEventListener('click', function () { histWalk(1); input.focus(); });
  ON_HISTORY = seedHistory;

  // — maximize —
  function setMax(on) {
    root.classList.toggle('input-max', !!on);
    expBtn.innerHTML = on ? '&#10063;' : '&#9633;';
    expBtn.title = on ? 'Shrink the composer back' : 'Expand the composer';
    input.focus();
  }
  expBtn.addEventListener('click', function () { setMax(!root.classList.contains('input-max')); });

  input.addEventListener('keydown', function (e) {
    // Ctrl/Cmd+Enter sends and Enter is a newline — the binding ccbb web's own
    // composer uses. Enter-sends costs you the message every time you reach for a
    // second line, and this is where long prompts get written.
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey) {
      e.preventDefault();
      return submit();
    }
    // ccbb binds no arrow key here, with or without a modifier: the composer is a
    // multi-line editor — maximized it is the whole view — and up/down belong to the
    // caret. History is on the buttons in both clients.
    if (e.key === 'Escape' && !e.isComposing) {
      e.preventDefault();
      // Escape backs out of the maximized composer first; only from the normal one
      // does it reach the session and interrupt the turn.
      if (root.classList.contains('input-max')) return setMax(false);
      send({ op: 'interrupt' });
    }
  });
  var log = Q('.mx-log');
  log.addEventListener('scroll', function(){if(log.clientHeight)following=nearBottom();});
  log.addEventListener('wheel', function(e){if(e.deltaY < 0)following=false;}, {passive:true});
  logObserver = new ResizeObserver(function(){pinBottom();});
  logObserver.observe(log); logObserver.observe(log.firstChild);
  gapObserver = new IntersectionObserver(function(entries){
    if (!following && entries.some(function(e){return e.isIntersecting && e.target.isConnected;})) loadOlder(false);
  }, {root:log});
  syncHist();
  var modeSel = Q('.mx-mode');
  if (modeSel) modeSel.addEventListener('change', function (e) {
    send({ op: 'set_mode', mode: e.target.value });
  });
  var titleLabel = Q('.mx-bar .label');
  if (titleLabel) titleLabel.addEventListener('click', function(){
    if (Q('.mx-title-input')) return;
    var input = el('input', 'mx-title-input');
    input.value = sessionName(S.info); titleLabel.hidden = true; titleLabel.after(input);
    input.focus(); input.select();
    var finished = false;
    function finish(save){
      if (finished) return; finished = true;
      var name = input.value.trim(); input.remove(); titleLabel.hidden = false;
      if (save && name && name !== sessionName(S.info)) send({op:'rename',title:name});
    }
    input.addEventListener('blur', function(){finish(true);});
    input.addEventListener('keydown', function(e){if(e.key==='Enter'){e.preventDefault();finish(true);}else if(e.key==='Escape')finish(false);});
  });
  var stopBtn = Q('.mx-stop');
  if (stopBtn) stopBtn.addEventListener('click', function () { send({ op: 'interrupt' }); });
  var killBtn = Q('.stop-btn');
  if (killBtn) killBtn.addEventListener('click', function () { send({ op: 'interrupt' }); });
  // A pane dragged narrower changes what fits with no session event behind it, and
  // nothing else would repaint the row.
  if (typeof onFootResize === 'function') onFootResize(Q('.sv-foot .sl'), paintChrome);
  if (opts.snapshot) {
    reset(opts.snapshot);
    if (S.info.agent === 'codex') {
      var activityPending = false;
      activityTimer = setInterval(function(){
        if (dead || activityPending) return;
        activityPending = true;
        fetch(ccbbApi('/api/codex/activity/' + encodeURIComponent(S.info.nativeId)))
          .then(function(r){if(!r.ok)throw new Error('Activity unavailable');return r.json();})
          .then(function(activity){if(!dead){Object.assign(S.info,activity);paintChrome();}})
          .catch(function(){})
          .finally(function(){activityPending=false;});
      }, 3000);
    }
    var compose = Q('.input-area');
    if (compose) { compose.hidden = true; compose.style.display = 'none'; }
  } else connect();
  loadSub();
  subTimer = setInterval(loadSub, 60000);
  chromeTimer = setInterval(function () { if (!document.hidden) paintChrome(); }, 10000);
  input.focus();
}
// A deliberate debug surface. The terminal client could be watched through tmux;
// a page cannot, so socket state and the event sequence are published here rather
// than dug out of closures by whatever is inspecting it — the reconnect test in
// test/verify.js drives the client through exactly this. Per instance now, because
// two views on one page are two sockets and two sequences.
var handle = {
  seq: function () { return S.seq; },
  live: function () { return !!(WS && WS.readyState === 1); },
  drop: function () { if (WS) WS.close(); },
  errors: ERRORS,
  state: function () { return S; },
  session: SESSION,
  onVisible: pinBottom,
  // Closing a view must take the socket AND the reconnect timer with it. The timer
  // is the one that bites: left running it re-opens a socket for a view that no
  // longer exists, so the mux goes on counting a client nobody can see and the
  // session never looks idle again.
  // closeSession says the VIEW was closed, not that the page went away — the mux
  // ends the session if that leaves nobody attached. Off by default, and the
  // standalone page never passes it: a reload there is a reload, and a session that
  // died because you refreshed its page would be worse than no auto-stop at all.
  destroy: function (o) {
    if (o && o.closeSession) send({ op: 'close' });
    dead = true;
    if (subTimer) clearInterval(subTimer);
    if (chromeTimer) clearInterval(chromeTimer);
    if (scrollFrame != null) cancelAnimationFrame(scrollFrame);
    if (logObserver) logObserver.disconnect();
    if (gapObserver) gapObserver.disconnect();
    if (activityTimer) { clearInterval(activityTimer); activityTimer = null; }
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
    if (busyTimer) { clearInterval(busyTimer); busyTimer = null; }
    document.removeEventListener('visibilitychange', onVisible);
    if (WS) { try { WS.onclose = null; WS.close(); } catch (e) {} WS = null; }
    root.innerHTML = '';
  },
};
wire();
return handle;
};
})();
`;

// The CLI's spinner vocabulary, baked in at assembly time. ccbb-mux.js owns the lists —
// the terminal client reads them straight out of the same export — so the two clients
// cannot spin on different words, and neither file has to be edited twice to add one.
const APP_JS = APP_JS_SRC
  .replace('__SPIN_VERBS__', () => JSON.stringify(require('./ccbb-mux').SPIN_VERBS))
  .replace('__SPIN_FRAMES__', () => JSON.stringify(require('./ccbb-mux').SPIN_FRAMES));

// The standalone page. A thin caller of the factory — it parses the session out of
// its own URL, mounts one view, and republishes that view's debug handle as
// window.ccbb so the suites can drive it the way they always have. The two global
// error listeners stay HERE rather than in the factory: a syntax error in the page
// bundle happens outside any view, and inside the factory it would land nowhere.
const BOOT_JS = `
(function () {
'use strict';
var qs = new URLSearchParams(location.search);
// /s/<id> is a running session; /h/claude/<id> and /h/codex/<thread> one that is not,
// read-only from its transcript (the same snapshot ccbb web opens such a row with).
// /m/ in front of either is the phone's dress: PHONE_CSS and the viewport sync.
var HERE = location.pathname.match(/^(.*?)(?:\\/m)?\\/(?:s|h\\/(claude|codex))\\/([^/]+)$/) || [];
var BASE = HERE[1] || '', AGENT = HERE[2] || '', ID = decodeURIComponent(HERE[3] || '');
// Framed by another app on this origin (zdte's Agent page): no bar of our own — the host
// has one — and what the bar's X and a missing session would do is the host's to do.
var EMBED = qs.get('embed') === '1';
var theme = qs.get('theme');
if (theme === 'dark' || theme === 'light') document.documentElement.setAttribute('data-theme', theme);
// The host's theme changed: follow it in place (a reload would lose the draft).
window.addEventListener('message', function (e) {
  var d = e.data;
  if (!EMBED || e.source !== window.parent || e.origin !== location.origin) return;
  if (d && d.host === 'theme' && (d.theme === 'dark' || d.theme === 'light'))
    document.documentElement.setAttribute('data-theme', d.theme);
});
var errors = [];
window.addEventListener('error', function (e) { errors.push(String(e.message)); });
window.addEventListener('unhandledrejection', function (e) { errors.push(String(e.reason)); });
function tell(what) {
  if (EMBED && window.parent !== window) window.parent.postMessage({ ccbb: what, session: ID }, location.origin);
}
function open(snapshot) {
  var view = window.createMuxView(document.getElementById('app'), {
    base: BASE,
    session: AGENT === 'codex' ? 'codex:' + ID : ID,
    token: qs.get('token') || '',
    label: qs.get('label') || (EMBED ? 'embed' : 'web'),
    machine: __MACHINE__,
    bar: !EMBED,
    aliased: true,
    snapshot: snapshot || null,
    onExit: EMBED ? function () { tell('exit'); } : null,
    // /exit and the stops: the host ends the session.
    onEnd: EMBED ? function () { tell('end'); } : null,
    onMissing: EMBED ? function () { tell('missing'); } : null,
    onGone: EMBED ? function () { tell('missing'); } : null,
    onEnded: EMBED ? function () { tell('exit'); } : null,
  });
  view.errors.push.apply(view.errors, errors);
  errors = view.errors;
  window.ccbb = view;
}
if (!AGENT) return open(null);
var hurl = BASE + '/api/' + AGENT + '/history/' + encodeURIComponent(ID);
fetch(hurl + '?win=5,25').then(function (r) { return r.json(); }).then(function (snap) {
  if (!snap || snap.error || !snap.state) throw new Error((snap && snap.error) || 'no history');
  snap.historyUrl = hurl;
  snap.state.live = false;
  open(snap);
}).catch(function (e) {
  var p = document.createElement('p');
  p.className = 'mx-none';
  p.textContent = 'No transcript to show (' + e.message + ').';
  document.getElementById('app').appendChild(p);
  tell('missing');
});
})();
`;

// ccbb-web.js owns the stylesheet and the two page helpers (asTextarea, toggleTool)
// that this client's composer and tool cards are built out of. Required LAZILY: the
// dependency runs the other way at load time — ccbb-web.js requires this file for
// mount() — and a top-level require here would be a cycle that hands back a
// half-built module. Embedded, the host already put both on the page; only the
// standalone page needs them, and only when it is actually served.
// ccbb-web.js HANDS these over (setHostAssets, at the bottom of its module) rather
// than being required back for them. A lazy require looked like it broke the cycle and
// did not: ccbb-web.js requires this file while it is still evaluating, so a require
// that runs any earlier than the first HTTP request gets an exports object with
// neither constant on it yet — which is how the standalone page shipped with no
// stylesheet and no asTextarea, and the client threw on its first line.
var HOST = {};
function setHostAssets(a) { HOST = a || {}; }
function host() {
  if (HOST.APP_CSS) return HOST;
  try { return require('./ccbb-web'); } catch (e) { return {}; }
}
function hostCss() { return host().APP_CSS || ''; }
// The ccbb server's name, for titling output that leaves the page. The mux has no
// identity of its own; standalone it borrows ccbb's, and without that it is nameless.
function machineName() {
  try { return require('./ccbb-common').serverIdentity().name || ''; } catch (e) { return ''; }
}
function hostJs() { return host().SHARED_JS || ''; }

// Every page: the dark palette, for ?theme=dark (ccbb-mobile.js's own, so the two read
// alike), and the line a history page shows when there is no transcript to show.
const THEME_CSS = `
:root[data-theme=dark] {
  color-scheme: dark;
  --bg:#1c1b19; --bg-alt:#262523; --surface:#232220; --ink:#e6e3db; --ink-soft:#a8a49a;
  --ink-faint:#7d7a72; --line:#37352f; --line-soft:#2d2c28; --accent:#e08b6b; --accent-soft:#3a2b24;
  --code-bg:#232220; --warn:#e8944a; --ok:#3fb950; --err:#f85149;
}
.mx-none { margin: 40px 24px; color: var(--ink-soft); }
`;

// The phone page (/m/…): the mux panel as ccbb-mobile.js dresses it — the composer's
// gutters and 16px input (smaller makes iOS zoom on focus) — on a root (#app, which the
// factory makes the .muxv itself) that follows the
// visible viewport (VIEWPORT_JS sets --app-h/--app-top, body.kb while the keyboard is up).
// The home-indicator inset is padded only with the keyboard down; up, the keyboard covers it.
const PHONE_CSS = `
:root { --safe-b: env(safe-area-inset-bottom); --full-h: 100dvh; }
html, body { overscroll-behavior: none; overflow: hidden; }
body > #app.muxv { position: fixed; top: var(--app-top, 0px); left: 0; right: 0;
  height: var(--app-h, var(--full-h)); box-sizing: border-box; }
body:not(.kb) > #app.muxv { padding-bottom: var(--safe-b); }
#app.muxv .input-area { padding: 8px 10px; }
#app.muxv .input-box { font-size: 16px; }
#app.muxv .mx-wrap { padding: 0 10px; }
`;

// The standalone page: the shell the factory mounts into, plus the two
// stylesheets. PAGE_CSS is the half an embedded view must NOT have — inside
// ccbb-web.js the host owns the body.
const APP_HTML = `<!DOCTYPE html>
<html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="color-scheme" content="light">
<title>ccbb mux</title>
<script src="https://cdn.jsdelivr.net/npm/marked@12.0.2/marked.min.js" integrity="sha384-/TQbtLCAerC3jgaim+N78RZSDYV7ryeoBCVqTuzRrFec2akfBkHS7ACQ3PQhvMVi" crossorigin="anonymous"></script>
<script src="https://cdn.jsdelivr.net/npm/@highlightjs/cdn-assets@11.12.0/highlight.min.js" integrity="sha384-wjfDDhOPPdjtva8vWBhWeVprSpmxisEu5aYT3q1JyACqXpdKpo3PWZTMVq24MBix" crossorigin="anonymous"></script>
<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/highlight.js@11.12.0/styles/github.min.css" integrity="sha384-eFTL69TLRZTkNfYZOLM+G04821K1qZao/4QLJbet1pP4tcF+fdXq/9CdqAbWRl/L" crossorigin="anonymous">
<style>__CCBB_CSS__</style>
<style>__APP_CSS__</style>
<style>__PAGE_CSS__</style>
<style>__THEME_CSS__</style>
</head><body>
<div id="app"></div>
<script>__SHARED_JS__</script>
<script>__APP_JS__</script>
<script>__BOOT_JS__</script>
</body></html>`;

// The index. Deliberately server-rendered and static: it is a list of links, and
// giving it the client's socket machinery would mean a second protocol consumer
// to keep correct for no gain.
function listPage(sessions, token) {
  const q = token ? `?token=${encodeURIComponent(token)}` : '';
  const rows = sessions.length ? sessions.map(s => {
    const esc = t => String(t == null ? '' : t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    const bits = [s.status, s.model, `${s.messages} msg`, s.clients ? `${s.clients} client${s.clients === 1 ? '' : 's'}` : null]
      .filter(Boolean).join(' · ');
    return `<a class="row" href="s/${encodeURIComponent(s.id)}${q}">
      <span>${esc(s.label || String(s.nativeId || s.id).replace(/^codex:/, '').slice(0, 8))}</span>
      <span class="id">${esc(s.cwd)}</span>
      <span style="margin-left:auto" class="id">${esc(bits)}</span></a>`;
  }).join('') : '<p class="id">No sessions. Start one with <code>ccbb new</code>.</p>';
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light"><title>ccbb mux</title>
<style>${hostCss()}</style><style>${APP_CSS}</style><style>${PAGE_CSS}</style></head><body>
<div class="muxv plain"><div class="sessions"><h1>ccbb mux</h1>${rows}</div></div></body></html>`;
}

// ── Mounting ─────────────────────────────────────────────────────────────────
// Returns a handler for the requests the mux's own /api routes did not claim.
// Truthy return means "handled"; falsy lets the mux fall through to its 404, so
// adding the UI cannot change the behaviour of the API.
function mount(mux) {
  // Built on the first request, not here: mount() runs from the Mux constructor, which
  // can be reached while ccbb-web.js is still loading, and the host assets are not on
  // its exports until it finishes. Memoized after that.
  // Two pages: the desktop one, and the phone's (/m/…), which adds PHONE_CSS and the
  // viewport sync. Each with its own policy, since the policy hashes the page's scripts.
  const pages = {}, csps = {};
  const pageHtml = (phone) => pages[phone] || (pages[phone] = APP_HTML
    .replace('__CCBB_CSS__', () => hostCss()).replace('__SHARED_JS__', () => hostJs())
    .replace('__APP_CSS__', () => APP_CSS)
    .replace('__PAGE_CSS__', () => PAGE_CSS + (phone ? PHONE_CSS : ''))
    .replace('__THEME_CSS__', () => THEME_CSS)
    .replace('__APP_JS__', () => APP_JS)
    .replace('__BOOT_JS__', () => (phone ? require('./ccbb-viewport').VIEWPORT_JS + '\n' : '') + BOOT_JS)
    // After BOOT_JS is in, since that is where the placeholder lives.
    .replace('__MACHINE__', () => JSON.stringify(machineName())));
  // The session page's script policy, from the finished page: its CDN scripts by exact
  // URL (each pinned and checked by its integrity hash as well) and its inline scripts
  // by their hashes. Nothing else runs — not a script a reply manages to inject, not an
  // inline handler, not eval. The hashes are of the page as served, so they follow
  // every edit to the scripts without anyone keeping a list.
  const sessionCsp = (phone) => csps[phone] || (csps[phone] = (() => {
    const h = pageHtml(phone);
    const srcs = [...h.matchAll(/<script src="([^"]+)"/g)].map(m => m[1]);
    const inline = [...h.matchAll(/<script>([\s\S]*?)<\/script>/g)]
      .map(m => "'sha256-" + require('crypto').createHash('sha256').update(m[1], 'utf8').digest('base64') + "'");
    return "script-src 'self' " + [...srcs, ...inline].join(' ') + "; frame-ancestors 'self'; object-src 'none'; base-uri 'none'";
  })());
  // subPath is the path with the host's prefix already stripped. Standalone there is
  // no prefix and req.url is the whole of it; under ccbb web it is /mux/... and only
  // the caller knows how much to remove.
  return function (req, res, subPath) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return false;
    let p = subPath;
    if (!p) { try { p = new URL(req.url, 'http://x').pathname; } catch { return false; } }
    // The list is static (no scripts at all) and says only who may frame it and that there
    // are no plugins or <base> to retarget it. The session page adds its script-src
    // (sessionCsp). That one is inherited by the srcdoc frames //ihtml documents render
    // in, so a document's own scripts do not run on this page — ccbb web's app page,
    // which has no script-src, still runs them in their sandboxed frame.
    const html = (body, csp) => {
      const b = Buffer.from(body);
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-length': b.length,
        'cache-control': 'no-store',
        'content-security-policy': csp || "frame-ancestors 'self'; object-src 'none'; base-uri 'none'",
        'referrer-policy': 'no-referrer' });
      res.end(req.method === 'HEAD' ? undefined : b);
      return true;
    };
    // The public name never puts the token in a URL: it signs in with a cookie, and a
    // ?token= there is refused outright, so links carrying it would only leak it.
    const pub = require('./ccbb-common').isPublicRequest(req);
    if (ATTACH_PATHS.includes(p)) return html(listPage(mux.list(), pub ? null : mux.token));
    const m = PAGE_PATH.exec(p);
    if (m) { const phone = !!m[1]; return html(pageHtml(phone), sessionCsp(phone)); }
    return false;
  };
}

// ── Mux sessions in ccbb web's list ──────────────────────────────────────────
// The mux runs inside `ccbb web` — same process, same port — so this is a shape
// conversion and nothing more. It used to be a client: an address file, a token
// header, an HTTP hop with a timeout, a 2s poll and a cache to hide the latency.
// All of it existed to reach another process, and none of it survived that process
// going away.
// The mux's sessions, shaped like ccbb's own rows so the two can be merged into one
// list. A plain synchronous map over mux.list() — the mux is in this process now, so
// the HTTP hop, the 1.5s timeout, the poll and the cache that stood between this and
// the truth are all gone, and with them the window where the list was stale.
function muxRows(mux) {
  if (!mux) return [];
  return mux.list().map(x => ({
    sessionId: x.id, agent: x.agent || 'claude',
    title: x.title || x.label || '',
    titlePending: !!x.titlePending,
    live: x.status !== 'exited',
    liveStatus: x.status || null,
    projectPath: x.cwd || '',
    startedAt: x.startedAt || null,
    lastActivity: x.lastActivity || null,
    totalCost: x.cost ?? null,
    totalTokens: x.tokens ?? null,
    turns: x.turns || 0,
    mux: true,
    muxClients: x.clients || 0,
    muxPending: x.pending || 0,
    owner: x.owner || null,
  }));
}

// Merge those rows into a getSessions() payload, in place.
//
// A mux session runs a real child with --session-id, or resumes one in place under
// its existing id, so it writes an ordinary transcript and the disk scan may already
// have found it — from DISK, and so without knowing that it is live or how to open
// it. Merging on the session id is what keeps that from becoming two rows for one
// session.
function mergeMuxRows(payload, mux) {
  const rows = muxRows(mux);
  if (!rows.length || !payload || !Array.isArray(payload.sessions)) return payload;
  const at = new Map(payload.sessions.map((x, i) => [x.sessionId, i]));
  for (const r of rows) {
    const i = at.get(r.sessionId);
    if (i == null) { payload.sessions.push(r); continue; }
    Object.assign(payload.sessions[i], {
      mux: true, live: r.live, liveStatus: r.liveStatus,
      muxClients: r.muxClients, muxPending: r.muxPending, owner: r.owner,
      title: require('./ccbb-common').muxTitle(payload.sessions[i], r),
      lastActivity: r.lastActivity || payload.sessions[i].lastActivity,
    });
  }
  return payload;
}

module.exports = { setHostAssets, mount, APP_CSS, PAGE_CSS, APP_JS, BOOT_JS, APP_HTML, listPage, PAGE_PATH,
  muxRows, mergeMuxRows };
