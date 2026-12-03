'use strict';
// ── ccbb-common.js ───────────────────────────────────────────────────────────
// The shared core for every ccbb front-end (CLI `ls`, `web`, mux).
// It owns everything the front-ends must agree on so they can't drift:
//   • Pricing — LiteLLM-sourced model prices, refreshed daily.
//   • Session discovery + per-session usage/cost stats, with a size+mtime cache.
//   • The transcript/history layer.
//   • tmux pane location + keystroke injection (driving a live session).
//   • Permission-prompt parsing (the shared bit; each front-end keeps its own
//     watch/answer loop since those are transport-shaped).
//   • Custom "//" command execution + AWS SSO helpers.
// Front-ends layer their own transport, rendering, and live-tailing on top.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync, execFile } = require('child_process');

const CLAUDE_DIR = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
const CONFIG_FILE = path.join(CLAUDE_DIR, 'ccbb-config.json');
const CACHE_FILE = path.join(CLAUDE_DIR, 'ccbb-cache.json');

// Config lives in CLAUDE_DIR/ccbb-config.json; re-read on demand so edits take effect
// without a restart. Shape (all keys optional except where a front-end needs them):
//   { "commands": { "name": { "run": "…", "kind": "console" } },
//     "server": { "name": "workbox" }, "peerToken": "…", "readToken": "…",
//     "peers": [ { "name": "laptop", "url": "http://127.0.0.1:8591", "token": "…" } ] }
// A MISSING config and a BROKEN one are not the same answer, and the difference decides
// whether this server has auth. Missing means "single host, no tokens", which is the
// original behaviour and must keep working. Broken — a stray comma, or the instant an
// editor has truncated the file but not yet written it — used to read as missing too,
// which silently turned peerToken off and let anyone in with no token and no log line.
// So the failure is recorded, and authLevel refuses rather than guesses. See there.
let configBroken = false;
function readConfig() {
  let text;
  try { text = fs.readFileSync(CONFIG_FILE, 'utf8'); }
  catch { configBroken = false; return {}; }        // absent: nothing to get wrong
  try { const j = JSON.parse(text) || {}; configBroken = false; return j; }
  catch { configBroken = true; return {}; }
}
// True only while the file exists and does not parse. Callers that hand out ACCESS must
// treat it as "unknown", never as "unset".
function configUnreadable() { readConfig(); return configBroken; }

// ── Multi-server identity ─────────────────────────────────────────────────────
// A ccbb server has a NAME (config server.name, default the hostname) and a list of
// PEERS it can reach — normally other ccbb servers forwarded to localhost over ssh.
// There is no master: every peer proxies to every other peer it's configured with,
// so any of them can drive any other's sessions.
//
// Peers are addressed by NAME, never by a URL supplied by the client — the name is
// looked up in this config and nothing else, so a browser can't turn a ccbb server
// into an open proxy.
function serverIdentity() {
  const s = (readConfig().server) || {};
  const hostname = os.hostname();
  return { name: String(s.name || hostname).trim() || hostname, hostname };
}
// Configured peers, normalized. Entries without a url, duplicates, and any entry
// naming ourselves are dropped — a peer pointing back at this server would make
// /peer/<self> an infinite loop.
function peerList() {
  const cfg = readConfig();
  const self = serverIdentity().name;
  const out = [];
  for (const p of (Array.isArray(cfg.peers) ? cfg.peers : [])) {
    if (!p || !p.url) continue;
    const url = String(p.url).trim().replace(/\/+$/, '');
    const name = String(p.name || url).trim();
    if (!name || name === self || out.some(q => q.name === name)) continue;
    // Each peer may run its own token; peerToken is the fallback for a shared secret.
    out.push({ name, url, token: String(p.token || cfg.peerToken || '') });
  }
  return out;
}
function peerByName(name) { return peerList().find(p => p.name === name) || null; }
// The token THIS server requires of its callers. Empty string = no auth (the default).
function peerToken() { return String(readConfig().peerToken || ''); }
// A second, weaker token: whoever holds it may LOOK at this server and nothing else —
// no peers, no terminal, no writing to a session. It is what you hand someone who should
// see what a machine is doing without being able to touch it, and what you paste into a
// link you are about to share. Empty string = the feature is off.
//
// Deliberately not a list of tokens with roles attached: two secrets, one that can act
// and one that cannot, is the whole distinction worth making here, and a role table would
// invite the question of which of the twenty routes belongs to which role.
function readToken() { return String(readConfig().readToken || ''); }

// The PUBLIC name: a hostname this server is also reached by from outside — through a
// tunnel that forwards only /mux (zdte's ingress). A request whose Host is that name is
// treated as coming from the internet, whatever socket it arrived on: only /mux is
// served, sign-in is the /mux cookie alone, and the mux takes presets only (ccbb-web.js
// and Mux.create). config `publicHost`, or CCBB_PUBLIC_HOST; empty = no public name.
// Never written into anything committed — it is a deployment's, not the code's.
function publicHost() {
  return String(readConfig().publicHost || process.env.CCBB_PUBLIC_HOST || '').trim().toLowerCase().replace(/:\d+$/, '');
}
// Fails closed: once a public name is set, any Host that is not plainly this machine —
// localhost, an IP literal, or the name ccbb-web listens on (addLocalHost) — is treated
// as the public name. A tunnel that forwards a Host spelled differently (a trailing dot,
// another alias) must not open the whole surface.
// Names reached from outside that still get all of ccbb (a tunnel name of its own, behind
// its own access policy): config `trustedHosts` or CCBB_TRUSTED_HOSTS (comma-separated).
// Like publicHost, a deployment's, never written into anything committed.
const localNames = new Set(['localhost']);
function addLocalHost(h) { const n = String(h || '').trim().toLowerCase(); if (n) localNames.add(n); }
function trustedHosts() {
  const c = readConfig().trustedHosts;
  const list = Array.isArray(c) ? c : String(process.env.CCBB_TRUSTED_HOSTS || '').split(',');
  return list.map(h => String(h).trim().toLowerCase().replace(/:\d+$/, '')).filter(Boolean);
}
function isPublicRequest(req) {
  const ph = publicHost();
  if (!ph || !req || !req.headers) return false;
  const h = String(req.headers.host || '').trim().toLowerCase();
  const name = (h.startsWith('[') ? h.slice(1, h.indexOf(']')) : h.replace(/:\d+$/, ''));
  if (!name) return true;
  if (name === ph) return true;
  if (localNames.has(name) || name.endsWith('.localhost') || trustedHosts().includes(name)) return false;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(name) || name.includes(':')) return false;
  return true;
}

// ── Pricing ────────────────────────────────────────────────────────────────
// Model pricing sourced from LiteLLM's community price list (the same data ccusage
// uses) and refreshed daily — so costs stay current and each model version is priced
// correctly (e.g. Opus 4 = $15/$75 but Opus 4.5+ = $5/$25).
// Layers, lowest → highest precedence:
//   1. FALLBACK_TIERS below         — in-code last resort (opus/haiku/sonnet)
//   2. SNAPSHOT_BY_ID below         — in-code per-id snapshot, works offline on first run
//   3. CLAUDE_DIR/ccbb-pricing.json  — the live daily LiteLLM cache (auto-managed)
// Matching is by the transcript's actual model id (normalized). Prices are USD per 1M tokens.
const LIVE_FILE = path.join(CLAUDE_DIR, 'ccbb-pricing.json');
const ATTEMPT_FILE = path.join(CLAUDE_DIR, 'ccbb-pricing.attempt');
const LITELLM_URL = 'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json';
const MAX_AGE_MS = 24 * 60 * 60 * 1000;   // refresh when the live cache is older than a day
const RETRY_MS = 60 * 60 * 1000;          // but don't re-attempt more than hourly (offline throttle)
const FETCH_TIMEOUT_MS = 8000;

const FALLBACK_TIERS = {
  opus:   { input: 5, output: 25, cacheWrite5m: 6.25, cacheWrite1h: 10, cacheRead: 0.5 },
  sonnet: { input: 3, output: 15, cacheWrite5m: 3.75, cacheWrite1h: 6,  cacheRead: 0.3 },
  haiku:  { input: 1, output: 5,  cacheWrite5m: 1.25, cacheWrite1h: 2,  cacheRead: 0.1 },
};

// In-code per-id snapshot of LiteLLM Anthropic prices (USD per 1M tokens), the offline /
// first-run bootstrap before the live daily cache exists. Fields: [input, output,
// cacheRead, cacheWrite5m, cacheWrite1h]. The live cache overrides it.
const SNAP = (i, o, cr, cw5, cw1) => ({ input: i, output: o, cacheRead: cr, cacheWrite5m: cw5, cacheWrite1h: cw1 });
const SNAPSHOT_BY_ID = {
  'claude-3-7-sonnet-20250219': SNAP(3, 15, 0.3, 3.75, 6),
  'claude-3-haiku-20240307':    SNAP(0.25, 1.25, 0.03, 0.3, 6),
  'claude-3-opus-20240229':     SNAP(15, 75, 1.5, 18.75, 6),
  'claude-4-opus-20250514':     SNAP(15, 75, 1.5, 18.75, 18.75),
  'claude-4-sonnet-20250514':   SNAP(3, 15, 0.3, 3.75, 3.75),
  'claude-fable-5':             SNAP(10, 50, 1, 12.5, 20),
  'claude-haiku-4-5':           SNAP(1, 5, 0.1, 1.25, 2),
  'claude-haiku-4-5-20251001':  SNAP(1, 5, 0.1, 1.25, 2),
  'claude-opus-4-1':            SNAP(15, 75, 1.5, 18.75, 30),
  'claude-opus-4-1-20250805':   SNAP(15, 75, 1.5, 18.75, 30),
  'claude-opus-4-20250514':     SNAP(15, 75, 1.5, 18.75, 30),
  'claude-opus-4-5':            SNAP(5, 25, 0.5, 6.25, 10),
  'claude-opus-4-5-20251101':   SNAP(5, 25, 0.5, 6.25, 10),
  'claude-opus-4-6':            SNAP(5, 25, 0.5, 6.25, 10),
  'claude-opus-4-6-20260205':   SNAP(5, 25, 0.5, 6.25, 10),
  'claude-opus-4-7':            SNAP(5, 25, 0.5, 6.25, 10),
  'claude-opus-4-7-20260416':   SNAP(5, 25, 0.5, 6.25, 10),
  'claude-opus-4-8':            SNAP(5, 25, 0.5, 6.25, 10),
  'claude-sonnet-4-20250514':   SNAP(3, 15, 0.3, 3.75, 6),
  'claude-sonnet-4-5':          SNAP(3, 15, 0.3, 3.75, 6),
  'claude-sonnet-4-5-20250929': SNAP(3, 15, 0.3, 3.75, 6),
  'claude-sonnet-4-6':          SNAP(3, 15, 0.3, 3.75, 6),
  'claude-sonnet-5':            SNAP(2, 10, 0.2, 2.5, 4),
};

// AWS Bedrock charges a premium over list price for the regional inference profiles Claude
// Code uses there ("geo and in-region cross-region inference"): +10% on every price
// component for Sonnet 4.5 / Haiku 4.5 / Opus 4.5 and newer, nothing on the older models.
// Transcripts record only the bare model id, never the us./eu./apac. profile it was invoked
// through, so the premium is keyed off the provider instead: a message id starting with
// `msg_bdrk_` is Bedrock. The premium is a uniform scalar per model (verified against the
// us.anthropic.* entries in LiteLLM and AWS's own price list), so it's held as a multiplier
// over the first-party price rather than a second price table. Ids not listed here — i.e.
// any new model — get BEDROCK_PREMIUM, which is the right guess for anything recent.
const BEDROCK_PREMIUM = 1.1;
const SNAPSHOT_BEDROCK_MULT = {
  'claude-3-5-haiku': 1,
  'claude-3-5-sonnet': 1,
  'claude-3-7-sonnet': 1,
  'claude-3-haiku': 1,
  'claude-3-opus': 1,
  'claude-3-sonnet': 1,
  'claude-4-opus': 1,
  'claude-4-sonnet': 1,
  'claude-opus-4': 1,
  'claude-opus-4-1': 1,
  'claude-sonnet-4': 1,
};

function pnum(v, d) { return typeof v === 'number' && isFinite(v) ? v : d; }
function round6(x) { return Math.round(x * 1e6) / 1e6; }

function normalizeId(model) {
  let m = String(model || '').toLowerCase().trim();
  m = m.replace(/^(us|eu|apac|au|global)\./, '');
  m = m.replace(/^(anthropic|bedrock)[./]/, '');
  m = m.replace(/[:-]v\d+(:\d+)?$/, '');
  return m;
}

function priceObj(input, output, cacheRead, cw5m, cw1h) {
  const c5 = round6(cw5m);
  return {
    input: round6(input), output: round6(output), cacheRead: round6(cacheRead),
    cacheWrite: c5, cacheWrite5m: c5, cacheWrite1h: round6(cw1h != null ? cw1h : cw5m),
  };
}
function normalizePrice(p) {
  p = p || {};
  const cw5 = pnum(p.cacheWrite5m, pnum(p.cacheWrite, 0));
  return priceObj(pnum(p.input, 0), pnum(p.output, 0), pnum(p.cacheRead, 0), cw5, pnum(p.cacheWrite1h, cw5));
}
function tiersFrom(src) {
  const t = {};
  for (const k of Object.keys(src)) t[k] = normalizePrice(src[k]);
  return t;
}

// Returns { byId, bedrockMult }. byId holds the first-party prices (LiteLLM's bare `claude-*`
// keys); bedrockMult is derived by dividing each `us.anthropic.*` regional profile price by
// the matching first-party one — see BEDROCK_PREMIUM above.
function convertLiteLLM(j) {
  const byId = {}, regional = {};
  for (const key of Object.keys(j).sort()) {
    const isRegional = /^us\.anthropic\./i.test(key);
    if (!isRegional && !/^claude/i.test(key)) continue;
    const e = j[key];
    if (!e || typeof e !== 'object') continue;
    if (e.input_cost_per_token == null || e.output_cost_per_token == null) continue;
    const p = priceObj(
      e.input_cost_per_token * 1e6,
      e.output_cost_per_token * 1e6,
      (e.cache_read_input_token_cost || 0) * 1e6,
      (e.cache_creation_input_token_cost || 0) * 1e6,
      e.cache_creation_input_token_cost_above_1hr != null ? e.cache_creation_input_token_cost_above_1hr * 1e6 : null,
    );
    (isRegional ? regional : byId)[normalizeId(key)] = p;
  }
  const bedrockMult = {};
  for (const id of Object.keys(regional)) {
    const trimmed = id.replace(/-\d{6,}$/, '');
    const base = byId[id] || byId[trimmed];
    if (!base || !base.input) continue;
    const k = round6(regional[id].input / base.input);
    if (k > 0) bedrockMult[trimmed] = bedrockMult[id] = k;
  }
  return { byId, bedrockMult };
}

