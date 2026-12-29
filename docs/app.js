"use strict";
/* DS Teammate Scout — web version.
 *
 * Faithful port of ds_scout.py (the desktop app): same parsers, colors,
 * verdict, lanes, score, ban list, history, and alert rules. Differences
 * are only where the browser forces them:
 *  - storage is localStorage instead of JSON files;
 *  - network goes through a CORS proxy (sc2arcade/ds-rating send no CORS
 *    headers) — the project's own Cloudflare Worker by default, public
 *    proxies as fallbacks, user-configurable in Settings;
 *  - no SC2 client API (auto-clear / in-game roster): a web page can't
 *    reach localhost:6119. Screen OCR instead uses getDisplayMedia +
 *    Tesseract.js (lazy CDN load), processed locally in the browser.
 * Pure logic is exported for the node test harness when available.
 */

// ---------------------------------------------------------------- constants
const CACHE_TTL = 12 * 3600;        // positive lookups cached 12h (seconds)
const NEGATIVE_CACHE_TTL = 10 * 60; // "not on ds-rating" only 10 min: a
                                    // transient failure must not stick 12h
const LOOKUP_ERROR_RETRY_SECONDS = 15; // roster retry delay after an error
const ARCADE_CACHE_TTL = 24 * 3600; // sc2arcade DS games cached 24h
const DSR_MIN_INTERVAL = 0.2;       // min seconds between ds-rating starts
const ARCADE_MIN_INTERVAL = 0.5;    // polite spacing for sc2arcade profiles
const NEW_DS_GAMES_MAX = 50;        // under this = "new" flag
const LOBBY_POLL_SECONDS = 2;
const LOBBY_POLL_MAX_SECONDS = 10;  // backoff cap when the feed errors
const HISTORY_MAX_PLAYERS = 2000;
const RECENT_WIN_SAMPLE = 20;
const EARLY_GAS_SAMPLE = 15;
const EARLY_GAS_CONCURRENCY = 4;    // game-log fetches in flight max
const HABIT_CACHE_TTL = 7 * 24 * 3600; // leave/early-gas habits:
                                    // days, not hours (seconds)        // recent games sampled for gas timing
const EARLY_GAS_WINDOW_SECONDS = 60;
const EARLY_GAS_MIN_GAMES = 2;      // flag only if >1 sampled game
const LEAVE_RISK_MIN_RATE = 10;     // % of games left (ds-rating profile)
const AFK_RISK_MIN_RATE = 3;        // % of games AFK (ds-rating profile)
const LEAVE_RISK_MIN_GAMES = 50;    // don't flag tiny samples
const ENRICHMENT_VERSION = 2;       // bump: old cache lacks gas/leave data
// Josh's replay-derived direct-matchup baselines (Protoss, Dec 2026):
// historical record vs the race directly across from him, shown as a
// baseline only — not a prediction for any single lobby.
const DIRECT_MATCHUP_BASELINES = {
  terran: { wins: 51, losses: 7 },
  protoss: { wins: 36, losses: 8 },
  zerg: { wins: 35, losses: 11 },
};
const DIRECT_OPP_WEIGHT = 2;        // direct opponent counts double
const DEFAULT_REGION_ID = 1;        // 1 = Americas/NA on sc2arcade
const SELF_DS_NAME = "You";         // fallback; derived from BattleTag in UI
const TEAMS_UNKNOWN_LABEL = "In game — teams unknown"; // parity with desktop
const LANE_WIN_DIFF = 500;
const LANE_DIFF_CAP = 1500.0;
const SWAP_MIN_DIFF_GAIN = 250.0;
const RATING_GREEN_MIN = 4500;
const RATING_YELLOW_MIN = 3000;
const ALERT_PATTERNS = {            // kind -> [[freq Hz, duration ms], ...]
  banned: [[1320, 180], [1320, 180]],
  red: [[660, 250]],
};
// CORS proxies tried in order when the setting is "auto": the project's
// own Cloudflare Worker first (allowlisted to sc2arcade.com +
// ds-rating.com), then a direct fetch (the empty prefix; works if the
// sites ever send CORS headers), then public proxies as fallbacks —
// those come and go / add API keys. A user-set proxy in Settings
// overrides this chain entirely.
const AUTO_PROXIES = [
  "https://ds-scout-proxy.ace-scouts.workers.dev/?url=",
  "",
  "https://api.allorigins.win/raw?url=",
  "https://api.codetabs.com/v1/proxy?quest=",
  // corsproxy.io dropped Dec 23 2026: returns HTTP 401 without an
  // API key, and as last in chain its 401 masked the real error.
];

// ---------------------------------------------------------------- utilities
function stripClan(name) {
  // '<CLAN> You' -> 'You'; 'You#1234' -> 'You'.
  return String(name || "").replace(/<[^>]*>\s*/g, "").trim()
    .split("#")[0].trim();
}
function parseClan(name) {
  const m = /^\s*<([^>]*)>/.exec(name || "");
  return m ? m[1] : null;
}
function selfNameFromBattletag(battletag) {
  return stripClan(battletag || "") || SELF_DS_NAME;
}
function cacheEntryFresh(entry, nowSeconds) {
  // Positive results live CACHE_TTL; negative ("not on ds-rating")
  // results only NEGATIVE_CACHE_TTL, so a wrong negative self-heals
  // in minutes. Error results are never fresh (and never stored):
  // a network/proxy failure is not evidence a player is unrated.
  if (!entry || typeof entry !== "object" || entry.error) return false;
  // Positive entries from before the gas/leave enrichment existed
  // lack those fields; treat as stale so they re-enrich once.
  if (entry.found && (entry._enrich_v || 0) < ENRICHMENT_VERSION) {
    return false;
  }
  const now = nowSeconds ?? Date.now() / 1000;
  const ttl = entry.found ? CACHE_TTL : NEGATIVE_CACHE_TTL;
  return now - (entry._ts || 0) < ttl;
}
function isSearchResponse(text) {
  // True only for a real ds-rating search payload. A proxy error page
  // or error JSON must fail validation so the proxy chain moves on
  // (and the failure is an error, never a cached "not found").
  try {
    const data = JSON.parse(text);
    return Boolean(data) && Array.isArray(data.players);
  } catch { return false; }
}
function isMe(name, battletag) {
  // Exact tag match, or same name part with a different number: the feed's
  // number can differ from the Battle.net tag, so name-part equality counts.
  if (!name || !battletag) return false;
  if (name.trim().toLowerCase() === battletag.trim().toLowerCase()) return true;
  return stripClan(name).toLowerCase() === stripClan(battletag).toLowerCase();
}
function decodeEntities(text) {
  const named = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'",
                  nbsp: " " };
  return String(text).replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (whole, body) => {
    if (body[0] === "#") {
      const code = body[1] === "x" || body[1] === "X"
        ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : whole;
    }
    return body in named ? named[body] : whole;
  });
}
function htmlToText(pageHtml) {
  // Same pipeline as the Python parsers: drop script/style, strip tags,
  // unescape entities, collapse whitespace.
  let text = String(pageHtml || "")
    .replace(/<script.*?<\/script>/gis, " ")
    .replace(/<style.*?<\/style>/gis, " ");
  text = decodeEntities(text.replace(/<[^>]+>/g, " "));
  return text.replace(/\s+/g, " ");
}
function pct(value) {
  // '72.2%' / 72.2 -> 72.2; anything unparseable -> null.
  const n = parseFloat(String(value).replace(/%$/, ""));
  return Number.isFinite(n) ? n : null;
}
function fmtInt(n) { return Math.round(n).toLocaleString("en-US"); }
function fmtSigned(n) { return (n >= 0 ? "+" : "−") + fmtInt(Math.abs(n)); }
function escapeHtml(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}
function configBool(config, key, def = true) {
  const value = (config && key in config) ? config[key] : def;
  if (typeof value === "string") {
    return !["false", "off", "no", "0", ""].includes(value.trim().toLowerCase());
  }
  return Boolean(value);
}

// ---------------------------------------------------------------- ban list
/* Manual ban list, same semantics as the desktop app: id-first matching
 * (rename/clan change can't evade), then clan-stripped name; a same-name
 * player whose known id differs is NOT flagged; name-only entries learn
 * the id once a lookup resolves them unambiguously. Storage is injected:
 * {load() -> {banned:[...]}, save(data)}. */
class BanList {
  constructor(storage) {
    this.storage = storage;
    const data = storage.load() || {};
    this.entries = (data.banned || []).filter(
      (e) => e && typeof e === "object" && e.key);
  }
  _save() { this.storage.save({ banned: this.entries }); }
  match(rawName = null, playerId = null) {
    const pid = (playerId !== null && playerId !== undefined && playerId !== "")
      ? String(playerId) : null;
    const key = rawName ? stripClan(rawName).toLowerCase() : null;
    if (pid) {
      for (const e of this.entries) {
        if (e.id && String(e.id) === pid) return e;
      }
    }
    if (key) {
      for (const e of this.entries) {
        if (e.key !== key) continue;
        if (pid && e.id && String(e.id) !== pid) continue;
        return e;
      }
    }
    return null;
  }
  isBanned(rawName = null, playerId = null) {
    return this.match(rawName, playerId) !== null;
  }
  add(rawName, playerId = null, display = null) {
    const pid = (playerId !== null && playerId !== undefined && playerId !== "")
      ? String(playerId) : null;
    const name = String(display || rawName || "").trim();
    const key = stripClan(rawName || display).toLowerCase();
    if (!key && !pid) return null;
    const existing = this.match(rawName, pid);
    let entry;
    if (existing !== null) {
      entry = existing;
      if (pid && !entry.id) entry.id = pid;
      if (name) entry.name = name;
    } else {
      const d = new Date();
      const pad = (n) => String(n).padStart(2, "0");
      entry = { name: name || key, key, id: pid,
                added: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-` +
                       `${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}` };
      this.entries.push(entry);
    }
    this._save();
    return { ...entry };
  }
  remove(rawName = null, playerId = null, entry = null) {
    const target = entry !== null ? entry : this.match(rawName, playerId);
    if (target === null) return false;
    const i = this.entries.findIndex((e) => e === target ||
      (e.key === target.key && String(e.id) === String(target.id)));
    if (i < 0) return false;
    this.entries.splice(i, 1);
    this._save();
    return true;
  }
  learnId(rawName, playerId, display = null) {
    if (!playerId) return;
    const key = stripClan(rawName).toLowerCase();
    for (const e of this.entries) {
      if (e.key === key && !e.id) {
        e.id = String(playerId);
        if (display) e.name = display;
        this._save();
        return;
      }
    }
  }
  listEntries() { return this.entries.map((e) => ({ ...e })); }
}

// ---------------------------------------------------------------- history
/* 'Played with before' log, same semantics as the desktop app: keyed by
 * sc2arcade handle when available else name; name-keyed entries migrate to
 * the handle key; each lobby session counts once per player; display shows
 * PRIOR encounters only. Storage injected like BanList. */
class PlayerHistory {
  constructor(storage, maxPlayers = HISTORY_MAX_PLAYERS) {
    this.storage = storage;
    this.maxPlayers = maxPlayers;
    const data = storage.load() || {};
    this.players = (data && typeof data === "object" && data.players) || {};
    this._lastSession = (data && data.last_session) || null;
  }
  static keyFor(rawName, handle = null) {
    return handle || ("name:" + stripClan(rawName).toLowerCase());
  }
  _save() {
    this.storage.save({ players: this.players,
                        last_session: this._lastSession });
  }
  _prune() {
    const keys = Object.keys(this.players);
    if (keys.length <= this.maxPlayers) return;
    const ranked = keys.sort((a, b) => {
      const ea = this.players[a], eb = this.players[b];
      const byDate = String(eb.last_seen || "").localeCompare(
        String(ea.last_seen || ""));
      return byDate || ((eb.seen || 0) - (ea.seen || 0));
    });
    this.players = Object.fromEntries(
      ranked.slice(0, this.maxPlayers).map((k) => [k, this.players[k]]));
  }
  recordLobby(namedTeams, sessionId, battletag = null, when = null) {
    if (!sessionId) return [];
    const day = when || new Date().toISOString().slice(0, 10);
    const counted = [];
    if (!this._lastSession || this._lastSession.id !== sessionId) {
      this._lastSession = { id: sessionId, keys: [] };
    }
    const done = new Set(this._lastSession.keys);
    for (const [label, items] of Object.entries(namedTeams || {})) {
      for (const item of items) {
        let raw, handle = null;
        if (Array.isArray(item)) { raw = item[0]; handle = item[1] || null; }
        else raw = item;
        if (battletag && isMe(raw, battletag)) continue;
        const key = PlayerHistory.keyFor(raw, handle);
        if (done.has(key)) continue;
        if (handle && !(key in this.players)) {
          const nameKey = PlayerHistory.keyFor(raw);
          if (nameKey in this.players) {
            this.players[key] = this.players[nameKey];
            delete this.players[nameKey];
            if (done.has(nameKey)) {
              done.delete(nameKey); done.add(key); continue;
            }
          }
        }
        let entry = this.players[key];
        if (!entry) {
          entry = { name: stripClan(raw), handle, seen: 0, teammate: 0,
                    opponent: 0, first_seen: day, last_seen: null };
          this.players[key] = entry;
        }
        entry.seen_before = entry.seen || 0;
        entry.last_seen_before = entry.last_seen ?? null;
        entry.seen = (entry.seen || 0) + 1;
        entry.name = stripClan(raw);
        if (handle) entry.handle = handle;
        entry.last_seen = day;
        entry.last_session = sessionId;
        if (label === "Your team") entry.teammate = (entry.teammate || 0) + 1;
        else if (label === "Opponents") entry.opponent = (entry.opponent || 0) + 1;
        done.add(key);
        counted.push(raw);
      }
    }
    this._lastSession.keys = [...done].sort();
    this._prune();
    this._save();
    return counted;
  }
  lookup(rawName, handle = null) {
    let entry = this.players[PlayerHistory.keyFor(rawName, handle)];
    if (!entry && handle) entry = this.players[PlayerHistory.keyFor(rawName)];
    return entry ? { ...entry } : null;
  }
  flagFor(rawName, handle = null, sessionId = null) {
    const entry = this.lookup(rawName, handle);
    if (!entry) return null;
    let count, last;
    if (sessionId && entry.last_session === sessionId) {
      count = entry.seen_before || 0;
      last = entry.last_seen_before;
    } else {
      count = entry.seen || 0;
      last = entry.last_seen;
    }
    if (!count) return null;
    let text = `seen ${count}×`;
    if (last) {
      const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(last);
      if (m) {
        const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun",
                        "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
        text += ` (last ${months[Number(m[2]) - 1]} ${Number(m[3])})`;
      }
    }
    return text;
  }
}

// ---------------------------------------------------------------- sc2arcade
function parseHandle(handle) {
  // '1-S2-1-123456' -> [region, realm, profile_id] strings, or null.
  const m = /^(\d+)-S2-(\d+)-(\d+)$/.exec(String(handle || "").trim());
  return m ? [m[1], m[2], m[3]] : null;
}
function arcadeProfileUrl(handle) {
  const parts = parseHandle(handle);
  if (!parts) return null;
  return `https://sc2arcade.com/profile/${parts[0]}/${parts[1]}/${parts[2]}/most-played`;
}
function parseMostPlayedHtml(pageHtml) {
  // Direct Strike games from a sc2arcade most-played page. Exact map name
  // only; 0 when DS absent but list reaches 0-game maps; null = unknown.
  const text = htmlToText(pageHtml);
  const entries = [...text.matchAll(/(\d+)\. (.+?) (\d+) games/g)]
    .map((m) => [m[2].trim(), parseInt(m[3], 10)]);
  if (!entries.length) return null;
  for (const [name, count] of entries) {
    if (name === "Direct Strike") return count;
  }
  if (entries[entries.length - 1][1] === 0) return 0;
  return null;
}

// ---------------------------------------------------------------- ds-rating
function normalizeSearchResults(data) {
  // Missing players list = error response, not "player not found".
  if (!data || !Array.isArray(data.players)) {
    throw new Error("unexpected ds-rating search response");
  }
  const out = [];
  for (const p of data.players) {
    out.push({
      id: String(p.id),
      name: p.player_name || "",
      region: String(p.region || "").toLowerCase(),
      rating: p.rating ? parseInt(p.rating, 10) : null,
      position: p.position || "",
      games: /^\d+$/.test(String(p.games ?? ""))
        ? parseInt(p.games, 10) : null,
      winrate: p.winrate || "",
      played_last: p.played_last || "",
      hours: p.played_duration_hours || "",
    });
  }
  return out;
}
function rankCandidates(candidates, wantedName, clan = null) {
  // Prefer exact name, NA region, matching clan, rated, more games.
  const score = (c) => {
    let s = 0;
    if (stripClan(c.name).toLowerCase() === wantedName.toLowerCase()) s += 100;
    if (c.region === "na") s += 40;
    if (clan && (parseClan(c.name) || "").toLowerCase() === clan.toLowerCase()) s += 60;
    if (c.rating !== null && c.rating !== undefined) s += 10;
    s += Math.min((c.games || 0) / 1000.0, 10);
    return s;
  };
  return [...candidates].sort((a, b) => score(b) - score(a));
}
function recentWinStats(changesSigned) {
  // Sign encodes result: '+' (incl. '+0') win, '-' (incl. '-0') loss.
  // '...' rows (not yet rated) skipped. Returns dict or null.
  const rated = changesSigned.filter((c) =>
    c === "+" || c === "-" || /^[+-]\d+$/.test(c));
  const sample = rated.slice(0, RECENT_WIN_SAMPLE);
  if (!sample.length) return null;
  const wins = sample.filter((c) => c.startsWith("+")).length;
  return { recent_wins: wins, recent_games: sample.length,
           recent_win_pct: Math.round(100.0 * wins / sample.length) };
}
function parseGamesHtml(pageHtml) {
  const text = htmlToText(pageHtml);
  const changes = [...text.matchAll(
    /\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} (?:\d+|\.\.\.) ([+-]\d+|\.\.\.)/g)]
    .map((m) => m[1]);
  return recentWinStats(changes) || {};
}
function parseGameIdsHtml(pageHtml, limit = EARLY_GAS_SAMPLE) {
  // Recent game ids from a /player/{id}/games page, newest first,
  // deduped. Only /game/{id} links count.
  const ids = [];
  const seen = new Set();
  for (const m of String(pageHtml || "").matchAll(/href="\/game\/(\d+)"/g)) {
    if (!seen.has(m[1])) { seen.add(m[1]); ids.push(m[1]); }
    if (ids.length >= limit) break;
  }
  return ids;
}
function parseGameLogEarlyGas(pageHtml, playerId, playerName) {
  // Count this player's gas events at <=60s in one ds-rating game
  // page. Returns the count, or null when the player can't be
  // identified on the page (that game then counts for nothing —
  // never guessed). Identification is by ds-rating player id link
  // (exact), falling back to clan-stripped actor name in the log.
  const html = String(pageHtml || "");
  const wantedId = playerId === null || playerId === undefined
    ? null : String(playerId);
  const wantedName = stripClan(playerName || "").toLowerCase();
  let identified = wantedId !== null &&
    html.includes(`href="/player/${wantedId}"`);
  let earlyGas = 0;
  for (const row of html.split(/<tr[\s>]/i).slice(1)) {
    const text = htmlToText(row.split(/<\/tr>/i)[0]).trim();
    const m = /^(\d+):(\d{2}) gas \d+ [+-]?\d+ (.+)$/.exec(text);
    if (!m) continue;
    const seconds = parseInt(m[1], 10) * 60 + parseInt(m[2], 10);
    const actor = m[3].trim();
    const idMatch = /href="\/player\/(\d+)"/.exec(row);
    const actorId = idMatch ? idMatch[1] : null;
    const isPlayer = (wantedId !== null && actorId === wantedId) ||
      (actorId === null && wantedName &&
       stripClan(actor).toLowerCase() === wantedName);
    if (isPlayer) {
      identified = true;
      if (seconds <= EARLY_GAS_WINDOW_SECONDS) earlyGas++;
    }
  }
  return identified ? earlyGas : null;
}
async function mapWithConcurrency(items, limit, fn) {
  // Bounded fan-out: enrichment must never flood ds-rating or
  // compete with the fast verdict path.
  const out = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  }
  await Promise.all(Array.from(
    { length: Math.min(limit, items.length) }, worker));
  return out;
}
function habitCacheFresh(entry, nowSec = Date.now() / 1000) {
  return Boolean(entry && entry._habit_ts &&
    nowSec - entry._habit_ts < HABIT_CACHE_TTL &&
    entry.early_gas_sampled_games !== undefined);
}
function earlyDoubleGasStats(perGameCounts) {
  // perGameCounts: early-gas count per sampled game, null = game
  // not counted (unidentified/failed). Flag threshold is applied
  // by playerFlags: strictly more than one double-gas game.
  const sampled = perGameCounts.filter((c) => c !== null &&
    c !== undefined);
  return {
    early_double_gas_games:
      sampled.filter((c) => c >= 2).length,
    early_gas_sampled_games: sampled.length,
  };
}
function parseProfileHtml(pageHtml) {
  const text = htmlToText(pageHtml);
  const info = {};
  let m = /Rating (\d+) (#\d+)/.exec(text);
  if (m) { info.rating = parseInt(m[1], 10); info.position = m[2]; }
  m = /Games (\d+) Winrate ([\d.]+%)/.exec(text);
  if (m) { info.games = parseInt(m[1], 10); info.winrate = m[2]; }
  m = /Commanders stats commander games winrate apm tier gas duration ([A-Za-z]+) (\d+) ([\d.]+%)/.exec(text);
  if (m) { info.main_commander = m[1]; info.main_games = parseInt(m[2], 10); }
  const changes = [...text.matchAll(
    /\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} ([+-]\d+)/g)]
    .map((x) => parseInt(x[1], 10));
  if (changes.length) info.recent_changes = changes.slice(0, 5);
  // "other leaves 50 (2.5%) afk 0" / "afk 7 (4.7%)" — leave/AFK
  // history for the teammate leave-risk flag. Absent = unknown.
  m = /other leaves (\d+) \(([\d.]+)%\) afk (\d+)(?: \(([\d.]+)%\))?/
    .exec(text);
  if (m) {
    info.leaves = parseInt(m[1], 10);
    info.leave_rate = parseFloat(m[2]);
    info.afk = parseInt(m[3], 10);
    info.afk_rate = m[4] !== undefined ? parseFloat(m[4]) : 0;
  }
  m = /region (\w+)/.exec(text);
  if (m) info.region = m[1];
  return info;
}
function mergeEnrichment(result, profile, games, gasStats = null) {
  // Search data wins where present; profile fills gaps + main/form;
  // games page adds Recent W%; gasStats adds early double-gas counts
  // (null = unknown, fields stay absent so no flag is shown).
  // Returns new dict, stage='full'.
  const merged = { ...result };
  for (const [k, v] of Object.entries(profile || {})) {
    if (merged[k] === null || merged[k] === undefined || merged[k] === "") {
      merged[k] = v;
    }
  }
  if (profile !== null && profile !== undefined) {
    merged.main_commander = profile.main_commander ?? null;
    merged.recent_changes = profile.recent_changes ?? null;
    merged.leaves = profile.leaves ?? null;
    merged.leave_rate = profile.leave_rate ?? null;
    merged.afk = profile.afk ?? null;
    merged.afk_rate = profile.afk_rate ?? null;
  }
  Object.assign(merged, games || {});
  if (gasStats) Object.assign(merged, gasStats);
  merged._enrich_v = ENRICHMENT_VERSION;
  merged.stage = "full";
  return merged;
}

// ---------------------------------------------------------------- lobby feed
function findMyLobby(items, battletag, regionId = DEFAULT_REGION_ID) {
  // Exact tag match wins; name-part fallback so a tag-number mismatch can
  // never silently hide your lobby.
  const tag = battletag.trim().toLowerCase();
  const namePart = stripClan(battletag).toLowerCase();
  let fallback = null;
  for (const item of items || []) {
    if (regionId && item.regionId !== regionId) continue;
    if (!String((item.map || {}).name || "").toLowerCase()
        .includes("direct strike")) continue;
    const slots = ((item.roster || {}).slots) || [];
    const names = slots.map((s) => (s.player || {}).name || "");
    if (names.some((n) => n.toLowerCase() === tag)) return item;
    if (fallback === null && names.some(
        (n) => n && stripClan(n).toLowerCase() === namePart)) {
      fallback = item;
    }
  }
  return fallback;
}
function lobbyRoster(item) {
  // {team_number: [[battleTag name, handle], ...]}, each team sorted by
  // lobby slot number. Slot order within a team is the lane order:
  // teammate i is across from opponent i (direct cross).
  const teams = {};
  const slots = [...(((item.roster || {}).slots) || [])]
    .sort((a, b) => (a.slot || 0) - (b.slot || 0));
  for (const s of slots) {
    if (s.kind === "human" && s.player) {
      const t = s.team ?? 0;
      (teams[t] = teams[t] || []).push([s.player.name, s.player.handle || null]);
    }
  }
  return teams;
}
function namedLobbyTeams(lobby, battletag) {
  // {"Your team": [[name, handle]...], "Opponents": [...]} — your team is
  // whichever roster team contains your tag.
  const teams = lobbyRoster(lobby);
  let myTeamNo = null;
  for (const [t, ns] of Object.entries(teams)) {
    if (ns.some(([n]) => isMe(n, battletag))) { myTeamNo = t; break; }
  }
  const named = {};
  for (const t of Object.keys(teams).sort()) {
    const label = t === myTeamNo ? "Your team" : "Opponents";
    named[label] = (named[label] || []).concat(teams[t]);
  }
  const ordered = {};
  for (const label of ["Your team", "Opponents"]) {
    if (label in named) ordered[label] = named[label];
  }
  return ordered;
}
function parseFeedTimestamp(value) {
  // ISO-8601 feed timestamp -> epoch ms, or null. Plain epoch numbers
  // (seconds or ms) also accepted; junk/missing -> null.
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value < 1e12 ? value * 1000 : value;
  }
  if (typeof value !== "string" || !value.trim()) return null;
  const ms = Date.parse(value.trim());
  return Number.isFinite(ms) ? ms : null;
}
function feedObservedAt(payload, regionId = DEFAULT_REGION_ID) {
  // Snapshot time (epoch ms) for the configured region: sc2arcade's
  // own clients poll Battle.net on a ~30-50s cycle, so the feed is
  // routinely tens of seconds old. Prefers regions[<id>].observedAt
  // (regions refresh independently), falls back to top-level.
  if (!payload || typeof payload !== "object") return null;
  if (regionId && payload.regions && typeof payload.regions === "object") {
    const entry = payload.regions[String(regionId)] ??
      payload.regions[regionId];
    if (entry && typeof entry === "object") {
      const stamp = parseFeedTimestamp(entry.observedAt);
      if (stamp !== null) return stamp;
    }
  }
  return parseFeedTimestamp(payload.observedAt);
}
function formatFeedAge(observedMs, nowMs = Date.now()) {
  // 'feed 40s old' / 'feed 2m 05s old', or null when unknown.
  // Clock skew (observedAt slightly in the future) clamps to 0s.
  if (observedMs === null || observedMs === undefined) return null;
  const age = Math.max(0, Math.floor((nowMs - observedMs) / 1000));
  if (age < 60) return `feed ${age}s old`;
  return `feed ${Math.floor(age / 60)}m ` +
    `${String(age % 60).padStart(2, "0")}s old`;
}
class FeedPollScheduler {
  /* Align idle polling to sc2arcade's refresh cycle. Their snapshot
   * (observedAt) only advances every ~30-50s; between refreshes the
   * feed content is identical, so polling every 2s while no lobby is
   * found is pure waste — and a lobby created just after their
   * snapshot can't appear until the next one anyway.
   * Design (mirrors desktop):
   * - Learn the period from deltas between successive distinct
   *   observedAt values (EMA, clamped 10-90s; a delta that looks like
   *   a multiple of the estimate — we slept through a refresh — is
   *   divided back down).
   * - In a lobby: keep the normal 2s cadence (roster filling is
   *   time-critical and each poll may catch their refresh).
   * - No lobby + known period: sleep until predicted refresh
   *   (observedAt + period + epsilon), capped, since nothing can
   *   change before then. Overdue refresh -> back to 2s until it
   *   advances.
   * - No estimate yet / no timestamps: normal 2s cadence.
   * Manual scans always fetch immediately. Request rate never
   * exceeds the old 2s polling; idle drops to ~1 poll per cycle.
   * Times are epoch seconds. */
  static MIN_PERIOD = 10;
  static MAX_PERIOD = 90;
  static EPSILON = 1;        // land just after their snapshot
  static MAX_IDLE_WAIT = 60; // safety cap vs a bad period estimate
  constructor(baseDelay = LOBBY_POLL_SECONDS) {
    this.baseDelay = baseDelay;
    this.lastObservedAt = null;
    this.period = null;
  }
  observe(observedAt) {
    if (observedAt === null || observedAt === undefined) return;
    if (this.lastObservedAt !== null && observedAt > this.lastObservedAt) {
      let delta = observedAt - this.lastObservedAt;
      if (this.period && delta > 1.6 * this.period) {
        delta = delta / Math.max(1, Math.round(delta / this.period));
      }
      if (delta >= 3 && delta <= 180) {
        delta = Math.min(FeedPollScheduler.MAX_PERIOD,
                         Math.max(FeedPollScheduler.MIN_PERIOD, delta));
        this.period = this.period === null
          ? delta : 0.5 * this.period + 0.5 * delta;
      }
    }
    if (this.lastObservedAt === null || observedAt > this.lastObservedAt) {
      this.lastObservedAt = observedAt;
    }
  }
  nextDelay(now, inLobby = false) {
    if (inLobby || this.period === null || this.lastObservedAt === null) {
      return this.baseDelay;
    }
    const predicted = this.lastObservedAt + this.period +
      FeedPollScheduler.EPSILON;
    const wait = predicted - now;
    if (wait <= 0) return this.baseDelay; // overdue: cycle slipped
    return Math.min(Math.max(wait, 1), FeedPollScheduler.MAX_IDLE_WAIT);
  }
}
function scanLobbyResult(items, battletag, regionId = DEFAULT_REGION_ID,
                         feedPayload = null) {
  // One lobby-feed scan result from already-fetched feed items.
  const lobby = findMyLobby(items, battletag, regionId);
  const feed_observed_at = feedObservedAt(feedPayload, regionId);
  if (!lobby) {
    return { found: false, named_teams: null, roster_key: null,
             player_count: 0, map_name: null, lobby_id: null,
             seats_taken: null, seats_capacity: null,
             feed_observed_at };
  }
  const teams = lobbyRoster(lobby);
  const seats = lobby.seats || {};
  return { found: true,
           named_teams: namedLobbyTeams(lobby, battletag),
           roster_key: JSON.stringify(teams),
           player_count: Object.values(teams)
             .reduce((n, ns) => n + ns.length, 0),
           map_name: (lobby.map || {}).name || null,
           lobby_id: lobby.id || lobby.lobbyId || null,
           seats_taken: seats.taken ?? null,
           seats_capacity: seats.capacity ?? null,
           feed_observed_at };
}
function scanStatusText(result, battletag, when = null) {
  if (when === null) when = new Date().toLocaleTimeString("en-US");
  if (result.found) {
    const seats = result.seats_taken !== null && result.seats_taken !== undefined
      ? `, ${result.seats_taken}/${result.seats_capacity}` : "";
    return `Scanned ${when} — lobby found ` +
      `(${result.map_name || "Direct Strike"}${seats}, ` +
      `${result.player_count} players).`;
  }
  return `Scanned ${when} — no public lobby with ${battletag} right now.`;
}
function scanStatusLine(on, lastSummary = null, feedAge = null) {
  const state = on
    ? `● Auto-scanning ON (every ${LOBBY_POLL_SECONDS}s)`
    : "○ Auto-scanning OFF (manual scan still works)";
  const line = `${state} · ${lastSummary || "no scan yet"}`;
  return feedAge ? `${line} · ${feedAge}` : line;
}
function clearStatusText(scanningOn) {
  return scanningOn
    ? "Cleared — scanning on, will repopulate on next poll."
    : "Cleared.";
}

