'use strict';
// ── ccbb-mux.js ──────────────────────────────────────────────────────────────
// The multiplexer: one `claude` child per session, N controllers attached to it.
//
// Claude Code has exactly two output personalities and you get one of them: the
// interactive TUI, or `--print --output-format stream-json`. They are mutually
// exclusive — under a TTY the stream-json flag is silently ignored and the TUI
// takes stdout with no tee. So a session ccbb wants to *render itself* has to be
// a session ccbb *started* in JSON mode. That's what lives here.
//
// The shape:
//
//     claude child  ←NDJSON→  Session  ←ccbb protocol/WS→  web client
//                                 ↑                    ↘   terminal client
//                             event log                 …
//
// The Session is the SOLE writer of the child's stdin and the SOLE reader of its
// stdout. It normalizes the CLI's stream-json into one canonical event log + a
// derived snapshot, and every client renders that. Clients never see raw
// stream-json. This is deliberate: if each client parsed the CLI protocol on its
// own they would drift, and every rendering bug would cost two fixes.
//
// Three things here are load-bearing and easy to get wrong:
//
//   1. Control requests need EXACTLY ONE response. `can_use_tool` (permissions
//      and AskUserQuestion) and `request_user_dialog` each carry a request_id the
//      child is blocked on. With N controllers that's a claim race — see
//      answerRequest(): compare-and-set, first answer wins, everyone else is told
//      who won so their card can dismiss.
//   2. The child exits when stdin closes. Zero attached clients is a NORMAL
//      state, so stdin stays open for the child's whole life regardless of who is
//      watching.
//   3. Late joiners must not see a half-session. Every client event is numbered,
//      so an attach is either a full snapshot or a delta replay from `sinceSeq` —
//      and a seq is only meaningful with the `epoch` it was counted in, because a
//      restarted mux resumes the same session id with a ring that counts from 1.
//
// Protocol notes that came out of reading the VS Code extension's own bundle and
// then verifying against a live child (see ccbb-mux-plan.md):
//   • `--permission-prompt-tool stdio` is the switch that turns permission
//     prompts into in-band control_requests instead of TUI dialogs. Without it
//     none of this works.
//   • AskUserQuestion is a TOOL, not a dialog. You answer it by ALLOWING the tool
//     with a rewritten input — see answersToUpdatedInput().
//   • `--replay-user-messages` echoes accepted user turns back on stdout, so all
//     clients learn the real submission order from the child rather than from
//     their own optimistic echo.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

const common = require('./ccbb-common');
const { TodoList, TODO_TOOLS, tasksDir, stripTodoBlock, hasTodoBlock } = require('./ccbb-todos');
const { CLAUDE_DIR } = common;

const MUX_DIR = path.join(process.env.CCBB_HOME || CLAUDE_DIR, 'ccbb-mux');       // logs + the daemon's address file
// 8590/8592 are already spoken for by `ccbb web` and the peer ssh forwards.
const DELTA_COALESCE_MS = 50;      // token deltas are batched to this cadence per client
const LOG_RING = 5000;             // client events kept in memory for sinceSeq replay
const HISTORY_SEED = 1200;         // transcript turns replayed into a --resume, newest-last
const SUBAGENT_SEED = 200;        // records per subagent thread replayed into a --resume, newest-last
const AGENT_CALLS = new Set(['Agent', 'Task']);

// Two record lists, each already in time order, merged by timestamp. A record with no
// timestamp keeps its place in the main list.
function mergeByTime(main, extra) {
  const ts = j => { const t = Date.parse(j && j.timestamp); return isNaN(t) ? null : t; };
  const out = [];
  let k = 0;
  for (const j of main) {
    const t = ts(j);
    if (t != null) while (k < extra.length && (ts(extra[k]) || 0) <= t) out.push(extra[k++]);
    out.push(j);
  }
  while (k < extra.length) out.push(extra[k++]);
  return out;
}
const THINK_COALESCE_MS = 400;     // the child's thinking-token counter, batched to this

// The CLI's spinner vocabulary, and the past-tense verbs it closes a turn with. The
// exact lists are not published; these are the ones the fidelity capture turned up.
// They live HERE, in the module both clients require, because both draw the spinner —
// the terminal one has since ccbb-mux-tui.js was written, the web one now too — and two
// copies would drift the moment either learned a new word.
const TURN_VERBS = ['Baked', 'Worked', 'Crunched', 'Cogitated', 'Meandered', 'Puzzled',
  'Mustered', 'Simmered', 'Percolated', 'Noodled', 'Pondered', 'Mulled'];
const SPIN_VERBS = ['Mulling', 'Meandering', 'Puzzling', 'Mustering', 'Simmering',
  'Percolating', 'Noodling', 'Pondering', 'Baking'];
const SPIN_FRAMES = ['\u273d', '\u273b', '\u2733', '\u2736', '\u2737', '\u2735'];

function uuid() { return crypto.randomUUID(); }
function nowIso() { return new Date().toISOString(); }
function ensureDir(d) {
  try { fs.mkdirSync(d, { recursive: true, mode: 0o700 }); } catch {}
  // Made by something else first (ccbb web's address file, an older ccbb) at the umask's
  // 0755: the raw logs in it are nobody else's to list.
  if (d === MUX_DIR) try { if ((fs.statSync(d).mode & 0o077) !== 0) fs.chmodSync(d, 0o700); } catch {}
}

// ── The child's command line ──────────────────────────────────────────────────
// Every flag here was checked against a live child; the whole line spawns and
// emits system/init together, which is not a given (the CLI does reject some flag
// pairs outright — `canUseTool` alongside `permissionPromptToolName` throws).
//
//   --verbose                   stream-json emits only `result` without it
//   --include-partial-messages  token deltas → live typing in every client
//   --replay-user-messages      accepted user turns echo back (ordering authority)
//   --include-hook-events       hook_started / hook_progress / hook_response
//   --forward-subagent-text     subagent text+thinking, not just tool blocks
//   --permission-prompt-tool stdio   permissions arrive as control_request
// Which `claude` to run is the caller's to say, every time. One host has `claude`,
// `claude.pass` and `claude.aws` side by side — different accounts, different bills —
// and a mux that quietly picked `claude` would start sessions on the wrong one with no
// sign of it anywhere. Resolved here, not in spawn(): a missing binary would otherwise
// surface as a session stuck in 'starting' with a one-line stderr nobody reads.
function resolveBin(bin) {
  bin = String(bin || '').trim();
  if (!bin) { const e = new Error('no binary given — pass --bin <name|path> (claude, claude.pass, claude.aws, …)'); e.code = 'EINVAL'; throw e; }
  const runnable = f => { try { return fs.statSync(f).isFile() && (fs.accessSync(f, fs.constants.X_OK), true); } catch { return false; } };
  if (bin.includes('/')) {
    const f = path.resolve(bin);
    if (runnable(f)) return f;
  } else {
    for (const d of String(process.env.PATH || '').split(path.delimiter)) {
      if (d && runnable(path.join(d, bin))) return bin;
    }
  }
  const e = new Error(`binary '${bin}' not found${bin.includes('/') ? '' : ' on PATH'} or not executable`);
  e.code = 'EINVAL'; throw e;
}

// Every claude*/codex* executable on PATH, first hit per name — what the new-session
// dialog offers. Names, not paths, because that is what resolveBin is handed back.
function scanBins() {
  const seen = new Map();
  for (const d of String(process.env.PATH || '').split(path.delimiter)) {
    let names; try { names = fs.readdirSync(d); } catch { continue; }
    for (const n of names) {
      if (seen.has(n) || !/^(claude|codex)/i.test(n)) continue;
      const f = path.join(d, n);
      try { if (!fs.statSync(f).isFile()) continue; fs.accessSync(f, fs.constants.X_OK); } catch { continue; }
      seen.set(n, { name: n, path: f, agent: agentOfBin(n) });
    }
  }
  return [...seen.values()].sort((a, b) => a.name.localeCompare(b.name));
}

// The path a binary name runs as here: the key "per binary" settings are kept under.
// Not realpath — claude.pass, claude.aws and claude.dsa are all symlinks to claude.sh
// and are three different binaries; not the basename either — ~/bin/claude and
// ~/.local/bin/claude are two. The dialog sends names, the CLI sends paths; both land here.
function binKey(bin) {
  bin = String(bin || '').trim();
  if (!bin) return '';
  if (bin.includes('/')) return path.resolve(bin);
  for (const d of String(process.env.PATH || '').split(path.delimiter)) {
    const f = d && path.join(d, bin);
    try { if (f && fs.statSync(f).isFile()) return path.resolve(f); } catch {}
  }
  return bin;
}

// "Compact at": the context size, in tokens, a session auto-compacts at. Claude takes it
// as CLAUDE_CODE_AUTO_COMPACT_WINDOW (clamped to the model's window), Codex as the
// thread's model_auto_compact_token_limit. 200k, 1.5m, 200000; 'default' = leave it.
// Returns a token count, null for default, or throws EINVAL.
const COMPACT_MIN = 10000, COMPACT_MAX = 4000000;
function parseCompactAt(v) {
  if (v == null || v === '' || /^(default|off|none)$/i.test(String(v).trim())) return null;
  const m = /^(\d+(?:\.\d+)?)\s*([km]?)$/i.exec(String(v).trim());
  const n = m && Math.round(Number(m[1]) * ({ k: 1e3, m: 1e6 }[m[2].toLowerCase()] || 1));
  if (!n || n < COMPACT_MIN || n > COMPACT_MAX) {
    const e = new Error(`compact-at must be a token count between 10k and 4m (got '${v}')`); e.code = 'EINVAL'; throw e;
  }
  return n;
}

// What the new-session dialog last chose, per binary (binKey): the dialog's default
// next time. Only the dialog reads it back — the CLI applies an explicit flag or nothing.
const NEW_SESSION_FILE = () => path.join(MUX_DIR, 'new-session.json');
function readNewSessionPrefs() {
  try { const j = JSON.parse(fs.readFileSync(NEW_SESSION_FILE(), 'utf8')); return j && typeof j === 'object' ? j : {}; } catch { return {}; }
}
function rememberCompactAt(bin, n) {
  const key = binKey(bin); if (!key) return;
  const j = readNewSessionPrefs(); j.compactAt = j.compactAt || {};
  if (n == null) delete j.compactAt[key]; else j.compactAt[key] = n;
  ensureDir(MUX_DIR);
  const tmp = NEW_SESSION_FILE() + '.' + process.pid + '.tmp';
  try { fs.writeFileSync(tmp, JSON.stringify(j, null, 1), { mode: 0o600 }); fs.renameSync(tmp, NEW_SESSION_FILE()); } catch {}
}
function rememberedCompactAt(bin) {
  const v = (readNewSessionPrefs().compactAt || {})[binKey(bin)];
  return Number.isFinite(v) ? v : null;
}

// ── Owned sessions ───────────────────────────────────────────────────────────
// A session another program created and drives (zdte's agent) — `owner` on create. The
// creator gets a key back, once, in the create response; the page can still type into
// the session, but everything that changes what the session IS — its mode, its model,
// whether it runs, resuming or forking it — needs that key, and a request the session
// would park for a person is answered on the spot (see onControlRequest). The key
// itself is never stored: only its hash, keyed by session id, so a mux restart (which
// ends the child; the creator resumes it) still knows whose session it was.
// A creator may bring its own key (x-ccbb-owner-key, 64 hex) for a NEW id instead of
// being handed one: stored before it asks, the key survives a create reply that never
// arrives. A retry of that create (same sessionId, same key) while the session runs
// answers that session; a caller's key never claims an id that is already owned.
const OWNERS_FILE = () => path.join(MUX_DIR, 'owners.json');
// Internal callers (stopAll on the way out) act for nobody and are never refused.
const SYS = Symbol('ccbb-mux-system');
function hashKey(k) { return crypto.createHash('sha256').update(String(k)).digest('hex'); }
function readOwners() {
  try { const j = JSON.parse(fs.readFileSync(OWNERS_FILE(), 'utf8')); return j && typeof j === 'object' ? j : {}; } catch { return {}; }
}
function writeOwners(j) {
  ensureDir(MUX_DIR);
  const tmp = OWNERS_FILE() + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(j, null, 1), { mode: 0o600 });
  fs.renameSync(tmp, OWNERS_FILE());
}
function setOwner(id, owner, keyHash) {
  const j = readOwners(); j[id] = { owner, keyHash, at: nowIso() }; writeOwners(j);
}
// The record without its hash: what a list row may say about a session on disk.
function ownerOf(id) { const r = readOwners()[id]; return r && r.owner ? r.owner : null; }
// Constant-time against the stored hash. A missing or empty key is simply wrong.
function keyMatches(rec, key) {
  if (!rec || typeof key !== 'string' || !key) return false;
  const a = Buffer.from(hashKey(key), 'hex'), b = Buffer.from(String(rec.keyHash || ''), 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function ownerError(what) {
  const e = new Error(`this session is driven by its owner — ${what} needs the owner key`);
  e.code = 'EPERM'; return e;
}
// What a locked session may still run as a slash command from the page: the ones that
// report, plus /compact (allowed outright, like the compact op). Anything else — /model,
// /permissions, /clear, /config, a plugin's own — changes the session behind its owner.
const OWNED_SLASH_OK = new Set(['compact', 'context', 'cost', 'usage', 'status', 'help', 'todos']);

// Create on the PUBLIC name (common.isPublicRequest): presets only. A preset is what the
// new-session dialog offers — a claude* binary on this host's PATH (scanBins), by name or
// by the path the dialog shows — with the dialog's own choices: model, effort, mode,
// working directory, Compact at, a name, and resume/fork of a session. No binary from
// anywhere else, no extra arguments, no environment, no ownership: launching an
// arbitrary program with arbitrary arguments stays a thing only this host can ask for.
// Codex is refused outright until its threads can be locked down (see create).
const PUBLIC_CREATE_KEYS = new Set(['agent', 'bin', 'model', 'effort', 'permissionMode', 'cwd',
  'compactAt', 'name', 'label', 'resume', 'fork']);
function presetsOnly(o) {
  const refuse = msg => { const e = new Error(msg + ' (presets only on the public name)'); e.code = 'EPERM'; throw e; };
  const extra = Object.keys(o).filter(k => !PUBLIC_CREATE_KEYS.has(k) && o[k] !== undefined && o[k] !== null && o[k] !== false && o[k] !== '');
  if (extra.length) refuse('not allowed: ' + extra.join(', '));
  if (o.agent === 'codex' || agentOfBin(o.bin) === 'codex') refuse('Codex sessions cannot be started here');
  if (o.agent && o.agent !== 'claude') refuse('unknown agent');
  const bin = String(o.bin || '').trim();
  const preset = bin && scanBins().find(b => b.agent === 'claude' && (b.name === bin || b.path === bin));
  if (!preset) refuse(bin ? `'${bin}' is not one of the binaries offered here` : 'a binary is required');
  o.bin = preset.name;
  // No bypassPermissions from outside, and no default that might be it (a settings
  // defaultMode): a remote session always asks before it acts.
  if (o.permissionMode === 'bypassPermissions') refuse('bypassPermissions is not allowed');
  if (!o.permissionMode) o.permissionMode = 'default';
}

// The models the dialog offers. Claude has no list to ask for: these are the CLI's own
// aliases, which a wrapper's ANTHROPIC_DEFAULT_*_MODEL maps (claude.dsa → DSA-Max…),
// and the [1m] ones are where a Compact at over 200K means anything.
const CLAUDE_MODELS = [
  { id: 'opus', name: 'Opus' }, { id: 'opus[1m]', name: 'Opus 1M' }, { id: 'sonnet', name: 'Sonnet' },
  { id: 'sonnet[1m]', name: 'Sonnet 1M' }, { id: 'haiku', name: 'Haiku' }, { id: 'fable', name: 'Fable' },
];

// `~` expanded and the result required to be a directory — a typo'd cwd would otherwise
// spawn in it anyway (claude) or fail deep inside an RPC (codex).
function resolveCwd(cwd) {
  if (!cwd) return cwd;
  let d = String(cwd).trim();
  if (d === '~' || d.startsWith('~/')) d = path.join(os.homedir(), d.slice(1));
  d = path.resolve(d);
  let st; try { st = fs.statSync(d); } catch {}
  if (!st || !st.isDirectory()) { const e = new Error(`working directory '${cwd}' ${st ? 'is not a directory' : 'does not exist'}`); e.code = 'EINVAL'; throw e; }
  return d;
}

function buildArgs(opt) {
  const a = [
    '--print',
    '--output-format', 'stream-json',
    '--input-format', 'stream-json',
    '--verbose',
    '--include-partial-messages',
    '--replay-user-messages',
    '--include-hook-events',
    '--forward-subagent-text',
    '--permission-prompt-tool', 'stdio',
  ];
  // --session-id is REFUSED alongside --resume unless --fork-session comes with it:
  //   Error: --session-id can only be used with --continue or --resume if
  //   --fork-session is also specified.
  // Passing all three killed the child before it wrote a byte, which surfaced as a
  // session stuck in 'starting' with an empty log rather than as an error. Resuming
  // in place keeps the original id — the child goes on writing the original
  // transcript, so there is no new id to assign. Forking mints a new session, so
  // there is, and Claude Code takes ours for it.
  if (!opt.resume || opt.fork) a.push('--session-id', opt.sessionId);
  if (opt.resume) { a.push(`--resume=${opt.resume}`); if (opt.fork) a.push('--fork-session'); }
  if (opt.permissionMode) a.push('--permission-mode', opt.permissionMode);
  if (opt.model) a.push('--model', opt.model);
  if (opt.effort) a.push('--effort', opt.effort);
  for (const d of opt.addDir || []) a.push('--add-dir', d);
  for (const x of opt.extraArgs || []) a.push(x);
  return a;
}

// Bedrock and the other third-party providers are pure environment forwarding —
// the VS Code extension contains no provider code either, it just hands env to
// the child. The one thing that differs operationally is credentials: an SSO
// refresh in the middle of a turn looks exactly like a hang to every attached
// client unless the session surfaces it, so `auth_status` is wired through as a
// status event (see onMessage).
const PROVIDER_ENV = [
  'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY',
  'AWS_REGION', 'AWS_DEFAULT_REGION', 'AWS_PROFILE', 'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'AWS_BEARER_TOKEN_BEDROCK',
  'ANTHROPIC_MODEL', 'ANTHROPIC_SMALL_FAST_MODEL', 'ANTHROPIC_API_KEY',
  'ANTHROPIC_BEDROCK_BASE_URL', 'ANTHROPIC_AUTH_TOKEN',
  'GOOGLE_APPLICATION_CREDENTIALS', 'CLOUD_ML_REGION', 'ANTHROPIC_VERTEX_PROJECT_ID',
];
// cleanEnv: the child gets the caller's env and the handful a login shell would set,
// and nothing else — not ccbb web's own environment, not the provider variables above.
// A creator that builds the child's whole environment (zdte, whose server holds tokens
// the agent must not see) asks for this. CLAUDE_CONFIG_DIR rides along when ccbb has
// one: it is where this mux reads transcripts back from, and a child writing them
// somewhere else would leave ccbb unable to seed, list or resume what it started.
const CLEAN_ENV_KEEP = ['HOME', 'PATH', 'USER', 'LOGNAME', 'LANG', 'TMPDIR', 'CLAUDE_CONFIG_DIR'];
function childEnv(extra, clean) {
  if (clean) {
    const env = {};
    for (const k of CLEAN_ENV_KEEP) if (process.env[k] != null) env[k] = process.env[k];
    todoEnv(env);
    Object.assign(env, extra || {});
    env.CLAUDE_CODE_ENTRYPOINT = 'ccbb-mux';
    return env;
  }
  const env = { ...process.env };
  for (const k of PROVIDER_ENV) if (process.env[k] != null) env[k] = process.env[k];
  // Identify ccbb to the CLI the way the SDK identifies itself; some telemetry
  // and a couple of behavioural switches key off it.
  // Unconditional, not a default. This marker is what tells ccbb's pane discovery that the
  // child is a mux subprocess rather than a tmux session (see isMuxRecord in ccbb-common).
  // Start ccbb web from inside a Claude Code session's shell and the inherited value
  // would be 'cli' — the filter misses, and the pane gets adopted again with no sign why.
  env.CLAUDE_CODE_ENTRYPOINT = 'ccbb-mux';
  // Compact at is ccbb's to set per session (see create). Inherited from a session ccbb
  // web was started inside, it would apply to every session and "Default" could not clear it.
  delete env.CLAUDE_CODE_AUTO_COMPACT_WINDOW; delete env.CCBB_COMPACT_WINDOW;
  todoEnv(env);
  return Object.assign(env, extra || {});
}

// Newer models get no todo tool at all unless this is set (2.1.326: an allowlist of
// older models, else CLAUDE_CODE_ENABLE_TODO_TOOLS=1). With it they get Task*, whose
// list ccbb reads into its own (ccbb-todos). An explicit value in the environment wins.
// The hand-back frame is a fixed preamble ending "The report follows:" and the report
// indented two spaces under it.
function handbackText(body) {
  let s = String(body || '');
  const at = s.indexOf('The report follows:\n');
  if (at >= 0) s = s.slice(at + 'The report follows:\n'.length).replace(/^  /gm, '');
  return s.trim();
}

function todoEnv(env) {
  if (env.CLAUDE_CODE_ENABLE_TODO_TOOLS == null) env.CLAUDE_CODE_ENABLE_TODO_TOOLS = '1';
}

// ── AskUserQuestion ──────────────────────────────────────────────────────────
// The answer format is not documented anywhere public. It was read out of the VS
// Code webview's own renderer and then confirmed by round-trip against a live
// child: the tool is ALLOWED with a rewritten input carrying an `answers` object
//   • keyed by the question's VERBATIM text — not an index, not an id
//   • valued with the selected option LABELS joined by ", "
//   • an "Other" pick is replaced by the typed free text before joining
// A wrong shape fails loudly ("updatedInput must satisfy the tool's input
// schema"), which is the good outcome — it can't silently answer the wrong thing.
function answersToUpdatedInput(input, picks) {
  const answers = {};
  for (const q of (input.questions || [])) {
    const p = picks[q.question];
    if (p == null) continue;
    const list = Array.isArray(p) ? p : [p];
    answers[q.question] = list.map(v => String(v)).filter(Boolean).join(', ');
  }
  return { ...input, answers };
}

// ── Line-oriented NDJSON reader ──────────────────────────────────────────────
// stream-json is newline-delimited but NOT chunk-delimited: a single JSON object
// routinely spans two 'data' events. Assuming one chunk == one object is the
// single most common way a custom stream-json UI breaks.
function lineReader(onLine) {
  let buf = '';
  return chunk => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (line.trim()) onLine(line);
    }
    // A pathological producer with no newlines must not grow this forever.
    if (buf.length > 64 * 1024 * 1024) buf = '';
  };
}

