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
 *  - no SC2 client API (auto-clear / in-game roster) and no OCR: a web
 *    page can't reach localhost:6119 or screenshot the screen.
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
  "https://corsproxy.io/?url=",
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
  m = /region (\w+)/.exec(text);
  if (m) info.region = m[1];
  return info;
}
function mergeEnrichment(result, profile, games) {
  // Search data wins where present; profile fills gaps + main/form;
  // games page adds Recent W%. Returns new dict, stage='full'.
  const merged = { ...result };
  for (const [k, v] of Object.entries(profile || {})) {
    if (merged[k] === null || merged[k] === undefined || merged[k] === "") {
      merged[k] = v;
    }
  }
  if (profile !== null && profile !== undefined) {
    merged.main_commander = profile.main_commander ?? null;
    merged.recent_changes = profile.recent_changes ?? null;
  }
  Object.assign(merged, games || {});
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
function scanLobbyResult(items, battletag, regionId = DEFAULT_REGION_ID) {
  // One lobby-feed scan result from already-fetched feed items.
  const lobby = findMyLobby(items, battletag, regionId);
  if (!lobby) {
    return { found: false, named_teams: null, roster_key: null,
             player_count: 0, map_name: null, lobby_id: null,
             seats_taken: null, seats_capacity: null };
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
           seats_capacity: seats.capacity ?? null };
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
function scanStatusLine(on, lastSummary = null) {
  const state = on
    ? `● Auto-scanning ON (every ${LOBBY_POLL_SECONDS}s)`
    : "○ Auto-scanning OFF (manual scan still works)";
  return `${state} · ${lastSummary || "no scan yet"}`;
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
function playerFlags(p) {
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
  if (p.ambiguous) flags.push("⚠ ambiguous match — double-click to pick");
  return flags;
}

// ---------------------------------------------------------------- verdict
function verdict(myTeam, oppTeam, selfName = SELF_DS_NAME) {
  const avg = (players, excludeSelf = false) => {
    const vals = players
      .filter((p) => p.rating !== null && p.rating !== undefined &&
        !(excludeSelf &&
          stripClan(p.name || "").toLowerCase() === selfName.toLowerCase()))
      .map((p) => p.rating);
    return vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null;
  };
  const mine = avg(myTeam, true);
  const theirs = avg(oppTeam);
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
    if (prefix || suffix) return (prefix + "No ratings found yet.").trim() + suffix;
    return "No ratings found yet — can't judge this lobby.";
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
function rosterVerdict(grouped, selfName = SELF_DS_NAME) {
  if (!grouped || !Object.keys(grouped).length) return "";
  if ("Your team" in grouped && "Opponents" in grouped) {
    let text = verdict(grouped["Your team"], grouped["Opponents"], selfName);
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
function laneMatchups(myTeam, oppTeam) {
  // Direct-cross lanes: teammate i vs opponent i, by lobby order.
  if (!myTeam.length || myTeam.length !== oppTeam.length) return [];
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
             opp_banned: Boolean(opp.banned) };
  });
}
function laneText(lane) {
  if (lane.result === "banned") {
    return `${lane.index}) ${lane.mine} ▸ ⛔ lose (banned)`;
  }
  if (lane.result === "unknown") return `${lane.index}) ${lane.mine} ▸ unknown`;
  const rough = lane.rough ? "~" : "";
  return `${lane.index}) ${lane.mine} ▸ ${lane.result} ` +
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
    if (lane.result === "banned") capped -= LANE_DIFF_CAP;
    else if (lane.diff !== null) {
      capped += Math.max(-LANE_DIFF_CAP, Math.min(LANE_DIFF_CAP, lane.diff));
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
  const currentLanes = laneMatchups(myTeam, oppTeam);
  const currentScore = laneScore(currentLanes);
  let selfIdx = myTeam.findIndex((p) =>
    stripClan(p.name || p.query || "").toLowerCase() ===
    selfName.toLowerCase());
  if (selfIdx < 0) selfIdx = null;
  let best = null;
  for (const perm of permutations([...Array(n).keys()])) {
    if (perm.every((v, i) => v === i)) continue;
    const lanes = laneMatchups(perm.map((i) => myTeam[i]), oppTeam);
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
function winProbability(myAvg, oppAvg) {
  return 1.0 / (1.0 + Math.exp(-(myAvg - oppAvg) / 400.0));
}
function lobbyMetrics(myTeam, oppTeam, useLanes = false,
                      selfName = SELF_DS_NAME) {
  const lanes = useLanes ? laneMatchups(myTeam, oppTeam) : [];
  const [mateAvg, mateKnown] = teamStrength(myTeam, true, selfName);
  const [oppAvg, oppKnown] = teamStrength(oppTeam);
  const [myFullAvg, myFullKnown] = teamStrength(myTeam);
  const total = myTeam.length + oppTeam.length;
  const unrated = myTeam.concat(oppTeam)
    .filter((p) => p.rating === null || p.rating === undefined).length;
  const metrics = { score: null, label: null, color: "#8b96ad",
                    win_pct: null, lanes,
                    swap: lanes.length
                      ? laneSwapAdvice(myTeam, oppTeam, selfName) : null,
                    unrated, total, rough: unrated > 0,
                    mate_avg: mateAvg, opp_avg: oppAvg };
  if (mateKnown >= 2 && oppKnown >= 2) {
    let score = (mateAvg - oppAvg) / 300.0;
    const redMates = myTeam.filter((p) =>
      stripClan(p.name || p.query || "").toLowerCase() !==
        selfName.toLowerCase() && playerColor(p) === "red");
    score -= 1.0 * redMates.length;
    if (lanes.length) {
      const wins = lanes.filter((l) => l.result === "win").length;
      const losses = lanes.filter(
        (l) => l.result === "lose" || l.result === "banned").length;
      score += 0.5 * (wins - losses);
      if (losses >= 2 && wins === 0) score -= 1.0;
    }
    const bannedMate = myTeam.some((p) => p.banned &&
      stripClan(p.name || p.query || "").toLowerCase() !==
        selfName.toLowerCase());
    if (bannedMate) score = Math.min(score, -9.9);
    let label, color;
    if (score >= 0.5) { label = "stay"; color = "#3fb950"; }
    else if (score > -1.5) { label = "fair"; color = "#e3b341"; }
    else if (score > -3) { label = "uphill"; color = "#e3b341"; }
    else { label = "leave"; color = "#ff6b7a"; }
    Object.assign(metrics, { score, label, color });
  }
  if (myFullKnown >= 2 && oppKnown >= 2) {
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
  config.scanning = configBool(config, "scanning", true);
  config.sound_enabled = configBool(config, "sound_enabled", true);
  config.proxy = config.proxy || ""; // "" = auto-detect
  const saveConfig = () => configStore.save(config);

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
  let workingProxy = null;
  try {
    // Key versioned when the project Worker became the default, so a
    // remembered public proxy from before doesn't shadow it.
    const saved = JSON.parse(localStorage.getItem("ds-scout:workingProxy2"));
    if (saved && typeof saved.prefix === "string") workingProxy = saved.prefix;
  } catch { /* none remembered */ }
  function rememberProxy(prefix) {
    workingProxy = prefix;
    try {
      localStorage.setItem("ds-scout:workingProxy2",
                           JSON.stringify({ prefix }));
    } catch { /* ignore */ }
  }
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
  async function proxyFetch(url, validate = null) {
    let candidates;
    if (config.proxy) candidates = [config.proxy];
    else if (workingProxy !== null) {
      candidates = [workingProxy,
                    ...AUTO_PROXIES.filter((p) => p !== workingProxy)];
    } else candidates = AUTO_PROXIES;
    let lastError = null;
    for (const prefix of candidates) {
      try {
        const target = prefix ? prefix + encodeURIComponent(url) : url;
        const text = await fetchWithTimeout(target, prefix ? 12000 : 6000);
        if (validate && !validate(text)) {
          throw new Error("unexpected response (proxy error page?)");
        }
        if (!config.proxy && prefix !== workingProxy) rememberProxy(prefix);
        hideProxyError();
        return text;
      } catch (e) {
        lastError = e;
        if (!config.proxy && prefix === workingProxy) {
          workingProxy = null; // remembered proxy died; keep trying chain
        }
      }
    }
    const message = lastError
      ? (lastError.name === "AbortError" ? "timed out" : lastError.message)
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
    const fetchParse = async (url, parser) => {
      try { return parser(await dsrGet(url)); } catch { return null; }
    };
    const [profile, games] = await Promise.all([
      fetchParse(`https://ds-rating.com/player/${result.id}`,
                 parseProfileHtml),
      fetchParse(`https://ds-rating.com/player/${result.id}/games`,
                 parseGamesHtml),
    ]);
    const merged = mergeEnrichment(result, profile, games);
    merged._ts = Date.now() / 1000;
    cache.players[stripClan(result.query || "").toLowerCase()] = merged;
    saveCache();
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
  };
  let scanningOn = config.scanning;
  let rosterSource = "none"; // lobby | manual | none
  let lastRosterKey = null;
  let wasInLobby = false;
  let currentSession = null;
  let lastScanSummary = null;
  let lastScanFeedback = null; // {keys:Set, text}
  let selectedKey = null;
  let rowPlayers = new Map();  // key -> {raw, p}
  let lastFeedItems = null;    // newest lobby-feed items (finder reuses)
  let lastFeedAt = 0;
  let noLobbyStreak = 0;       // consecutive scans with a tag, no lobby
  const alertTracker = new AlertTracker(
    selfNameFromBattletag(config.battletag));

  const setStatus = (text) => { els.status.textContent = text; };
  function refreshScanStatus() {
    els.scanStatus.textContent = scanStatusLine(scanningOn, lastScanSummary);
  }
  function noteScan(summary) {
    lastScanSummary = summary;
    refreshScanStatus();
  }

  const roster = new RosterScout(render);
  function render(entries) {
    const grouped = {};
    const rowHtml = [];
    rowPlayers = new Map();
    for (const [kind, e] of rosterDisplayRows(entries)) {
      if (kind === "section") {
        rowHtml.push(`<tr class="section"><td colspan="11">──── ` +
          `${escapeHtml(e.toUpperCase())} ────</td></tr>`);
        continue;
      }
      const p = { ...(e.data || { name: e.raw, query: e.raw,
                                  found: null, pending: true }) };
      p.banned = Boolean(e.banned);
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
      const cells = [
        (p.banned ? "⛔ " : "") + (p.name || p.query || "?"),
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
      rowHtml.push(
        `<tr class="player ${tag}${e.key === selectedKey ? " selected" : ""}" ` +
        `data-key="${escapeHtml(e.key)}">` +
        cells.map((c) => `<td>${escapeHtml(c)}</td>`).join("") +
        `<td class="flags">${escapeHtml(playerFlags(p).join("; "))}</td>` +
        `<td><button type="button" class="ban-btn" data-ban-key="` +
        `${escapeHtml(e.key)}" title="Mark/unmark as bad">⛔</button></td></tr>`);
    }
    els.body.innerHTML = rowHtml.length ? rowHtml.join("") :
      `<tr class="empty"><td colspan="11">No lobby yet — join a public ` +
      `Direct Strike lobby, or use manual names below.</td></tr>`;

    const selfName = selfNameFromBattletag(els.tag.value);
    alertTracker.selfName = selfName.toLowerCase();
    let text = rosterVerdict(grouped, selfName);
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
    const bannedAlert = ["Your team", TEAMS_UNKNOWN_LABEL].some((label) =>
      (grouped[label] || []).some((p) => p.banned &&
        stripClan(p.name || "").toLowerCase() !== selfName.toLowerCase()));
    els.verdict.classList.toggle("alert", bannedAlert);

    if ("Your team" in grouped && "Opponents" in grouped) {
      const metrics = lobbyMetrics(grouped["Your team"], grouped["Opponents"],
                                   rosterSource === "lobby", selfName);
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
      const items = JSON.parse(text).items || [];
      lastFeedItems = items;
      lastFeedAt = Date.now();
      const result = scanLobbyResult(items, config.battletag,
                                     config.region_id);
      const when = new Date().toLocaleTimeString("en-US");
      noteScan(result.found
        ? `last scan ${when} — lobby found (${result.player_count} players)`
        : `last scan ${when} — no lobby`);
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
      if (outcome === true) delay = LOBBY_POLL_SECONDS;
      else {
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
      ? "● Scanning: ON" : "○ Scanning: OFF";
    els.toggle.className = "toggle " + (scanningOn ? "on" : "off");
    refreshScanStatus();
  }
  els.toggle.addEventListener("click", () => {
    scanningOn = !scanningOn;
    config.scanning = scanningOn;
    saveConfig();
    applyScanningUi();
    setStatus(scanningOn
      ? `Scanning ON — polling lobby feed every ${LOBBY_POLL_SECONDS}s.`
      : "Scanning OFF — no auto-polling. 🔍 Scan lobby now still works one-shot.");
    wake();
  });
  els.scanNow.addEventListener("click", manualScan);
  document.addEventListener("keydown", (e) => {
    if (e.key === "F5" || (e.ctrlKey && e.key.toLowerCase() === "r")) {
      e.preventDefault();
      manualScan();
    }
  });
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
  els.manualLookup.addEventListener("click", () => {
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
    }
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
          items = JSON.parse(text).items || [];
          lastFeedItems = items;
          lastFeedAt = Date.now();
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
  els.region.value = String(config.region_id);
  els.region.addEventListener("change", () => {
    config.region_id = parseInt(els.region.value, 10);
    saveConfig();
    lastRosterKey = null;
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
  if (!config.battletag) {
    setStatus("First run: enter your BattleTag above (Name#1234) — or " +
              "use “Don't know your feed tag? Find it” while sitting " +
              "in a lobby — then join a public Direct Strike lobby.");
  } else if (scanningOn) {
    setStatus("Watching for your lobby…");
  } else {
    setStatus("Scanning OFF — 🔍 Scan lobby now for a one-shot scan.");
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
    findMyLobby, lobbyRoster, namedLobbyTeams, scanLobbyResult,
    scanStatusText, scanStatusLine, clearStatusText,
    regionName, finderQueryName, findFeedTagMatches, playerColor,
    playerFlags, verdict, rosterVerdict, estimateStrength, laneMatchups,
    laneText, laneSwapAdvice, lobbyMetrics, formatLobbyMetrics,
    AlertTracker, rosterDisplayRows, AUTO_PROXIES,
    cacheEntryFresh, isSearchResponse,
    CACHE_TTL, NEGATIVE_CACHE_TTL, LOOKUP_ERROR_RETRY_SECONDS,
  };
}