// ---------------------------------------------------------------- feed-tag finder
/* The number sc2arcade lists for a player (their "feed tag") can differ
 * from their Battle.net BattleTag number, and newcomers sharing the web
 * version often don't know it. The finder searches the open-lobbies feed
 * by bare player name and lists the exact feed tag(s) currently sitting
 * in Direct Strike lobbies, so the user can click theirs. */
const REGION_NAMES = { 1: "Americas", 2: "Europe", 3: "Asia" };
function regionName(regionId) {
  return REGION_NAMES[regionId] || `Region ${regionId ?? "?"}`;
}
function finderQueryName(input) {
  // '<CLAN> YourName#1234' / 'YourName#1234' / ' YourName ' -> 'YourName'.
  return stripClan(input || "");
}
function findFeedTagMatches(items, query, preferredRegionId = DEFAULT_REGION_ID) {
  // Every Direct Strike lobby player whose name matches the query
  // (exact name part, case- and clan-tag-insensitive), across all
  // regions. Each match: {tag, name, handle, regionId, region, lobbyId,
  // playerCount, others, isHost, seatsTaken, seatsCapacity, context}.
  // Preferred region first, then fuller lobbies, then tag.
  const wanted = finderQueryName(query).toLowerCase();
  if (!wanted) return [];
  const byKey = new Map();
  for (const item of items || []) {
    if (!String((item.map || {}).name || "").toLowerCase()
        .includes("direct strike")) continue;
    const slots = (((item.roster || {}).slots) || [])
      .filter((s) => s.kind === "human" && s.player && s.player.name);
    const host = item.host || {};
    for (const s of slots) {
      const rawName = s.player.name;
      if (stripClan(rawName).toLowerCase() !== wanted) continue;
      const handle = s.player.handle || null;
      const num = /#(\d+)\s*$/.exec(rawName.trim());
      const tag = stripClan(rawName) + (num ? `#${num[1]}` : "");
      const regionId = item.regionId ?? null;
      const others = slots.length - 1;
      const isHost = Boolean(
        (handle && host.handle && handle === host.handle) ||
        (host.name && host.name.toLowerCase() === rawName.toLowerCase()));
      const seats = item.seats || {};
      const parts = [];
      if (isHost) parts.push("host");
      if (others <= 0) parts.push("alone in a lobby");
      else if (others === 1) parts.push("in a lobby with 1 other");
      else parts.push(`in a lobby with ${others} others`);
      if (seats.taken !== null && seats.taken !== undefined &&
          seats.capacity) {
        parts.push(`${seats.taken}/${seats.capacity} seats`);
      }
      const match = {
        tag, name: stripClan(rawName), handle, regionId,
        region: regionName(regionId),
        lobbyId: item.id || item.lobbyId || null,
        playerCount: slots.length, others, isHost,
        seatsTaken: seats.taken ?? null,
        seatsCapacity: seats.capacity ?? null,
        context: parts.join(" · "),
      };
      // Same player can appear in a stale + a fresh lobby entry; keep
      // the fuller lobby's context.
      const key = handle || `${tag.toLowerCase()}@${regionId}`;
      const prev = byKey.get(key);
      if (!prev || match.playerCount > prev.playerCount) {
        byKey.set(key, match);
      }
    }
  }
  return [...byKey.values()].sort((a, b) =>
    ((b.regionId === preferredRegionId) - (a.regionId === preferredRegionId)) ||
    (b.playerCount - a.playerCount) ||
    a.tag.localeCompare(b.tag));
}

// ---------------------------------------------------------- screen scan
const SCREEN_PICKER_TIMEOUT_MS = 60000; // picker never settles -> reset
function screenCaptureErrorText(e) {
  // User-facing text for a getDisplayMedia rejection. Browsers report
  // BOTH user-cancel and permission/policy denial as NotAllowedError
  // (AbortError in some), so the two can't be told apart reliably —
  // never claim "cancelled" as fact; show the error name/message and
  // cover both cases. Always returns something visible.
  const name = (e && e.name) || "Error";
  const message = (e && e.message) || String(e || "unknown error");
  if (name === "NotAllowedError" || name === "AbortError") {
    return `📷 Screen picker closed without sharing (${name}: ` +
      `${message}). If you didn't cancel it, check this site's ` +
      "screen-capture permission in your browser and try again — " +
      "or paste/drop a lobby screenshot onto this page instead.";
  }
  if (name === "NotFoundError" || name === "OverconstrainedError") {
    return `📷 No capturable screen/window found (${name}: ` +
      `${message}). Paste/drop a lobby screenshot instead, or use ` +
      "manual names.";
  }
  if (name === "NotReadableError") {
    return `📷 Screen capture was blocked (${name}: ${message}) — ` +
      "another app may be holding the display. Try again, or " +
      "paste/drop a lobby screenshot instead.";
  }
  return `📷 Screen capture failed (${name}: ${message}). ` +
    "Paste/drop a lobby screenshot instead, or use manual names.";
}

// ---------------------------------------------------------- screen watch
/* Persistent watch mode: pick the StarCraft II window once, keep the
 * stream alive, and re-OCR only when the picture actually changes.
 * Browsers deliberately cannot preselect a window in the share picker
 * (that choice is the user's, by platform design) — the constraints
 * below only steer the picker's defaults: window surfaces preferred,
 * this tab excluded (no feedback loop), no "share this tab instead"
 * prompt, no system audio. */
const WATCH_FRAME_INTERVAL_MS = 1000; // min gap between change checks
const WATCH_FORCE_OCR_MS = 30000;     // re-OCR anyway this often, in
                                      // case change detection missed
const WATCH_SIGNATURE_W = 160;        // downscaled signature size
const WATCH_SIGNATURE_H = 90;
const WATCH_CHANGE_RATIO = 0.001;     // >0.1% of samples strongly
                                      // changed = worth an OCR
const WATCH_SHRINK_CONFIRM_READS = 2; // shrink confirms once (Dec 24) // identical weaker reads needed
                                      // before a roster may shrink /
                                      // lose an established name
const WATCH_PENDING_FORCE_OCR_MS = 2000; // re-OCR cadence while a
                                      // weaker read awaits confirmation
const WATCH_CLEAR_LAG_MS = 60000;     // roster kept, marked stale,
                                      // this long after lobby gone
                                      // (lobby-hopping review window)
const WATCH_GUARD_STALE_MS = 120000;  // established roster expires
                                      // with no confirming read this
                                      // long (never stale-forever)
const WATCH_OCR_STALL_MS = 25000;     // a watch OCR pass running
                                      // longer than this is hung
                                      // (live passes run ~0.5s; first
                                      // worker load is the slow case
                                      // and still lands well under)
/* OCR bounding boxes: TWO boxes, one per team panel, OCR'd
 * separately — box identity IS the team assignment, re-derived on
 * every read (players can switch teams; the host controls lobby
 * composition). Only the panels are OCR'd, never the whole frame:
 * menu tabs, Settings (right), Premium Content, and bottom buttons
 * are name-shaped chrome OCR reads as players (Dec 22, 2026).
 * Defaults calibrated from Josh's exact 3840x2160 full-screen shot
 * (Dec 23, 2026): Team 1 panel x 0.044-0.537, y 0.130-0.352;
 * Team 2 x 0.044-0.537, y 0.360-0.582; Settings starts x 0.549.
 * Defaults add a small margin; right edge 0.545 stays just left of
 * Settings. Slot order inside a box = lane order. Fractions, not
 * pixels. null regions = full frame (explicit user choice only,
 * team split then falls back to reading Team headers). Drag-adjust
 * persists. Tweak DEFAULT_OCR_REGIONS to recalibrate. */
const DEFAULT_OCR_REGIONS = [
  { x: 0.035, y: 0.120, w: 0.510, h: 0.242 },  // Team 1 panel
  { x: 0.035, y: 0.350, w: 0.510, h: 0.242 },  // Team 2 panel
];
const OCR_REGION_MIN = 0.03; // smallest usable box edge (fraction)
function normalizeOcrRegion(region) {
  // -> {x,y,w,h} fractions clamped inside the frame, or null for
  // full-frame / invalid input. A box covering (nearly) everything
  // is full frame, represented as null.
  if (!region || typeof region !== "object") return null;
  const nums = [region.x, region.y, region.w, region.h].map(Number);
  if (nums.some((n) => !Number.isFinite(n))) return null;
  let [x, y, w, h] = nums;
  x = Math.min(Math.max(x, 0), 1 - OCR_REGION_MIN);
  y = Math.min(Math.max(y, 0), 1 - OCR_REGION_MIN);
  w = Math.min(Math.max(w, OCR_REGION_MIN), 1 - x);
  h = Math.min(Math.max(h, OCR_REGION_MIN), 1 - y);
  if (x <= 0.001 && y <= 0.001 && w >= 0.998 && h >= 0.998) return null;
  const round = (n) => Math.round(n * 10000) / 10000;
  return { x: round(x), y: round(y), w: round(w), h: round(h) };
}
function ocrRegionPixels(region, width, height) {
  // Fractions -> source pixel rect {sx,sy,sw,sh}; null region (or an
  // invalid one) = the full frame. Null only on bad frame dims.
  width = Math.floor(Number(width));
  height = Math.floor(Number(height));
  if (!Number.isFinite(width) || !Number.isFinite(height) ||
      width < 1 || height < 1) return null;
  const r = normalizeOcrRegion(region);
  if (!r) return { sx: 0, sy: 0, sw: width, sh: height };
  const sx = Math.min(width - 1, Math.floor(r.x * width));
  const sy = Math.min(height - 1, Math.floor(r.y * height));
  const right = Math.min(width, Math.max(sx + 1,
                                         Math.ceil((r.x + r.w) * width - 1e-9)));
  const bottom = Math.min(height, Math.max(sy + 1,
                                           Math.ceil((r.y + r.h) * height - 1e-9)));
  return { sx, sy, sw: right - sx, sh: bottom - sy };
}
function ocrRegionFromDrag(a, b) {
  // Two drag corners in frame fractions (any order) -> region/null.
  if (!a || !b) return null;
  const clamp01 = (n) => Math.min(1, Math.max(0, Number(n)));
  const x1 = clamp01(a.x), y1 = clamp01(a.y);
  const x2 = clamp01(b.x), y2 = clamp01(b.y);
  if ([x1, y1, x2, y2].some((n) => !Number.isFinite(n))) return null;
  return normalizeOcrRegion({
    x: Math.min(x1, x2), y: Math.min(y1, y2),
    w: Math.abs(x2 - x1), h: Math.abs(y2 - y1),
  });
}
function ocrRegionEquals(a, b) {
  const ra = normalizeOcrRegion(a);
  const rb = normalizeOcrRegion(b);
  if (!ra || !rb) return ra === rb;
  return ra.x === rb.x && ra.y === rb.y && ra.w === rb.w && ra.h === rb.h;
}
function ocrRegionLabel(region) {
  const r = normalizeOcrRegion(region);
  if (!r) return "OCR box: full frame (menu/settings text can read " +
                 "as players — the default lobby box is safer)";
  const pct = (n) => `${Math.round(n * 100)}%`;
  const kind = "custom box";
  return `OCR box: ${kind} — left ${pct(r.x)}–${pct(r.x + r.w)}, ` +
         `top ${pct(r.y)}–${pct(r.y + r.h)} of the frame`;
}
function normalizeOcrRegions(regions) {
  // [team1, team2] boxes, or null = full frame / invalid.
  if (!Array.isArray(regions) || regions.length !== 2) return null;
  const out = regions.map(normalizeOcrRegion);
  return out.every(Boolean) ? out : null;
}
function ocrRegionsEqual(a, b) {
  const ra = normalizeOcrRegions(a);
  const rb = normalizeOcrRegions(b);
  if (!ra || !rb) return ra === rb;
  return ra.every((r, i) => ocrRegionEquals(r, rb[i]));
}
function ocrRegionsLabel(regions) {
  const rs = normalizeOcrRegions(regions);
  if (!rs) return "OCR boxes: full frame (menu/settings text can " +
                  "read as players — the default team boxes are safer)";
  const kind = ocrRegionsEqual(rs, DEFAULT_OCR_REGIONS)
    ? "default team boxes" : "custom team boxes";
  const pct = (n) => `${Math.round(n * 100)}%`;
  const one = (r) => `left ${pct(r.x)}–${pct(r.x + r.w)}, ` +
                     `top ${pct(r.y)}–${pct(r.y + r.h)}`;
  return `OCR boxes: ${kind} — Team 1 ${one(rs[0])}; ` +
         `Team 2 ${one(rs[1])} of the frame`;
}
/* Per-slot OCR (research recs 1-4, Dec 24 2026; A/B on Josh's
 * 4K lobby shot + 1080p simulation): OCR each slot's name line
 * alone, PSM 7, dictionary DAWGs off, words gated at confidence
 * >=60. A/B: old box PSM11 missed Jonas entirely; per-slot raw
 * read Jonas(Host) 87 + EMPTY 94-96 at 4K. At 1080p raw name
 * confidence fell to 13; upscale-to-~110px + border restored 90.
 * Race dropdown excluded: including it collapsed name conf to 0.
 * Clan second line excluded; bare name is the lookup key.
 * Dec 27 live retest overturned the color choice: the frame is
 * downscaled 3840->1920 before cropping, and at that scale the
 * COLOR crop read "Gi:21" for Jonas(Host) while the same crop
 * in GRAYSCALE read "Jonas(Host):92" (EMPTY 95 either way).
 * The Dec 24 "grayscale hurts" result was at full 4K and does
 * not survive the downscale; cyan-on-navy chroma is what
 * tesseract chokes on. Preprocess is grayscale + upscale +
 * black border now (see ocrGrayscaleRgba). */
const OCR_WORD_MIN_CONFIDENCE = 60;
const OCR_WORD_RESCUE_CONFIDENCE = 35; // live video frames read
                                      // weaker than screenshots;
                                      // rescue best words when the
                                      // 60 gate empties a crop
const OCR_SLOT_PSM = "7";
const OCR_FULL_PSM = "11";
const OCR_DAWG_CONFIG = { load_system_dawg: "0",
                          load_freq_dawg: "0" };
function slotCropRegions(boxRegion) {
  // 3 name-line crops inside one team box, frame fractions.
  // Geometry from the 4K shot: header ~17% of box height, slot
  // bands 27.5% each, name column 9%-72% of box width (portrait
  // left, race dropdown right both excluded). Crop is a full band
  // tall starting slightly high: live window capture can offset
  // fractions (title bar / letterbox) and the original 62% crop
  // missed names entirely on Josh's live screen Dec 24 while the
  // exact screenshot read 6/6. Full height matters at the bottom
  // too (Dec 25): a clanless name sits vertically centered in
  // its row (glyph bottom ~62% of the band) while name+clan sits
  // high, so the 78% crop ending at 69% of the band clipped
  // short clanless names ("Ares" dropped, 5/6 read). Clan line
  // enters the crop; parser strips it. Crop still ends above
  // the next band, so no next-slot name can merge in.
  const r = normalizeOcrRegion(boxRegion);
  if (!r) return null;
  return [0, 1, 2].map((slot) => ({
    x: r.x + r.w * 0.09,
    y: r.y + r.h * (0.145 + slot * 0.275),
    w: r.w * 0.63,
    h: r.h * 0.275,
  }));
}
function ocrWordsFromData(data, minConfidence) {
  // Flatten tesseract.js blocks output to confident words only.
  const min = minConfidence === undefined
    ? OCR_WORD_MIN_CONFIDENCE : minConfidence;
  const words = [];
  for (const block of (data && data.blocks) || []) {
    for (const para of block.paragraphs || []) {
      for (const line of para.lines || []) {
        for (const word of line.words || []) {
          if (word && word.text &&
              Number(word.confidence) >= min) {
            words.push({ text: word.text,
                         confidence: Number(word.confidence),
                         bbox: word.bbox || null });
          }
        }
      }
    }
  }
  return words;
}
const OCR_NON_CANDIDATE_WORDS = new Set([
  "team", "direct", "strike", "terran", "zerg", "protoss",
  "random", "host", "pending", "race", "lobby", "public",
  "private", "make", "waiting", "observer", "player",
]);
function ocrTextHasCandidate(text) {
  // Does this OCR text hold a plausible player name (>=4 chars,
  // clan tags and chrome don't count) or EMPTY/A.I. occupancy
  // evidence? Decides whether the confidence rescue may run.
  for (const raw of String(text || "").split(/\s+/)) {
    const tok = raw.replace(/^[^A-Za-z<]+|[^A-Za-z0-9_>]+$/g, "");
    if (!tok || /^<[^>]*>$/.test(tok)) continue; // clan tag alone
    const bare = tok.replace(/\(.*$/, "").replace(/^<[^>]*>/, "");
    if (/^(empty|a\.?i\.?|computer)$/i.test(bare)) return true;
    if (/^[A-Za-z][A-Za-z0-9_]{3,}$/.test(bare) &&
        !OCR_NON_CANDIDATE_WORDS.has(bare.toLowerCase())) {
      return true;
    }
  }
  return false;
}
function ocrTextFromData(data) {
  // Confident words, line structure preserved when blocks exist;
  // plain text fallback for engines without blocks output.
  if (data && Array.isArray(data.blocks) && data.blocks.length) {
    const build = (min) => {
      const lines = [];
      for (const block of data.blocks) {
        for (const para of block.paragraphs || []) {
          for (const line of para.lines || []) {
            const kept = (line.words || []).filter((w) => w && w.text &&
              Number(w.confidence) >= min);
            if (kept.length) lines.push(kept.map((w) => w.text).join(" "));
          }
        }
      }
      return lines.join("\n");
    };
    // Confidence rescue: when the 60 gate leaves no candidate
    // name (live video compression reads weaker than
    // screenshots), yield the best words >=35; parser/guard
    // structural checks reject garbage. Candidate-aware since
    // Dec 25: rescue used to require build(60) to be empty, so
    // one high-confidence clan/chrome word in the crop
    // suppressed rescue of a 35-59 name ("Ares" dropped). When
    // build(60) already holds a candidate, no rescue — a weak
    // second word (yahoolian:42 beside Jonas:87) stays out.
    const strong = build(OCR_WORD_MIN_CONFIDENCE);
    if (ocrTextHasCandidate(strong)) return strong;
    return build(OCR_WORD_RESCUE_CONFIDENCE) || strong;
  }
  return (data && data.text) || "";
}
function ocrUpscaleFactor(height) {
  // Upscale small name lines to ~110px tall (1080p A/B winner),
  // never downscale, cap 3x.
  const h = Number(height) || 0;
  if (h <= 0 || h >= 100) return 1;
  return Math.min(3, Math.ceil(110 / h));
}
function ocrGrayscaleRgba(rgba) {
  // In-place RGBA -> grayscale (BT.601 luma, alpha untouched).
  // Dec 27: color crops at the live 1920-wide frame scale read
  // garbage ("Gi:21" for Jonas(Host)); grayscale read 92.
  for (let i = 0; i + 3 < rgba.length; i += 4) {
    const lum = (rgba[i] * 299 + rgba[i + 1] * 587 +
                 rgba[i + 2] * 114) / 1000;
    rgba[i] = rgba[i + 1] = rgba[i + 2] = lum;
  }
  return rgba;
}
function signaturesChanged(a, b) {
  // Per-box change detection: a = [sig,...] now, b = at last OCR.
  // Any box changed (or shape mismatch) = re-OCR that box.
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
    return (a || []).map(() => true);
  }
  return a.map((sig, i) => frameChanged(sig, b[i]));
}
function displayMediaConstraints() {
  return {
    video: { displaySurface: "window", frameRate: { ideal: 5, max: 10 } },
    audio: false,
    selfBrowserSurface: "exclude",
    surfaceSwitching: "exclude",
    systemAudio: "exclude",
    monitorTypeSurfaces: "include",
  };
}
function frameSignature(rgba, width, height) {
  // Cheap fingerprint of a frame: per-pixel luminance quantized to
  // 0-31. Input is an RGBA array (canvas ImageData.data) already
  // downscaled to signature size by the caller. Null on bad input.
  if (!rgba || !width || !height || rgba.length < width * height * 4) {
    return null;
  }
  const samples = new Array(width * height);
  for (let i = 0; i < width * height; i++) {
    const o = i * 4;
    const lum = (rgba[o] * 299 + rgba[o + 1] * 587 +
                 rgba[o + 2] * 114) / 1000;
    samples[i] = Math.min(31, Math.floor(lum / 8));
  }
  return { width, height, samples };
}
function frameChangeRatio(a, b) {
  // Fraction of samples whose quantized luminance moved strongly
  // (>3 steps ≈ 24/255). Incompatible/missing signatures count as
  // fully changed, so the caller OCRs rather than trusting nothing.
  if (!a || !b || a.width !== b.width || a.height !== b.height ||
      a.samples.length !== b.samples.length) return 1;
  let changed = 0;
  for (let i = 0; i < a.samples.length; i++) {
    if (Math.abs(a.samples[i] - b.samples[i]) > 3) changed++;
  }
  return a.samples.length ? changed / a.samples.length : 1;
}
function frameChanged(a, b, ratio = WATCH_CHANGE_RATIO) {
  // a = new signature, b = signature at last OCR. Conservative:
  // err toward OCRing (a name appearing is a small pixel change).
  return frameChangeRatio(a, b) > ratio;
}

function normalizeOcrName(name) {
  return stripClan(String(name || "")).toLowerCase()
    .replace(/[^a-z0-9]/g, "");
}
function editDistance(a, b) {
  const dp = Array.from({ length: a.length + 1 },
    (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 0; j <= b.length; j++) dp[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1,
        dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
  }
  return dp[a.length][b.length];
}
function ocrNameMatches(name, target) {
  // Exact normalized match, or one OCR character off for names of
  // 4+ chars (Jonas read as Jona5/Jonax must still be recognized
  // as self, or watch rejects the whole lobby).
  const a = normalizeOcrName(name), b = normalizeOcrName(target);
  if (!a || !b) return false;
  if (a === b) return true;
  return b.length >= 4 && Math.abs(a.length - b.length) <= 1 &&
    editDistance(a, b) <= 1;
}
function isOcrFragmentName(name, hasRace = false) {
  // Bare 3-letter token (lowercase "lon" under Killpretty Dec 23
  // 23:41; capitalized "Lia" Dec 24 01:01) with no race word and
  // no clan: clan-tag/chrome fragment, not a player, when a real
  // name shares the box. A real short name reads with its race
  // dropdown ("alm Terran"). All-caps 3-letter names survive.
  return !hasRace && !String(name || "").includes("<") &&
    /^([a-z]{3}|[A-Z][a-z]{2})$/.test(stripClan(name));
}
const OCR_CHROME_MISREADS = new Set(["teerex", "terex", "terann",
  "protossx", "randorn", "ernpty", "yahoolian"]); // yahoolian: invented in private lobby, Dec 24 01:01
function isOcrChromeFuzzy(name, hasRace = false) {
  // Race/chrome word misread as a player ("teerex", Josh Dec 23
  // 23:43, likely Terran dropdown text). Bare lowercase only; a
  // clan-tagged or race-accompanied name is a real player.
  if (hasRace || String(name || "").includes("<")) return false;
  const bare = stripClan(name);
  if (!/^[a-z]{4,}$/.test(bare)) return false;
  if (OCR_CHROME_MISREADS.has(bare)) return true;
  return ["terran", "protoss", "random", "empty", "waiting",
          "pending", "computer", "observer"].some(
    (w) => Math.abs(w.length - bare.length) <= 2 &&
           editDistance(bare, w) <= 2);
}
function ocrNameQuality(name, selfName = "") {
  // Higher = more likely a real player; used to trim excess names
  // down to slot occupancy. Self always survives.
  if (selfName && ocrNameMatches(name, selfName)) return 100;
  let q = stripClan(name).length;
  if (String(name).includes("<")) q += 5;
  if (/[A-Z]/.test(stripClan(name))) q += 3;
  if (isOcrFragmentName(name)) q -= 20;
  if (isOcrChromeFuzzy(name)) q -= 30;
  return q;
}
function trimNamesToCap(names, cap, selfName = "") {
  if (names.length <= cap) return names;
  const ranked = names.map((n, i) => [ocrNameQuality(n, selfName) - i * 2, i])
    .sort((a, b) => b[0] - a[0] || a[1] - b[1])
    .slice(0, cap).map(([, i]) => i).sort((a, b) => a - b);
  return ranked.map((i) => names[i]);
}
function slotsFromBoxText(text) {
  // Slot-based roster: exactly the box's slot rows in order, each
  // {name, state: player|empty|ai|unknown, race}. Race is the
  // dropdown word on the name row (Protoss/Terran/Zerg/Random).
  // Name changes happen within a slot; a stale name from another
  // lobby has no slot to live in.
  const slots = [];
  for (const rawLine of String(text || "").split(/\r?\n/)) {
    if (slots.length >= 6) break; // extra candidates: fragment
                                  // filter below may drop some
    let line = rawLine.trim()
      .replace(/\(\s*host\b[^)]*\)?/gi, " ")
      .replace(/\(\s*pending\.+\s*\)/gi, " ")
      .replace(/\s+/g, " ").trim();
    if (!line) continue;
    const emptyTokens = (line.match(/\bempty\b/gi) || []).length;
    if (emptyTokens) {
      // OCR may merge slot rows into one line ("Jonas(Host) <CO19>
      // EMPTY EMPTY", Josh solo-host Dec 23 2026): the name before
      // the EMPTY labels is a player slot, each EMPTY its own slot.
      const before = line.replace(/\bempty\b/gi, " ").trim();
      const names = before ? extractOcrGroups(before).flat() : [];
      if (names.length && slots.length < 6) {
        slots.push({ name: names[0], state: "player", race: null });
      }
      for (let i = 0; i < emptyTokens && slots.length < 6; i++) {
        slots.push({ name: null, state: "empty", race: null });
      }
      continue;
    }
    if (/\b(a\.?i\.?|computer)\b/i.test(line) &&
        !/^[A-Za-z][A-Za-z0-9_]{2,}\s+(protoss|terran|zerg|random)$/i
          .test(line)) {
      slots.push({ name: null, state: "ai", race: null });
      continue;
    }
    const raceMatch = /\b(protoss|terran|zerg|random)\s*$/i.exec(line);
    const race = raceMatch ? raceMatch[1].toLowerCase() : null;
    const names = extractOcrGroups(line).flat();
    if (names.length) {
      slots.push({ name: names[0], state: "player", race });
    }
    // Unparseable lines (headers, clan second lines, chrome) are
    // not slots; occupancy/partial logic covers missed names.
  }
  const hasLongName = slots.some((sl) => sl.state === "player" &&
    stripClan(sl.name).length >= 5);
  let kept = slots.filter((sl) => !(sl.state === "player" &&
    (isOcrChromeFuzzy(sl.name, Boolean(sl.race)) ||
     (hasLongName &&
      isOcrFragmentName(sl.name, Boolean(sl.race))))));
  // Slot occupancy caps players: EMPTY/A.I. slots are ground
  // truth, excess player candidates are chrome/misreads.
  const nonPlayer = kept.filter(
    (sl) => sl.state === "empty" || sl.state === "ai").length;
  const maxPlayers = Math.max(0, 3 - Math.min(3, nonPlayer));
  const playerNames = trimNamesToCap(
    kept.filter((sl) => sl.state === "player").map((sl) => sl.name),
    maxPlayers);
  const keepSet = new Set(playerNames);
  kept = kept.filter((sl) => sl.state !== "player" ||
    keepSet.has(sl.name)).slice(0, 3);
  while (kept.length < 3) {
    kept.push({ name: null, state: "unknown", race: null });
  }
  return kept;
}
function slotsFromBoxTexts(texts) {
  return [slotsFromBoxText(texts && texts[0]),
          slotsFromBoxText(texts && texts[1])];
}
function teamsFromSlots(slotTeams) {
  return slotTeams.map((slots) => slots
    .filter((s) => s.state === "player" && s.name)
    .map((s) => s.name));
}
function slotTransition(prevSlot, nextSlot) {
  // Classify one slot's change between reads.
  if (!prevSlot || prevSlot.state === "unknown") return "filled";
  if (nextSlot.state === "unknown") return "unknown";
  if (prevSlot.state === "player" && nextSlot.state === "empty") {
    return "left";
  }
  if (prevSlot.state === "empty" && nextSlot.state === "player") {
    return "joined";
  }
  if (prevSlot.state === "player" && nextSlot.state === "player") {
    return ocrNameMatches(prevSlot.name, nextSlot.name)
      ? "same" : "replaced";
  }
  return prevSlot.state === nextSlot.state ? "same" : "changed";
}
function lobbyFingerprint(teams) {
  // Order-insensitive identity of a lobby's player set.
  return (teams || []).flat()
    .map((n) => normalizeOcrName(n)).filter(Boolean)
    .sort().join(",");
}
const HOP_HISTORY_CAP = 8;
const HOP_HISTORY_EXPIRE_MS = 10 * 60 * 1000; // lobbies churn fast;
                                      // countdown auto-starts at 6/6