// The kinds that move a field on the SESSION LIST — status, the end of a turn, the
// mode and model selectors, and a card opening or closing. Deltas are deliberately
// not here: a token arriving changes nothing a list row shows, and ringing the bell
// for each one would turn one busy session into a broadcast storm over every open
// browser. The host that owns the list decides how to coalesce these.
const ROW_KINDS = new Set(['init', 'status', 'result', 'mode', 'model',
  'request', 'request_resolved', 'request_cancelled']);

// ── Local slash commands ─────────────────────────────────────────────────────
// /cost, /compact, /model and friends never reach the API: the child runs them and
// reports back. Two carriers, both verified against a live child rather than read off
// a transcript file — the on-disk JSONL and the wire do NOT agree here:
//
//   • a SYNTHETIC assistant message: is_meta true, model "<synthetic>", the output
//     already unwrapped in content, and the original envelope kept in
//     `local_command_source`. That envelope is the only thing that says whether the
//     command worked — <local-command-stdout> vs <local-command-stderr>.
//   • a replayed USER message whose entire text IS the envelope, which is what a
//     successful /compact leaves behind. This is the one that used to render as
//     "❯ <local-command-stdout>Compacted </local-command-stdout> (web-d4a0)" —
//     a person's turn, in raw markup, attributed to whoever typed the command.
//
// There is no <command-name> block on the wire (that shape is written to the
// transcript file only), but it is matched anyway: it costs one regex and it is what
// a resumed session's replayed history carries.
//
// Both carriers normalize to ONE tag, so neither renderer has to know there were two
// and neither can drift from the other.
const CMD_OUT = /<local-command-(stdout|stderr)>([\s\S]*?)<\/local-command-\1>/;
const CMD_RUN = /<command-name>\s*\/?([^<\s]*)[^<]*<\/command-name>(?:[\s\S]*?<command-args>([\s\S]*?)<\/command-args>)?/;
// The harness's note to the model around a locally-typed slash command. A message that
// is ONLY this is plumbing; one that merely contains it is a person quoting it.
const CAVEAT_ONLY = /^<local-command-caveat>[\s\S]*<\/local-command-caveat>$/;
// Likewise: a message that IS a background task reporting back, not one quoting one.
const TASK_NOTE_ONLY = /^<task-notification>[\s\S]*<\/task-notification>$/;
function parseCommand(text) {
  if (!text || text.indexOf('<') === -1) return null;
  const o = CMD_OUT.exec(text);
  if (o) return { kind: 'out', stream: o[1], text: o[2] };
  const r = CMD_RUN.exec(text);
  if (r) return { kind: 'run', name: r[1] || '', args: (r[2] || '').trim() };
  return null;
}

// ── Session ──────────────────────────────────────────────────────────────────
class Session {
  constructor(mux, opt) {
    this.mux = mux;
  // Resuming in place, this session IS the one being resumed: the child continues the
  // original transcript, so taking its id is what keeps the mux's row, ccbb web's disk
  // row and the file on disk all naming the same thing. A fork is a genuinely new
  // session and gets a fresh id.
    this.id = opt.sessionId || (opt.resume && !opt.fork ? opt.resume : uuid());
    this.cwd = opt.cwd || process.cwd();
    this.opt = opt;
    // A name a person gave (-n) is not kept here: it is written to the agent as the
    // session's real title, and read back like any other. Until the transcript exists
    // to take it, it waits here and stands in as the placeholder.
    this.pendingName = String(opt.name || '').trim();

    this.seq = 0;
    // Which INCARNATION of this session id this is. seq alone cannot say: a mux that
    // restarts resumes the same session id with a ring that counts from 1 again, so a
    // page holding seq 40 from the dead process asks for "everything after 40" and the
    // fresh ring — already past 40 by the time the page reconnects — happily replays
    // events 41.. of a different process. The page keeps its old transcript, keeps its
    // old spinner, and the missing status message that would have cleared it is one of
    // the ones the delta skipped. A seq only means anything inside its own epoch.
    this.epoch = uuid();
    this.events = [];                 // ring of client events, for sinceSeq replay
    this.clients = new Set();
    this.pending = new Map();         // requestId → { kind, payload, claimedBy }
    this.outstanding = new Map();     // our own control_requests → resolver
    this.attribution = [];            // FIFO of {text,label} awaiting their replay echo

    this.messages = [];               // normalized, render-ready
    this.byToolUseId = new Map();     // tool_use id → its block, for result folding
    this.byTaskId = new Map();        // background task / agent id → its tool_use block
    this.todos = new TodoList();      // normalized todo list (ccbb-todos)
    this.pendingCmd = null;           // a slash command whose output has not arrived
    this.lastCmd = null;              // the most recent command card, answered or not
    this._compactMeta = null;         // set by compact_boundary, claimed by the summary
    const name = this.pendingName || opt.label || path.basename(this.cwd);
    this.state = {
      id: this.id, cwd: this.cwd, status: 'starting',
      // ONE name for this session. The title is what every UI shows AND the address
      // `ccbb attach` takes — a separate mux label meant one session answered to two
      // different names depending on which screen you were looking at. The agent owns
      // it: this starts as a placeholder (the name given, or the directory) and the
      // agent's own title replaces it as soon as there is one (setTitle). `label` on the
      // wire is the same string, kept for clients that still read it as the address.
      title: name, label: name,
      bin: opt.bin, model: null, permissionMode: opt.permissionMode || null, compactAt: opt.compactAt || null,
      tools: [], mcpServers: [], plugins: [], commands: [], slashCommands: [],
      capabilities: [], auth: null, cost: 0, tokens: 0, turns: 0,
      contextTokens: 0, contextPeak: 0, stats: null,
      turnStartedAt: null, outTokens: 0, activity: null,
      startedAt: nowIso(), lastActivity: nowIso(), exit: null,
      // Who drives it, when another program does (see Owned sessions). The key and its
      // hash stay in ownerRec, which is never sent anywhere.
      owner: null,
    };
    this.ownerRec = opt.ownerRec || null;
    if (this.ownerRec) this.state.owner = this.ownerRec.owner;
    // Submits that came with an idempotency key, and what each one answered: a retry
    // of the same key gets the first answer instead of a second turn. Session-lived.
    this.submitKeys = new Map();
    // Whether a turn is actually in flight. The child's own 'requesting' cannot answer
    // this: it says the session is up and asking, and it says it again right after the
    // result, with nothing afterwards to take it back.
    this.turnLive = false;
    this._statusLine = null;          // last status line emitted, for the deduper below

    // A history view: the transcript read through the same normalizer, no child and no log.
    if (opt.historyOnly) { this.seedHistory(opt.resume); return; }
    ensureDir(MUX_DIR);
    if (opt.agent !== 'codex') this.rawLog = fs.createWriteStream(path.join(MUX_DIR, this.id + '.ndjson'), { flags: 'a', mode: 0o600 });
    // BEFORE spawn, deliberately: resuming in place the child appends to this very
    // file, so reading it afterwards races its own writes and replays turns it just
    // made. A fork reads the parent's file, which is exactly what it branched from.
    if (!opt.agent || opt.agent === 'claude') {
      if (opt.resume) this.seedHistory(opt.resume);
      this.openTodoStore();
      this.spawn();
    }
  }

  // The address is the title; see the note on state.title.
  get label() { return this.state.title; }

  // Apply the agent's title. There is no title of ccbb's own to protect: an empty one
  // leaves the placeholder, anything else replaces whatever is shown. Not made unique —
  // the list and the transcript must show the same string, and an address two sessions
  // share is resolved by id instead (Mux.get). Returns whether it changed.
  setTitle(title) {
    title = String(title || '').trim();
    if (!title) return false;
    if (title === this.state.title) return false;
    this.state.title = this.state.label = title;
    return true;
  }

  // A rename goes to the agent, never to a name of ccbb's own: Claude reads the same
  // custom-title record /rename writes. Before the transcript exists it waits as the
  // pending name, which is also what shows meanwhile.
  async rename(title) {
    title = String(title || '').trim();
    if (!title) throw new Error('empty title');
    if (common.findSessionJsonl(this.id)) {
      const r = common.renameSession(this.id, title);
      if (r.error) throw new Error(r.error);
      this.pendingName = '';
    } else this.pendingName = title;
    if (this.setTitle(title)) {
      this.emit('stats', { stats: this.state.stats, title: this.state.title });
      this.mux.notifyChange();
    }
    this.refreshStats(0);
  }

  // What --resume does NOT give back. In print/stream-json the child replays nothing:
  // it loads the transcript into its own context and emits only the new turns, so a
  // resumed session opened in a client showed an empty page next to a $70 history.
  // (Confirmed against anthropics/claude-agent-sdk-typescript#14 and -python#109 —
  // retrieving prior messages is an open feature request, not a flag we missed.)
  // So the history is read off disk and pushed through the SAME normalizer the wire
  // goes through, which is the only way the two can't drift.
  seedHistory(resumeId) {
    let file = null;
    try { file = common.findSessionJsonl(resumeId); } catch (e) {}
    if (!file) return;
    let keep = [];
    // Line by line: a long session's transcript is past the size readFileSync can
    // return as one string, and that failure used to seed nothing at all.
    const onLine = line => {
      let j;
      try { j = JSON.parse(line); } catch (e) { return; }
      // The file holds a dozen record types the wire never sends — attachment,
      // file-history-snapshot, mode, custom-title. Only the two that are turns.
      // The on-disk carrier for a background task reporting back. Not a turn — it is
      // never rendered — but it is the only record on disk of how a backgrounded call
      // ended, so it rides along and is replayed in order with the turns it belongs to.
      if (j.type === 'queue-operation' && j.operation === 'enqueue' &&
          String(j.content || '').indexOf('<task-notification>') >= 0) { keep.push(j); return; }
      // The seam a compaction left. Kept, with the summary after it, so a resumed session
      // shows where it was compacted exactly as a live one does (see compact_boundary in
      // onSystem); dropping both made a resumed page read as one uninterrupted
      // conversation that had silently lost everything above the seam.
      if (j.type === 'system' && j.subtype === 'compact_boundary') { if (!j.isSidechain) keep.push(j); return; }
      if (j.type !== 'user' && j.type !== 'assistant') return;
      if (j.isSidechain) return;              // a subagent's own thread, not this one's
      if (j.cwd) this._diskCwd = j.cwd;
      if (j.type === 'assistant' && j.message && j.message.model && j.message.model[0] !== '<') this._diskModel = j.message.model;
      // A compact summary is a user message whose content is the ENTIRE prior
      // conversation. It is not drawn as a turn: the boundary kept above it tags it
      // (onModelMessage), so it lands behind the seam like a live one. One without a
      // boundary in front of it is dropped, as before — a wall of text nobody wrote.
      // Kept ahead of the transcript-only check below: the summary carries that flag too.
      if (j.isCompactSummary) { if (keep.length && keep[keep.length - 1].type === 'system') keep.push(j); return; }
      if (j.isVisibleInTranscriptOnly) return;
      keep.push(j);
      if (keep.length > 2 * HISTORY_SEED) keep = keep.slice(keep.length - HISTORY_SEED);
    };
    try { common.forEachLine(file, onLine); } catch (e) { return; }
    // The tail, not the whole thing: this.messages is capped, and a 6000-line
    // transcript seeded whole would leave the live turns evicting the history they
    // were meant to continue. What a person opening a resumed session wants is the
    // end of it.
    let seed = keep.length > HISTORY_SEED ? keep.slice(keep.length - HISTORY_SEED) : keep;
    // The subagents' own threads, merged in by time so each lands after the Agent call
    // that started it — reload shows the same lanes a live client watched fill.
    const subs = this.subagentSeed(file, seed);
    if (subs.length) seed = mergeByTime(seed, subs);

    this._seeding = true;
    try {
      for (const j of seed) {
        try {
          if (j.type === 'queue-operation') this.noteTaskNotification(String(j.content || ''));
          else if (j.type === 'system') {
            // The file's camelCase metadata, in the wire's shape the tagging reads.
            const md = j.compactMetadata || {};
            this._compactMeta = { trigger: md.trigger, pre_tokens: md.preTokens, post_tokens: md.postTokens, duration_ms: md.durationMs };
          }
          else if (j.isCompactSummary && !this._compactMeta) {}   // its boundary was cut off the tail
          else this.onModelMessage(j, j.type);
        } catch (e) {}
      }
    } finally { this._seeding = false; }
    this.hydrateAgentCards();
    try { this.todos.loadClaudeTasks(this.todoTaskDir(resumeId)); } catch (e) {}
    // A boundary whose summary fell outside the tail must not tag the first live turn.
    this._compactMeta = null;
    // Nothing was emitted (emit() is a no-op while seeding), so seq is still 0 and
    // the ring is empty: a client's FIRST attach gets these in snapshot().messages,
    // and a RECONNECT still takes the sinceSeq delta because it already has them.
    // Rendered turns, not lines read: a tool_result folds into the call above it, so
    // the file always has more entries than the transcript has messages.
    this.historyCount = this.messages.length;
  }