function readJson(f) { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } }

function loadTable() {
  const table = { byId: {}, tiers: tiersFrom(FALLBACK_TIERS), default: null,
                  bedrockMult: { ...SNAPSHOT_BEDROCK_MULT }, bedrockPremium: BEDROCK_PREMIUM };
  table.default = table.tiers.sonnet;
  for (const k of Object.keys(SNAPSHOT_BY_ID)) table.byId[k] = normalizePrice(SNAPSHOT_BY_ID[k]);
  const j = readJson(LIVE_FILE);
  if (j) {
    if (j.byId) for (const k of Object.keys(j.byId)) table.byId[k] = normalizePrice(j.byId[k]);
    if (j.tiers) for (const k of Object.keys(j.tiers)) table.tiers[k] = normalizePrice(j.tiers[k]);
    if (j.default) table.default = normalizePrice(j.default);
    if (j.bedrockMult) for (const k of Object.keys(j.bedrockMult)) table.bedrockMult[k] = pnum(j.bedrockMult[k], 1);
    // A live cache written before the Bedrock premium existed is missing bedrockMult;
    // treat it as stale so maybeRefreshPricing() rebuilds it regardless of its age.
    else table.needsRefresh = true;
  }
  return table;
}

// A local model (see providerOf) has no list price to estimate from, so it costs nothing
// rather than borrowing Sonnet's. Bedrock is exempt — its ids can be opaque profile ARNs.
const ZERO_PRICE = priceObj(0, 0, 0, 0, 0);
const isClaudeId = id => /claude|opus|sonnet|haiku|fable/.test(id);

function basePriceIn(model, table) {
  const byId = table.byId || {};
  const id = normalizeId(model);
  if (byId[id]) return byId[id];
  const trimmed = id.replace(/-\d{6,}$/, '');
  if (trimmed !== id && byId[trimmed]) return byId[trimmed];
  if (id.includes('opus')) return table.tiers.opus;
  if (id.includes('haiku')) return table.tiers.haiku;
  if (id.includes('sonnet')) return table.tiers.sonnet;
  return table.default || table.tiers.sonnet;
}
function priceOrZero(model, table, provider) {
  return provider === 'local' || (provider !== 'bedrock' && !isClaudeId(normalizeId(model))) ? ZERO_PRICE : null;
}

function bedrockMultIn(model, table) {
  const mm = table.bedrockMult || {};
  const id = normalizeId(model);
  if (mm[id] != null) return mm[id];
  const trimmed = id.replace(/-\d{6,}$/, '');
  if (mm[trimmed] != null) return mm[trimmed];
  return pnum(table.bedrockPremium, BEDROCK_PREMIUM);
}

// provider: 'bedrock' applies the regional-inference premium; anything else (or omitted) is
// first-party list price. Scaled prices are memoized — this is called per billed message.
function priceForModelIn(model, table, provider) {
  const zero = priceOrZero(model, table, provider);
  if (zero) return zero;
  const base = basePriceIn(model, table);
  if (provider !== 'bedrock') return base;
  const k = bedrockMultIn(model, table);
  if (!(k > 0) || k === 1) return base;
  // Non-enumerable: the table is JSON-serialized into the web/mobile pages as __PRICING__.
  let memo = table._bedrockPrices;
  if (!memo) Object.defineProperty(table, '_bedrockPrices', { value: memo = new Map(), enumerable: false });
  const key = normalizeId(model) + '@' + k;
  let p = memo.get(key);
  if (!p) {
    p = priceObj(base.input * k, base.output * k, base.cacheRead * k,
                 base.cacheWrite5m * k, base.cacheWrite1h * k);
    memo.set(key, p);
  }
  return p;
}

function tableSig(table) {
  const norm = { byId: {}, tiers: {}, default: table.default,
                 bedrockMult: {}, bedrockPremium: table.bedrockPremium };
  for (const k of Object.keys(table.byId).sort()) norm.byId[k] = table.byId[k];
  for (const k of Object.keys(table.tiers).sort()) norm.tiers[k] = table.tiers[k];
  for (const k of Object.keys(table.bedrockMult || {}).sort()) norm.bedrockMult[k] = table.bedrockMult[k];
  return crypto.createHash('sha1').update(JSON.stringify(norm)).digest('hex').slice(0, 16);
}

function atomicWrite(file, obj) {
  const tmp = file + '.tmp.' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2));
  fs.renameSync(tmp, file);
}
function touchAttempt() { try { fs.writeFileSync(ATTEMPT_FILE, new Date().toISOString()); } catch {} }
function fileAgeMs(file) { try { return Date.now() - fs.statSync(file).mtimeMs; } catch { return Infinity; } }

async function fetchLiteLLM() {
  const res = await fetch(LITELLM_URL, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  return res.json();
}

async function updatePricingNow() {
  touchAttempt();
  const j = await fetchLiteLLM();
  const { byId, bedrockMult } = convertLiteLLM(j);
  if (!Object.keys(byId).length) throw new Error('no anthropic models parsed from LiteLLM');
  const out = {
    _comment: 'Auto-generated by ccbb from LiteLLM (refreshed daily). Do not hand-edit — this file is overwritten. Delete it to force a rebuild.',
    _source: LITELLM_URL,
    _fetchedAt: new Date().toISOString(),
    byId,
    bedrockMult,
    tiers: tiersFrom(FALLBACK_TIERS),
    default: normalizePrice(FALLBACK_TIERS.sonnet),
  };
  atomicWrite(LIVE_FILE, out);
  return out;
}

// Fire-and-forget: if the live cache is stale (and we haven't tried recently), spawn a
// detached child to refresh it for next time. Never blocks or throws.
function maybeRefreshPricing() {
  try {
    if (fileAgeMs(LIVE_FILE) <= MAX_AGE_MS && !PRICE_TABLE.needsRefresh) return;
    if (fileAgeMs(ATTEMPT_FILE) <= RETRY_MS) return;
    touchAttempt();
    const child = spawn(process.execPath, [__filename, '--update-pricing'], { detached: true, stdio: 'ignore' });
    child.on('error', () => {});
    child.unref();
  } catch { /* best-effort */ }
}

const PRICE_TABLE = loadTable();
const PRICING = PRICE_TABLE.tiers;
function priceForModel(model, provider) { return priceForModelIn(model, PRICE_TABLE, provider); }
// A message id prefixed `msg_bdrk_` came through AWS Bedrock; everything else is first-party
// (Claude subscription or API key). This is the only provider signal a transcript carries.
// 'local': a model that isn't Claude, reached through ANTHROPIC_BASE_URL (a local or
// gateway model such as claude.dsa's). Not the subscription, not Bedrock, and free here.
// <synthetic> is Claude Code's own placeholder on an error turn, not a model.
function providerOf(messageId, model) {
  if (String(messageId || '').startsWith('msg_bdrk_')) return 'bedrock';
  return model && model !== '<synthetic>' && !isClaudeId(normalizeId(model)) ? 'local' : 'anthropic';
}
function contextMaxFor(model) { return 200000; }

// ── Subscription usage windows ───────────────────────────────────────────────
// A Claude.ai plan is not billed in dollars, it is rationed by two rolling RATE-LIMIT
// WINDOWS — five-hour and seven-day — each reported as a percentage used plus when it
// resets. The dollar figures ccbb computes from transcripts are list-price notional
// there; the windows are what actually runs out. Nothing in a transcript carries them
// (they are a property of the account, not the conversation), so there are two sources:
//
//   1. `cachedUsageUtilization` in Claude Code's own .claude.json — free and offline,
//      but only as fresh as the last time Claude Code itself asked.
//   2. GET /api/oauth/usage with the OAuth access token — always current, at the cost
//      of one authenticated call on the user's login. The token lives in .credentials.json
//      on Linux, but on macOS Claude Code keeps it in the login Keychain ("Claude
//      Code-credentials") and the file, if present, is a stale leftover; both are read
//      and the one expiring later wins. The Keychain is read asynchronously and never
//      on a response's path, at most once a minute — or once an hour after a read fails
//      for any reason but "not found" (a denied access prompt must not come back every
//      minute).
//
// Both are read; whichever reading is newer wins. (2) refreshes into ccbb's own cache
// file in the background and NEVER blocks a response — a caller gets the best value on
// hand and the next poll picks up the result. The cache holds only percentages and
// reset times, never the token.
const CREDENTIALS_FILE = path.join(CLAUDE_DIR, '.credentials.json');
const USAGE_FILE = path.join(CLAUDE_DIR, 'ccbb-usage.json');
const USAGE_ATTEMPT_FILE = path.join(CLAUDE_DIR, 'ccbb-usage.attempt');
const USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';
const USAGE_BETA = 'oauth-2025-04-20';
const USAGE_MAX_AGE_MS = 60 * 1000;        // a window percentage moves turn by turn
const USAGE_RETRY_MS = 5 * 60 * 1000;      // …but back off after a failure (offline throttle)

// Claude Code keeps .claude.json beside its config dir when CLAUDE_CONFIG_DIR is set,
// and in the home directory otherwise. Resolved per call: the file can appear later.
function claudeJsonFile() {
  const beside = path.join(CLAUDE_DIR, '.claude.json');
  try { if (fs.statSync(beside).isFile()) return beside; } catch {}
  return path.join(os.homedir(), '.claude.json');
}
// That file runs to tens of KB and is re-read on every poll, so cache the parse against
// size+mtime the way the session stats cache does.
let claudeJsonCache = { key: '', data: null };
function readClaudeJson() {
  const file = claudeJsonFile();
  let st;
  try { st = fs.statSync(file); } catch { return null; }
  const key = `${file}:${st.size}:${st.mtimeMs}`;
  if (claudeJsonCache.key === key) return claudeJsonCache.data;
  let data = null;
  try { data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { data = null; }
  claudeJsonCache = { key, data };
  return data;
}
// The logged-in Claude.ai account, or null when this machine runs on Bedrock / an API
// key — in which case there is no subscription to report and no row to draw.
function subscriptionAccount() {
  const j = readClaudeJson();
  const a = j && j.oauthAccount;
  if (!a || !a.accountUuid) return null;
  return {
    accountUuid: String(a.accountUuid),
    name: String(a.displayName || a.emailAddress || a.accountUuid.slice(0, 8)),
    email: String(a.emailAddress || ''),
    org: String(a.organizationName || ''),
    orgType: String(a.organizationType || ''),
    tier: String(a.organizationRateLimitTier || a.userRateLimitTier || ''),
  };
}
function parseOauth(text) {
  try {
    const o = (JSON.parse(text) || {}).claudeAiOauth;
    if (!o || !o.accessToken) return null;
    return {
      token: String(o.accessToken),
      expiresAt: Number(o.expiresAt) || 0,
      subscriptionType: String(o.subscriptionType || ''),
    };
  } catch { return null; }
}
const KEYCHAIN_SERVICE = 'Claude Code-credentials';
const KEYCHAIN_MAX_AGE_MS = 60 * 1000;
const KEYCHAIN_BACKOFF_MS = 60 * 60 * 1000;
const SECURITY_NOT_FOUND = 44;   // `security` exit status for errSecItemNotFound
let keychainCreds = { at: 0, creds: null, loading: false, retryAt: 0 };
function keychainDue() {
  if (process.platform !== 'darwin' || keychainCreds.loading) return false;
  const now = Date.now();
  return now >= keychainCreds.retryAt && now - keychainCreds.at > KEYCHAIN_MAX_AGE_MS;
}
function refreshKeychainCreds(done) {
  if (keychainCreds.loading) return;
  keychainCreds.loading = true;
  execFile('security', ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-w'],
    { timeout: 3000, maxBuffer: 1 << 20 }, (err, stdout) => {
      const now = Date.now();
      // Denied, timed out (a prompt left open), locked keychain…: keep the last good
      // token and stay away for an hour. Not found just means no Keychain login.
      const failed = err && err.code !== SECURITY_NOT_FOUND;
      keychainCreds = {
        at: now,
        creds: failed ? keychainCreds.creds : err ? null : parseOauth(String(stdout).trim()),
        loading: false,
        retryAt: failed ? now + KEYCHAIN_BACKOFF_MS : 0,
      };
      try { done && done(); } catch {}
    });
}
function oauthCreds() {
  let file = null;
  try { file = parseOauth(fs.readFileSync(CREDENTIALS_FILE, 'utf8')); } catch {}
  const kc = keychainCreds.creds;
  if (!file) return kc;
  if (!kc) return file;
  return kc.expiresAt >= file.expiresAt ? kc : file;
}
// Both sources return the same payload shape, so one normalizer serves both. Returns
// null when neither window is present — an empty object would read as "0% used".
function normalizeUsageWindows(u) {
  if (!u || typeof u !== 'object') return null;
  const win = k => {
    const w = u[k];
    if (!w || typeof w.utilization !== 'number' || !isFinite(w.utilization)) return null;
    return { pct: w.utilization, resetsAt: w.resets_at || null };
  };
  const fiveHour = win('five_hour'), sevenDay = win('seven_day');
  if (!fiveHour && !sevenDay) return null;
  return { fiveHour, sevenDay };
}
let usageRefreshing = false;
// Fire-and-forget refresh of USAGE_FILE. Never blocks, never throws, never renews the
// token: an expired one is Claude Code's to refresh, and rewriting the credentials file
// underneath it would be a good way to log the user out. Falls back to the cache instead.
function maybeRefreshUsage() {
  try {
    if (usageRefreshing) return;
    if (fileAgeMs(USAGE_FILE) <= USAGE_MAX_AGE_MS) return;
    if (fileAgeMs(USAGE_ATTEMPT_FILE) <= USAGE_RETRY_MS) return;
    const account = subscriptionAccount();
    if (!account) return;
    if (keychainCreds.loading) return;   // its callback re-enters here
    if (keychainDue()) {
      refreshKeychainCreds(maybeRefreshUsage);
      return;
    }
    const creds = oauthCreds();
    if (!creds) return;
    if (creds.expiresAt && creds.expiresAt <= Date.now()) return;
    usageRefreshing = true;
    // Stamped BEFORE the request, so a hung fetch can't let a second one start.
    try { fs.writeFileSync(USAGE_ATTEMPT_FILE, new Date().toISOString()); } catch {}
    fetch(USAGE_URL, {
      headers: {
        authorization: 'Bearer ' + creds.token,
        'anthropic-beta': USAGE_BETA,
        accept: 'application/json',
      },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    })
      .then(r => (r.ok ? r.json() : Promise.reject(new Error('HTTP ' + r.status))))
      .then(u => {
        // A 200 carrying no windows is a failure, not an empty account — writing it
        // would park a useless file in front of Claude Code's own usable cache.
        if (!normalizeUsageWindows(u)) throw new Error('no usage windows in response');
        atomicWrite(USAGE_FILE, {
          _comment: 'Auto-generated by ccbb from the account usage endpoint. Percentages and reset times only — no credentials. Safe to delete.',
          accountUuid: account.accountUuid,
          fetchedAtMs: Date.now(),
          utilization: u,
        });
        try { fs.unlinkSync(USAGE_ATTEMPT_FILE); } catch {}
      })
      .catch(() => { /* leave the previous file and let the throttle hold us off */ })
      .finally(() => { usageRefreshing = false; });
  } catch { usageRefreshing = false; }
}
// The newest windows a Claude session in this process reported (its rate_limit_event),
// a third reading beside the two above — and on ANTHROPIC_AUTH_TOKEN the only one.
// It carries no account identity (the token may not be .claude.json's login), so it is
// only a fallback: used when neither account-checked reading has windows.
let sessionWindows = null;
function noteSessionWindows(windows, at) {
  if (windows && (windows.fiveHour || windows.sevenDay)) sessionWindows = { at: at || Date.now(), windows };
}
// This server's subscription, or null when it isn't on one. Kicks the background
// refresh and answers from whatever is already on disk.
function getSubscription() {
  const account = subscriptionAccount();
  if (!account) return null;
  maybeRefreshUsage();
  // The plan label below comes from the token too; keep it current even while the
  // usage file is fresh and maybeRefreshUsage() has no reason to look.
  if (keychainDue()) refreshKeychainCreds(maybeRefreshUsage);
  const readings = [];
  let live = null;
  try { live = JSON.parse(fs.readFileSync(USAGE_FILE, 'utf8')); } catch {}
  // A reading stamped with a different account is a leftover from a previous login.
  if (live && live.accountUuid === account.accountUuid)
    readings.push({ at: Number(live.fetchedAtMs) || 0, u: live.utilization, source: 'api' });
  const cached = (readClaudeJson() || {}).cachedUsageUtilization;
  if (cached && (!cached.accountUuid || cached.accountUuid === account.accountUuid))
    readings.push({ at: Number(cached.fetchedAtMs) || 0, u: cached.utilization, source: 'claude-code' });
  readings.sort((a, b) => b.at - a.at);
  if (sessionWindows) readings.push({ at: sessionWindows.at, windows: sessionWindows.windows, source: 'session' });
  const creds = oauthCreds();
  const out = {
    server: serverIdentity().name,
    account,
    plan: (creds && creds.subscriptionType) || account.orgType || '',
    windows: null, fetchedAt: null, source: null,
  };
  for (const r of readings) {
    const windows = r.windows || normalizeUsageWindows(r.u);
    if (!windows) continue;
    out.windows = windows; out.fetchedAt = r.at || null; out.source = r.source;
    break;
  }
  return out;
}

// ── Period keys ──────────────────────────────────────────────────────────────
// Local-time period bucket key for a timestamp: day→YYYY-MM-DD, month→YYYY-MM,
// week→the Monday of the local week as YYYY-MM-DD.
function pad2(n) { return String(n).padStart(2, '0'); }
function periodKey(iso, period) {
  const d = new Date(iso);
  if (isNaN(d)) return null;
  const y = d.getFullYear(), mo = pad2(d.getMonth() + 1), day = pad2(d.getDate());
  if (period === 'month') return `${y}-${mo}`;
  if (period === 'day') return `${y}-${mo}-${day}`;
  const monday = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const dow = (monday.getDay() + 6) % 7; // Mon=0 … Sun=6
  monday.setDate(monday.getDate() - dow);
  return `${monday.getFullYear()}-${pad2(monday.getMonth() + 1)}-${pad2(monday.getDate())}`;
}

// ── Session discovery ─────────────────────────────────────────────────────────
function sessionJsonlPaths() {
  const projectsDir = path.join(CLAUDE_DIR, 'projects');
  const results = [];
  if (!fs.existsSync(projectsDir)) return results;
  let slugs;
  try { slugs = fs.readdirSync(projectsDir); } catch { return results; }
  for (const slug of slugs) {
    const slugDir = path.join(projectsDir, slug);
    let files;
    try { files = fs.readdirSync(slugDir); } catch { continue; }
    for (const file of files) {
      if (path.extname(file) === '.jsonl') results.push(path.join(slugDir, file));
    }
  }
  return results;
}

// sessionId → main JSONL path, built with one directory walk and memoized. Callers that
// enumerate the whole list should refresh once up front via sessionPathIndex(true).
let _pathIndex = null;
function sessionPathIndex(force) {
  if (_pathIndex && !force) return _pathIndex;
  const m = new Map();
  for (const p of sessionJsonlPaths()) m.set(path.basename(p, '.jsonl'), p);
  _pathIndex = m;
  return m;
}
function findSessionJsonl(sessionId) {
  let m = sessionPathIndex();
  if (m.has(sessionId)) return m.get(sessionId);
  m = sessionPathIndex(true);   // a new session may have appeared since the walk
  return m.get(sessionId) || null;
}

function collectJsonl(dir, out) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) collectJsonl(full, out);
    else if (e.name.endsWith('.jsonl')) out.push(full);
  }
}
// All JSONL transcripts that count toward a session's usage: its own plus any subagent
// transcripts under <dir>/<sessionId>/ (matches ccusage grouping).
function sessionUsagePaths(sessionId, mainPath) {
  const main = mainPath || findSessionJsonl(sessionId);
  if (!main) return [];
  const paths = [main];
  collectJsonl(path.join(path.dirname(main), sessionId), paths);
  return paths;
}