function recordHopHistory(history, entry, nowMs = Date.now()) {
  // Bounded, deduped by fingerprint (revisit updates in place),
  // expired entries dropped. Newest first, cap HOP_HISTORY_CAP.
  const fp = entry.fingerprint || lobbyFingerprint(entry.teams);
  const kept = (history || []).filter((h) =>
    h.fingerprint !== fp &&
    nowMs - (h.lastSeenAt || h.firstSeenAt || 0) <
      HOP_HISTORY_EXPIRE_MS);
  const prior = (history || []).find((h) => h.fingerprint === fp);
  const merged = { ...prior, ...entry, fingerprint: fp,
    firstSeenAt: prior ? prior.firstSeenAt : nowMs,
    lastSeenAt: nowMs,
    visits: (prior ? prior.visits || 1 : 0) + (entry.live ? 0 : 1) };
  if (!prior) merged.visits = 1;
  return [merged, ...kept].slice(0, HOP_HISTORY_CAP);
}
function crossCheckFeedNames(teams, feedTeams) {
  // Feed exact names confirm/correct OCR: when the feed roster
  // substantially matches the watch roster (>=3 fuzzy matches),
  // replace OCR spellings with feed spellings. Otherwise no-op.
  const feedNames = (feedTeams || []).flat()
    .map((n) => Array.isArray(n) ? n[0] : n).filter(Boolean);
  if (!feedNames.length) return { teams, corrections: 0 };
  let matches = 0;
  const corrected = (teams || []).map((team) => team.map((name) => {
    const hit = feedNames.find((f) => ocrNameMatches(name, f));
    if (hit) { matches++; return hit; }
    return name;
  }));
  if (matches < 3) return { teams, corrections: 0 };
  let corrections = 0;
  corrected.forEach((team, i) => team.forEach((name, j) => {
    if (name !== teams[i][j]) corrections++;
  }));
  return { teams: corrected, corrections };
}
function orientOcrTeams(teams, selfName) {
  // [blockA, blockB] -> [Your team, Opponents]: the block containing
  // your name is yours. If your name wasn't read, first block is
  // assumed yours (fixable in the manual box).
  const inBlock = (block) => block.some(
    (n) => ocrNameMatches(n, selfName));
  return selfName && inBlock(teams[1]) && !inBlock(teams[0])
    ? [teams[1], teams[0]] : teams;
}
function watchRosterDecision(prevKey, groups, selfName, boxTeams = false,
                             occupancy = null, slotTeams = null) {
  // What one watch-mode OCR result should do. Pure: prevKey is the
  // key of the last applied roster (null if none), groups is
  // extractOcrGroups output, selfName the user's bare name.
  //  - "apply":     roster changed; teams is [Your team, Opponents]
  //  - "unchanged": same roster as last applied; do nothing
  //  - "no-lobby":  no roster on screen (menu / in game / alone);
  //                 never wipe the displayed roster for this.
  //                 reason "self-absent": names were read but yours
  //                 wasn't among them — a menu screen, someone
  //                 else's lobby, or OCR misread your name. Not
  //                 applied, and watch releases the feed either way.
  //  - "unusable":  names read but teams can't be placed safely
  //                 (reason "oversized": a block over 3 names — a
  //                 Direct Strike team is 3, so that's chrome or a
  //                 missed split, never sliced down to fit)
  // boxTeams: groups is exactly [team1BoxNames, team2BoxNames]
  // from the two OCR boxes; an empty box is a real empty team and
  // must not collapse away. Assignment is re-derived from box
  // membership on EVERY read — a player switching teams (or Josh
  // himself switching) flips teams/orientation on the next read;
  // nothing is cached by name.
  if (boxTeams) {
    const blocks = [groups && groups[0] || [], groups && groups[1] || []];
    const names = blocks.flat().slice(0, 12);
    const self = String(selfName || "").toLowerCase();
    const hasSelf = (block) => Boolean(self) && block.some(
      (n) => ocrNameMatches(n, selfName));
    for (let i = 0; i < 2; i++) {
      const cap = occupancy && occupancy[i]
        ? occupancy[i].expected : 3;
      if (blocks[i].length > cap) {
        blocks[i] = trimNamesToCap(blocks[i], cap, selfName);
      }
    }
    if (blocks.some((b) => b.length > 3)) {
      return { action: "unusable", reason: "oversized",
               key: null, teams: null, names };
    }
    if (self && !blocks.some(hasSelf)) {
      return { action: names.length ? "no-lobby" : "no-lobby",
               reason: names.length ? "self-absent" : null,
               key: null, teams: null, names };
    }
    // Solo-host lobby (Josh, Dec 23 2026 23:32): Jonas + EMPTY
    // slots, opponent box blank, is a real 1-player lobby, not
    // no-lobby. Require EMPTY/A.I. slot evidence so a lone name
    // read off menu chrome still doesn't register.
    const selfBox = blocks.findIndex(hasSelf);
    const slotEvidence = selfBox >= 0 && (
      (occupancy && occupancy[selfBox] &&
       (occupancy[selfBox].empty > 0 || occupancy[selfBox].ai > 0)) ||
      (slotTeams && slotTeams[selfBox] && slotTeams[selfBox].some(
        (sl) => sl.state === "empty" || sl.state === "ai")));
    if (names.length < 2 &&
        !(names.length === 1 && selfBox >= 0 && slotEvidence)) {
      return { action: "no-lobby", reason: null,
               key: null, teams: null, names };
    }
    const teams = orientOcrTeams(blocks, selfName);
    const orientedSlots = slotTeams
      ? (teams[0] === blocks[1] ? [slotTeams[1], slotTeams[0]]
         : slotTeams)
      : null;
    const key = teams.map((block) => block.map(
      (n) => stripClan(n).toLowerCase()).join(",")).join("|");
    // EMPTY-slot ground truth: fewer names than expected in a box
    // = incomplete read (missed/clipped name), not a smaller team.
    // The guard holds the established roster and re-OCRs sooner;
    // identical partial reads confirm eventually (name truly
    // unreadable / slot truly occupied by an unparsed label).
    // A wholly blank box (no names, no EMPTY/A.I. labels, slots
    // unknown) carries no occupancy evidence: expected=3 there is
    // an artifact, not three missed players. Skip it; the guard
    // still confirms any genuine shrink it would imply.
    const boxEvidence = (b, i) => b.length > 0 ||
      (occupancy[i] && (occupancy[i].empty > 0 ||
                        occupancy[i].ai > 0)) ||
      (slotTeams && slotTeams[i] && slotTeams[i].some(
        (sl) => sl.state !== "unknown"));
    if (occupancy && key !== prevKey && blocks.some(
        (b, i) => occupancy[i] && boxEvidence(b, i) &&
                  b.length < occupancy[i].expected)) {
      return { action: "partial", reason: "incomplete-box",
               key, teams, names,
               occupancy: teams[0] === blocks[1]
                 ? [occupancy[1], occupancy[0]] : occupancy,
               slots: orientedSlots, selfName };
    }
    const orientedOccupancy = occupancy
      ? (teams[0] === blocks[1] ? [occupancy[1], occupancy[0]]
         : occupancy)
      : null;
    return { action: key === prevKey ? "unchanged" : "apply",
             reason: null, key, teams, names, slots: orientedSlots,
             occupancy: orientedOccupancy, selfName };
  }
  const clean = (groups || []).filter((g) => g && g.length);
  const names = clean.flat().slice(0, 12);
  const self = String(selfName || "").toLowerCase();
  const hasSelf = (block) => Boolean(self) && block.some(
    (n) => ocrNameMatches(n, selfName));
  let teams = null;
  if (clean.length >= 2) {
    const blocks = [clean[clean.length - 2], clean[clean.length - 1]];
    if (self && !blocks.some(hasSelf)) {
      return { action: "no-lobby", reason: "self-absent",
               key: null, teams: null, names };
    }
    if (blocks.some((b) => b.length > 3)) {
      return { action: "unusable", reason: "oversized",
               key: null, teams: null, names };
    }
    teams = orientOcrTeams(blocks, selfName);
  } else if (clean.length === 1) {
    const group = clean[0];
    if (hasSelf(group) && group.length >= 2 && group.length <= 3) {
      // Only your block read (opponents not joined yet, or their
      // header/slots missed): a Direct Strike team is at most 3, so
      // 2-3 names including you is your team. More than 3 in one
      // block means the team split was missed — don't guess.
      teams = [group.slice(0, 3), []];
    } else if (names.length < 2) {
      return { action: "no-lobby", reason: null,
               key: null, teams: null, names };
    } else if (self && !hasSelf(group)) {
      return { action: "no-lobby", reason: "self-absent",
               key: null, teams: null, names };
    } else {
      return { action: "unusable", reason: "oversized",
               key: null, teams: null, names };
    }
  } else {
    return { action: "no-lobby", reason: null,
             key: null, teams: null, names };
  }
  const key = teams.map((block) => block.map(
    (n) => stripClan(n).toLowerCase()).join(",")).join("|");
  return {
    action: key === prevKey ? "unchanged" : "apply",
    reason: null, key, teams, names, selfName,
  };
}
function watchOcrStalled(w, nowMs) {
  // Watchdog predicate: a pass still marked busy past the stall
  // budget is hung (worker wedged, promise never settling). The
  // frame loop checks this every tick, so a hung pass cannot
  // freeze the roster forever (promised Dec 28, 2026).
  return Boolean(w && w.ocrBusy && w.ocrStartedAt &&
    nowMs - w.ocrStartedAt >= WATCH_OCR_STALL_MS);
}
function watchStaleExpired(w, nowMs) {
  // Stale-clear enforcement for the frame loop: the setTimeout
  // that normally clears a stale roster throttles in a hidden
  // tab, so the frame-driven loop (which does not throttle)
  // also checks whether the clear lag has run out.
  return Boolean(w && w.hasRoster && w.guard &&
    w.guard.staleSince !== null &&
    w.guard.staleSince !== undefined &&
    nowMs - w.guard.staleSince >= WATCH_CLEAR_LAG_MS);
}
function createWatchGuard() {
  return { appliedTeams: null, appliedKey: null, appliedAt: null,
           appliedSlots: null, staleSince: null,
           pendingKey: null, pendingCount: 0, unusableCount: 0 };
}
function mergeEstablishedNames(appliedTeams, decision) {
  // Union merge (Josh, Dec 27 2026: "OCR cleared my good data
  // of nosyturnip"): feed scan had the exact roster, then a
  // weaker OCR read replaced it wholesale and the good names
  // were gone. Latest-read-wins is right for joins/leaves, but
  // a name the new read simply FAILED to read must not vanish
  // on one pass. Same lobby (>=2 established names still read,
  // exact or one-char fuzzy): carry missing established names
  // at their established lane until EMPTY/A.I. evidence or a
  // new lobby removes them. <2 still read = new lobby, no
  // merge; stale names have no slot to live in.
  const applied = appliedTeams || [];
  const readTeams = (decision.teams || []).map((t) => [...t]);
  const teams = readTeams.map((t) => [...t]);
  const flat = applied.flat();
  const readNames = readTeams.flat();
  const stillRead = flat.filter((n) => readNames.some(
    (r) => ocrNameMatches(r, n))).length;
  if (stillRead < 2) return { teams, merged: 0 };
  const slots = decision.slots || null;
  const norm = normalizeOcrName;
  // Claim read names for established names, exact first then
  // fuzzy, globally across both teams: a switcher is read,
  // just on the other team, and one read name must never
  // satisfy two established names (OppA/OppB are one char
  // apart and fuzzy-match each other).
  const claimed = new Set();
  const claim = (name, exactOnly) => {
    for (let ti = 0; ti < readTeams.length; ti++) {
      const hit = readTeams[ti].find((r) => !claimed.has(r) &&
        (exactOnly ? norm(r) === norm(name)
                   : ocrNameMatches(r, name)));
      if (hit) { claimed.add(hit); return { hit, team: ti }; }
    }
    return null;
  };
  const placement = new Map(); // established name -> {hit, team}
  for (const name of flat) {
    const c = claim(name, true);
    if (c) placement.set(name, c);
  }
  for (const name of flat) {
    if (placement.has(name)) continue;
    const c = claim(name, false);
    if (c) placement.set(name, c);
  }
  let merged = 0;
  applied.forEach((team, ti) => {
    // Established lane order is the spine; read-only names
    // (joiners) slot in at their read position relative to
    // the spine names around them.
    const spine = [];
    for (const name of team) {
      const placed = placement.get(name);
      if (placed) {
        if (placed.team === ti) spine.push(placed.hit);
        continue; // switched teams: read assignment wins
      }
      // Not read anywhere. EMPTY/A.I. ground truth: if this
      // team's slots account for the gap with non-player
      // slots, the player really left — do not resurrect.
      const teamSlots = slots && slots[ti];
      const occ = decision.occupancy && decision.occupancy[ti];
      const nonPlayer = teamSlots
        ? teamSlots.filter(
            (s) => s.state === "empty" || s.state === "ai").length
        : occ ? occ.empty + occ.ai : 0;
      if (readTeams[ti].length + nonPlayer >= 3) continue;
      spine.push(name);
      merged++;
    }
    // Interleave: walk the read order; spine names keep their
    // relative order, joiners appear where read. Carried
    // (unread) spine names keep their spine position.
    const result = [];
    const spineLeft = [...spine];
    for (const readName of readTeams[ti]) {
      const idx = spineLeft.findIndex(
        (s) => norm(s) === norm(readName));
      if (idx >= 0) {
        result.push(...spineLeft.splice(0, idx + 1));
      } else if (!result.some((r) => norm(r) === norm(readName))) {
        result.push(readName);
      }
    }
    result.push(...spineLeft);
    teams[ti] = result.slice(0, 3);
  });
  return { teams, merged };
}
function guardWatchDecision(guard, decision, nowMs = Date.now()) {
  // Regression guard (Josh, Dec 23 2026: static full lobby, watch
  // re-OCR'd and the roster shrank). OCR reads vary; an established
  // roster must not be overwritten by one weaker read.
  //  - Growth, same-set changes, and same-size-or-larger reads
  //    with changed names apply immediately (latest read wins;
  //    Josh Dec 24 01:01: same-size name swap was held).
  //  - Confirmation only when the total count shrinks, or self
  //    disappears/degrades beyond fuzzy match. A shrinking read
  //    must repeat
  //    identically WATCH_SHRINK_CONFIRM_READS times before it
  //    applies. Until then: action "hold", established roster kept.
  //    Genuine leaves/switches still register, a few seconds later
  //    (caller re-OCRs faster while pending).
  //  - no-lobby passes through and ends the session (you left /
  //    game starting / menu): established roster clears so the
  //    next lobby isn't held against this one, matching the
  //    caller's session handling. Game-start detection still
  //    sees the no-lobby read itself.
  //  - unusable passes through; sustained unusable reads (lobby
  //    screen gone / panels unreadable) clear the established
  //    roster after WATCH_SHRINK_CONFIRM_READS.
  //  - Staleness: an established roster with no confirming
  //    (unchanged/apply) read for WATCH_GUARD_STALE_MS expires;
  //    the next roster applies as a new session. Confirming
  //    reads refresh the clock, so a static lobby never expires
  //    while watch is actually reading it. Game-start auto-off
  //    and watch stop discard the guard entirely (caller).
  //  - A read with >=2 names that weren't established is a
  //    genuine lobby change, not OCR degradation: applies at once
  //    even though established names are gone. One-for-one
  //    replacement still confirms (that's the ZeROW->XSF shape).
  const clearGuard = () => {
    guard.appliedTeams = null;
    guard.appliedKey = null;
    guard.appliedAt = null;
    guard.appliedSlots = null;
    guard.staleSince = null;
    guard.pendingKey = null;
    guard.pendingCount = 0;
    guard.unusableCount = 0;
  };
  const staleOrClear = (decision) => {
    // Clear lag (Josh, Dec 23 2026): lobby-hopping to see who is
    // playing without triggering the start countdown. Keep the
    // roster, visibly stale, for WATCH_CLEAR_LAG_MS after the
    // lobby disappears, then clear. Re-entering a lobby within
    // the lag updates normally (apply path clears staleSince).
    // Game-start auto-off discards the guard immediately and
    // overrides the lag.
    if (!guard.appliedTeams) { clearGuard(); return decision; }
    if (guard.staleSince === null || guard.staleSince === undefined) {
      guard.staleSince = nowMs;
    }
    if (nowMs - guard.staleSince >= WATCH_CLEAR_LAG_MS) {
      clearGuard();
      return { ...decision, action: "clear", reason: "lag-expired" };
    }
    return { action: "stale", reason: decision.reason || null,
             key: guard.appliedKey, teams: guard.appliedTeams,
             slots: guard.appliedSlots,
             names: guard.appliedTeams.flat(),
             readNames: decision.names || [],
             staleSince: guard.staleSince,
             clearAt: guard.staleSince + WATCH_CLEAR_LAG_MS };
  };
  if (!decision || decision.action === "no-lobby") {
    // Both boxes empty / all EMPTY, self-absent (you hopped out,
    // menu, game starting): stale-lag, then clear.
    return staleOrClear(decision ||
      { action: "no-lobby", reason: null, names: [] });
  }
  if (decision.action === "unusable") {
    guard.pendingKey = null;
    guard.pendingCount = 0;
    guard.unusableCount = (guard.unusableCount || 0) + 1;
    if (guard.unusableCount >= WATCH_SHRINK_CONFIRM_READS) {
      return staleOrClear(decision);
    }
    return decision;
  }
  guard.unusableCount = 0;
  guard.staleSince = null; // back in a lobby: lag cancelled
  if (decision.action === "unchanged") {
    guard.pendingKey = null;
    guard.pendingCount = 0;
    guard.appliedAt = nowMs; // confirming read refreshes staleness
    return decision;
  }
  if (guard.appliedTeams && guard.appliedAt !== null &&
      guard.appliedAt !== undefined &&
      nowMs - guard.appliedAt > WATCH_GUARD_STALE_MS) {
    clearGuard(); // stale established roster: new session
  }
  const nameSet = (teams) => new Set((teams || []).flat().map(
    (n) => stripClan(n).toLowerCase()));
  const selfLost = (appliedTeams, dec) => {
    // Self was established and the new read has no fuzzy self:
    // disappearance/degradation confirms even at same size.
    if (!dec.selfName || !appliedTeams) return false;
    const had = appliedTeams.flat().some(
      (n) => ocrNameMatches(n, dec.selfName));
    const has = (dec.teams || []).flat().some(
      (n) => ocrNameMatches(n, dec.selfName));
    return had && !has;
  };
  const applyMerged = (dec, extra = {}) => {
    // Union merge before applying (Dec 27 nosyturnip): a name
    // this read failed to read carries over from the
    // established roster instead of being cleared by it.
    const { teams, merged } = guard.appliedTeams
      ? mergeEstablishedNames(guard.appliedTeams, dec)
      : { teams: dec.teams, merged: 0 };
    const key = teams.map((block) => block.map(
      (n) => stripClan(n).toLowerCase()).join(",")).join("|");
    guard.appliedTeams = teams;
    guard.appliedKey = key;
    guard.appliedAt = nowMs;
    guard.appliedSlots = dec.slots || null;
    guard.pendingKey = null;
    guard.pendingCount = 0;
    return { ...dec, action: "apply", reason: null, teams, key,
             names: teams.flat(), merged, ...extra };
  };
  if (decision.action === "partial") {
    // Incomplete box read (names < 3 - EMPTY - A.I.). Speed rule
    // (Josh Dec 23 2026 23:41 "way too slow"): a partial read that
    // loses no established name is growth (EMPTY label missed /
    // player mid-join) — apply immediately, re-OCR fills the rest.
    // Only a partial that would shrink/remove/degrade an
    // established name confirms over repeated identical reads.
    const appliedNames0 = guard.appliedTeams
      ? nameSet(guard.appliedTeams) : new Set();
    const newNames0 = nameSet(decision.teams);
    const gained0 = [...newNames0].filter(
      (n) => !appliedNames0.has(n)).length;
    const selfLost0 = selfLost(guard.appliedTeams, decision);
    if (!guard.appliedTeams || gained0 >= 2 ||
        (!selfLost0 && newNames0.size >= appliedNames0.size)) {
      return applyMerged(decision, { provisional: true });
    }
    if (guard.pendingKey === decision.key) guard.pendingCount++;
    else { guard.pendingKey = decision.key; guard.pendingCount = 1; }
    if (guard.pendingCount >= WATCH_SHRINK_CONFIRM_READS) {
      return applyMerged(decision);
    }
    if (guard.appliedTeams) {
      return { action: "hold", reason: "incomplete-box",
               key: guard.appliedKey, teams: guard.appliedTeams,
               names: guard.appliedTeams.flat(),
               pendingKey: guard.pendingKey,
               pendingCount: guard.pendingCount,
               slots: guard.appliedSlots,
               readNames: decision.names };
    }
    return { ...decision, pendingCount: guard.pendingCount };
  }
  // decision.action === "apply"
  const applied = guard.appliedTeams;
  if (!applied) {
    guard.appliedTeams = decision.teams;
    guard.appliedKey = decision.key;
    guard.appliedAt = nowMs;
    guard.appliedSlots = decision.slots || null;
    guard.pendingKey = null;
    guard.pendingCount = 0;
    return decision;
  }
  const appliedNames = nameSet(applied);
  const newNames = nameSet(decision.teams);
  const gainedNames = [...newNames].filter(
    (n) => !appliedNames.has(n)).length;
  if (gainedNames >= 2 ||
      (!selfLost(applied, decision) &&
       newNames.size >= appliedNames.size)) {
    return applyMerged(decision);
  }
  if (guard.pendingKey === decision.key) guard.pendingCount++;
  else { guard.pendingKey = decision.key; guard.pendingCount = 1; }
  if (guard.pendingCount >= WATCH_SHRINK_CONFIRM_READS) {
    return applyMerged(decision);
  }
  return { action: "hold", reason: "regression-guard",
           key: guard.appliedKey, teams: guard.appliedTeams,
           names: guard.appliedTeams.flat(),
           pendingKey: guard.pendingKey,
           pendingCount: guard.pendingCount,
           readNames: decision.names };
}
function feedShouldYieldToWatch(watchActive, watchHasRoster) {
  // Precedence: a live watch roster is instant and supersedes the
  // laggy feed. Watch active but seeing no lobby (menu/in game)
  // does not block the feed, and never wipes a displayed roster.
  return Boolean(watchActive && watchHasRoster);
}

// ------------------------------------------------- game-start auto-off
/* "Turn it off once a game starts — being kind to those APIs."
 * The web version has no SC2 client API, so game start is inferred
 * from sustained evidence, never one transient reading:
 *  - Feed: a FULL lobby (seats taken >= capacity, or 6 players)
 *    disappears and stays gone >=35s while sc2arcade's snapshot
 *    clock advances >=25s past the last full sighting (so a stale
 *    snapshot flicker can't trigger it). A lobby found again —
 *    even not full — disarms: someone left, or a new lobby is
 *    filling, and scanning should keep going.
 *  - Watch: a full 6-name roster was on screen, then OCR reads
 *    "no lobby" sustained >=20s (multiple reads; the forced
 *    re-OCR interval shortens while this is pending).
 * Either path returns "game-start" exactly once, then resets.
 * Leaving a full lobby by hand also eventually triggers this —
 * that is the kind-to-APIs point; one click turns scanning back on. */
const GAME_START_FEED_GONE_MS = 35000;
const GAME_START_FEED_SNAPSHOT_ADVANCE_MS = 25000;
const GAME_START_WATCH_GONE_MS = 20000;
class GameStartDetector {
  constructor() { this.reset(); }
  reset() {
    this.feedArmed = false;       // full lobby seen in feed
    this.feedGoneSince = null;    // first not-found after full
    this.feedFullObservedAt = null;
    this.watchArmed = false;      // full roster seen by watch OCR
    this.watchGoneSince = null;   // first no-lobby after full
  }
  get pending() {
    return this.watchGoneSince !== null || this.feedGoneSince !== null;
  }
  noteFeed({ found, playerCount = 0, seatsTaken = null,
             seatsCapacity = null, observedAtMs = null,
             nowMs = Date.now() } = {}) {
    if (found) {
      const full = (seatsCapacity && seatsTaken !== null &&
                    seatsTaken >= seatsCapacity) || playerCount >= 6;
      this.feedArmed = Boolean(full);
      this.feedGoneSince = null;
      if (full) this.feedFullObservedAt = observedAtMs;
      return null;
    }
    if (!this.feedArmed) return null;
    if (this.feedGoneSince === null) this.feedGoneSince = nowMs;
    const snapshotAdvanced = observedAtMs === null ||
      this.feedFullObservedAt === null ||
      observedAtMs - this.feedFullObservedAt >=
        GAME_START_FEED_SNAPSHOT_ADVANCE_MS;
    if (nowMs - this.feedGoneSince >= GAME_START_FEED_GONE_MS &&
        snapshotAdvanced) {
      this.reset();
      return "game-start";
    }
    return null;
  }
  noteWatch({ action, namesCount = 0, nowMs = Date.now() } = {}) {
    if (action === "apply" || action === "unchanged") {
      if (namesCount >= 6) {
        this.watchArmed = true;
        this.watchGoneSince = null;
      } else if (action === "apply") {
        // Roster shrank / new partial lobby: not a game start.
        this.watchArmed = false;
        this.watchGoneSince = null;
      }
      return null;
    }
    if (action !== "no-lobby" || !this.watchArmed) return null;
    if (this.watchGoneSince === null) this.watchGoneSince = nowMs;
    if (nowMs - this.watchGoneSince >= GAME_START_WATCH_GONE_MS) {
      this.reset();
      return "game-start";
    }
    return null;
  }
}