  // <sid>/subagents/agent-<id>.jsonl + .meta.json beside the transcript. Only threads
  // whose Agent call is in what was seeded (or in a thread seeded before it — nested
  // agents, hence shallowest first), each capped to its tail, each record tagged with
  // the call it belongs to exactly as the wire tags it.
  subagentSeed(file, seed) {
    const dir = file.replace(/\.jsonl$/, '') + '/subagents';
    let names;
    try { names = fs.readdirSync(dir).filter(n => /^agent-.+\.meta\.json$/.test(n)); } catch (e) { return []; }
    const metas = [];
    for (const n of names) {
      try {
        const m = JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8'));
        if (m && m.toolUseId) metas.push({ ...m, agentId: n.slice(6, -10) });
      } catch (e) {}
    }
    metas.sort((a, b) => (a.spawnDepth || 1) - (b.spawnDepth || 1));
    const calls = (recs, into) => {
      for (const j of recs) {
        const c = j.message && Array.isArray(j.message.content) ? j.message.content : [];
        for (const b of c) if (b && b.type === 'tool_use' && AGENT_CALLS.has(b.name)) into.add(b.id);
      }
      return into;
    };
    const known = calls(seed, new Set());
    const out = [];
    this._subMeta = new Map();
    for (const m of metas) {
      if (!known.has(m.toolUseId)) continue;
      let recs = [];
      try {
        common.forEachLine(path.join(dir, 'agent-' + m.agentId + '.jsonl'), line => {
          let j;
          try { j = JSON.parse(line); } catch (e) { return; }
          // A nested agent's report to this one is stored as a queued-command attachment
          // here, not as the user turn the wire delivers it as.
          const a = j.type === 'attachment' && j.attachment;
          if (a && a.type === 'queued_command' && a.origin && a.origin.kind === 'peer') {
            j = { type: 'user', uuid: j.uuid, timestamp: j.timestamp, isMeta: true, origin: a.origin,
              message: { role: 'user', content: String(a.prompt || '') } };
          }
          if (j.type !== 'user' && j.type !== 'assistant') return;
          if (j.isVisibleInTranscriptOnly || j.isCompactSummary) return;
          j.parent_tool_use_id = m.toolUseId;
          recs.push(j);
          if (recs.length > 2 * SUBAGENT_SEED) recs = recs.slice(recs.length - SUBAGENT_SEED);
        });
      } catch (e) { continue; }
      if (recs.length > SUBAGENT_SEED) recs = recs.slice(recs.length - SUBAGENT_SEED);
      calls(recs, known);
      this._subMeta.set(m.toolUseId, m);
      for (const j of recs) out.push(j);
    }
    // Threads ran side by side: one list in time order for the merge (stable, so
    // records sharing a timestamp keep their file order).
    const at = j => { const t = Date.parse(j.timestamp); return isNaN(t) ? 0 : t; };
    return out.map((j, i) => [at(j), i, j]).sort((a, b) => a[0] - b[0] || a[1] - b[1]).map(x => x[2]);
  }

  // A seeded Agent card has no task events behind it — they are never on disk. Its
  // state comes from the thread's meta (finished or not) and the call's result totals,
  // so the header reads the same after a reload as it did live.
  hydrateAgentCards() {
    const metas = this._subMeta; this._subMeta = null;
    if (!metas) return;
    // Reports by sender. A nested agent's report reaches its caller's thread before
    // the call's result names the agent, so it found no card when it was replayed.
    const reports = new Map();
    for (const e of this.messages) if (e.handback && e.handback.from) reports.set(e.handback.from, e);
    for (const [id, m] of metas) {
      const blk = this.byToolUseId.get(id);
      if (!blk) continue;
      // A nested call's result is plain text on disk, totals in a <usage> block.
      let rm = blk.resultMeta;
      if (!rm || typeof rm !== 'object') {
        const txt = typeof blk.result === 'string' ? blk.result
          : Array.isArray(blk.result) ? blk.result.map(b => b && b.text || '').join('\n') : '';
        const num = re => { const x = re.exec(txt); return x ? Number(x[1]) : undefined; };
        rm = { totalTokens: num(/subagent_tokens:\s*(\d+)/), totalToolUseCount: num(/tool_uses:\s*(\d+)/),
          totalDurationMs: num(/duration_ms:\s*(\d+)/) };
      }
      const rep = reports.get(String(m.agentId));
      if (rep) {
        rep.handback.toolUseId = rep.handback.toolUseId || id;
        if (!rm.handbackReport && rep.handback.text) rm = { ...rm, handbackReport: { text: rep.handback.text } };
      }
      const t = blk.task || (blk.task = {});
      if (!t.status || t.status === 'running') {
        // Not finished on disk and not running now: the process that ran it is gone.
        t.status = m.finished ? (blk.bg && blk.bg.status) || 'completed' : 'stopped';
      }
      if (!t.taskId) t.taskId = m.agentId;
      if (!t.type) t.type = m.agentType || rm.agentType || null;
      t.taskType = t.taskType || 'local_agent';
      if (t.depth == null) t.depth = m.spawnDepth || null;
      if (t.background == null) t.background = m.requestShape === 'background';
      if (t.tokens == null && rm.totalTokens != null) t.tokens = rm.totalTokens;
      if (t.toolUses == null && rm.totalToolUseCount != null) t.toolUses = rm.totalToolUseCount;
      if (t.durationMs == null && rm.totalDurationMs != null) t.durationMs = rm.totalDurationMs;
      if (!t.result && rm.handbackReport && rm.handbackReport.text) t.result = rm.handbackReport.text;
      this.byTaskId.set(String(m.agentId), blk);
    }
  }