// Claude Code writes one transcript entry per content block, all under the response's
// message id. Anthropic stamps every entry with the final usage, but other gateways (a
// LiteLLM-fronted local model) leave output_tokens 0 on all but the block that carries
// stop_reason. So a response's usage is read off that entry (else the last one), and it
// ends when its last block was written. Keyed like the dedup below: id|requestId.
function parseJsonl(text) {
  const out = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line)); } catch { /* torn tail */ }
  }
  return out;
}
function finalResponses(entries) {
  const fin = new Map();
  for (const d of entries) {
    if (d.type !== 'assistant' || !d.message || !d.message.usage || !d.message.id) continue;
    const key = d.message.id + '|' + (d.requestId || '');
    let f = fin.get(key);
    if (!f) fin.set(key, f = { usage: null, endTs: null, done: false });
    if (d.timestamp) f.endTs = d.timestamp;
    if (!f.done) { f.usage = d.message.usage; f.done = !!d.message.stop_reason; }
  }
  return fin;
}

// ── Per-session stats (single pass over the session's files) ──────────────────
// Aggregates the session's own JSONL plus subagent transcripts (group-by-sessionId,
// matching ccusage). Cost is estimated from usage × pricing. In ONE read it also derives
// title (custom-title over ai-title) and startedAt, so listings don't need a separate pass.
//
// opts.periodFilter: { period:'day'|'week'|'month', key } — when set, only messages whose
// local-time timestamp falls in that period contribute to token/cost totals. startedAt/
// lastActivity always reflect all-time activity; hasUsage flags whether the session ever
// billed. context is null when filtering.
function computeSessionStats(sessionId, opts) {
  opts = opts || {};
  const periodFilter = opts.periodFilter || null;
  const inPeriod = ts => !periodFilter || periodKey(ts, periodFilter.period) === periodFilter.key;
  const categories = {
    input:      { tokens: 0, cost: 0 },
    cacheRead:  { tokens: 0, cost: 0 },
    cacheWrite: { tokens: 0, cost: 0 },
    cacheMiss:  { tokens: 0, cost: 0 },  // cache-write on a non-first msg with cache_read==0
    output:     { tokens: 0, cost: 0 },
  };
  const firstSeen = {};   // per usage-source path: has the first billable msg passed?
  const modelMap = {};
  const providerMap = {};
  // lastAssistantAt/cacheTtl answer "is the prompt cache still warm?" — the question the
  // status line's resend cost turns on. lastActivity can't: it is the max over EVERY
  // entry, so a user message typed a moment ago reads warm while Claude last answered
  // twenty minutes back. The TTL is read off the last response that carried a
  // cache_creation breakdown (1h if it asked for the 1-hour cache), never guessed.
  const s = { startedAt: null, lastActivity: null, totalTokens: 0, cost: 0, turns: 0,
    categories, models: [], providers: [], context: null, contextMax: null, subTurns: 0, hasUsage: false, title: '',
    lastAssistantAt: null, cacheTtl: null };
  let lastCtxTs = null, lastCtx = null, maxCtx = null;
  const ctxSamples = []; const seenCtxIds = new Set();
  let lastCompactTs = null, lastCompactTokens = 0;
  let aiTitle, customTitle, firstTs = null;
  // Average server response time: for each billable assistant message on the MAIN transcript,
  // its write time minus the last user entry (prompt or tool_result) before it. Anchored to the
  // last user entry, not the adjacent line, since one response spans several assistant entries.
  let lastUserTs = null, respSum = 0, respCount = 0, respOut = 0;
  const seenMsgIds = new Set();
  const seenTurnIds = new Set();
  const PERIODS = ['day', 'week', 'month'];
  const byPeriod = { day: {}, week: {}, month: {} };
  const pFirst = { day: {}, week: {}, month: {} };
  const pTurns = { day: {}, week: {}, month: {} };
  const emptyCats = () => ({ input: { tokens: 0, cost: 0 }, cacheRead: { tokens: 0, cost: 0 },
    cacheWrite: { tokens: 0, cost: 0 }, cacheMiss: { tokens: 0, cost: 0 }, output: { tokens: 0, cost: 0 } });
  const usagePaths = opts.usagePaths || sessionUsagePaths(sessionId, opts.mainPath);
  const mainPath = usagePaths[0];
  for (const filePath of usagePaths) {
    const isMain = filePath === mainPath;
    let entries;
    try { entries = readJsonl(filePath); } catch { continue; }
    const fin = finalResponses(entries);
    for (const d of entries) {
      if (isMain) {
        if (firstTs === null && d.timestamp) firstTs = d.timestamp;
        // The latest of each: Claude Code regenerates its title and shows the newest.
        if (d.type === 'ai-title') aiTitle = d.aiTitle || '';
        else if (d.type === 'custom-title') customTitle = d.customTitle || '';
      }
      if (d.sessionId !== sessionId) continue;
      if (d.timestamp) {
        if (!s.startedAt || d.timestamp < s.startedAt) s.startedAt = d.timestamp;
        if (!s.lastActivity || d.timestamp > s.lastActivity) s.lastActivity = d.timestamp;
      }
      if (!periodFilter && d.isCompactSummary === true && d.timestamp &&
          (!lastCompactTs || d.timestamp >= lastCompactTs)) {
        lastCompactTs = d.timestamp;
        const c = d.message && d.message.content;
        const sumStr = typeof c === 'string' ? c : (c ? JSON.stringify(c) : '');
        lastCompactTokens = Math.ceil(sumStr.length / 4);
      }
      if (isMain && d.type === 'user' && d.timestamp) { const t = Date.parse(d.timestamp); if (!isNaN(t)) lastUserTs = t; }
      if (d.type === 'assistant' && d.message && d.message.usage) s.hasUsage = true;
      const dkey = (d.message && d.message.id) ? d.message.id + '|' + (d.requestId || '') : null;
      if (d.type === 'assistant' && d.message && d.message.usage &&
          inPeriod(d.timestamp) && !(dkey && seenMsgIds.has(dkey))) {
        if (dkey) seenMsgIds.add(dkey);
        const f = dkey && fin.get(dkey);
        const u = (f && f.usage) || d.message.usage;
        const endTs = (f && f.endTs) || d.timestamp;
        if (isMain && endTs && lastUserTs != null) {
          const r = Date.parse(endTs) - lastUserTs;
          // respOut tracks the output tokens of exactly the messages that contribute to
          // respSum, so avgOutTps below is the rate over the same measured window as `t`.
          if (r >= 0) { respSum += r; respCount++; respOut += u.output_tokens || 0; }
        }
        const inp = u.input_tokens || 0, out = u.output_tokens || 0;
        const cr = u.cache_read_input_tokens || 0, cw = u.cache_creation_input_tokens || 0;
        const prov = providerOf(d.message.id, d.message.model);
        const p = priceForModel(d.message.model, prov);
        const cInp = inp * p.input / 1e6, cOut = out * p.output / 1e6;
        const cCr = cr * p.cacheRead / 1e6;
        const cc = u.cache_creation || null;
        const cw5 = cc ? (cc.ephemeral_5m_input_tokens || 0) : cw;
        const cw1 = cc ? (cc.ephemeral_1h_input_tokens || 0) : 0;
        const cCw = (cw5 * p.cacheWrite5m + cw1 * p.cacheWrite1h) / 1e6;
        if (isMain && d.timestamp && (!s.lastAssistantAt || d.timestamp > s.lastAssistantAt)) {
          s.lastAssistantAt = d.timestamp;
          if (cw1 > 0) s.cacheTtl = 3600;
          else if (cw5 > 0) s.cacheTtl = 300;
        }
        const isFirst = !firstSeen[filePath];
        firstSeen[filePath] = true;
        const miss = (cr === 0 && !isFirst);
        categories.input.tokens += inp;      categories.input.cost += cInp;
        categories.cacheRead.tokens += cr;   categories.cacheRead.cost += cCr;
        categories.cacheWrite.tokens += cw;  categories.cacheWrite.cost += cCw;
        categories.output.tokens += out;     categories.output.cost += cOut;
        if (miss) { categories.cacheMiss.tokens += cw; categories.cacheMiss.cost += cCw; }
        const msgTok = inp + out + cr + cw;
        const msgCost = cInp + cOut + cCr + cCw;
        const key = d.message.model || 'unknown';
        if (!modelMap[key]) modelMap[key] = { model: key, tokens: 0, cost: 0 };
        modelMap[key].tokens += msgTok;
        modelMap[key].cost += msgCost;
        if (!providerMap[prov]) providerMap[prov] = { provider: prov, tokens: 0, cost: 0 };
        providerMap[prov].tokens += msgTok;
        providerMap[prov].cost += msgCost;
        s.totalTokens += msgTok;
        s.cost += msgCost;
        if (d.message.id && !seenTurnIds.has(d.message.id)) {
          seenTurnIds.add(d.message.id);
          if (isMain) s.turns++; else s.subTurns++;
        }
        if (!periodFilter) {
          for (const kind of PERIODS) {
            const pk = periodKey(d.timestamp, kind);
            if (!pk) continue;
            let b = byPeriod[kind][pk];
            if (!b) b = byPeriod[kind][pk] = { cost: 0, tokens: 0, turns: 0, subTurns: 0, categories: emptyCats(), models: {} };
            const first = pFirst[kind];
            if (!first[pk]) first[pk] = {};
            const missP = (cr === 0 && first[pk][filePath]);
            first[pk][filePath] = true;
            b.categories.input.tokens += inp;      b.categories.input.cost += cInp;
            b.categories.cacheRead.tokens += cr;   b.categories.cacheRead.cost += cCr;
            b.categories.cacheWrite.tokens += cw;  b.categories.cacheWrite.cost += cCw;
            b.categories.output.tokens += out;     b.categories.output.cost += cOut;
            if (missP) { b.categories.cacheMiss.tokens += cw; b.categories.cacheMiss.cost += cCw; }
            b.tokens += msgTok; b.cost += msgCost;
            if (!b.models[key]) b.models[key] = { model: key, tokens: 0, cost: 0 };
            b.models[key].tokens += msgTok; b.models[key].cost += msgCost;
            const turns = pTurns[kind];
            if (!turns[pk]) turns[pk] = new Set();
            if (d.message.id && !turns[pk].has(d.message.id)) {
              turns[pk].add(d.message.id);
              if (isMain) b.turns++; else b.subTurns++;
            }
          }
        }
        const ctxTok = inp + cr + cw + out;
        if (!lastCtxTs || (d.timestamp && d.timestamp >= lastCtxTs)) {
          lastCtxTs = d.timestamp || lastCtxTs;
          lastCtx = { tokens: ctxTok, cost: ctxTok * p.cacheRead / 1e6, model: d.message.model || null, provider: prov, max: contextMaxFor(d.message.model) };
        }
        // Collect per-turn context samples (deduped by message id, in chronological order)
        // so the peak can be computed after the loop with spike artifacts discounted.
        if (!(d.message.id && seenCtxIds.has(d.message.id))) {
          if (d.message.id) seenCtxIds.add(d.message.id);
          ctxSamples.push({ tokens: ctxTok, cost: ctxTok * p.cacheRead / 1e6,
            model: d.message.model || null, provider: prov, ts: d.timestamp ? Date.parse(d.timestamp) : null });
        }
      }
    }
  }
  // Peak context the session ever reached — differs from the current context after a
  // /compact (which resets it) or when the final turn is smaller than an earlier one.
  // Discount cache-accounting spikes: on a prompt-cache refresh the usage can double-count
  // the cached prefix, so a lone turn reads ~2x the surrounding turns and reverts on the
  // next one. Signature: context >= 1.8x both neighbors, and the neighbors match each other
  // (the pre/post-revert level) — the symmetry check also rejects subagent-interleave cases
  // where the neighbors are a small subagent turn and a full main turn. Skip such turns.
  const SPIKE_RATIO = 1.8, NEIGHBOR_SYM = 0.7;
  for (let i = 0; i < ctxSamples.length; i++) {
    const c = ctxSamples[i], prev = ctxSamples[i - 1], next = ctxSamples[i + 1];
    if (prev && next) {
      const lo = Math.min(prev.tokens, next.tokens), hi = Math.max(prev.tokens, next.tokens);
      if (hi > 0 && c.tokens >= SPIKE_RATIO * hi && lo >= NEIGHBOR_SYM * hi) continue;
    }
    if (!maxCtx || c.tokens > maxCtx.tokens)
      maxCtx = { tokens: c.tokens, cost: c.cost, model: c.model, provider: c.provider, max: contextMaxFor(c.model) };
  }
  if (lastCompactTs && (!lastCtxTs || lastCompactTs > lastCtxTs)) {
    const model = lastCtx ? lastCtx.model : null;
    const provider = lastCtx ? lastCtx.provider : null;
    const p = priceForModel(model, provider);
    lastCtx = {
      tokens: lastCompactTokens,
      cost: lastCompactTokens * p.cacheRead / 1e6,
      model, provider, max: contextMaxFor(model), postCompact: true,
    };
  }
  // What one more turn costs to resend this context: at cache-read price while the prompt
  // cache is still warm, at cache-write price once it has expired. Which of the two applies
  // is a function of wall-clock time, so it is decided at render; both prices are recorded
  // here, where the model's price is still in hand.
  if (lastCtx) {
    const p = priceForModel(lastCtx.model, lastCtx.provider);
    const ttl = s.cacheTtl || 300;
    lastCtx.costWrite = lastCtx.tokens * (ttl >= 3600 ? p.cacheWrite1h : p.cacheWrite5m) / 1e6;
  }
  s.context = periodFilter ? null : lastCtx;
  s.contextMax = periodFilter ? null : maxCtx;
  s.avgResponseMs = respCount ? respSum / respCount : null;
  // Output tokens per second of response time — equivalently avg output tokens ÷ avg
  // response time, since both share respCount. Null when no response time was measured.
  s.avgOutTps = respSum > 0 ? respOut / (respSum / 1000) : null;
  s.models = Object.values(modelMap).sort((a, b) => b.cost - a.cost);
  s.providers = Object.values(providerMap).sort((a, b) => b.cost - a.cost);
  s.title = customTitle !== undefined ? customTitle : (aiTitle || '');
  if (!periodFilter) {
    for (const kind of PERIODS)
      for (const b of Object.values(byPeriod[kind])) b.models = Object.values(b.models).sort((a, x) => x.cost - a.cost);
    s.byPeriod = byPeriod;
  }
  if (!s.startedAt) s.startedAt = firstTs || null;
  return s;
}