// ---------------------------------------------------------------- OCR names
/* Candidate player names from raw OCR text (lobby screenshot).
 * Port of extract_names_from_ocr / extract_teams_from_ocr in
 * ds_scout.py — keep the two in sync. Handles the real lobby layout:
 * "Name(Host)", clan tag on the line under the name, a race word
 * trailing the name, EMPTY slots and tab/button chrome filtered.
 * Dedupe is by clan-stripped name, case-insensitive, first occurrence
 * wins (a later clan-tagged form upgrades a bare entry in place). */
const OCR_STOPWORDS = new Set([
  "direct", "strike", "team", "open", "closed", "ready", "lobby", "host",
  "player", "players", "observer", "observers", "start", "game", "custom",
  "arcade", "variant", "variants", "speed", "faster", "normal", "invite",
  "leave", "terran", "zerg", "protoss", "random", "race", "color",
  "handicap",
  // Menu/lobby chrome around the roster (tabs, sub-tabs, buttons,
  // empty slots). Plurals matter: the Custom screen's tabs read
  // REPLAYS / LOBBIES / CAMPAIGNS, not the singular forms.
  "empty", "campaign", "campaigns", "versus", "collection", "collections",
  "waiting", "public", "quit", "create", "auto", "join", "map", "info",
  "melee", "ladder", "chat", "menu", "play", "watch", "replay", "replays",
  "lobbies", "profile", "settings", "friends", "group", "coop",
  "bookmarks", "bookmark", "genres", "genre", "search", "mod", "mods",
  "mode", "modes", "played", "options", "exit",
  // Lobby Settings panel (right column, interleaved into OCR reading
  // order): Mode / Standard Units / Game Server Eastern / Premium
  // Content, plus Pending slots. "ndard" is "Standard" truncated by
  // the panel edge, as read live Dec 22, 2026.
  "standard", "ndard", "units", "unit", "server", "servers", "eastern",
  "western", "central", "premium", "content", "pending", "more",
  // Host-added A.I. slots are not players: never look them up or
  // count them toward roster completeness / game-start detection.
  "computer", "elite", "cheater", "difficulty", "add",
  "public", "make", "private",
]);
const OCR_RACE_WORDS = new Set(["terran", "zerg", "protoss", "random"]);
function extractOcrGroups(text) {
  // Names grouped by "Team N" header, in reading order; one group
  // when no header is present.
  const groups = [[]];
  const seen = new Map(); // name key -> [group index, position]
  const raceSeen = new Map(); // name key -> race word read with it
  let pendingClanFor = null;
  const add = (name, hasRace = false) => {
    if (hasRace) raceSeen.set(stripClan(name).toLowerCase(), true);
    const key = stripClan(name).toLowerCase();
    if (seen.has(key)) {
      const [gi, pos] = seen.get(key);
      if (name.includes("<") && !groups[gi][pos].includes("<")) {
        groups[gi][pos] = name; // upgrade bare -> clan form
      }
      return key;
    }
    seen.set(key, [groups.length - 1, groups[groups.length - 1].length]);
    groups[groups.length - 1].push(name);
    return key;
  };
  for (const rawLine of String(text || "").split(/\r?\n/)) {
    // Leading symbol junk ("@ ShssaUATOH", Dec 24 01:01) is OCR
    // noise before a real name; strip it (keep "<" clan starts).
    let line = rawLine.replace(/^[^A-Za-z<]+/, "")
      .replace(/[\s|[\]{}]+$/g, "");
    if (!line) continue;
    // A.I. slot labels ("Computer", "Elite A.I.", "Add A.I.") are
    // host-added non-players — skip the whole line.
    if (/\b(a\.?i\.?|computer)\b/i.test(line)) {
      pendingClanFor = null;
      continue;
    }
    if (/^team\s*[12]\s*[:.]?$/i.test(line)) {
      if (groups[groups.length - 1].length) groups.push([]);
      pendingClanFor = null;
      continue;
    }
    let m = /^<([^>]{1,12})>$/.exec(line);
    if (m) { // clan tag alone: sits under the name in the lobby UI
      if (pendingClanFor && seen.has(pendingClanFor)) {
        const [gi, pos] = seen.get(pendingClanFor);
        if (!groups[gi][pos].includes("<")) {
          groups[gi][pos] = `<${m[1]}> ${groups[gi][pos]}`;
        }
      }
      pendingClanFor = null;
      continue;
    }
    // Host marker anywhere, incl. split-paren OCR forms
    // "Killpretty (Host" / "Killpretty (Host )" (Dec 23 23:41):
    // without this the whole line fails the name pattern.
    line = line.replace(/\s*\(\s*host\b[^)]*\)?/i, "");
    // "Name (Pending..)" — a joining player; without this strip the
    // whole line fails the name pattern and the player vanishes.
    line = line.replace(/\s*\(\s*pending\.*\s*\)/i, "")
               .replace(/\s+pending\.+\s*$/i, "")
               // EMPTY slot labels merged onto the name row by OCR
               // ("Jonas(Host) <CO19> EMPTY EMPTY") are slot chrome,
               // not part of the name; without this the whole line
               // fails the name patterns and the player vanishes.
               .replace(/\bempty\b/gi, " ")
               .replace(/\s+/g, " ").trim();
    if (!line) { pendingClanFor = null; continue; }
    let added = null;
    for (const bm of line.matchAll(/([A-Za-z][A-Za-z0-9_]{2,})#\d{3,}/g)) {
      added = add(bm[1]);
    }
    if (added) { pendingClanFor = added; continue; }
    m = /^<([^>]{1,12})>\s*([A-Za-z][A-Za-z0-9_]{2,})(?:\s+([A-Za-z]+))?$/
      .exec(line);
    if (m && !OCR_STOPWORDS.has(m[2].toLowerCase()) &&
        (m[3] === undefined ||
         OCR_RACE_WORDS.has(m[3].toLowerCase()))) {
      pendingClanFor = add(`<${m[1]}> ${m[2]}`, Boolean(m[3]));
      continue;
    }
    // Name with clan tag after it on the same merged row:
    // "Jonas <CO19>" (clan sits under the name; OCR merges rows).
    m = /^([A-Za-z][A-Za-z0-9_]{2,15})\s*<([^>]{1,12})>(?:\s+([A-Za-z]+))?$/
      .exec(line);
    if (m && !OCR_STOPWORDS.has(m[1].toLowerCase()) &&
        (m[3] === undefined || OCR_RACE_WORDS.has(m[3].toLowerCase()))) {
      pendingClanFor = add(`<${m[2]}> ${m[1]}`, Boolean(m[3]));
      continue;
    }
    m = /^([A-Za-z][A-Za-z0-9_]{2,15})(?:\s+([A-Za-z]+))?$/.exec(line);
    if (m && !OCR_STOPWORDS.has(m[1].toLowerCase()) &&
        (m[2] === undefined || OCR_RACE_WORDS.has(m[2].toLowerCase()))) {
      pendingClanFor = add(m[1], Boolean(m[2]));
      continue;
    }
    pendingClanFor = null;
  }
  return groups.map((g) => {
    if (!g.some((n) => stripClan(n).length >= 5)) return g;
    return g.filter((n) => !isOcrFragmentName(n,
        raceSeen.get(stripClan(n).toLowerCase())) &&
      !isOcrChromeFuzzy(n,
        raceSeen.get(stripClan(n).toLowerCase())));
  }).filter((g) => g.length);
}
function extractNamesFromOcr(text) {
  return extractOcrGroups(text).flat().slice(0, 12);
}
function extractTeamsFromOcr(text) {
  // [team1, team2] when both team headers had names under them, else
  // null (caller falls back to a flat list; user splits by hand).
  // Last two groups: stray candidates above the first header (window
  // chrome OCR) form a leading group that isn't a team.
  const groups = extractOcrGroups(text);
  if (groups.length >= 2) {
    return [groups[groups.length - 2].slice(0, 6),
            groups[groups.length - 1].slice(0, 6)];
  }
  return null;
}

function namesFromBoxText(text, selfName = "") {
  // One team box's OCR text -> names in slot (lane) order, capped
  // by slot occupancy (3 - EMPTY - A.I.): excess candidates are
  // chrome/misreads, trimmed lowest-quality first.
  const names = extractOcrGroups(text).flat();
  const occ = boxOccupancyFromTexts([text, ""])[0];
  const hasSlotEvidence = occ.empty > 0 || occ.ai > 0;
  return trimNamesToCap(names, hasSlotEvidence ? occ.expected : 3, selfName);
}
function chooseBoxOcrText(slotText, boxText, selfName = "") {
  // Whole-box fallback wins on more names, OR when it contains
  // the self name the slot crops missed (Dec 28 live: Jonas's
  // slot crop read only "<CO19> )", Potato/OguriCap read clean,
  // counts tied 2-2, slot text won, decision went self-absent
  // and the roster froze stale). Self presence is the signal
  // that matters; a tie without self stays slot (lane order).
  const slotNames = namesFromBoxText(slotText, selfName);
  const boxNames = namesFromBoxText(boxText, selfName);
  const self = String(selfName || "").toLowerCase();
  const hasSelf = (names) => Boolean(self) && names.some(
    (n) => stripClan(n).toLowerCase() === self);
  if (boxNames.length > slotNames.length) return boxText;
  if (hasSelf(boxNames) && !hasSelf(slotNames)) return boxText;
  return slotText;
}
function clanOnlyLinePos(text) {
  // Line index of a clan-tag-only line ("<CO19> )"), or -1.
  const lines = String(text || "").split(/\r?\n/);
  return lines.findIndex((l) =>
    /^<[^>]{1,12}>\s*\)?$/.test(l.trim()));
}
function teamsFromBoxTexts(texts, selfName = "") {
  // [team1BoxText, team2BoxText] -> [team1Names, team2Names].
  // Box identity is the team assignment, every read, no caching.
  const teams = [namesFromBoxText(texts && texts[0], selfName),
                 namesFromBoxText(texts && texts[1], selfName)];
  // Self-clan inference (Dec 28 live, twice): Jonas's own row
  // OCRs as only "<CO19> )" — name glyphs never read, slot or
  // box — while everyone else reads clean, so every pass went
  // self-absent/no-lobby and the roster never applied. When
  // self is absent from both boxes and exactly one box has a
  // clan-only line with room under the 3-slot cap, that slot
  // is self. Two clan-only boxes = ambiguous, no inference.
  const self = String(selfName || "").toLowerCase();
  if (self && !teams.flat().some(
        (n) => stripClan(n).toLowerCase() === self)) {
    const pos = [clanOnlyLinePos(texts && texts[0]),
                 clanOnlyLinePos(texts && texts[1])];
    const hits = pos.map((p, i) => p >= 0 && teams[i].length < 3)
      .flatMap((ok, i) => ok ? [i] : []);
    if (hits.length === 1) {
      const i = hits[0];
      const at = Math.min(pos[i], teams[i].length);
      teams[i] = [...teams[i].slice(0, at),
                  selfName, ...teams[i].slice(at)];
    }
  }
  return teams;
}
function boxOccupancyFromTexts(texts) {
  // EMPTY / A.I. slot counts per team box (Josh's idea, Dec 23
  // 2026): structural ground truth for occupancy. A 3-slot box
  // with 1 EMPTY expects 2 players; 2 names + 0 EMPTY means a
  // name was missed (clipped slot / OCR drop), not a 2-player
  // team. Returns [{empty, ai, expected}, ...] per box.
  return [0, 1].map((i) => {
    const text = String((texts && texts[i]) || "");
    // Count labels as tokens, not lines: OCR merges slot rows
    // ("Jonas(Host) <CO19> EMPTY EMPTY" is 2 empty slots).
    let empty = (text.match(/\bempty\b/gi) || []).length;
    let ai = 0;
    let prevAi = false;
    for (const rawLine of text.split(/\r?\n/)) {
      const isAi = /\b(a\.?i\.?|computer)\b/i.test(rawLine.trim());
      if (isAi && !prevAi) ai++; // "Elite A.I."/"Computer" = 1 slot
      prevAi = isAi;
    }
    empty = Math.min(empty, 3);
    ai = Math.min(ai, 3 - empty);
    return { empty, ai, expected: 3 - empty - ai };
  });
}

// ---------------------------------------------------------------- colors/flags
function playerColor(p) {
  // green|yellow|red|unknown|banned. Rated: rating band only. Unrated:
  // winrate band adjusted by Recent W%. Banned wins over everything.
  if (p.banned) return "banned";
  if (p.pending || !p.found) return "unknown";
  const rating = p.rating;
  if (rating !== null && rating !== undefined) {
    if (rating >= RATING_GREEN_MIN) return "green";
    if (rating >= RATING_YELLOW_MIN) return "yellow";
    return "red";
  }
  const winrate = pct(p.winrate);
  if (winrate === null) return "unknown";
  if (p.games !== null && p.games !== undefined && p.games < 20) {
    return "unknown";
  }
  const recent = (p.recent_games || 0) >= 10
    ? (p.recent_win_pct ?? null) : null;
  if (winrate >= 55 && (recent === null || recent >= 45)) return "green";
  if (winrate >= 52 && recent !== null && recent >= 65) return "green";
  if (winrate < 45 && !(recent !== null && recent >= 65)) return "red";
  if (recent !== null && recent <= 30 && winrate < 50) return "red";
  return "yellow";
}
function leaveRisk(p) {
  // High leave/AFK history from the ds-rating profile, or null when
  // unknown / below threshold / too few games to judge. Thresholds:
  // leaves >=10% of games or AFK >=3% (Jonas himself: 2.5% / 0%).
  if ((p.games || 0) < LEAVE_RISK_MIN_GAMES) return null;
  const leaveRate = p.leave_rate ?? null;
  const afkRate = p.afk_rate ?? null;
  if (leaveRate === null && afkRate === null) return null;
  if ((leaveRate ?? 0) < LEAVE_RISK_MIN_RATE &&
      (afkRate ?? 0) < AFK_RISK_MIN_RATE) return null;
  return { leave_rate: leaveRate, afk_rate: afkRate };
}
function playerFlags(p, isTeammate = false) {
  const flags = [];
  if (p.banned) flags.push("⛔ BANNED");
  const arcadeGames = p.arcade_ds_games;
  if (arcadeGames !== null && arcadeGames !== undefined &&
      arcadeGames < NEW_DS_GAMES_MAX) {
    flags.push(`⚠ new (${arcadeGames} DS games)`);
  }
  if (p.seen_flag) flags.push(p.seen_flag);
  if (p.pending || p.found === null || p.found === undefined) {
    return flags.concat(["looking up…"]);
  }
  if (p.error) {
    // Lookup failed (network/proxy) — NOT evidence of no record.
    return flags.concat(["⚠ lookup failed — will retry"]);
  }
  if (!p.found) return flags.concat(["not on ds-rating"]);
  const r = p.rating;
  if (r !== null && r !== undefined && r < 2500) flags.push("⚠ weak rating");
  if ((p.games || 0) < 50) flags.push("⚠ very few games");
  const wr = pct(p.winrate);
  if (wr !== null && wr < 40 && (p.games || 0) > 100) {
    flags.push("⚠ low winrate");
  }
  if ((p.recent_games || 0) >= 10 &&
      p.recent_win_pct !== null && p.recent_win_pct !== undefined &&
      p.recent_win_pct <= 30) {
    flags.push("⚠ cold streak");
  }
  // Early double-gas: built gas twice inside 60s in >1 sampled
  // recent game. Standard play is first gas when the enemy defense
  // building falls; double-gassing at the start is greedy and
  // punishable. Unknown (fields absent) shows nothing.
  if ((p.early_double_gas_games || 0) >= EARLY_GAS_MIN_GAMES) {
    flags.push(`⛽ early double-gas ×${p.early_double_gas_games}/` +
      `${p.early_gas_sampled_games}`);
  }
  if (isTeammate) {
    const risk = leaveRisk(p);
    if (risk) {
      const bits = [];
      if (risk.leave_rate !== null) {
        bits.push(`leaves ${risk.leave_rate}%`);
      }
      if (risk.afk_rate !== null && risk.afk_rate > 0) {
        bits.push(`afk ${risk.afk_rate}%`);
      }
      flags.push(`⚠ leave risk (${bits.join(", ")})`);
    }
  }
  if (p.ambiguous) flags.push("⚠ ambiguous match — double-click to pick");
  return flags;
}