  spawn() {
    const args = buildArgs({ ...this.opt, sessionId: this.id });
    this.child = spawn(this.opt.bin, args, {
      cwd: this.cwd, env: childEnv(this.opt.env, this.opt.cleanEnv), stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child.stdout.setEncoding('utf8');
    this.child.stderr.setEncoding('utf8');
    this.child.stdout.on('data', lineReader(l => this.onLine(l)));
    this.child.stderr.on('data', d => this.emit('stderr', { text: String(d) }));
    this.child.on('exit', (code, sig) => {
      this.state.status = 'exited';
      this.state.exit = { code, signal: sig };
      // A child that dies before saying anything usually was not Claude Code at all
      // (-b named the wrong binary) or rejected its arguments. Say so; an empty log
      // stuck at 'exited' says nothing.
      if (code && !this.messages.length && !this.state.model)
        this.emit('stderr', { text: `child exited (code ${code}) before its first message — is '${this.opt.bin}' a Claude Code binary?` });
      this._statusLine = 'exited';   // keep the deduper in step with the one status it does not send
      this.emit('status', { status: 'exited', exit: this.state.exit });
      this.refreshStats(300);
      try { this.rawLog.end(); } catch {}
    });
    this.child.on('error', e => this.emit('stderr', { text: `spawn failed: ${e.message}` }));
    // Answered before any turn; init does not come until the first one.
    this.refreshCompactAt();
    // A resumed session opens with a history that already cost money; a fresh one has a
    // transcript the moment the child writes its first line. Either way the numbers a
    // client shows come from the same place ccbb's own session pages read them.
    this.refreshStats();
  }

  // ── the numbers ────────────────────────────────────────────────────────────
  // Cost, turns and context come from the TRANSCRIPT, not from what the mux happened to
  // watch go past. Three reasons: a resumed session's history is already on disk and its
  // dollars are real; context is a per-request figure that the very first snapshot has to
  // carry or a freshly-opened page shows no context at all until the next turn ends; and
  // ccbb's own session page reads exactly this, so the mux footer and the header block
  // above it cannot print two different numbers for one session.
  //
  // getSessionStats is cache-backed on a (path, size, mtime) signature, so a call with
  // nothing new to read costs a stat(2). The debounce is for the burst — a result, its
  // status change and the row notification all land within a few milliseconds — and the
  // delay lets the child finish flushing the turn it just ended.
  refreshStats(delay) {
    if (this.state.status === 'exited' && this._statsDone) return;
    if (this._statsTimer) return;
    this._statsTimer = setTimeout(() => {
      this._statsTimer = null;
      // A -n name reaches the transcript as soon as there is one to write it to.
      if (!this._transcriptSeen) this._transcriptSeen = !!common.findSessionJsonl(this.id);
      if (this.pendingName && this._transcriptSeen &&
          common.renameSession(this.id, this.pendingName).ok) this.pendingName = '';
      let st = null;
      try { st = common.getSessionStats(this.id, {}); } catch (e) { return; }
      if (!st) return;
      if (this.state.status === 'exited') this._statsDone = true;
      const ctx = st.context ? st.context.tokens : 0;
      const peak = st.contextMax ? st.contextMax.tokens : ctx;
      const renamed = this.setTitle(st.title);
      const next = {
        cost: st.cost || 0, tokens: st.totalTokens || 0,
        turns: st.turns || 0, subTurns: st.subTurns || 0,
        contextTokens: ctx, contextPeak: Math.max(peak, ctx),
        contextMax: (st.context && st.context.max) || 0,
        contextPostCompact: !!(st.context && st.context.postCompact),
      };
      // Live per-response updates (trackUsage) move this.state between recounts, so a
      // match here does not mean clients already hold this stats object.
      const same = !renamed && !this._liveDirty && Object.keys(next).every(k => this.state[k] === next[k]);
      this._liveDirty = false;
      Object.assign(this.state, next);
      // The whole stats object rides along for the header block ccbb web opens behind
      // the dots — the same shape /api/session/<id>/stats returns, because it IS that.
      this.state.stats = st;
      if (same) return;
      this.emit('stats', { stats: st, title: this.state.title, ...next });
      this.mux.notifyChange();
    }, delay == null ? 700 : delay);
    if (this._statsTimer.unref) this._statsTimer.unref();
  }

  // ── writing to the child ───────────────────────────────────────────────────
  // The only place anything is written to stdin. Note what is NOT here: any path
  // that ends stdin. The child exits when stdin closes, and clients come and go,
  // so only stop() is allowed to close it.
  write(obj) {
    if (!this.child || this.child.exitCode != null || !this.child.stdin.writable) return false;
    try { this.child.stdin.write(JSON.stringify(obj) + '\n'); return true; } catch { return false; }
  }

  control(subtype, extra) {
    const requestId = uuid();
    return new Promise(res => {
      const timer = setTimeout(() => { if (this.outstanding.delete(requestId)) res(null); }, 30000);
      this.outstanding.set(requestId, response => { clearTimeout(timer); res(response); });
      if (!this.write({ type: 'control_request', request_id: requestId, request: { subtype, ...(extra || {}) } })) {
        this.outstanding.delete(requestId);
        clearTimeout(timer);
        res(null);
      }
    });
  }

  // ── client events ──────────────────────────────────────────────────────────
  emit(kind, body) {
    // Seeding history off disk builds this.messages and must not touch the wire:
    // no seq, no ring, no notifyChange, and no attribution — those turns were typed
    // by whoever typed them in the previous run, not by anyone attached now.
    if (this._seeding) return null;
    const ev = { op: 'event', seq: ++this.seq, ts: nowIso(), ...body, kind };  // kind last: body must not clobber it
    this.events.push(ev);
    if (this.events.length > LOG_RING) this.events.splice(0, this.events.length - LOG_RING);
    this.state.lastActivity = ev.ts;
    for (const c of this.clients) c.send(ev);
    if (ROW_KINDS.has(kind)) this.mux.notifyChange();
    return ev;
  }

  // A client that asked for a window (`win` on its socket) gets the first `head` and
  // last `tail` messages, and fetches the middle with a 'history' op as it scrolls up.
  // Its tool results are elided past ELIDE_RESULT_BYTES too: a resumed session full of
  // screenshots was a 7.7MB snapshot for a page that shows its last 25 turns collapsed.
  // A client without a window (the TUI, the HTTP route) still gets everything.
  snapshot(win) {
    const w = win ? common.windowMessages(this.messages, win) : { messages: this.messages };
    const snap = {
      op: 'snapshot', seq: this.seq, epoch: this.epoch,
      state: this.state,
      messages: w.messages,
      todos: this.todos.toJSON(),
      pending: [...this.pending.entries()].map(([requestId, p]) => ({ requestId, ...p })),
      clients: [...this.clients].map(c => ({ label: c.label, kind: c.kind, pid: c.pid || null })),
    };
    if (w.omitted) { snap.omitted = w.omitted; snap.omittedAfter = w.omittedAfter; snap.gapBefore = w.gapBefore; }
    // Why it died lives only in the event ring, which a fresh attach never replays, so
    // a dead session opened with a bare "exited (code 1)". Hand over the stderr written
    // since the child last said anything else — earlier warnings are not why it died.
    if (this.state.status === 'exited') {
      const errs = [];
      for (let i = this.events.length - 1; i >= 0 && errs.length < 20; i--) {
        const k = this.events[i].kind;
        if (k === 'stderr') errs.unshift(String(this.events[i].text || ''));
        else if (k !== 'status' && k !== 'stats') break;
      }
      if (errs.length) snap.stderr = errs;
    }
    return snap;
  }

  // The full result of a tool call a windowed snapshot elided.
  toolResult(toolUseId) {
    const blk = this.byToolUseId.get(toolUseId);
    return blk ? { toolUseId, result: blk.result, meta: blk.resultMeta || null }
      : common.messageToolResult(this.messages, toolUseId);
  }

  broadcast(msg) { for (const c of this.clients) c.send(msg); }

  attach(client, sinceSeq, epoch) {
    this.clients.add(client);
    // A reconnecting client that still holds the tail of the log gets a delta —
    // this is the same shape the mobile web client needs after iOS suspends it.
    // The delta is only meaningful if the client's seq was counted by THIS incarnation
    // (see this.epoch) and this ring still reaches back to it. Anything else — a page
    // open across a mux restart, a seq from the future — gets the whole snapshot.
    if (sinceSeq != null && epoch && epoch === this.epoch && sinceSeq <= this.seq &&
        this.events.length && this.events[0].seq <= sinceSeq + 1) {
      client.send({ op: 'resumed', seq: this.seq, epoch: this.epoch, from: sinceSeq });
      for (const ev of this.events) if (ev.seq > sinceSeq) client.send(ev);
    } else {
      client.send(this.snapshot(client.window));
    }
    this.presence();
  }

  detach(client) {
    this.clients.delete(client);
    this.presence();                 // the child keeps running with zero clients
  }

  presence() {
    this.broadcast({ op: 'presence', clients: [...this.clients].map(c => ({ label: c.label, kind: c.kind, pid: c.pid || null })) });
    this.mux.notifyChange();
  }

  // ── client → child ─────────────────────────────────────────────────────────
  // A turn begins where we begin it. The child's status messages report ON a turn; they
  // do not delimit one, so this is the only place that can say a turn started and mean
  // it. It also puts the spinner up on the keystroke rather than on the round trip.
  beginTurn(activity, submitted = false) {
    const was = this.state.status;
    // Message starts between tool calls belong to the same turn. Only a new
    // submission or work starting from idle supersedes a pending interrupt.
    if (submitted || was !== 'busy' || !this.turnLive) {
      this._workVersion = (this._workVersion || 0) + 1;
      if (was !== 'busy') this._liveCounted = false;
    }
    this.turnLive = true;
    if (was !== 'busy') { this.state.turnStartedAt = Date.now(); this.state.outTokens = 0; }
    this.state.status = 'busy';
    this.state.activity = activity || this.state.activity || 'requesting';
    this.emitStatus();
  }

  // Every completed turn must update the deduper as well as the snapshot. Otherwise
  // an interrupt followed by another prompt can suppress that prompt's busy event.
  endTurn() {
    if (this.turnLive || this.state.status !== 'idle')
      this._workVersion = (this._workVersion || 0) + 1;
    this.turnLive = false;
    this.state.status = 'idle';
    this.state.activity = null;
    this.emitStatus();
  }

  // The one place a status reaches clients, so the deduper has one thing to watch.
  // The child repeats 'requesting' every few hundred milliseconds — 634 of them in one
  // session here — and message_start reaches beginTurn once per assistant message; a
  // status that says exactly what the last one said costs every client a repaint and
  // costs the replay ring a slot it needs for events that carry something.
  emitStatus() {
    const line = this.state.status + '/' + this.state.activity;
    if (line === this._statusLine) return;
    this._statusLine = line;
    // The turn's start travels with it. A client that attached mid-turn, or one whose page
    // was asleep through the beginning of it, otherwise has to date the turn from whenever
    // it happened to find out — and the spinner's elapsed count is the one number on it
    // that is supposed to mean something.
    return this.emit('status', { status: this.state.status, activity: this.state.activity,
      turnStartedAt: this.state.turnStartedAt || null });
  }

  submit(text, content, from, key) {
    let body = content || text;
    // A locked session takes text from anyone attached, but a slash command only from
    // the short list that cannot change it (OWNED_SLASH_OK). A path typed at the start
    // of a message — /Users/... — is not a command, and is not refused as one.
    if (this.ownerRec && !this.isOwner(key)) {
      // Every text block, with format characters (zero-width and the like) and spaces
      // stripped first: none may open with a command outside the list.
      const texts = typeof body === 'string' ? [body]
        : Array.isArray(body) ? body.filter(b => b && b.type === 'text').map(b => b.text || '') : [];
      for (const t of texts) {
        const cmd = /^\/([A-Za-z][\w:-]*)(?:\s|$)/.exec(String(t).replace(/^[\s\p{Cf}]+/u, ''));
        if (cmd && !OWNED_SLASH_OK.has(cmd[1].toLowerCase())) throw ownerError('/' + cmd[1]);
      }
    }
    // Attribution: the replay echo carries no idea who typed it, so remember the
    // pairing and reattach the label when the child hands the turn back. A slash command
    // is NOT recorded here: it produces no replay at all, so its entry used to sit in the
    // FIFO until some later command's answer shifted it off and took its name — which is
    // how /cost came back labelled /usage. The invocation card made below carries the
    // name and the author outright, so there is nothing left to reclaim.
    const isSlash = typeof body === 'string' && /^\/[^/\s]/.test(body.trim());
    // The user's todo edits since the agent last heard, as a block opening this turn.
    const shown = typeof body === 'string' ? body : '[attachments]';
    const batch = isSlash ? { text: null, n: 0 } : this.todos.takeBatch();
    const pre = batch.text;
    if (pre) body = typeof body === 'string' ? body + pre : body.concat([{ type: 'text', text: pre.trimStart() }]);
    if (!isSlash) {
      this.attribution.push({ text: typeof body === 'string' ? body : null, label: from });
      if (this.attribution.length > 64) this.attribution.shift();
    }
    const ok = this.write({ type: 'user', message: { role: 'user', content: body }, parent_tool_use_id: null });
    if (ok) { this.beginTurn(null, true); this.markRequest(''); }
    if (ok && batch.n) {
      if (!this.todos.ack(batch.n)) this.emit('stderr', { text: 'ccbb: todo state could not be saved; your todo edits may be sent again after a restart.' });
      this.emitTodos();
    }
    // The card for a slash command, made HERE rather than waited for. Over stream-json
    // the child echoes nothing when a command is submitted — no <command-name>, no
    // replay — and answers synthetically whenever it is done, which for /compact is
    // half a minute later. Until then nothing at all appeared: you typed /compact, the
    // session went quiet, and the only evidence it had been received was the transcript
    // on disk. The answer folds into this entry the way a tool_result folds into its
    // call, so it stays one card.
    if (ok && isSlash) {
      const mm = /^\/([^\s]*)\s*([\s\S]*)$/.exec(String(body).trim()) || [];
      const entry = {
        id: uuid(), apiId: null, role: 'user', ts: nowIso(), model: null,
        parentToolUseId: null, isMeta: false, isSynthetic: true, hist: false,
        by: from, blocks: [], command: { kind: 'run', name: mm[1] || '', args: (mm[2] || '').trim() },
      };
      this.settlePendingCmd();
      this.messages.push(entry);
      this.pendingCmd = this.lastCmd = entry;
      this.emit('message', { message: entry, replaced: false });
    }
    this.emit('submitted', { by: from, text: shown, accepted: ok });
    return ok;
  }

  // The claim race. Exactly one control_response per request_id ever reaches the
  // child; a second answer is rejected HERE rather than forwarded, because a
  // duplicate corrupts the protocol rather than merely looking wrong.
  answerRequest(requestId, payload, from) {
    const p = this.pending.get(requestId);
    if (!p) return { ok: false, reason: 'unknown or already answered' };
    // A locked session answers nothing on a person's say-so. Nothing should be parked
    // here at all (onControlRequest answers them as they come), so this is the second
    // wall: whatever was asked for — allow, picks, a plan's mode — it is a deny.
    if (this.ownerRec) payload = p.requestKind === 'dialog' ? { behavior: 'cancelled' }
      : { behavior: 'deny', message: 'This session is driven by its owner; requests are not answered from ccbb.', interrupt: false };
    this.pending.delete(requestId);                       // compare-and-set: first wins
    this.write({ type: 'control_response', response: { request_id: requestId, subtype: 'success', response: payload } });
    this.emit('request_resolved', { requestId, by: from, decision: payload.behavior || 'completed' });
    return { ok: true };
  }

  // Convenience wrappers so a client never has to know the CLI's response shapes.
  answerPermission(requestId, allow, opts, from) {
    const p = this.pending.get(requestId);
    if (!p) return { ok: false, reason: 'unknown or already answered' };
    const o = opts || {};
    const payload = allow
      ? { behavior: 'allow', updatedInput: o.updatedInput || p.payload.input, ...(o.updatedPermissions ? { updatedPermissions: o.updatedPermissions } : {}) }
      : { behavior: 'deny', message: o.message || 'Denied from ccbb', interrupt: !!o.interrupt };
    return this.answerRequest(requestId, payload, from);
  }

  answerQuestion(requestId, picks, from) {
    const p = this.pending.get(requestId);
    if (!p) return { ok: false, reason: 'unknown or already answered' };
    return this.answerRequest(requestId, { behavior: 'allow', updatedInput: answersToUpdatedInput(p.payload.input, picks) }, from);
  }

  // The child answers an interrupt with `still_queued` — what SURVIVED, not what
  // was dropped. With one controller that's noise; with N it tells everyone whose
  // queued work is still coming. The attribution FIFO is deliberately left alone:
  // the replay echo lags submission by seconds, so clearing it here would strip
  // the owner off a turn that is still in flight.
  async interrupt(from) {
    const version = this._workVersion || 0;
    this.emit('interrupted', { by: from });
    const r = await this.control('interrupt');
    const stillQueued = (r && r.response && r.response.still_queued) || [];
    // A result or new submission may have arrived while control was pending.
    // A missing/failed acknowledgement does not prove the child stopped, and
    // surviving queued work must remain busy until its own completion.
    if (r && r.subtype !== 'error' && version === (this._workVersion || 0) &&
        !stillQueued.length && this.state.status !== 'exited') {
      this.endTurn();
      this.settlePendingCmd();
    }
    this.emit('interrupt_done', { by: from, stillQueued });
    return r;
  }
  // Owned sessions: whether `key` is this session's owner key (or an internal caller).
  // An unowned session has no key to hold, and everyone holds it.
  isOwner(key) { return !this.ownerRec || key === SYS || keyMatches(this.ownerRec, key); }
  async setPermissionMode(mode, from, key) {
    if (!this.isOwner(key)) throw ownerError('changing the mode');
    const r = await this.control('set_permission_mode', { mode });
    this.state.permissionMode = mode;
    this.emit('mode', { permissionMode: mode, by: from });
    return r;
  }
  async setModel(model, from, key) {
    if (!this.isOwner(key)) throw ownerError('changing the model');
    const r = await this.control('set_model', { model });
    this.state.model = model;
    this.emit('model', { model, by: from });
    this.refreshCompactAt();
    return r;
  }

  // The auto-compact window the child is actually using — env, --autocompact,
  // /autocompact, settings or the model's own — asked of the child, so it is right on
  // any OS and after a /model or /autocompact typed mid-session. A child too old to
  // answer leaves what create() set. Only a change is announced.
  async refreshCompactAt() {
    const r = await this.control('get_context_usage', { detail: 'summary' });
    const u = r && r.subtype === 'success' && r.response;
    if (!u || !(u.maxTokens > 0)) return;
    const compactAt = u.isAutoCompactEnabled === false ? 'off' : u.maxTokens;
    if (compactAt === this.state.compactAt && u.autocompactSource === this.state.compactSource) return;
    Object.assign(this.state, { compactAt, compactSource: u.autocompactSource || null });
    this.emit('compact_at', { compactAt, source: this.state.compactSource });
  }

  // Graceful close: end the turn first, then let the child drain. A SIGTERM here
  // would exit 143 and leave the turn recorded as unfinished, which resurfaces on
  // the next --resume; SIGINT/interrupt ends it cleanly. The drain scales with
  // backlog up to ~30s, so a slow exit is not a hang.
  async stop(force, key) {
    if (!this.isOwner(key)) throw ownerError('stopping it');
    if (!this.child || this.child.exitCode != null) return;
    if (!force) { try { await this.interrupt('mux'); } catch {} }
    try { this.child.stdin.end(); } catch {}
    const t = setTimeout(() => { try { this.child.kill('SIGTERM'); } catch {} }, force ? 0 : 32000);
    await new Promise(res => this.child.once('exit', res));
    clearTimeout(t);
  }

  // ── child → normalized events ──────────────────────────────────────────────
  onLine(line) {
    this.rawLog.write(line + '\n');
    let m;
    try { m = JSON.parse(line); } catch { return this.emit('stderr', { text: 'unparsable line from child' }); }
    try { this.onMessage(m); } catch (e) { this.emit('stderr', { text: 'normalize failed: ' + e.message }); }
  }

  onMessage(m) {
    switch (m.type) {
      case 'keep_alive': return;

      // A control_request is the child BLOCKING on us. Park it in `pending` and
      // fan it out; whoever answers first settles it (see answerRequest).
      case 'control_request': return this.onControlRequest(m);

      // Our own responses echo back on stdout. We already broadcast the
      // resolution when we sent it, so the echo is noise — but a response to a
      // request WE made (interrupt, set_model) resolves its promise.
      case 'control_response': {
        const id = m.response && m.response.request_id;
        const res = this.outstanding.get(id);
        if (res) { this.outstanding.delete(id); res(m.response); }
        return;
      }

      // The child withdrew a request — the human answered it elsewhere, or the
      // turn was interrupted. Every client must drop the card.
      case 'control_cancel_request': {
        const id = m.request_id;
        if (this.pending.delete(id)) this.emit('request_cancelled', { requestId: id });
        return;
      }

      case 'system': return this.onSystem(m);

      case 'assistant': return this.onModelMessage(m, 'assistant');
      case 'user': return this.onModelMessage(m, 'user');

      case 'stream_event': return this.onStreamEvent(m);

      case 'result': {
        // The one event that ends a turn. Everything after it that says 'requesting' is
        // the child idling, not working.
        this.endTurn();
        this.settlePendingCmd();
        this._firstResult = true;
        this.refreshCompactAt();
        const u = m.usage || {};
        // Provisional: the turn's own numbers, so the footer moves the instant the turn
        // ends. refreshStats replaces them with the transcript's a moment later, which is
        // the figure that survives a reattach.
        // Not when the responses already moved them one by one (trackUsage): that would
        // count the turn twice until the recount lands.
        const live = !!this._liveCounted;
        if (!live) {
          this.state.cost = (this.state.cost || 0) + (m.total_cost_usd || 0);
          this.state.turns += (m.num_turns || 0);
          this.state.tokens += (u.input_tokens || 0) + (u.output_tokens || 0) +
            (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0);
        }
        this._liveCounted = false;
        this.refreshStats();
        return this.emit('result', {
          isError: !!m.is_error, subtype: m.subtype, stopReason: m.stop_reason, live,
          costUsd: m.total_cost_usd, usage: u, durationMs: m.duration_api_ms,
          result: m.result, errors: m.errors,
        });
      }

      case 'rate_limit_event': {
        const windows = common.claudeWindows(m.rate_limit_info);
        const at = Date.now();
        if (windows.fiveHour || windows.sevenDay) {
          this.state.planWindows = windows;
          this.state.planWindowsAt = at;
          common.noteSessionWindows(windows, at);
        }
        return this.emit('rate_limit', { info: m.rate_limit_info, windows, at });
      }

      // --include-hook-events. Useful in its own right, and the only way a client
      // can tell "a hook is thinking" from "the model is thinking".
      case 'hook_started': case 'hook_progress': case 'hook_response':
        return this.emit('hook', { phase: m.type.slice(5), event: m.hook_event_name, body: m });

      case 'active_goal':      return this.emit('goal', { goal: m });
      case 'autocompact_state': return this.emit('autocompact', { body: m });
      case 'transcript_mirror': return;   // only with --session-mirror; unused here

      default:
        return this.emit('unknown', { childType: m.type, body: m });
    }
  }

  onControlRequest(m) {
    const r = m.request || {};
    const requestId = m.request_id;
    // A locked session parks nothing for a person: its owner decided what it may do
    // when it made it (the child's own permission mode and settings), so a request that
    // gets this far is one nobody here may grant. Deny a tool, cancel a dialog, at once —
    // a parked request in a session nobody may answer is a session stuck forever.
    if (this.ownerRec && (r.subtype === 'can_use_tool' || r.subtype === 'request_user_dialog')) {
      const response = r.subtype === 'can_use_tool'
        ? { behavior: 'deny', message: 'Not permitted in this session.', interrupt: false }
        : { behavior: 'cancelled' };
      this.write({ type: 'control_response', response: { request_id: requestId, subtype: 'success', response } });
      return this.emit('request_resolved', { requestId, by: 'owner policy', decision: response.behavior });
    }
    if (r.subtype === 'can_use_tool') {
      // AskUserQuestion is a tool that happens to be a question. Split it out so
      // clients can render a question card instead of a permission card — the
      // child flags it for us with requires_user_interaction.
      const requestKind = r.tool_name === 'AskUserQuestion' ? 'question' : 'permission';
      const p = { requestKind, payload: r, claimedBy: null };
      this.pending.set(requestId, p);
      return this.emit('request', { requestId, ...p });
    }
    if (r.subtype === 'request_user_dialog') {
      // Only two kinds ship today (refusal_fallback / fable overage consent). An
      // unhandled kind is PARKED by the child, not failed — so staying silent is
      // a legal answer, and a wrong one is worse than none.
      const p = { requestKind: 'dialog', payload: r, claimedBy: null };
      this.pending.set(requestId, p);
      return this.emit('request', { requestId, ...p });
    }
    if (r.subtype === 'mcp_message' || r.subtype === 'hook_callback') {
      // Not ours to answer; the child expects an SDK-side implementation. Refuse
      // explicitly rather than letting it hang forever.
      return this.write({ type: 'control_response', response: { request_id: requestId,
        subtype: 'error', error: `ccbb-mux does not implement ${r.subtype}` } });
    }
    // Anything newer the child parks (an MCP elicitation, say) is refused in a locked
    // session, for the reason above; elsewhere it is left for a client that knows it.
    if (this.ownerRec) return this.write({ type: 'control_response', response: { request_id: requestId,
      subtype: 'error', error: `${r.subtype} is not answered in this session` } });
    return this.emit('unknown', { childType: 'control_request/' + r.subtype, body: m });
  }

  onSystem(m) {
    if (m.subtype === 'init') {
      // The child sends init at the start of EVERY turn, not only at startup. Forcing
      // idle here reset a turn that submit had already declared busy — silently, so the
      // deduper still believed busy was the last word and swallowed the child's own
      // busy that followed. Every client then sat on the idle carried by this event for
      // the whole turn. Only a session that has not started yet becomes idle here.
      Object.assign(this.state, {
        status: this.state.status === 'starting' ? 'idle' : this.state.status,
        model: m.model || this.state.model,
        tools: m.tools || [],
        mcpServers: m.mcp_servers || [],
        plugins: m.plugins || [],
        capabilities: m.capabilities || [],     // feature-detect, never version-compare
        permissionMode: m.permissionMode || this.state.permissionMode,
        slashCommands: m.slash_commands || this.state.slashCommands,
        cwd: m.cwd || this.cwd,
      });
      // The state on this event is what clients now hold, so it is also what the
      // deduper must measure the next status against.
      this._statusLine = this.state.status + '/' + this.state.activity;
      return this.emit('init', { state: this.state, errors: {
        plugins: m.plugin_errors, mcp: m.mcp_server_errors } });
    }
    // The live slash-command list. The terminal client's "/" menu is driven from
    // this rather than a hardcoded table, so plugins and skills show up for free.
    if (m.subtype === 'commands_changed') {
      this.state.commands = m.commands || [];
      return this.emit('commands', { commands: this.state.commands });
    }
    if (m.subtype === 'status') {
      // How a compaction ends. It is reported on a status message rather than as an
      // error, so it was falling through as "status: null" — the session went quiet, the
      // dot went blank, and the only word anywhere was the child's synthetic
      // "Compaction canceled." with no reason attached to it.
      if (m.compact_result) {
        this.endTurn();
        return this.emit('compact_done', { result: m.compact_result, error: m.compact_error || '' });
      }
      // 'compacting' is a compaction; the child may name others. Those are the session
      // WORKING, and the word is what a client shows instead of a generic spinner —
      // auto-compaction in particular starts on its own, so the child naming it is the
      // only notice anyone gets.
      //
      // 'requesting' is the exception, and it is why the spinner used to run forever:
      // it does not mean a turn is starting, it means the session is up and asking, and
      // the child says it once more right after the result — with no closing status of
      // any kind afterwards to take it back. Believed, it turned every finished turn
      // back into a running one. So it is a report on a turn we already know about, and
      // outside one it means the opposite of busy.
      const named = m.status && m.status !== 'idle' && m.status !== 'done';
      const work = named && (m.status !== 'requesting' || this.turnLive);
      if (work) {
        if (this.state.status !== 'busy') this._workVersion = (this._workVersion || 0) + 1;
        if (this.state.status !== 'busy') { this.state.turnStartedAt = Date.now(); this.state.outTokens = 0; }
        this.state.status = 'busy';
        this.state.activity = m.status;
      } else {
        // Includes status:null — the child saying it stopped, which fell through every
        // branch here and left the last verb standing.
        return this.endTurn();
      }
      return this.emitStatus();
    }
    // The counter the CLI's spinner shows as "\u2193 N tokens". Coalesced: the child
    // emits one of these every few tokens — 359 in one session here — and a client
    // that has to redraw a spinner does not need them at that rate.
    if (m.subtype === 'thinking_tokens') {
      this.state.outTokens = m.estimated_tokens || 0;
      if (!this._thinkTimer) {
        this._thinkTimer = setTimeout(() => {
          this._thinkTimer = null;
          this.emit('thinking_tokens', { tokens: this.state.outTokens || 0 });
        }, THINK_COALESCE_MS);
        if (this._thinkTimer.unref) this._thinkTimer.unref();
      }
      return;
    }
    // Bedrock/SSO: a credential refresh mid-turn is indistinguishable from a hang
    // unless the session says so out loud.
    if (m.subtype === 'auth_status') {
      this.state.auth = m;
      return this.emit('auth', { body: m });
    }
    if (m.subtype === 'api_retry') return this.emit('retry', { body: m });
    // --include-hook-events arrives as system subtypes, not as top-level message
    // types. Routed here so a client can tell "a hook is thinking" from "the model
    // is thinking" — the two are indistinguishable otherwise, and a synchronous
    // deciding hook can hold a turn for its whole timeout.
    if (m.subtype === 'hook_started' || m.subtype === 'hook_progress' || m.subtype === 'hook_response')
      return this.emit('hook', { phase: m.subtype.slice(5), event: m.hook_name || m.hook_event_name, hookId: m.hook_id, body: m });
    // The only two events a stream-json child emits while a tool is actually RUNNING.
    // Probed against a live child: between the tool_use block and its tool_result there
    // is task_started and then task_notification, and nothing else — no stdout, no
    // progress. Claude Code's own TUI can show a Bash command's output growing because
    // it runs the tool in-process; over stream-json that output does not exist until
    // the result lands. So this is what a client gets to show instead: the moment
    // execution really began (which is NOT when the tool_use block arrived — there were
    // three seconds between them in the probe) and a one-line description of it.
    // Progress and patches for a running task (agent or background shell). Kept ON the
    // block as blk.task so a late attach sees the live activity line and counters.
    if (m.subtype === 'task_progress' || m.subtype === 'task_updated') {
      const blk = this.taskBlock(m);
      if (!blk) return;
      const t = blk.task || (blk.task = { status: 'running' });
      if (m.subtype === 'task_progress') {
        if (m.description) t.activity = m.description;
        if (m.last_tool_name) t.lastTool = m.last_tool_name;
        this.taskUsage(t, m.usage);
      } else {
        const pt = m.patch || {};
        if (pt.status) t.status = pt.status;
        if (pt.end_time) t.endedAt = pt.end_time;
      }
      return this.emit('task_update', { toolUseId: blk.id, task: t });
    }
    if (m.subtype === 'background_tasks_changed') return;   // the per-task events carry the same state
    if (m.subtype === 'task_started' || m.subtype === 'task_notification') {
      // A BACKGROUNDED call answered its tool_result at launch and settled minutes ago;
      // this notification is the only word on what it actually did. Recorded ON the
      // block, not merely broadcast, because an event is gone by the time somebody
      // attaches — and a client that joined late would show the launch message as the
      // outcome forever.
      const blk = this.taskBlock(m);
      // An agent's summary is now a pointer ("report was delivered to you as a
      // message…"); the report itself is handback_report.text.
      const report = m.handback_report && m.handback_report.text || '';
      const desc = report || (m.handback ? '' : m.summary) || m.description || '';
      if (blk) {
        const t = blk.task || (blk.task = {});
        if (m.subtype === 'task_started') {
          Object.assign(t, { taskId: m.task_id || null, status: 'running', startedAt: Date.now(),
            type: m.subagent_type || null, taskType: m.task_type || null,
            depth: m.spawn_depth || null, background: !!m.is_backgrounded, activity: m.description || '' });
        } else {
          t.status = m.status || 'completed';
          t.endedAt = t.endedAt || Date.now();
          if (report) t.result = report;
          if (m.output_file) t.outputFile = m.output_file;
          this.taskUsage(t, m.usage);
          if (blk.status !== 'running') blk.bg = { status: t.status, description: desc };
        }
        this.emit('task_update', { toolUseId: blk.id, task: t });
      }
      return this.emit('tool_run', { toolUseId: m.tool_use_id || (blk && blk.id) || null, taskId: m.task_id || null,
        phase: m.subtype === 'task_started' ? 'started' : 'finished',
        description: desc, taskType: m.task_type || null,
        status: m.status || null, backgrounded: !!m.is_backgrounded });
    }
    // The seam a compaction leaves. What follows it on the wire is one synthetic user
    // message holding the ENTIRE summary of the conversation — 30k characters nobody
    // typed. On disk that message is flagged isCompactSummary and seedHistory drops it;
    // the WIRE sends no such flag, so the boundary is what marks it, and the next user
    // turn is tagged from here.
    if (m.subtype === 'compact_boundary') this._compactMeta = m.compact_metadata || {};
    return this.emit('system', { subtype: m.subtype, body: m });
  }

  // The block a task event belongs to: by tool_use_id when the event names one
  // (task_started/progress/notification), else by the task id it was started under.
  taskBlock(m) {
    let blk = m.tool_use_id ? this.byToolUseId.get(m.tool_use_id) : null;
    if (blk && m.task_id) this.byTaskId.set(String(m.task_id), blk);
    if (!blk && m.task_id) blk = this.byTaskId.get(String(m.task_id)) || null;
    return blk;
  }
  taskUsage(t, u) {
    if (!u) return;
    if (u.total_tokens != null) t.tokens = u.total_tokens;
    if (u.tool_uses != null) t.toolUses = u.tool_uses;
    if (u.duration_ms != null) t.durationMs = u.duration_ms;
  }
  // The task dir the CHILD uses: its list id and config dir come from the env it is
  // actually given (cleanEnv drops the daemon's), as does whether Task* is on at all.
  todoTaskDir(sid) {
    const e = childEnv(this.opt.env, this.opt.cleanEnv);
    if (e.CLAUDE_CODE_ENABLE_TODO_TOOLS === '0' || e.CLAUDE_CODE_ENABLE_TASKS === 'false') return null;
    return tasksDir(e.CLAUDE_CODE_TASK_LIST_ID || sid || this.id, e.CLAUDE_CONFIG_DIR);
  }
  static todoStoreFile(id) { return path.join(MUX_DIR, 'todos', encodeURIComponent(String(id)).replace(/\./g, '%2E') + '.json'); }
  emitTodos() { this.emit('todos', { todos: this.todos.toJSON() }); }
  // The session's own list file, and — for Claude with Task* on — the native task dir
  // user edits write through to. Codex and TodoWrite sessions get ccbb-only user items.
  openTodoStore() {
    const file = Session.todoStoreFile(this.id);
    if (this.agent !== 'codex') this.todos.taskDir = this.todoTaskDir(this.id);
    try {
      // A fork starts from its parent's list and, for Task*, a copy of its task files
      // (the child writes the fork's own list id from here on).
      if (this.opt.fork && this.opt.resume) {
        const parent = String(this.opt.resume);
        TodoList.cloneStore(Session.todoStoreFile(this.agent === 'codex' && !parent.startsWith('codex:') ? 'codex:' + parent : parent), file);
        const from = this.agent !== 'codex' && this.todoTaskDir(parent), to = this.todos.taskDir;
        if (from && to && from !== to && fs.existsSync(from) && !fs.existsSync(to)) {
          fs.mkdirSync(to, { recursive: true, mode: 0o700 });
          for (const n of fs.readdirSync(from)) if (/^(\d{1,9}\.json|\.highwatermark)$/.test(n)) fs.copyFileSync(path.join(from, n), path.join(to, n));
        }
      }
      this.todos.attach(file);
      if (this.todos.taskDir) this.todos.loadClaudeTasks(this.todos.taskDir);
    } catch (e) {}
  }
  todoEdit(m, from) {
    const r = this.todos.edit(m, from);
    if (r.ok) this.emitTodos();
    return r;
  }

  // An invocation nobody answered. /usage, /context and their kind are drawn by the CLI
  // in its own terminal and send NOTHING back over stream-json, so the card would spin
  // for the rest of the session waiting for output that does not exist. Anything that
  // happens after the invocation is proof enough that no output is coming.
  settlePendingCmd() {
    const p = this.pendingCmd;
    if (!p) return;
    this.pendingCmd = null;
    p.command = Object.assign({}, p.command, { kind: 'out', stream: 'stdout', text: '', noOutput: true });
    if (this.messages.some(x => x.id === p.id)) this.emit('message', { message: p, replaced: true });
  }

  // The OTHER carrier for a finished background task: the harness injects the same
  // <task-notification> the system message carries as an ordinary user turn, and for an
  // agent that is often the only one naming the tool it belongs to. Stamped on the block
  // so a card reads the same whether a client watched it happen or attached afterwards.
  //
  // Called from two places, which is the whole reason it is a method: the live wire
  // delivers it as a user message, but the TRANSCRIPT does not — on disk it is a
  // `queue-operation` record, a type seedHistory skips along with the dozen other
  // non-turn kinds. A resumed session therefore rebuilt every backgrounded card with no
  // outcome at all, and they all read "running in background…" forever.
  noteTaskNotification(raw) {
    // Anchored, not a substring search: a notification IS the message, start to end.
    // Matching anywhere meant any turn that so much as quoted the tag — a compaction
    // summary of a conversation about this code, for one — was mistaken for one.
    if (!TASK_NOTE_ONLY.test(String(raw || '').trim())) return;
    const grab = re => (re.exec(raw) || [])[1];
    const tid = (grab(/<tool-use-id>([\s\S]*?)<\/tool-use-id>/) || '').trim();
    const blk = tid ? this.byToolUseId.get(tid) : null;
    if (!blk || blk.status === 'running' || blk.bg) return;
    blk.bg = {
      status: (grab(/<status>([\s\S]*?)<\/status>/) || 'completed').trim(),
      description: (grab(/<summary>([\s\S]*?)<\/summary>/) || '').trim(),
    };
    // The same event the system carrier raises, so the clients have ONE handler for
    // "a background task reported back" rather than one per carrier.
    this.emit('tool_run', { toolUseId: tid, taskId: null, phase: 'finished',
      description: blk.bg.description, taskType: null, status: blk.bg.status,
      backgrounded: true });
  }

  // Normalize an assistant/user message into the render-ready shape both clients
  // share. Two foldings happen here, both copied from what the VS Code webview
  // does rather than invented:
  //   • tool_result blocks are folded INTO the tool_use block they answer, so a
  //     tool call is one card with a status, not two disconnected messages.
  //   • parent_tool_use_id ≠ null means a subagent — kept, tagged, and left for
  //     the client to nest or collapse.
  trimMessages() {
    const MAIN = 8000, SUB = 4000;
    let nSub = this._nSub || 0;
    let needSub = nSub - SUB, over = this.messages.length - nSub - MAIN;
    if (needSub <= 0 && over <= 0) return;
    // One forward pass, in place. An evicted message takes with it every later message
    // that hangs off a card in it (cascading: messages are in order), so no subagent
    // thread outlives the Agent card that anchors its lane.
    const drop = new Set(), ms = this.messages;
    let k = 0;
    for (let i = 0; i < ms.length; i++) {
      const x = ms[i], sub = !!x.parentToolUseId;
      const out = (sub && drop.has(x.parentToolUseId)) || (sub ? needSub > 0 : over > 0);
      if (!out) { ms[k++] = x; continue; }
      if (sub) { needSub--; nSub--; } else over--;
      for (const b of x.blocks || []) if (b.type === 'tool_use') drop.add(b.id);
    }
    ms.length = k;
    this._nSub = nSub;
  }
  onModelMessage(m, role) {
    // Through the first turn every message is a chance the transcript now exists, or has
    // a title: write the -n name to it, or take the one Claude generated, without waiting
    // for the turn to end. Debounced; after that, stats refresh at turn ends as before.
    if (!this._seeding && (this.pendingName || !this._transcriptSeen ||
        (!this._firstResult && !(this.state.stats && this.state.stats.title)))) this.refreshStats();
    const msg = m.message || {};
    const content = Array.isArray(msg.content) ? msg.content
      : (msg.content != null ? [{ type: 'text', text: String(msg.content) }] : []);

    // A user message that is only tool_results is not a turn — it's the answer to
    // tool calls already on screen. Fold and emit updates instead of a message.
    if (role === 'user' && content.length && content.every(b => b.type === 'tool_result')) {
      this.markRequest(m.parent_tool_use_id || '');
      for (const b of content) {
        const blk = this.byToolUseId.get(b.tool_use_id);
        if (blk) {
          blk.status = b.is_error ? 'error' : 'done';
          blk.result = b.content;
          // tool_use_result on the wire, toolUseResult in the transcript file. Read
          // both or a seeded card loses the rich result the renderers key off.
          blk.resultMeta = m.tool_use_result || m.toolUseResult || null;
          // An async agent's id, so its task events and hand-back find this card even
          // when the task_started that would have said so was never on disk.
          if (blk.resultMeta && blk.resultMeta.agentId) this.byTaskId.set(String(blk.resultMeta.agentId), blk);
          // A subagent's TodoWrite is its own scratch list, not the session's (Task* is
          // one shared list, so those still count).
          if (TODO_TOOLS.has(blk.name) && !(blk.name === 'TodoWrite' && blk.parentToolUseId)
            && this.todos.applyClaude(blk, this._seeding ? m.timestamp : null)) this.emitTodos();
          this.emit('tool_end', { toolUseId: b.tool_use_id, name: blk.name, status: blk.status,
            result: blk.result, meta: blk.resultMeta, parentToolUseId: blk.parentToolUseId || null });
        }
      }
      return;
    }

    const entry = {
      id: m.uuid || uuid(), apiId: msg.id || null, role, ts: m.timestamp || nowIso(),
      model: msg.model || null,
      parentToolUseId: m.parent_tool_use_id || null,
      // is_meta is what the WIRE sends; isMeta is what the transcript file uses. Read
      // both or every synthetic message looks like an ordinary one.
      isMeta: !!(m.isMeta || m.is_meta), isSynthetic: !!m.isSynthetic,
      // Seeded from the transcript rather than from this run of the child. Clients
      // dim it, so "what was already here" is distinguishable from "what just
      // happened" without a second renderer.
      hist: !!this._seeding,
      by: null, blocks: [], command: null,
    };

    // A subagent's report, delivered as a synthetic user turn (origin.kind 'peer'; on
    // disk an isMeta user record with the same origin). Not something anyone typed:
    // tagged with the card it answers, and the report recorded on that card.
    const origin = m.origin;
    if (role === 'user' && origin && origin.kind === 'peer') {
      const from = String(origin.senderTaskId || origin.from || '');
      const blk = from ? this.byTaskId.get(from) : null;
      const report = handbackText(origin.body);
      entry.handback = { from, name: origin.name || null, toolUseId: blk ? blk.id : null, text: report };
      if (blk) {
        const t = blk.task || (blk.task = {});
        t.result = report;
        if (!t.status || t.status === 'running') t.status = 'completed';
        if (!this._seeding) this.emit('task_update', { toolUseId: blk.id, task: t });
      }
    }

    // The compaction summary itself. Kept — it is the only record of everything that
    // was dropped — but tagged, so a client draws the seam and the text sits behind it
    // instead of a wall of prose landing in the middle of the transcript attributed to
    // whoever happened to type /compact.
    if (role === 'user' && this._compactMeta) {
      const md = this._compactMeta; this._compactMeta = null;
      entry.compact = {
        trigger: md.trigger || 'manual',
        preTokens: md.pre_tokens || 0, postTokens: md.post_tokens || 0,
        durationMs: md.duration_ms || 0,
      };
      entry.blocks = content.filter(b => b.type === 'text').map(b => ({ type: 'text', text: b.text }));
      this.messages.push(entry);
      return this.emit('message', { message: entry, replaced: false });
    }

    if (role === 'user') this.noteTaskNotification(content.filter(b => b.type === 'text').map(b => b.text).join('\n'));

    // A local command's result, in whichever carrier it arrived. Tagged, not rendered
    // as a turn: it is output, and the thing that produced it was a command.
    const text0 = content.filter(b => b.type === 'text').map(b => b.text).join('\n');
    // Pure plumbing: the harness wraps a locally-typed slash command in a caveat aimed
    // at the model ("DO NOT respond to these messages"). It is not a turn, it is not
    // output, and it was being rendered as a user message directly under the command
    // card. Dropped here rather than hidden in each client — and dropping it also keeps
    // it from landing between an invocation and its output, where it would break the
    // pairing below.
    if (CAVEAT_ONLY.test(text0.trim())) return;

    const cmd = parseCommand(m.local_command_source || '') ||
      (role === 'user' || entry.isMeta ? parseCommand(text0) : null);
    if (cmd) {
      // content is authoritative for the OUTPUT — the child unwraps it there already —
      // and the envelope only for whether it is stdout or stderr. Re-extracting the
      // text from the envelope would lose whatever the child chose to normalize.
      entry.command = cmd.kind === 'out'
        ? { kind: 'out', stream: cmd.stream, text: (m.local_command_source && text0) || cmd.text }
        : cmd;
      // One command, one card. The child reports a slash command in two messages — the
      // <command-name> invocation, then the <local-command-stdout> answer — and each was
      // becoming a card of its own: an invocation stuck at "running" forever, and an
      // unlabelled block of output under it. They are one act, so the answer folds into
      // the invocation the way a tool_result folds into its tool_use.
      if (entry.command.kind === 'run') {
        // The child echoing back the command the mux just drew a card for. Not every
        // build does this — a live child sends no <command-name> over the wire at all —
        // but where it does, the echo is the same act and must not become a second card
        // beside the one already waiting for an answer.
        const p0 = this.pendingCmd;
        if (p0 && p0.command.name === entry.command.name) return;
        // Otherwise it is a genuinely new invocation, and it settles the one before it:
        // two commands in a row must not leave the earlier card spinning forever.
        this.settlePendingCmd();
        this.pendingCmd = this.lastCmd = entry;
      }
      // Output for a card that was already settled empty. A successful /compact answers
      // a full three minutes later, with nothing between the invocation and the answer
      // but the compaction itself — and the answer carries no <command-name>, so with
      // the card gone it became a second, nameless card reading "/" over "Compacted".
      else if (this.lastCmd && this.lastCmd !== this.pendingCmd &&
               this.lastCmd.command && this.lastCmd.command.noOutput && !entry.command.name) {
        const q = this.lastCmd;
        q.command = Object.assign({}, entry.command, { name: q.command.name, args: q.command.args });
        if (this.messages.some(x => x.id === q.id)) {
          this.emit('message', { message: q, replaced: true });
          return;
        }
      }
      else if (this.pendingCmd) {
        const p = this.pendingCmd;
        this.pendingCmd = null;
        p.command = Object.assign({}, entry.command, {
          name: entry.command.name || p.command.name,
          args: entry.command.args || p.command.args,
        });
        p.by = p.by || entry.by;
        const at0 = this.messages.findIndex(x => x.id === p.id);
        if (at0 >= 0) { this.emit('message', { message: p, replaced: true }); return; }
      }
    }
    // Anything else arriving while an invocation is unanswered settles it.
    else this.settlePendingCmd();
    // The replay of a turn we submitted: reattach who typed it. Matching on text
    // is enough — the child preserves content verbatim and submissions are FIFO.
    // A command's echo is not a turn somebody typed, and slash commands no longer enter
    // the FIFO at all — falling through here would shift a real turn's entry off it and
    // hand that turn's name to a command.
    if (role === 'user' && m.isReplay && !entry.command && !entry.handback) {
      const i = this.attribution.findIndex(a => a.text != null && a.text === msg.content);
      if (i >= 0) { entry.by = this.attribution[i].label; this.attribution.splice(i, 1); }
      else if (this.attribution.length) entry.by = this.attribution.shift().label;
    }

    for (const b of content) {
      if (b.type === 'text' && role === 'user' && hasTodoBlock(b.text)) {
        const t = stripTodoBlock(b.text); entry.todoSync = true;
        if (t) entry.blocks.push({ type: 'text', text: t });
      }
      else if (b.type === 'text') entry.blocks.push({ type: 'text', text: b.text });
      else if (b.type === 'thinking') entry.blocks.push({ type: 'thinking', text: b.thinking || b.text || '' });
      else if (b.type === 'image') entry.blocks.push({ type: 'image', source: b.source });
      else if (b.type === 'tool_use') {
        const blk = { type: 'tool_use', id: b.id, name: b.name, input: b.input, status: 'running', result: null,
          // Carried onto the block as well as the message: the clients dim a seeded turn
          // with ccbb's '.msg.hist .msg-body, .tool-card.hist', and the card is named on
          // its own there — a flag only on the wrapper leaves every card at full strength.
          hist: !!this._seeding,
          parentToolUseId: entry.parentToolUseId };
        this.byToolUseId.set(b.id, blk);
        entry.blocks.push(blk);
      } else entry.blocks.push({ type: b.type, raw: b });
    }

    // The streaming path already built this message block-by-block; replace it in
    // place so the final, authoritative copy wins over the accumulated deltas.
    const at = this.messages.findIndex(x => x.id === entry.id);
    if (at >= 0) this.messages[at] = entry; else { this.messages.push(entry); if (entry.parentToolUseId) this._nSub = (this._nSub || 0) + 1; }
    // Roomy enough that a seeded history (HISTORY_SEED) plus a long live session do
    // not push each other out: the cap exists to bound memory, not to age turns out.
    // Subagents' threads have their own budget, so hydrated lanes evict each other
    // (oldest first) rather than the main conversation and the Agent cards they hang off.
    this.trimMessages();

    this.flushDelta();
    this.emit('message', { message: entry, replaced: at >= 0 });
    for (const b of entry.blocks) if (b.type === 'tool_use') this.emit('tool_start', { toolUseId: b.id, name: b.name,
      input: b.input, messageId: entry.id, parentToolUseId: entry.parentToolUseId });
  }

  // Token deltas. Coalesced on a ~50ms timer rather than emitted per token — a
  // phone on cellular must not be able to make the session's reader loop wait on
  // it — but coalescing only within ONE (message, block, kind). A single buffer
  // for the whole session would merge a text block into the thinking block that
  // follows it inside the same window and emit one blob under whichever kind
  // happened to arrive last, with tool-input JSON mixed into the prose.
  //
  // The identity comes from message_start / content_block_start, NOT from the
  // stream_event's own uuid — that uuid identifies the event, not the message, so
  // a client keying on it could never match a delta to the final message that
  // supersedes it. `messageId` here is the API message id, echoed on the
  // normalized message as `apiId` so a renderer can suppress the text it already
  // streamed instead of printing it twice.
  flushDelta() {
    if (this._deltaTimer) { clearTimeout(this._deltaTimer); this._deltaTimer = null; }
    const text = this._deltaBuf; this._deltaBuf = ''; this._deltaKey = null;
    if (text) this.emit('delta', { ...this._deltaMeta, text });
  }

  // ── generation timing ──────────────────────────────────────────────────────
  // What the transcript can't say: a JSONL entry is stamped when its block is written, so
  // history only knows the whole response time, queueing and prefill included. The stream
  // does know. Per stream (main agent, each subagent): time to first token from the
  // request that started it — the prompt sent, or the tool results that went back — and
  // the decode rate between the first and last token. Output tokens come from
  // message_delta's usage, the count the model itself reports.
  markRequest(key) {
    if (!this._reqAt) this._reqAt = new Map();
    this._reqAt.set(key, Date.now());
  }
  trackGen(key, e) {
    if (!this._gen) this._gen = new Map();
    const now = Date.now();
    if (e.type === 'message_start') {
      const req = this._reqAt && this._reqAt.get(key);
      this._gen.set(key, { reqAt: req || null, firstAt: null, lastAt: null,
        out: (e.message && e.message.usage && e.message.usage.output_tokens) || 0 });
      if (this._reqAt) this._reqAt.delete(key);
      return;
    }
    const g = this._gen.get(key);
    if (!g) return;
    if (e.type === 'content_block_delta') {
      if (!g.firstAt) g.firstAt = now;
      g.lastAt = now;
    } else if (e.type === 'message_delta' && e.usage && e.usage.output_tokens != null) {
      g.out = e.usage.output_tokens;
    } else if (e.type === 'message_stop') {
      this._gen.delete(key);
      if (!g.firstAt) return;
      const decodeMs = g.lastAt - g.firstAt;
      // Under a quarter second of deltas is one buffered burst, not a rate.
      const gen = {
        ttftMs: g.reqAt != null ? g.firstAt - g.reqAt : null,
        decodeMs, outTokens: g.out,
        tps: decodeMs >= 250 && g.out > 1 ? (g.out - 1) / (decodeMs / 1000) : null,
        parentToolUseId: key || null,
      };
      if (!key) this.state.lastGen = gen;
      this.emit('gen', gen);
    }
  }

  // The footer between turn ends. A turn of tool calls is many API responses, and the
  // transcript recount (refreshStats) is a full re-read — over a second on a session of
  // hundreds of MB — so it runs at turn end (and through the first turn, for the title).
  // Each response's own usage, priced the way the transcript reader prices it, moves
  // cost, turns and context the moment the response is complete; the next recount
  // replaces these with the exact figures (spike-discounted peak, context cost, and any
  // response a mid-turn recount had already read being counted twice in between).
  trackUsage(key, e) {
    if (!this._usage) this._usage = new Map();
    if (e.type === 'message_start') {
      const msg = e.message || {};
      this._usage.set(key, { id: msg.id || '', model: msg.model || this.state.model || '', u: { ...(msg.usage || {}) } });
      return;
    }
    const r = this._usage.get(key);
    if (!r) return;
    if (e.type === 'message_delta' && e.usage) {
      for (const k of Object.keys(e.usage)) if (e.usage[k] != null) r.u[k] = e.usage[k];
      return;
    }
    if (e.type !== 'message_stop') return;
    this._usage.delete(key);
    const u = r.u, inp = u.input_tokens || 0, out = u.output_tokens || 0;
    const cr = u.cache_read_input_tokens || 0, cw = u.cache_creation_input_tokens || 0;
    const p = common.priceForModel(r.model, common.providerOf(r.id, r.model));
    const cc = u.cache_creation || null;
    const cw5 = cc ? (cc.ephemeral_5m_input_tokens || 0) : cw, cw1 = cc ? (cc.ephemeral_1h_input_tokens || 0) : 0;
    const cost = (inp * p.input + out * p.output + cr * p.cacheRead + cw5 * p.cacheWrite5m + cw1 * p.cacheWrite1h) / 1e6;
    const st = this.state;
    st.cost = (st.cost || 0) + cost;
    st.tokens = (st.tokens || 0) + inp + out + cr + cw;
    if (key) st.subTurns = (st.subTurns || 0) + 1;
    else {
      st.turns = (st.turns || 0) + 1;
      const ctx = inp + cr + cw + out;   // computeSessionStats' context figure
      if (ctx) { st.contextTokens = ctx; st.contextPeak = Math.max(st.contextPeak || 0, ctx); st.contextPostCompact = false; }
    }
    this._liveCounted = this._liveDirty = true;
    this.emit('stats', { cost: st.cost, tokens: st.tokens, turns: st.turns, subTurns: st.subTurns,
      contextTokens: st.contextTokens, contextPeak: st.contextPeak, contextPostCompact: st.contextPostCompact });
    this.mux.notifyChange();
  }

  onStreamEvent(m) {
    const e = m.event || {};
    // One open message per stream: the main agent and each subagent (forwarded with
    // their parent_tool_use_id) interleave, and a single session-wide id let a
    // subagent's message_start relabel the main reply's deltas mid-stream.
    const streamKey = m.parent_tool_use_id || '';
    if (!this._streamMsgIds) this._streamMsgIds = new Map();
    const streamMsgId = this._streamMsgIds.get(streamKey) || null;
    this.trackGen(streamKey, e);
    this.trackUsage(streamKey, e);
    if (e.type === 'message_start') {
      this.flushDelta();
      // A turn can also begin without passing through submit — a session resumed with
      // one already in flight, a hook that prompts. The child answering is proof enough.
      this.beginTurn();
      const id = (e.message && e.message.id) || null;
      this._streamMsgIds.set(streamKey, id);
      return this.emit('turn_start', { messageId: id, parentToolUseId: m.parent_tool_use_id || null });
    }
    if (e.type === 'content_block_start') {
      this.flushDelta();
      const cb = e.content_block || {};
      // index and parent ride along so a client can pair the input deltas that follow
      // (keyed by message + block index) with this call, and nest it where it belongs.
      if (cb.type === 'tool_use') this.emit('tool_pending', { name: cb.name, id: cb.id, messageId: streamMsgId,
        index: e.index, parentToolUseId: m.parent_tool_use_id || null });
      return;
    }
    if (e.type === 'content_block_stop' || e.type === 'message_stop') return this.flushDelta();
    if (e.type === 'content_block_delta' && e.delta) {
      const d = e.delta;
      const text = d.text || d.thinking || d.partial_json || '';
      if (!text) return;
      const deltaKind = d.type === 'thinking_delta' ? 'thinking'
        : d.type === 'input_json_delta' ? 'input' : 'text';
      const key = `${streamMsgId}|${e.index}|${deltaKind}`;
      if (this._deltaKey && this._deltaKey !== key) this.flushDelta();
      this._deltaKey = key;
      this._deltaMeta = { deltaKind, index: e.index, messageId: streamMsgId,
        parentToolUseId: m.parent_tool_use_id || null };
      this._deltaBuf = (this._deltaBuf || '') + text;
      if (!this._deltaTimer) this._deltaTimer = setTimeout(() => this.flushDelta(), DELTA_COALESCE_MS);
    }
  }
}

// ── Mux server ───────────────────────────────────────────────────────────────
// HTTP for the control surface (list / new / stop), WebSocket for attach. The
// mux→client protocol is ccbb's own, not a passthrough of the CLI's: when
// Anthropic adds a message type, one adapter above changes and neither renderer
// has to.
class Mux {
  constructor(opt) {
    this.sessions = new Map();
    this.opt = opt || {};
    this.token = common.peerToken ? common.peerToken() : null;
    // The raw logs hold every byte the child printed, tool output included. They are
    // written 0600 now (Session); ones an older ccbb left at the umask's 0644 are
    // tightened here, once, along with the directory they sit in.
    try {
      if (fs.existsSync(MUX_DIR)) {
        fs.chmodSync(MUX_DIR, 0o700);
        for (const f of fs.readdirSync(MUX_DIR)) if (/\.(ndjson|json)$/.test(f)) { try { fs.chmodSync(path.join(MUX_DIR, f), 0o600); } catch {} }
      }
    } catch {}
    // Optional: a mux with no UI file still serves its API and sockets.
    try { this.ui = require('./ccbb-mux-web').mount(this); } catch (e) { this.ui = null; }
    this.ready = new Promise(resolve => setImmediate(resolve)).then(() => require('./ccbb-codex-session').restore(this)).catch(() => {});
  }

  // Shut every child down. ccbb web owns real `claude` processes now, where the
  // standalone daemon used to — and a daemon dying took its children with it only
  // because it was their parent and nothing else was left to reap them.
  async stopAll() {
    await Promise.all([...this.sessions.values()].map(s => s.stop(true, SYS).catch(() => {})));
  }

  // For the way out. process.on('exit') runs synchronously, so there is no awaiting a
  // graceful drain there — and a claude child left behind by its dying parent keeps a
  // session id, a socket and an API bill alive with nothing attached to it.
  killAll() {
    for (const s of this.sessions.values()) { try { if (s.killNow) s.killNow(); else if (s.child) s.child.kill('SIGKILL'); } catch {} }
  }
  recordOwner(id, rec) { setOwner(id, rec.owner, rec.keyHash); }

  // The host's "a row changed" hook. Set by ccbb web; absent everywhere else, which
  // is why every caller goes through here rather than testing for it.
  notifyChange() { if (this.onChange) { try { this.onChange(); } catch {} } }

  // ctx: who is asking. `public` — the request came in on the public name, and gets
  // presets only (see presetsOnly). `key` — the x-ccbb-owner-key it carried, which is what
  // lets it resume or fork an owned session. The new session's owner key, when one is
  // minted or confirmed, comes back in ctx.ownerKey: the create response is the one
  // place it is ever sent.
  create(o, ctx) {
    o = o || {}; ctx = ctx || {};
    if (!o || typeof o !== 'object' || Array.isArray(o)) throw Object.assign(new Error('bad options'), { code: 'EINVAL' });
    if (ctx.public) presetsOnly(o);
    if (o.agent && !['claude', 'codex'].includes(o.agent)) throw new Error('Unknown agent');
    const owner = o.owner == null ? '' : String(o.owner).trim();
    const noRemember = !!o.noRemember;
    delete o.owner; delete o.ownerRec; delete o.noRemember;
    o.cleanEnv = !!o.cleanEnv;
    if (owner.length > 64) throw Object.assign(new Error('owner: at most 64 characters'), { code: 'EINVAL' });
    // An owned Codex session runs as `codex exec`, a process per turn (ccbb-codex-exec.js),
    // never as a thread of the shared app-server: there any client of the socket can
    // override a turn's sandbox, a loaded thread keeps its old config, and an interrupt
    // leaves the running command alive. Its arguments are the owner's, whole, every turn.
    const exec = !!owner && (o.agent === 'codex' || agentOfBin(o.bin) === 'codex');
    if (o.cleanEnv && !exec && (o.agent === 'codex' || agentOfBin(o.bin) === 'codex'))
      throw Object.assign(new Error('cleanEnv for Codex needs an owner (exec sessions)'), { code: 'EINVAL' });
    if (exec) {
      const bad = ['config', 'sandbox', 'approvalPolicy', 'approvalsReviewer', 'fork', 'model', 'effort', 'permissionMode'].filter(k => o[k] != null && o[k] !== false);
      if (bad.length) throw Object.assign(new Error('owned Codex sessions take their settings in args, not: ' + bad.join(', ')), { code: 'EINVAL' });
      if (!Array.isArray(o.args) || !o.args.every(a => typeof a === 'string'))
        throw Object.assign(new Error('owned Codex sessions need args (an array of strings)'), { code: 'EINVAL' });
      if (o.args.some(a => ['resume', '-C', '--cd', '-'].includes(a) || /^--(json|cd=)/.test(a)))
        throw Object.assign(new Error('args: resume, -C, --json and - are ccbb\'s to add'), { code: 'EINVAL' });
      if (!o.sessionId) throw Object.assign(new Error('owned Codex sessions need a sessionId'), { code: 'EINVAL' });
      o.agent = 'codex';
    }
    // An owned id is taken over — resumed, forked, or reused as a new session's id — only
    // with its key. Checked before anything else runs: a refused resume starts nothing.
    const owners = readOwners();
    for (const ref of [o.resume, o.sessionId]) {
      const rec = ref && owners[String(ref)];
      if (rec && !keyMatches(rec, ctx.key)) {
        const e = new Error(`session ${String(ref).slice(0, 8)} is driven by ${rec.owner} — resume it there`);
        e.code = 'EPERM'; e.reason = 'owned'; throw e;
      }
    }
    // Whose the session is, one rule over (the target id's record, the caller's key):
    //  - the id is owned (resumed in place, or reused as a new session's id): its record
    //    stays — the key was checked above — and the key is confirmed back;
    //  - a new id, `owner` set, and a key in the request: that key (64 hex), so a creator
    //    that stored its key BEFORE asking loses nothing when the reply never arrives (a
    //    timeout, a restart of either side) — the session is still its to stop and resume;
    //  - a new id, `owner` set, no key: one is minted and sent back, once, as before.
    // A caller's key never takes over an owned id: that needs the id's own key (above).
    const inPlace = o.resume && !o.fork ? owners[String(o.resume)] : null;
    const sameId = !o.resume && o.sessionId ? owners[String(o.sessionId)] : null;
    const held = inPlace || sameId;
    let ownerKey = null;
    // An owned Codex thread only ever comes back as exec, with its owner's args: the
    // app-server would resume it on whatever config it last had, or on none.
    if ((held || owners[String(o.resume || '').replace(/^codex:/, '')]) && o.agent === 'codex' && !exec) {
      const e = new Error('an owned Codex session is resumed by its owner, with its arguments'); e.code = 'EPERM'; e.reason = 'owned'; throw e;
    }
    if (held) { o.ownerRec = { owner: owner || held.owner, keyHash: held.keyHash }; ownerKey = ctx.key; }
    else if (owner) {
      if (ctx.key != null && !/^[0-9a-f]{64}$/.test(String(ctx.key)))
        throw Object.assign(new Error('owner key: 64 hex characters'), { code: 'EINVAL' });
      ownerKey = ctx.key != null ? String(ctx.key) : crypto.randomBytes(32).toString('hex');
      o.ownerRec = { owner, keyHash: hashKey(ownerKey) };
    }
    // A new session's id that is already in this mux. The same owned id with its key, while
    // it runs, is a retry of a create whose reply was lost: it gets that session back (no
    // second child, nothing changed). Anything else is refused — a second Session under one
    // id would orphan the first's child, and Claude refuses a --session-id it has already
    // used (an exited one is resumed, not created again).
    if (o.sessionId && !o.resume && this.sessions.has(String(o.sessionId))) {
      const cur = this.sessions.get(String(o.sessionId));
      if (cur.ownerRec && cur.state.status !== 'exited' && keyMatches(cur.ownerRec, ctx.key)) {
        ctx.ownerKey = ctx.key;
        return cur;
      }
      const e = new Error('session ' + String(o.sessionId).slice(0, 8) + ' is already in this mux — resume it instead');
      e.code = 'EBUSY'; e.reason = 'id-in-use'; throw e;
    }
    // compactAt: a size, 'default' (clear), 'remembered' (a restart: whatever the dialog
    // last chose for this binary), or absent (nothing set, nothing remembered). A size or
    // 'default' from a caller is also what the dialog offers for this binary next time.
    const compactBin = o.bin || (o.agent === 'codex' ? 'codex' : '');
    let remember = false;
    if (o.compactAt === 'remembered') o.compactAt = rememberedCompactAt(compactBin);
    else if (o.compactAt !== undefined) { o.compactAt = parseCompactAt(o.compactAt); remember = true; }
    // noRemember: a creator that sets Compact at for its own sessions (zdte) is not the
    // dialog choosing a default for this binary, and must not change what it offers next.
    const keep = () => { if (remember && !noRemember) rememberCompactAt(compactBin, o.compactAt ?? null); };
    if (o.compactAt == null) delete o.compactAt;
    else if (exec) o.args = [...o.args, '-c', 'model_auto_compact_token_limit=' + o.compactAt];
    else if (o.agent === 'codex') o.config = { ...(o.config || {}), model_auto_compact_token_limit: o.compactAt };
    // The second name is for the claude.* wrappers, which clear the first before setting
    // up their mode and re-export it from this one.
    else o.env = { ...(o.env || {}), CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(o.compactAt), CCBB_COMPACT_WINDOW: String(o.compactAt) };
    // A remote codex app-server resolves its cwd on its own machine, not this one.
    if (o.cwd && !(o.agent === 'codex' && process.env.CCBB_CODEX_ENDPOINT)) o.cwd = resolveCwd(o.cwd);
    if (exec) {
      // Nothing runs until the first submit; the id is the owner's, the thread comes later.
      if (o.resume && this.sessions.has(String(o.sessionId))) {
        const cur = this.sessions.get(String(o.sessionId));
        if (cur.state.status !== 'exited') { const e = new Error('session ' + String(o.sessionId).slice(0, 8) + ' is already running in this mux'); e.code = 'EBUSY'; e.reason = 'running-in-mux'; throw e; }
      }
      o.bin = o.bin || 'codex';
      o.resume = o.resume ? String(o.resume).replace(/^codex:/, '') : null;
      const { CodexExecSession } = require('./ccbb-codex-exec');
      const s = new CodexExecSession(this, o);
      // A resumed thread is the owner's from here on, even one it never owned before (an
      // M12 thread going live): under both spellings, as a new thread is on its first event.
      try { for (const id of [s.id, ...(o.resume ? [o.resume, 'codex:' + o.resume] : [])]) setOwner(id, o.ownerRec.owner, o.ownerRec.keyHash); }
      catch (e) { throw new Error('could not record the owner: ' + e.message); }
      ctx.ownerKey = ownerKey;
      this.sessions.set(s.id, s);
      keep();
      this.notifyChange();
      return s;
    }
    if (o.agent === 'codex') {
      if (!this.codexCreates) this.codexCreates = new Map();
      const key = o.resume && !o.fork ? o.resume.replace(/^codex:/, '') : uuid();
      if (this.codexCreates.has(key)) return this.codexCreates.get(key);
      const creating = require('./ccbb-codex-session').createCodexSession(this, o)
        .then(s => { keep(); return s; }).finally(() => this.codexCreates.delete(key));
      this.codexCreates.set(key, creating); return creating;
    }
    o.bin = resolveBin(o.bin);
    // The resume ref becomes the session id verbatim, so anything but a full id — a
    // short id, a name — would mint a session named after it and hand the child a
    // --resume it cannot honour. Refuse it here, where every producer passes through.
    if (o.resume && !UUID_RE.test(String(o.resume))) {
      const e = new Error(`resume needs a full session id, not '${o.resume}'`);
      e.code = 'EINVAL'; throw e;
    }
    // Resuming in place while the session is ALREADY running means two writers on one
    // transcript — the docs are explicit that the messages interleave. Forking is the
    // supported way to work from a live session, so say so rather than corrupt it.
    if (o.resume && !o.fork) {
      // Still in the map is not the same as still running — a stopped session stays
      // there so its transcript stays browsable, and refusing to resume THAT would
      // make the mux the one place you cannot pick a session back up.
      const held = this.sessions.get(o.resume);
      if (held && held.state.status !== 'exited') {
        const e = new Error('session ' + o.resume.slice(0, 8) + ' is already running in this mux — use --fork to branch it');
        // Two very different situations share the 409, and the caller acts on them
        // differently — the web UI OPENS the session it was told is already running,
        // and only reports the other. Carry a code for that, not prose to match on.
        e.code = 'EBUSY'; e.reason = 'running-in-mux'; throw e;
      }
      let live = false;
      try { live = !!common.sessionLiveness(o.resume).live; } catch {}
      if (live) {
        const e = new Error('session ' + o.resume.slice(0, 8) + ' is live in a terminal — resuming it here would interleave both into one transcript; use --fork to branch it');
        e.code = 'EBUSY'; e.reason = 'live-in-terminal'; throw e;
      }
    }
    const s = new Session(this, o);
    // Persisted before the session is listed: a mux that dies a moment later must still
    // know, on the way back, that this id is not anyone's to resume.
    if (o.ownerRec) {
      try { setOwner(s.id, o.ownerRec.owner, o.ownerRec.keyHash); }
      catch (e) { s.stop(true, SYS).catch(() => {}); throw new Error('could not record the owner: ' + e.message); }
      ctx.ownerKey = ownerKey;
    }
    this.sessions.set(s.id, s);
    keep();
    this.notifyChange();
    return s;
  }
  // Resolve a session the way a person names one: full id, name, or the short id
  // `ccbb ls` prints. Names beat short ids because a name is what the user chose, and
  // a live holder beats an exited one because "attach to foo" means the foo that is
  // running. There is deliberately NO name-prefix matching: an id prefix is
  // unambiguous by construction, but `ccbb stop foo` quietly hitting `foo-bar` is a
  // footgun with no undo.
  get(ref) {
    try { ref = decodeURIComponent(ref); } catch {}
    if (!ref) return null;
    if (this.sessions.has(ref)) return this.sessions.get(ref);
    const all = [...this.sessions.values()];
    const live = all.filter(s => s.state.status !== 'exited');
    // Titles are the agent's and need not be unique; a title that names more than one
    // session names none of them.
    const named = [live, all].map(l => l.filter(s => s.label === ref)).find(l => l.length);
    if (named) return named.length === 1 ? named[0] : null;
    const hits = all.filter(s => s.id.startsWith(ref) || (s.state.nativeId && s.state.nativeId.startsWith(ref)));
    return hits.length === 1 ? hits[0] : null;
  }
  list() {
    // stats is dropped: it is a whole transcript's breakdown per row, wanted by the one
    // client that opens a session and by nothing that merely lists them.
    return [...this.sessions.values()].map(s => {
      const { stats, ...state } = s.state;
      return { ...state, clients: s.clients.size, pending: s.pending.size, messages: s.messages.length,
        titlePending: !!s.pendingName };
    });
  }

  // The pids of the TERMINAL clients attached to a session — what ccbb web needs to find
  // the tmux pane a `ccbb attach` is sitting in. Browsers have no pid to give.
  tuiPids(sessionId) {
    const s = this.get(sessionId);
    if (!s) return [];
    return [...s.clients].filter(c => c.kind === 'tui' && c.pid).map(c => Number(c.pid));
  }

  // subUrl is the request path with the host's /mux prefix already stripped. Passed
  // rather than taken from req.url: mutating the request under the host would leave
  // every later handler — logging, error paths — seeing a URL that was never asked for.
  //
  // No auth check here. ccbb web owns the port and has already decided; a second gate
  // reading the same token would be one more thing to keep in step, and the failure it
  // invites is the quiet one where they disagree.
  onHttp(req, res, subUrl) {
    const send = (code, obj) => {
      const b = Buffer.from(JSON.stringify(obj));
      res.writeHead(code, { 'content-type': 'application/json', 'content-length': b.length });
      res.end(b);
    };
    const url = new URL(subUrl || req.url, 'http://x');
    const p = url.pathname;
    // Who is asking, for the two things the mux itself decides: presets on the public
    // name (create), and the owner key of a locked session. The key is a header, never a
    // query parameter or a body field — nothing that ends up in a URL, a log or a page.
    const pub = !!(common.isPublicRequest && common.isPublicRequest(req));
    const ownerKey = typeof req.headers['x-ccbb-owner-key'] === 'string' ? req.headers['x-ccbb-owner-key'] : null;
    const owns = s => !s.isOwner || s.isOwner(ownerKey);
    const errCode = e => e.code === 'EBUSY' ? 409 : e.code === 'EINVAL' ? 400 : e.code === 'EPERM' ? 403 : 500;

    if (p === '/api/codex/loaded' && req.method === 'GET') {
      (async () => {
        const { CodexSocket, endpoint, loadedThreads } = require('./ccbb-codex-session');
        const rpc = await new CodexSocket(await endpoint()).connect();
        try {
          const ids = await loadedThreads(rpc), threads = [];
          for (const id of ids) { try { const r=await rpc.request('thread/read',{threadId:id}); threads.push({id,title:require('./ccbb-agent-codex').codexTitle(r.thread, id),cwd:r.thread.cwd}); } catch {} }
          send(200,{threads,endpoint:rpc.endpoint});
        } finally {rpc.close();}
      })().catch(e=>send(503,{error:e.message})); return;
    }
    if (p === '/api/bins' && req.method === 'GET') {
      const remembered = readNewSessionPrefs().compactAt || {};
      return send(200, { bins: scanBins().map(b => ({ ...b, compactAt: Number.isFinite(remembered[b.path]) ? remembered[b.path] : null })) });
    }
    // ?bin=: Claude's aliases, or what the Codex app-server lists. The bin matters for
    // Codex only when no app-server is up yet — it is the one that gets launched.
    if (p === '/api/models' && req.method === 'GET') {
      let bin = url.searchParams.get('bin') || '';
      if (agentOfBin(bin) !== 'codex') return send(200, { models: CLAUDE_MODELS });
      try { bin = resolveBin(bin); } catch (e) { return send(400, { error: e.message }); }
      (async () => {
        const { CodexSocket, endpoint } = require('./ccbb-codex-session');
        const rpc = await new CodexSocket(await endpoint(bin)).connect();
        try {
          const r = await rpc.request('model/list', {});
          send(200, { models: (r.data || []).map(m => ({ id: m.model, name: m.displayName || m.model, isDefault: !!m.isDefault })) });
        } finally { rpc.close(); }
      })().catch(e => send(503, { error: e.message })); return;
    }
    if (p === '/api/agent-auth' || p === '/api/agent-auth/login' || p === '/api/agent-auth/login/code') {
      const auth = require('./ccbb-agent-auth');
      // claude*/codex* by name, and sso-hlp* for AWS SSO — a server without sso-hlp
      // answers `missing` so the UI can leave the AWS icon out rather than show an error.
      const withBin = (bin, fn) => {
        let agent = /^sso-hlp/i.test(path.basename(String(bin || ''))) ? 'aws' : null;
        try { bin = resolveBin(bin); agent = agent || agentOfBin(bin); if (!agent) throw Object.assign(new Error('the binary’s name must start with claude, codex or sso-hlp'), { code: 'EINVAL' }); }
        catch (e) { return agent === 'aws' ? send(200, { bin, agent, missing: true, loggedIn: false, error: e.message }) : send(400, { error: e.message }); }
        Promise.resolve(fn(bin, agent)).then(r => send(200, r), e => send(e.code === 'ENOENT' ? 404 : e.code === 'EINVAL' ? 400 : e.code === 'EBUSY' ? 409 : 500, { error: e.message }));
      };
      if (req.method === 'GET') {
        const bin = url.searchParams.get('bin');
        if (p === '/api/agent-auth') return withBin(bin, (b, a) => auth.status(b, a, { fresh: url.searchParams.get('fresh') === '1', common }));
        if (p === '/api/agent-auth/login') return withBin(bin, b => ({ login: auth.getLogin(b) }));
      }
      if (req.method === 'POST' || req.method === 'DELETE') {
        let body = '';
        req.on('data', d => { body += d; if (body.length > 1e5) req.destroy(); });
        return req.on('end', () => {
          let o = {}; try { o = JSON.parse(body || '{}'); } catch { return send(400, { error: 'bad json' }); }
          if (!o || typeof o !== 'object') return send(400, { error: 'bad json' });
          if (p === '/api/agent-auth/login' && req.method === 'POST') return withBin(o.bin, (b, a) => {
            // Signing in again swaps the credentials a running turn is using under it; a
            // session mid-turn is left to finish first. Any session of that provider —
            // the credentials are per provider, not per binary.
            const busy = [...this.sessions.values()].some(x => (x.state.agent || 'claude') === a && x.state.status === 'busy');
            if (busy) return Promise.reject(Object.assign(new Error(`a ${a} session is busy — sign in again when it is idle`), { code: 'EBUSY' }));
            return auth.startLogin(b, a, { force: !!o.force }).then(login => ({ login }));
          });
          if (p === '/api/agent-auth/login' && req.method === 'DELETE') return withBin(o.bin, b => ({ login: auth.cancelLogin(b) }));
          if (p === '/api/agent-auth/login/code' && req.method === 'POST') return withBin(o.bin, b => auth.submitCode(b, o.code || '').then(login => ({ login })));
          send(405, { error: 'method not allowed' });
        });
      }
      return send(405, { error: 'method not allowed' });
    }
    if (p === '/api/sessions' && req.method === 'GET') return send(200, { sessions: this.list() });
    if (p === '/api/sessions' && req.method === 'POST') {
      let body = '';
      req.on('data', d => { body += d; if (body.length > 1e6) req.destroy(); });
      return req.on('end', async () => {
        let o = {}; try { o = JSON.parse(body || '{}'); } catch { return send(400, { error: 'bad json' }); }
        let s; const ctx = { public: pub, key: ownerKey };
        try { s = await this.create(o, ctx); }
        catch (e) { return send(errCode(e), { error: e.message, reason: e.reason || null }); }
        // ownerKey only here, only for an owned session: the one response it is sent in.
        send(200, ctx.ownerKey ? { session: s.state, ownerKey: ctx.ownerKey } : { session: s.state });
      });
    }
    const mStop = /^\/api\/sessions\/([^/]+)\/stop$/.exec(p);
    if (mStop && req.method === 'POST') {
      const s = this.get(mStop[1]); if (!s) return send(404, { error: 'no such session' });
      if (!owns(s)) return send(403, { error: 'this session is driven by its owner — stopping it needs the owner key', reason: 'owned' });
      if (s.agent === 'codex') require('./ccbb-codex-session').forget(s.nativeId);
      s.stop(url.searchParams.get('force') === '1', ownerKey).then(() => {
        this.sessions.delete(s.id); send(200, { ok: true });
      }).catch(e => send(409, { error: e.message }));
      return;
    }
    // A turn over HTTP — how an owner that is not a page drives its session. One body:
    // {text, idempotencyKey}. A repeat of an idempotency key this session has already
    // taken answers what the first one did and submits nothing; a retry after a timeout
    // is then never a second turn. Kept for the session's life (bounded), not across a
    // restart: a restarted mux is a new child, and the turn it lost is the owner's to redo.
    const mSubmit = /^\/api\/sessions\/([^/]+)\/submit$/.exec(p);
    if (mSubmit && req.method === 'POST') {
      let body = '';
      req.on('data', d => { body += d; if (body.length > 1e6) req.destroy(); });
      return req.on('end', () => {
        let o; try { o = JSON.parse(body || '{}'); } catch { return send(400, { error: 'bad json' }); }
        if (!o || typeof o !== 'object' || typeof o.text !== 'string' || !o.text.trim()) return send(400, { error: 'text required' });
        const idem = o.idempotencyKey == null ? '' : String(o.idempotencyKey);
        if (idem.length > 200) return send(400, { error: 'idempotencyKey: at most 200 characters' });
        const s = this.get(mSubmit[1]); if (!s) return send(404, { error: 'no such session' });
        if (s.ownerRec && !owns(s)) return send(403, { error: 'this session is driven by its owner — submitting over HTTP needs the owner key', reason: 'owned' });
        const keys = s.submitKeys || (s.submitKeys = new Map());
        const fail = e => send(errCode(e), { error: e.message });
        // The promise is what is kept, so a duplicate that arrives while the first is
        // still in flight waits for that answer instead of racing it.
        if (idem && keys.has(idem)) return keys.get(idem).then(r => send(200, { ...r, duplicate: true }), fail);
        if (s.state.status === 'exited') return send(409, { error: 'session has exited' });
        const run = Promise.resolve().then(() => s.submit(o.text, null, 'http', ownerKey)).then(ok => ({ ok: !!ok, seq: s.seq }));
        if (idem) {
          keys.set(idem, run);
          run.catch(() => keys.delete(idem));          // a refused submit took nothing; a retry may
          if (keys.size > 1000) keys.delete(keys.keys().next().value);
        }
        run.then(r => send(200, r), fail);
      });
    }
    const mGet = /^\/api\/sessions\/([^/]+)$/.exec(p);
    if (mGet && req.method === 'GET') {
      const s = this.get(mGet[1]); if (!s) return send(404, { error: 'no such session' });
      return send(200, s.snapshot());
    }
    // Where this mux keeps its files: an owner that cleans up after its sessions (zdte deletes
    // a session's raw log) finds them here rather than guessing from its own environment.
    if (p === '/api/health') return send(200, { ok: true, sessions: this.sessions.size, pid: process.pid, muxDir: MUX_DIR, configDir: CLAUDE_DIR });
    // The browser client. It is MOUNTED rather than given its own server so the
    // page, its assets and the WebSocket share one origin and one token — and so
    // that adding a second renderer costs the mux exactly this one delegation. It
    // runs last and only claims what /api did not, so it cannot shadow the API.
    if (this.ui && this.ui(req, res, p)) return;
    return send(404, { error: 'not found' });
  }

  // Same as onHttp: the host authenticated the upgrade before handing it over.
  onWs(ws, req) {
    const url = new URL(req.url, 'http://x');
    const client = {
      id: uuid(),
      label: url.searchParams.get('label') || 'anon',
      kind: url.searchParams.get('kind') || 'unknown',
      // A terminal client reports its own pid so the web UI can find the tmux pane it
      // is sitting in — that pane is where "$>" for a mux session should land. Absent
      // for a browser, which has no process on this host to find.
      pid: Number(url.searchParams.get('pid')) || null,
      window: common.parseWindow(url.searchParams.get('win')),
      // Arrived on the public name: its `new` is held to presets (Mux.create).
      public: !!(common.isPublicRequest && common.isPublicRequest(req)),
      session: null,
      send: obj => { if (ws.readyState === 1) { try { ws.send(JSON.stringify(obj)); } catch {} } },
    };
    ws.on('message', raw => {
      let m; try { m = JSON.parse(raw); } catch { return; }
      if (!m || typeof m !== 'object' || Array.isArray(m)) return;
      this.onClientOp(client, m).catch(e => client.send({ op: 'ack', id: m.id, error: e.message }));
    });
    ws.on('close', () => { if (client.session) client.session.detach(client); });
    // Attach eagerly when the URL names a session, so a client can be a one-liner.
    const want = url.searchParams.get('session');
    if (want) this.onClientOp(client, { op: 'attach', sessionId: want,
      sinceSeq: url.searchParams.has('since') ? Number(url.searchParams.get('since')) : undefined,
      epoch: url.searchParams.get('epoch') || undefined });
  }

  async onClientOp(client, m) {
    const reply = (o) => client.send({ op: 'ack', id: m.id, ...o });
    if (m.op === 'attach') {
      const s = this.get(m.sessionId);
      if (!s) return reply({ error: 'no such session' });
      if (client.session) client.session.detach(client);
      if (m.label) client.label = m.label;
      if (m.kind) client.kind = m.kind;
      client.session = s;
      return s.attach(client, m.sinceSeq, m.epoch);
    }
    if (m.op === 'list') return reply({ sessions: this.list() });
    if (m.op === 'new') {
      // No owner key over the socket: a page never holds one, so an owned id cannot be
      // resumed or forked from here (create refuses it), and an owner minted here comes
      // back in this reply only.
      const ctx = { public: client.public, key: null };
      let s; try { s = await this.create(m.options || {}, ctx); } catch (e) { return reply({ error: e.message, reason: e.reason || null }); }
      return reply(ctx.ownerKey ? { session: s.state, ownerKey: ctx.ownerKey } : { session: s.state });
    }

    const s = client.session;
    if (!s) return reply({ error: 'not attached' });
    switch (m.op) {
      case 'submit':   return reply({ ok: await s.submit(m.text, m.content, client.label) });
      case 'todo':     return reply(s.todoEdit(m.edit || {}, client.label));
      case 'answer': {
        // One entry point for all three request kinds so a client never has to
        // know the CLI's response envelopes.
        const p = s.pending.get(m.requestId);
        if (!p) return reply({ error: 'unknown or already answered' });
        if (p.requestKind === 'question') return reply(await s.answerQuestion(m.requestId, m.picks || {}, client.label));
        if (p.requestKind === 'permission') {
          const r = await s.answerPermission(m.requestId, m.allow !== false, m, client.label);
          // Accepting a plan is two actions, not one — the VS Code plugin allows
          // the ExitPlanMode tool and THEN switches the session to acceptEdits.
          // Doing only the first leaves the next edit prompting again, which
          // reads as the accept not having taken.
          // Not in a locked session: its answer was a deny whatever was asked (answerRequest).
          if (r.ok && m.planMode && s.state.agent !== 'codex' && !s.ownerRec && !(client.public && m.planMode === 'bypassPermissions')) await s.setPermissionMode(m.planMode, client.label);
          return reply(r);
        }
        return reply(await s.answerRequest(m.requestId, m.payload || { behavior: 'cancelled' }, client.label));
      }
      // The last client leaving BY CHOICE ends the session. Deliberately not wired to
      // the socket's close event: the web client reconnects, so a dropped socket empties
      // the client set for a moment, and stopping there would end a session over a
      // network blip or a page refresh. Only an explicit close says "I am done with
      // this" — and only then does an empty room mean nobody wants it. Reply first:
      // stop() drains the child and can take half a minute, and the client is leaving.
      case 'close': {
        s.detach(client);
        client.session = null;
        // A locked session's life is its owner's: closing the page only leaves it.
        const last = s.clients.size === 0 && s.state.agent !== 'codex' && !s.ownerRec;
        reply({ ok: true, stopped: last });
        if (last) s.stop(false).then(() => { this.sessions.delete(s.id); this.notifyChange(); }, () => {});
        return;
      }
      // /term from a client: end the session whoever else is attached — what
      // POST /api/sessions/<id>/stop does, without a client needing the HTTP address and
      // token. Reply first, for the same reason as close.
      case 'stop': {
        if (s.ownerRec) return reply({ error: ownerError('stopping it').message, reason: 'owned' });
        if (s.agent === 'codex') require('./ccbb-codex-session').forget(s.nativeId);
        reply({ ok: true });
        s.stop(false).then(() => { this.sessions.delete(s.id); this.notifyChange(); }, () => {});
        return;
      }
      case 'interrupt': await s.interrupt(client.label); return reply({ ok: true });
      case 'set_mode':
        if (client.public && m.mode === 'bypassPermissions') return reply({ error: 'bypassPermissions is not allowed on the public name' });
        await s.setPermissionMode(m.mode, client.label); return reply({ ok: true });
      case 'set_model': await s.setModel(m.model, client.label); return reply({ ok: true });
      case 'steer': return reply({ ok: await s.steer(m.text, client.label) });
      case 'rename': await s.rename(m.title); return reply({ ok: true });
      case 'compact': await s.compact(); return reply({ ok: true });
      case 'snapshot':  return client.send(s.snapshot(client.window));
      case 'history':   return client.send({ op: 'history', ...common.sliceMessages(s.messages, m.after, m.before, m.limit) });
      case 'tool_result': return client.send({ op: 'tool_result', ...s.toolResult(m.toolUseId) });
      case 'ping':      return reply({ pong: true });
      default:          return reply({ error: 'unknown op ' + m.op });
    }
  }
}

// ── CLI ──────────────────────────────────────────────────────────────────────
function muxAddress() {
  try { return JSON.parse(fs.readFileSync(path.join(MUX_DIR, 'address'), 'utf8')); }
  catch { return null; }
}

async function api(pathname, method, body) {
  const a = muxAddress();
  if (!a) { console.error('ccbb: no mux running — start `ccbb web`'); process.exit(1); }
  const tok = common.peerToken ? common.peerToken() : null;
  const res = await fetch(`http://${a.host}:${a.port}${a.prefix || ''}${pathname}`, {
    method: method || 'GET',
    headers: { 'content-type': 'application/json', ...(tok ? { 'x-ccbb-token': tok } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  }).catch(e => { console.error('ccbb: mux unreachable:', e.message); process.exit(1); });
  return res.json();
}

// The CLI's half of Mux.get: same rules, applied to the JSON list instead of the live
// map, because the CLI is a separate process reaching ccbb web over HTTP. The bare
// form — `ccbb attach` with no argument — resolves only when exactly one session is
// RUNNING. Counting exited ones would make "attach" fail with "several sessions" on a
// machine with one live session and three remembered ones, which reads as a bug.
//
// opts.prefix (attach): when nothing matches exactly, the MOST RECENT session whose
// name or id starts with ref, live ones first. Titles are long and typed from memory;
// attach is read-only enough that landing on the newest "ccbb: …" is what was meant.
// stop keeps the strict rules — quietly ending the wrong session has no undo.
function pickSession(list, ref, opts = {}) {
  const live = list.filter(s => s.status !== 'exited');
  if (!ref) {
    if (live.length === 1) return live[0];
    return { error: live.length
      ? `several sessions running — name one: ${live.map(s => `${s.label} (${String(s.nativeId || s.id).replace(/^codex:/, '').slice(0, 8)})`).join(', ')}`
      : 'no sessions running — start one with `ccbb new`' };
  }
  const byId = list.find(s => s.id === ref);
  if (byId) return byId;
  // Titles are the agent's and need not be unique: one shared by several sessions is
  // refused with the ids that tell them apart, never guessed.
  const named = [live, list].map(l => l.filter(s => s.label === ref)).find(l => l.length);
  if (named && named.length === 1) return named[0];
  if (named) return { error: `'${ref}' names ${named.length} sessions — use an id: ${named.map(s => String(s.nativeId || s.id).replace(/^codex:/, '').slice(0, 8)).join(', ')}` };
  const hits = list.filter(s => s.id.startsWith(ref) || (s.nativeId && s.nativeId.startsWith(ref)));
  if (hits.length === 1) return hits[0];
  if (opts.prefix) {
    const lc = ref.toLowerCase();
    const starts = s => [s.label, s.title, s.id, s.nativeId].some(v => v && String(v).toLowerCase().startsWith(lc));
    const when = s => Date.parse(s.lastActivity || s.startedAt || 0) || 0;
    const pool = live.filter(starts).length ? live.filter(starts) : list.filter(starts);
    if (pool.length) return pool.slice().sort((a, b) => when(b) - when(a))[0];
  }
  return { error: hits.length ? `'${ref}' matches ${hits.length} sessions` : `no session named '${ref}'` };
}

// Resolve a name/id/short-id against the running mux, or exit with the reason.
async function resolveRef(ref, opts) {
  const r = await api('/api/sessions');
  const hit = pickSession(r.sessions || [], ref, opts);
  if (hit.error) { console.error('ccbb:', hit.error); process.exit(1); }
  return hit;
}

// ── ccbb new / stop ───────────────────────────────────────────────────────
function newHelp() {
  console.log(`ccbb <binary> — start a Claude Code or Codex session in the mux and attach a terminal to it

Usage: ccbb <binary> [-n name] [options]

<binary> is what to run: a name on PATH (claude, claude.pass, claude.aws, codex,
codex.sh) or a full path. Its basename must start with claude or codex — that is
how the agent is chosen. For Codex it is the app-server launched on first use.

Options:
  -n, --name <name>      name for the session — its title and its address for attach/stop
                         (a -2, -3 … suffix is added if that name is already running).
                         Without -n the session is named after this directory until the
                         transcript's own title arrives, which then becomes the name
  -m, --model <model>    model alias or full name
  --compact-at <size>    auto-compact at this context size: 200k, 1m, 150000
                         (only when given; the web dialog's remembered value is not used)
  -C, --cwd <dir>        working directory for the session (default: here)
  --permission-mode <m>  manual | auto | acceptEdits | plan | dontAsk | bypassPermissions
  --resume <id>          resume Claude (full id, short id or name), or attach a loaded Codex thread
  --fork                 with --resume, create a separate session/thread
  --effort <level>       low | medium | high | xhigh | max
  --add-dir <dir>        extra allowed directory (repeatable)
  --detach               create the session but do not attach a terminal

The session runs inside \`ccbb web\` — start that first. It shows up in the web UI as a
tab and in \`ccbb ls\`; the terminal here is just one more attached client, so
closing it leaves the session running.
Codex uses CCBB_CODEX_ENDPOINT or a persistent local app-server. A saved Codex thread
with unknown ownership cannot be resumed in place. Codex stop detaches CCBB only.`);
}

// Which agent a binary is: decided by its basename, so `claude.aws`, `codex.sh` and a
// full path to either all work, and anything else is refused rather than guessed.
function agentOfBin(bin) {
  const base = path.basename(String(bin || '')).toLowerCase();
  return base.startsWith('claude') ? 'claude' : base.startsWith('codex') ? 'codex' : null;
}

function parseNew(args) {
  const o = { cwd: process.cwd(), addDir: [] };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '-h' || a === '--help') o.help = true;
    else if (a === '-C' || a === '--cwd') o.cwd = path.resolve(args[++i]);
    else if (a === '-b' || a === '--bin') o.bin = args[++i];
    else if (a === '-m' || a === '--model') o.model = args[++i];
    else if (a === '--compact-at') o.compactAt = args[++i];
    else if (a === '-n' || a === '--name' || a === '--label') o.name = args[++i];
    else if (a === '--permission-mode') o.permissionMode = args[++i];
    else if (a === '--agent') o.agent = args[++i];
    else if (a === '--resume') o.resume = args[++i];
    else if (a === '--fork') o.fork = true;
    else if (a === '--effort') o.effort = args[++i];
    else if (a === '--detach') o.detach = true;
    else if (a === '--add-dir') o.addDir.push(path.resolve(args[++i]));
    // A typo here used to fall through silently — `--agentt codex` ran the Claude path
    // with whatever -b named, and the failure surfaced as a session that never started.
    else return { error: a.startsWith('-') ? `unknown option '${a}'` : `unexpected argument '${a}'` };
  }
  for (const k of ['cwd', 'bin', 'model', 'name', 'label', 'permissionMode', 'agent', 'resume', 'effort', 'compactAt'])
    if (k in o && (o[k] == null || String(o[k]).startsWith('-'))) return { error: `option for ${k} is missing its value` };
  return o;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// `--resume ab5b010c` deserves the same short-id and name resolution `attach` and
// `stop` already have. Live mux rows first, then the transcripts on disk.
async function resolveResume(ref) {
  if (UUID_RE.test(ref)) return ref;
  const r = await api('/api/sessions');
  const hit = pickSession((r.sessions || []).filter(s => (s.agent || 'claude') === 'claude'), ref);
  if (!hit.error) return hit.id;
  const ids = [...common.sessionPathIndex(true).keys()].filter(id => id.startsWith(ref));
  if (ids.length === 1) return ids[0];
  console.error('ccbb:', ids.length ? `'${ref}' matches ${ids.length} sessions` : `no session named '${ref}'`);
  process.exit(1);
}

async function runNew(args) {
  const o = parseNew(args);
  if (o.error) { console.error('ccbb:', o.error, '— see `ccbb claude -h`'); process.exit(1); }
  if (o.help) return newHelp();
  // The binary names the agent: `ccbb codex.sh`, `ccbb claude.aws`. --agent only
  // matters when there is no binary to read it from.
  if (o.bin && !o.agent) o.agent = agentOfBin(o.bin);
  if (o.bin && !agentOfBin(o.bin)) { console.error(`ccbb: '${o.bin}' — the binary's name must start with claude or codex`); process.exit(1); }
  if (o.agent !== 'codex' && !o.bin) { console.error('ccbb: name the binary to run: ccbb claude|claude.pass|claude.aws|codex|<path> …'); process.exit(1); }
  // `ccbb claude` means the claude THIS shell runs. ccbb web is often a launchd job
  // with its own PATH — a stale ~/.local/bin/claude ahead of the current one, no ~/bin
  // for wrappers like claude.pass — so a bare name is resolved here and sent as a path.
  if (o.bin && !o.bin.includes('/')) {
    const hit = String(process.env.PATH || '').split(path.delimiter).map(d => d && path.join(d, o.bin))
      .find(f => { try { return f && fs.statSync(f).isFile() && (fs.accessSync(f, fs.constants.X_OK), true); } catch { return false; } });
    if (hit) o.bin = path.resolve(hit);   // a relative PATH entry is relative to HERE, not ccbb web
  }
  if (o.agent !== 'codex' && o.resume) o.resume = await resolveResume(o.resume.trim());
  const detach = o.detach; delete o.detach;
  const r = await api('/api/sessions', 'POST', o);
  if (r.error) { console.error('ccbb:', r.error); process.exit(1); }
  if (detach) return console.log(`${r.session.label}  ${r.session.id}`);
  // The point of `new` is to start working, so it hands the terminal straight to the
  // session it just made. Same client `ccbb attach` runs — nothing about the session
  // knows which verb created it.
  return require('./ccbb-mux-tui').runAttach([r.session.id]);
}

async function runStop(args) {
  if (args[0] === '-h' || args[0] === '--help') {
    return console.log(`ccbb stop — end a mux session

Usage: ccbb stop [<name>|<id>] [--force]

With no name, stops the session if exactly one is running. --force skips the
interrupt-and-drain and closes the child's stdin immediately.`);
  }
  const force = args.includes('--force');
  const s = await resolveRef(args.find(a => !a.startsWith('-')));
  const r = await api(`/api/sessions/${encodeURIComponent(s.id)}/stop${force ? '?force=1' : ''}`, 'POST');
  if (r.error) { console.error('ccbb:', r.error); process.exit(1); }
  console.log(`stopped ${s.label}`);
}

// What the mux is holding, for `ccbb ls` to mark the rows that are running — and
// nothing when no mux is up or it does not answer, because the disk listing works
// without one and must not turn into an error message about it.
async function muxSessionsQuiet(timeoutMs = 600) {
  const a = muxAddress();
  if (!a) return [];
  const tok = common.peerToken ? common.peerToken() : null;
  try {
    const res = await fetch(`http://${a.host}:${a.port}${a.prefix || ''}/api/sessions`, {
      headers: tok ? { 'x-ccbb-token': tok } : {}, signal: AbortSignal.timeout(timeoutMs),
    });
    const r = await res.json();
    return Array.isArray(r.sessions) ? r.sessions : [];
  } catch { return []; }
}

// What GET /api/claude/history/<id> answers — the codex history view's shapes, for a
// Claude transcript nobody is running: the whole snapshot, or with `win` its head and
// tail, `before` a page of the middle, `tool` one elided result. A view pages and opens
// results as it is read, so the parsed transcript is held briefly; a new view reads afresh.
const claudeHistories = new Map();   // id → { at, session }
function claudeHistory(id, q) {
  const win = common.parseWindow(q.get('win'));
  let h = claudeHistories.get(id);
  if (win || !h || Date.now() - h.at > 10 * 60 * 1000) {
    if (!common.findSessionJsonl(id)) throw new Error('no such session');
    const s = new Session({ notifyChange() {} }, { resume: id, historyOnly: true });
    try { s.state.stats = common.getSessionStats(id, {}); } catch (e) {}
    const st = s.state.stats;
    if (st) Object.assign(s.state, { title: st.title || s.state.title, label: st.title || s.state.label,
      startedAt: st.startedAt || s.state.startedAt, lastActivity: st.lastActivity || s.state.lastActivity, cost: st.cost || 0, tokens: st.totalTokens || 0, turns: st.turns || 0,
      contextTokens: st.context ? st.context.tokens : 0, contextPeak: st.contextMax ? st.contextMax.tokens : 0 });
    if (s._diskCwd) {
      s.state.cwd = s.cwd = s._diskCwd;
      if (!(st && st.title)) s.state.title = s.state.label = path.basename(s._diskCwd);
    }
    if (s._diskModel) s.state.model = s._diskModel;
    s.state.status = 'history';
    s.state.agent = 'claude';
    // Whose it is, so the page offers "Resume in <owner>" rather than a ▶ that is refused.
    s.state.owner = ownerOf(id);
    h = { at: Date.now(), session: s };
    claudeHistories.delete(id);
    claudeHistories.set(id, h);
    if (claudeHistories.size > 4) claudeHistories.delete(claudeHistories.keys().next().value);
  }
  const s = h.session;
  if (q.has('tool')) return { op: 'tool_result', ...s.toolResult(q.get('tool')) };
  if (q.has('before')) return { op: 'history', ...common.sliceMessages(s.messages, q.get('after') || null, q.get('before'), Number(q.get('limit')) || 25) };
  return { ...s.snapshot(win), epoch: 'history' };
}

module.exports = { parseCompactAt, binKey, runNew, claudeHistory, runStop, agentOfBin, muxSessionsQuiet, resolveRef, pickSession, parseCommand, Mux, Session, buildArgs, answersToUpdatedInput, lineReader,
  TURN_VERBS, SPIN_VERBS, SPIN_FRAMES,
  muxAddress, MUX_DIR, ownerOf, childEnv };