// ── Stats cache (size+mtime keyed, persisted to CLAUDE_DIR/ccbb-cache.json) ────
// Session JSONLs are append-only, so a session's computed stats stay valid until one of
// its files changes size or mtime. Only unfiltered (all-time) stats are cached. Cached
// costs depend on the active pricing, so tie the whole cache to a pricing fingerprint.
const PRICING_SIG = tableSig(PRICE_TABLE);
let _statsCache = null, _cacheDirty = false;
function loadStatsCache() {
  if (_statsCache) return _statsCache;
  try {
    const d = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
    if (d && d.version === 13 && d.sessions && d.pricingSig === PRICING_SIG) _statsCache = d;
  } catch { /* missing/corrupt → start fresh */ }
  if (!_statsCache) _statsCache = { version: 13, pricingSig: PRICING_SIG, sessions: {} };
  return _statsCache;
}
// The cache is a few hundred KB, and a watched server rebuilds its list every time a
// transcript grows — which during an active turn is a few times a second. So the write is
// throttled: the in-memory cache is always current, the file catches up at most every 10s,
// and an exit hook flushes whatever the throttle was holding.
const SAVE_MIN_MS = 10000;
let _lastSave = 0;
function saveStatsCache(force) {
  if (!_cacheDirty) return;
  const now = Date.now();
  if (!force && now - _lastSave < SAVE_MIN_MS) return;
  const c = loadStatsCache();
  const tmp = CACHE_FILE + '.tmp.' + process.pid;
  try { fs.writeFileSync(tmp, JSON.stringify(c)); fs.renameSync(tmp, CACHE_FILE); }
  catch { /* cache is best-effort */ }
  _cacheDirty = false;
  _lastSave = now;
}
process.on('exit', () => { try { saveStatsCache(true); } catch {} });
function sessionSig(usagePaths) {
  const parts = [];
  for (const p of usagePaths) {
    let st; try { st = fs.statSync(p); } catch { continue; }
    parts.push(p + ':' + st.size + ':' + Math.round(st.mtimeMs));
  }
  return parts.join('|');
}

// Public entry: per-session stats, cache-backed for the common all-time case.
function getSessionStats(sessionId, opts) {
  opts = opts || {};
  const usagePaths = sessionUsagePaths(sessionId, opts.mainPath);
  if (opts.periodFilter) {
    return computeSessionStats(sessionId, { periodFilter: opts.periodFilter, usagePaths });
  }
  const sig = sessionSig(usagePaths);
  const cache = loadStatsCache();
  let e = cache.sessions[sessionId];
  if (e && e.sig === sig && e.stats) return e.stats;
  const stats = computeSessionStats(sessionId, { usagePaths });
  if (!e || e.sig !== sig) e = cache.sessions[sessionId] = { sig };
  e.stats = stats;
  _cacheDirty = true;
  return stats;
}

// Per-session contribution to the all-time cost summary, cached under the same signature
// as the stats. `compute` is the caller's per-session summary builder.
function getSessionSummary(sessionId, mainPath, compute) {
  const usagePaths = sessionUsagePaths(sessionId, mainPath);
  const sig = sessionSig(usagePaths);
  const cache = loadStatsCache();
  let e = cache.sessions[sessionId];
  if (e && e.sig === sig && e.summary) return e.summary;
  const summary = compute(usagePaths);
  if (!e || e.sig !== sig) e = cache.sessions[sessionId] = { sig };
  e.summary = summary;
  _cacheDirty = true;
  return summary;
}

function pruneStatsCache(seenIds) {
  const cache = loadStatsCache();
  for (const id of Object.keys(cache.sessions)) {
    if (!seenIds.has(id)) { delete cache.sessions[id]; _cacheDirty = true; }
  }
}

// ── Live-session registry (from ~/.claude/sessions/<pid>.json sidecars) ───────
// Claude Code writes one sidecar per running process, well before the session has a
// transcript on disk. It is therefore both the liveness signal AND the only way to see a
// session that hasn't written its first message yet — session discovery reads it too.
function pidAlive(pid, procStart) {
  if (!pid) return false;
  let alive;
  try { process.kill(pid, 0); alive = true; } catch (e) { alive = e.code === 'EPERM'; }
  if (!alive || !procStart) return alive;
  // Guard against PID reuse: the sidecar records the process start time, so compare it
  // with the live process's. Unreadable /proc (non-Linux) leaves the plain answer.
  const s = procStartTime(pid);
  return s === null ? alive : s === String(procStart);
}

// Field 22 of /proc/<pid>/stat (start time in clock ticks). comm may contain spaces and
// parens, so parse from the last ')'.
function procStartTime(pid) {
  let text;
  try { text = fs.readFileSync(`/proc/${pid}/stat`, 'utf8'); } catch { return null; }
  const rest = text.slice(text.lastIndexOf(')') + 2).split(' ');
  return rest[19] || null;
}

// One directory read → sessionId → sidecar record for every live session. When a session
// has several live pids (a resume racing the old process), the most recently updated one
// wins. Records are the raw sidecar plus a normalized `status`.
// A JSON-mode child owned by `ccbb mux` writes the same ~/.claude/sessions record an
// interactive one does, but it is NOT a tmux session: it is a subprocess of the mux daemon,
// and climbing its ancestry lands on whatever pane the daemon happens to be running in.
// Left unfiltered, ccbb adopts the daemon's own terminal as the session's pane — it pipes
// that pane for permission scraping and, worse, injectToPane types the user's message into
// it. The mux supplies liveness for its own sessions over its API, which is the better
// source anyway; on an install with no mux these are correctly just not-live.
function isMuxRecord(d) { return !!d && d.entrypoint === 'ccbb-mux'; }

function liveSessionRecords() {
  const sessionsDir = path.join(CLAUDE_DIR, 'sessions');
  const out = new Map();
  let files;
  try { files = fs.readdirSync(sessionsDir); } catch { return out; }
  for (const f of files) {
    if (!f.endsWith('.json')) continue;
    let d;
    try { d = JSON.parse(fs.readFileSync(path.join(sessionsDir, f), 'utf8')); } catch { continue; }
    if (!d || !d.sessionId || isMuxRecord(d) || !pidAlive(d.pid, d.procStart)) continue;
    const rec = {
      sessionId: d.sessionId, pid: Number(d.pid), cwd: d.cwd || '',
      name: d.name || '', status: d.status || 'unknown',
      statusUpdatedAt: d.statusUpdatedAt || null, updatedAt: d.updatedAt || 0,
      startedAt: d.startedAt || null, tmux: d.tmux || null,
      version: d.version || '', kind: d.kind || '',
    };
    const prev = out.get(rec.sessionId);
    if (!prev || (rec.updatedAt || 0) >= (prev.updatedAt || 0)) out.set(rec.sessionId, rec);
  }
  return out;
}

function sessionLiveness(sessionId) {
  const rec = liveSessionRecords().get(sessionId);
  if (!rec) return { live: false };
  return { live: true, pid: rec.pid, status: rec.status,
    statusUpdatedAt: rec.statusUpdatedAt, cwd: rec.cwd };
}