// ---------------------------------------------------------------- verdict
function selfIndex(myTeam, selfName = SELF_DS_NAME) {
  const i = myTeam.findIndex((p) =>
    stripClan(p.name || p.query || "").toLowerCase() ===
    selfName.toLowerCase());
  return i >= 0 ? i : null;
}
function directOpponent(myTeam, oppTeam, selfName = SELF_DS_NAME) {
  // The opponent in your slot (slot order = lane order), or null
  // when you aren't in the roster or that slot is empty. Race is
  // the ds-rating main race/commander — the lobby's selected race
  // isn't in the feed, so this is their main, labeled as such.
  const i = selfIndex(myTeam, selfName);
  if (i === null || i >= oppTeam.length) return null;
  const opp = oppTeam[i];
  const main = (opp.main_commander || "").toLowerCase();
  const selected = (opp.slot_race || "").toLowerCase();
  const race = ["terran", "zerg", "protoss"].includes(selected)
    ? selected
    : ["terran", "zerg", "protoss"].includes(main) ? main : null;
  return { index: i, player: opp,
           name: stripClan(opp.name || opp.query || "?"),
           race, selectedRace: selected || null,
           raceIsSelected: Boolean(selected &&
             ["terran", "zerg", "protoss"].includes(selected)),
           main: opp.main_commander || null,
           rating: opp.rating ?? null,
           baseline: race ? DIRECT_MATCHUP_BASELINES[race] : null };
}
function directOpponentText(myTeam, oppTeam, selfName = SELF_DS_NAME) {
  const d = directOpponent(myTeam, oppTeam, selfName);
  if (!d) return "";
  const racePart = d.selectedRace === "random"
    ? "random (selected in lobby)"
    : d.race ? (d.raceIsSelected
        ? `${d.race} (selected in lobby)` : `${d.race} main`)
    : d.main ? `main ${d.main}` : "race unknown yet";
  const ratingPart = d.rating !== null ? `, ${fmtInt(d.rating)}` : "";
  let text = `🎯 Direct opponent: ${d.name} (${racePart}${ratingPart}).`;
  if (d.baseline) {
    const { wins, losses } = d.baseline;
    const pctBase = Math.round(100 * wins / (wins + losses));
    text += ` Your historical direct-${d.race} baseline ~${pctBase}%` +
      ` (${wins}-${losses}) — baseline, not a guarantee.`;
  }
  return text;
}
function verdict(myTeam, oppTeam, selfName = SELF_DS_NAME,
                 directKnown = false) {
  const avg = (players, excludeSelf = false) => {
    const vals = players
      .filter((p) => p.rating !== null && p.rating !== undefined &&
        !(excludeSelf &&
          stripClan(p.name || "").toLowerCase() === selfName.toLowerCase()))
      .map((p) => p.rating);
    return vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null;
  };
  const mine = avg(myTeam, true);
  // Direct opponent counts double in the opponent average when
  // slot order is known: your build/matchup is decided across
  // from you, so that rating matters most.
  const direct = directKnown
    ? directOpponent(myTeam, oppTeam, selfName) : null;
  let theirs = avg(oppTeam);
  if (direct && direct.rating !== null) {
    const rated = oppTeam.filter(
      (p) => p.rating !== null && p.rating !== undefined);
    const weightSum = rated.length - 1 + DIRECT_OPP_WEIGHT;
    theirs = (rated.reduce((a, p) => a + p.rating, 0) +
      (DIRECT_OPP_WEIGHT - 1) * direct.rating) / weightSum;
  }
  const bannedNames = (players, excludeSelf = false) => players
    .filter((p) => p.banned &&
      !(excludeSelf &&
        stripClan(p.name || "").toLowerCase() === selfName.toLowerCase()))
    .map((p) => stripClan(p.name || p.query || "?"));
  const bannedMine = bannedNames(myTeam, true);
  const bannedOpp = bannedNames(oppTeam);
  let prefix = "";
  if (bannedMine.length) {
    prefix = `⛔ Banned player on your team: ${bannedMine.join(", ")} — leave. `;
  }
  let suffix = "";
  if (bannedOpp.length) {
    suffix = ` ⛔ Banned player opposite: ${bannedOpp.join(", ")}.`;
  }
  if (mine === null && theirs === null) {
    // mine excludes you, so this also fires when only YOUR rating
    // is in — never claim "no ratings" with a rated player on screen.
    const selfRated = myTeam.concat(oppTeam).some((p) =>
      p.rating !== null && p.rating !== undefined &&
      stripClan(p.name || p.query || "").toLowerCase() ===
        selfName.toLowerCase());
    const noRatings = selfRated
      ? "Only your rating found so far — can't judge this lobby yet."
      : "No ratings found yet — can't judge this lobby.";
    const directText = directKnown
      ? directOpponentText(myTeam, oppTeam, selfName) : "";
    if (prefix || suffix) {
      return (prefix + noRatings.replace(/ — can't judge.*$/, "."))
        .trim() + (directText ? ` ${directText}` : "") + suffix;
    }
    return noRatings + (directText ? ` ${directText}` : "");
  }
  const parts = [];
  if (mine !== null) parts.push(`your teammates avg ${fmtInt(mine)}`);
  if (theirs !== null) parts.push(`opponents avg ${fmtInt(theirs)}`);
  const weak = myTeam
    .filter((p) => p.rating !== null && p.rating !== undefined &&
      p.rating < 2500 &&
      stripClan(p.name || "").toLowerCase() !== selfName.toLowerCase())
    .map((p) => stripClan(p.name));
  let text = parts.join("; ") + ".";
  if (weak.length) text += ` Weak teammate(s): ${weak.join(", ")}.`;
  const leaveRisky = myTeam
    .filter((p) => stripClan(p.name || "").toLowerCase() !==
      selfName.toLowerCase() && leaveRisk(p))
    .map((p) => stripClan(p.name || p.query || "?"));
  if (leaveRisky.length) {
    text += ` ⚠ Leave-risk teammate(s): ${leaveRisky.join(", ")}.`;
  }
  if (directKnown) {
    const directText = directOpponentText(myTeam, oppTeam, selfName);
    if (directText) text += ` ${directText}`;
  }
  if (mine !== null && theirs !== null) {
    const diff = mine - theirs;
    if (diff <= -800) text += " Rough lobby — leaving is defensible.";
    else if (diff < -300) text += " Uphill, but carryable for you.";
    else if (diff <= 300) text += " Fair lobby — stay.";
    else text += " You're favored — stay.";
  } else if (mine !== null && mine < 2500) {
    text += " Rough teammates — leaving is defensible.";
  }
  return prefix + text + suffix;
}
function rosterVerdict(grouped, selfName = SELF_DS_NAME,
                       directKnown = false) {
  if (!grouped || !Object.keys(grouped).length) return "";
  if ("Your team" in grouped && "Opponents" in grouped) {
    let text = verdict(grouped["Your team"], grouped["Opponents"],
                       selfName, directKnown);
    const unknown = grouped[TEAMS_UNKNOWN_LABEL] || [];
    if (unknown.length) {
      const names = unknown
        .map((p) => stripClan(p.name || p.query || "?")).join(", ");
      text += ` (Team unknown for: ${names}.)`;
    }
    return text;
  }
  if (Object.keys(grouped).length === 1 && "Your team" in grouped) {
    return verdict(grouped["Your team"], [], selfName);
  }
  const banned = Object.values(grouped).flat()
    .filter((p) => p.banned &&
      stripClan(p.name || "").toLowerCase() !== selfName.toLowerCase())
    .map((p) => stripClan(p.name || p.query || "?"));
  let text = "Teams unknown — no team verdict. " +
    "Use 🔍 Scan lobby now for the lobby split.";
  if (banned.length) {
    text = `⛔ Banned player in game: ${banned.join(", ")}. ` + text;
  }
  return text;
}

// ---------------------------------------------------------------- metrics/lanes
function estimateStrength(p) {
  // [strength, isRealRating] or [null, false].
  if (p.rating !== null && p.rating !== undefined) {
    return [Number(p.rating), true];
  }
  if (p.found) {
    const winrate = pct(p.winrate);
    if (winrate !== null && (p.games || 0) >= 20) {
      return [Math.max(1500.0, Math.min(5500.0,
        3500.0 + (winrate - 50.0) * 80.0)), false];
    }
  }
  const games = p.arcade_ds_games;
  if (games !== null && games !== undefined) {
    return [2000.0 + 800.0 * Math.log10(1.0 + games / 10.0), false];
  }
  return [null, false];
}
function laneMatchups(myTeam, oppTeam, selfName = SELF_DS_NAME) {
  // Direct-cross lanes: teammate i vs opponent i, by lobby order.
  // Your lane is marked is_direct (its opponent is your direct
  // opponent) and weighted heaviest in laneScore.
  if (!myTeam.length || myTeam.length !== oppTeam.length) return [];
  const myIdx = selfIndex(myTeam, selfName);
  return myTeam.map((mine, i) => {
    const opp = oppTeam[i];
    const [myStr, myReal] = estimateStrength(mine);
    const [oppStr, oppReal] = estimateStrength(opp);
    const diff = (myStr !== null && oppStr !== null) ? myStr - oppStr : null;
    let result;
    if (mine.banned) result = "banned";
    else if (diff === null) result = "unknown";
    else if (diff > LANE_WIN_DIFF) result = "win";
    else if (diff < -LANE_WIN_DIFF) result = "lose";
    else result = "toss-up";
    return { index: i + 1,
             mine: stripClan(mine.name || mine.query || "?"),
             opp: stripClan(opp.name || opp.query || "?"),
             diff, result, rough: !(myReal && oppReal),
             is_direct: i === myIdx,
             opp_banned: Boolean(opp.banned) };
  });
}
function laneText(lane) {
  const mark = lane.is_direct ? "🎯 " : "";
  if (lane.result === "banned") {
    return `${mark}${lane.index}) ${lane.mine} ▸ ⛔ lose (banned)`;
  }
  if (lane.result === "unknown") {
    return `${mark}${lane.index}) ${lane.mine} ▸ unknown`;
  }
  const rough = lane.rough ? "~" : "";
  return `${mark}${lane.index}) ${lane.mine} ▸ ${lane.result} ` +
    `(${fmtSigned(lane.diff)}${rough})`;
}
function laneCounts(lanes) {
  const wins = lanes.filter((l) => l.result === "win").length;
  const losses = lanes.filter(
    (l) => l.result === "lose" || l.result === "banned").length;
  return [wins, lanes.length - wins - losses, losses];
}
function laneScore(lanes) {
  let capped = 0.0;
  for (const lane of lanes) {
    // Your direct lane counts double: swap advice should prefer
    // giving you the better direct matchup.
    const weight = lane.is_direct ? DIRECT_OPP_WEIGHT : 1;
    if (lane.result === "banned") capped -= weight * LANE_DIFF_CAP;
    else if (lane.diff !== null) {
      capped += weight *
        Math.max(-LANE_DIFF_CAP, Math.min(LANE_DIFF_CAP, lane.diff));
    }
  }
  const [wins, , losses] = laneCounts(lanes);
  return [wins, -losses, capped];
}
function countsText(counts) {
  return `${counts[0]}W-${counts[1]}T-${counts[2]}L`;
}
function permutations(arr) {
  if (arr.length <= 1) return [arr];
  const out = [];
  arr.forEach((v, i) => {
    const rest = arr.slice(0, i).concat(arr.slice(i + 1));
    for (const p of permutations(rest)) out.push([v, ...p]);
  });
  return out;
}
function compareKeys(a, b) {
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}
function laneSwapAdvice(myTeam, oppTeam, selfName = SELF_DS_NAME) {
  // Best slot reassignment, or null. Only when strictly better, with the
  // diff-only noise guard; ties prefer not moving you, then fewer moved.
  const n = myTeam.length;
  if (n < 2 || n > 4 || oppTeam.length !== n) return null;
  if (myTeam.concat(oppTeam).some((p) => p.pending)) return null;
  const currentLanes = laneMatchups(myTeam, oppTeam, selfName);
  const currentScore = laneScore(currentLanes);
  let selfIdx = myTeam.findIndex((p) =>
    stripClan(p.name || p.query || "").toLowerCase() ===
    selfName.toLowerCase());
  if (selfIdx < 0) selfIdx = null;
  let best = null;
  for (const perm of permutations([...Array(n).keys()])) {
    if (perm.every((v, i) => v === i)) continue;
    const lanes = laneMatchups(perm.map((i) => myTeam[i]), oppTeam, selfName);
    const score = laneScore(lanes);
    const moved = perm.filter((v, slot) => v !== slot).length;
    const selfMoved = selfIdx !== null && perm.indexOf(selfIdx) !== selfIdx;
    const key = score.concat([selfMoved ? 0 : 1, -moved]);
    if (best === null || compareKeys(key, best.key) > 0) {
      best = { key, perm, lanes, score, selfMoved };
    }
  }
  if (best === null) return null;
  const { perm, lanes, score, selfMoved } = best;
  if (compareKeys(score, currentScore) <= 0) return null;
  if (score[0] === currentScore[0] && score[1] === currentScore[1] &&
      score[2] - currentScore[2] < SWAP_MIN_DIFF_GAIN) return null;
  const names = myTeam.map((p) => stripClan(p.name || p.query || "?"));
  const movedSlots = perm.map((v, slot) => slot).filter((s) => perm[s] !== s);
  let action;
  if (movedSlots.length === 2 &&
      perm[movedSlots[0]] === movedSlots[1] &&
      perm[movedSlots[1]] === movedSlots[0]) {
    const [a, b] = movedSlots;
    action = `Swap slots ${a + 1}↔${b + 1} (${names[a]}↔${names[b]})`;
  } else {
    action = "Reorder: " + movedSlots
      .map((slot) => `${names[perm[slot]]}→${slot + 1}`).join(", ");
  }
  const rough = myTeam.concat(oppTeam)
    .some((p) => !estimateStrength(p)[1]);
  const currentCounts = laneCounts(currentLanes);
  const newCounts = laneCounts(lanes);
  let text = `💡 ${action} → lanes ${countsText(newCounts)} ` +
    `(now ${countsText(currentCounts)})`;
  if (rough) text += " (rough)";
  return { perm, text, lanes, current_counts: currentCounts,
           new_counts: newCounts, rough, moved_self: selfMoved,
           score, current_score: currentScore };
}
function teamStrength(players, excludeSelf = false, selfName = SELF_DS_NAME) {
  const vals = [];
  let real = 0;
  for (const p of players) {
    if (excludeSelf &&
        stripClan(p.name || p.query || "").toLowerCase() ===
        selfName.toLowerCase()) continue;
    const [strength, isReal] = estimateStrength(p);
    if (strength !== null) { vals.push(strength); if (isReal) real++; }
  }
  const avg = vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null;
  return [avg, vals.length, real];
}
function weightedOppStrength(myTeam, oppTeam, selfName = SELF_DS_NAME) {
  // Opponent strength average with your direct opponent weighted
  // DIRECT_OPP_WEIGHT× (slot order known). Falls back to the plain
  // average when you aren't in the roster. [avg, known, real]
  const direct = directOpponent(myTeam, oppTeam, selfName);
  if (!direct) return teamStrength(oppTeam);
  let sum = 0, weightSum = 0, known = 0, real = 0;
  oppTeam.forEach((p, i) => {
    const [strength, isReal] = estimateStrength(p);
    if (strength === null) return;
    const weight = i === direct.index ? DIRECT_OPP_WEIGHT : 1;
    sum += weight * strength;
    weightSum += weight;
    known++;
    if (isReal) real++;
  });
  return [weightSum ? sum / weightSum : null, known, real];
}
function winProbability(myAvg, oppAvg) {
  return 1.0 / (1.0 + Math.exp(-(myAvg - oppAvg) / 400.0));
}
function lobbyMetrics(myTeam, oppTeam, useLanes = false,
                      selfName = SELF_DS_NAME) {
  const lanes = useLanes ? laneMatchups(myTeam, oppTeam, selfName) : [];
  const [mateAvg, mateKnown, mateReal] =
    teamStrength(myTeam, true, selfName);
  const [oppAvg, oppKnown, oppReal] = useLanes
    ? weightedOppStrength(myTeam, oppTeam, selfName)
    : teamStrength(oppTeam);
  const [myFullAvg, myFullKnown] = teamStrength(myTeam);
  // Winrate-implied estimates may refine a score, but with zero real
  // ratings among teammates/opponents there is nothing to judge:
  // the verdict says "can't judge", so no stay/leave score and no
  // win % either (a banned teammate still caps to leave below).
  const hasRealRating = mateReal + oppReal > 0;
  const total = myTeam.length + oppTeam.length;
  const unrated = myTeam.concat(oppTeam)
    .filter((p) => p.rating === null || p.rating === undefined).length;
  const metrics = { score: null, label: null, color: "#8b96ad",
                    win_pct: null, lanes,
                    swap: lanes.length
                      ? laneSwapAdvice(myTeam, oppTeam, selfName) : null,
                    unrated, total, rough: unrated > 0,
                    mate_avg: mateAvg, opp_avg: oppAvg };
  const bannedMate = myTeam.some((p) => p.banned &&
    stripClan(p.name || p.query || "").toLowerCase() !==
      selfName.toLowerCase());
  if (mateKnown >= 2 && oppKnown >= 2 &&
      (hasRealRating || bannedMate)) {
    let score = (mateAvg - oppAvg) / 300.0;
    const redMates = myTeam.filter((p) =>
      stripClan(p.name || p.query || "").toLowerCase() !==
        selfName.toLowerCase() && playerColor(p) === "red");
    score -= 1.0 * redMates.length;
    // Leave-risk teammates: early leaves showed up in 42% of
    // Josh's losses vs 11% of wins (replay analysis, Dec 2026).
    const leaveRisky = myTeam.filter((p) =>
      stripClan(p.name || p.query || "").toLowerCase() !==
        selfName.toLowerCase() && leaveRisk(p));
    score -= 0.5 * leaveRisky.length;
    if (lanes.length) {
      const wins = lanes.filter((l) => l.result === "win").length;
      const losses = lanes.filter(
        (l) => l.result === "lose" || l.result === "banned").length;
      score += 0.5 * (wins - losses);
      if (losses >= 2 && wins === 0) score -= 1.0;
      // Your direct lane counts extra, on top of the lane net.
      const directLane = lanes.find((l) => l.is_direct);
      if (directLane) {
        if (directLane.result === "win") score += 0.5;
        else if (directLane.result === "lose" ||
                 directLane.result === "banned") score -= 0.5;
      }
    }
    if (bannedMate) score = Math.min(score, -9.9);
    let label, color;
    if (score >= 0.5) { label = "stay"; color = "#3fb950"; }
    else if (score > -1.5) { label = "fair"; color = "#e3b341"; }
    else if (score > -3) { label = "uphill"; color = "#e3b341"; }
    else { label = "leave"; color = "#ff6b7a"; }
    Object.assign(metrics, { score, label, color });
  }
  if (hasRealRating && myFullKnown >= 2 && oppKnown >= 2) {
    metrics.win_pct = Math.round(100.0 * winProbability(myFullAvg, oppAvg));
  }
  return metrics;
}
function formatLobbyMetrics(metrics) {
  let scorePart;
  if (metrics.score === null) {
    scorePart = "Lobby score: unknown (too few ratings)";
  } else {
    const s = metrics.score;
    scorePart = `Lobby score: ${s >= 0 ? "+" : "−"}${Math.abs(s).toFixed(1)} ` +
      `(${metrics.label})`;
  }
  let winPart;
  if (metrics.win_pct === null) {
    winPart = "win chance unknown (too few ratings)";
  } else {
    winPart = `est. win chance ~${metrics.win_pct}%`;
    if (metrics.unrated) {
      winPart += ` (rough — ${metrics.unrated} of ${metrics.total} unrated)`;
    }
  }
  return `${scorePart} · ${winPart}`;
}

// ---------------------------------------------------------------- sound alerts
/* Once-per-arrival alert decisions, same rules as the desktop app: banned
 * (either team) = urgent, red teammate = lower beep, self never alerts,
 * leavers re-alert on rejoin, red->banned escalates, tracking runs while
 * muted. Playback (Web Audio) lives in the browser section. */
class AlertTracker {
  constructor(selfName = SELF_DS_NAME) {
    this.selfName = selfName.toLowerCase();
    this._alerted = {}; // player key -> kind already alerted
  }
  reset() { this._alerted = {}; }
  update(grouped, enabled = true) {
    const present = {};
    const triggers = [];
    for (const [label, players] of Object.entries(grouped || {})) {
      for (const p of players) {
        const name = stripClan(p.name || p.query || "");
        const key = name.toLowerCase();
        if (!key || key === this.selfName) continue;
        let kind = null;
        if (p.banned) kind = "banned";
        else if (label === "Your team" && playerColor(p) === "red") {
          kind = "red";
        }
        present[key] = kind;
        if (kind && this._alerted[key] !== kind) {
          triggers.push([kind, name]);
          present[key] = kind;
        }
      }
    }
    const next = {};
    for (const key of Object.keys(present)) {
      const kept = present[key] || this._alerted[key];
      if (kept) next[key] = kept;
    }
    this._alerted = next;
    for (const [kind, name] of triggers) {
      this._alerted[name.toLowerCase()] = kind;
    }
    return enabled ? triggers : [];
  }
}
function rosterDisplayRows(entries) {
  // [("section", label) | ("player", entry), ...] in entry order.
  const rows = [];
  let lastLabel = null;
  for (const e of entries) {
    if (e.label !== lastLabel) {
      rows.push(["section", e.label]);
      lastLabel = e.label;
    }
    rows.push(["player", e]);
  }
  return rows;
}

// ================================================================ browser app
if (typeof document !== "undefined") {
  const $ = (id) => document.getElementById(id);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // ---------------------------------------------------------- storage
  function jsonStorage(key, fallback) {
    return {
      load() {
        try {
          const raw = localStorage.getItem(key);
          return raw ? JSON.parse(raw) : fallback;
        } catch { return fallback; }
      },
      save(data) {
        try { localStorage.setItem(key, JSON.stringify(data)); }
        catch { /* quota / private mode: run unpersisted */ }
      },
    };
  }
  const configStore = jsonStorage("ds-scout:config", {});
  // Cache key versioned: the old key could hold "not on ds-rating"
  // negatives recorded while every proxy was failing, cached for
  // 12h. Abandoning it makes existing browsers self-heal on load.
  try { localStorage.removeItem("ds-scout:cache"); } catch { /* ignore */ }
  const cacheStore = jsonStorage("ds-scout:cache2",
                                 { players: {}, picks: {}, arcade: {} });
  const config = configStore.load();
  config.battletag = config.battletag || "";
  config.region_id = config.region_id ?? DEFAULT_REGION_ID;
  // Scanning is opt-in: OFF until manually turned on (kind to the
  // community APIs; Josh, Dec 22, 2026). One-time migration: configs
  // written before this stored scanning=true as the old default even
  // if the user never touched the toggle, so force OFF once, then
  // respect the persisted preference from then on.
  if (!config.scanning_opt_in) {
    config.scanning = false;
    config.scanning_opt_in = true;
  }
  config.scanning = configBool(config, "scanning", false);
  // Auto-off when a game starts (default ON, toggle in Settings).
  config.auto_off_on_game_start = configBool(
    config, "auto_off_on_game_start", true);
  config.sound_enabled = configBool(config, "sound_enabled", true);
  // Remembered screen-watch preference: the share picker itself can
  // never be pre-armed (platform rule), but one click re-arms.
  config.watch_preferred = configBool(config, "watch_preferred", false);
  // OCR bounding boxes: default team boxes ON out of the box
  // (calibrated from a full-screen shot — no setup needed). Stored
  // null = user explicitly chose full frame; stored pair = dragged
  // custom boxes; invalid falls back to defaults.
  if (!("ocr_regions" in config)) {
    // Migrate the brief single-box form: explicit full frame stays
    // full frame; anything else gets the calibrated team boxes.
    config.ocr_regions = config.ocr_region === null
      ? null : DEFAULT_OCR_REGIONS.map((r) => ({ ...r }));
  } else if (config.ocr_regions !== null) {
    config.ocr_regions = normalizeOcrRegions(config.ocr_regions) ||
      DEFAULT_OCR_REGIONS.map((r) => ({ ...r }));
  }
  delete config.ocr_region;
  config.proxy = config.proxy || ""; // "" = auto-detect
  const saveConfig = () => configStore.save(config);
  saveConfig(); // persist defaults/migration (opt-in scanning)

  const banlist = new BanList(jsonStorage("ds-scout:banlist", { banned: [] }));
  const history = new PlayerHistory(jsonStorage("ds-scout:history", {}));
  const cache = cacheStore.load();
  cache.players = cache.players || {};
  cache.picks = cache.picks || {};
  cache.arcade = cache.arcade || {};
  function saveCache() {
    try {
      localStorage.setItem("ds-scout:cache2", JSON.stringify(cache));
    } catch {
      // Quota: drop all but the 200 most recent player lookups, retry once.
      const entries = Object.entries(cache.players)
        .sort((a, b) => (b[1]._ts || 0) - (a[1]._ts || 0)).slice(0, 200);
      cache.players = Object.fromEntries(entries);
      try { localStorage.setItem("ds-scout:cache2", JSON.stringify(cache)); }
      catch { /* give up persisting */ }
    }
  }

  // ---------------------------------------------------------- proxy fetch
  // Neither site sends CORS headers, so every request goes through a proxy
  // prefix + URL-encoded target. A user-set prefix is used as-is; "auto"
  // tries AUTO_PROXIES in order (project Worker first) and remembers the
  // one that worked.
  // Cloudflare Worker is ALWAYS first (Josh Dec 23 23:46): a
  // remembered public proxy must never shadow it. Clear any
  // remembered proxy from earlier versions; fallbacks only run
  // after the Worker fails in this session.
  let workingProxy = null;
  try { localStorage.removeItem("ds-scout:workingProxy2"); }
  catch { /* ignore */ }
  function rememberProxy(prefix) { workingProxy = prefix; }
  function showProxyError(message) {
    const el = $("proxy-error");
    el.innerHTML = "⚠ Couldn't reach sc2arcade / ds-rating through the " +
      "CORS proxy (" + escapeHtml(message) + "). The project's Worker " +
      "and the public fallbacks all failed; retrying automatically. " +
      "Check your connection, or set a custom proxy in " +
      '<a href="#settings">Settings</a> below (your own free Cloudflare ' +
      "Worker — snippet in the README).";
    el.hidden = false;
  }
  function hideProxyError() { $("proxy-error").hidden = true; }

  async function fetchWithTimeout(url, timeoutMs) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, { signal: controller.signal });
      const text = await res.text();
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return text;
    } finally { clearTimeout(timer); }
  }
  const proxyCooldownUntil = new Map(); // prefix -> epoch ms
  async function proxyFetch(url, validate = null) {
    let candidates;
    if (config.proxy) candidates = [config.proxy];
    else candidates = AUTO_PROXIES; // Worker first, always
    let firstError = null;
    const nowMs = Date.now();
    const live = candidates.filter(
      (p) => (proxyCooldownUntil.get(p) || 0) <= nowMs);
    // Circuit breaker: a dead proxy isn't retried on every lookup
    // (sequential 12s timeouts stalled verdicts Dec 23). If every
    // candidate is cooling down, still try the first (our Worker).
    for (const prefix of (live.length ? live : candidates.slice(0, 1))) {
      try {
        const target = prefix ? prefix + encodeURIComponent(url) : url;
        const text = await fetchWithTimeout(target, prefix ? 5000 : 3000);
        if (validate && !validate(text)) {
          throw new Error("unexpected response (proxy error page?)");
        }
        if (!config.proxy && prefix !== workingProxy) rememberProxy(prefix);
        hideProxyError();
        return text;
      } catch (e) {
        if (!firstError) firstError = e;
        proxyCooldownUntil.set(prefix, Date.now() + 60000);
        if (!config.proxy && prefix === workingProxy) {
          workingProxy = null; // remembered proxy died; keep trying chain
        }
      }
    }
    const message = firstError
      ? (firstError.name === "AbortError" ? "timed out" : firstError.message)
      : "no proxy available";
    showProxyError(message);
    throw new Error(message);
  }
  const looksLikeJson = (text) => {
    try { JSON.parse(text); return true; } catch { return false; }
  };

  // Rate-limited getters: reserve the next start slot, then wait outside
  // any lock so parallel lookups overlap (same scheme as the desktop app).
  function makeRateLimited(minIntervalSeconds) {
    let nextStart = 0;
    return async (url, validate = null) => {
      const now = Date.now();
      const start = Math.max(now, nextStart);
      nextStart = start + minIntervalSeconds * 1000;
      if (start > now) await sleep(start - now);
      return proxyFetch(url, validate);
    };
  }
  const dsrGet = makeRateLimited(DSR_MIN_INTERVAL);
  const arcadeGet = makeRateLimited(ARCADE_MIN_INTERVAL);

  // ---------------------------------------------------------- scout lookups
  async function dsrSearch(query) {
    const url = "https://ds-rating.com/dsr/search_players.php?s=" +
      encodeURIComponent(query);
    return normalizeSearchResults(
      JSON.parse(await dsrGet(url, isSearchResponse)));
  }
  async function lookupFast(rawName) {
    const clan = parseClan(rawName);
    const name = stripClan(rawName);
    const key = name.toLowerCase();
    const now = Date.now() / 1000;
    const cached = cache.players[key];
    const pickId = cache.picks[key];
    if (cacheEntryFresh(cached, now)) {
      return { ...cached, stage: "full" };
    }
    let query = name;
    if (clan) query += ` <${clan}`;
    query += " @na";
    let candidates = await dsrSearch(query);
    if (!candidates.length) candidates = await dsrSearch(name);
    if (!candidates.length) {
      const result = { query: rawName, name, found: false,
                       stage: "full", _ts: now };
      cache.players[key] = result; saveCache();
      return result;
    }
    const ranked = rankCandidates(candidates, name, clan);
    const chosen = ranked.find((c) => c.id === pickId) || ranked[0];
    const exactNa = ranked.filter((c) =>
      stripClan(c.name).toLowerCase() === name.toLowerCase() &&
      c.region === "na");
    let ambiguous = false;
    if (exactNa.length > 1 && !pickId) {
      const topGames = exactNa[0].games || 0;
      const secondGames = exactNa[1].games || 0;
      ambiguous = secondGames >= Math.max(50, topGames * 0.25);
    }
    return { ...chosen, query: rawName, found: true, ambiguous,
             candidates: ranked.slice(0, 6), stage: "fast", _ts: now };
  }
  async function enrich(result) {
    if (result.stage === "full" || !result.found) return result;
    const fetchHtml = async (url) => {
      try { return await dsrGet(url); } catch { return null; }
    };
    const [profileHtml, gamesHtml] = await Promise.all([
      fetchHtml(`https://ds-rating.com/player/${result.id}`),
      fetchHtml(`https://ds-rating.com/player/${result.id}/games`),
    ]);
    const profile = profileHtml ? parseProfileHtml(profileHtml) : null;
    const games = gamesHtml ? parseGamesHtml(gamesHtml) : null;
    // Early double-gas: sample the player's most recent games'
    // logs (background only; fast verdict already rendered).
    // Failed/unidentified games never count, and an incomplete
    // sample that doesn't already flag stays unknown and is NOT
    // cached as a negative — next lobby retries.
    let gasStats = null;
    let gasComplete = false;
    const cachedHabit = cache.players[
      stripClan(result.query || "").toLowerCase()];
    if (habitCacheFresh(cachedHabit) &&
        String(cachedHabit.id) === String(result.id)) {
      // Habits change over days: reuse, skip 15 game-log fetches.
      gasStats = {
        early_double_gas_games: cachedHabit.early_double_gas_games,
        early_gas_sampled_games: cachedHabit.early_gas_sampled_games,
      };
      gasComplete = true;
    } else if (gamesHtml) {
      const gameIds = parseGameIdsHtml(gamesHtml);
      const counts = await mapWithConcurrency(
        gameIds, EARLY_GAS_CONCURRENCY, async (gid) => {
        const html = await fetchHtml(`https://ds-rating.com/game/${gid}`);
        if (!html) return { failed: true, count: null };
        return { failed: false,
                 count: parseGameLogEarlyGas(html, result.id,
                                             result.name) };
      });
      const stats = earlyDoubleGasStats(counts.map((c) => c.count));
      const incomplete = counts.some(
        (c) => c.failed || c.count === null);
      gasComplete = !incomplete;
      if (!incomplete ||
          stats.early_double_gas_games >= EARLY_GAS_MIN_GAMES) {
        gasStats = stats;
      }
    }
    const merged = mergeEnrichment(result, profile, games, gasStats);
    merged._ts = Date.now() / 1000;
    if (gasComplete) {
      merged._habit_ts = (cachedHabit && habitCacheFresh(cachedHabit) &&
        String(cachedHabit.id) === String(result.id))
        ? cachedHabit._habit_ts : merged._ts;
    }
    // Cache only a complete enrichment. A failed profile/games
    // fetch or an incomplete gas sample is unknown, not a
    // negative fact — leaving it uncached lets the next lobby
    // retry instead of sticking for 12h. (A confirmed early
    // double-gas flag is factual even from a partial sample.)
    if (profile && gamesHtml &&
        (gasComplete ||
         (gasStats &&
          gasStats.early_double_gas_games >= EARLY_GAS_MIN_GAMES))) {
      cache.players[stripClan(result.query || "").toLowerCase()] = merged;
      saveCache();
    }
    return merged;
  }
  function arcadeCached(handle) {
    // {hit, value}: value may be null (cached unknown). No network.
    if (!handle) return { hit: false, value: null };
    const entry = cache.arcade[handle];
    if (entry && Date.now() / 1000 - (entry._ts || 0) < ARCADE_CACHE_TTL) {
      return { hit: true, value: entry.ds_games ?? null };
    }
    return { hit: false, value: null };
  }
  async function arcadeDsGames(handle) {
    const url = arcadeProfileUrl(handle);
    if (!url) return null;
    const cached = arcadeCached(handle);
    if (cached.hit) return cached.value;
    let count;
    try {
      count = parseMostPlayedHtml(await arcadeGet(url));
    } catch { return null; } // failures not cached; next lobby retries
    cache.arcade[handle] = { ds_games: count, _ts: Date.now() / 1000 };
    saveCache();
    return count;
  }
  function rememberPick(rawName, playerId) {
    const key = stripClan(rawName).toLowerCase();
    cache.picks[key] = String(playerId);
    delete cache.players[key];
    saveCache();
  }

  // ---------------------------------------------------------- roster scout
  // Pre-warming parallel lookups for a changing roster: only NEW names get
  // looked up, the moment they appear; render fires after every stage.
  class RosterScout {
    constructor(onUpdate) {
      this.onUpdate = onUpdate;
      this.entries = new Map(); // key -> entry
      this.order = [];
    }
    setRoster(namedTeams) {
      const submitted = [];
      const arcadeOnly = [];
      const seen = new Set();
      const order = [];
      for (const [label, names] of Object.entries(namedTeams || {})) {
        for (const item of names) {
          let raw, handle = null;
          if (Array.isArray(item)) { raw = item[0]; handle = item[1] || null; }
          else raw = item;
          const key = stripClan(raw).toLowerCase();
          if (!key || seen.has(key)) continue;
          seen.add(key);
          order.push(key);
          let entry = this.entries.get(key);
          if (!entry) {
            entry = { key, raw, label, handle, data: null,
                      stage: "pending", token: {} };
            this.entries.set(key, entry);
            submitted.push([key, raw, entry.token]);
          } else {
            entry.label = label;
            entry.raw = raw;
            const newHandle = Boolean(handle && !entry.handle);
            if (newHandle) entry.handle = handle;
            // A failed lookup retries on a later scan (with backoff,
            // so a dead proxy isn't hammered every poll) instead of
            // sticking for the whole lobby.
            const data = entry.data || {};
            if (entry.stage === "full" && data.error &&
                Date.now() / 1000 - (data._ts || 0) >=
                  LOOKUP_ERROR_RETRY_SECONDS) {
              entry.data = null;
              entry.stage = "pending";
              entry.token = {};
              submitted.push([key, raw, entry.token]);
            } else if (newHandle) {
              if (entry.stage === "full" && entry.data &&
                  !("arcade_ds_games" in entry.data)) {
                arcadeOnly.push([key, entry.token, entry.data]);
              }
            }
          }
        }
      }
      for (const key of [...this.entries.keys()]) {
        if (!seen.has(key)) this.entries.delete(key);
      }
      this.order = order;
      for (const [key, raw, token] of submitted) this._pipeline(key, raw, token);
      for (const [key, token, data] of arcadeOnly) this._enrich(key, token, data);
      this._notify();
      return submitted.map(([, raw]) => raw);
    }
    clear() { this.setRoster({}); }
    refresh(raw) {
      const key = stripClan(raw).toLowerCase();
      const entry = this.entries.get(key);
      if (!entry) return;
      entry.data = null; entry.stage = "pending"; entry.token = {};
      this._pipeline(key, raw, entry.token);
      this._notify();
    }
    _handle(key, token) {
      const entry = this.entries.get(key);
      return (entry && entry.token === token) ? entry.handle : null;
    }
    async _pipeline(key, raw, token) {
      let fast;
      try {
        fast = await lookupFast(raw);
      } catch (e) {
        // Display-only error state, never written to the lookup
        // cache; _ts drives the roster's retry backoff.
        fast = { query: raw, name: stripClan(raw), found: false,
                 stage: "full", error: String(e && e.message || e),
                 _ts: Date.now() / 1000 };
      }
      const handle = this._handle(key, token);
      const cached = arcadeCached(handle);
      if (cached.hit && cached.value !== null) {
        fast = { ...fast, arcade_ds_games: cached.value };
      }
      if (!this._store(key, token, fast)) return;
      this._notify();
      if (fast.stage === "full" &&
          (!handle || "arcade_ds_games" in fast)) return;
      this._enrich(key, token, fast);
    }
    async _enrich(key, token, fast) {
      const handle = this._handle(key, token);
      const jobs = [];
      let full = { ...fast, stage: "full" };
      if (fast.stage !== "full") {
        jobs.push(enrich(fast)
          .then((r) => { full = r; })
          .catch(() => { full = { ...fast, stage: "full" }; }));
      }
      let arcadeCount;
      let arcadeDone = false;
      if (handle && !("arcade_ds_games" in fast)) {
        jobs.push(arcadeDsGames(handle)
          .then((c) => { arcadeCount = c; arcadeDone = true; })
          .catch(() => {}));
      }
      await Promise.all(jobs);
      if (arcadeDone) full = { ...full, arcade_ds_games: arcadeCount };
      if (this._store(key, token, full)) this._notify();
    }
    _store(key, token, data) {
      const entry = this.entries.get(key);
      if (!entry || entry.token !== token) return false;
      entry.data = data;
      entry.stage = data.stage || "full";
      if (data.found && data.id && !data.ambiguous) {
        banlist.learnId(entry.raw, data.id, data.name);
      }
      return true;
    }
    snapshot() {
      // Ban flag is local data: applied instantly, even while pending.
      return this.order.filter((k) => this.entries.has(k)).map((k) => {
        const e = { ...this.entries.get(k) };
        e.banned = banlist.isBanned(e.raw, (e.data || {}).id);
        return e;
      });
    }
    renotify() { this._notify(); }
    _notify() {
      try { this.onUpdate(this.snapshot()); } catch { /* render guard */ }
    }
  }

  // ---------------------------------------------------------- sound
  let audioCtx = null;
  function ensureAudio() {
    // Browsers require a user gesture before audio; create/resume lazily.
    try {
      if (!audioCtx) {
        const AC = window.AudioContext || window.webkitAudioContext;
        if (!AC) return;
        audioCtx = new AC();
      }
      if (audioCtx.state === "suspended") audioCtx.resume();
    } catch { /* no audio */ }
  }
  document.addEventListener("pointerdown", ensureAudio);
  document.addEventListener("keydown", ensureAudio);
  function playAlert(kind) {
    const pattern = ALERT_PATTERNS[kind];
    if (!pattern || !audioCtx) return;
    ensureAudio();
    if (audioCtx.state !== "running") return; // no gesture yet; stay silent
    let at = audioCtx.currentTime;
    for (const [freq, ms] of pattern) {
      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      osc.type = "sine";
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.0001, at);
      gain.gain.exponentialRampToValueAtTime(0.18, at + 0.01);
      gain.gain.exponentialRampToValueAtTime(0.0001, at + ms / 1000);
      osc.connect(gain).connect(audioCtx.destination);
      osc.start(at);
      osc.stop(at + ms / 1000 + 0.02);
      at += ms / 1000 + 0.06;
    }
  }

  // ---------------------------------------------------------- UI state
  const els = {
    tag: $("battletag"), toggle: $("scan-toggle"), scanNow: $("scan-now"),
    clear: $("clear"), scanStatus: $("scan-status"), status: $("status"),
    verdict: $("verdict"), score: $("score"), lanes: $("lanes"),
    swap: $("swap"), body: $("roster-body"),
    banSelected: $("ban-selected"), banOpen: $("ban-list-open"),
    sound: $("sound-toggle"), manual: $("manual-names"),
    manualLookup: $("manual-lookup"), region: $("region"),
    screenScan: $("screen-scan"), screenWatch: $("screen-watch"),
    screenScanHint: $("screen-scan-hint"),
    screenScanStatus: $("screen-scan-status"),
    ocrRegionSet: $("ocr-region-set"),
    ocrRegionReset: $("ocr-region-reset"),
    ocrRegionStatus: $("ocr-region-status"),
    ocrRegionPanel: $("ocr-region-panel"),
    ocrRegionPreview: $("ocr-region-preview"),
    ocrRegionBox: $("ocr-region-box"),
    ocrRegionBox2: $("ocr-region-box-2"),
    ocrRegionDefault: $("ocr-region-default"),
    ocrRegionFull: $("ocr-region-full"),
    ocrRegionDone: $("ocr-region-done"),
    proxy: $("proxy"), proxySave: $("proxy-save"),
    proxyReset: $("proxy-reset"), banDialog: $("ban-dialog"),
    banEntries: $("ban-entries"), banAddName: $("ban-add-name"),
    banAdd: $("ban-add"), banClose: $("ban-close"),
    menu: $("context-menu"),
    finderOpen: $("finder-open"), finder: $("finder"),
    finderName: $("finder-name"), finderSearch: $("finder-search"),
    finderClose: $("finder-close"), finderStatus: $("finder-status"),
    finderResults: $("finder-results"),
    tagHint: $("tag-hint"), tagHintFind: $("tag-hint-find"),
    autoOff: $("auto-off"),
    ocrDebug: $("ocr-debug"), ocrDebugOut: $("ocr-debug-out"),
    hopHistory: $("hop-history"),
    hopHistoryList: $("hop-history-list"),
  };
  let scanningOn = config.scanning;
  let rosterSource = "none"; // lobby | manual | watch | none
  let lastRosterKey = null;
  let wasInLobby = false;
  let currentSession = null;
  let lastScanSummary = null;
  let lastScanFeedback = null; // {keys:Set, text}
  let selectedKey = null;
  let rowPlayers = new Map();  // key -> {raw, p}
  let lastFeedItems = null;    // newest lobby-feed items (finder reuses)
  let lastFeedAt = 0;
  let lastFeedObservedAt = null; // feed snapshot time, epoch ms
  const feedScheduler = new FeedPollScheduler();
  let noLobbyStreak = 0;       // consecutive scans with a tag, no lobby
  const alertTracker = new AlertTracker(
    selfNameFromBattletag(config.battletag));
  const gameStartDetector = new GameStartDetector();
  let hopHistory = [];        // capped/deduped, see recordHopHistory
  let slotRaceByName = {};    // normalized name -> selected race
  let ocrDebugOn = false;

  const setStatus = (text) => { els.status.textContent = text; };
  function setScreenScanStatus(text) {
    // Screen-scan feedback goes to the main status line AND mirrored
    // next to the button: #status sits far above the manual-names
    // section, so a user who just clicked down there would never see
    // it change (live-tested Dec 22, 2026: "does nothing I can see").
    setStatus(text);
    if (els.screenScanStatus) els.screenScanStatus.textContent = text;
  }
  function refreshScanStatus() {
    els.scanStatus.textContent = scanStatusLine(
      scanningOn, lastScanSummary, formatFeedAge(lastFeedObservedAt));
  }
  function noteScan(summary) {
    lastScanSummary = summary;
    refreshScanStatus();
  }
  function noteFeedPayload(payload) {
    // Every feed fetch (watcher + finder) feeds the age indicator and
    // the poll scheduler, whoever fetched it. A payload without a
    // usable timestamp doesn't erase the last known snapshot time —
    // the age just keeps counting up, which is the honest reading.
    const observedAt = feedObservedAt(payload, config.region_id);
    if (observedAt !== null) {
      lastFeedObservedAt = observedAt;
      feedScheduler.observe(observedAt / 1000);
    }
    refreshScanStatus();
  }
  // Keep the age counting up between polls (idle polls may be ~a
  // refresh cycle apart). Cheap: one text update per second.
  setInterval(refreshScanStatus, 1000);

  const roster = new RosterScout(render);
  function render(entries) {
    const grouped = {};
    const rowHtml = [];
    rowPlayers = new Map();
    // Direct opponent row: opponent in your slot, only when slot
    // order is known (lobby feed / watch OCR, not manual names).
    const slotOrderKnown = rosterSource === "lobby" ||
      rosterSource === "watch";
    const selfNameEarly = selfNameFromBattletag(els.tag.value);
    let directKey = null;
    if (slotOrderKnown) {
      const mine = entries.filter((e) => e.label === "Your team");
      const opps = entries.filter((e) => e.label === "Opponents");
      const idx = mine.findIndex((e) =>
        stripClan(e.raw).toLowerCase() === selfNameEarly.toLowerCase());
      if (idx >= 0 && idx < opps.length) directKey = opps[idx].key;
    }
    for (const [kind, e] of rosterDisplayRows(entries)) {
      if (kind === "section") {
        rowHtml.push(`<tr class="section"><td colspan="11">──── ` +
          `${escapeHtml(e.toUpperCase())} ────</td></tr>`);
        continue;
      }
      const p = { ...(e.data || { name: e.raw, query: e.raw,
                                  found: null, pending: true }) };
      p.banned = Boolean(e.banned);
      p.slot_race = slotRaceByName[normalizeOcrName(e.raw)] || null;
      p.seen_flag = history.flagFor(e.raw, e.handle, currentSession);
      (grouped[e.label] = grouped[e.label] || []).push(p);
      rowPlayers.set(e.key, { raw: e.raw, p });
      const tag = playerColor(p);
      const form = p.recent_changes
        ? p.recent_changes.map((c) => (c >= 0 ? "+" : "") + c).join(" ")
        : "";
      const recentW = p.recent_games
        ? `${p.recent_win_pct}% (${p.recent_wins}/${p.recent_games})` : "—";
      const arcade = p.arcade_ds_games;
      const isDirect = e.key === directKey;
      const isTeammate = e.label === "Your team" &&
        stripClan(e.raw).toLowerCase() !== selfNameEarly.toLowerCase();
      const cells = [
        (isDirect ? "🎯 " : "") + (p.banned ? "⛔ " : "") +
          (p.name || p.query || "?"),
        p.rating ?? "—",
        p.position || "—",
        p.winrate || "—",
        recentW,
        p.games || "—",
        (arcade !== null && arcade !== undefined)
          ? arcade.toLocaleString("en-US") : "—",
        p.main_commander || "—",
        form,
      ];
      const flags = playerFlags(p, isTeammate);
      if (isDirect) flags.unshift("🎯 direct opponent");
      rowHtml.push(
        `<tr class="player ${tag}${e.key === selectedKey ? " selected" : ""}` +
        `${isDirect ? " direct-opp" : ""}" ` +
        `data-key="${escapeHtml(e.key)}">` +
        cells.map((c) => `<td>${escapeHtml(c)}</td>`).join("") +
        `<td class="flags">${escapeHtml(flags.join("; "))}</td>` +
        `<td><button type="button" class="ban-btn" data-ban-key="` +
        `${escapeHtml(e.key)}" title="Mark/unmark as bad">⛔</button></td></tr>`);
    }
    els.body.innerHTML = rowHtml.length ? rowHtml.join("") :
      `<tr class="empty"><td colspan="11">No lobby yet — join a public ` +
      `Direct Strike lobby, or use manual names below.</td></tr>`;

    const selfName = selfNameFromBattletag(els.tag.value);
    alertTracker.selfName = selfName.toLowerCase();
    let text = rosterVerdict(grouped, selfName, slotOrderKnown);
    const pending = entries.filter((e) => e.stage === "pending").length;
    const fast = entries.filter((e) => e.stage === "fast").length;
    if (pending) {
      setStatus(`Looking up ${pending} player(s)…`);
      if (text) text += ` (still looking up ${pending}…)`;
    } else if (fast) {
      setStatus("Ratings in — loading Recent W%…");
    } else if (entries.length) {
      if (lastScanFeedback &&
          lastScanFeedback.keys.size === entries.length &&
          entries.every((e) => lastScanFeedback.keys.has(e.key))) {
        setStatus(lastScanFeedback.text);
      } else {
        setStatus("Done. " + new Date().toLocaleTimeString("en-GB"));
      }
    }
    els.verdict.textContent = text;
    if (grouped["Your team"] && grouped["Opponents"] &&
        (rosterSource === "watch" || rosterSource === "lobby")) {
      const teams = [grouped["Your team"], grouped["Opponents"]]
        .map((team) => team.map((p) => p.name || p.query));
      const full = teams.flat().length >= 6;
      hopHistory = recordHopHistory(hopHistory, {
        teams, verdict: text, live: true, full,
        state: full ? "full — countdown/starting" : "forming",
      });
      renderHopHistory();
    }
    const bannedAlert = ["Your team", TEAMS_UNKNOWN_LABEL].some((label) =>
      (grouped[label] || []).some((p) => p.banned &&
        stripClan(p.name || "").toLowerCase() !== selfName.toLowerCase()));
    els.verdict.classList.toggle("alert", bannedAlert);

    if ("Your team" in grouped && "Opponents" in grouped) {
      // Lanes need slot order: feed rosters have it, and watch OCR
      // reads each team top-to-bottom in slot order. Manual names
      // may be typed in any order, so no lanes there.
      const metrics = lobbyMetrics(grouped["Your team"], grouped["Opponents"],
                                   rosterSource === "lobby" ||
                                   rosterSource === "watch", selfName);
      els.score.textContent = formatLobbyMetrics(metrics);
      els.score.style.color = metrics.color;
      els.lanes.innerHTML = metrics.lanes.length
        ? "<strong>Lanes (direct cross):</strong> " + metrics.lanes.map(
            (lane) => `<span class="lane-${lane.result}">` +
              `${escapeHtml(laneText(lane))}</span>`).join(" · ")
        : "";
      els.swap.textContent = metrics.swap ? metrics.swap.text : "";
      els.swap.hidden = !metrics.swap;
    } else {
      els.score.textContent = "";
      els.lanes.innerHTML = "";
      els.swap.hidden = true;
    }
    for (const [kind] of alertTracker.update(grouped, config.sound_enabled)) {
      playAlert(kind);
    }
  }

  // ---------------------------------------------------------- watcher
  let manualRequested = false;
  let scanBusy = false;
  let wakeResolve = null;
  const wake = () => { if (wakeResolve) { wakeResolve(); wakeResolve = null; } };
  const sleepWake = (ms) => new Promise((resolve) => {
    const timer = setTimeout(() => { wakeResolve = null; resolve(); }, ms);
    wakeResolve = () => { clearTimeout(timer); resolve(); };
  });

  async function runScan(manual) {
    const tag = els.tag.value.trim();
    if (!tag) {
      if (manual) {
        setStatus("Enter your BattleTag above first (Name#1234), " +
                  "then join a lobby.");
      }
      return true; // nothing to poll for yet; not a feed error
    }
    if (tag !== config.battletag) {
      config.battletag = tag;
      saveConfig();
      alertTracker.selfName = selfNameFromBattletag(tag).toLowerCase();
      noLobbyStreak = 0;
      els.tagHint.hidden = true;
    }
    try {
      const text = await proxyFetch(
        "https://sc2arcade.com/api/v2/lobbies/open", looksLikeJson);
      const payload = JSON.parse(text);
      const items = payload.items || [];
      lastFeedItems = items;
      lastFeedAt = Date.now();
      noteFeedPayload(payload);
      const result = scanLobbyResult(items, config.battletag,
                                     config.region_id, payload);
      const when = new Date().toLocaleTimeString("en-US");
      noteScan(result.found
        ? `last scan ${when} — lobby found (${result.player_count} players)`
        : `last scan ${when} — no lobby`);
      if (config.auto_off_on_game_start &&
          gameStartDetector.noteFeed({
            found: result.found,
            playerCount: result.player_count,
            seatsTaken: result.seats_taken,
            seatsCapacity: result.seats_capacity,
            observedAtMs: result.feed_observed_at
              ? result.feed_observed_at * 1000 : null,
          }) === "game-start") {
        autoOffOnGameStart("feed");
        return true;
      }
      if (feedShouldYieldToWatch(Boolean(watchState),
                                 Boolean(watchState &&
                                         watchState.hasRoster))) {
        // Watch mode is showing an instant roster from the user's own
        // screen; the laggy feed must not overwrite it (or reset
        // alerts/history under it). Feed age/finder still update.
        // But feed exact names can correct OCR spellings when the
        // feed roster substantially matches the watch roster.
        if (result.found && watchState.guard &&
            watchState.guard.appliedTeams) {
          const feedTeams = Object.values(result.named_teams || {});
          const cc = crossCheckFeedNames(
            watchState.guard.appliedTeams, feedTeams);
          if (cc.corrections > 0) {
            watchState.guard.appliedTeams = cc.teams;
            watchState.appliedKey = cc.teams.map((block) =>
              block.map((n) => stripClan(n).toLowerCase())
                .join(",")).join("|");
            roster.setRoster({ "Your team": cc.teams[0],
                               "Opponents": cc.teams[1] });
          }
        }
        wasInLobby = true;
        return true;
      }
      if (result.found) {
        noLobbyStreak = 0;
        els.tagHint.hidden = true;
        const named = result.named_teams;
        const changed = result.roster_key !== lastRosterKey;
        lastRosterKey = result.roster_key;
        let session;
        if (result.lobby_id) session = `lobby:${result.lobby_id}`;
        else if (!wasInLobby || !currentSession) {
          session = `session:${Math.floor(Date.now() / 1000)}`;
        } else session = currentSession;
        if (session !== currentSession) alertTracker.reset();
        currentSession = session;
        // Seed the watch guard with feed ground truth (Dec 27
        // nosyturnip): Watch armed but no roster yet means the
        // first OCR read would otherwise replace this exact
        // feed roster wholesale. Seeded, the union merge
        // carries feed names through weak OCR reads.
        if (watchState && !watchState.hasRoster) {
          if (!watchState.guard) {
            watchState.guard = createWatchGuard();
          }
          const feedNames = ["Your team", "Opponents"].map(
            (label) => (named[label] || []).map(
              (item) => Array.isArray(item) ? item[0] : item));
          watchState.guard.appliedTeams = feedNames;
          watchState.guard.appliedKey = feedNames.map((block) =>
            block.map((n) => stripClan(n).toLowerCase())
              .join(",")).join("|");
          watchState.guard.appliedAt = Date.now();
          watchState.appliedKey = watchState.guard.appliedKey;
        }
        history.recordLobby(named, session, config.battletag);
        if (manual || changed) rosterSource = "lobby";
        wasInLobby = true;
        if (manual) {
          const keys = new Set(Object.values(named).flat()
            .map((item) => stripClan(
              Array.isArray(item) ? item[0] : item).toLowerCase()));
          lastScanFeedback = {
            keys, text: scanStatusText(result, config.battletag) };
          roster.setRoster(named);
          setStatus(lastScanFeedback.text);
        } else if (changed) {
          setStatus(`Lobby found (${result.map_name}, ` +
            `${result.seats_taken}/${result.seats_capacity}) — looking up…`);
          roster.setRoster(named);
        }
      } else {
        lastRosterKey = null;
        noLobbyStreak += 1;
        // A full tag that never finds a lobby may be the Battle.net tag
        // while the feed lists a different number (or the region is
        // wrong). Hint at the finder, but don't nag: only after a manual
        // scan, or ~15s of auto-scanning, and never while it's open.
        if (/#\d+\s*$/.test(tag) && els.finder.hidden &&
            (manual || noLobbyStreak >= 8)) {
          els.tagHint.hidden = false;
        }
        if (manual) {
          lastScanFeedback = null;
          setStatus(scanStatusText(result, config.battletag));
        } else if (wasInLobby) {
          setStatus("No public lobby with your BattleTag right now. " +
            "Join a Direct Strike lobby… " +
            new Date().toLocaleTimeString("en-GB"));
        }
        wasInLobby = false;
      }
      return true;
    } catch (e) {
      const when = new Date().toLocaleTimeString("en-US");
      noteScan(`last scan ${when} — feed error`);
      if (manual) {
        setStatus(`Scanned ${when} — lobby feed error: ${e.message}`);
      }
      return e;
    }
  }
  async function watch() {
    let delay = LOBBY_POLL_SECONDS;
    for (;;) {
      if (!scanningOn && !manualRequested) {
        await sleepWake(500);
        continue;
      }
      const manual = manualRequested;
      manualRequested = false;
      const outcome = await runScan(manual);
      if (outcome === true) {
        // In a lobby: normal 2s cadence. Idle: align to sc2arcade's
        // refresh cycle (feed content cannot change between their
        // snapshots). Manual scans wake this sleep immediately.
        delay = feedScheduler.nextDelay(Date.now() / 1000, wasInLobby);
      } else {
        delay = Math.min(LOBBY_POLL_MAX_SECONDS, delay * 2);
        if (!manual) {
          setStatus(`Lobby feed error: ${outcome.message} ` +
                    `(retrying in ${delay.toFixed(0)}s)`);
        }
      }
      if (manual) {
        scanBusy = false;
        els.scanNow.disabled = false;
        els.scanNow.textContent = "🔍 Scan lobby now (F5)";
      }
      await sleepWake(delay * 1000);
    }
  }
  function manualScan() {
    ensureAudio();
    if (scanBusy) { setStatus("Scan already running…"); return; }
    scanBusy = true;
    els.scanNow.disabled = true;
    els.scanNow.textContent = "🔍 Scanning…";
    setStatus("Scanning lobby feed…");
    manualRequested = true;
    wake();
  }

  // ---------------------------------------------------------- controls
  function applyScanningUi() {
    els.toggle.textContent = scanningOn
      ? "● Automatic Scanning: ON" : "○ Automatic Scanning: OFF — turn on to scout";
    els.toggle.className = "toggle " + (scanningOn ? "on" : "off primary-action");
    els.toggle.setAttribute("aria-pressed", String(scanningOn));
    refreshScanStatus();
  }
  function setScanning(on, statusText) {
    scanningOn = on;
    config.scanning = on;
    saveConfig();
    applyScanningUi();
    if (statusText) setStatus(statusText);
    wake();
  }
  function autoOffOnGameStart(source) {
    // Game started: stop polling/watching (kind to the APIs). The
    // roster stays on screen; scanning/watch re-arm with one click
    // next lobby. Watch preference is kept so its button offers
    // re-arm. Persisted scanning goes OFF too — opt-in every time.
    const wasWatching = Boolean(watchState);
    if (watchState) stopWatch("game-start",
      "👁 Game started — screen watch stopped. Click " +
      "👁 Watch my screen next lobby to re-arm.");
    setScanning(false,
      `🎮 Game started (detected via ${source}) — scanning` +
      `${wasWatching ? " and screen watch" : ""} turned OFF to be ` +
      "kind to the APIs. Turn ● Automatic Scanning back on next lobby.");
    console.debug("[game-start] auto-off via", source);
  }
  els.toggle.addEventListener("click", () => {
    setScanning(!scanningOn, scanningOn
      ? "Automatic Scanning OFF — no auto-polling. 🔍 Scan lobby now still works one-shot."
      : `Automatic Scanning ON — polling lobby feed every ${LOBBY_POLL_SECONDS}s. ` +
        "It turns itself off when your game starts (Settings).");
  });
  els.scanNow.addEventListener("click", manualScan);
  document.addEventListener("keydown", (e) => {
    if (e.key === "F5" || (e.ctrlKey && e.key.toLowerCase() === "r")) {
      e.preventDefault();
      manualScan();
    }
  });
  function renderHopHistory() {
    if (!els.hopHistory || !els.hopHistoryList) return;
    els.hopHistory.hidden = !hopHistory.length;
    const now = Date.now();
    els.hopHistoryList.innerHTML = hopHistory.map((h) => {
      const ageS = Math.max(0,
        Math.round((now - h.lastSeenAt) / 1000));
      const names = h.teams.flat()
        .map((n) => stripClan(n)).join(", ");
      const verdict = (h.verdict || "").split(". ")[0];
      return `<li><strong>${escapeHtml(h.state || "")}</strong> ` +
        `${ageS}s ago · ${escapeHtml(names)}` +
        (h.visits > 1 ? ` · ×${h.visits} visits` : "") +
        `<br><span class="hop-verdict">${escapeHtml(verdict)}` +
        `</span></li>`;
    }).join("");
  }
  if (els.ocrDebug) {
    els.ocrDebug.addEventListener("click", () => {
      ocrDebugOn = !ocrDebugOn;
      els.ocrDebug.classList.toggle("off", !ocrDebugOn);
      els.ocrDebug.classList.toggle("on", ocrDebugOn);
      els.ocrDebug.setAttribute("aria-pressed", String(ocrDebugOn));
      if (els.ocrDebugOut) {
        els.ocrDebugOut.hidden = !ocrDebugOn;
        if (ocrDebugOn) {
          els.ocrDebugOut.textContent =
            (watchState && watchState.lastDebugText) ||
            "no OCR pass yet — join a lobby / wait for frame change";
        }
      }
    });
  }
  els.clear.addEventListener("click", () => {
    roster.clear();
    els.manual.value = "";
    lastRosterKey = null;
    lastScanFeedback = null;
    rosterSource = "none";
    selectedKey = null;
    noLobbyStreak = 0;
    els.tagHint.hidden = true;
    alertTracker.reset();
    setStatus(clearStatusText(scanningOn));
  });
  els.tag.addEventListener("change", () => {
    config.battletag = els.tag.value.trim();
    saveConfig();
    alertTracker.selfName =
      selfNameFromBattletag(config.battletag).toLowerCase();
    lastRosterKey = null;
    noLobbyStreak = 0;
    els.tagHint.hidden = true;
    wake();
  });
  function lookupManualNames() {
    const blocks = els.manual.value.split(/\n[ \t]*\n/)
      .map((b) => b.trim()).filter(Boolean);
    const teams = {};
    blocks.slice(0, 2).forEach((block, i) => {
      teams[i === 0 ? "Your team" : "Opponents"] =
        block.split("\n").map((ln) => ln.trim()).filter(Boolean);
    });
    if (Object.keys(teams).length) {
      lastRosterKey = null;
      lastScanFeedback = null;
      rosterSource = "manual";
      setStatus("Looking up…");
      roster.setRoster(teams);
      return true;
    }
    return false;
  }
  els.manualLookup.addEventListener("click", lookupManualNames);

  // ---------------------------------------------------------- screen scan
  /* Screenshot OCR: the feed-lag killer. The sc2arcade snapshot can
   * be ~30-50s old, but your own lobby screen is instant — including
   * when you host, and in private lobbies the feed never sees.
   * getDisplayMedia grabs ONE frame from the window/tab/screen you
   * pick, the track stops immediately, and Tesseract.js OCRs the
   * frame locally: the screenshot never leaves this browser.
   * Tesseract.js loads lazily from CDN on first use only, so the
   * page itself stays light. Paste/drop of a screenshot image runs
   * the same OCR path. */
  const TESSERACT_CDN =
    "https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js";
  let tesseractWorkerPromise = null;
  let screenScanBusy = false;
  let screenScanGeneration = 0; // invalidates a timed-out picker
  let watchState = null;        // persistent watch state, when active
  let watchGeneration = 0;      // invalidates a timed-out watch picker
  let regionBusy = false;       // OCR-box preview capture in flight
  let regionPreviewLive = false; // preview shows the watch video

  // ---------------------------------------------------------- OCR boxes
  /* Watch/scan OCR and change detection operate ONLY inside
   * config.ocr_regions ([Team1 box, Team2 box]; null = full frame).
   * Each box OCRs separately; box identity is the team assignment,
   * re-derived every read. Paste/drop deliberately OCRs the whole
   * image: a screenshot may already be cropped to the roster. */
  function applyOcrRegionUi() {
    if (els.ocrRegionStatus) {
      els.ocrRegionStatus.textContent =
        "🎯 " + ocrRegionsLabel(config.ocr_regions) +
        ". Paste/drop screenshots are read whole.";
    }
    positionOcrRegionBoxes(config.ocr_regions);
  }
  function positionOneBox(el, region) {
    if (!el) return;
    const r = normalizeOcrRegion(region);
    el.hidden = !r;
    if (!r) return;
    el.style.left = `${r.x * 100}%`;
    el.style.top = `${r.y * 100}%`;
    el.style.width = `${r.w * 100}%`;
    el.style.height = `${r.h * 100}%`;
  }
  function positionOcrRegionBoxes(regions) {
    const rs = normalizeOcrRegions(regions);
    positionOneBox(els.ocrRegionBox, rs && rs[0]);
    positionOneBox(els.ocrRegionBox2, rs && rs[1]);
  }
  function setOcrRegions(regions, message) {
    config.ocr_regions = normalizeOcrRegions(regions);
    saveConfig();
    applyOcrRegionUi();
    if (watchState) {
      // Re-read immediately under the new boxes; old signatures and
      // cached box texts were computed over different pixels.
      watchState.lastSignatures = null;
      watchState.boxTexts = [null, null];
      watchState.lastOcrAt = 0;
      watchState.lastCheckAt = 0;
      maybeWatchOcr(watchState);
    }
    if (message) setScreenScanStatus(message);
  }
  function cropCanvasToRegion(source, region) {
    const rect = ocrRegionPixels(region, source.width, source.height);
    if (!rect) return source;
    if (rect.sx === 0 && rect.sy === 0 &&
        rect.sw === source.width && rect.sh === source.height) {
      return source;
    }
    const canvas = document.createElement("canvas");
    canvas.width = rect.sw;
    canvas.height = rect.sh;
    canvas.getContext("2d").drawImage(
      source, rect.sx, rect.sy, rect.sw, rect.sh, 0, 0, rect.sw, rect.sh);
    return canvas;
  }
  function closeOcrRegionPanel() {
    if (!els.ocrRegionPanel) return;
    els.ocrRegionPanel.hidden = true;
    [...els.ocrRegionPreview.children].forEach((child) => {
      if (child !== els.ocrRegionBox && child !== els.ocrRegionBox2) {
        child.remove();
      }
    });
    regionPreviewLive = false;
  }
  function openOcrRegionPanel(media) {
    closeOcrRegionPanel();
    els.ocrRegionPreview.prepend(media);
    els.ocrRegionPanel.hidden = false;
    applyOcrRegionUi();
    els.ocrRegionPanel.scrollIntoView(
      { behavior: "smooth", block: "nearest" });
  }
  async function capturePreviewCanvas() {
    const stream = await requestDisplayStream();
    try {
      const video = document.createElement("video");
      video.muted = true;
      video.playsInline = true;
      video.srcObject = stream;
      await video.play();
      await Promise.race([
        video.requestVideoFrameCallback
          ? new Promise((resolve) =>
              video.requestVideoFrameCallback(resolve))
          : new Promise((resolve) => setTimeout(resolve, 300)),
        new Promise((_, reject) => setTimeout(() => reject(new Error(
          "no frame arrived from the shared window (is it " +
          "minimized?)")), 5000)),
      ]);
      if (!video.videoWidth || !video.videoHeight) {
        throw new Error("shared window produced an empty frame");
      }
      const canvas = document.createElement("canvas");
      canvas.width = video.videoWidth;
      canvas.height = video.videoHeight;
      canvas.getContext("2d").drawImage(video, 0, 0);
      video.srcObject = null;
      return canvas;
    } finally {
      stream.getTracks().forEach((track) => track.stop());
    }
  }
  async function openOcrRegionSetter() {
    if (regionBusy) return;
    if (watchState) {
      regionPreviewLive = true;
      openOcrRegionPanel(watchState.video);
      setScreenScanStatus(
        "🎯 Drag each team box to move it, drag its bottom-right " +
        "corner to resize, or drag elsewhere to redraw Team 1. " +
        ocrRegionsLabel(config.ocr_regions) + ".");
      return;
    }
    if (screenScanBusy) {
      setScreenScanStatus("📷 A screen scan is already running — " +
                          "wait for it to finish, then set the boxes.");
      return;
    }
    if (!navigator.mediaDevices ||
        !navigator.mediaDevices.getDisplayMedia) {
      setScreenScanStatus(
        "🎯 Screen capture isn't available in this browser, so the " +
        "boxes can't be previewed here. The default team boxes " +
        "still apply to watch/scan where capture works.");
      return;
    }
    regionBusy = true;
    els.ocrRegionSet.disabled = true;
    setScreenScanStatus(
      "🎯 Opening screen picker — pick your StarCraft II window " +
      "to preview the OCR boxes…");
    try {
      const canvas = await capturePreviewCanvas();
      openOcrRegionPanel(canvas);
      setScreenScanStatus(
        "🎯 Drag each team box to move it, drag its bottom-right " +
        "corner to resize. " + ocrRegionsLabel(config.ocr_regions) +
        ".");
    } catch (e) {
      console.warn("[ocr-region] preview capture failed", e);
      setScreenScanStatus(screenCaptureErrorText(e));
    } finally {
      regionBusy = false;
      els.ocrRegionSet.disabled = false;
    }
  }
  if (els.ocrRegionSet) {
    const defaultRegions = () =>
      DEFAULT_OCR_REGIONS.map((r) => ({ ...r }));
    els.ocrRegionSet.addEventListener("click", openOcrRegionSetter);
    els.ocrRegionReset.addEventListener("click", () => {
      setOcrRegions(defaultRegions(),
        "🎯 OCR boxes reset to the default team boxes.");
    });
    els.ocrRegionDefault.addEventListener("click", () => {
      setOcrRegions(defaultRegions(),
        "🎯 Using the default team boxes.");
    });
    els.ocrRegionFull.addEventListener("click", () => {
      setOcrRegions(null,
        "🎯 OCR boxes off — full frame. Menu/settings text can " +
        "read as players; the default team boxes are safer.");
    });
    els.ocrRegionDone.addEventListener("click", () => {
      closeOcrRegionPanel();
      setScreenScanStatus("🎯 " + ocrRegionsLabel(config.ocr_regions) +
                          " — saved.");
    });
    // Drag: inside a box moves it, near its bottom-right corner
    // resizes it, elsewhere redraws the nearer team box. Saved on
    // release and applied to a running watch at once.
    let drag = null; // {index, mode, start, orig}
    const previewFraction = (e) => {
      const rect = els.ocrRegionPreview.getBoundingClientRect();
      return {
        x: (e.clientX - rect.left) / Math.max(1, rect.width),
        y: (e.clientY - rect.top) / Math.max(1, rect.height),
      };
    };
    const currentRegions = () =>
      normalizeOcrRegions(config.ocr_regions) || defaultRegions();
    els.ocrRegionPreview.addEventListener("pointerdown", (e) => {
      const at = previewFraction(e);
      const regions = currentRegions();
      let index = regions.findIndex((r) =>
        at.x >= r.x && at.x <= r.x + r.w &&
        at.y >= r.y && at.y <= r.y + r.h);
      let mode = "move";
      if (index < 0) {
        index = at.y < 0.36 ? 0 : 1; // redraw nearer team panel
        mode = "draw";
      } else {
        const r = regions[index];
        if (Math.abs(at.x - (r.x + r.w)) < 0.035 &&
            Math.abs(at.y - (r.y + r.h)) < 0.05) mode = "resize";
      }
      drag = { index, mode, start: at, orig: { ...regions[index] } };
      els.ocrRegionPreview.setPointerCapture(e.pointerId);
      e.preventDefault();
    });
    const dragRegion = (at) => {
      const o = drag.orig;
      if (drag.mode === "draw") return ocrRegionFromDrag(drag.start, at);
      if (drag.mode === "resize") {
        return normalizeOcrRegion({
          x: o.x, y: o.y,
          w: Math.max(OCR_REGION_MIN, at.x - o.x),
          h: Math.max(OCR_REGION_MIN, at.y - o.y) });
      }
      return normalizeOcrRegion({
        x: o.x + at.x - drag.start.x, y: o.y + at.y - drag.start.y,
        w: o.w, h: o.h });
    };
    els.ocrRegionPreview.addEventListener("pointermove", (e) => {
      if (!drag) return;
      const regions = currentRegions();
      regions[drag.index] = dragRegion(previewFraction(e));
      positionOcrRegionBoxes(regions);
    });
    const finishDrag = (e) => {
      if (!drag) return;
      const at = previewFraction(e);
      const region = dragRegion(at);
      const tooSmall = drag.mode === "draw" &&
        (Math.abs(at.x - drag.start.x) < OCR_REGION_MIN ||
         Math.abs(at.y - drag.start.y) < OCR_REGION_MIN);
      const index = drag.index;
      drag = null;
      if (region && !tooSmall) {
        const regions = currentRegions();
        regions[index] = region;
        setOcrRegions(regions,
          `🎯 Team ${index + 1} OCR box saved — ` +
          ocrRegionsLabel(regions) + ".");
      } else {
        applyOcrRegionUi();
        setScreenScanStatus(
          "🎯 That drag was too small to be a box — keeping " +
          ocrRegionsLabel(config.ocr_regions).toLowerCase() + ".");
      }
    };
    els.ocrRegionPreview.addEventListener("pointerup", finishDrag);
    els.ocrRegionPreview.addEventListener("pointercancel", () => {
      drag = null;
      applyOcrRegionUi();
    });
  }

  async function requestDisplayStream() {
    // Steer the picker toward window surfaces (displayMediaConstraints);
    // a browser that chokes on the hint options gets plain constraints.
    // The window choice itself is always the user's — no API can
    // preselect the StarCraft II client.
    try {
      return await navigator.mediaDevices.getDisplayMedia(
        displayMediaConstraints());
    } catch (e) {
      if (e && e.name === "TypeError") {
        console.warn("[screen-scan] hinted constraints rejected, " +
                     "retrying plain", e);
        return navigator.mediaDevices.getDisplayMedia(
          { video: { frameRate: 5 }, audio: false });
      }
      throw e;
    }
  }

  function loadTesseract() {
    if (window.Tesseract) return Promise.resolve(window.Tesseract);
    return new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = TESSERACT_CDN;
      script.onload = () => window.Tesseract
        ? resolve(window.Tesseract)
        : reject(new Error("OCR engine loaded but unavailable"));
      script.onerror = () =>
        reject(new Error("couldn't load the OCR engine from CDN"));
      document.head.append(script);
    });
  }
  function preprocessOcrCanvas(canvas) {
    // Grayscale + upscale small crops + black border. Grayscale
    // is the Dec 27 fix: at the live 1920-wide frame scale the
    // color crop read "Gi:21" for Jonas(Host), grayscale 92
    // (EMPTY unaffected, 95 both ways). The Dec 24 color win
    // was measured at full 4K, which the live path never sees.
    const factor = ocrUpscaleFactor(canvas.height);
    const border = 10;
    const out = document.createElement("canvas");
    out.width = canvas.width * factor + border * 2;
    out.height = canvas.height * factor + border * 2;
    const ctx = out.getContext("2d");
    ctx.fillStyle = "#000";
    ctx.fillRect(0, 0, out.width, out.height);
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(canvas, border, border,
                  canvas.width * factor, canvas.height * factor);
    const img = ctx.getImageData(0, 0, out.width, out.height);
    ocrGrayscaleRgba(img.data);
    ctx.putImageData(img, 0, 0);
    return out;
  }
  async function ocrCanvas(canvas, quiet = false, psm = OCR_FULL_PSM) {
    return (await ocrCanvasDetail(canvas, quiet, psm)).text;
  }
  async function ocrCanvasDetail(canvas, quiet = false,
                                 psm = OCR_FULL_PSM) {
    console.debug("[screen-scan] OCR start",
                  `${canvas.width}x${canvas.height}`);
    const Tesseract = await loadTesseract();
    const logger = (m) => {
      // Watch mode OCRs repeatedly in the background; progress spam
      // there would churn the status line for no benefit.
      if (!quiet && m && m.status === "recognizing text" &&
          typeof m.progress === "number") {
        setScreenScanStatus(
          `📷 Reading names… ${Math.round(m.progress * 100)}%`);
      }
    };
    if (!tesseractWorkerPromise) {
      tesseractWorkerPromise = (async () => {
        // Dictionary DAWGs off at init (init-only params):
        // usernames aren't dictionary words; DAWG pull invented
        // yahoolian/teerex-shaped names.
        const worker = await Tesseract.createWorker(
          "eng", 1, { logger }, OCR_DAWG_CONFIG);
        return worker;
      })().catch((e) => { tesseractWorkerPromise = null; throw e; });
    }
    const worker = await tesseractWorkerPromise;
    await worker.setParameters({ tessedit_pageseg_mode: psm });
    const { data } = await worker.recognize(
      preprocessOcrCanvas(canvas), {}, { blocks: true });
    const text = ocrTextFromData(data);
    console.debug("[screen-scan] OCR done,",
                  `${text.length} chars of text`);
    return { text, words: ocrWordsFromData(data, 0),
             raw: (data && data.text) || "" };
  }
  async function ocrBoxSlots(frameCanvas, boxRegion, quiet = true,
                             debugSink = null) {
    // Per-slot name-line OCR (PSM 7): a slot crop cannot invent a
    // 4th player or merge rows. Returns box text, one slot/line.
    // Fallback (Dec 24 live failure): if per-slot yields fewer
    // names than whole-box PSM 11 OCR of the same box, use the
    // box read — narrow crops are offset-sensitive on live
    // window capture, the big box is not. Fallback runs only
    // when per-slot looks poor (<3 names and no EMPTY evidence
    // accounting for the gap), so the fast path stays fast.
    const lines = [];
    for (const slotRegion of slotCropRegions(boxRegion) || []) {
      const crop = cropCanvasToRegion(frameCanvas, slotRegion);
      const detail = await ocrCanvasDetail(crop, quiet, OCR_SLOT_PSM);
      lines.push(detail.text);
      if (debugSink) debugSink.push(
        `slot crop ${crop.width}x${crop.height} @` +
        `${slotRegion.x.toFixed(3)},${slotRegion.y.toFixed(3)} ` +
        `words=[${detail.words.map((w) =>
          `${w.text}:${Math.round(w.confidence)}`).join(" ")}] ` +
        `-> ${JSON.stringify(detail.text)}`);
    }
    const slotText = lines.join("\n");
    const slotNames = namesFromBoxText(slotText).length;
    const occ = boxOccupancyFromTexts([slotText, ""])[0];
    const accounted = slotNames + occ.empty + occ.ai >= 3;
    if (accounted && slotNames > 0) return slotText;
    const boxCrop = cropCanvasToRegion(frameCanvas, boxRegion);
    const boxDetail = await ocrCanvasDetail(boxCrop, quiet,
                                            OCR_FULL_PSM);
    const selfName = stripClan(els.tag.value).toLowerCase();
    const boxNames = namesFromBoxText(boxDetail.text, selfName).length;
    const chosen = chooseBoxOcrText(slotText, boxDetail.text, selfName);
    if (debugSink) debugSink.push(
      `box fallback ${boxCrop.width}x${boxCrop.height}: ` +
      `slot names=${slotNames} box names=${boxNames} ` +
      `-> ${chosen === boxDetail.text ? "BOX" : "slot"}`);
    return chosen;
  }
  function applyOcrText(text) {
    const names = extractNamesFromOcr(text);
    if (!names.length) {
      setScreenScanStatus("📷 No candidate names found — make sure " +
                "the lobby roster is visible inside the OCR boxes " +
                "(🎯 Set OCR boxes to adjust), or type names in the " +
                "manual box.");
      return;
    }
    const teams = extractTeamsFromOcr(text);
    if (teams) {
      const ordered = orientOcrTeams(
        teams, stripClan(els.tag.value).toLowerCase());
      els.manual.value = ordered[0].join("\n") + "\n\n" +
        ordered[1].join("\n");
      lookupManualNames();
      setScreenScanStatus(`📷 OCR found ${names.length} names, teams split — ` +
                "looking up. Fix any misreads in the manual box and " +
                "re-look-up.");
    } else {
      // No team headers read: don't guess the split (everyone would
      // render as your team). Fill the box and let the user split.
      els.manual.value = names.join("\n");
      setScreenScanStatus(`📷 OCR found ${names.length} names but couldn't ` +
                "read the team split — add a blank line between " +
                "teams in the manual box, then Look up.");
    }
    els.manual.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }
  function applyOcrBoxTexts(texts) {
    // One-shot scan with team boxes: assignment from box identity.
    const teams = teamsFromBoxTexts(texts);
    const names = teams.flat();
    if (!names.length) {
      setScreenScanStatus("📷 No candidate names found in the OCR " +
        "boxes — make sure the team panels are inside them " +
        "(🎯 Set OCR boxes to adjust), or type names manually.");
      return;
    }
    const ordered = orientOcrTeams(
      teams, stripClan(els.tag.value).toLowerCase());
    els.manual.value = ordered[0].join("\n") +
      (ordered[1].length ? "\n\n" + ordered[1].join("\n") : "");
    lookupManualNames();
    setScreenScanStatus(`📷 OCR found ${names.length} names in the ` +
      "team boxes — looking up. Fix any misreads in the manual " +
      "box and re-look-up.");
    els.manual.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }
  function screenScanReset(generation) {
    // Only the current scan may clear the busy state; a timed-out
    // picker settling late must not unlock a newer scan.
    if (generation !== undefined &&
        generation !== screenScanGeneration) return;
    screenScanBusy = false;
    els.screenScan.disabled = false;
  }
  async function ocrImageBlob(blob) {
    console.debug("[screen-scan] image paste/drop received");
    if (watchState) {
      setScreenScanStatus("👁 Watch mode is on and updates the " +
                          "roster automatically — stop watching " +
                          "first to use paste/drop.");
      return;
    }
    if (screenScanBusy) {
      setScreenScanStatus("📷 A screen scan is already running — " +
                          "wait for it to finish, then try again.");
      return;
    }
    const generation = ++screenScanGeneration;
    screenScanBusy = true;
    els.screenScan.disabled = true;
    try {
      setScreenScanStatus("📷 Loading OCR engine (first use only)…");
      const bitmap = await createImageBitmap(blob);
      const canvas = document.createElement("canvas");
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      canvas.getContext("2d").drawImage(bitmap, 0, 0);
      if (bitmap.close) bitmap.close();
      console.debug("[screen-scan] image frame",
                    `${canvas.width}x${canvas.height}`);
      // Paste/drop: whole image (may already be cropped); team
      // boxes apply to screen watch/scan only. See OCR boxes note.
      applyOcrText(await ocrCanvas(canvas));
    } catch (e) {
      console.warn("[screen-scan] image OCR failed", e);
      setScreenScanStatus(
        `📷 Screen scan failed (${(e && e.name) || "Error"}: ` +
        `${(e && e.message) || e}). Manual name entry below ` +
        "still works.");
    } finally {
      screenScanReset(generation);
    }
  }
  async function scanScreen() {
    console.debug("[screen-scan] button clicked, busy =",
                  screenScanBusy);
    if (watchState) {
      setScreenScanStatus("👁 Watch mode is on and updates the " +
                          "roster automatically — stop watching " +
                          "first to use the one-shot scan.");
      return;
    }
    if (screenScanBusy) {
      setScreenScanStatus("📷 A screen scan is already running — " +
                          "wait for it to finish, then try again.");
      return;
    }
    if (!navigator.mediaDevices ||
        !navigator.mediaDevices.getDisplayMedia) {
      console.warn("[screen-scan] getDisplayMedia unavailable");
      setScreenScanStatus(
        "📷 Screen capture isn't available in this browser " +
        "(needs HTTPS + a desktop browser). Paste or drop " +
        "a screenshot instead, or use manual names.");
      return;
    }
    const generation = ++screenScanGeneration;
    screenScanBusy = true;
    els.screenScan.disabled = true;
    // Visible feedback BEFORE the picker call, in the same frame as
    // the click: a click must never look like it did nothing.
    setScreenScanStatus("📷 Opening screen picker — pick your " +
                        "StarCraft II window…");
    let stream;
    let pickerSettled = false;
    // Safety net: in some browsers the picker promise never settles
    // (focus lost, picker dismissed by the OS). Without this the
    // busy flag would eat every later click silently.
    const pickerTimer = setTimeout(() => {
      if (pickerSettled || generation !== screenScanGeneration) return;
      console.warn("[screen-scan] picker did not settle in",
                   SCREEN_PICKER_TIMEOUT_MS, "ms — resetting");
      screenScanGeneration += 1; // invalidate the pending picker
      screenScanReset();
      setScreenScanStatus(
        "📷 The screen picker didn't respond — scan reset. " +
        "Click 📷 Scan my screen again, or paste/drop a lobby " +
        "screenshot onto this page instead.");
    }, SCREEN_PICKER_TIMEOUT_MS);
    try {
      stream = await requestDisplayStream();
    } catch (e) {
      pickerSettled = true;
      clearTimeout(pickerTimer);
      console.warn("[screen-scan] picker rejected",
                   (e && e.name) || e, (e && e.message) || "");
      screenScanReset(generation);
      if (generation === screenScanGeneration) {
        setScreenScanStatus(screenCaptureErrorText(e));
      }
      return;
    }
    pickerSettled = true;
    clearTimeout(pickerTimer);
    if (generation !== screenScanGeneration) {
      // Timed out while the picker was open and it resolved late:
      // stop sharing immediately, don't touch the newer state.
      console.warn("[screen-scan] picker resolved after timeout; " +
                   "stopping tracks");
      stream.getTracks().forEach((track) => track.stop());
      return;
    }
    console.debug("[screen-scan] picker resolved, tracks =",
                  stream.getTracks().length);
    try {
      setScreenScanStatus("📷 Grabbing one frame…");
      const video = document.createElement("video");
      video.muted = true;
      video.srcObject = stream;
      await video.play();
      // Wait for an actual frame before drawing, but never forever:
      // a minimized/occluded window may never deliver one.
      await Promise.race([
        video.requestVideoFrameCallback
          ? new Promise((resolve) =>
              video.requestVideoFrameCallback(resolve))
          : new Promise((resolve) => setTimeout(resolve, 300)),
        new Promise((_, reject) => setTimeout(() => reject(new Error(
          "no frame arrived from the shared window (is it " +
          "minimized?)")), 5000)),
      ]);
      const canvas = document.createElement("canvas");
      canvas.width = video.videoWidth;
      canvas.height = video.videoHeight;
      if (!canvas.width || !canvas.height) {
        throw new Error("shared window produced an empty frame");
      }
      canvas.getContext("2d").drawImage(video, 0, 0);
      video.srcObject = null;
      // One frame only: stop sharing before OCR even starts.
      stream.getTracks().forEach((track) => track.stop());
      console.debug("[screen-scan] frame grabbed",
                    `${canvas.width}x${canvas.height}`);
      setScreenScanStatus("📷 Loading OCR engine (first use only)…");
      // One-shot scan OCRs each team box separately (box identity
      // = team assignment); full frame falls back to header parse.
      const regions = normalizeOcrRegions(config.ocr_regions);
      if (regions) {
        const texts = [];
        for (const region of regions) {
          texts.push(await ocrBoxSlots(canvas, region, false));
        }
        applyOcrBoxTexts(texts);
      } else {
        applyOcrText(await ocrCanvas(canvas));
      }
    } catch (e) {
      console.warn("[screen-scan] frame/OCR failed", e);
      setScreenScanStatus(
        `📷 Screen scan failed (${(e && e.name) || "Error"}: ` +
        `${(e && e.message) || e}). Manual name entry below ` +
        "still works.");
    } finally {
      stream.getTracks().forEach((track) => track.stop());
      screenScanReset(generation);
    }
  }
  // ---------------------------------------------------------- screen watch
  /* Persistent watch: pick the StarCraft II window once, keep the
   * stream alive, re-OCR only when the picture changes, and apply
   * the roster when the extracted names/teams change. Frame-driven
   * via requestVideoFrameCallback so it keeps working while this
   * tab is backgrounded and SC2 is foreground — setInterval
   * throttles to 1/min in long-hidden tabs, frame callbacks and
   * the OCR worker do not. Timer fallback where rVFC is missing
   * (with that throttling limit). Frames are processed locally
   * and never uploaded; sharing stops on toggle-off, on Chrome's
   * own stop-sharing UI, or when the tab closes. */
  function applyWatchUi() {
    if (!els.screenWatch) return;
    const captureAvailable = Boolean(navigator.mediaDevices &&
      navigator.mediaDevices.getDisplayMedia);
    els.screenWatch.disabled = !captureAvailable;
    els.screenScan.disabled = !captureAvailable || Boolean(watchState);
    els.screenWatch.setAttribute("aria-pressed", String(Boolean(watchState)));
    if (watchState) {
      els.screenWatch.textContent = "⏹ Stop watching my screen";
      els.screenWatch.className = "toggle on";
    } else if (config.watch_preferred) {
      els.screenWatch.textContent = "👁 Watch my screen (click to re-arm)";
      els.screenWatch.className = "toggle off";
    } else {
      els.screenWatch.textContent = "👁 Watch my screen";
      els.screenWatch.className = "toggle off";
    }
  }
  function grabSignature(video, region) {
    // Change detection per team box only: menu animations or a
    // chat blinking outside the panels must not trigger OCR.
    const rect = ocrRegionPixels(region,
                                 video.videoWidth, video.videoHeight);
    const canvas = document.createElement("canvas");
    canvas.width = WATCH_SIGNATURE_W;
    canvas.height = WATCH_SIGNATURE_H;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (rect) {
      ctx.drawImage(video, rect.sx, rect.sy, rect.sw, rect.sh,
                    0, 0, canvas.width, canvas.height);
    } else {
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    }
    const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    return frameSignature(data, canvas.width, canvas.height);
  }
  function grabFrameCanvas(video, region) {
    // OCR input: one team-box crop (full frame only if the user
    // explicitly turned boxes off), capped at 1920 wide.
    const rect = ocrRegionPixels(region,
                                 video.videoWidth, video.videoHeight) ||
      { sx: 0, sy: 0, sw: video.videoWidth, sh: video.videoHeight };
    const scale = Math.min(1, 1920 / Math.max(1, rect.sw));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(rect.sw * scale));
    canvas.height = Math.max(1, Math.round(rect.sh * scale));
    canvas.getContext("2d").drawImage(
      video, rect.sx, rect.sy, rect.sw, rect.sh,
      0, 0, canvas.width, canvas.height);
    return canvas;
  }
  function applyWatchOcrText(w, texts, boxTeams) {
    // texts: [team1BoxText, team2BoxText] in box mode (assignment
    // re-derived from box membership this read — team switches and
    // host moves flip teams/orientation), or [fullFrameText].
    const selfName = stripClan(els.tag.value).toLowerCase();
    const groups = boxTeams ? teamsFromBoxTexts(texts, selfName)
                            : extractOcrGroups(texts[0]);
    if (!w.guard) w.guard = createWatchGuard();
    const slotTeams = boxTeams ? slotsFromBoxTexts(texts) : null;
    const decision = guardWatchDecision(w.guard, watchRosterDecision(
      w.appliedKey, groups, selfName, boxTeams,
      boxTeams ? boxOccupancyFromTexts(texts) : null, slotTeams));
    {
      const regions = normalizeOcrRegions(config.ocr_regions);
      w.lastDebugText =
        `boxes: ${JSON.stringify(regions)}\n` +
        `ocr pass: ${w.lastOcrMs ?? "?"}ms\n` +
        `decision: ${decision.action}` +
        `${decision.reason ? " (" + decision.reason + ")" : ""}\n` +
        (slotTeams ? `slots: ${JSON.stringify(slotTeams)}\n` : "") +
        ((w.ocrDebugLines || []).join("\n") +
         (w.ocrDebugLines ? "\n" : "")) +
        texts.map((t, i) =>
          `--- box ${i + 1} raw ---\n${t || "(empty)"}`).join("\n");
      if (ocrDebugOn && els.ocrDebugOut) {
        els.ocrDebugOut.textContent = w.lastDebugText;
      }
    }
    const when = new Date().toLocaleTimeString("en-GB");
    if (decision.action === "apply") {
      if (!w.hasRoster) {
        // New lobby session: alerts re-arm, history counts each
        // player once for this lobby however often it changes.
        w.sessionId = `watch:${Math.floor(Date.now() / 1000)}`;
        alertTracker.reset();
      }
      w.hasRoster = true;
      w.appliedKey = decision.key;
      slotRaceByName = {};
      for (const slots of decision.slots || []) {
        for (const slot of slots) {
          if (slot.state === "player" && slot.race) {
            slotRaceByName[normalizeOcrName(slot.name)] = slot.race;
          }
        }
      }
      const named = { "Your team": decision.teams[0],
                      "Opponents": decision.teams[1] };
      currentSession = w.sessionId;
      history.recordLobby(named, w.sessionId, config.battletag);
      rosterSource = "watch";
      lastRosterKey = null;
      lastScanFeedback = null;
      if (document.activeElement !== els.manual) {
        els.manual.value = decision.teams[0].join("\n") +
          (decision.teams[1].length
            ? "\n\n" + decision.teams[1].join("\n") : "");
      }
      roster.setRoster(named);
      setScreenScanStatus(
        `👁 Watching — roster updated ${when} ` +
        `(${decision.names.length} players). Fix any OCR misreads ` +
        "in the manual box; watch keeps updating as the lobby changes.");
    } else if (decision.action === "stale") {
      // Lobby gone: keep roster for the clear lag, marked stale
      // with countdown (lobby-hop review). Timer clears it if no
      // lobby reappears; game-start auto-off overrides the lag.
      const remainS = Math.max(0,
        Math.ceil((decision.clearAt - Date.now()) / 1000));
      setScreenScanStatus(
        `👁 Watching — lobby gone, keeping last roster ` +
        `(${decision.names.length} players) for review; ` +
        `clears in ~${remainS}s unless you enter a lobby.`);
      if (w.staleTimer) clearTimeout(w.staleTimer);
      const staleSince = decision.staleSince;
      w.staleTimer = setTimeout(() => {
        if (watchState !== w || !w.guard ||
            w.guard.staleSince !== staleSince) return;
        w.guard = createWatchGuard();
        w.hasRoster = false;
        w.appliedKey = null;
        w.sessionId = null;
        roster.clear();
        rosterSource = "none";
        setScreenScanStatus(
          "👁 Watching — stale roster cleared. Join or host a " +
          "Direct Strike lobby and it will appear here.");
      }, Math.max(0, decision.clearAt - Date.now()));
    } else if (decision.action === "clear") {
      w.hasRoster = false;
      w.appliedKey = null;
      w.sessionId = null;
      roster.clear();
      rosterSource = "none";
      setScreenScanStatus(
        "👁 Watching — stale roster cleared. Join or host a " +
        "Direct Strike lobby and it will appear here.");
    } else if (decision.action === "no-lobby") {
      const selfAbsent = decision.reason === "self-absent";
      if (w.hasRoster) {
        w.hasRoster = false;
        w.appliedKey = null;
        w.sessionId = null;
        setScreenScanStatus(selfAbsent
          ? `👁 Watching — read ${decision.names.length} names at ` +
            `${when} but yours wasn't among them (menu screen, ` +
            "someone else's lobby, or OCR misread your name), so " +
            "nothing was applied. Keeping the last roster; the " +
            "feed can take over again."
          : `👁 Watching — no lobby roster on screen ${when} (in ` +
            "game or menu?). Keeping the last roster; the feed " +
            "can take over again.");
      } else if (w.lastAction !== decision.action + ":" + decision.reason) {
        setScreenScanStatus(selfAbsent
          ? `👁 Watching — read ${decision.names.length} names but ` +
            "yours wasn't among them (menu screen, someone else's " +
            "lobby, or OCR misread your name), so nothing was " +
            "applied. The lobby feed still works."
          : "👁 Watching — no lobby roster seen yet. Join or host " +
            "a Direct Strike lobby and it will appear here.");
      }
    } else if (decision.action === "partial") {
      if (w.lastAction !== "partial:" + decision.key) {
        setScreenScanStatus(
          `👁 Watching — read ${decision.names.length} names at ` +
          `${when}, but a team box has no EMPTY slot for the ` +
          "missing player, so the read looks incomplete. " +
          "Re-checking before applying a partial roster.");
      }
      w.lastAction = "partial:" + decision.key;
      if (config.auto_off_on_game_start) {
        gameStartDetector.noteWatch({
          action: "partial", namesCount: decision.names.length });
      }
      return;
    } else if (decision.action === "hold") {
      // Weaker read than the established roster: keep the roster,
      // re-OCR soon to confirm or refute (see guardWatchDecision).
      if (w.lastAction !== "hold:" + decision.pendingKey) {
        setScreenScanStatus(
          `👁 Watching — read ${decision.readNames.length} names at ` +
          `${when}, fewer/different than the established ` +
          `${decision.names.length}-player roster, so nothing was ` +
          "applied yet. Re-checking to confirm before shrinking " +
          "the roster (OCR reads vary on a static lobby).");
      }
    } else if (decision.action === "unusable" &&
               w.lastAction !== decision.action + ":" + decision.reason) {
      setScreenScanStatus(
        `👁 Watching — read ${decision.names.length} names but ` +
        (decision.reason === "oversized"
          ? "a team block had more than 3 names (menu/settings " +
            "text read as players, or a missed team split), so " +
            "nothing was applied. The lobby feed still works. "
          : "couldn't place the teams safely, so nothing was " +
            "applied. ") +
        "Make sure the whole lobby roster is visible.");
    }
    w.lastAction = decision.action === "hold"
      ? "hold:" + decision.pendingKey
      : decision.action + ":" + decision.reason;
    if (config.auto_off_on_game_start &&
        gameStartDetector.noteWatch({
          action: decision.action,
          namesCount: decision.names.length,
        }) === "game-start") {
      autoOffOnGameStart("screen watch");
    }
  }
  function maybeWatchOcr(w) {
    if (watchState !== w) return;
    const now = Date.now();
    if (watchStaleExpired(w, now)) {
      // Clear lag ran out while the tab was backgrounded and the
      // stale timer was throttled; enforce it from the frame loop.
      if (w.staleTimer) clearTimeout(w.staleTimer);
      w.guard = createWatchGuard();
      w.hasRoster = false;
      w.appliedKey = null;
      w.sessionId = null;
      roster.clear();
      rosterSource = "none";
      setScreenScanStatus(
        "👁 Watching — stale roster cleared. Join or host a " +
        "Direct Strike lobby and it will appear here.");
    }
    if (w.ocrBusy) {
      if (!watchOcrStalled(w, now)) return;
      // Hung OCR pass: abandon it. Bumping the generation makes
      // its late resolution a no-op, and terminating the shared
      // worker is what actually unwedges the queue — a fresh
      // pass on the same hung worker would just line up behind
      // it. Next tick retries with a new worker.
      console.warn("[screen-watch] OCR pass stalled >" +
        `${WATCH_OCR_STALL_MS}ms; watchdog restarting worker`);
      w.ocrGeneration = (w.ocrGeneration || 0) + 1;
      w.ocrBusy = false;
      w.ocrStartedAt = 0;
      w.lastOcrAt = 0;
      w.lastSignatures = null;
      const hung = tesseractWorkerPromise;
      tesseractWorkerPromise = null;
      if (hung) {
        hung.then((worker) => worker.terminate())
          .catch(() => {});
      }
      setScreenScanStatus(
        "👁 Watching — OCR stalled, restarted it. " +
        "Re-reading the lobby…");
      return;
    }
    if (now - w.lastCheckAt < WATCH_FRAME_INTERVAL_MS) return;
    w.lastCheckAt = now;
    if (!w.video.videoWidth) return;
    const regions = normalizeOcrRegions(config.ocr_regions);
    const boxRegions = regions || [null]; // null entry = full frame
    let signatures;
    try {
      signatures = boxRegions.map((r) => grabSignature(w.video, r));
    } catch (e) {
      console.warn("[screen-watch] signature failed", e);
      return;
    }
    const guardPending = w.guard && w.guard.pendingCount > 0;
    const forceMs = guardPending ? WATCH_PENDING_FORCE_OCR_MS
      : gameStartDetector.pending ? 10000 : WATCH_FORCE_OCR_MS;
    const forced = now - w.lastOcrAt >= forceMs;
    // Per-box signatures: OCR only the box(es) whose pixels changed
    // (a team switch changes both). Cached text for an unchanged
    // box is reused; assignment still re-derives from both texts.
    const changed = signaturesChanged(signatures, w.lastSignatures);
    if (!forced && !changed.some(Boolean)) return;
    const toOcr = boxRegions.map((_, i) =>
      forced || changed[i] || w.boxTexts[i] === null ||
      w.boxTexts[i] === undefined);
    w.ocrBusy = true;
    w.ocrStartedAt = Date.now();
    const ocrGeneration = w.ocrGeneration || 0;
    console.debug("[screen-watch] OCR boxes",
                  toOcr.map((b) => b ? "ocr" : "cached").join("/"),
                  forced ? "(forced re-check)" : "(frame changed)");
    (async () => {
      const texts = [...w.boxTexts];
      w.ocrDebugLines = [
        `frame: video ${w.video.videoWidth}x${w.video.videoHeight}`];
      for (let i = 0; i < boxRegions.length; i++) {
        if (!toOcr[i]) continue;
        if (boxRegions[i]) {
          const frame = grabFrameCanvas(w.video, null);
          w.ocrDebugLines.push(
            `box ${i + 1} frame canvas ${frame.width}x${frame.height}`);
          texts[i] = await ocrBoxSlots(frame, boxRegions[i], true,
                                       w.ocrDebugLines);
        } else {
          texts[i] = await ocrCanvas(
            grabFrameCanvas(w.video, null), true);
        }
      }
      return texts;
    })().then((texts) => {
      if (watchState !== w ||
          (w.ocrGeneration || 0) !== ocrGeneration) return;
      w.boxTexts = texts;
      w.lastSignatures = signatures;
      w.lastOcrAt = Date.now();
      w.lastOcrMs = w.lastOcrAt - (w.ocrStartedAt || w.lastOcrAt);
      w.ocrErrors = 0;
      applyWatchOcrText(w, texts, Boolean(regions));
    }).catch((e) => {
      if (watchState !== w ||
          (w.ocrGeneration || 0) !== ocrGeneration) return;
      w.ocrErrors += 1;
      console.warn("[screen-watch] OCR failed", e);
      const detail = `${(e && e.name) || "Error"}: ${(e && e.message) || e}`;
      if (w.ocrErrors >= 3) {
        stopWatch("error",
          `👁 Watch stopped — OCR failed 3 times (${detail}). ` +
          "One-shot scan / manual names still work.");
      } else {
        setScreenScanStatus(
          `👁 Watching — OCR hiccup (${detail}), retrying…`);
      }
    }).finally(() => {
      // A watchdog-abandoned pass must not clear the busy flag
      // of the retry that replaced it.
      if ((w.ocrGeneration || 0) === ocrGeneration) {
        w.ocrBusy = false;
      }
    });
  }
  function watchLoop(w) {
    if (w.video.requestVideoFrameCallback) {
      const tick = () => {
        if (watchState !== w) return;
        maybeWatchOcr(w);
        w.rvfcId = w.video.requestVideoFrameCallback(tick);
      };
      w.rvfcId = w.video.requestVideoFrameCallback(tick);
    } else {
      // No frame callbacks: timer fallback. Chrome throttles timers
      // in hidden tabs (to 1/min after ~5 min), so background watch
      // may lag badly in such browsers — documented in README.
      w.timerId = setInterval(() => maybeWatchOcr(w), 1000);
    }
  }
  function stopWatch(reason, message) {
    const w = watchState;
    if (!w) return;
    watchState = null;
    watchGeneration += 1;
    if (w.rvfcId && w.video.cancelVideoFrameCallback) {
      w.video.cancelVideoFrameCallback(w.rvfcId);
    }
    if (w.timerId) clearInterval(w.timerId);
    if (regionPreviewLive) closeOcrRegionPanel();
    w.stream.getTracks().forEach((track) => track.stop());
    w.video.srcObject = null;
    if (reason === "manual") {
      config.watch_preferred = false;
      saveConfig();
    }
    applyWatchUi();
    setScreenScanStatus(message || (reason === "ended"
      ? "👁 Screen sharing ended — watch stopped. Click " +
        "👁 Watch my screen to re-arm."
      : "👁 Watch stopped."));
    console.debug("[screen-watch] stopped:", reason);
  }
  async function startWatch() {
    if (watchState) { stopWatch("manual"); return; }
    if (screenScanBusy) {
      setScreenScanStatus("📷 A screen scan is already running — " +
                          "wait for it to finish, then try again.");
      return;
    }
    if (!navigator.mediaDevices ||
        !navigator.mediaDevices.getDisplayMedia) {
      console.warn("[screen-watch] getDisplayMedia unavailable");
      setScreenScanStatus(
        "👁 Screen capture isn't available in this browser " +
        "(needs HTTPS + a desktop browser). Paste or drop " +
        "a screenshot instead, or use manual names.");
      return;
    }
    const generation = ++watchGeneration;
    screenScanBusy = true;
    els.screenWatch.disabled = true;
    // Visible feedback BEFORE the picker call, same frame as click.
    setScreenScanStatus(
      "👁 Opening screen picker — pick your StarCraft II window. " +
      "Chrome won't let this page preselect it; that's by design.");
    let stream;
    let pickerSettled = false;
    const pickerTimer = setTimeout(() => {
      if (pickerSettled || generation !== watchGeneration) return;
      console.warn("[screen-watch] picker did not settle in",
                   SCREEN_PICKER_TIMEOUT_MS, "ms — resetting");
      watchGeneration += 1; // invalidate the pending picker
      screenScanReset();
      applyWatchUi();
      setScreenScanStatus(
        "👁 The screen picker didn't respond — watch reset. " +
        "Click 👁 Watch my screen again, or paste/drop a lobby " +
        "screenshot onto this page instead.");
    }, SCREEN_PICKER_TIMEOUT_MS);
    try {
      stream = await requestDisplayStream();
    } catch (e) {
      pickerSettled = true;
      clearTimeout(pickerTimer);
      console.warn("[screen-watch] picker rejected",
                   (e && e.name) || e, (e && e.message) || "");
      screenScanReset();
      applyWatchUi();
      if (generation === watchGeneration) {
        setScreenScanStatus(screenCaptureErrorText(e));
      }
      return;
    }
    pickerSettled = true;
    clearTimeout(pickerTimer);
    if (generation !== watchGeneration) {
      console.warn("[screen-watch] picker resolved after timeout; " +
                   "stopping tracks");
      stream.getTracks().forEach((track) => track.stop());
      return;
    }
    const video = document.createElement("video");
    video.muted = true;
    video.playsInline = true;
    video.srcObject = stream;
    try {
      await video.play();
      await Promise.race([
        video.requestVideoFrameCallback
          ? new Promise((resolve) =>
              video.requestVideoFrameCallback(resolve))
          : new Promise((resolve) => setTimeout(resolve, 300)),
        new Promise((_, reject) => setTimeout(() => reject(new Error(
          "no frame arrived from the shared window (is it " +
          "minimized?)")), 5000)),
      ]);
      if (!video.videoWidth || !video.videoHeight) {
        throw new Error("shared window produced an empty frame");
      }
    } catch (e) {
      console.warn("[screen-watch] first frame failed", e);
      stream.getTracks().forEach((track) => track.stop());
      screenScanReset();
      applyWatchUi();
      if (generation === watchGeneration) {
        setScreenScanStatus(
          `👁 Watch failed (${(e && e.name) || "Error"}: ` +
          `${(e && e.message) || e}). Manual name entry below ` +
          "still works.");
      }
      return;
    }
    if (generation !== watchGeneration) {
      stream.getTracks().forEach((track) => track.stop());
      return;
    }
    const w = {
      stream, video, lastSignatures: null, boxTexts: [null, null],
      lastCheckAt: 0,
      lastOcrAt: 0, ocrBusy: false, ocrErrors: 0, ocrGeneration: 0,
      appliedKey: null,
      hasRoster: false, sessionId: null, lastAction: null,
      guard: createWatchGuard(),
      rvfcId: null, timerId: null,
    };
    watchState = w;
    screenScanBusy = false;
    config.watch_preferred = true;
    saveConfig();
    const track = stream.getVideoTracks()[0];
    if (track) {
      // User ended sharing from Chrome's own UI.
      track.addEventListener("ended", () => {
        if (watchState === w) stopWatch("ended");
      });
    }
    applyWatchUi();
    setScreenScanStatus(
      "👁 Watching your StarCraft II window — roster updates as " +
      "players join/leave. Alt-tab to the game freely; frames are " +
      "read locally and never uploaded. " +
      ocrRegionsLabel(config.ocr_regions) +
      " (🎯 Set OCR boxes to adjust). Stop here or via Chrome's " +
      "sharing bar.");
    console.debug("[screen-watch] started",
                  `${video.videoWidth}x${video.videoHeight}`,
                  video.requestVideoFrameCallback
                    ? "(frame callbacks)" : "(timer fallback)");
    watchLoop(w);
    maybeWatchOcr(w);
  }
  els.screenWatch.addEventListener("click", startWatch);
  els.screenScan.addEventListener("click", scanScreen);
  if (!navigator.mediaDevices ||
      !navigator.mediaDevices.getDisplayMedia) {
    els.screenScan.disabled = true;
    els.screenWatch.disabled = true;
    els.screenScanHint.textContent =
      "Screen capture needs HTTPS and a desktop browser, so the " +
      "buttons are disabled here — but you can still paste or drop a " +
      "lobby screenshot onto this page, or type names manually. " +
      "OCR runs locally; the image never leaves your browser.";
  }
  // Paste / drop a screenshot anywhere on the page: same OCR path.
  // Only image payloads are intercepted; text paste is untouched.
  document.addEventListener("paste", (e) => {
    const item = [...((e.clipboardData || {}).items || [])]
      .find((i) => i.type && i.type.startsWith("image/"));
    if (!item) return;
    e.preventDefault();
    const blob = item.getAsFile();
    if (blob) ocrImageBlob(blob);
  });
  document.addEventListener("dragover", (e) => {
    if ([...((e.dataTransfer || {}).items || [])]
        .some((i) => i.kind === "file")) {
      e.preventDefault();
    }
  });
  document.addEventListener("drop", (e) => {
    const file = [...((e.dataTransfer || {}).files || [])]
      .find((f) => f.type && f.type.startsWith("image/"));
    if (!file) return;
    e.preventDefault();
    ocrImageBlob(file);
  });
  function applySoundUi() {
    els.sound.textContent = config.sound_enabled
      ? "🔊 Sound: ON" : "🔇 Sound: OFF";
  }
  els.sound.addEventListener("click", () => {
    config.sound_enabled = !config.sound_enabled;
    saveConfig();
    applySoundUi();
    ensureAudio();
    setStatus(config.sound_enabled
      ? "Sound alerts ON — beep on banned player / red teammate arrival."
      : "Sound alerts OFF.");
  });

  // ---------------------------------------------------------- feed-tag finder
  let finderTimer = null;
  let finderBusy = false;
  let finderSearchedName = null; // name the results/status currently show
  let finderHadMatches = false;
  let finderErrored = false;
  let finderSignature = "";
  let finderLastFetchAt = 0;

  function renderFinderMatches(matches, name) {
    const signature = matches.map((m) =>
      `${m.tag}|${m.regionId}|${m.context}`).join(";");
    if (signature === finderSignature && finderSearchedName === name) return;
    finderSignature = signature;
    finderSearchedName = name;
    finderHadMatches = matches.length > 0;
    els.finderResults.innerHTML = "";
    for (const m of matches) {
      const li = document.createElement("li");
      const btn = document.createElement("button");
      btn.type = "button";
      const tagSpan = document.createElement("span");
      tagSpan.className = "tag";
      tagSpan.textContent = m.tag;
      const where = document.createElement("span");
      where.className = "where";
      where.textContent = ` — ${m.region} · ${m.context}`;
      btn.append(tagSpan, where);
      btn.addEventListener("click", () => pickFeedTag(m));
      li.append(btn);
      els.finderResults.append(li);
    }
    if (matches.length === 1) {
      els.finderStatus.textContent =
        "Found you in the feed — click your tag to use it:";
    } else if (matches.length > 1) {
      els.finderStatus.textContent =
        `More than one player named ${name} is in a lobby right now — ` +
        "click the one that's you (check region and lobby size):";
    } else {
      els.finderStatus.textContent =
        `No Direct Strike lobby player named "${name}" in the feed ` +
        "right now. The feed only sees open public lobbies: join (or " +
        "sit in) one, make sure the name matches your in-game name " +
        "exactly, then search again. This re-checks automatically " +
        "while the finder is open.";
    }
    els.finderSearch.textContent = "Search again";
  }
  async function finderSearch(forceFetch) {
    const name = finderQueryName(els.finderName.value);
    if (!name) {
      els.finderStatus.textContent =
        "Type just your player name (no #number) first.";
      els.finderName.focus();
      return;
    }
    if (finderBusy) return;
    finderBusy = true;
    els.finderSearch.disabled = true;
    if (finderSearchedName !== name) {
      els.finderStatus.textContent = `Searching lobbies for ${name}…`;
    }
    try {
      let items = lastFeedItems;
      // Reuse the watcher's fresh feed copy instead of refetching;
      // a manual search older than that fetches its own.
      if (forceFetch || !items || Date.now() - lastFeedAt > 6000) {
        if (Date.now() - lastFeedAt > 1500 || !items) {
          const text = await proxyFetch(
            "https://sc2arcade.com/api/v2/lobbies/open", looksLikeJson);
          const payload = JSON.parse(text);
          items = payload.items || [];
          lastFeedItems = items;
          lastFeedAt = Date.now();
          noteFeedPayload(payload);
          finderLastFetchAt = lastFeedAt;
        }
      }
      finderErrored = false;
      renderFinderMatches(
        findFeedTagMatches(items, name, config.region_id), name);
    } catch (e) {
      finderErrored = true;
      finderSearchedName = name;
      els.finderStatus.textContent =
        `Couldn't reach the lobby feed (${e.message}). ` +
        "Check the proxy in Settings, then search again.";
      els.finderSearch.textContent = "Search again";
    } finally {
      finderBusy = false;
      els.finderSearch.disabled = false;
    }
  }
  function finderTick() {
    if (els.finder.hidden || !finderSearchedName || finderBusy) return;
    if (lastFeedItems && Date.now() - lastFeedAt <= 6000) {
      // The watcher polls the feed every 2s anyway; re-match its
      // newest copy for free (render is a no-op if nothing changed).
      if (!finderErrored) {
        renderFinderMatches(findFeedTagMatches(
          lastFeedItems, finderSearchedName, config.region_id),
          finderSearchedName);
      }
    } else if (!finderHadMatches && !finderErrored &&
               Date.now() - finderLastFetchAt >= 6000) {
      // No fresh watcher copy (scanning off, or no tag set yet):
      // politely refetch every ~6s until found.
      finderSearch(true);
    }
  }
  function openFinder() {
    els.finder.hidden = false;
    els.tagHint.hidden = true;
    const prefill = finderQueryName(els.tag.value) ||
      finderQueryName(config.battletag);
    if (prefill && !els.finderName.value.trim()) {
      els.finderName.value = prefill;
    }
    if (!finderTimer) finderTimer = setInterval(finderTick, 3000);
    els.finder.scrollIntoView({ behavior: "smooth", block: "nearest" });
    if (els.finderName.value.trim()) finderSearch(false);
    else els.finderName.focus();
  }
  function closeFinder() {
    els.finder.hidden = true;
    if (finderTimer) { clearInterval(finderTimer); finderTimer = null; }
  }
  function pickFeedTag(match) {
    els.tag.value = match.tag;
    config.battletag = match.tag;
    if (match.regionId >= 1 && match.regionId <= 3 &&
        match.regionId !== config.region_id) {
      config.region_id = match.regionId;
      els.region.value = String(match.regionId);
      lastFeedObservedAt = null; // new region, new snapshot clock
      feedScheduler.lastObservedAt = null;
      feedScheduler.period = null;
    }
    saveConfig();
    alertTracker.selfName =
      selfNameFromBattletag(match.tag).toLowerCase();
    lastRosterKey = null;
    noLobbyStreak = 0;
    els.tagHint.hidden = true;
    closeFinder();
    setStatus(`Feed tag set to ${match.tag} (${match.region}) — ` +
              "scanning for your lobby…");
    manualScan();
  }
  els.finderOpen.addEventListener("click", openFinder);
  els.tagHintFind.addEventListener("click", openFinder);
  els.finderClose.addEventListener("click", closeFinder);
  els.finderSearch.addEventListener("click", () => finderSearch(true));
  els.finderName.addEventListener("keydown", (e) => {
    if (e.key === "Enter") finderSearch(true);
  });

  // ---------------------------------------------------------- ban actions
  function toggleBan(raw, p) {
    if (banlist.isBanned(raw, p.id)) {
      banlist.remove(raw, p.id);
      setStatus(`Removed ${stripClan(raw)} from ban list.`);
    } else {
      banlist.add(raw, p.id, p.name);
      setStatus(`⛔ ${stripClan(p.name || raw)} added to ban list.`);
    }
    roster.renotify();
  }
  els.banSelected.addEventListener("click", () => {
    const hit = selectedKey && rowPlayers.get(selectedKey);
    if (hit) toggleBan(hit.raw, hit.p);
    else setStatus("Select a player row first, then mark/unmark.");
  });
  function renderBanDialog() {
    const entries = banlist.listEntries();
    els.banEntries.innerHTML = entries.length ? "" :
      `<li class="none">(nobody banned yet)</li>`;
    entries.forEach((entry, i) => {
      const li = document.createElement("li");
      const label = document.createElement("span");
      label.textContent = (entry.name || entry.key) +
        (entry.id ? `  (ds-rating #${entry.id})` : "");
      const btn = document.createElement("button");
      btn.type = "button";
      btn.textContent = "Remove";
      btn.addEventListener("click", () => {
        banlist.remove(null, null, banlist.listEntries()[i]);
        renderBanDialog();
        roster.renotify();
      });
      li.append(label, btn);
      els.banEntries.append(li);
    });
  }
  function openBanDialog() {
    renderBanDialog();
    if (typeof els.banDialog.showModal === "function") {
      els.banDialog.showModal();
    } else {
      els.banDialog.setAttribute("open", "");
    }
  }
  els.banOpen.addEventListener("click", openBanDialog);
  els.banClose.addEventListener("click", () => els.banDialog.close());
  function addManualBan() {
    const name = els.banAddName.value.trim();
    if (!name) return;
    banlist.add(name);
    els.banAddName.value = "";
    renderBanDialog();
    roster.renotify();
    setStatus(`⛔ ${stripClan(name)} added to ban list.`);
  }
  els.banAdd.addEventListener("click", addManualBan);
  els.banAddName.addEventListener("keydown", (e) => {
    if (e.key === "Enter") addManualBan();
  });

  // Row interactions: click select, ⛔ button toggle, right-click menu,
  // double-click ambiguous pick.
  function hideMenu() { els.menu.hidden = true; }
  document.addEventListener("click", hideMenu);
  els.body.addEventListener("click", (e) => {
    const banBtn = e.target.closest("[data-ban-key]");
    if (banBtn) {
      const hit = rowPlayers.get(banBtn.dataset.banKey);
      if (hit) toggleBan(hit.raw, hit.p);
      return;
    }
    const row = e.target.closest("tr.player");
    if (row) {
      selectedKey = row.dataset.key;
      els.body.querySelectorAll("tr.player").forEach((r) =>
        r.classList.toggle("selected", r.dataset.key === selectedKey));
    }
  });
  els.body.addEventListener("contextmenu", (e) => {
    const row = e.target.closest("tr.player");
    if (!row) return;
    e.preventDefault();
    selectedKey = row.dataset.key;
    const hit = rowPlayers.get(selectedKey);
    if (!hit) return;
    const banned = banlist.isBanned(hit.raw, hit.p.id);
    els.menu.innerHTML = "";
    const items = [
      [banned ? "Remove from ban list" : "⛔ Mark as bad (ban list)",
       () => toggleBan(hit.raw, hit.p)],
      ["Ban list…", openBanDialog],
    ];
    for (const [label, action] of items) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.textContent = label;
      btn.addEventListener("click", () => { hideMenu(); action(); });
      els.menu.append(btn);
    }
    els.menu.hidden = false;
    els.menu.style.left = Math.min(e.clientX, innerWidth - 240) + "px";
    els.menu.style.top = Math.min(e.clientY, innerHeight - 110) + "px";
  });
  els.body.addEventListener("dblclick", (e) => {
    const row = e.target.closest("tr.player");
    if (!row) return;
    const hit = rowPlayers.get(row.dataset.key);
    const cands = (hit && hit.p.candidates) || [];
    if (cands.length < 2) return;
    const listing = cands.map((c, i) =>
      `${i + 1}. ${c.name}  rating=${c.rating} games=${c.games} ` +
      `region=${c.region} last=${c.played_last}`).join("\n");
    const answer = prompt(
      `Which '${hit.raw}'?\n\n${listing}\n\nEnter number:`);
    const choice = parseInt(answer, 10);
    if (choice >= 1 && choice <= cands.length) {
      rememberPick(hit.raw, cands[choice - 1].id);
      setStatus(`Remembered pick for ${hit.raw}. Re-running lookup…`);
      roster.refresh(hit.raw);
    }
  });

  // ---------------------------------------------------------- settings
  if (els.autoOff) {
    els.autoOff.checked = config.auto_off_on_game_start;
    els.autoOff.addEventListener("change", () => {
      config.auto_off_on_game_start = els.autoOff.checked;
      saveConfig();
      if (!config.auto_off_on_game_start) gameStartDetector.reset();
      setStatus(config.auto_off_on_game_start
        ? "Auto-off ON — scanning/watch stop when your game starts."
        : "Auto-off OFF — scanning keeps polling during games.");
    });
  }
  els.region.value = String(config.region_id);
  els.region.addEventListener("change", () => {
    config.region_id = parseInt(els.region.value, 10);
    saveConfig();
    lastRosterKey = null;
    // Different region = different snapshot clock; relearn the cycle.
    lastFeedObservedAt = null;
    feedScheduler.lastObservedAt = null;
    feedScheduler.period = null;
    refreshScanStatus();
    wake();
  });
  els.proxy.value = config.proxy;
  els.proxySave.addEventListener("click", () => {
    config.proxy = els.proxy.value.trim();
    saveConfig();
    workingProxy = null;
    setStatus(config.proxy
      ? "Proxy saved — using it for all requests."
      : "Proxy set to auto-detect.");
    wake();
  });
  els.proxyReset.addEventListener("click", () => {
    config.proxy = "";
    els.proxy.value = "";
    saveConfig();
    workingProxy = null;
    try {
      localStorage.removeItem("ds-scout:workingProxy2");
      localStorage.removeItem("ds-scout:workingProxy");
    } catch {}
    setStatus("Proxy set to auto-detect.");
    wake();
  });

  // ---------------------------------------------------------- init
  els.tag.value = config.battletag;
  applyScanningUi();
  applySoundUi();
  applyWatchUi();
  applyOcrRegionUi();
  if (config.watch_preferred && els.screenScanStatus) {
    // Mirrored element only: don't clobber the main status line.
    els.screenScanStatus.textContent =
      "👁 Screen watch was on last time — one click re-arms it " +
      "(Chrome requires you to pick the window each session).";
  }
  if (!config.battletag) {
    setStatus("First run: enter your BattleTag above (Name#1234) — or " +
              "use “Don't know your feed tag? Find it” while sitting " +
              "in a lobby — then join a public Direct Strike lobby.");
  } else if (scanningOn) {
    setStatus("Watching for your lobby…");
  } else {
    setStatus("Automatic Scanning is OFF (opt-in, kind to the APIs) — click " +
              "○ Automatic Scanning: OFF above to start scouting, or 🔍 Scan " +
              "lobby now for a one-shot scan.");
  }
  watch();
}

// Node test harness export (no effect in the browser).
if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    stripClan, parseClan, selfNameFromBattletag, isMe, htmlToText,
    configBool, BanList, PlayerHistory, parseHandle, arcadeProfileUrl,
    parseMostPlayedHtml, normalizeSearchResults, rankCandidates,
    recentWinStats, parseGamesHtml, parseProfileHtml, mergeEnrichment,
    parseGameIdsHtml, parseGameLogEarlyGas, earlyDoubleGasStats,
    leaveRisk, directOpponent, directOpponentText, selfIndex,
    DIRECT_MATCHUP_BASELINES, EARLY_GAS_SAMPLE,
    findMyLobby, lobbyRoster, namedLobbyTeams, scanLobbyResult,
    scanStatusText, scanStatusLine, clearStatusText,
    parseFeedTimestamp, feedObservedAt, formatFeedAge, FeedPollScheduler,
    extractNamesFromOcr, extractTeamsFromOcr, extractOcrGroups,
    OCR_STOPWORDS,
    screenCaptureErrorText, SCREEN_PICKER_TIMEOUT_MS,
    displayMediaConstraints, frameSignature, frameChangeRatio,
    frameChanged, orientOcrTeams, watchRosterDecision,
    createWatchGuard, guardWatchDecision, mergeEstablishedNames,
    WATCH_SHRINK_CONFIRM_READS,
    WATCH_GUARD_STALE_MS, WATCH_CLEAR_LAG_MS, WATCH_OCR_STALL_MS,
    watchOcrStalled, watchStaleExpired,
    ocrNameMatches, isOcrFragmentName, isOcrChromeFuzzy, trimNamesToCap, slotsFromBoxText, slotsFromBoxTexts,
    teamsFromSlots, slotTransition, lobbyFingerprint,
    recordHopHistory, HOP_HISTORY_CAP, HOP_HISTORY_EXPIRE_MS,
    crossCheckFeedNames, mapWithConcurrency, habitCacheFresh,
    EARLY_GAS_CONCURRENCY, HABIT_CACHE_TTL,
    DEFAULT_OCR_REGIONS, normalizeOcrRegion, ocrRegionPixels,
    ocrRegionFromDrag, ocrRegionEquals, ocrRegionLabel,
    normalizeOcrRegions, ocrRegionsEqual, ocrRegionsLabel,
    signaturesChanged, slotCropRegions, ocrWordsFromData,
    ocrTextFromData, ocrTextHasCandidate, ocrUpscaleFactor,
    ocrGrayscaleRgba,
    OCR_WORD_MIN_CONFIDENCE,
    OCR_WORD_RESCUE_CONFIDENCE,
    OCR_SLOT_PSM, OCR_DAWG_CONFIG, namesFromBoxText, chooseBoxOcrText, teamsFromBoxTexts, AUTO_PROXIES,
    boxOccupancyFromTexts,
    feedShouldYieldToWatch, GameStartDetector,
    GAME_START_FEED_GONE_MS, GAME_START_WATCH_GONE_MS,
    WATCH_FRAME_INTERVAL_MS, WATCH_FORCE_OCR_MS, WATCH_CHANGE_RATIO,
    regionName, finderQueryName, findFeedTagMatches, playerColor,
    playerFlags, verdict, rosterVerdict, estimateStrength, laneMatchups,
    laneText, laneSwapAdvice, lobbyMetrics, formatLobbyMetrics,
    AlertTracker, rosterDisplayRows, AUTO_PROXIES,
    cacheEntryFresh, isSearchResponse,
    CACHE_TTL, NEGATIVE_CACHE_TTL, LOOKUP_ERROR_RETRY_SECONDS,
  };
}