// What a live terminal session was started as: the binary, its auto-compact window, and
// which backend the environment points it at. Read from /proc, so local Linux only; only
// these few variables are taken from the environment, never the rest (it holds tokens).
function sessionProc(sessionId) {
  const rec = liveSessionRecords().get(sessionId);
  if (!rec || !rec.pid) return null;
  let argv = [], env = {};
  try { argv = fs.readFileSync(`/proc/${rec.pid}/cmdline`, 'utf8').split('\0').filter(Boolean); } catch { return null; }
  try {
    for (const kv of fs.readFileSync(`/proc/${rec.pid}/environ`, 'utf8').split('\0')) {
      const i = kv.indexOf('=');
      const k = kv.slice(0, i);
      if (['CLAUDE_CODE_AUTO_COMPACT_WINDOW', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_MODEL'].includes(k)) env[k] = kv.slice(i + 1);
    }
  } catch {}
  // A node-launched CLI shows node first; the script is the binary.
  const exe = argv.length > 1 && /(^|\/)node$/.test(argv[0]) && !argv[1].startsWith('-') ? argv[1] : argv[0] || '';
  const cw = parseInt(env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, 10);
  const via = env.CLAUDE_CODE_USE_BEDROCK === '1' ? 'Bedrock' : env.CLAUDE_CODE_USE_VERTEX === '1' ? 'Vertex'
    : env.ANTHROPIC_BASE_URL ? 'gateway ' + (() => { try { return new URL(env.ANTHROPIC_BASE_URL).host; } catch { return '?'; } })() : '';
  return { bin: path.basename(exe), via, compactAt: Number.isFinite(cw) && cw > 0 ? cw : 'default', model: env.ANTHROPIC_MODEL || null };
}

function liveSessionIds() {
  return new Set(liveSessionRecords().keys());
}

// Every live pid for a session — a resumed session can briefly have more than one, and
// all of them are legitimate injection targets.
function livePidsForSession(sessionId) {
  const dir = path.join(CLAUDE_DIR, 'sessions');
  const out = new Set();
  let files = [];
  try { files = fs.readdirSync(dir); } catch { return out; }
  for (const f of files) {
    if (!f.endsWith('.json')) continue;
    let d; try { d = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch { continue; }
    if (d && d.sessionId === sessionId && !isMuxRecord(d) && d.pid && pidAlive(d.pid, d.procStart)) out.add(Number(d.pid));
  }
  return out;
}

// The one permitted mutation: append a custom-title entry (Claude Code reads custom-title
// over ai-title). Appending is the safe write — it never rewrites the transcript.
function renameSession(sessionId, newTitle) {
  const filePath = findSessionJsonl(sessionId);
  if (!filePath) return { error: 'Session not found' };
  const entry = JSON.stringify({ type: 'custom-title', customTitle: newTitle, sessionId }) + '\n';
  try { fs.appendFileSync(filePath, entry); return { ok: true }; }
  catch (e) { return { error: e.message }; }
}

// ── tmux: locate a session's pane, inject input ───────────────────────────────
// A ccbb session view can drive a Claude session running inside a tmux pane on this host:
// input is pasted into the pane; the permission dialog (drawn only in the TUI, never in
// the JSONL) is scraped from the pane and mirrored to the front-end.
function tmux(args, input) {
  const r = spawnSync('tmux', args, { input, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`tmux ${args.join(' ')}: ${(r.stderr || (r.error && r.error.message) || '').trim()}`);
  return (r.stdout || '').trim();
}

function parentMap() {
  const r = spawnSync('ps', ['-eo', 'pid=,ppid='], { encoding: 'utf8' });
  const m = new Map();
  for (const line of (r.stdout || '').split('\n')) {
    const mm = line.trim().match(/^(\d+)\s+(\d+)$/);
    if (mm) m.set(Number(mm[1]), Number(mm[2]));
  }
  return m;
}

// Find the tmux pane hosting a running session by climbing each backing pid's ancestry
// until we hit a pane's root pid. Returns { pane, pid } or null.
function paneForSession(sessionId) {
  return paneForPids(livePidsForSession(sessionId));
}

// The pane a set of pids is running in, if any. Split out of paneForSession because a
// mux session's terminal target is found the same way from a different set of pids —
// the TUI clients attached to it — and walking the process tree twice in two places is
// how the two answers start to disagree.
function paneForPids(pids) {
  pids = pids instanceof Set ? pids : new Set(pids || []);
  if (!pids.size) return null;
  let paneLines;
  try { paneLines = tmux(['list-panes', '-a', '-F', '#{pane_pid} #{pane_id}']); }
  catch { return null; }
  const panePidToId = new Map();
  for (const l of paneLines.split('\n')) {
    const [pp, pid] = l.split(' ');
    if (pp && pid) panePidToId.set(Number(pp), pid);
  }
  const parent = parentMap();
  for (const pid of pids) {
    let cur = pid, guard = 0;
    while (cur && guard++ < 64) {
      if (panePidToId.has(cur)) return { pane: panePidToId.get(cur), pid };
      cur = parent.get(cur);
    }
  }
  return null;
}

// The names ccbb gives its own per-page tmux sessions (see tmuxGroupName in ccbb-web).
// Defined here because this file has to be able to tell them apart from the user's, and
// two copies of the rule would be one copy too many.
const CCBB_GROUP_RE = /^ccbb-[A-Za-z0-9]{8}$/;
function isCcbbGroupSession(name) { return CCBB_GROUP_RE.test(String(name || '')); }

// Every live session's pane in ONE sweep, as sessionId → { pane, session, rec }.
// paneForSession answers for a single session and pays for a `ps` and a `tmux list-panes`
// each time; asking "which tmux session holds the most Claude Codes" needs the answer for
// all of them at once, and doing that N times over is the difference between a click and
// a stall on a host with a dozen sessions.
function panesForLiveSessions() {
  const out = new Map();
  const recs = liveSessionRecords();
  if (!recs.size) return out;
  let paneLines;
  try { paneLines = tmux(['list-panes', '-a', '-F', '#{pane_pid}\t#{pane_id}\t#{session_name}']); }
  catch { return out; }
  // A pane in a session GROUP is listed once per session in that group, so a pane can
  // arrive several times under different names. Last-write-wins picked whichever tmux
  // listed last — alphabetically, which for the common session names ("0", "work") means
  // one of ccbb's own ccbb-<id> bookkeeping sessions won. The caller then saw the user's
  // Claude as living in a scratch session that comes and goes with a browser tab.
  const byPanePid = new Map();
  for (const l of paneLines.split('\n')) {
    const [pp, pane, sess] = l.split('\t');
    if (!pp || !pane) continue;
    const key = Number(pp), name = sess || '';
    const prev = byPanePid.get(key);
    if (prev && isCcbbGroupSession(name) && !isCcbbGroupSession(prev.session)) continue;
    byPanePid.set(key, { pane, session: name });
  }
  const parent = parentMap();
  for (const rec of recs.values()) {
    let cur = rec.pid, guard = 0;
    while (cur && guard++ < 64) {
      const hit = byPanePid.get(cur);
      if (hit) { out.set(rec.sessionId, { pane: hit.pane, session: hit.session, rec }); break; }
      cur = parent.get(cur);
    }
  }
  return out;
}

// Paste text into the pane (bracketed paste keeps multi-line intact / no early submit),
// then press Enter to submit it to the running agent. `buffer` names the tmux paste
// buffer so concurrent front-ends don't clobber each other's paste.
function injectToPane(pane, text, buffer) {
  const buf = buffer || 'ccbbrelay';
  tmux(['load-buffer', '-b', buf, '-'], text);
  tmux(['paste-buffer', '-t', pane, '-b', buf, '-d', '-p']);
  tmux(['send-keys', '-t', pane, 'Enter']);
}

// ── Windowed transcripts ──────────────────────────────────────────
// A long session opened in a browser used to ship whole: a resumed mux session full of
// screenshots was a 7.7MB snapshot for a page that shows its last 25 turns collapsed.
// So the opening load is the head and the tail, the middle is paged in as the reader
// scrolls up, and a big tool result is replaced by what its collapsed card shows until
// the card is opened. Shared by the mux (snapshot over its socket), the read-only Codex
// history (over HTTP) and the plain transcript view.
const ELIDE_RESULT_BYTES = 8192;

// `win=5,25`: head and tail message counts.
function parseWindow(v) {
  const m = /^(\d+),(\d+)$/.exec(String(v || ''));
  // At least one of each: the gap is placed after the last head message, so a window
  // with no head would leave the omitted middle with nowhere to be loaded into.
  return m ? { head: Math.max(1, Math.min(+m[1], 1000)), tail: Math.max(1, Math.min(+m[2], 1000)) } : null;
}

// Same flattening the mux web client's txt() does, so a summary made here reads the same.
function resultText(v) {
  if (v == null) return '';
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) return v.map(b => typeof b === 'string' ? b : (b && b.type === 'text' ? b.text : '[' + ((b && b.type) || 'block') + ']')).join('\n');
  if (typeof v === 'object' && v.type === 'text') return v.text || '';
  return JSON.stringify(v, null, 2);
}

// A mux tool_use block with its result swapped for what the collapsed card's header
// needs: the line count, the first line, an edit's +/- counts, and the few meta fields
// the summary and the background check read. The card fetches the rest when opened.
// Only the stub is cached, never the block copy: the mux keeps updating a settled block
// in place (a background run's outcome lands on blk.bg long after its result), and a
// cached copy would freeze those for every client that attached later.
const _lite = new WeakMap();   // block → { result, meta, stub } — results are replaced, not mutated
function liteBlock(b) {
  if (!b || b.type !== 'tool_use' || (b.result == null && b.resultMeta == null)) return b;
  let hit = _lite.get(b);
  if (!hit || hit.result !== b.result || hit.meta !== b.resultMeta) {
    hit = { result: b.result, meta: b.resultMeta, stub: liteStub(b) };
    _lite.set(b, hit);
  }
  return hit.stub ? { ...b, result: null, resultMeta: hit.stub.meta, elided: hit.stub.elided } : b;
}
function liteStub(b) {
  const bytes = JSON.stringify(b.result || null).length + JSON.stringify(b.resultMeta || null).length;
  if (bytes > ELIDE_RESULT_BYTES) {
    const t = resultText(b.result), lines = t.split('\n').filter(x => x.trim());
    const meta = b.resultMeta && typeof b.resultMeta === 'object' && !Array.isArray(b.resultMeta) ? b.resultMeta : {};
    let add = 0, del = 0;
    for (const h of meta.structuredPatch || []) for (const l of h.lines || []) {
      if (l[0] === '+') add++; else if (l[0] === '-') del++;
    }
    const stub = {};
    if (meta.isAsync) stub.isAsync = meta.isAsync;
    if (meta.file && meta.file.numLines != null) stub.file = { numLines: meta.file.numLines };
    return { meta: stub,
      elided: { bytes, lines: lines.length, first: (lines[0] || '').slice(0, 200), add, del,
                background: /^Command running in background/.test(t) } };
  }
  return null;
}
function liteMessage(m) {
  if (!m || !Array.isArray(m.blocks) || !m.blocks.some(b => b && b.type === 'tool_use')) return m;
  const blocks = m.blocks.map(liteBlock);
  return blocks.every((b, i) => b === m.blocks[i]) ? m : { ...m, blocks };
}

// The head and tail of a mux message list, results elided, with where the gap sits.
// Counted in top-level messages: a subagent's own messages (parentToolUseId) are drawn
// inside its Agent card, not as rows, so they ride along with the window they fall in
// rather than crowding the conversation out of it.
const isTop = m => !(m && m.parentToolUseId);
function windowMessages(messages, win) {
  const tops = [];
  messages.forEach((m, i) => { if (isTop(m)) tops.push(i); });
  if (tops.length <= win.head + win.tail) return { messages: messages.map(liteMessage), omitted: 0 };
  const cut = tops[win.head], resume = tops[tops.length - win.tail];
  return {
    messages: messages.slice(0, cut).concat(messages.slice(resume)).map(liteMessage),
    omitted: tops.length - win.head - win.tail,
    omittedAfter: win.head ? messages[tops[win.head - 1]].id : null,
    // The first top-level message after the gap. Not "whatever follows omittedAfter":
    // a subagent's messages can sit there, and a history fetch bounded by one is empty.
    gapBefore: messages[resume].id,
  };
}

// Up to `limit` top-level messages just above `before` and below `after` (the window's
// head), with the subagent messages among them. Ids rather than indices: the mux's list
// is capped and evicts from the front.
function sliceMessages(messages, after, before, limit) {
  const b = messages.findIndex(x => x.id === before);
  if (b < 0) return { before, messages: [], remaining: 0 };
  const a = after ? messages.findIndex(x => x.id === after) + 1 : 0;
  let from = b, n = 0;
  const want = Math.max(1, limit | 0);
  while (from > a && n < want) { from--; if (isTop(messages[from])) n++; }
  let remaining = 0;
  for (let i = a; i < from; i++) if (isTop(messages[i])) remaining++;
  return { before, messages: messages.slice(from, b).map(liteMessage), remaining };
}

function messageToolResult(messages, toolUseId) {
  for (const m of messages) for (const b of m.blocks || [])
    if (b && b.type === 'tool_use' && b.id === toolUseId) return { toolUseId, result: b.result, meta: b.resultMeta || null };
  return { toolUseId, missing: true };
}

// The plain transcript view's counterpart: a tool_result keeps only its text (the view
// never drew anything else — a screenshot was half a megabyte of base64 it threw away),
// and text past ELIDE_RESULT_BYTES is cut, with the full length on the block so the
// card can offer the rest.
function liteEntry(e) {
  const c = e && e.message && e.message.content;
  const heavy = b => b && b.type === 'tool_result' && (typeof b.content !== 'string' || b.content.length > ELIDE_RESULT_BYTES);
  if (!Array.isArray(c) || !c.some(heavy)) return e;
  const content = c.map(b => {
    if (!heavy(b)) return b;
    const t = toolResultText(b.content);
    if (t.length <= ELIDE_RESULT_BYTES) return { ...b, content: t };
    return { ...b, content: t.slice(0, ELIDE_RESULT_BYTES), elided: t.length };
  });
  return { ...e, message: { ...e.message, content } };
}
// What the transcript view draws of a tool_result: its text parts, joined as it joins them.
function toolResultText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.filter(b => b && b.type === 'text').map(b => b.text).join('');
  return '';
}

// ── Transcript / history ──────────────────────────────────────────
// Reduce a raw JSONL entry to a display entry, or null if it isn't a shown turn.
function transcriptEntry(d, opts) {
  if ((d.type !== 'user' && d.type !== 'assistant') || !d.message) return null;
  if (d.isSidechain === true && !(opts && opts.keepSidechain)) return null;
  let content = d.message.content;
  if (typeof content === 'string') content = [{ type: 'text', text: content }];
  if (!Array.isArray(content)) return null;
  const message = {
    role: d.message.role,
    id: d.message.id || d.uuid,
    model: d.message.model || null,
    stop_reason: d.message.stop_reason || (d.type === 'assistant' ? 'end_turn' : null),
    usage: d.message.usage || null,
    content,
  };
  const e = { role: d.message.role, message, uuid: d.uuid, timestamp: d.timestamp || null };
  if (d.isCompactSummary === true) e.compact = true;
  // A completed Agent/Task tool call records its subagent id in toolUseResult. Tag the
  // matching tool_result so the client can lazily nest that subagent's transcript under the
  // tool card. One tool_result per JSONL line (verified), so the block is unambiguous.
  const tur = d.toolUseResult;
  if (tur && tur.agentId) {
    const tr = content.find(b => b && b.type === 'tool_result');
    if (tr && tr.tool_use_id)
      e.subagent = { agentId: String(tur.agentId), agentType: tur.agentType || '', toolUseId: tr.tool_use_id };
  }
  return e;
}

function getSessionCwd(sessionId) {
  const live = sessionLiveness(sessionId);
  if (live.cwd) return live.cwd;
  const filePath = findSessionJsonl(sessionId);
  if (!filePath) return null;
  // The first line that has a cwd is near the top; read the start rather than the whole
  // file, and only fall back to all of it when the start has none.
  const scan = text => {
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try { const d = JSON.parse(line); if (d.cwd) return d.cwd; } catch {}
    }
    return null;
  };
  try {
    const fd = fs.openSync(filePath, 'r');
    let head;
    try { const b = Buffer.alloc(256 * 1024); head = b.subarray(0, fs.readSync(fd, b, 0, b.length, 0)); }
    finally { fs.closeSync(fd); }
    // A short read is the whole file, last line and all; a full one may end mid-line.
    const whole = head.length < 256 * 1024;
    const hit = scan((whole ? head : head.subarray(0, head.lastIndexOf(0x0a) + 1)).toString('utf8'));
    if (hit || whole) return hit;
    let found = null;
    forEachLine(filePath, line => {
      try { const d = JSON.parse(line); if (d.cwd) { found = d.cwd; return false; } } catch {}
    });
    return found;
  } catch { return null; }
}

// Full transcript for a session: each user/assistant entry, normalized via transcriptEntry.
// Parsed once per file and then only as it grows: opening a session view used to parse
// the whole JSONL three times over (the window, the socket's open-ask check, and again
// on every page of older history), which on a 29MB session is half a second each.
const _hist = new Map();   // filePath → { ino, offset, entries, mark, mtimeMs }, most recently used last
const HIST_CACHE_MAX = 6;
// Parsed entries weigh roughly what their file does, so the cache is also capped by the
// bytes it has parsed: half a dozen 29MB sessions would otherwise all stay resident.
const HIST_CACHE_BYTES = 128 * 1024 * 1024;
// A sample of the parsed region: its first bytes, eight evenly spaced slices and the
// bytes just before the cursor. The transcripts are append-only, so a rewrite is the
// exception: a new inode or a shorter file is caught outright, a write that changed the
// file without growing it is caught by its mtime, and this covers the one left — a
// rewrite that also grew it. Reading all of it back would cost what the cache saves.
const MARK_LEN = 64;
function historyMark(fd, offset) {
  const parts = [];
  const at = [0];
  for (let k = 1; k < 8; k++) at.push(Math.floor(offset * k / 8));
  at.push(Math.max(0, offset - MARK_LEN));
  for (const p of at) {
    const n = Math.min(MARK_LEN, offset - p);
    if (n <= 0) continue;
    const b = Buffer.alloc(n);
    parts.push(b.subarray(0, fs.readSync(fd, b, 0, n, p)));
  }
  return Buffer.concat(parts);
}
function historyEntries(filePath) {
  let st;
  try { st = fs.statSync(filePath); } catch { return []; }
  let c = _hist.get(filePath);
  if (c && (c.ino !== st.ino || st.size < c.offset)) c = null;   // replaced or truncated
  if (c && c.offset && st.size === c.offset) {
    if (st.mtimeMs === c.mtimeMs) return c.entries;
    c = null;   // touched without growing: not an append, so a rewrite — start over
  }
  let fd;
  try { fd = fs.openSync(filePath, 'r'); } catch { return c ? c.entries : []; }
  try {
    // Rewritten in place to the same length or longer: the parsed region no longer
    // reads the way it did, so start over.
    if (c && c.offset && !historyMark(fd, c.offset).equals(c.mark)) c = null;
    if (!c) c = { ino: st.ino, offset: 0, entries: [], mark: null, mtimeMs: 0 };
    // Only whole lines: the writer may be mid-line, and that line is read next time.
    const end = forEachLine(fd, line => {
      if (!line.trim()) return;
      let d;
      try { d = JSON.parse(line); } catch { return; }
      const e = transcriptEntry(d);
      if (e) c.entries.push(e);
    }, { from: c.offset, to: st.size, tail: false });
    if (end > c.offset) { c.offset = end; c.mark = historyMark(fd, c.offset); }
    c.mtimeMs = st.mtimeMs;
  } catch { return c ? c.entries : []; }
  finally { fs.closeSync(fd); }
  _hist.delete(filePath);
  _hist.set(filePath, c);
  let bytes = 0;
  for (const v of _hist.values()) bytes += v.offset;
  while (_hist.size > 1 && (_hist.size > HIST_CACHE_MAX || bytes > HIST_CACHE_BYTES)) {
    const [k, v] = _hist.entries().next().value;
    _hist.delete(k); bytes -= v.offset;
  }
  return c.entries;
}
function getSessionHistory(sessionId) {
  const filePath = findSessionJsonl(sessionId);
  return filePath ? historyEntries(filePath).slice() : [];
}

// The full text of one tool_result, for a card whose window copy was cut short.
function getSessionToolResult(sessionId, toolUseId) {
  const filePath = findSessionJsonl(sessionId);
  const entries = filePath ? historyEntries(filePath) : [];
  for (let i = entries.length - 1; i >= 0; i--) {
    const c = entries[i].message.content;
    for (const b of c) if (b && b.type === 'tool_result' && b.tool_use_id === toolUseId)
      return { toolUseId, content: toolResultText(b.content) };
  }
  return { toolUseId, missing: true };
}

// A window onto the transcript, so a front-end need not download a session's whole life to
// show the end of it. Indices are positions in the SAME array getSessionHistory returns, so
// a client can page around with them and resume from `total` after a dropped socket.
//
//   { head, tail }   the opening and the latest entries, with the gap between them
//   { from, to }     an explicit slice, [from, to)
//
// The file is read through historyEntries' cache, so only what was appended since the
// last call is parsed. Tool results are trimmed as liteEntry says.
function getSessionHistoryWindow(sessionId, opts = {}) {
  const filePath = findSessionJsonl(sessionId);
  const all = filePath ? historyEntries(filePath) : [];
  const total = all.length;
  const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));
  const lite = a => a.map(liteEntry);
  if (opts.from != null || opts.to != null) {
    const from = clamp(Number(opts.from) || 0, 0, total);
    const to = clamp(opts.to == null ? total : Number(opts.to), from, total);
    return { total, from, entries: lite(all.slice(from, to)) };
  }
  const head = clamp(Number(opts.head) || 0, 0, total);
  const tail = clamp(Number(opts.tail) || 0, 0, total);
  // Overlapping window means the whole thing fits: send it as one run, no gap.
  if (head + tail >= total) return { total, from: 0, entries: lite(all) };
  return { total, head: lite(all.slice(0, head)), tailFrom: total - tail, tail: lite(all.slice(total - tail)) };
}

// Full transcript for one subagent (Agent/Task) run, to nest under its parent tool card.
// The file lives at <sessionDir>/<sessionId>/subagents/agent-<agentId>.jsonl. agentId is
// stripped to alphanumerics so it can't escape that directory. Sidechain entries are the
// whole point here, so they're kept.
function getSubagentHistory(sessionId, agentId) {
  const safe = String(agentId || '').replace(/[^a-zA-Z0-9]/g, '');
  if (!safe) return [];
  const mainPath = findSessionJsonl(sessionId);
  if (!mainPath) return [];
  const filePath = path.join(path.dirname(mainPath), sessionId, 'subagents', 'agent-' + safe + '.jsonl');
  let parsed;
  try { parsed = readJsonl(filePath); } catch { return []; }
  const entries = [];
  for (const d of parsed) {
    const e = transcriptEntry(d, { keepSidechain: true });
    if (e) entries.push(e);
  }
  return entries;
}

function getSessionInfo(sessionId) {
  const filePath = findSessionJsonl(sessionId);
  const slug = filePath ? path.basename(path.dirname(filePath)) : '';
  const rec = liveSessionRecords().get(sessionId) || null;
  const projectPath = (rec && rec.cwd) || getSessionCwd(sessionId) || slug.replace(/^-+/, '').replace(/-/g, '/');
  const live = rec
    ? { live: true, status: rec.status, statusUpdatedAt: rec.statusUpdatedAt }
    : { live: false };
  const stats = getSessionStats(sessionId, { mainPath: filePath });
  // Before its first message a session has no transcript, hence no title or start time of
  // its own — the registry has both.
  return {
    sessionId,
    title: stats.title || (rec ? rec.name : '') || '',
    projectPath,
    startedAt: stats.startedAt || (rec && rec.startedAt ? new Date(rec.startedAt).toISOString() : null),
    live: live.live,
    liveStatus: live.status || null,
    liveStatusAt: live.statusUpdatedAt || null,
    proc: rec ? sessionProc(sessionId) : null,
    stats,
  };
}

// ── Session-set watcher: "something in the session list changed" ──────────────
// Push, not poll: the list front-ends subscribe once and are told when a session appears,
// exits, changes status, or grows its transcript. Two sources, one debounced callback:
//   • ~/.claude/sessions      — the live registry (new/exited sessions, idle↔busy)
//   • ~/.claude/projects/*    — transcript appends (cost/tokens/context move)
// fs.watch is not recursive on Linux, so each project slug directory gets its own watcher
// and the parent watch adds them as new slugs appear. inotify can also drop events on
// some filesystems, so a slow re-check fires the same callback — it is a safety net, not
// a poll: subscribers diff before sending anything.
const RECHECK_MS = 30000;
let _watch = null;   // { subs, watchers, slugs, timer, recheck }

function watchSessionChanges(cb) {
  if (!_watch) {
    _watch = { subs: new Set(), watchers: new Map(), timer: null, recheck: null };
    _watchBegin(_watch);
  }
  _watch.subs.add(cb);
  return () => {
    if (!_watch) return;
    _watch.subs.delete(cb);
    if (_watch.subs.size) return;
    _watchEnd(_watch);
    _watch = null;
  };
}

function _watchFire(w) {
  if (w.timer) return;                       // already coalescing this burst
  w.timer = setTimeout(() => {
    w.timer = null;
    _watchSyncProjectDirs(w);
    for (const cb of Array.from(w.subs)) { try { cb(); } catch {} }
  }, 400);
  if (w.timer.unref) w.timer.unref();
}

// Watch a directory, tolerating its absence (a machine with no sessions yet) and swallowing
// the EPERM/ENOSPC that a watcher-starved system throws.
function _watchDir(w, dir) {
  if (w.watchers.has(dir)) return;
  let wa;
  try { wa = fs.watch(dir, () => _watchFire(w)); } catch { return; }
  wa.on('error', () => { try { wa.close(); } catch {} w.watchers.delete(dir); });
  w.watchers.set(dir, wa);
}

// Re-assert every watch: new project slugs, and the two base directories if they did not
// exist when we started (a machine whose first session is only now being created).
function _watchSyncProjectDirs(w) {
  _watchDir(w, path.join(CLAUDE_DIR, 'sessions'));
  _watchDir(w, path.join(CLAUDE_DIR, 'projects'));
  const projectsDir = path.join(CLAUDE_DIR, 'projects');
  let slugs = [];
  try { slugs = fs.readdirSync(projectsDir); } catch { return; }
  for (const slug of slugs) {
    const dir = path.join(projectsDir, slug);
    try { if (!fs.statSync(dir).isDirectory()) continue; } catch { continue; }
    _watchDir(w, dir);
  }
}

function _watchBegin(w) {
  _watchSyncProjectDirs(w);
  w.recheck = setInterval(() => _watchFire(w), RECHECK_MS);
  if (w.recheck.unref) w.recheck.unref();
}

function _watchEnd(w) {
  if (w.timer) clearTimeout(w.timer);
  if (w.recheck) clearInterval(w.recheck);
  for (const wa of w.watchers.values()) { try { wa.close(); } catch {} }
  w.watchers.clear();
}

// ── Transcript tailer: JSONL → per-line callback (push, 400ms poll) ────────────
// Shared by every live front-end. Watches a session's main JSONL and invokes onLine with
// each newly-appended raw parsed entry. Reference-counted per session (multiple viewers
// share one watch). A brand-new session hasn't written its transcript yet, so if the file
// is missing we retry locating it every second until it appears, then tail from the end.
const _tailers = new Map();  // sessionId → { filePath, offset, onLine, onChange, findTimer, clients }

function startTail(sessionId, onLine) {
  const existing = _tailers.get(sessionId);
  if (existing) { existing.clients++; return; }
  const entry = { filePath: null, offset: 0, onLine, onChange: null, findTimer: null, clients: 1 };
  _tailers.set(sessionId, entry);
  _beginTail(sessionId, entry);
}
function _beginTail(sessionId, entry) {
  const filePath = findSessionJsonl(sessionId);
  if (!filePath) {
    entry.findTimer = setTimeout(() => { if (_tailers.get(sessionId) === entry) _beginTail(sessionId, entry); }, 1000);
    return;
  }
  entry.findTimer = null;
  entry.filePath = filePath;
  try { entry.offset = fs.statSync(filePath).size; } catch { entry.offset = 0; }
  entry.onChange = () => _readNewLines(sessionId);
  fs.watchFile(filePath, { interval: 400 }, entry.onChange);
}
function stopTail(sessionId) {
  const entry = _tailers.get(sessionId);
  if (!entry) return;
  if (entry.clients > 1) { entry.clients--; return; }
  if (entry.findTimer) clearTimeout(entry.findTimer);
  if (entry.filePath && entry.onChange) { try { fs.unwatchFile(entry.filePath, entry.onChange); } catch {} }
  _tailers.delete(sessionId);
}
// Every line of a file, read in chunks. A long session's transcript passes V8's
// ~512 MiB string limit, where readFileSync(…, 'utf8') throws ERR_STRING_TOO_LONG.
// Split on the 0x0a byte, which never occurs inside a multi-byte UTF-8 sequence.
// src is a path or an open fd (left open). opts.from / opts.to: byte range to read
// (to defaults to EOF).
// opts.tail === false leaves an unterminated last line unread — the writer may be
// mid-line. fn returning false stops the read. Returns the offset just past the
// last line handed to fn.
function forEachLine(src, fn, opts) {
  const from = (opts && opts.from) || 0, to = opts && opts.to != null ? opts.to : Infinity;
  const tail = !opts || opts.tail !== false;
  const fd = typeof src === 'number' ? src : fs.openSync(src, 'r');
  try {
    const chunk = Buffer.alloc(8 * 1024 * 1024);
    let carry = null, pos = from, done = from, n;
    while (pos < to && (n = fs.readSync(fd, chunk, 0, Math.min(chunk.length, to - pos), pos)) > 0) {
      pos += n;
      let buf = chunk.subarray(0, n);
      if (carry) { buf = Buffer.concat([carry, buf]); carry = null; }
      let start = 0, nl;
      while ((nl = buf.indexOf(0x0a, start)) !== -1) {
        const stop = nl > start && fn(buf.toString('utf8', start, nl)) === false;
        start = nl + 1;
        if (stop) return pos - (buf.length - start);
      }
      done = pos - (buf.length - start);
      if (start < buf.length) carry = Buffer.from(buf.subarray(start));
    }
    if (tail && carry && carry.length) { fn(carry.toString('utf8')); done = pos; }
    return done;
  } finally { if (fd !== src) fs.closeSync(fd); }
}
// parseJsonl over a file, without holding the file as one string.
function readJsonl(filePath) {
  const out = [];
  forEachLine(filePath, line => {
    if (!line.trim()) return;
    try { out.push(JSON.parse(line)); } catch { /* torn tail */ }
  });
  return out;
}

function _readNewLines(sessionId) {
  const entry = _tailers.get(sessionId);
  if (!entry || !entry.filePath) return;
  let size;
  try { size = fs.statSync(entry.filePath).size; } catch { return; }
  if (size < entry.offset) entry.offset = 0;
  if (size === entry.offset) return;
  let buffer;
  try {
    const fd = fs.openSync(entry.filePath, 'r');
    buffer = Buffer.alloc(size - entry.offset);
    fs.readSync(fd, buffer, 0, buffer.length, entry.offset);
    fs.closeSync(fd);
  } catch { return; }
  const text = buffer.toString('utf8');
  const lastNl = text.lastIndexOf('\n');
  if (lastNl === -1) return;
  entry.offset += Buffer.byteLength(text.slice(0, lastNl + 1), 'utf8');
  for (const line of text.slice(0, lastNl).split('\n')) {
    if (!line.trim()) continue;
    let d;
    try { d = JSON.parse(line); } catch { continue; }
    entry.onLine(d);
  }
}

// ── Permission-prompt parsing (shared; each front-end owns its watch/answer loop) ─
// The permission dialog is drawn only in the terminal — it never reaches the JSONL. The
// front-ends scrape it from the pane and mirror it. Detection keys on Claude Code's prompt
// strings; a version bump that rewords them needs these patterns re-tuned.
// Title lines across Claude Code's permission dialogs:
//   "Do you want to proceed?" / "…make this edit to X?" / "…create X?" / "…run X?"   (built-in tools)
//   "Would you like to proceed?"                                                      (plan mode)
//   "<Server> wants to <action>"                    (MCP tools, e.g. "Claude in Chrome wants to open a new browser tab")
//   "Do you trust the files in this folder?"                                          (workspace trust)
// Precision comes from parsePrompt, not the regex: a title only counts when a
// "1. …" option list starts within a few lines below it.
const PROMPT_RE = /Do you want to .+|Would you like to .+|\bwants to\b .+|Do you trust .+\?/i;
const OPTION_RE = /^\s*(?:[❯>]\s*)?(\d+)\.\s+(.*\S)\s*$/;   // "  1. Yes"  /  "❯ 2. Yes, and ..."

function capturePane(pane) {
  try { return tmux(['capture-pane', '-t', pane, '-p']); }
  catch { return ''; }
}

// Parse a permission box out of a pane capture. Returns { title, options } or null.
function parsePrompt(text) {
  const lines = String(text || '').split('\n');
  for (let t = lines.length - 1; t >= 0; t--) {   // scan bottom-up: newest box wins
    if (!PROMPT_RE.test(lines[t])) continue;
    const title = lines[t].replace(/^[\s│|]+/, '').replace(/[\s│|]+$/, '').trim();
    const options = [];
    for (let i = t + 1; i < lines.length; i++) {
      const m = OPTION_RE.exec(lines[i].replace(/[│|]/g, ' '));
      if (m) options.push({ n: Number(m[1]), label: m[2].replace(/\s+/g, ' ').trim() });
      else if (!options.length && i - t > 6) break;   // a real dialog lists options right under its title
      // non-matching lines between/after options are tolerated (wrapped labels, blank rows)
    }
    // Need a real choice list starting at 1 — otherwise this title line was ordinary
    // transcript text (the widened PROMPT_RE matches prose like "X wants to …"), so
    // keep scanning upward for an actual dialog.
    if (options.length >= 2 && options[0].n === 1) return { title, options };
  }
  return null;
}

function promptFingerprint(p) {
  return crypto.createHash('sha1')
    .update(p.title + '|' + p.options.map(o => o.n + o.label).join('|'))
    .digest('hex').slice(0, 12);
}

// ── AskUserQuestion (shared; each front-end renders + answers its own way) ─────
// Like the permission box, the question dialog is drawn in the terminal — but unlike it,
// the questions ride in the JSONL tool_use input, so front-ends render from the
// transcript (no pane scraping) and answer by injecting the option number.
function askQuestions(input) {
  const qs = (input && Array.isArray(input.questions)) ? input.questions : [];
  return qs.map(q => ({
    header: String((q && q.header) || ''),
    question: String((q && q.question) || ''),
    multiSelect: !!(q && q.multiSelect),
    options: (Array.isArray(q && q.options) ? q.options : []).map((o, i) => ({
      n: i + 1,
      label: typeof o === 'string' ? o : String((o && o.label) || ''),
      description: (o && o.description) ? String(o.description) : '',
    })),
  }));
}

// The AskUserQuestion tool_use whose dialog is open right now, or null. Open means the
// transcript's LAST entry is the assistant line carrying the tool_use: answering appends
// its tool_result, and an interrupt appends a user line, so any later entry closes it.
function openAskEntry(history) {
  const last = history[history.length - 1];
  if (!last || last.role !== 'assistant') return null;
  const arr = (last.message && Array.isArray(last.message.content)) ? last.message.content : [];
  const asks = arr.filter(b => b.type === 'tool_use' && b.name === 'AskUserQuestion');
  return asks.length ? asks[asks.length - 1] : null;
}

// ── Custom "//" commands (shared primitives) ──────────────────────────────────
// A command maps a name (invoked as "//name [args]") to a spec:
//   { "run": "ls -CF", "kind": "console" }   kind ∈ console|markdown|source|html
//   run may contain "$ARGS" (the raw arg string) and "$1".."$9".
// A few names are handled specially by callers (help/pwd/cd/clear/sh/usage/aws-*).
const BUILTIN_COMMANDS = {
  help:  { kind: 'markdown', builtin: 'help' },
  pwd:   { kind: 'console',  builtin: 'pwd' },
  cd:    { kind: 'console',  builtin: 'cd' },
  clear: { kind: 'console',  builtin: 'clear' },
  ls:    { run: 'ls -CF',    kind: 'console' },
  ll:    { run: 'ls -alF',   kind: 'console' },
  cat:   { run: 'cat $ARGS', kind: 'source' },
  // Renders instead of prints: the file is a document, so it goes into a frame of its
  // own rather than being syntax-highlighted as text. //cat still shows the source.
  ihtml: { run: 'cat $ARGS', kind: 'html' },
  sh:    { kind: 'console',  builtin: 'sh' },
  usage: { kind: 'markdown', builtin: 'usage' },
};

// User commands come from the "commands" object in CLAUDE_DIR/ccbb-config.json, re-read
// each call so edits take effect without a restart.
function loadCommands() {
  const cfg = readConfig();
  const user = (cfg && typeof cfg.commands === 'object' && cfg.commands) || {};
  return { ...BUILTIN_COMMANDS, ...user };
}

function truncTitle(s) {
  s = String(s || '').replace(/\s+/g, ' ').trim();
  return s.length > 60 ? s.slice(0, 59) + '…' : s;
}

// Substitute $ARGS and $1..$9 into a command template. args is the raw string.
function expandRun(run, args) {
  const parts = args.trim().length ? args.trim().split(/\s+/) : [];
  let out = run.replace(/\$ARGS\b/g, args.trim());
  out = out.replace(/\$([1-9])\b/g, (_, i) => parts[i - 1] || '');
  return out;
}

function looksLikeDiff(s) {
  return /^(diff --git |--- |\+\+\+ |@@ )/m.test(s) && /^[+-]/m.test(s);
}

function langForFile(name) {
  const ext = path.extname(name || '').slice(1).toLowerCase();
  const map = { js:'javascript', ts:'typescript', tsx:'typescript', jsx:'javascript', py:'python',
    rb:'ruby', go:'go', rs:'rust', c:'c', h:'c', cpp:'cpp', java:'java', sh:'bash', bash:'bash',
    json:'json', html:'html', css:'css', md:'markdown', yml:'yaml', yaml:'yaml', toml:'toml',
    sql:'sql', diff:'diff', patch:'diff' };
  return map[ext] || '';
}

// ── AWS SSO helpers (shared semantics across front-ends) ──────────────────────
function awsWhoami(cli, profile) {
  const args = ['sts', 'get-caller-identity'];
  if (profile) args.push('--profile', profile);
  const r = spawnSync(cli, args, { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 });
  const raw = ((r.stdout || '') + (r.stderr || '')).trim();
  const m = raw.match(/"UserId":\s*"([^"]+)"/);
  if (m) return { loggedIn: true, userId: m[1], raw };
  return { loggedIn: false, userId: null, raw };
}
function awsIdText(cli, profile) {
  const w = awsWhoami(cli, profile);
  return w.loggedIn ? `${w.userId} logged in.\n${w.raw}` : `not logged in\n${w.raw}`;
}
// ── Session listing (shared by `ls` and `web`) ───────────────────────────────
// Scope a cached all-time stats object to one period (day/week/month) using its byPeriod
// breakdown — same shape the row builder reads, so no per-session re-read.
function periodView(st, kind, key) {
  const b = (((st.byPeriod || {})[kind]) || {})[key] || null;
  const emptyCats = { input: { tokens: 0, cost: 0 }, cacheRead: { tokens: 0, cost: 0 },
    cacheWrite: { tokens: 0, cost: 0 }, cacheMiss: { tokens: 0, cost: 0 }, output: { tokens: 0, cost: 0 } };
  return {
    title: st.title, startedAt: st.startedAt, lastActivity: st.lastActivity,
    hasUsage: st.hasUsage, context: st.context, contextMax: st.contextMax,
    cacheTtl: st.cacheTtl, lastAssistantAt: st.lastAssistantAt,
    cost: b ? b.cost : 0, totalTokens: b ? b.tokens : 0,
    turns: b ? b.turns : 0, subTurns: b ? b.subTurns : 0,
    categories: b ? b.categories : emptyCats,
    models: b ? b.models : [],
  };
}

// A running mux session's title in a list row. The transcript's title wins — it is the agent's, and the mux only reads it back at
// turn ends — except where the disk row has none of its own: a title that is only the
// registry's derived name (ccbb-a5), or one a -n name the mux has not yet written over.
// In both the page already shows the mux's title, and the list must match it.
function muxTitle(disk, r) {
  if (disk.title && !disk.titleDerived && !r.titlePending) return disk.title;
  return r.title || disk.title;
}

// One list row from a session's stats, plus its live-registry record when it has one.
function sessionRow(sessionId, projectPath, stats, rec) {
  const cat = stats.categories;
  return {
    sessionId,
    title: stats.title || (rec ? rec.name : '') || '',
    // Claude's registry name when the transcript has no title: derived (ccbb-a5) unless
    // set by hand. A mux row's own title outranks it (mergeMuxRows).
    ...(!stats.title && rec && rec.name && rec.nameSource !== 'user' ? { titleDerived: true } : {}),
    live: !!rec,
    liveStatus: rec ? rec.status : null,
    liveStatusAt: rec ? rec.statusUpdatedAt : null,
    projectPath,
    startedAt: stats.startedAt || (rec && rec.startedAt ? new Date(rec.startedAt).toISOString() : null),
    lastActivity: stats.lastActivity || null,
    totalCost: stats.cost,
    totalTokens: stats.totalTokens,
    turns: stats.turns,
    subTurns: stats.subTurns,
    context: stats.context,
    contextMax: stats.contextMax,
    cacheTtl: stats.cacheTtl || null,
    lastAssistantAt: stats.lastAssistantAt || null,
    inputTokens: cat.input.tokens,
    cacheReadTokens: cat.cacheRead.tokens,
    cacheCreationTokens: cat.cacheWrite.tokens,
    cacheMissTokens: cat.cacheMiss.tokens,
    outputTokens: cat.output.tokens,
    inputCost: cat.input.cost,
    cacheReadCost: cat.cacheRead.cost,
    cacheCreationCost: cat.cacheWrite.cost,
    outputCost: cat.output.cost,
    modelBreakdowns: stats.models
      .filter(m => m.tokens > 0)
      .map(m => ({ modelName: m.model, cost: m.cost, tokens: m.tokens })),
  };
}

// One row per top-level session file, plus every live session the registry knows about —
// a session that has only just started has no transcript yet, so the files alone would
// miss it. Skips sessions with no billable usage in scope (all-time, or the selected
// period) unless includeEmpty is set; a live session is never skipped, since a zero-cost
// row is exactly what a session you're about to talk to looks like.
// periodFilter (optional) scopes each session's cost/tokens to one day/week/month.
function getSessions(periodFilter, includeEmpty) {
  maybeRefreshPricing();
  sessionPathIndex(true);
  const liveRecs = liveSessionRecords();
  const sessions = [];
  const seen = new Set();
  let totalCost = 0, totalTokens = 0;
  for (const filePath of sessionJsonlPaths()) {
    const sessionId = path.basename(filePath, '.jsonl');
    const slug = path.basename(path.dirname(filePath));
    seen.add(sessionId);
    const rec = liveRecs.get(sessionId) || null;
    const stats = periodFilter
      ? periodView(getSessionStats(sessionId, { mainPath: filePath }), periodFilter.period, periodFilter.key)
      : getSessionStats(sessionId, { mainPath: filePath });
    if (!stats.totalTokens && !includeEmpty && !rec) continue;
    totalCost += stats.cost;
    totalTokens += stats.totalTokens;
    sessions.push(sessionRow(sessionId, (rec && rec.cwd) || slug.replace(/^-+/, '').replace(/-/g, '/'), stats, rec));
  }
  // Live sessions with no transcript on disk yet: zero usage, everything else from the
  // registry. They cost nothing, so the totals stay correct under any period filter.
  for (const [sessionId, rec] of liveRecs) {
    if (seen.has(sessionId)) continue;
    seen.add(sessionId);
    const all = getSessionStats(sessionId, {});
    const stats = periodFilter ? periodView(all, periodFilter.period, periodFilter.key) : all;
    sessions.push(sessionRow(sessionId, rec.cwd, stats, rec));
  }
  pruneStatsCache(seen);
  saveStatsCache();
  return { sessions, totals: { totalCost, totalTokens } };
}

// ── Cost summary (all sessions, by provider & model, overall + monthly) ───────
function newBucket() {
  return {
    cost: 0, tokens: 0, turns: 0, subTurns: 0,
    // Response time and the output tokens produced in it, over main-transcript messages
    // only (see sessionContribution). Summed, not averaged, so buckets stay mergeable:
    // the avg and the tok/s rate are derived at render time.
    respMs: 0, respCount: 0, respOut: 0,
    categories: {
      input:      { tokens: 0, cost: 0 },
      cacheRead:  { tokens: 0, cost: 0 },
      cacheWrite: { tokens: 0, cost: 0 },
      cacheMiss:  { tokens: 0, cost: 0 },
      output:     { tokens: 0, cost: 0 },
    },
  };
}
function addToBucket(b, m) {
  b.cost += m.cost; b.tokens += m.tokens;
  b.turns += 1; if (m.sub) b.subTurns += 1;
  if (m.respMs != null) { b.respMs += m.respMs; b.respCount += 1; b.respOut += m.out; }
  b.categories.input.tokens      += m.inp;     b.categories.input.cost      += m.cInp;
  b.categories.cacheRead.tokens  += m.cr;      b.categories.cacheRead.cost  += m.cCr;
  b.categories.cacheWrite.tokens += m.cw;      b.categories.cacheWrite.cost += m.cCw;
  b.categories.cacheMiss.tokens  += m.missTok; b.categories.cacheMiss.cost  += m.missCost;
  b.categories.output.tokens     += m.out;     b.categories.output.cost     += m.cOut;
}
function addBucketInto(d, s) {
  d.cost += s.cost; d.tokens += s.tokens; d.turns += s.turns; d.subTurns += s.subTurns;
  d.respMs += s.respMs || 0; d.respCount += s.respCount || 0; d.respOut += s.respOut || 0;
  for (const k of Object.keys(s.categories)) {
    d.categories[k].tokens += s.categories[k].tokens;
    d.categories[k].cost   += s.categories[k].cost;
  }
}
function mergeScope(dst, src) {
  addBucketInto(dst.all, src.all);
  for (const p of Object.keys(src.byProvider)) addBucketInto(dst.byProvider[p] || (dst.byProvider[p] = newBucket()), src.byProvider[p]);
  for (const m of Object.keys(src.byModel))    addBucketInto(dst.byModel[m]    || (dst.byModel[m]    = newBucket()), src.byModel[m]);
}
function newScope() { return { all: newBucket(), byProvider: {}, byModel: {} }; }
// One session's contribution to the cost summary: `overall` (all-time) plus per-day/week/
// month scope buckets. Cache-miss uses the session's first billable message.
function sessionContribution(usagePaths) {
  const overall = newScope();
  const byPeriod = { day: {}, week: {}, month: {} };
  const seen = new Set();
  const slug = (scope, key) => { if (!scope[key]) scope[key] = newBucket(); return scope[key]; };
  const addScope = (sc, m, prov, model) => { addToBucket(sc.all, m); addToBucket(slug(sc.byProvider, prov), m); addToBucket(slug(sc.byModel, model), m); };
  const mainPath = usagePaths[0];
  const firstSeen = {};
  let lastUserTs = null;
  for (const fp of usagePaths) {
    const isSub = fp !== mainPath;
    let entries;
    try { entries = readJsonl(fp); } catch { continue; }
    const fin = finalResponses(entries);
    for (const d of entries) {
      // Anchor for response time: the last user entry (prompt or tool_result) before an
      // assistant message. Main transcript only — subagent turns are billed but their
      // timings aren't part of the session's measured response. Mirrors computeSessionStats.
      if (!isSub && d.type === 'user' && d.timestamp) {
        const t = Date.parse(d.timestamp);
        if (!isNaN(t)) lastUserTs = t;
      }
      if (d.type !== 'assistant' || !d.message || !d.message.usage) continue;
      const dkey = d.message.id ? d.message.id + '|' + (d.requestId || '') : null;
      if (dkey && seen.has(dkey)) continue;
      if (dkey) seen.add(dkey);
      const f = dkey && fin.get(dkey);
      const u = (f && f.usage) || d.message.usage;
      const endTs = (f && f.endTs) || d.timestamp;
      const inp = u.input_tokens || 0, out = u.output_tokens || 0;
      const cr = u.cache_read_input_tokens || 0, cw = u.cache_creation_input_tokens || 0;
      const prov = providerOf(d.message.id, d.message.model);
      const p = priceForModel(d.message.model, prov);
      const cc = u.cache_creation || null;
      const cw5 = cc ? (cc.ephemeral_5m_input_tokens || 0) : cw;
      const cw1 = cc ? (cc.ephemeral_1h_input_tokens || 0) : 0;
      const cInp = inp * p.input / 1e6, cOut = out * p.output / 1e6;
      const cCr = cr * p.cacheRead / 1e6;
      const cCw = (cw5 * p.cacheWrite5m + cw1 * p.cacheWrite1h) / 1e6;
      const isFirst = !firstSeen[fp];
      firstSeen[fp] = true;
      const miss = (cr === 0 && !isFirst);
      // null (not 0) when unmeasurable, so addToBucket can tell "no sample" from "0ms".
      let respMs = null;
      if (!isSub && endTs && lastUserTs != null) {
        const r = Date.parse(endTs) - lastUserTs;
        if (r >= 0) respMs = r;
      }
      const m = {
        inp, out, cr, cw, cInp, cOut, cCr, cCw, sub: isSub ? 1 : 0,
        missTok: miss ? cw : 0, missCost: miss ? cCw : 0,
        tokens: inp + out + cr + cw, cost: cInp + cOut + cCr + cCw,
        respMs,
      };
      const model = d.message.model || 'unknown';
      addScope(overall, m, prov, model);
      for (const kind of ['day', 'week', 'month']) {
        const pk = periodKey(d.timestamp, kind);
        if (!pk) continue;
        addScope(byPeriod[kind][pk] || (byPeriod[kind][pk] = newScope()), m, prov, model);
      }
    }
  }
  return { overall, byPeriod };
}

// periodFilter (optional): { period, key } — when set, only in-period messages count
// toward `overall`. `months` is always built for the web scope selector.
function getCostSummary(periodFilter) {
  const overall = newScope();
  const months = {};
  for (const filePath of sessionJsonlPaths()) {
    const sid = path.basename(filePath, '.jsonl');
    const full = getSessionSummary(sid, filePath, up => sessionContribution(up));
    const ov = periodFilter ? (full.byPeriod[periodFilter.period] || {})[periodFilter.key] : full.overall;
    if (ov) mergeScope(overall, ov);
    for (const mk of Object.keys(full.byPeriod.month)) mergeScope(months[mk] || (months[mk] = newScope()), full.byPeriod.month[mk]);
  }
  saveStatsCache();
  return { overall, months };
}

// ── Exports ────────────────────────────────────────────────────────────────
function codexWindows(limits) {
  const windows = {};
  if (!limits) return windows;
  for (const key of ['primary', 'secondary']) {
    const w = limits[key];
    if (!w || !Number.isFinite(w.usedPercent)) continue;
    const name = w.windowDurationMins === 300 ? 'fiveHour' : w.windowDurationMins === 10080 ? 'sevenDay' : null;
    if (!name) continue;
    const reset = Number.isFinite(w.resetsAt) ? new Date(w.resetsAt * 1000) : null;
    windows[name] = { pct: w.usedPercent, resetsAt: reset && Number.isFinite(reset.getTime()) ? reset.toISOString() : null };
  }
  return windows;
}
// Claude's own rate_limit_event (stream-json) carries the plan windows on every turn as
// utilization 0..1. The only source on a session run with ANTHROPIC_AUTH_TOKEN: Claude
// Code then neither caches cachedUsageUtilization nor leaves OAuth creds ccbb can read.
function claudeWindows(info) {
  const windows = {}, u = info && info.unifiedWindows;
  if (!u) return windows;
  for (const [key, name] of [['five_hour', 'fiveHour'], ['seven_day', 'sevenDay']]) {
    const w = u[key];
    if (!w || !Number.isFinite(w.utilization)) continue;
    const reset = Number.isFinite(w.resetsAt) ? new Date(w.resetsAt * 1000) : null;
    windows[name] = { pct: w.utilization * 100, resetsAt: reset && Number.isFinite(reset.getTime()) ? reset.toISOString() : null };
  }
  return windows;
}

// A GFM table the model wrote with every row on one line — "| a | b | |---|---| | 1 | 2 |",
// rows joined by "| |" — which marked shows as a paragraph of pipes. The separator row
// gives the column count, so the line splits back into rows only when it divides evenly;
// anything else, and anything inside a fence, is left as written. Runs in the page too
// (marked's preprocess hook, via SHARED_JS), so it stays self-contained.
function unjoinTables(src) {
  const dash = /^\s*:?-+:?\s*$/;
  let fence = null;
  return String(src == null ? '' : src).split('\n').map(line => {
    const t = line.trim();
    const f = /^(`{3,}|~{3,})/.exec(t);
    if (f) { if (!fence) fence = t[0]; else if (t[0] === fence) fence = null; return line; }
    if (fence || t[0] !== '|' || t[t.length - 1] !== '|' || !/\|\s*\|\s*:?-+/.test(t)) return line;
    const cells = t.replace(/\\\|/g, '\0').slice(1, -1).split('|');
    const n = cells.findIndex(c => dash.test(c)) - 1;
    if (n < 1 || cells[n].trim()) return line;
    const rows = [];
    for (let i = 0; i < cells.length; i += n + 1) {
      if (i + n > cells.length || (i + n < cells.length && cells[i + n].trim())) return line;
      rows.push(cells.slice(i, i + n));
    }
    if (rows.length < 2 || !rows[1].every(c => dash.test(c))) return line;
    return rows.map(r => '|' + r.join('|') + '|').join('\n').replace(/\0/g, '\\|');
  }).join('\n');
}

module.exports = {
  muxTitle, sessionRow, forEachLine, readJsonl,
  codexWindows, claudeWindows, unjoinTables,
  CLAUDE_DIR, CONFIG_FILE, CACHE_FILE, readConfig,
  // multi-server
  serverIdentity, peerList, peerByName, peerToken, readToken, configUnreadable, publicHost, isPublicRequest, addLocalHost,
  // pricing
  PRICING, priceTable: PRICE_TABLE, priceForModel, providerOf, contextMaxFor,
  loadTable, priceForModelIn, tableSig, normalizeId, convertLiteLLM,
  maybeRefreshPricing, updatePricingNow, LITELLM_URL, LIVE_FILE, MAX_AGE_MS, fileAgeMs,
  // discovery + stats
  periodKey, sessionJsonlPaths, sessionPathIndex, findSessionJsonl,
  collectJsonl, sessionUsagePaths, computeSessionStats, getSessionStats, getSessionSummary,
  loadStatsCache, saveStatsCache, sessionSig, pruneStatsCache,
  // listing + cost summary
  getSessions, sessionContribution, getCostSummary,
  // subscription usage windows
  getSubscription, subscriptionAccount, maybeRefreshUsage, noteSessionWindows, USAGE_FILE,
  // liveness + mutation
  pidAlive, sessionLiveness, liveSessionIds, liveSessionRecords, livePidsForSession, renameSession,
  // tmux + transcript
  tmux, paneForSession, paneForPids, panesForLiveSessions, isCcbbGroupSession, injectToPane,
  transcriptEntry, getSessionCwd, getSessionHistory, getSessionHistoryWindow, getSessionToolResult,
  // windowed transcripts
  parseWindow, windowMessages, sliceMessages, messageToolResult, liteMessage,
  getSubagentHistory, getSessionInfo, sessionProc,
  startTail, stopTail, watchSessionChanges,
  // permission parsing
  PROMPT_RE, OPTION_RE, capturePane, parsePrompt, promptFingerprint,
  // AskUserQuestion
  askQuestions, openAskEntry,
  // commands + aws
  BUILTIN_COMMANDS, loadCommands, truncTitle, expandRun, looksLikeDiff, langForFile,
  awsWhoami, awsIdText,
};

// CLI: `node ccbb-common.js --update-pricing` (used by maybeRefreshPricing's child).
if (require.main === module && process.argv[2] === '--update-pricing') {
  updatePricingNow()
    .then(o => { console.error(`ccbb pricing: wrote ${Object.keys(o.byId).length} models → ${LIVE_FILE}`); process.exit(0); })
    .catch(e => { console.error('ccbb pricing update failed: ' + e.message); process.exit(1); });
}
