#!/usr/bin/env python3
"""
DS Teammate Scout - pre-game Direct Strike teammate/opponent ratings.

Primary route (pre-game): poll sc2arcade.com's public open-lobbies API,
find your BattleTag in a Direct Strike lobby roster, look every roster
player up on ds-rating.com, show teams + verdict BEFORE the match starts.

Fallbacks: manual name entry, screen OCR (optional deps), and the SC2
client API (localhost:6119/game, in-game only) as a bonus.

Stdlib only for the core. Optional: Pillow + pytesseract + Tesseract binary
for OCR. Everything runs locally; the only network calls are to
sc2arcade.com, ds-rating.com, and localhost:6119.
"""
import concurrent.futures
import datetime
import itertools
import html as html_mod
import json
import math
import os
import re
import threading
import time
import urllib.parse
import urllib.request

APP_DIR = os.path.dirname(os.path.abspath(__file__))
CACHE_PATH = os.path.join(APP_DIR, "cache.json")
CONFIG_PATH = os.path.join(APP_DIR, "config.json")
BANLIST_PATH = os.path.join(APP_DIR, "banlist.json")
HISTORY_PATH = os.path.join(APP_DIR, "history.json")
HISTORY_MAX_PLAYERS = 2000     # prune least-recently-seen beyond this
CLIENT_API_POLL_SECONDS = 5    # game-start check cadence (lobby shown only)
UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) DS-Teammate-Scout/1.0"
CACHE_TTL = 12 * 3600          # positive ds-rating lookups cached 12h
NEGATIVE_CACHE_TTL = 10 * 60   # "not on ds-rating" cached only 10 min: a
                               # transient failure must not stick for 12h
LOOKUP_ERROR_RETRY_SECONDS = 15  # roster retry delay after a lookup error
DSR_MIN_INTERVAL = 0.2         # min seconds between ds-rating request starts
ARCADE_CACHE_TTL = 24 * 3600   # sc2arcade DS games count cached 24h (slow-moving)
ARCADE_MIN_INTERVAL = 0.5      # polite spacing: sc2arcade is a small site
NEW_DS_GAMES_MAX = 50          # under this many DS games = "new" flag
LOBBY_POLL_SECONDS = 2         # sc2arcade open-lobbies poll interval
LOBBY_POLL_MAX_SECONDS = 10    # backoff cap when the feed errors
LOOKUP_WORKERS = 4             # parallel player lookups
EARLY_GAS_SAMPLE = 15          # recent games sampled for gas timing
HABIT_CACHE_TTL = 7 * 24 * 3600  # leave/early-gas habits, seconds
EARLY_GAS_WINDOW_SECONDS = 60
EARLY_GAS_MIN_GAMES = 2        # flag only if >1 sampled game
LEAVE_RISK_MIN_RATE = 10       # % of games left (ds-rating profile)
AFK_RISK_MIN_RATE = 3          # % of games AFK (ds-rating profile)
LEAVE_RISK_MIN_GAMES = 50      # don't flag tiny samples
ENRICHMENT_VERSION = 2         # bump: old cache lacks gas/leave data
# Josh's replay-derived direct-matchup baselines (Protoss, Dec 2026):
# historical record vs the race directly across from him, shown as a
# baseline only — not a prediction for any single lobby.
DIRECT_MATCHUP_BASELINES = {
    "terran": {"wins": 51, "losses": 7},
    "protoss": {"wins": 36, "losses": 8},
    "zerg": {"wins": 35, "losses": 11},
}
DIRECT_OPP_WEIGHT = 2          # direct opponent counts double
# Placeholder only: set your own BattleTag in the window on first run
# (saved to config.json). Note the number sc2arcade lists for you can
# differ from your Battle.net number; matching falls back to the name
# part, so either form works.
DEFAULT_BATTLETAG = "YourName#1234"
DEFAULT_REGION_ID = 1          # 1 = Americas/NA on sc2arcade
# Fallback self-name for the verdict/score helpers when a caller does
# not pass one; the GUI always derives it from the configured BattleTag
# via self_name_from_battletag().
SELF_DS_NAME = "You"

_last_dsr_request = 0.0
_dsr_lock = threading.Lock()
_last_arcade_request = 0.0
_arcade_lock = threading.Lock()


# ---------------------------------------------------------------- utilities
def http_get(url, timeout=20):
    req = urllib.request.Request(url, headers={"User-Agent": UA,
                                                "Accept": "application/json,text/html"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.read().decode("utf-8", "replace")


def dsr_get(url):
    """Rate-limited GET to ds-rating.com.

    Reserves the next request slot under the lock, then sleeps and fetches
    OUTSIDE the lock, so parallel lookups overlap instead of serializing.
    Request starts stay at least DSR_MIN_INTERVAL apart globally.
    """
    global _last_dsr_request
    with _dsr_lock:
        now = time.time()
        start = max(now, _last_dsr_request + DSR_MIN_INTERVAL)
        _last_dsr_request = start
    wait = start - time.time()
    if wait > 0:
        time.sleep(wait)
    return http_get(url)


def arcade_get(url):
    """Rate-limited GET to sc2arcade.com (profile pages only).

    Same slot-reservation scheme as dsr_get, wider spacing: profile
    pages are ~125KB server-rendered HTML from a small community site,
    and the count is cached 24h, so there is no reason to hurry.
    """
    global _last_arcade_request
    with _arcade_lock:
        now = time.time()
        start = max(now, _last_arcade_request + ARCADE_MIN_INTERVAL)
        _last_arcade_request = start
    wait = start - time.time()
    if wait > 0:
        time.sleep(wait)
    return http_get(url)


def load_json(path, default):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return default


def save_json(path, data):
    try:
        with open(path, "w", encoding="utf-8") as f:
            json.dump(data, f, indent=1)
    except Exception:
        pass


def cache_entry_fresh(entry, now=None):
    """Is a cached ds-rating lookup still usable?

    Positive results live CACHE_TTL; negative ("not on ds-rating")
    results only NEGATIVE_CACHE_TTL, so a wrong negative self-heals
    in minutes. Error results are never fresh (and never stored):
    a network/proxy failure is not evidence a player is unrated.
    """
    if not isinstance(entry, dict) or not entry or entry.get("error"):
        return False
    # Positive entries from before the gas/leave enrichment existed
    # lack those fields; treat as stale so they re-enrich once.
    if entry.get("found") and \
            (entry.get("_enrich_v") or 0) < ENRICHMENT_VERSION:
        return False
    if now is None:
        now = time.time()
    ttl = CACHE_TTL if entry.get("found") else NEGATIVE_CACHE_TTL
    return now - entry.get("_ts", 0) < ttl


def strip_clan(name):
    """'<CLAN> You' -> 'You'; 'You#1234' -> 'You'."""
    name = re.sub(r"<[^>]*>\s*", "", name or "").strip()
    return name.split("#")[0].strip()


def self_name_from_battletag(battletag):
    """'You#1234' -> 'You': the name part used to exclude yourself from
    teammate averages/alerts. Derived from the configured tag so the
    app works for whoever runs it, not one hardcoded player."""
    return strip_clan(battletag or "") or SELF_DS_NAME


def parse_clan(name):
    m = re.match(r"\s*<([^>]*)>", name or "")
    return m.group(1) if m else None


# ---------------------------------------------------------------- ban list
class BanList:
    """Manual ban list: players you never want on your team.

    Persisted as banlist.json next to cache/config. Each entry stores the
    display name, a clan-stripped lowercased name key, and the ds-rating
    player id when known. Matching is id-first (a rename or clan change
    can't evade it), then name; a same-name player whose known id differs
    from the entry's id is NOT flagged. Name-only entries (typed in by
    hand) flag by name, and learn the player's id once a lookup resolves
    them unambiguously, so they tighten to id matching over time.
    """

    def __init__(self, path=BANLIST_PATH):
        self.path = path
        data = load_json(path, {"banned": []})
        self.entries = [e for e in data.get("banned", [])
                        if isinstance(e, dict) and e.get("key")]
        self._lock = threading.Lock()

    def _save_locked(self):
        save_json(self.path, {"banned": self.entries})

    def match(self, raw_name=None, player_id=None):
        """Return the matching ban entry, or None. Id match wins."""
        pid = str(player_id) if player_id not in (None, "") else None
        key = strip_clan(raw_name).lower() if raw_name else None
        with self._lock:
            entries = list(self.entries)
        if pid:
            for e in entries:
                if e.get("id") and str(e["id"]) == pid:
                    return e
        if key:
            for e in entries:
                if e["key"] != key:
                    continue
                if pid and e.get("id") and str(e["id"]) != pid:
                    continue  # same name, different known player
                return e
        return None

    def is_banned(self, raw_name=None, player_id=None):
        return self.match(raw_name, player_id) is not None

    def add(self, raw_name, player_id=None, display=None):
        """Ban a player by name and/or ds-rating id. Returns the entry."""
        pid = str(player_id) if player_id not in (None, "") else None
        name = (display or raw_name or "").strip()
        key = strip_clan(raw_name or display).lower()
        if not key and not pid:
            return None
        existing = self.match(raw_name, pid)
        with self._lock:
            if existing is not None:
                entry = next(e for e in self.entries if e is existing)
                if pid and not entry.get("id"):
                    entry["id"] = pid
                if name:
                    entry["name"] = name
            else:
                entry = {"name": name or key, "key": key, "id": pid,
                         "added": time.strftime("%Y-%m-%d %H:%M")}
                self.entries.append(entry)
            self._save_locked()
            return dict(entry)

    def remove(self, raw_name=None, player_id=None, entry=None):
        """Remove a ban by entry dict, or by name/id match. Returns bool."""
        target = entry if entry is not None else self.match(raw_name, player_id)
        if target is None:
            return False
        with self._lock:
            for i, e in enumerate(self.entries):
                if e is target or (e.get("key") == target.get("key")
                                   and str(e.get("id")) == str(target.get("id"))):
                    del self.entries[i]
                    self._save_locked()
                    return True
        return False

    def learn_id(self, raw_name, player_id, display=None):
        """Attach a resolved ds-rating id to a name-only ban entry."""
        if not player_id:
            return
        key = strip_clan(raw_name).lower()
        with self._lock:
            for e in self.entries:
                if e["key"] == key and not e.get("id"):
                    e["id"] = str(player_id)
                    if display:
                        e["name"] = display
                    self._save_locked()
                    return

    def list_entries(self):
        with self._lock:
            return [dict(e) for e in self.entries]


def config_bool(config, key, default=True):
    """Persisted on/off config value; tolerant of junk, default given."""
    value = (config or {}).get(key, default)
    if isinstance(value, str):
        return value.strip().lower() not in ("false", "off", "no", "0", "")
    return bool(value)


# ---------------------------------------------------------------- history
class PlayerHistory:
    """'Played with before' log: who you have shared lobbies with.

    Persisted as history.json. Keyed by sc2arcade handle when available
    (stable across renames), else by clan-stripped name key; a name-keyed
    entry is migrated to the handle key once both are seen together.
    Each lobby session counts once per player no matter how many polls
    see the roster: record_lobby() is called on every scan with a
    session id, and players already recorded for that session are
    skipped (the last session's keys are persisted, so a restart
    mid-lobby doesn't recount either). Display shows PRIOR encounters
    (excluding the current session) so a first meeting shows nothing.
    """

    def __init__(self, path=HISTORY_PATH, max_players=HISTORY_MAX_PLAYERS):
        self.path = path
        self.max_players = max_players
        data = load_json(path, {})
        self.players = data.get("players", {}) if isinstance(data, dict) else {}
        self._last_session = data.get("last_session") \
            if isinstance(data, dict) else None
        self._lock = threading.Lock()

    @staticmethod
    def key_for(raw_name, handle=None):
        return handle or ("name:" + strip_clan(raw_name).lower())

    def _save_locked(self):
        save_json(self.path, {"players": self.players,
                              "last_session": self._last_session})

    def _prune_locked(self):
        if len(self.players) <= self.max_players:
            return
        ranked = sorted(self.players.items(),
                        key=lambda kv: (kv[1].get("last_seen", ""),
                                        kv[1].get("seen", 0)),
                        reverse=True)
        self.players = dict(ranked[:self.max_players])

    def record_lobby(self, named_teams, session_id, battletag=None,
                     when=None):
        """Record one lobby session. named_teams: {label: [(name, handle)]}
        (plain names accepted). Returns names newly counted this session."""
        if not session_id:
            return []
        day = (when or datetime.date.today()).isoformat() \
            if not isinstance(when, str) else when
        counted = []
        with self._lock:
            if not self._last_session \
                    or self._last_session.get("id") != session_id:
                self._last_session = {"id": session_id, "keys": []}
            done = set(self._last_session["keys"])
            for label, items in (named_teams or {}).items():
                for item in items:
                    if isinstance(item, (tuple, list)):
                        raw = item[0]
                        handle = item[1] if len(item) > 1 else None
                    else:
                        raw, handle = item, None
                    if battletag and is_me(raw, battletag):
                        continue
                    key = self.key_for(raw, handle)
                    if key in done:
                        continue
                    # Migrate a name-keyed entry to the handle key.
                    if handle and key not in self.players:
                        name_key = self.key_for(raw)
                        if name_key in self.players:
                            self.players[key] = self.players.pop(name_key)
                            if name_key in done:
                                done.discard(name_key)
                                done.add(key)
                                continue
                    entry = self.players.get(key)
                    if entry is None:
                        entry = {"name": strip_clan(raw), "handle": handle,
                                 "seen": 0, "teammate": 0, "opponent": 0,
                                 "first_seen": day, "last_seen": None}
                        self.players[key] = entry
                    entry["seen_before"] = entry.get("seen", 0)
                    entry["last_seen_before"] = entry.get("last_seen")
                    entry["seen"] = entry.get("seen", 0) + 1
                    entry["name"] = strip_clan(raw)
                    if handle:
                        entry["handle"] = handle
                    entry["last_seen"] = day
                    entry["last_session"] = session_id
                    if label == "Your team":
                        entry["teammate"] = entry.get("teammate", 0) + 1
                    elif label == "Opponents":
                        entry["opponent"] = entry.get("opponent", 0) + 1
                    done.add(key)
                    counted.append(raw)
            self._last_session["keys"] = sorted(done)
            self._prune_locked()
            self._save_locked()
        return counted

    def lookup(self, raw_name, handle=None):
        with self._lock:
            entry = self.players.get(self.key_for(raw_name, handle))
            if entry is None and handle:
                entry = self.players.get(self.key_for(raw_name))
            return dict(entry) if entry else None

    def flag_for(self, raw_name, handle=None, session_id=None):
        """'seen 3× (last Dec 21)' for prior encounters, or None.

        When the player was counted in the current session, the count
        and date exclude that session (first meeting -> no flag)."""
        entry = self.lookup(raw_name, handle)
        if not entry:
            return None
        if session_id and entry.get("last_session") == session_id:
            count = entry.get("seen_before", 0)
            last = entry.get("last_seen_before")
        else:
            count = entry.get("seen", 0)
            last = entry.get("last_seen")
        if not count:
            return None
        text = f"seen {count}×"
        if last:
            try:
                d = datetime.date.fromisoformat(last)
                text += f" (last {d.strftime('%b')} {d.day})"
            except ValueError:
                pass
        return text


# ---------------------------------------------------------------- sc2arcade
def parse_handle(handle):
    """'1-S2-1-123456' -> (region, realm, profile_id) strings, or None.

    The lobby feed's player handle IS the profile address: region and
    realm and profile id map straight onto the profile URL, no search
    or name resolution needed.
    """
    m = re.fullmatch(r"(\d+)-S2-(\d+)-(\d+)", (handle or "").strip())
    return m.groups() if m else None


def arcade_profile_url(handle):
    parts = parse_handle(handle)
    if not parts:
        return None
    region, realm, profile_id = parts
    return (f"https://sc2arcade.com/profile/{region}/{realm}/{profile_id}"
            "/most-played")


def parse_most_played_html(page_html):
    """Direct Strike games played from a sc2arcade most-played page.

    Page lists "N. <map> <count> games · hosted H · <date>", most
    first, capped at 25 entries and including 0-game maps. Exact map
    name match only ("Direct Strike TE" etc. are different maps).
    Returns the count, 0 when Direct Strike is absent but the list
    reaches 0-game maps (any DS game would rank above those), or None
    when the list is truncated above zero / unparseable (unknown).
    """
    text = re.sub(r"<script.*?</script>", " ", page_html, flags=re.S | re.I)
    text = re.sub(r"<style.*?</style>", " ", text, flags=re.S | re.I)
    text = html_mod.unescape(re.sub(r"<[^>]+>", " ", text))
    text = re.sub(r"\s+", " ", text)
    entries = [(name.strip(), int(count)) for _rank, name, count in
               re.findall(r"(\d+)\. (.+?) (\d+) games", text)]
    if not entries:
        return None
    for name, count in entries:
        if name == "Direct Strike":
            return count
    if entries[-1][1] == 0:
        return 0
    return None


# ---------------------------------------------------------------- ds-rating
def dsr_search(query):
    """Search ds-rating via its own JSON endpoint. Returns list of dicts."""
    url = "https://ds-rating.com/dsr/search_players.php?s=" + urllib.parse.quote(query)
    data = json.loads(dsr_get(url))
    # An error page / proxy JSON without a players list is a lookup
    # ERROR, not "player not found" - raise so it is never cached
    # as a negative result.
    if not isinstance(data, dict) or not isinstance(data.get("players"), list):
        raise ValueError("unexpected ds-rating search response")
    out = []
    for p in data["players"]:
        out.append({
            "id": str(p.get("id")),
            "name": p.get("player_name") or "",
            "region": (p.get("region") or "").lower(),
            "rating": int(p["rating"]) if p.get("rating") else None,
            "position": p.get("position") or "",
            "games": int(p["games"]) if str(p.get("games", "")).isdigit() else None,
            "winrate": p.get("winrate") or "",
            "played_last": p.get("played_last") or "",
            "hours": p.get("played_duration_hours") or "",
        })
    return out


def rank_candidates(candidates, wanted_name, clan=None):
    """Prefer exact name, NA region, matching clan, more games, recent play."""
    def score(c):
        s = 0
        if strip_clan(c["name"]).lower() == wanted_name.lower():
            s += 100
        if c["region"] == "na":
            s += 40
        if clan and (parse_clan(c["name"]) or "").lower() == clan.lower():
            s += 60
        if c["rating"] is not None:
            s += 10
        s += min((c["games"] or 0) / 1000.0, 10)
        return s
    return sorted(candidates, key=score, reverse=True)


RECENT_WIN_SAMPLE = 20  # recent games used for the Recent W% stat


def recent_win_stats(changes_signed):
    """Win% from signed rating-change strings, newest first.

    Sign encodes result: '+' (incl. '+0') = win, '-' (incl. '-0') = loss.
    '...' rows (game not yet rated) are skipped. Returns dict or None.
    """
    rated = [c for c in changes_signed if c in ("+", "-") or
             (len(c) > 1 and c[0] in "+-" and c[1:].isdigit())]
    sample = rated[:RECENT_WIN_SAMPLE]
    if not sample:
        return None
    wins = sum(1 for c in sample if c.startswith("+"))
    return {"recent_wins": wins, "recent_games": len(sample),
            "recent_win_pct": round(100.0 * wins / len(sample))}


def parse_games_html(page_html):
    """Recent win% from a ds-rating /player/{id}/games page.

    The page server-renders the player's last ~200 games, each row:
    date, rating-after (or '...'), signed change (or '...'), mode, ...
    """
    text = re.sub(r"<script.*?</script>", " ", page_html, flags=re.S | re.I)
    text = re.sub(r"<style.*?</style>", " ", text, flags=re.S | re.I)
    text = html_mod.unescape(re.sub(r"<[^>]+>", " ", text))
    text = re.sub(r"\s+", " ", text)
    changes = re.findall(
        r"\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} (?:\d+|\.\.\.) ([+-]\d+|\.\.\.)",
        text)
    return recent_win_stats(changes) or {}


def parse_game_ids_html(page_html, limit=EARLY_GAS_SAMPLE):
    """Recent game ids from a /player/{id}/games page, newest
    first, deduped. Only /game/{id} links count."""
    ids, seen = [], set()
    for gid in re.findall(r'href="/game/(\d+)"', page_html or ""):
        if gid not in seen:
            seen.add(gid)
            ids.append(gid)
        if len(ids) >= limit:
            break
    return ids


def _html_to_text(page_html):
    text = re.sub(r"<script.*?</script>", " ", page_html or "",
                  flags=re.S | re.I)
    text = re.sub(r"<style.*?</style>", " ", text, flags=re.S | re.I)
    text = html_mod.unescape(re.sub(r"<[^>]+>", " ", text))
    return re.sub(r"\s+", " ", text).strip()


def parse_game_log_early_gas(page_html, player_id, player_name):
    """Count this player's gas events at <=60s in one ds-rating
    game page. Returns the count, or None when the player can't
    be identified on the page (that game counts for nothing —
    never guessed). Identification is by ds-rating player id link
    (exact), falling back to clan-stripped actor name in the log."""
    page_html = page_html or ""
    wanted_id = None if player_id is None else str(player_id)
    wanted_name = strip_clan(player_name or "").lower()
    identified = wanted_id is not None and \
        f'href="/player/{wanted_id}"' in page_html
    early_gas = 0
    for row in re.split(r"<tr[\s>]", page_html, flags=re.I)[1:]:
        row = re.split(r"</tr>", row, flags=re.I)[0]
        text = _html_to_text(row)
        m = re.match(r"(\d+):(\d{2}) gas \d+ [+-]?\d+ (.+)$", text)
        if not m:
            continue
        seconds = int(m.group(1)) * 60 + int(m.group(2))
        actor = m.group(3).strip()
        id_match = re.search(r'href="/player/(\d+)"', row)
        actor_id = id_match.group(1) if id_match else None
        is_player = (wanted_id is not None and actor_id == wanted_id) \
            or (actor_id is None and wanted_name
                and strip_clan(actor).lower() == wanted_name)
        if is_player:
            identified = True
            if seconds <= EARLY_GAS_WINDOW_SECONDS:
                early_gas += 1
    return early_gas if identified else None


def early_double_gas_stats(per_game_counts):
    """Aggregate per-game early-gas counts (None = not counted).
    Flag threshold applied by player_flags: >1 double-gas game."""
    sampled = [c for c in per_game_counts if c is not None]
    return {"early_double_gas_games": sum(1 for c in sampled if c >= 2),
            "early_gas_sampled_games": len(sampled)}


def parse_profile_html(page_html):
    """Extract main commander + recent form from a ds-rating profile page."""
    text = re.sub(r"<script.*?</script>", " ", page_html, flags=re.S | re.I)
    text = re.sub(r"<style.*?</style>", " ", text, flags=re.S | re.I)
    text = html_mod.unescape(re.sub(r"<[^>]+>", " ", text))
    text = re.sub(r"\s+", " ", text)
    info = {}
    m = re.search(r"Rating (\d+) (#\d+)", text)
    if m:
        info["rating"] = int(m.group(1)); info["position"] = m.group(2)
    m = re.search(r"Games (\d+) Winrate ([\d.]+%)", text)
    if m:
        info["games"] = int(m.group(1)); info["winrate"] = m.group(2)
    # Commanders stats table: first row after the header is the main commander
    m = re.search(r"Commanders stats commander games winrate apm tier gas duration "
                  r"([A-Za-z]+) (\d+) ([\d.]+%)", text)
    if m:
        info["main_commander"] = m.group(1)
        info["main_games"] = int(m.group(2))
    # Recent games rating changes (form): dates followed by +N / -N
    changes = re.findall(r"\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} ([+-]\d+)", text)
    if changes:
        info["recent_changes"] = [int(c) for c in changes[:5]]
    # "other leaves 50 (2.5%) afk 0" / "afk 7 (4.7%)" — leave/AFK
    # history for the teammate leave-risk flag. Absent = unknown.
    m = re.search(
        r"other leaves (\d+) \(([\d.]+)%\) afk (\d+)(?: \(([\d.]+)%\))?",
        text)
    if m:
        info["leaves"] = int(m.group(1))
        info["leave_rate"] = float(m.group(2))
        info["afk"] = int(m.group(3))
        info["afk_rate"] = float(m.group(4)) if m.group(4) else 0.0
    m = re.search(r"region (\w+)", text)
    if m:
        info["region"] = m.group(1)
    return info


def habit_cache_fresh(entry, now=None):
    if now is None:
        now = time.time()
    return bool(entry and entry.get("_habit_ts") and
                now - entry["_habit_ts"] < HABIT_CACHE_TTL and
                entry.get("early_gas_sampled_games") is not None)


def merge_enrichment(result, profile, games, gas_stats=None):
    """Merge profile/games-page data into a fast (search-only) result.

    Search data wins where present (rating/winrate/games are already
    there); profile fills gaps and adds main commander + form +
    leave/AFK; games page adds Recent W%; gas_stats adds early
    double-gas counts (None = unknown, fields stay absent so no
    flag is shown). Returns a new dict, stage='full'.
    """
    merged = dict(result)
    for k, v in (profile or {}).items():
        if merged.get(k) in (None, ""):
            merged[k] = v
    if profile is not None:
        merged["main_commander"] = profile.get("main_commander")
        merged["recent_changes"] = profile.get("recent_changes")
        merged["leaves"] = profile.get("leaves")
        merged["leave_rate"] = profile.get("leave_rate")
        merged["afk"] = profile.get("afk")
        merged["afk_rate"] = profile.get("afk_rate")
    merged.update(games or {})
    if gas_stats:
        merged.update(gas_stats)
    merged["_enrich_v"] = ENRICHMENT_VERSION
    merged["stage"] = "full"
    return merged


class Scout:
    """ds-rating lookups, split into a fast pass and an enrich pass.

    lookup_fast(): cache hit (full data) or ONE search request, which
    already carries rating/rank/winrate/games - enough for the verdict.
    enrich(): profile + games page for Recent W%/main/form, then cache.
    Thread-safe: lookups run in a pool.
    """

    def __init__(self, cache_path=CACHE_PATH, config_path=CONFIG_PATH,
                 banlist_path=None, history_path=None):
        self.cache_path = cache_path
        self.config_path = config_path
        app_dir = os.path.dirname(os.path.abspath(config_path))
        if banlist_path is None:
            banlist_path = os.path.join(app_dir, "banlist.json")
        if history_path is None:
            history_path = os.path.join(app_dir, "history.json")
        self.banlist = BanList(banlist_path)
        self.history = PlayerHistory(history_path)
        self.cache = load_json(cache_path, {"players": {}, "picks": {}})
        self.cache.setdefault("players", {})
        self.cache.setdefault("picks", {})
        # Self-heal caches written before negative results got a short
        # TTL: drop error entries outright and negatives older than
        # NEGATIVE_CACHE_TTL, so a poisoned "not on ds-rating" from an
        # earlier outage does not survive an app update/restart.
        now = time.time()
        self.cache["players"] = {
            k: v for k, v in self.cache["players"].items()
            if isinstance(v, dict)
            and ((v.get("found") and not v.get("error"))
                 or cache_entry_fresh(v, now))}
        self.config = load_json(config_path, {})
        # config.json (gitignored, local only) takes precedence; the
        # placeholder default only applies on a fresh install.
        self.config.setdefault("battletag", DEFAULT_BATTLETAG)
        self.config.setdefault("region_id", DEFAULT_REGION_ID)
        # Auto-scanning is opt-in: OFF until manually turned on (kind
        # to the community APIs; Dec 22, 2026). One-time migration:
        # configs written before this stored scanning=true as the old
        # default even if the toggle was never touched, so force OFF
        # once, then respect the persisted preference.
        if not self.config.get("scanning_opt_in"):
            self.config["scanning"] = False
            self.config["scanning_opt_in"] = True
        self.config["scanning"] = scanning_from_config(self.config)
        # Sound alerts, auto-clear, auto-off on game start (default ON).
        self.config["sound_enabled"] = config_bool(
            self.config, "sound_enabled", True)
        self.config["auto_clear"] = config_bool(
            self.config, "auto_clear", True)
        self.config["auto_off_on_game_start"] = config_bool(
            self.config, "auto_off_on_game_start", True)
        # OCR bounding boxes: default team boxes ON out of the box
        # (calibrated from a full-screen shot — no setup needed).
        # Stored None = user explicitly chose full frame; stored
        # pair = dragged custom boxes; invalid falls back.
        if "ocr_regions" not in self.config:
            self.config["ocr_regions"] = (
                None if self.config.get("ocr_region", "unset") is None
                else [dict(r) for r in DEFAULT_OCR_REGIONS])
        elif self.config["ocr_regions"] is not None:
            self.config["ocr_regions"] = (
                normalize_ocr_regions(self.config["ocr_regions"])
                or [dict(r) for r in DEFAULT_OCR_REGIONS])
        self.config.pop("ocr_region", None)
        self._lock = threading.Lock()

    def save(self):
        with self._lock:
            save_json(self.cache_path, self.cache)
            save_json(self.config_path, self.config)

    def _store(self, key, result):
        with self._lock:
            self.cache["players"][key] = result
            save_json(self.cache_path, self.cache)

    def lookup_fast(self, raw_name):
        """Cache or search-only lookup. Result has stage 'fast' or 'full'."""
        clan = parse_clan(raw_name)
        name = strip_clan(raw_name)
        key = name.lower()
        now = time.time()
        with self._lock:
            cached = self.cache["players"].get(key)
            pick_id = self.cache["picks"].get(key)
        if cache_entry_fresh(cached, now):
            return dict(cached, stage="full")

        query = name
        if clan:
            query += f" <{clan}"
        query += " @na"
        candidates = dsr_search(query)
        if not candidates:  # retry without region/clan constraints
            candidates = dsr_search(name)
        if not candidates:
            result = {"query": raw_name, "name": name, "found": False,
                      "stage": "full", "_ts": now}
            self._store(key, result)
            return result

        ranked = rank_candidates(candidates, name, clan)
        chosen = next((c for c in ranked if c["id"] == pick_id), ranked[0])
        exact_na = [c for c in ranked
                    if strip_clan(c["name"]).lower() == name.lower()
                    and c["region"] == "na"]
        # Ambiguous only if a second exact-NA match is genuinely close
        # (similar games volume) - a 2,000-game You vs a 3-game You is not.
        ambiguous = False
        if len(exact_na) > 1 and not pick_id:
            top_games = exact_na[0].get("games") or 0
            second_games = exact_na[1].get("games") or 0
            ambiguous = second_games >= max(50, top_games * 0.25)

        result = dict(chosen)
        result.update({"query": raw_name, "found": True, "ambiguous": ambiguous,
                       "candidates": ranked[:6], "stage": "fast", "_ts": now})
        return result

    def enrich(self, result):
        """Second pass: profile + games page + early-gas sample,
        merge, cache 12h (complete enrichments only)."""
        if result.get("stage") == "full" or not result.get("found"):
            return result
        # Profile and games page are independent - fetch concurrently
        # (global request spacing still applies via dsr_get).
        def fetch_html(url):
            try:
                return dsr_get(url)
            except Exception:
                return None
        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
            f_profile = pool.submit(
                fetch_html, f"https://ds-rating.com/player/{result['id']}")
            f_games = pool.submit(
                fetch_html,
                f"https://ds-rating.com/player/{result['id']}/games")
            profile_html, games_html = f_profile.result(), f_games.result()
        profile = parse_profile_html(profile_html) if profile_html else None
        games = parse_games_html(games_html) if games_html else None
        # Early double-gas: sample the player's most recent games'
        # logs (background only; fast verdict already rendered).
        # Failed/unidentified games never count, and an incomplete
        # sample that doesn't already flag stays unknown and is NOT
        # cached as a negative — next lobby retries.
        gas_stats, gas_complete = None, False
        cached_habit = self.cache.get("players", {}).get(
            strip_clan(result.get("query", "")).lower())
        if habit_cache_fresh(cached_habit) and \
                str(cached_habit.get("id")) == str(result.get("id")):
            # Habits change over days: reuse, skip game-log fetches.
            gas_stats = {
                "early_double_gas_games":
                    cached_habit["early_double_gas_games"],
                "early_gas_sampled_games":
                    cached_habit["early_gas_sampled_games"]}
            gas_complete = True
        elif games_html:
            game_ids = parse_game_ids_html(games_html)

            def fetch_game(gid):
                html = fetch_html(f"https://ds-rating.com/game/{gid}")
                if not html:
                    return (True, None)
                return (False, parse_game_log_early_gas(
                    html, result.get("id"), result.get("name")))

            with concurrent.futures.ThreadPoolExecutor(
                    max_workers=4) as pool:
                counts = list(pool.map(fetch_game, game_ids))
            stats = early_double_gas_stats([c for _f, c in counts])
            incomplete = any(failed or c is None for failed, c in counts)
            gas_complete = not incomplete
            if not incomplete or \
                    stats["early_double_gas_games"] >= EARLY_GAS_MIN_GAMES:
                gas_stats = stats
        merged = merge_enrichment(result, profile, games, gas_stats)
        merged["_ts"] = time.time()
        if gas_complete:
            merged["_habit_ts"] = (
                cached_habit["_habit_ts"]
                if habit_cache_fresh(cached_habit) and
                str(cached_habit.get("id")) == str(result.get("id"))
                else merged["_ts"])
        # Cache only a complete enrichment (see web enrich()).
        if profile and games_html and (gas_complete or (
                gas_stats and gas_stats["early_double_gas_games"]
                >= EARLY_GAS_MIN_GAMES)):
            self._store(strip_clan(result.get("query", "")).lower(),
                        merged)
        return merged

    def lookup(self, raw_name, enrich=True):
        """Full lookup (fast + enrich). Positives cached 12h, negatives
        10 min, errors never cached. Remembered picks win."""
        result = self.lookup_fast(raw_name)
        return self.enrich(result) if enrich else result

    def arcade_cached(self, handle):
        """Fresh cached DS games count for a handle, or None. No network."""
        if not handle:
            return None
        with self._lock:
            hit = self.cache.get("arcade", {}).get(handle)
        if hit and time.time() - hit.get("_ts", 0) < ARCADE_CACHE_TTL:
            return hit.get("ds_games")
        return None

    def arcade_ds_games(self, handle):
        """sc2arcade Direct Strike games played for a lobby handle.

        Cached 24h per handle in cache.json. Returns int or None
        (unknown / fetch failed - failures are not cached, so the next
        lobby retries). Never raises.
        """
        url = arcade_profile_url(handle)
        if not url:
            return None
        cached = self.arcade_cached(handle)
        if cached is not None:
            return cached
        with self._lock:
            hit = self.cache.get("arcade", {}).get(handle)
        if hit and time.time() - hit.get("_ts", 0) < ARCADE_CACHE_TTL:
            return hit.get("ds_games")  # cached unknown (truncated list)
        try:
            count = parse_most_played_html(arcade_get(url))
        except Exception:
            return None
        with self._lock:
            self.cache.setdefault("arcade", {})[handle] = {
                "ds_games": count, "_ts": time.time()}
            save_json(self.cache_path, self.cache)
        return count

    def remember_pick(self, raw_name, player_id):
        key = strip_clan(raw_name).lower()
        with self._lock:
            self.cache["picks"][key] = str(player_id)
            self.cache["players"].pop(key, None)  # force re-lookup with pick
            save_json(self.cache_path, self.cache)


# ---------------------------------------------------------------- lobby feed
def fetch_open_lobbies_payload():
    """Whole open-lobbies feed payload: items + observedAt timestamps.

    The timestamps matter: sc2arcade's own clients poll Battle.net on a
    ~30-50s cycle, so the feed snapshot is routinely tens of seconds
    old. observedAt (top level, and per-region under "regions") says
    when their snapshot was taken — the UI shows that age honestly and
    the watcher aligns idle polling to their refresh cycle.
    """
    data = json.loads(http_get("https://sc2arcade.com/api/v2/lobbies/open"))
    return data if isinstance(data, dict) else {"items": []}


def fetch_open_lobbies():
    return fetch_open_lobbies_payload().get("items", [])


def parse_feed_timestamp(value):
    """ISO-8601 feed timestamp -> epoch seconds (float), or None.

    Accepts the feed's "...Z" form (with or without fractional
    seconds / explicit offset) and plain epoch numbers. Anything
    missing or unparseable is None — callers omit the age then.
    """
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return float(value) if value > 0 else None
    if not isinstance(value, str) or not value.strip():
        return None
    text = value.strip()
    if text.endswith(("Z", "z")):
        text = text[:-1] + "+00:00"
    try:
        moment = datetime.datetime.fromisoformat(text)
    except ValueError:
        return None
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=datetime.timezone.utc)
    return moment.timestamp()


def feed_observed_at(payload, region_id=DEFAULT_REGION_ID):
    """Snapshot time (epoch seconds) for the configured region.

    Prefers regions[<id>].observedAt (regions refresh independently);
    falls back to the top-level observedAt. None when neither parses.
    region_id 0/None ("any") uses the top-level stamp.
    """
    if not isinstance(payload, dict):
        return None
    if region_id:
        regions = payload.get("regions")
        if isinstance(regions, dict):
            entry = regions.get(str(region_id))
            if entry is None:
                entry = regions.get(region_id)
            if isinstance(entry, dict):
                stamp = parse_feed_timestamp(entry.get("observedAt"))
                if stamp is not None:
                    return stamp
    return parse_feed_timestamp(payload.get("observedAt"))


def format_feed_age(observed_at, now=None):
    """'feed 40s old' / 'feed 2m 05s old', or None when unknown.

    Clock skew (observedAt slightly in the future) clamps to 0s.
    """
    if observed_at is None:
        return None
    if now is None:
        now = time.time()
    age = max(0, int(now - observed_at))
    if age < 60:
        return f"feed {age}s old"
    return f"feed {age // 60}m {age % 60:02d}s old"


class FeedPollScheduler:
    """Align idle polling to sc2arcade's refresh cycle.

    Their snapshot (observedAt) only advances every ~30-50s; between
    refreshes the feed content is identical, so polling it every 2s
    while no lobby is found is pure waste — and a lobby created just
    after their snapshot still can't appear until the next one.

    Design:
    - Learn the period from deltas between successive distinct
      observedAt values (EMA, clamped 10-90s; a delta that looks like
      a multiple of the estimate — we slept through a refresh — is
      divided back down).
    - In a lobby: keep the normal 2s cadence (roster filling is
      time-critical and each poll may catch their refresh).
    - No lobby + known period: sleep until predicted refresh
      (observedAt + period + epsilon), capped, since nothing can
      change before then. If the refresh is overdue (their cycle
      slipped), fall back to 2s polling until it advances.
    - No estimate yet / no timestamps: normal 2s cadence.
    Manual scans always fetch immediately and are unaffected.
    Total request rate never exceeds the old 2s polling; idle rate
    drops to roughly one poll per refresh cycle.
    """

    MIN_PERIOD = 10.0
    MAX_PERIOD = 90.0
    EPSILON = 1.0        # land just after their snapshot, not on it
    MAX_IDLE_WAIT = 60.0  # safety cap vs a bad period estimate

    def __init__(self, base_delay=LOBBY_POLL_SECONDS):
        self.base_delay = float(base_delay)
        self.last_observed_at = None
        self.period = None

    def observe(self, observed_at):
        """Record a feed snapshot time; update the period estimate."""
        if observed_at is None:
            return
        if self.last_observed_at is not None \
                and observed_at > self.last_observed_at:
            delta = observed_at - self.last_observed_at
            if self.period and delta > 1.6 * self.period:
                # Slept through one or more refreshes: the delta is a
                # multiple of the true period, not a longer period.
                delta = delta / max(1, round(delta / self.period))
            if 3 <= delta <= 180:
                delta = min(self.MAX_PERIOD, max(self.MIN_PERIOD, delta))
                self.period = delta if self.period is None else \
                    0.5 * self.period + 0.5 * delta
        if self.last_observed_at is None \
                or observed_at > self.last_observed_at:
            self.last_observed_at = observed_at

    def next_delay(self, now, in_lobby=False):
        """Seconds to wait before the next auto-poll."""
        if in_lobby or self.period is None \
                or self.last_observed_at is None:
            return self.base_delay
        predicted = self.last_observed_at + self.period + self.EPSILON
        wait = predicted - now
        if wait <= 0:
            # Refresh overdue: their cycle slipped (or the estimate is
            # short). Poll at the normal cadence until it advances.
            return self.base_delay
        return min(max(wait, 1.0), self.MAX_IDLE_WAIT)


def is_me(name, battletag):
    """Exact tag match, or same name part with a different number.

    The feed's number can differ from the Battle.net tag (e.g. You#1234
    in sc2arcade vs You#5678 on Battle.net), so name-part equality counts.
    """
    if not name or not battletag:
        return False
    if name.strip().lower() == battletag.strip().lower():
        return True
    return strip_clan(name).lower() == strip_clan(battletag).lower()


def find_my_lobby(items, battletag, region_id=DEFAULT_REGION_ID):
    """Find the open Direct Strike lobby whose roster contains battletag.

    Exact tag match wins; if no lobby matches exactly, fall back to a
    name-part match (different number) so a tag-number mismatch can
    never silently hide your lobby again.
    """
    tag = battletag.strip().lower()
    name_part = strip_clan(battletag).lower()
    fallback = None
    for item in items:
        if region_id and item.get("regionId") != region_id:
            continue
        if "direct strike" not in (item.get("map", {}).get("name", "").lower()):
            continue
        slots = item.get("roster", {}).get("slots", [])
        names = [(s.get("player") or {}).get("name", "") for s in slots]
        if any(n.lower() == tag for n in names):
            return item
        if fallback is None and any(
                strip_clan(n).lower() == name_part for n in names if n):
            fallback = item
    return fallback


def lobby_roster(item):
    """Return {team_number: [(battleTag name, handle)]} for human slots,
    each team sorted by lobby slot number.

    The handle (e.g. '1-S2-1-123456') addresses the player's sc2arcade
    profile directly - it is how the DS games count is resolved. Slot
    order within a team is the lane order: teammate i is across from
    opponent i (direct cross), so display and lane pairing both rely
    on this sort. (Verified live 2026-12-22: feed slots carry explicit
    slot+team; teams are usually slots 1-3 vs 4-6, occasionally
    interleaved after team switches, hence sorting within team.)
    """
    teams = {}
    slots = sorted(item.get("roster", {}).get("slots", []),
                   key=lambda s: s.get("slot") or 0)
    for s in slots:
        if s.get("kind") == "human" and s.get("player"):
            p = s["player"]
            teams.setdefault(s.get("team", 0), []).append(
                (p["name"], p.get("handle")))
    return teams


def lobby_teams(item):
    """Return {team_number: [battleTag names]} for human slots."""
    return {t: [name for name, _handle in players]
            for t, players in lobby_roster(item).items()}


def named_lobby_teams(lobby, battletag):
    """Lobby roster as {"Your team": [(name, handle)], "Opponents": [...]}.

    Your team is whichever roster team contains your tag; every other
    team collapses into "Opponents" (Direct Strike is two-sided).
    """
    teams = lobby_roster(lobby)
    my_team_no = next(
        (t for t, ns in teams.items()
         if any(is_me(n, battletag) for n, _h in ns)), None)
    named = {}
    for t, ns in sorted(teams.items()):
        label = "Your team" if t == my_team_no else "Opponents"
        named.setdefault(label, []).extend(ns)
    # Stable display order: Your team first, then Opponents.
    return {label: named[label]
            for label in ("Your team", "Opponents") if label in named}


class ScanGate:
    """In-flight guard for manual scans: one at a time, no spam clicks."""

    def __init__(self):
        self._lock = threading.Lock()
        self._busy = False

    def try_acquire(self):
        with self._lock:
            if self._busy:
                return False
            self._busy = True
            return True

    def release(self):
        with self._lock:
            self._busy = False

    @property
    def busy(self):
        with self._lock:
            return self._busy


def should_scan(watch_on, manual_requested):
    """Watcher loop decision: auto-poll when scanning is ON; a manual
    request scans once even with scanning OFF (one-shot)."""
    return bool(watch_on or manual_requested)


def scanning_from_config(config):
    """Persisted auto-scanning state; default OFF (opt-in), junk-tolerant."""
    value = (config or {}).get("scanning", False)
    if isinstance(value, str):
        return value.strip().lower() not in ("false", "off", "no", "0", "")
    return bool(value)


def scanning_button_state(on):
    """(label, bg, fg) for the scanning toggle: text + indicator dot +
    color, unmistakable at a glance."""
    if on:
        return ("● Automatic Scanning: ON", "#1a7f37", "white")
    return ("○ Automatic Scanning: OFF — turn on to scout", "#1f6feb", "white")


def scan_status_line(on, last_summary=None, feed_age=None):
    """Persistent scanning status: state + last scan result/time.

    feed_age is the preformatted format_feed_age() text (or None);
    appended so upstream snapshot lag is visible, not mysterious.
    """
    state = (f"● Auto-scanning ON (every {LOBBY_POLL_SECONDS}s)"
             if on else "○ Auto-scanning OFF (manual scan still works)")
    line = f"{state} · {last_summary or 'no scan yet'}"
    if feed_age:
        line += f" · {feed_age}"
    return line


def clear_status_text(scanning_on):
    """Status feedback after Clear, honest about repopulation."""
    if scanning_on:
        return "Cleared — scanning on, will repopulate on next poll."
    return "Cleared."


def scan_lobby_once(battletag, region_id=DEFAULT_REGION_ID,
                    fetch=fetch_open_lobbies_payload):
    """One immediate lobby-feed scan (the manual "Scan lobby now" path,
    also used by the auto-watcher). Returns a result dict; raises on
    feed errors so the caller can back off / report.

    fetch() may return the whole feed payload dict (current) or a bare
    items list (older callers/tests); either way the result carries
    feed_observed_at (epoch seconds or None) for the age indicator
    and the poll scheduler.
    """
    payload = fetch()
    if isinstance(payload, dict):
        items = payload.get("items", [])
        observed_at = feed_observed_at(payload, region_id)
    else:
        items, observed_at = payload, None
    lobby = find_my_lobby(items, battletag, region_id)
    if not lobby:
        return {"found": False, "named_teams": None, "roster_key": None,
                "player_count": 0, "map_name": None, "lobby_id": None,
                "seats_taken": None, "seats_capacity": None,
                "feed_observed_at": observed_at}
    teams = lobby_roster(lobby)
    seats = lobby.get("seats") or {}
    return {"found": True,
            "named_teams": named_lobby_teams(lobby, battletag),
            "roster_key": json.dumps(teams, sort_keys=True),
            "player_count": sum(len(ns) for ns in teams.values()),
            "map_name": (lobby.get("map") or {}).get("name"),
            "lobby_id": lobby.get("id") or lobby.get("lobbyId"),
            "seats_taken": seats.get("taken"),
            "seats_capacity": seats.get("capacity"),
            "feed_observed_at": observed_at}


def scan_status_text(result, battletag, when=None):
    """Status-line feedback for a manual scan, found or not, so the
    click visibly did something even if the roster is unchanged."""
    if when is None:
        when = time.strftime("%I:%M:%S %p").lstrip("0")
    if result.get("found"):
        seats = ""
        if result.get("seats_taken") is not None:
            seats = f", {result['seats_taken']}/{result['seats_capacity']}"
        return (f"Scanned {when} — lobby found "
                f"({result.get('map_name') or 'Direct Strike'}{seats}, "
                f"{result['player_count']} players).")
    return (f"Scanned {when} — no public lobby with {battletag} "
            "right now.")


# ---------------------------------------------------------------- client API
# The /game endpoint returns id/name/type/race/result per player - NO
# team assignment. Teams are recovered by cross-referencing the last
# lobby-feed roster; without one, players render under an explicit
# teams-unknown section instead of falsely as your teammates.
TEAMS_UNKNOWN_LABEL = "In game — teams unknown"


def parse_game_player_records(data):
    """Parse SC2 client API /game JSON -> [{name, team}] (in-game).

    `team` is None with the real endpoint (it exposes no team field);
    team/teamId/alliance are read if a future client ever sends them.
    """
    players = []
    for p in (data or {}).get("players", []):
        if p.get("type") == "user" and p.get("name"):
            team = p.get("team", p.get("teamId", p.get("alliance")))
            players.append({"name": p["name"], "team": team})
    return players


def parse_game_payload(data):
    """Parse SC2 client API /game JSON -> list of player names (in-game)."""
    return [p["name"] for p in parse_game_player_records(data)]


def fetch_client_game_players(timeout=3):
    """In-game player records [{name, team}] from localhost:6119/game."""
    return parse_game_player_records(
        json.loads(http_get("http://127.0.0.1:6119/game", timeout=timeout)))


def client_api_teams(players, last_lobby_teams=None, battletag=None):
    """Group in-game client-API players into display teams.

    players: [{name, team}] records (plain name strings also accepted).
    Resolution order: (1) team fields if the payload ever carries them
    for everyone; (2) cross-reference the last lobby-feed roster by
    name part (client names may carry clan tags, lobby names are
    BattleTags) - matched players keep their lobby (name, handle) item
    so DS games/colors/ban flags carry over, unmatched players go to
    the teams-unknown section; (3) no roster to cross-reference ->
    everyone under TEAMS_UNKNOWN_LABEL, never all "Your team".
    """
    records = [{"name": p, "team": None} if isinstance(p, str) else p
               for p in players]
    if records and all(p.get("team") is not None for p in records):
        by_team = {}
        for p in records:
            by_team.setdefault(p["team"], []).append(p["name"])
        my_team = next(
            (t for t, ns in by_team.items()
             if battletag and any(is_me(n, battletag) for n in ns)), None)
        if my_team is not None and len(by_team) == 2:
            other = next(t for t in by_team if t != my_team)
            return {"Your team": by_team[my_team],
                    "Opponents": by_team[other]}
        return {f"Team {t}": ns for t, ns in sorted(by_team.items(),
                                                      key=lambda kv: str(kv[0]))}
    if last_lobby_teams:
        known = {}
        for label, items in last_lobby_teams.items():
            for item in items:
                name = item[0] if isinstance(item, (tuple, list)) else item
                known[strip_clan(name).lower()] = (label, item)
        grouped, matched = {}, 0
        for p in records:
            hit = known.get(strip_clan(p["name"]).lower())
            if hit:
                grouped.setdefault(hit[0], []).append(hit[1])
                matched += 1
            else:
                grouped.setdefault(TEAMS_UNKNOWN_LABEL, []).append(p["name"])
        if matched:
            order = ("Your team", "Opponents", TEAMS_UNKNOWN_LABEL)
            return {label: grouped[label] for label in order
                    if label in grouped}
    return {TEAMS_UNKNOWN_LABEL: [p["name"] for p in records]}


def game_in_progress(players):
    """True when the client API reports a loaded match (2+ user players;
    Direct Strike is 2v2/3v3, so a solo menu state never counts)."""
    return bool(players) and len(players) >= 2


def should_auto_clear(enabled, scanning_on, roster_source,
                      roster_displayed, players):
    """Auto-clear decision: only a lobby-feed roster, only while
    scanning, only when a match has actually loaded. A manual/OCR/
    client-API roster you explicitly pulled up is never wiped."""
    return bool(enabled and scanning_on and roster_displayed
                and roster_source == "lobby"
                and game_in_progress(players))


def should_stop_on_game_start(enabled, scanning_on, screen_watch_on,
                              roster_source, roster_displayed, players):
    """Auto-off decision ("turn it off once a game starts — being
    kind to those APIs"): stop feed scanning and/or screen watch
    when the client API shows a loaded match and an automatically
    maintained roster (lobby feed or screen watch) is displayed.
    Manual/client rosters the user pulled up explicitly don't count,
    and nothing stops if neither scanner is running."""
    return bool(enabled and roster_displayed
                and (scanning_on or screen_watch_on)
                and roster_source in ("lobby", "watch")
                and game_in_progress(players))


# ---------------------------------------------------------------- verdict
def strength_label(rating):
    if rating is None:
        return ("unknown", "#888888")
    if rating < 2500:
        return ("WEAK", "#d33")
    if rating < 4000:
        return ("below avg", "#e80")
    if rating < 5500:
        return ("solid", "#8a0")
    return ("STRONG", "#2a2")


# Traffic-light row colors. Rating is the basis wherever a rating
# exists; winrate/Recent W% only color players with NO current rating
# (the common case in a lobby - otherwise most rows would be gray).
# Bands are tighter than the old weak<2500 / strong>=5500 extremes,
# which left nearly every rated player uncolored/yellow: sub-3000 is
# below a typical lobby, 4500+ is a genuinely solid teammate.
RATING_GREEN_MIN = 4500
RATING_YELLOW_MIN = 3000
ROW_COLORS = {  # tag -> (background, foreground); dark text on clear tints
    "green": ("#95d68f", "black"),
    "yellow": ("#ffe066", "black"),
    "red": ("#ff9e9e", "black"),
    "unknown": ("#e8e8e8", "#555555"),   # pending / not found / no data
    "banned": ("#b00020", "white"),     # dark red: never blends with red
}


def _pct(value):
    """'72.2%' / 72.2 -> 72.2; anything unparseable -> None."""
    try:
        return float(str(value).rstrip("%"))
    except (TypeError, ValueError):
        return None


def player_color(p):
    """Traffic-light tag for a player dict: green|yellow|red|unknown|banned.

    Rated: rating band only (green >=4500, yellow 3000-4499, red <3000),
    regardless of winrate/form. Unrated: winrate band (green >=55,
    yellow 45-54, red <45), adjusted by Recent W% once enrichment lands
    (hot streak can lift red->yellow or yellow->green; a cold streak
    drops a sub-50% player to red and keeps a 55%+ player out of green).
    Pending / not found / no usable stats: unknown (gray). Banned wins
    over everything, even while the lookup is still pending.
    """
    if p.get("banned"):
        return "banned"
    if p.get("pending") or not p.get("found"):
        return "unknown"
    rating = p.get("rating")
    if rating is not None:
        if rating >= RATING_GREEN_MIN:
            return "green"
        if rating >= RATING_YELLOW_MIN:
            return "yellow"
        return "red"
    # No current rating: fall back to winrate (+ Recent W% when known).
    winrate = _pct(p.get("winrate"))
    if winrate is None:
        return "unknown"
    games = p.get("games")
    if games is not None and games < 20:
        return "unknown"  # winrate over a handful of games means nothing
    recent = p.get("recent_win_pct") \
        if (p.get("recent_games") or 0) >= 10 else None
    if winrate >= 55 and (recent is None or recent >= 45):
        return "green"
    if winrate >= 52 and recent is not None and recent >= 65:
        return "green"
    if winrate < 45 and not (recent is not None and recent >= 65):
        return "red"
    if recent is not None and recent <= 30 and winrate < 50:
        return "red"
    return "yellow"


# ---------------------------------------------------------------- sound alerts
# Banned player (either team) = urgent double-beep; red-band teammate =
# single lower beep. Fires once per new arrival: AlertTracker remembers
# who already alerted while they stay in the roster, prunes players who
# leave (a rejoin alerts again), and reset()s on Clear / game start.
ALERT_PATTERNS = {  # kind -> [(frequency Hz, duration ms), ...]
    "banned": [(1320, 180), (1320, 180)],
    "red": [(660, 250)],
}


def play_alert(kind, beeper=None, bell=None):
    """Play an alert pattern. Windows: winsound (stdlib). Elsewhere:
    the tkinter bell via the `bell` callable, else silent no-op.
    `beeper(freq, ms)` is injectable for tests. Blocking: call from a
    thread, not the UI thread."""
    pattern = ALERT_PATTERNS.get(kind)
    if not pattern:
        return False
    if beeper is None:
        try:
            import winsound
            beeper = winsound.Beep
        except Exception:
            beeper = None
    if beeper is not None:
        for freq, ms in pattern:
            beeper(freq, ms)
        return True
    if bell is not None:
        bell()
        if kind == "banned":
            bell()
        return True
    return False


class AlertTracker:
    """Decides which roster arrivals deserve a sound, exactly once.

    update(grouped, enabled) -> [(kind, display_name), ...] to play now.
    grouped: {label: [player dicts]} as built by the GUI render (each
    dict carries name/query, banned, and the stats player_color needs).
    Tracking runs even while muted, so unmuting mid-lobby doesn't blast
    alerts for players who were already there."""

    def __init__(self, self_name=SELF_DS_NAME):
        self.self_name = self_name.lower()
        self._alerted = {}   # player key -> kind already alerted
        self._lock = threading.Lock()

    def reset(self):
        with self._lock:
            self._alerted = {}

    def update(self, grouped, enabled=True):
        present, triggers = {}, []
        for label, players in (grouped or {}).items():
            for p in players:
                name = strip_clan(p.get("name") or p.get("query", ""))
                key = name.lower()
                if not key or key == self.self_name:
                    continue
                kind = None
                if p.get("banned"):
                    kind = "banned"          # either team
                elif label == "Your team" and player_color(p) == "red":
                    kind = "red"             # red-band teammate only
                present[key] = kind
                if kind and self._alerted.get(key) != kind:
                    # New arrival, or escalation (red -> banned).
                    triggers.append((kind, name))
                    present[key] = kind
        with self._lock:
            # Remember only players still present (leavers re-alert on
            # rejoin); non-triggering present players keep prior state
            # only if they triggered before at the same/lower kind.
            self._alerted = {
                k: (present[k] or self._alerted.get(k))
                for k in present
                if present[k] or self._alerted.get(k)}
            for kind, name in triggers:
                self._alerted[name.lower()] = kind
        return triggers if enabled else []


def leave_risk(p):
    """High leave/AFK history from the ds-rating profile, or None
    when unknown / below threshold / too few games. Thresholds:
    leaves >=10% of games or AFK >=3% (Jonas himself: 2.5% / 0%)."""
    if (p.get("games") or 0) < LEAVE_RISK_MIN_GAMES:
        return None
    leave_rate, afk_rate = p.get("leave_rate"), p.get("afk_rate")
    if leave_rate is None and afk_rate is None:
        return None
    if (leave_rate or 0) < LEAVE_RISK_MIN_RATE and \
            (afk_rate or 0) < AFK_RISK_MIN_RATE:
        return None
    return {"leave_rate": leave_rate, "afk_rate": afk_rate}


def player_flags(p, is_teammate=False):
    flags = []
    if p.get("banned"):
        flags.append("⛔ BANNED")
    # Brand-new to Direct Strike (sc2arcade public-lobby games). Shown
    # even while pending / not on ds-rating - a new player is exactly
    # who has no ds-rating record yet.
    arcade_games = p.get("arcade_ds_games")
    if arcade_games is not None and arcade_games < NEW_DS_GAMES_MAX:
        flags.append(f"⚠ new ({arcade_games} DS games)")
    if p.get("seen_flag"):
        flags.append(p["seen_flag"])
    if p.get("pending") or p.get("found") is None:
        return flags + ["looking up…"]
    if p.get("error"):
        # Lookup failed (network/proxy) - NOT evidence of no record.
        return flags + ["⚠ lookup failed — will retry"]
    if not p.get("found"):
        return flags + ["not on ds-rating"]
    r = p.get("rating")
    if r is not None and r < 2500:
        flags.append("⚠ weak rating")
    if (p.get("games") or 0) < 50:
        flags.append("⚠ very few games")
    try:
        wr = float(str(p.get("winrate", "")).rstrip("%"))
        if wr < 40 and (p.get("games") or 0) > 100:
            flags.append("⚠ low winrate")
    except ValueError:
        pass
    if (p.get("recent_games") or 0) >= 10 and \
            (p.get("recent_win_pct") is not None and p["recent_win_pct"] <= 30):
        flags.append("⚠ cold streak")
    # Early double-gas: built gas twice inside 60s in >1 sampled
    # recent game. Standard play is first gas when the enemy
    # defense building falls; double-gassing at the start is
    # greedy and punishable. Unknown (fields absent) shows nothing.
    if (p.get("early_double_gas_games") or 0) >= EARLY_GAS_MIN_GAMES:
        flags.append(
            f"⛽ early double-gas ×{p['early_double_gas_games']}/"
            f"{p.get('early_gas_sampled_games')}")
    if is_teammate:
        risk = leave_risk(p)
        if risk:
            bits = []
            if risk["leave_rate"] is not None:
                bits.append(f"leaves {risk['leave_rate']:g}%")
            if risk["afk_rate"]:
                bits.append(f"afk {risk['afk_rate']:g}%")
            flags.append(f"⚠ leave risk ({', '.join(bits)})")
    if p.get("ambiguous"):
        flags.append("⚠ ambiguous match — double-click to pick")
    return flags


def self_index(my_team, self_name=SELF_DS_NAME):
    for i, p in enumerate(my_team):
        if strip_clan(p.get("name") or p.get("query", "")).lower() \
                == self_name.lower():
            return i
    return None


def direct_opponent(my_team, opp_team, self_name=SELF_DS_NAME):
    """The opponent in your slot (slot order = lane order), or
    None. Race is the ds-rating main race/commander — the lobby's
    selected race isn't in the feed, so labeled as their main."""
    i = self_index(my_team, self_name)
    if i is None or i >= len(opp_team):
        return None
    opp = opp_team[i]
    main = (opp.get("main_commander") or "").lower()
    selected = (opp.get("slot_race") or "").lower()
    race = (selected if selected in ("terran", "zerg", "protoss")
            else main if main in ("terran", "zerg", "protoss")
            else None)
    return {"index": i, "player": opp,
            "name": strip_clan(opp.get("name") or opp.get("query", "?")),
            "race": race, "selected_race": selected or None,
            "race_is_selected": selected in
            ("terran", "zerg", "protoss"),
            "main": opp.get("main_commander"),
            "rating": opp.get("rating"),
            "baseline": DIRECT_MATCHUP_BASELINES.get(race) if race else None}


def direct_opponent_text(my_team, opp_team, self_name=SELF_DS_NAME):
    d = direct_opponent(my_team, opp_team, self_name)
    if not d:
        return ""
    if d.get("selected_race") == "random":
        race_part = "random (selected in lobby)"
    elif d["race"]:
        race_part = (f"{d['race']} (selected in lobby)"
                     if d.get("race_is_selected")
                     else f"{d['race']} main")
    elif d["main"]:
        race_part = f"main {d['main']}"
    else:
        race_part = "race unknown yet"
    rating_part = f", {d['rating']:,}" if d["rating"] is not None else ""
    text = f"🎯 Direct opponent: {d['name']} ({race_part}{rating_part})."
    if d["baseline"]:
        wins, losses = d["baseline"]["wins"], d["baseline"]["losses"]
        pct_base = round(100 * wins / (wins + losses))
        text += (f" Your historical direct-{d['race']} baseline "
                 f"~{pct_base}% ({wins}-{losses}) — baseline, "
                 "not a guarantee.")
    return text


def verdict(my_team, opp_team, self_name=SELF_DS_NAME,
            direct_known=False):
    """Plain-English stay/leave read. Teams are lists of lookup dicts."""
    def avg(players, exclude_self=False):
        vals = [p["rating"] for p in players
                if p.get("rating") is not None
                and not (exclude_self and strip_clan(p.get("name", "")).lower()
                         == self_name.lower())]
        return (sum(vals) / len(vals)) if vals else None
    mine = avg(my_team, exclude_self=True)
    # Direct opponent counts double in the opponent average when
    # slot order is known: your build/matchup is decided across
    # from you, so that rating matters most.
    direct = direct_opponent(my_team, opp_team, self_name) \
        if direct_known else None
    theirs = avg(opp_team)
    if direct and direct["rating"] is not None:
        rated = [p for p in opp_team if p.get("rating") is not None]
        weight_sum = len(rated) - 1 + DIRECT_OPP_WEIGHT
        theirs = (sum(p["rating"] for p in rated)
                  + (DIRECT_OPP_WEIGHT - 1) * direct["rating"]) / weight_sum
    # A banned teammate dominates the verdict, ratings or not.
    def banned_names(players, exclude_self=False):
        return [strip_clan(p.get("name") or p.get("query", "?"))
                for p in players if p.get("banned")
                and not (exclude_self and strip_clan(p.get("name", "")).lower()
                         == self_name.lower())]
    banned_mine = banned_names(my_team, exclude_self=True)
    banned_opp = banned_names(opp_team)
    prefix = ""
    if banned_mine:
        prefix = (f"⛔ Banned player on your team: {', '.join(banned_mine)}"
                  " — leave. ")
    suffix = ""
    if banned_opp:
        suffix = f" ⛔ Banned player opposite: {', '.join(banned_opp)}."
    if mine is None and theirs is None:
        # mine excludes you, so this also fires when only YOUR rating
        # is in — never claim "no ratings" with a rated player on screen.
        self_rated = any(
            p.get("rating") is not None
            and strip_clan(p.get("name") or p.get("query", "")).lower()
            == self_name.lower()
            for p in list(my_team) + list(opp_team))
        no_ratings = ("Only your rating found so far — can't judge "
                      "this lobby yet." if self_rated else
                      "No ratings found yet — can't judge this lobby.")
        direct_text = direct_opponent_text(my_team, opp_team, self_name) \
            if direct_known else ""
        if prefix or suffix:
            short = re.sub(r" — can't judge.*$", ".", no_ratings)
            return (prefix + short).strip() + \
                (f" {direct_text}" if direct_text else "") + suffix
        return no_ratings + (f" {direct_text}" if direct_text else "")
    parts = []
    if mine is not None:
        parts.append(f"your teammates avg {mine:,.0f}")
    if theirs is not None:
        parts.append(f"opponents avg {theirs:,.0f}")
    weak = [strip_clan(p["name"]) for p in my_team
            if p.get("rating") is not None and p["rating"] < 2500
            and strip_clan(p.get("name", "")).lower() != self_name.lower()]
    text = "; ".join(parts) + "."
    if weak:
        text += f" Weak teammate(s): {', '.join(weak)}."
    leave_risky = [strip_clan(p.get("name") or p.get("query", "?"))
                   for p in my_team
                   if strip_clan(p.get("name", "")).lower()
                   != self_name.lower() and leave_risk(p)]
    if leave_risky:
        text += f" ⚠ Leave-risk teammate(s): {', '.join(leave_risky)}."
    if direct_known:
        direct_text = direct_opponent_text(my_team, opp_team, self_name)
        if direct_text:
            text += f" {direct_text}"
    if mine is not None and theirs is not None:
        diff = mine - theirs
        if diff <= -800:
            text += " Rough lobby — leaving is defensible."
        elif diff < -300:
            text += " Uphill, but carryable for you."
        elif diff <= 300:
            text += " Fair lobby — stay."
        else:
            text += " You're favored — stay."
    elif mine is not None and mine < 2500:
        text += " Rough teammates — leaving is defensible."
    return prefix + text + suffix


def roster_verdict(grouped, self_name=SELF_DS_NAME,
                   direct_known=False):
    """Verdict for a {label: [player dicts]} roster, label-aware.

    A team-average verdict is only computed when both sides are known
    ("Your team" + "Opponents"). A merged/unknown roster (client API
    with no lobby cross-reference) must never produce a bogus average
    or a leave call - it gets an explicit teams-unknown note, with any
    banned player still called out.
    """
    if not grouped:
        return ""
    if "Your team" in grouped and "Opponents" in grouped:
        text = verdict(grouped["Your team"], grouped["Opponents"],
                       self_name, direct_known)
        unknown = grouped.get(TEAMS_UNKNOWN_LABEL) or []
        if unknown:
            names = ", ".join(
                strip_clan(p.get("name") or p.get("query", "?"))
                for p in unknown)
            text += f" (Team unknown for: {names}.)"
        return text
    if set(grouped) == {"Your team"}:
        return verdict(grouped["Your team"], [], self_name)
    banned = [strip_clan(p.get("name") or p.get("query", "?"))
              for players in grouped.values() for p in players
              if p.get("banned")
              and strip_clan(p.get("name", "")).lower()
              != self_name.lower()]
    text = ("Teams unknown (client API gives no team data) — "
            "no team verdict. Use 🔍 Scan lobby now for the lobby split.")
    if banned:
        text = f"⛔ Banned player in game: {', '.join(banned)}. " + text
    return text


# ---------------------------------------------------------------- lobby metrics
# Leave/stay score + win-chance estimate + direct-cross lane matchups.
# Strength estimate per player: ds-rating rating when present; else a
# winrate-implied estimate (3500 + 80 per winrate point from 50, clamped
# 1500-5500, needs >=20 games); else a crude DS-games experience
# estimate. Anything not a real rating marks the result "rough".
LANE_WIN_DIFF = 500   # lane diff beyond this = win/lose, else toss-up


def estimate_strength(p):
    """(strength, is_real_rating) or (None, False) when no data."""
    if p.get("rating") is not None:
        return (float(p["rating"]), True)
    if p.get("found"):
        winrate = _pct(p.get("winrate"))
        if winrate is not None and (p.get("games") or 0) >= 20:
            return (max(1500.0, min(5500.0,
                                    3500.0 + (winrate - 50.0) * 80.0)),
                    False)
    games = p.get("arcade_ds_games")
    if games is not None:
        return (2000.0 + 800.0 * math.log10(1.0 + games / 10.0), False)
    return (None, False)


def lane_matchups(my_team, opp_team, self_name=SELF_DS_NAME):
    """Direct-cross lanes: teammate i vs opponent i, by lobby order.

    The sc2arcade feed gives each slot a slot number + team; teams are
    sorted by slot (see lobby_roster), so index i on each side is the
    player across from each other. Only for equal, non-empty teams
    (3v3, 2v2); incomplete/uneven rosters return [] (omit readout).
    Result: diff > +500 win, < -500 lose, else toss-up; unknown when
    either side has no strength data; banned teammate = auto-lose.
    """
    if not my_team or len(my_team) != len(opp_team):
        return []
    my_idx = self_index(my_team, self_name)
    lanes = []
    for i, (mine, opp) in enumerate(zip(my_team, opp_team), start=1):
        my_name = strip_clan(mine.get("name") or mine.get("query", "?"))
        opp_name = strip_clan(opp.get("name") or opp.get("query", "?"))
        my_str, my_real = estimate_strength(mine)
        opp_str, opp_real = estimate_strength(opp)
        diff = (my_str - opp_str) \
            if my_str is not None and opp_str is not None else None
        if mine.get("banned"):
            result = "banned"
        elif diff is None:
            result = "unknown"
        elif diff > LANE_WIN_DIFF:
            result = "win"
        elif diff < -LANE_WIN_DIFF:
            result = "lose"
        else:
            result = "toss-up"
        lanes.append({"index": i, "mine": my_name, "opp": opp_name,
                      "diff": diff, "result": result,
                      "rough": not (my_real and opp_real),
                      "is_direct": (i - 1) == my_idx,
                      "opp_banned": bool(opp.get("banned"))})
    return lanes


def lane_text(lane):
    """Compact lane segment, e.g. '1) You ▸ win (+2,909)'."""
    mark = "🎯 " if lane.get("is_direct") else ""
    if lane["result"] == "banned":
        return f"{mark}{lane['index']}) {lane['mine']} ▸ ⛔ lose (banned)"
    if lane["result"] == "unknown":
        return f"{mark}{lane['index']}) {lane['mine']} ▸ unknown"
    rough = "~" if lane["rough"] else ""
    return (f"{mark}{lane['index']}) {lane['mine']} ▸ {lane['result']} "
            f"({lane['diff']:+,.0f}{rough})")


LANE_COLORS = {"win": "#1a7f37", "lose": "#b00020", "banned": "#b00020",
               "toss-up": "#9a6700", "unknown": "#666666"}

# Lane-swap advice: try every slot assignment of your team and
# suggest the best only when it strictly beats the current lanes.
# Scoring, lexicographic: (lanes won, -lanes lost, capped diff sum).
# Per-lane diff is capped at +-LANE_DIFF_CAP so one blowout lane
# can't dominate; a banned teammate's lane is a fixed -cap auto-lose
# (so the optimizer sacrifices them across from the strongest
# opponent and saves the other lanes); unknown strength = diff 0.
# Tie-breaks after the score: prefer not moving you, then fewer
# players moved. A same-W/L alternative must also gain at least
# SWAP_MIN_DIFF_GAIN capped diff, else it's noise, not advice.
LANE_DIFF_CAP = 1500.0
SWAP_MIN_DIFF_GAIN = 250.0


def _lane_counts(lanes):
    """(wins, toss-ups incl. unknown, losses incl. banned)."""
    wins = sum(1 for l in lanes if l["result"] == "win")
    losses = sum(1 for l in lanes if l["result"] in ("lose", "banned"))
    return wins, len(lanes) - wins - losses, losses


def _lane_score(lanes):
    capped = 0.0
    for lane in lanes:
        # Your direct lane counts double: swap advice should
        # prefer giving you the better direct matchup.
        weight = DIRECT_OPP_WEIGHT if lane.get("is_direct") else 1
        if lane["result"] == "banned":
            capped -= weight * LANE_DIFF_CAP
        elif lane["diff"] is not None:
            capped += weight * max(-LANE_DIFF_CAP,
                                   min(LANE_DIFF_CAP, lane["diff"]))
    wins, _toss, losses = _lane_counts(lanes)
    return (wins, -losses, capped)


def _counts_text(counts):
    return f"{counts[0]}W-{counts[1]}T-{counts[2]}L"


def lane_swap_advice(my_team, opp_team, self_name=SELF_DS_NAME):
    """Best slot reassignment for your team, or None.

    Evaluates all permutations (3v3 = 6, 2v2 = 2; 1v1 and uneven /
    incomplete rosters return None, as does any roster still pending
    lookups). You are included in the permutations. Returns a dict
    with perm (player index per slot), display text, current/new
    W-T-L counts, rough flag (any of the players lacks a real rating,
    unknown strength counting as diff 0), and the new lanes. Only
    returned when strictly better than the current assignment by
    _lane_score, with the diff-only noise guard above.
    """
    n = len(my_team)
    if n < 2 or n > 4 or len(opp_team) != n:
        return None
    if any(p.get("pending") for p in list(my_team) + list(opp_team)):
        return None
    current_lanes = lane_matchups(my_team, opp_team, self_name)
    current_score = _lane_score(current_lanes)
    self_idx = next(
        (i for i, p in enumerate(my_team)
         if strip_clan(p.get("name") or p.get("query", "")).lower()
         == self_name.lower()), None)
    best = None
    for perm in itertools.permutations(range(n)):
        if perm == tuple(range(n)):
            continue
        lanes = lane_matchups([my_team[i] for i in perm], opp_team,
                              self_name)
        score = _lane_score(lanes)
        moved = sum(1 for slot in range(n) if perm[slot] != slot)
        self_moved = (self_idx is not None
                      and perm.index(self_idx) != self_idx)
        key = score + (0 if self_moved else 1, -moved)
        if best is None or key > best[0]:
            best = (key, perm, lanes, score, self_moved)
    if best is None:
        return None
    _key, perm, lanes, score, self_moved = best
    if score <= current_score:
        return None
    if score[:2] == current_score[:2] and \
            score[2] - current_score[2] < SWAP_MIN_DIFF_GAIN:
        return None
    names = [strip_clan(p.get("name") or p.get("query", "?"))
             for p in my_team]
    moved_slots = [slot for slot in range(n) if perm[slot] != slot]
    if len(moved_slots) == 2 and \
            perm[moved_slots[0]] == moved_slots[1] and \
            perm[moved_slots[1]] == moved_slots[0]:
        a, b = moved_slots
        action = f"Swap slots {a + 1}↔{b + 1} ({names[a]}↔{names[b]})"
    else:
        action = "Reorder: " + ", ".join(
            f"{names[perm[slot]]}→{slot + 1}" for slot in moved_slots)
    rough = any(not estimate_strength(p)[1]
                for p in list(my_team) + list(opp_team))
    current_counts = _lane_counts(current_lanes)
    new_counts = _lane_counts(lanes)
    text = (f"💡 {action} → lanes {_counts_text(new_counts)} "
            f"(now {_counts_text(current_counts)})")
    if rough:
        text += " (rough)"
    return {"perm": perm, "text": text, "lanes": lanes,
            "current_counts": current_counts, "new_counts": new_counts,
            "rough": rough, "moved_self": self_moved,
            "score": score, "current_score": current_score}


def _team_strength(players, exclude_self=False, self_name=SELF_DS_NAME):
    vals, real = [], 0
    for p in players:
        if exclude_self and strip_clan(
                p.get("name") or p.get("query", "")).lower() \
                == self_name.lower():
            continue
        strength, is_real = estimate_strength(p)
        if strength is not None:
            vals.append(strength)
            real += 1 if is_real else 0
    avg = sum(vals) / len(vals) if vals else None
    return avg, len(vals), real


def _weighted_opp_strength(my_team, opp_team, self_name=SELF_DS_NAME):
    """Opponent strength average with your direct opponent weighted
    DIRECT_OPP_WEIGHTx (slot order known). Plain average fallback."""
    direct = direct_opponent(my_team, opp_team, self_name)
    if not direct:
        return _team_strength(opp_team)
    total, weight_sum, known, real = 0.0, 0, 0, 0
    for i, p in enumerate(opp_team):
        strength, is_real = estimate_strength(p)
        if strength is None:
            continue
        weight = DIRECT_OPP_WEIGHT if i == direct["index"] else 1
        total += weight * strength
        weight_sum += weight
        known += 1
        real += 1 if is_real else 0
    return (total / weight_sum if weight_sum else None), known, real


def win_probability(my_avg, opp_avg):
    """Logistic on team-average diff (scale 400): equal = 50%,
    +500 avg diff ≈ 78%, monotonic in diff."""
    return 1.0 / (1.0 + math.exp(-(my_avg - opp_avg) / 400.0))


def lobby_metrics(my_team, opp_team, use_lanes=False,
                  self_name=SELF_DS_NAME):
    """Leave/stay score + win chance for a two-team roster.

    Score: (teammate avg - opponent avg)/300, teammates excluding you
    himself (he's the carry; the question is lobby quality), minus 1.0
    per red-band teammate (weakest-link penalty beyond the average),
    plus lane adjustment when slot order is known (0.5 per net lane
    won, extra -1.0 when losing 2+ lanes and winning none). A banned
    teammate caps the score at -9.9 (auto-leave). Labels: >=+0.5 stay,
    >-1.5 fair, >-3 uphill, else leave.
    Win chance: logistic on full team averages INCLUDING you.
    Both need >=2 strength estimates per side, else score is None and
    win chance is None (shown as unknown, never a fake number).
    Winrate-implied estimates may refine a score, but with zero real
    ratings among teammates/opponents there is nothing to judge: the
    verdict says "can't judge", so no stay/leave score and no win %
    either (a banned teammate still caps to leave).
    """
    lanes = lane_matchups(my_team, opp_team, self_name) \
        if use_lanes else []
    mate_avg, mate_known, mate_real = _team_strength(
        my_team, exclude_self=True, self_name=self_name)
    opp_avg, opp_known, opp_real = (
        _weighted_opp_strength(my_team, opp_team, self_name)
        if use_lanes else _team_strength(opp_team))
    my_full_avg, my_full_known, _ = _team_strength(my_team)
    has_real_rating = mate_real + opp_real > 0
    banned_mate = any(
        p.get("banned") and strip_clan(
            p.get("name") or p.get("query", "")).lower()
        != self_name.lower() for p in my_team)
    total = len(my_team) + len(opp_team)
    unrated = sum(1 for p in list(my_team) + list(opp_team)
                  if p.get("rating") is None)
    metrics = {"score": None, "label": None, "color": "#666666",
               "win_pct": None, "lanes": lanes,
               "swap": (lane_swap_advice(my_team, opp_team,
                                         self_name=self_name)
                        if lanes else None),
               "unrated": unrated,
               "total": total, "rough": unrated > 0,
               "mate_avg": mate_avg, "opp_avg": opp_avg}
    if mate_known >= 2 and opp_known >= 2 \
            and (has_real_rating or banned_mate):
        score = (mate_avg - opp_avg) / 300.0
        red_mates = [p for p in my_team
                     if strip_clan(p.get("name") or p.get("query", ""))
                     .lower() != self_name.lower()
                     and player_color(p) == "red"]
        score -= 1.0 * len(red_mates)
        # Leave-risk teammates: early leaves in 42% of Josh's
        # losses vs 11% of wins (replay analysis, Dec 2026).
        leave_risky = [p for p in my_team
                       if strip_clan(p.get("name") or p.get("query", ""))
                       .lower() != self_name.lower() and leave_risk(p)]
        score -= 0.5 * len(leave_risky)
        if lanes:
            wins = sum(1 for l in lanes if l["result"] == "win")
            losses = sum(1 for l in lanes
                         if l["result"] in ("lose", "banned"))
            score += 0.5 * (wins - losses)
            if losses >= 2 and wins == 0:
                score -= 1.0
            # Your direct lane counts extra, on top of lane net.
            direct_lane = next((l for l in lanes if l.get("is_direct")),
                               None)
            if direct_lane:
                if direct_lane["result"] == "win":
                    score += 0.5
                elif direct_lane["result"] in ("lose", "banned"):
                    score -= 0.5
        if banned_mate:
            score = min(score, -9.9)
        if score >= 0.5:
            label, color = "stay", "#1a7f37"
        elif score > -1.5:
            label, color = "fair", "#9a6700"
        elif score > -3:
            label, color = "uphill", "#9a6700"
        else:
            label, color = "leave", "#b00020"
        metrics.update({"score": score, "label": label, "color": color})
    if has_real_rating and my_full_known >= 2 and opp_known >= 2:
        metrics["win_pct"] = round(
            100.0 * win_probability(my_full_avg, opp_avg))
    return metrics


def format_lobby_metrics(metrics):
    """One glanceable line: score + win chance, rough/unknown honest."""
    if metrics["score"] is None:
        score_part = "Lobby score: unknown (too few ratings)"
    else:
        score_part = (f"Lobby score: {metrics['score']:+.1f} "
                      f"({metrics['label']})")
    if metrics["win_pct"] is None:
        win_part = "win chance unknown (too few ratings)"
    else:
        win_part = f"est. win chance ~{metrics['win_pct']}%"
        if metrics["unrated"]:
            win_part += (f" (rough — {metrics['unrated']} of "
                         f"{metrics['total']} unrated)")
    return f"{score_part} · {win_part}"


# ---------------------------------------------------------------- roster scout
class RosterScout:
    """Pre-warming parallel lookups for a changing lobby roster.

    set_roster() diffs against current state: only NEW names get looked
    up, the moment they appear - so by the time the lobby fills, early
    joiners are already resolved. Each player runs fast-pass then
    enrich in a small pool; on_update(snapshot) fires after every stage
    so rows/verdict render progressively. Snapshot entries:
    {key, raw, label, data (dict|None), stage: pending|fast|full}.
    """

    def __init__(self, scout, on_update, max_workers=LOOKUP_WORKERS,
                 banlist=None):
        self.scout = scout
        self.on_update = on_update
        self.banlist = banlist if banlist is not None \
            else getattr(scout, "banlist", None)
        # Separate pools: enrichment (profile/games, ~1s each on
        # ds-rating) must never queue ahead of a fast verdict lookup.
        self._fast_pool = concurrent.futures.ThreadPoolExecutor(
            max_workers=max_workers)
        self._enrich_pool = concurrent.futures.ThreadPoolExecutor(
            max_workers=max_workers)
        self._lock = threading.Lock()
        self._entries = {}   # key -> entry
        self._order = []     # keys in display order
        self._futures = []

    def set_roster(self, named_teams):
        """named_teams: {label: [raw names or (name, handle)]}.

        The handle (lobby feed only) resolves the sc2arcade DS games
        count; manual/OCR names have none and show "—" for it.
        Returns newly submitted raws.
        """
        submitted, arcade_only = [], []
        with self._lock:
            seen, order = set(), []
            for label, names in named_teams.items():
                for item in names:
                    if isinstance(item, (tuple, list)):
                        raw, handle = item[0], (item[1] if len(item) > 1 else None)
                    else:
                        raw, handle = item, None
                    key = strip_clan(raw).lower()
                    if not key or key in seen:
                        continue
                    seen.add(key)
                    order.append(key)
                    entry = self._entries.get(key)
                    if entry is None:
                        entry = {"key": key, "raw": raw, "label": label,
                                 "handle": handle,
                                 "data": None, "stage": "pending",
                                 "token": object()}
                        self._entries[key] = entry
                        submitted.append((key, raw, entry["token"]))
                    else:
                        entry["label"] = label
                        entry["raw"] = raw
                        new_handle = bool(handle and not entry.get("handle"))
                        if new_handle:
                            entry["handle"] = handle
                        # A failed lookup retries on a later scan (with
                        # backoff, so a dead proxy isn't hammered every
                        # poll) instead of sticking for the whole lobby.
                        data = entry.get("data") or {}
                        if entry["stage"] == "full" and data.get("error") \
                                and time.time() - data.get("_ts", 0) \
                                >= LOOKUP_ERROR_RETRY_SECONDS:
                            entry.update({"data": None, "stage": "pending",
                                          "token": object()})
                            submitted.append((key, raw, entry["token"]))
                        elif new_handle:
                            # Handle arrived after the lookup finished
                            # (manual first, lobby second): fetch the
                            # games count on its own.
                            if entry["stage"] == "full" and entry["data"] \
                                    and "arcade_ds_games" not in entry["data"]:
                                arcade_only.append(
                                    (key, entry["token"], entry["data"]))
            for key in list(self._entries):
                if key not in seen:
                    del self._entries[key]
            self._order = order
        for key, raw, token in submitted:
            self._futures.append(
                self._fast_pool.submit(self._pipeline, key, raw, token))
        for key, token, data in arcade_only:
            self._futures.append(
                self._enrich_pool.submit(self._enrich, key, token, data))
        self._notify()
        return [raw for _, raw, _ in submitted]

    def clear(self):
        """Empty the displayed roster (Clear button). Display only:
        cache, ban list, and config are untouched; in-flight lookups
        for cleared players are discarded by token/roster checks."""
        self.set_roster({})

    def refresh(self, raw):
        """Force a fresh lookup for one roster player (e.g. after a pick)."""
        key = strip_clan(raw).lower()
        with self._lock:
            entry = self._entries.get(key)
            if entry is None:
                return
            entry.update({"data": None, "stage": "pending", "token": object()})
            token = entry["token"]
        self._futures.append(self._fast_pool.submit(self._pipeline, key, raw, token))
        self._notify()

    def _pipeline(self, key, raw, token):
        try:
            fast = self.scout.lookup_fast(raw)
        except Exception as e:
            # Display-only error state, never written to the lookup
            # cache; _ts drives the roster's retry backoff.
            fast = {"query": raw, "name": strip_clan(raw), "found": False,
                    "stage": "full", "error": str(e), "_ts": time.time()}
        # A cached games count rides along with the fast pass, so a
        # repeat player shows it instantly; a fresh fetch waits for
        # the enrich pass and never delays the verdict.
        handle = self._handle(key, token)
        cached = self._arcade_cached(handle)
        if cached is not None:
            fast = dict(fast, arcade_ds_games=cached)
        if not self._store(key, token, fast):
            return  # player left the roster mid-lookup
        self._notify()
        if fast.get("stage") == "full" and \
                (not handle or "arcade_ds_games" in fast):
            return
        self._futures.append(
            self._enrich_pool.submit(self._enrich, key, token, fast))

    def _handle(self, key, token):
        with self._lock:
            entry = self._entries.get(key)
            if entry is None or entry["token"] is not token:
                return None
            return entry.get("handle")

    def _arcade_cached(self, handle):
        fn = getattr(self.scout, "arcade_cached", None)
        try:
            return fn(handle) if fn and handle else None
        except Exception:
            return None

    def _enrich(self, key, token, fast):
        # ds-rating enrichment and the sc2arcade games count run
        # concurrently; either failing leaves the other intact.
        handle = self._handle(key, token)
        arcade_fn = getattr(self.scout, "arcade_ds_games", None)
        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
            f_full = pool.submit(self._ds_enrich, fast) \
                if fast.get("stage") != "full" else None
            f_arcade = pool.submit(arcade_fn, handle) \
                if arcade_fn and handle \
                and "arcade_ds_games" not in fast else None
            full = f_full.result() if f_full else dict(fast, stage="full")
            if f_arcade is not None:
                try:
                    full = dict(full, arcade_ds_games=f_arcade.result())
                except Exception:
                    pass
        if self._store(key, token, full):
            self._notify()

    def _ds_enrich(self, fast):
        try:
            return self.scout.enrich(fast)
        except Exception:
            return dict(fast, stage="full")

    def _store(self, key, token, data):
        with self._lock:
            entry = self._entries.get(key)
            if entry is None or entry["token"] is not token:
                return False
            entry["data"] = data
            entry["stage"] = data.get("stage", "full")
            raw = entry["raw"]
        # A name-only ban entry learns the resolved id (unambiguous only),
        # so it tightens to id matching and can't false-flag a namesake.
        if self.banlist is not None and data.get("found") \
                and data.get("id") and not data.get("ambiguous"):
            self.banlist.learn_id(raw, data["id"], data.get("name"))
        return True

    def snapshot(self):
        with self._lock:
            entries = [dict(self._entries[k]) for k in self._order
                       if k in self._entries]
        # Ban flag is local data: applied instantly, even while the
        # ds-rating lookup for that player is still pending.
        for e in entries:
            pid = (e.get("data") or {}).get("id")
            e["banned"] = bool(self.banlist is not None
                               and self.banlist.is_banned(e["raw"], pid))
        return entries

    def renotify(self):
        """Re-render current roster (e.g. after a ban-list change)."""
        self._notify()

    def counts(self):
        """(pending, fast, full) entry counts."""
        with self._lock:
            stages = [e["stage"] for e in self._entries.values()]
        return (stages.count("pending"), stages.count("fast"),
                stages.count("full"))

    def wait_idle(self, timeout=None):
        """Block until submitted pipelines finish (tests/timing)."""
        deadline = None if timeout is None else time.time() + timeout
        while True:
            futures = list(self._futures)
            remaining = None if deadline is None else max(0, deadline - time.time())
            concurrent.futures.wait(futures, timeout=remaining)
            if len(self._futures) == len(futures) and \
                    all(f.done() for f in futures):
                return
            if deadline is not None and time.time() >= deadline:
                return

    def _notify(self):
        try:
            self.on_update(self.snapshot())
        except Exception:
            pass


# ---------------------------------------------------------------- OCR helpers
OCR_STOPWORDS = {
    "direct", "strike", "team", "open", "closed", "ready", "lobby", "host",
    "player", "players", "observer", "observers", "start", "game", "custom",
    "arcade", "variant", "variants", "speed", "faster", "normal", "invite",
    "leave", "terran", "zerg", "protoss", "random", "race", "color",
    "handicap",
    # Menu/lobby chrome around the roster (tabs, sub-tabs, buttons,
    # empty slots). Plurals matter: the Custom screen's tabs read
    # REPLAYS / LOBBIES / CAMPAIGNS, not the singular forms.
    "empty", "campaign", "campaigns", "versus", "collection", "collections",
    "waiting", "public", "quit", "create", "auto", "join", "map", "info",
    "melee", "ladder", "chat", "menu", "play", "watch", "replay", "replays",
    "lobbies", "profile", "settings", "friends", "group", "coop",
    "bookmarks", "bookmark", "genres", "genre", "search", "mod", "mods",
    "mode", "modes", "played", "options", "exit",
    # Lobby Settings panel (right column, interleaved into OCR reading
    # order): Mode / Standard Units / Game Server Eastern / Premium
    # Content, plus Pending slots. "ndard" is "Standard" truncated by
    # the panel edge, as read live Dec 22, 2026.
    "standard", "ndard", "units", "unit", "server", "servers", "eastern",
    "western", "central", "premium", "content", "pending", "more",
    # Host-added A.I. slots are not players: never look them up or
    # count them toward roster completeness / game-start detection.
    "computer", "elite", "cheater", "difficulty", "add",
    "public", "make", "private",
}
OCR_RACE_WORDS = {"terran", "zerg", "protoss", "random"}


def _ocr_name_key(name):
    return strip_clan(name).lower()


def is_ocr_fragment_name(name, has_race=False):
    """Bare 3-letter token (lowercase "lon" Dec 23 23:41;
    capitalized "Lia" Dec 24 01:01), no race/clan: fragment, not
    a player when a real name shares the box. Real short names
    read with race dropdown ("alm Terran"); all-caps survive."""
    return not has_race and "<" not in str(name or "") and \
        bool(re.fullmatch(r"[a-z]{3}|[A-Z][a-z]{2}",
                          strip_clan(name or "")))


OCR_CHROME_MISREADS = {"teerex", "terex", "terann", "protossx",
                       "randorn", "ernpty", "yahoolian"}


def is_ocr_chrome_fuzzy(name, has_race=False):
    """Race/chrome misread as player ("teerex", Dec 23 23:43)."""
    if has_race or "<" in str(name or ""):
        return False
    bare = strip_clan(name or "")
    if not re.fullmatch(r"[a-z]{4,}", bare):
        return False
    if bare in OCR_CHROME_MISREADS:
        return True
    return any(abs(len(w) - len(bare)) <= 2 and
               _edit_distance(bare, w) <= 2
               for w in ("terran", "protoss", "random", "empty",
                         "waiting", "pending", "computer",
                         "observer"))


def _ocr_name_quality(name, self_name=""):
    if self_name and ocr_name_matches(name, self_name):
        return 100
    q = len(strip_clan(name))
    if "<" in str(name):
        q += 5
    if any(c.isupper() for c in strip_clan(name)):
        q += 3
    if is_ocr_fragment_name(name):
        q -= 20
    if is_ocr_chrome_fuzzy(name):
        q -= 30
    return q


def trim_names_to_cap(names, cap, self_name=""):
    if len(names) <= cap:
        return list(names)
    ranked = sorted(range(len(names)),
                    key=lambda i: (-(_ocr_name_quality(names[i], self_name)
                             - i * 2), i))
    keep = sorted(ranked[:cap])
    return [names[i] for i in keep]


def _extract_ocr_teams(text):
    """Candidate names grouped by "Team N" header, in reading order.

    Returns a list of name lists: one per team header seen (names
    before the first header form their own leading group), or a single
    group when no header is present. Handles the real lobby layout:
    "Name(Host)", clan tag on the line under the name, and a race word
    trailing the name on the same line. Dedupe is by clan-stripped
    name, case-insensitive, first occurrence wins (a later clan-tagged
    form upgrades a bare entry in place).
    """
    groups = [[]]
    seen = {}  # name key -> (group index, position)
    race_seen = {}  # name key -> race word read with it
    pending_clan_for = None  # key a clan-only line may attach to

    def add(name, has_race=False):
        if has_race:
            race_seen[_ocr_name_key(name)] = True
        key = _ocr_name_key(name)
        if key in seen:
            gi, pos = seen[key]
            if "<" in name and "<" not in groups[gi][pos]:
                groups[gi][pos] = name  # upgrade bare -> clan form
            return key
        seen[key] = (len(groups) - 1, len(groups[-1]))
        groups[-1].append(name)
        return key

    for raw_line in (text or "").splitlines():
        # Leading symbol junk ("@ ShssaUATOH", Dec 24 01:01).
        line = re.sub(r"^[^A-Za-z<]+", "", raw_line)
        line = line.strip(" |[]{}")
        if not line:
            continue
        # A.I. slot labels ("Computer", "Elite A.I.", "Add A.I.")
        # are host-added non-players — skip the whole line.
        if re.search(r"\b(a\.?i\.?|computer)\b", line, re.I):
            pending_clan_for = None
            continue
        # Team header: "Team 1" / "Team 2" (OCR may add punctuation).
        if re.fullmatch(r"team\s*[12]\s*[:.]?", line, re.I):
            if groups[-1]:
                groups.append([])
            pending_clan_for = None
            continue
        # Clan tag alone on a line: in the lobby UI it sits under the
        # name, so attach it to the previous candidate if it has none.
        m = re.fullmatch(r"<([^>]{1,12})>", line)
        if m:
            if pending_clan_for and pending_clan_for in seen:
                gi, pos = seen[pending_clan_for]
                if "<" not in groups[gi][pos]:
                    groups[gi][pos] = f"<{m.group(1)}> {groups[gi][pos]}"
            pending_clan_for = None
            continue
        # Host marker: "Name(Host)", also before the race word
        # ("Mogis(Host) Random", photo Dec 23 2026) — strip anywhere.
        # Incl. split-paren forms "Killpretty (Host" (Dec 23 23:41).
        line = re.sub(r"\s*\(\s*host\b[^)]*\)?", "", line, flags=re.I)
        # "Name (Pending..)" — a joining player; without this strip
        # the whole line fails the name pattern and the player vanishes.
        line = re.sub(r"\s*\(\s*pending\.*\s*\)", "", line, flags=re.I)
        line = re.sub(r"\s+pending\.+\s*$", "", line, flags=re.I)
        # EMPTY labels merged onto the name row ("Jonas(Host)
        # <CO19> EMPTY EMPTY") are slot chrome, not the name.
        line = re.sub(r"\bempty\b", " ", line, flags=re.I)
        line = re.sub(r"\s+", " ", line).strip()
        if not line:
            pending_clan_for = None
            continue
        added = None
        # BattleTag form Name#1234 (anywhere in the line).
        for m in re.finditer(r"([A-Za-z][A-Za-z0-9_]{2,})#\d{3,}", line):
            added = add(m.group(1))
        if added:
            pending_clan_for = added
            continue
        # Clan form <TAG> Name, optionally with a trailing race word.
        m = re.match(r"<([^>]{1,12})>\s*([A-Za-z][A-Za-z0-9_]{2,})"
                     r"(?:\s+([A-Za-z]+))?\s*$", line)
        if m and m.group(2).lower() not in OCR_STOPWORDS \
                and (m.group(3) is None
                     or m.group(3).lower() in OCR_RACE_WORDS):
            pending_clan_for = add(f"<{m.group(1)}> {m.group(2)}", bool(m.group(3)))
            continue
        # Name with clan tag after it on a merged row: "Jonas <CO19>".
        m = re.fullmatch(r"([A-Za-z][A-Za-z0-9_]{2,15})\s*"
                         r"<([^>]{1,12})>(?:\s+([A-Za-z]+))?", line)
        if m and m.group(1).lower() not in OCR_STOPWORDS \
                and (m.group(3) is None
                     or m.group(3).lower() in OCR_RACE_WORDS):
            pending_clan_for = add(f"<{m.group(2)}> {m.group(1)}", bool(m.group(3)))
            continue
        # Bare name, optionally with a trailing race word ("Name Zerg").
        m = re.fullmatch(r"([A-Za-z][A-Za-z0-9_]{2,15})"
                         r"(?:\s+([A-Za-z]+))?", line)
        if m and m.group(1).lower() not in OCR_STOPWORDS \
                and (m.group(2) is None
                     or m.group(2).lower() in OCR_RACE_WORDS):
            pending_clan_for = add(m.group(1), bool(m.group(2)))
            continue
        pending_clan_for = None
    out = []
    for g in groups:
        if any(len(strip_clan(n)) >= 5 for n in g):
            g = [n for n in g if not is_ocr_fragment_name(
                n, race_seen.get(_ocr_name_key(n), False))
                and not is_ocr_chrome_fuzzy(
                    n, race_seen.get(_ocr_name_key(n), False))]
        if g:
            out.append(g)
    return out


def extract_names_from_ocr(text):
    """Pull candidate player names out of raw OCR text (lobby screenshot)."""
    return [name for group in _extract_ocr_teams(text)
            for name in group][:12]


def extract_teams_from_ocr(text):
    """[team1_names, team2_names] when OCR saw both team headers with
    names under each, else None (caller falls back to a flat list and
    lets the user split teams by hand)."""
    groups = _extract_ocr_teams(text)
    if len(groups) >= 2:
        # Last two groups: any stray candidates above the first header
        # (window chrome OCR) form a leading group that isn't a team.
        return [groups[-2][:6], groups[-1][:6]]
    return None


def names_from_box_text(text, self_name=""):
    """One team box's OCR text -> names in slot order, capped by
    slot occupancy (3 - EMPTY - A.I.)."""
    names = [name for group in _extract_ocr_teams(text)
             for name in group]
    occ = box_occupancy_from_texts([text, ""])[0]
    cap = occ["expected"] if occ["empty"] or occ["ai"] else 3
    return trim_names_to_cap(names, cap, self_name)


def teams_from_box_texts(texts, self_name=""):
    """[team1_box_text, team2_box_text] -> [team1_names, team2_names].
    Box identity is the team assignment, re-derived every read —
    players (and you) can switch teams; nothing cached by name."""
    texts = list(texts or [])
    return [names_from_box_text(texts[0] if texts else "", self_name),
            names_from_box_text(texts[1] if len(texts) > 1 else "",
                                self_name)]


def box_occupancy_from_texts(texts):
    """EMPTY / A.I. slot counts per team box (Josh's idea, Dec 23
    2026): structural ground truth for occupancy. A 3-slot box
    with 1 EMPTY expects 2 players; 2 names + 0 EMPTY means a
    name was missed, not a 2-player team."""
    out = []
    for i in (0, 1):
        text = (texts[i] if texts and len(texts) > i else "") or ""
        # Count EMPTY labels as tokens: OCR merges slot rows
        # ("Jonas(Host) <CO19> EMPTY EMPTY" is 2 empty slots).
        empty = len(re.findall(r"\bempty\b", text, re.I))
        ai = 0
        prev_ai = False
        for raw_line in text.splitlines():
            is_ai = bool(re.search(r"\b(a\.?i\.?|computer)\b",
                                   raw_line.strip(), re.I))
            if is_ai and not prev_ai:
                ai += 1  # "Elite A.I."/"Computer" = one slot
            prev_ai = is_ai
        empty = min(empty, 3)
        ai = min(ai, 3 - empty)
        out.append({"empty": empty, "ai": ai,
                    "expected": 3 - empty - ai})
    return out


# OCR bounding boxes: TWO boxes, one per team panel, OCR'd
# separately — box identity IS the team assignment, re-derived on
# every read (players can switch teams; the host controls lobby
# composition). Only the panels are OCR'd, never the whole frame:
# menu tabs, Settings (right), Premium Content, and bottom buttons
# are name-shaped chrome OCR reads as players (Dec 22, 2026).
# Defaults calibrated from Josh's exact 3840x2160 full-screen shot
# (Dec 23, 2026): Team 1 panel x 0.044-0.537, y 0.130-0.352;
# Team 2 x 0.044-0.537, y 0.360-0.582; Settings starts x 0.549.
# Small margin added; right edge 0.545 stays left of Settings.
# Slot order inside a box = lane order. Fractions, not pixels.
# None regions = full frame (explicit user choice only; team split
# then falls back to reading Team headers). Drag-adjust persists
# in config.json as "ocr_regions". Mirrors docs/app.js — keep sync.
DEFAULT_OCR_REGIONS = [
    {"x": 0.035, "y": 0.120, "w": 0.510, "h": 0.242},  # Team 1
    {"x": 0.035, "y": 0.350, "w": 0.510, "h": 0.242},  # Team 2
]
OCR_REGION_MIN = 0.03  # smallest usable box edge (fraction)


def normalize_ocr_region(region):
    """-> {x,y,w,h} fractions clamped inside the frame, or None for
    full-frame / invalid input. A near-whole-frame box is full frame."""
    if not isinstance(region, dict):
        return None
    try:
        x, y, w, h = (float(region[k]) for k in ("x", "y", "w", "h"))
    except (KeyError, TypeError, ValueError):
        return None
    if not all(math.isfinite(v) for v in (x, y, w, h)):
        return None
    x = min(max(x, 0.0), 1 - OCR_REGION_MIN)
    y = min(max(y, 0.0), 1 - OCR_REGION_MIN)
    w = min(max(w, OCR_REGION_MIN), 1 - x)
    h = min(max(h, OCR_REGION_MIN), 1 - y)
    if x <= 0.001 and y <= 0.001 and w >= 0.998 and h >= 0.998:
        return None
    return {k: round(v, 4) for k, v in
            (("x", x), ("y", y), ("w", w), ("h", h))}


def ocr_region_pixels(region, width, height):
    """Fractions -> (sx, sy, right, bottom) pixel box; None/invalid
    region = full frame. None only on bad frame dims."""
    try:
        width, height = int(width), int(height)
    except (TypeError, ValueError):
        return None
    if width < 1 or height < 1:
        return None
    r = normalize_ocr_region(region)
    if r is None:
        return (0, 0, width, height)
    sx = min(width - 1, math.floor(r["x"] * width))
    sy = min(height - 1, math.floor(r["y"] * height))
    right = min(width, max(sx + 1, math.ceil((r["x"] + r["w"]) * width - 1e-9)))
    bottom = min(height,
                 max(sy + 1, math.ceil((r["y"] + r["h"]) * height - 1e-9)))
    return (sx, sy, right, bottom)


def ocr_region_from_drag(a, b):
    """Two drag corners in frame fractions (any order) -> region/None."""
    try:
        x1, y1 = (min(1.0, max(0.0, float(a[k]))) for k in ("x", "y"))
        x2, y2 = (min(1.0, max(0.0, float(b[k]))) for k in ("x", "y"))
    except (KeyError, TypeError, ValueError):
        return None
    if not all(math.isfinite(v) for v in (x1, y1, x2, y2)):
        return None
    return normalize_ocr_region({
        "x": min(x1, x2), "y": min(y1, y2),
        "w": abs(x2 - x1), "h": abs(y2 - y1)})


def ocr_region_label(region):
    r = normalize_ocr_region(region)
    if r is None:
        return ("OCR box: full frame (menu/settings text can read as "
                "players — the default lobby box is safer)")
    kind = "custom box"
    pct = lambda n: f"{round(n * 100)}%"
    return (f"OCR box: {kind} — left {pct(r['x'])}–{pct(r['x'] + r['w'])}, "
            f"top {pct(r['y'])}–{pct(r['y'] + r['h'])} of the frame")


def normalize_ocr_regions(regions):
    """[team1, team2] boxes, or None = full frame / invalid."""
    if not isinstance(regions, (list, tuple)) or len(regions) != 2:
        return None
    out = [normalize_ocr_region(r) for r in regions]
    return out if all(out) else None


def ocr_regions_label(regions):
    rs = normalize_ocr_regions(regions)
    if rs is None:
        return ("OCR boxes: full frame (menu/settings text can read "
                "as players — the default team boxes are safer)")
    kind = ("default team boxes" if rs == normalize_ocr_regions(
        DEFAULT_OCR_REGIONS) else "custom team boxes")
    pct = lambda n: f"{round(n * 100)}%"
    one = lambda r: (f"left {pct(r['x'])}–{pct(r['x'] + r['w'])}, "
                     f"top {pct(r['y'])}–{pct(r['y'] + r['h'])}")
    return (f"OCR boxes: {kind} — Team 1 {one(rs[0])}; "
            f"Team 2 {one(rs[1])} of the frame")


def signatures_changed(a, b):
    """Per-box change detection: a = [sig,...] now, b = at last OCR.
    Any box changed (or shape mismatch) = re-OCR that box."""
    if not isinstance(a, (list, tuple)):
        return []
    if not isinstance(b, (list, tuple)) or len(a) != len(b):
        return [True] * len(a)
    return [frame_changed(sig, b[i]) for i, sig in enumerate(a)]


OCR_WORD_MIN_CONFIDENCE = 60
OCR_WORD_RESCUE_CONFIDENCE = 35
OCR_SLOT_CONFIG = ("--psm 7 -c load_system_dawg=0 "
                   "-c load_freq_dawg=0")
OCR_FULL_CONFIG = ("--psm 11 -c load_system_dawg=0 "
                   "-c load_freq_dawg=0")


def slot_crop_regions(box_region):
    """3 name-line crops inside one team box (frame fractions).
    Mirrors slotCropRegions in docs/app.js; A/B Dec 24 2026.
    Full band height since Dec 25: a clanless name sits centered
    in its row (glyph bottom ~62% of band), so the 78% crop
    ending at 69% clipped short clanless names ("Ares")."""
    r = normalize_ocr_region(box_region)
    if not r:
        return None
    return [{"x": r["x"] + r["w"] * 0.09,
             "y": r["y"] + r["h"] * (0.145 + slot * 0.275),
             "w": r["w"] * 0.63,
             "h": r["h"] * 0.275} for slot in range(3)]


def ocr_upscale_factor(height):
    """Upscale small name lines to ~110px, cap 3x, never down."""
    h = int(height or 0)
    if h <= 0 or h >= 100:
        return 1
    return min(3, -(-110 // h))


OCR_NON_CANDIDATE_WORDS = {
    "team", "direct", "strike", "terran", "zerg", "protoss",
    "random", "host", "pending", "race", "lobby", "public",
    "private", "make", "waiting", "observer", "player",
}


def ocr_text_has_candidate(text):
    """Plausible player name (>=4 chars; clan/chrome don't count)
    or EMPTY/A.I. occupancy evidence in OCR text. Mirrors web."""
    for raw in (text or "").split():
        tok = re.sub(r"^[^A-Za-z<]+|[^A-Za-z0-9_>]+$", "", raw)
        if not tok or re.fullmatch(r"<[^>]*>", tok):
            continue  # clan tag alone
        bare = re.sub(r"^<[^>]*>", "", re.sub(r"\(.*$", "", tok))
        if re.fullmatch(r"(empty|a\.?i\.?|computer)", bare, re.I):
            return True
        if re.fullmatch(r"[A-Za-z][A-Za-z0-9_]{3,}", bare) and \
                bare.lower() not in OCR_NON_CANDIDATE_WORDS:
            return True
    return False


def ocr_text_from_data(data):
    """pytesseract image_to_data dict -> confident words by line.
    Confidence rescue mirrors web: when the 60 gate leaves no
    candidate name, best words >=35 still yield text (candidate-
    aware since Dec 25 — one high-conf clan/chrome word used to
    suppress rescue of a 35-59 name)."""
    def build(min_conf):
        lines = {}
        for i, text in enumerate(data.get("text") or []):
            try:
                conf = float(data["conf"][i])
            except (KeyError, IndexError, TypeError, ValueError):
                continue
            if text and conf >= min_conf:
                key = (data.get("block_num", [0] * 999)[i],
                       data.get("par_num", [0] * 999)[i],
                       data.get("line_num", [0] * 999)[i])
                lines.setdefault(key, []).append(text)
        return "\n".join(" ".join(v) for v in lines.values())
    strong = build(OCR_WORD_MIN_CONFIDENCE)
    if ocr_text_has_candidate(strong):
        return strong
    return build(OCR_WORD_RESCUE_CONFIDENCE) or strong


def crop_image_to_region(img, region):
    """Crop a Pillow image to the OCR box (full frame if region is
    None/invalid). This cropped image is the ONLY OCR/signature
    input for watch and one-shot scan."""
    box = ocr_region_pixels(region, img.width, img.height)
    if box is None or box == (0, 0, img.width, img.height):
        return img
    return img.crop(box)


def preprocess_ocr_image(img):
    """Grayscale + upscale + black border. Grayscale is the
    Dec 27 fix (web parity): at the live 1920-wide frame scale
    the color crop read "Gi:21" for Jonas(Host), grayscale 92;
    the Dec 24 color win was measured at full 4K."""
    from PIL import Image, ImageOps
    factor = ocr_upscale_factor(img.height)
    out = img.convert("L").convert("RGB")
    if factor > 1:
        out = out.resize((out.width * factor, out.height * factor),
                         Image.LANCZOS)
    return ImageOps.expand(out, border=10, fill=(0, 0, 0))


def ocr_image(img, config=OCR_FULL_CONFIG):
    """OCR one Pillow image, confident words only (>=60)."""
    import pytesseract         # optional dep
    data = pytesseract.image_to_data(
        preprocess_ocr_image(img), config=config,
        output_type=pytesseract.Output.DICT)
    return ocr_text_from_data(data)


def ocr_box_slots(img, box_region):
    """Per-slot name-line OCR (PSM 7, DAWGs off): one slot/line.
    Fallback mirrors web Dec 24: poor per-slot yield -> whole-box
    PSM 11, richer read wins."""
    slot_text = "\n".join(
        ocr_image(crop_image_to_region(img, slot), OCR_SLOT_CONFIG)
        for slot in slot_crop_regions(box_region) or [])
    slot_names = len(names_from_box_text(slot_text))
    occ = box_occupancy_from_texts([slot_text, ""])[0]
    if slot_names and slot_names + occ["empty"] + occ["ai"] >= 3:
        return slot_text
    box_text = ocr_image(crop_image_to_region(img, box_region),
                         OCR_FULL_CONFIG)
    return box_text if len(names_from_box_text(box_text)) > slot_names \
        else slot_text


def grab_screen_image():
    """Full-screen grab as a Pillow image (optional dep). Desktop
    watch captures the whole screen — unlike the browser picker
    there is no window choice; keep the SC2 lobby visible. Callers
    crop to the OCR box before signature/OCR."""
    from PIL import ImageGrab  # optional dep
    return ImageGrab.grab()


_OCR_REGION_UNSET = object()


def ocr_screen(regions=_OCR_REGION_UNSET):
    """Screenshot + OCR. Returns [team1_text, team2_text] when team
    boxes are active (box identity = team assignment), or
    [full_frame_text] when regions is None (explicit full frame).
    No argument = default team boxes.
    Requires Pillow, pytesseract, Tesseract binary."""
    if regions is _OCR_REGION_UNSET:
        regions = DEFAULT_OCR_REGIONS
    img = grab_screen_image()
    boxes = normalize_ocr_regions(regions)
    if boxes is None:
        return [ocr_image(img)]
    return [ocr_box_slots(img, box) for box in boxes]


# ------------------------------------------------------ screen watch
# Persistent desktop watch, mirroring the web version: grab the
# screen on a cadence, OCR only when the picture actually changes,
# apply the roster only when the extracted names/teams change.
# Pure logic below is shared in spirit with docs/app.js
# (frameSignature / watchRosterDecision) — keep thresholds in sync.
WATCH_FRAME_INTERVAL_SECONDS = 1.0  # min gap between change checks
WATCH_FORCE_OCR_SECONDS = 30        # re-OCR anyway this often
WATCH_SIGNATURE_W = 160
WATCH_SIGNATURE_H = 90
WATCH_CHANGE_RATIO = 0.001          # >0.1% samples strongly changed
WATCH_SHRINK_CONFIRM_READS = 2  # shrink confirms once (Dec 24)      # identical weaker reads needed
                                    # before a roster may shrink /
                                    # lose an established name
WATCH_PENDING_FORCE_OCR_SECONDS = 2  # re-OCR cadence while a weaker
                                    # read awaits confirmation
WATCH_CLEAR_LAG_SECONDS = 60        # roster kept, marked stale,
                                    # after lobby gone (hop review)
WATCH_GUARD_STALE_SECONDS = 120     # established roster expires
                                    # with no confirming read


def frame_signature(gray_pixels, width, height):
    """Cheap frame fingerprint: grayscale pixels (0-255, row-major,
    already downscaled to signature size) quantized to 0-31.
    None on bad input."""
    if not gray_pixels or not width or not height \
            or len(gray_pixels) < width * height:
        return None
    return {"width": width, "height": height,
            "samples": [min(31, int(v) // 8)
                        for v in gray_pixels[:width * height]]}


def image_signature(img):
    """Signature of a Pillow image: downscale + grayscale + quantize."""
    small = img.convert("L").resize(
        (WATCH_SIGNATURE_W, WATCH_SIGNATURE_H))
    return frame_signature(list(small.getdata()),
                           WATCH_SIGNATURE_W, WATCH_SIGNATURE_H)


def frame_change_ratio(a, b):
    """Fraction of samples whose quantized luminance moved strongly
    (>3 steps ≈ 24/255). Incompatible/missing signatures count as
    fully changed, so the caller OCRs rather than trusting nothing."""
    if not a or not b or a["width"] != b["width"] \
            or a["height"] != b["height"] \
            or len(a["samples"]) != len(b["samples"]):
        return 1.0
    changed = sum(1 for x, y in zip(a["samples"], b["samples"])
                  if abs(x - y) > 3)
    return changed / len(a["samples"]) if a["samples"] else 1.0


def frame_changed(a, b, ratio=WATCH_CHANGE_RATIO):
    """a = new signature, b = signature at last OCR. Conservative:
    err toward OCRing (a name appearing is a small pixel change)."""
    return frame_change_ratio(a, b) > ratio


def normalize_ocr_name(name):
    return re.sub(r"[^a-z0-9]", "", strip_clan(str(name or "")).lower())


def _edit_distance(a, b):
    dp = [[i] + [0] * len(b) for i in range(len(a) + 1)]
    for j in range(len(b) + 1):
        dp[0][j] = j
    for i in range(1, len(a) + 1):
        for j in range(1, len(b) + 1):
            dp[i][j] = min(dp[i - 1][j] + 1, dp[i][j - 1] + 1,
                           dp[i - 1][j - 1] +
                           (0 if a[i - 1] == b[j - 1] else 1))
    return dp[len(a)][len(b)]


def ocr_name_matches(name, target):
    """Exact normalized match, or one OCR character off (4+ chars):
    Jonas read as Jona5 must still count as self."""
    a, b = normalize_ocr_name(name), normalize_ocr_name(target)
    if not a or not b:
        return False
    if a == b:
        return True
    return len(b) >= 4 and abs(len(a) - len(b)) <= 1 and \
        _edit_distance(a, b) <= 1


def slots_from_box_text(text):
    """Slot rows in order: {name, state player|empty|ai|unknown,
    race} x3. Race = dropdown word on the name row."""
    slots = []
    for raw_line in str(text or "").splitlines():
        if len(slots) >= 6:  # fragment filter may drop some
            break
        line = re.sub(r"\s+", " ", re.sub(
            r"\(\s*host\b[^)]*\)?|\(\s*pending\.+\s*\)", " ",
            raw_line.strip(), flags=re.I)).strip()
        if not line:
            continue
        empty_tokens = len(re.findall(r"\bempty\b", line, re.I))
        if empty_tokens:
            # OCR may merge slot rows ("Jonas(Host) <CO19> EMPTY
            # EMPTY"): name before labels is a player slot.
            before = re.sub(r"\bempty\b", " ", line,
                            flags=re.I).strip()
            names = [n for g in _extract_ocr_teams(before)
                     for n in g] if before else []
            if names and len(slots) < 6:
                slots.append({"name": names[0], "state": "player",
                              "race": None})
            for _ in range(empty_tokens):
                if len(slots) < 6:
                    slots.append({"name": None, "state": "empty",
                                  "race": None})
            continue
        if re.search(r"\b(a\.?i\.?|computer)\b", line, re.I) and \
                not re.match(r"[A-Za-z][A-Za-z0-9_]{2,}\s+"
                             r"(protoss|terran|zerg|random)$",
                             line, re.I):
            slots.append({"name": None, "state": "ai", "race": None})
            continue
        m = re.search(r"\b(protoss|terran|zerg|random)\s*$",
                      line, re.I)
        race = m.group(1).lower() if m else None
        names = [n for g in _extract_ocr_teams(line) for n in g]
        if names:
            slots.append({"name": names[0], "state": "player",
                          "race": race})
    has_long = any(sl["state"] == "player" and
                   len(strip_clan(sl["name"])) >= 5 for sl in slots)
    kept = [sl for sl in slots if not (
        sl["state"] == "player" and
        (is_ocr_chrome_fuzzy(sl["name"], bool(sl["race"])) or
         (has_long and is_ocr_fragment_name(
             sl["name"], bool(sl["race"]))))) ]
    non_player = sum(1 for sl in kept
                     if sl["state"] in ("empty", "ai"))
    max_players = max(0, 3 - min(3, non_player))
    keep_names = set(trim_names_to_cap(
        [sl["name"] for sl in kept if sl["state"] == "player"],
        max_players))
    kept = [sl for sl in kept if sl["state"] != "player"
            or sl["name"] in keep_names][:3]
    while len(kept) < 3:
        kept.append({"name": None, "state": "unknown",
                     "race": None})
    return kept


def slots_from_box_texts(texts):
    texts = list(texts or [])
    return [slots_from_box_text(texts[0] if texts else ""),
            slots_from_box_text(texts[1] if len(texts) > 1 else "")]


def teams_from_slots(slot_teams):
    return [[s["name"] for s in slots
             if s["state"] == "player" and s["name"]]
            for slots in slot_teams]


def slot_transition(prev_slot, next_slot):
    if not prev_slot or prev_slot["state"] == "unknown":
        return "filled"
    if next_slot["state"] == "unknown":
        return "unknown"
    if prev_slot["state"] == "player" and \
            next_slot["state"] == "empty":
        return "left"
    if prev_slot["state"] == "empty" and \
            next_slot["state"] == "player":
        return "joined"
    if prev_slot["state"] == "player" and \
            next_slot["state"] == "player":
        return "same" if ocr_name_matches(
            prev_slot["name"], next_slot["name"]) else "replaced"
    return "same" if prev_slot["state"] == next_slot["state"] \
        else "changed"


def lobby_fingerprint(teams):
    return ",".join(sorted(
        n for n in (normalize_ocr_name(x)
                    for team in (teams or []) for x in team) if n))


HOP_HISTORY_CAP = 8
HOP_HISTORY_EXPIRE_SECONDS = 600  # lobbies churn; 6/6 auto-starts


def record_hop_history(history, entry, now=None):
    """Bounded, deduped by fingerprint, expired dropped, newest
    first. Mirrors recordHopHistory in docs/app.js."""
    if now is None:
        now = time.time()
    fp = entry.get("fingerprint") or lobby_fingerprint(
        entry.get("teams"))
    prior = next((h for h in (history or [])
                  if h["fingerprint"] == fp), None)
    kept = [h for h in (history or [])
            if h["fingerprint"] != fp and
            now - h.get("last_seen_at", h.get("first_seen_at", 0)) <
            HOP_HISTORY_EXPIRE_SECONDS]
    merged = dict(prior or {}, **entry, fingerprint=fp,
                  first_seen_at=(prior["first_seen_at"]
                                 if prior else now),
                  last_seen_at=now,
                  visits=((prior.get("visits", 1) +
                           (0 if entry.get("live") else 1))
                          if prior else 1))
    return [merged] + kept[:HOP_HISTORY_CAP - 1]


def cross_check_feed_names(teams, feed_teams):
    """Feed exact names correct OCR spellings on strong match
    (>=3 fuzzy matches); otherwise no-op."""
    feed_names = [n[0] if isinstance(n, (list, tuple)) else n
                  for team in (feed_teams or []) for n in team if n]
    if not feed_names:
        return {"teams": teams, "corrections": 0}
    matches = 0
    corrected = []
    for team in teams or []:
        row = []
        for name in team:
            hit = next((f for f in feed_names
                        if ocr_name_matches(name, f)), None)
            if hit:
                matches += 1
                row.append(hit)
            else:
                row.append(name)
        corrected.append(row)
    if matches < 3:
        return {"teams": teams, "corrections": 0}
    corrections = sum(1 for i, team in enumerate(corrected)
                      for j, name in enumerate(team)
                      if name != teams[i][j])
    return {"teams": corrected, "corrections": corrections}


def orient_ocr_teams(teams, self_name):
    """[blockA, blockB] -> [Your team, Opponents]: the block
    containing your name is yours; otherwise first block assumed."""
    def in_block(block):
        return any(ocr_name_matches(n, self_name) for n in block)

    if self_name and in_block(teams[1]) and not in_block(teams[0]):
        return [teams[1], teams[0]]
    return teams


def watch_roster_decision(prev_key, groups, self_name, box_teams=False,
                          occupancy=None, slot_teams=None):
    """What one watch-mode OCR result should do. Pure; mirrors
    watchRosterDecision in docs/app.js.
      apply / unchanged / no-lobby (never wipe) / unusable (don't guess)
    reason "self-absent": names read but yours wasn't among them
    (menu screen, someone else's lobby, or OCR misread your name) —
    not applied, watch releases the feed. reason "oversized": a
    block over 3 names (a DS team is 3) — chrome or a missed split,
    never sliced down to fit.
    Returns {action, reason, key, teams, names}."""
    if box_teams:
        # groups is exactly [team1_box_names, team2_box_names]; an
        # empty box is a real empty team. Assignment re-derived
        # from box membership EVERY read — team switches (yours
        # included) flip teams/orientation; nothing cached by name.
        blocks = [list(groups[0]) if groups and len(groups) > 0 else [],
                  list(groups[1]) if groups and len(groups) > 1 else []]
        names = [n for b in blocks for n in b][:12]
        self_key = (self_name or "").lower()
        def has_self_b(block):
            return bool(self_key) and any(
                ocr_name_matches(n, self_name) for n in block)
        for i in range(2):
            cap = occupancy[i]["expected"] if occupancy and \
                occupancy[i] else 3
            if len(blocks[i]) > cap:
                blocks[i] = trim_names_to_cap(blocks[i], cap,
                                              self_name)
        names = [n for b in blocks for n in b][:12]
        if any(len(b) > 3 for b in blocks):
            return {"action": "unusable", "reason": "oversized",
                    "key": None, "teams": None, "names": names}
        if self_key and names and not any(has_self_b(b) for b in blocks):
            return {"action": "no-lobby", "reason": "self-absent",
                    "key": None, "teams": None, "names": names}
        # Solo-host lobby: self + EMPTY slots, opponent box blank,
        # is a real 1-player lobby. Require slot evidence so a
        # lone menu-chrome name still doesn't register.
        self_box = next((i for i, b in enumerate(blocks)
                         if has_self_b(b)), -1)
        slot_evidence = self_box >= 0 and (
            (occupancy and occupancy[self_box] and
             (occupancy[self_box]["empty"] > 0 or
              occupancy[self_box]["ai"] > 0)) or
            (slot_teams and slot_teams[self_box] and any(
                sl["state"] in ("empty", "ai")
                for sl in slot_teams[self_box])))
        if len(names) < 2 and not (
                len(names) == 1 and self_box >= 0 and slot_evidence):
            return {"action": "no-lobby", "reason": None, "key": None,
                    "teams": None, "names": names}
        teams = orient_ocr_teams(blocks, self_name)
        oriented_slots = None
        if slot_teams:
            oriented_slots = ([slot_teams[1], slot_teams[0]]
                              if teams[0] is blocks[1]
                              else slot_teams)
        key = "|".join(",".join(strip_clan(n).lower() for n in block)
                       for block in teams)
        # EMPTY-slot ground truth: fewer names than expected in a
        # box = incomplete read, not a smaller team. Guard holds
        # established roster / confirms repeated partial reads.
        def box_evidence(b, i):
            # Wholly blank box: no occupancy evidence; expected=3
            # is an artifact, not three missed players.
            return bool(b) or (occupancy[i] and
                               (occupancy[i]["empty"] > 0 or
                                occupancy[i]["ai"] > 0)) or \
                (slot_teams and slot_teams[i] and any(
                    sl["state"] != "unknown" for sl in slot_teams[i]))
        if occupancy and key != prev_key and any(
                occupancy[i] and box_evidence(blocks[i], i) and
                len(blocks[i]) < occupancy[i]["expected"]
                for i in (0, 1)):
            return {"action": "partial", "reason": "incomplete-box",
                    "key": key, "teams": teams, "names": names,
                    "occupancy": occupancy, "slots": oriented_slots,
                    "self_name": self_name}
        return {"action": "unchanged" if key == prev_key else "apply",
                "reason": None, "key": key, "teams": teams,
                "names": names, "slots": oriented_slots,
                "self_name": self_name}
    clean = [g for g in (groups or []) if g]
    names = [n for g in clean for n in g][:12]
    self_key = (self_name or "").lower()

    def has_self(block):
        return bool(self_key) and any(
            ocr_name_matches(n, self_name) for n in block)

    if len(clean) >= 2:
        blocks = [clean[-2], clean[-1]]
        if self_key and not any(has_self(b) for b in blocks):
            return {"action": "no-lobby", "reason": "self-absent",
                    "key": None, "teams": None, "names": names}
        if any(len(b) > 3 for b in blocks):
            return {"action": "unusable", "reason": "oversized",
                    "key": None, "teams": None, "names": names}
        teams = orient_ocr_teams(blocks, self_name)
    elif len(clean) == 1:
        group = clean[0]
        if has_self(group) and 2 <= len(group) <= 3:
            # Only your block read: a DS team is at most 3.
            teams = [group[:3], []]
        elif len(names) < 2:
            return {"action": "no-lobby", "reason": None, "key": None,
                    "teams": None, "names": names}
        elif self_key and not has_self(group):
            return {"action": "no-lobby", "reason": "self-absent",
                    "key": None, "teams": None, "names": names}
        else:
            return {"action": "unusable", "reason": "oversized",
                    "key": None, "teams": None, "names": names}
    else:
        return {"action": "no-lobby", "reason": None, "key": None,
                "teams": None, "names": names}
    key = "|".join(",".join(strip_clan(n).lower() for n in block)
                   for block in teams)
    return {"action": "unchanged" if key == prev_key else "apply",
            "reason": None, "key": key, "teams": teams, "names": names,
            "self_name": self_name}


def create_watch_guard():
    return {"applied_teams": None, "applied_key": None,
            "applied_at": None, "applied_slots": None,
            "stale_since": None, "pending_key": None,
            "pending_count": 0, "unusable_count": 0}


def guard_watch_decision(guard, decision, now=None):
    """Regression guard (Josh, Dec 23 2026: static full lobby,
    watch re-OCR'd and the roster shrank). Mirrors
    guardWatchDecision in docs/app.js.
      - Growth, same-set, and same-size-or-larger changed-name
        reads apply immediately (latest wins, Dec 24 01:01).
      - Confirmation only on total shrink or self lost/degraded;
        a shrinking read must repeat
        identically WATCH_SHRINK_CONFIRM_READS times; until then
        action "hold" keeps the established roster. Caller
        re-OCRs faster while pending, so genuine leaves still
        register within seconds.
      - >=2 brand-new names = genuine lobby change: applies at
        once. One-for-one replacement still confirms.
      - no-lobby / sustained unusable: roster kept visibly
        stale for WATCH_CLEAR_LAG_SECONDS (lobby-hop review),
        then clear. Re-entering within lag updates normally;
        game-start auto-off overrides the lag (caller resets).
      - It also expires
        after WATCH_GUARD_STALE_SECONDS with no confirming
        (unchanged/apply) read — never stale-forever. Watch
        stop / game-start auto-off reset the guard (caller)."""
    if now is None:
        now = time.time()

    def clear_guard():
        guard.update(applied_teams=None, applied_key=None,
                     applied_at=None, applied_slots=None,
                     stale_since=None, pending_key=None,
                     pending_count=0, unusable_count=0)

    def stale_or_clear(dec):
        if not guard["applied_teams"]:
            clear_guard()
            return dec
        if guard.get("stale_since") is None:
            guard["stale_since"] = now
        if now - guard["stale_since"] >= WATCH_CLEAR_LAG_SECONDS:
            clear_guard()
            return dict(dec, action="clear", reason="lag-expired")
        return {"action": "stale", "reason": dec.get("reason"),
                "key": guard["applied_key"],
                "teams": guard["applied_teams"],
                "slots": guard.get("applied_slots"),
                "names": [n for b in guard["applied_teams"]
                          for n in b],
                "read_names": dec.get("names") or [],
                "stale_since": guard["stale_since"],
                "clear_at": guard["stale_since"] +
                WATCH_CLEAR_LAG_SECONDS}

    if not decision or decision["action"] == "no-lobby":
        return stale_or_clear(decision or
                              {"action": "no-lobby",
                               "reason": None, "names": []})
    if decision["action"] == "unusable":
        guard.update(pending_key=None, pending_count=0)
        guard["unusable_count"] = guard.get("unusable_count", 0) + 1
        if guard["unusable_count"] >= WATCH_SHRINK_CONFIRM_READS:
            return stale_or_clear(decision)
        return decision
    guard["unusable_count"] = 0
    guard["stale_since"] = None  # back in a lobby: lag cancelled
    if decision["action"] == "unchanged":
        guard.update(pending_key=None, pending_count=0,
                     applied_at=now)
        return decision
    if guard["applied_teams"] and guard.get("applied_at") is not None \
            and now - guard["applied_at"] > WATCH_GUARD_STALE_SECONDS:
        clear_guard()  # stale established roster: new session
    def name_set(teams):
        return {strip_clan(n).lower()
                for block in (teams or []) for n in block}

    def self_lost(applied_teams, dec):
        # Self established, new read has no fuzzy self: confirms
        # even at same size (Dec 24 01:01 guard rule).
        sn = dec.get("self_name")
        if not sn or not applied_teams:
            return False
        had = any(ocr_name_matches(n, sn)
                  for b in applied_teams for n in b)
        has = any(ocr_name_matches(n, sn)
                  for b in (dec.get("teams") or []) for n in b)
        return had and not has

    if decision["action"] == "partial":
        # Incomplete box read. Speed rule (Josh Dec 23 23:41): a
        # partial losing no established name is growth — apply
        # immediately. Only shrink/removal/degradation confirms.
        applied0 = name_set(guard["applied_teams"]) \
            if guard["applied_teams"] else set()
        new0 = name_set(decision["teams"])
        if not guard["applied_teams"] \
                or len(new0 - applied0) >= 2 \
                or (not self_lost(guard["applied_teams"], decision)
                    and len(new0) >= len(applied0)):
            guard.update(applied_teams=decision["teams"],
                         applied_key=decision["key"],
                         applied_at=now,
                         applied_slots=decision.get("slots"),
                         pending_key=None, pending_count=0)
            return dict(decision, action="apply", reason=None,
                        provisional=True)
        if guard["pending_key"] == decision["key"]:
            guard["pending_count"] += 1
        else:
            guard["pending_key"] = decision["key"]
            guard["pending_count"] = 1
        if guard["pending_count"] >= WATCH_SHRINK_CONFIRM_READS:
            guard.update(applied_teams=decision["teams"],
                         applied_key=decision["key"],
                         applied_at=now,
                         applied_slots=decision.get("slots"),
                         pending_key=None, pending_count=0)
            return dict(decision, action="apply", reason=None)
        if guard["applied_teams"]:
            return {"action": "hold", "reason": "incomplete-box",
                    "key": guard["applied_key"],
                    "teams": guard["applied_teams"],
                    "names": [n for b in guard["applied_teams"]
                              for n in b],
                    "pending_key": guard["pending_key"],
                    "pending_count": guard["pending_count"],
                    "slots": guard.get("applied_slots"),
                    "read_names": decision["names"]}
        return dict(decision, pending_count=guard["pending_count"])
    # decision action == "apply"
    applied = guard["applied_teams"]
    if not applied:
        guard.update(applied_teams=decision["teams"],
                     applied_key=decision["key"], applied_at=now,
                     applied_slots=decision.get("slots"),
                     pending_key=None, pending_count=0)
        return decision
    applied_names = name_set(applied)
    new_names = name_set(decision["teams"])
    gained = len(new_names - applied_names)
    if gained >= 2 or (not self_lost(applied, decision)
                       and len(new_names) >= len(applied_names)):
        guard.update(applied_teams=decision["teams"],
                     applied_key=decision["key"], applied_at=now,
                     applied_slots=decision.get("slots"),
                     pending_key=None, pending_count=0)
        return decision
    if guard["pending_key"] == decision["key"]:
        guard["pending_count"] += 1
    else:
        guard["pending_key"] = decision["key"]
        guard["pending_count"] = 1
    if guard["pending_count"] >= WATCH_SHRINK_CONFIRM_READS:
        guard.update(applied_teams=decision["teams"],
                     applied_key=decision["key"], applied_at=now,
                     applied_slots=decision.get("slots"),
                     pending_key=None, pending_count=0)
        return decision
    return {"action": "hold", "reason": "regression-guard",
            "key": guard["applied_key"], "teams": guard["applied_teams"],
            "names": [n for b in guard["applied_teams"] for n in b],
            "pending_key": guard["pending_key"],
            "pending_count": guard["pending_count"],
            "slots": guard.get("applied_slots"),
            "read_names": decision["names"]}


def feed_should_yield_to_watch(watch_active, watch_has_roster):
    """Precedence: a live watch roster is instant and supersedes
    the laggy feed; watch seeing no lobby doesn't block the feed."""
    return bool(watch_active and watch_has_roster)


def roster_display_rows(entries):
    """Display plan: a section header row before each team group.

    Returns [("section", label) | ("player", entry), ...] in entry
    order, so teammates and opponents are visually separated by a
    header/divider row in the table. Section rows are not players:
    they never enter row_players, so selection/ban actions skip them.
    """
    rows, last_label = [], None
    for e in entries:
        if e["label"] != last_label:
            rows.append(("section", e["label"]))
            last_label = e["label"]
        rows.append(("player", e))
    return rows


# ---------------------------------------------------------------- GUI
def main():
    import tkinter as tk
    from tkinter import messagebox, simpledialog, ttk

    scout = Scout()
    root = tk.Tk()
    root.title("DS Teammate Scout")
    root.geometry("980x640")
    root.minsize(860, 520)
    root.attributes("-topmost", True)

    scanning_on = scanning_from_config(scout.config)
    if scout.config["battletag"] == DEFAULT_BATTLETAG:
        _status0 = ("First run: replace YourName#1234 above with your "
                    "own BattleTag (Name#1234), then join a lobby.")
    elif scanning_on:
        _status0 = "Watching for your lobby…"
    else:
        _status0 = ("Automatic Scanning is OFF (opt-in, kind to the APIs) — click "
                    "○ Automatic Scanning: OFF above to start scouting, or 🔍 Scan "
                    "lobby now for a one-shot scan.")
    status = tk.StringVar(value=_status0)
    battletag_var = tk.StringVar(value=scout.config["battletag"])
    scanning_var = tk.BooleanVar(value=scanning_on)
    sound_var = tk.BooleanVar(value=scout.config["sound_enabled"])
    autoclear_var = tk.BooleanVar(value=scout.config["auto_clear"])
    autooff_var = tk.BooleanVar(
        value=scout.config["auto_off_on_game_start"])
    top_var = tk.BooleanVar(value=True)
    scan_status = tk.StringVar(value=scan_status_line(scanning_on))

    top = tk.Frame(root); top.pack(fill="x", padx=8, pady=6)
    tk.Label(top, text="BattleTag:").pack(side="left")
    tk.Entry(top, textvariable=battletag_var, width=16).pack(side="left", padx=4)
    # Manual one-shot lobby scan (command wired below, once the watcher
    # exists). Distinct from "Scan screen (OCR)" further down: this
    # polls the sc2arcade lobby feed right now.
    scan_button = tk.Button(top, text="🔍 Scan lobby now (F5)",
                            font=("Segoe UI", 10, "bold"),
                            bg="#1f6feb", fg="white",
                            activebackground="#388bfd", activeforeground="white",
                            padx=10, pady=2)
    scan_button.pack(side="left", padx=4)
    # Auto-scanning ON/OFF toggle with indicator (command wired below).
    # Replaces the old "Watch lobby feed" checkbox.
    _label, _bg, _fg = scanning_button_state(scanning_on)
    toggle_button = tk.Button(top, text=_label,
                              font=("Segoe UI", 10, "bold"),
                              bg=_bg, fg=_fg,
                              activebackground=_bg, activeforeground=_fg,
                              padx=10, pady=2)
    toggle_button.pack(side="left", padx=4)
    clear_button = tk.Button(top, text="🧹 Clear",
                             font=("Segoe UI", 10, "bold"),
                             padx=10, pady=2)
    clear_button.pack(side="left", padx=4)
    tk.Checkbutton(top, text="Always on top", variable=top_var,
                   command=lambda: root.attributes("-topmost", top_var.get())).pack(side="left")
    # Persistent scanning state + last scan result/time.
    tk.Label(root, textvariable=scan_status, anchor="w",
             fg="#225", font=("Segoe UI", 9, "bold")).pack(fill="x", padx=8)
    tk.Label(root, textvariable=status, anchor="w", fg="#225").pack(fill="x", padx=8)

    # Screen watch/scan controls up top (mirrors the web version;
    # they used to be buried under the manual-names box). Commands
    # wired below once the roster machinery exists. Desktop watch
    # captures the whole screen (no window picker), so keep the
    # SC2 lobby visible; OCR runs locally, frames never uploaded.
    screen_row = tk.Frame(root); screen_row.pack(fill="x", padx=8, pady=2)
    tk.Label(screen_row, text="Your screen (instant — no feed lag):",
             fg="#555", font=("Segoe UI", 9, "bold")).pack(side="left")
    screen_watch_button = tk.Button(
        screen_row, text="👁 Watch my screen",
        font=("Segoe UI", 10, "bold"), bg="#6e7781", fg="white",
        activebackground="#6e7781", activeforeground="white",
        padx=10, pady=2)
    screen_watch_button.pack(side="left", padx=4)
    screen_scan_button = tk.Button(screen_row, text="📷 Scan my screen",
                                   padx=10, pady=2)
    screen_scan_button.pack(side="left", padx=4)
    # OCR bounding box: default lobby box is already on; these are
    # the override (drag a custom box / reset to default). Commands
    # wired below with the watch machinery.
    ocr_region_set_button = tk.Button(
        screen_row, text="🎯 Set OCR boxes", padx=10, pady=2)
    ocr_region_set_button.pack(side="left", padx=4)
    ocr_region_reset_button = tk.Button(
        screen_row, text="↺ Reset OCR boxes", padx=10, pady=2)
    ocr_region_reset_button.pack(side="left", padx=4)
    ocr_region_var = tk.StringVar(
        value="🎯 " + ocr_regions_label(scout.config["ocr_regions"]))
    tk.Label(root, textvariable=ocr_region_var, anchor="w",
             fg="#555", font=("Segoe UI", 9)).pack(fill="x", padx=8)
    screen_status = tk.StringVar(value="")
    tk.Label(root, textvariable=screen_status, anchor="w", fg="#1f6feb",
             font=("Segoe UI", 9, "bold")).pack(fill="x", padx=8)
    ocr_debug_var = tk.BooleanVar(value=False)
    tk.Checkbutton(screen_row, text="🐛 OCR debug",
                   variable=ocr_debug_var).pack(side="left", padx=4)
    ocr_debug_text = tk.StringVar(value="")
    tk.Label(root, textvariable=ocr_debug_text, anchor="w",
             justify="left", fg="#666",
             font=("Consolas", 8)).pack(fill="x", padx=8)
    hop_history_var = tk.StringVar(value="")
    tk.Label(root, textvariable=hop_history_var, anchor="w",
             justify="left", fg="#555",
             font=("Segoe UI", 9)).pack(fill="x", padx=8)
    hop_history = [[]]       # capped/deduped lobby hops
    slot_race_by_name = [{}]  # normalized name -> selected race

    verdict_var = tk.StringVar(
        value="No roster yet — turn Scanning on and join a public "
              "Direct Strike lobby, or 👁 Watch my screen.")
    verdict_label = tk.Label(root, textvariable=verdict_var, anchor="w",
                             wraplength=740, font=("Segoe UI", 11, "bold"))
    verdict_label.pack(fill="x", padx=8, pady=4)

    # Leave/stay score + win chance (colored), then direct-cross lanes.
    score_var = tk.StringVar(value="")
    score_label = tk.Label(root, textvariable=score_var, anchor="w",
                           font=("Segoe UI", 11, "bold"))
    score_label.pack(fill="x", padx=8)
    lanes_frame = tk.Frame(root)
    lanes_frame.pack(fill="x", padx=8)
    # Lane-swap advice: one emphasized line under the lanes readout,
    # only when a reassignment strictly improves the lanes.
    swap_var = tk.StringVar(value="")
    swap_label = tk.Label(root, textvariable=swap_var, anchor="w",
                          bg="#fff3cd", fg="#664d03",
                          font=("Segoe UI", 11, "bold"))
    # Packed only while advice is showing (no empty yellow strip);
    # `legend` is defined just below and resolved at call time.
    def set_swap(text):
        swap_var.set(text)
        if text:
            swap_label.pack(fill="x", padx=8, before=legend)
        else:
            swap_label.pack_forget()

    legend = tk.Frame(root); legend.pack(fill="x", padx=8, pady=2)
    for tag, text in (("green", "🟢 strong (rating ≥4,500)"),
                      ("yellow", "🟡 ok (3,000–4,499)"),
                      ("red", "🔴 weak (<3,000)"),
                      ("banned", "⛔ banned")):
        bg, fg = ROW_COLORS[tag]
        tk.Label(legend, text=text, bg=bg, fg=fg, padx=6,
                 font=("Segoe UI", 9, "bold")).pack(side="left", padx=2)
    tk.Label(legend, text="unrated: colored by winrate / Recent W%",
             fg="#555").pack(side="left", padx=6)

    cols = ("team", "player", "rating", "rank", "winrate", "recentw",
            "games", "dsgames", "main", "form", "flags")
    headings = {"winrate": "Winrate", "recentw": "Recent W%",
                "dsgames": "DS games"}
    tree = ttk.Treeview(root, columns=cols, show="headings", height=12)
    for c, w in zip(cols, (55, 160, 65, 55, 65, 95, 60, 70, 85, 85, 200)):
        tree.heading(c, text=headings.get(c, c.title())); tree.column(c, width=w)
    tree.pack(fill="both", expand=True, padx=8)
    for tag, (bg, fg) in ROW_COLORS.items():
        tree.tag_configure(tag, background=bg, foreground=fg)
    tree.tag_configure("section", background="#333333", foreground="white",
                       font=("Segoe UI", 10, "bold"))

    row_players = {}   # tree item id -> (raw_name, lookup dict); players only
    row_iids = {}      # roster key -> tree item id (update rows in place)
    section_iids = {}  # section occurrence -> tree item id (headers/dividers)
    # (frozenset of roster keys, status text) from the last manual scan,
    # so its feedback survives the render that follows it.
    last_scan_feedback = [None]
    # Where the displayed roster came from:
    # lobby|watch|manual|client|none. Auto-clear/auto-off only ever
    # act on automatically maintained rosters (lobby/watch); lanes
    # apply where slot order is known (lobby feed, watch OCR order).
    roster_source = ["none"]
    roster_displayed = [False]
    current_session = [None]   # history session id for displayed lobby
    alert_tracker = AlertTracker(
        self_name_from_battletag(scout.config["battletag"]))

    def render(entries):
        """Progressive render of RosterScout snapshot entries."""
        grouped, seen, seen_sections = {}, set(), set()
        section_no = 0
        # Direct opponent row: opponent in your slot, only when
        # slot order is known (lobby feed / watch OCR).
        slot_order_known = roster_source[0] in ("lobby", "watch")
        self_name_early = self_name_from_battletag(battletag_var.get())
        direct_key = None
        if slot_order_known:
            mine_entries = [e for e in entries
                            if e["label"] == "Your team"]
            opp_entries = [e for e in entries
                           if e["label"] == "Opponents"]
            idx_self = next(
                (i for i, e in enumerate(mine_entries)
                 if strip_clan(e["raw"]).lower()
                 == self_name_early.lower()), None)
            if idx_self is not None and idx_self < len(opp_entries):
                direct_key = opp_entries[idx_self]["key"]
        for idx, (kind, e) in enumerate(roster_display_rows(entries)):
            if kind == "section":
                # Header/divider between Your team and Opponents. Not a
                # player: never in row_players, deselected on click below.
                skey = f"{e}#{section_no}"; section_no += 1
                seen_sections.add(skey)
                values = ("", f"──── {e.upper()} ────",
                          "", "", "", "", "", "", "", "", "")
                iid = section_iids.get(skey)
                if iid and tree.exists(iid):
                    tree.item(iid, values=values, tags=("section",))
                else:
                    iid = tree.insert("", "end", tags=("section",),
                                      values=values)
                    section_iids[skey] = iid
                tree.move(iid, "", idx)
                continue
            p = dict(e["data"] or {"name": e["raw"], "query": e["raw"],
                                   "found": None, "pending": True})
            p["banned"] = bool(e.get("banned"))
            p["slot_race"] = slot_race_by_name[0].get(
                normalize_ocr_name(e["raw"]))
            # "Played with before" prior-encounter flag (history.json).
            p["seen_flag"] = scout.history.flag_for(
                e["raw"], e.get("handle"), current_session[0])
            grouped.setdefault(e["label"], []).append(p)
            r = p.get("rating")
            tag = player_color(p)
            form = ""
            if p.get("recent_changes"):
                form = " ".join(f"{c:+d}" for c in p["recent_changes"])
            recent_w = "—"
            if p.get("recent_games"):
                recent_w = (f"{p['recent_win_pct']}% "
                            f"({p['recent_wins']}/{p['recent_games']})")
            arcade_games = p.get("arcade_ds_games")
            is_direct = e["key"] == direct_key
            is_teammate = e["label"] == "Your team" and \
                strip_clan(e["raw"]).lower() != self_name_early.lower()
            flags = player_flags(p, is_teammate)
            if is_direct:
                flags = ["🎯 direct opponent"] + flags
            values = ("Unknown" if e["label"] == TEAMS_UNKNOWN_LABEL
                      else e["label"],
                      ("🎯 " if is_direct else "")
                      + ("⛔ " if p["banned"] else "")
                      + (p.get("name") or p.get("query", "?")),
                      r if r is not None else "—", p.get("position") or "—",
                      p.get("winrate") or "—", recent_w,
                      p.get("games") or "—",
                      f"{arcade_games:,}" if arcade_games is not None else "—",
                      p.get("main_commander") or "—",
                      form, "; ".join(flags))
            iid = row_iids.get(e["key"])
            if iid and tree.exists(iid):
                tree.item(iid, values=values, tags=(tag,))
            else:
                iid = tree.insert("", "end", tags=(tag,), values=values)
                row_iids[e["key"]] = iid
            tree.move(iid, "", idx)
            row_players[iid] = (e["raw"], p)
            seen.add(e["key"])
        for key, iid in list(row_iids.items()):
            if key not in seen:
                tree.delete(iid)
                del row_iids[key]
                row_players.pop(iid, None)
        for skey, iid in list(section_iids.items()):
            if skey not in seen_sections:
                tree.delete(iid)
                del section_iids[skey]
        # Label-aware verdict: a merged teams-unknown roster (client
        # API) never gets a bogus team average.
        self_name = self_name_from_battletag(battletag_var.get())
        alert_tracker.self_name = self_name.lower()
        text = roster_verdict(grouped, self_name, slot_order_known)
        pending = sum(1 for e in entries if e["stage"] == "pending")
        fast = sum(1 for e in entries if e["stage"] == "fast")
        if pending:
            status.set(f"Looking up {pending} player(s)…")
            if text:
                text += f" (still looking up {pending}…)"
        elif fast:
            status.set("Ratings in — loading Recent W%…")
        elif entries:
            feedback = last_scan_feedback[0]
            if feedback and feedback[0] == frozenset(
                    e["key"] for e in entries):
                status.set(feedback[1])
            else:
                status.set("Done. " + time.strftime("%H:%M:%S"))
        verdict_var.set(text)
        # Red verdict for a banned teammate, or a banned player whose
        # team is unknown (could be a teammate).
        banned_alert = any(
            p.get("banned")
            and strip_clan(p.get("name", "")).lower() != self_name.lower()
            for label in ("Your team", TEAMS_UNKNOWN_LABEL)
            for p in grouped.get(label, []))
        verdict_label.configure(fg="#b00020" if banned_alert else "black")
        roster_displayed[0] = bool(entries)
        # Score / win chance / lanes (two known teams only; lanes only
        # for lobby rosters where slot order is known).
        for child in lanes_frame.winfo_children():
            child.destroy()
        if "Your team" in grouped and "Opponents" in grouped:
            metrics = lobby_metrics(
                grouped["Your team"], grouped["Opponents"],
                use_lanes=(roster_source[0] in ("lobby", "watch")),
                self_name=self_name)
            score_var.set(format_lobby_metrics(metrics))
            score_label.configure(fg=metrics["color"])
            if metrics["lanes"]:
                tk.Label(lanes_frame, text="Lanes (direct cross):",
                         font=("Segoe UI", 10, "bold")).pack(side="left")
                for lane in metrics["lanes"]:
                    tk.Label(lanes_frame, text=" " + lane_text(lane) + " ·",
                             fg=LANE_COLORS[lane["result"]],
                             font=("Segoe UI", 10, "bold")).pack(side="left")
            set_swap(metrics["swap"]["text"] if metrics["swap"] else "")
        else:
            score_var.set("")
            set_swap("")
        # Sound alerts: once per new banned/red-teammate arrival.
        for kind, _name in alert_tracker.update(
                grouped, enabled=sound_var.get()):
            threading.Thread(
                target=play_alert, args=(kind,),
                kwargs={"bell": lambda: root.after(0, root.bell)},
                daemon=True).start()

    roster = RosterScout(scout, lambda snap: root.after(0, render, snap))

    # Lobby-watcher shared state. last_lobby_teams is kept even after
    # the lobby disappears (game started) so the client-API route can
    # cross-reference team split from it.
    last_roster_key = [None]
    was_in_lobby = [False]
    last_lobby_teams = [None]
    scan_gate = ScanGate()
    manual_requested = threading.Event()
    wake_watch = threading.Event()
    last_scan_summary = [None]
    # Feed snapshot time (epoch) from the last scan: drives the
    # "feed Ns old" indicator and idle poll alignment.
    last_feed_observed_at = [None]
    feed_scheduler = FeedPollScheduler()

    def refresh_scan_status():
        scan_status.set(scan_status_line(
            scanning_var.get(), last_scan_summary[0],
            format_feed_age(last_feed_observed_at[0])))

    def note_scan(summary):
        last_scan_summary[0] = summary
        root.after(0, refresh_scan_status)

    def feed_age_ticker():
        # Keep the age counting up between polls (idle polls may now
        # be ~a refresh cycle apart). Cheap: one label update/sec.
        refresh_scan_status()
        root.after(1000, feed_age_ticker)

    root.after(1000, feed_age_ticker)

    def set_scanning(on, status_text=None):
        scanning_var.set(on)
        scout.config["scanning"] = on
        scout.save()   # persist across restarts
        label, bg, fg = scanning_button_state(on)
        toggle_button.configure(text=label, bg=bg, fg=fg,
                                activebackground=bg, activeforeground=fg)
        refresh_scan_status()
        if status_text:
            status.set(status_text)
        wake_watch.set()   # ON resumes immediately; OFF stops the loop

    def toggle_scanning():
        on = not scanning_var.get()
        set_scanning(on, "Automatic Scanning ON — polling lobby feed every "
                     f"{LOBBY_POLL_SECONDS}s. It turns itself off "
                     "when your game starts." if on else
                     "Automatic Scanning OFF — no auto-polling. "
                     "🔍 Scan lobby now still works one-shot.")

    toggle_button.configure(command=toggle_scanning)

    # manual entry
    manual = tk.Frame(root); manual.pack(fill="x", padx=8, pady=6)
    tk.Label(manual, text="Manual names (one per line; blank line = other team):").pack(anchor="w")
    entry = tk.Text(manual, height=4); entry.pack(fill="x")

    def clear_roster(auto=False):
        # Clean slate display only: cache/ban list/config/history
        # untouched. Manual clear forgets the lobby key so the next
        # poll/scan repopulates even if the roster hasn't changed.
        # Auto-clear (game started) KEEPS the key, so a lobby still
        # briefly listed in the feed doesn't repopulate the roster.
        roster.clear()
        entry.delete("1.0", "end")
        if not auto:
            last_roster_key[0] = None
        last_scan_feedback[0] = None
        roster_source[0] = "none"
        roster_displayed[0] = False
        alert_tracker.reset()
        verdict_var.set("No roster yet — turn Scanning on and join a "
                        "public Direct Strike lobby, or 👁 Watch my screen.")
        score_var.set("")
        set_swap("")
        status.set("Game started — roster cleared." if auto
                   else clear_status_text(scanning_var.get()))

    clear_button.configure(command=clear_roster)

    def manual_lookup():
        blocks = [b.strip() for b in entry.get("1.0", "end").split("\n\n") if b.strip()]
        teams = {}
        for i, block in enumerate(blocks[:2]):
            names = [ln.strip() for ln in block.splitlines() if ln.strip()]
            teams["Your team" if i == 0 else "Opponents"] = names
        if teams:
            # Manual roster replaces the lobby view; forget the lobby
            # key so the watcher/manual scan restores the lobby split.
            last_roster_key[0] = None
            last_scan_feedback[0] = None
            roster_source[0] = "manual"
            status.set("Looking up…"); roster.set_roster(teams)

    def client_api_lookup():
        try:
            players = fetch_client_game_players()
        except Exception as e:
            messagebox.showinfo("Client API", f"No game detected ({e}).\n"
                                "The client API only works once a match has loaded.")
            return
        if not players:
            messagebox.showinfo("Client API", "No players reported — not in a game yet.")
            return
        # /game gives names only, no teams. Cross-reference the last
        # lobby roster for the split; without one, render explicitly
        # as teams-unknown. (Previously names were dumped into the
        # manual box as one block, which rendered everyone as
        # "Your team" with a bogus verdict.)
        teams = client_api_teams(players, last_lobby_teams[0],
                                 battletag_var.get().strip())
        last_roster_key[0] = None   # Scan/watch restores lobby split
        last_scan_feedback[0] = None
        roster_source[0] = "client"
        if TEAMS_UNKNOWN_LABEL in teams and len(teams) == 1:
            status.set("In game (client API) — teams unknown, no lobby "
                       "roster to cross-reference. 🔍 Scan lobby now "
                       "restores the lobby split.")
        elif TEAMS_UNKNOWN_LABEL in teams:
            status.set("In game (client API) — teams from last lobby "
                       "roster; some players unmatched.")
        else:
            status.set("In game (client API) — teams from last lobby "
                       "roster.")
        roster.set_roster(teams)

    def ocr_lookup():
        try:
            # One-shot scan OCRs each team box separately (box
            # identity = team assignment); full frame = header parse.
            texts = ocr_screen(scout.config["ocr_regions"])
        except Exception as e:
            messagebox.showinfo("OCR", "OCR unavailable. Install Pillow + pytesseract "
                                f"and the Tesseract binary (see README).\n\n{e}")
            return
        box_mode = normalize_ocr_regions(
            scout.config["ocr_regions"]) is not None
        if box_mode:
            teams = teams_from_box_texts(texts)
            names = [n for t in teams for n in t]
        else:
            names = extract_names_from_ocr(texts[0])
            teams = extract_teams_from_ocr(texts[0])
        if not names:
            messagebox.showinfo("OCR", "No candidate names found on screen.")
            return
        entry.delete("1.0", "end")
        if teams and any(teams):
            self_name = strip_clan(battletag_var.get()).lower()
            if any(strip_clan(n).lower() == self_name for n in teams[1]) \
                    and not any(strip_clan(n).lower() == self_name
                                for n in teams[0]):
                teams = [teams[1], teams[0]]
            entry.insert("1.0", "\n".join(teams[0]) +
                         ("\n\n" + "\n".join(teams[1])
                          if teams[1] else ""))
        else:
            entry.insert("1.0", "\n".join(names))
        screen_status.set(f"📷 OCR found {len(names)} candidate names — "
                          "review in the manual box, then Look up.")
        status.set(f"OCR found {len(names)} candidate names — review, then Look up.")

    screen_scan_button.configure(command=ocr_lookup)
    btns = tk.Frame(root); btns.pack(fill="x", padx=8, pady=4)
    tk.Button(btns, text="Look up manual names", command=manual_lookup).pack(side="left")
    tk.Button(btns, text="In-game players (client API)", command=client_api_lookup).pack(side="left", padx=6)

    # ---- ban list: mark/unmark from roster, manual add, management dialog
    def toggle_ban(raw, p):
        if scout.banlist.is_banned(raw, p.get("id")):
            scout.banlist.remove(raw, p.get("id"))
            status.set(f"Removed {strip_clan(raw)} from ban list.")
        else:
            scout.banlist.add(raw, p.get("id"), p.get("name"))
            status.set(f"⛔ {strip_clan(p.get('name') or raw)} added to ban list.")
        roster.renotify()

    def toggle_ban_selected():
        sel = tree.selection()
        if sel and sel[0] in row_players:
            toggle_ban(*row_players[sel[0]])
        else:
            status.set("Select a player row first, then mark/unmark.")

    def open_ban_dialog():
        dlg = tk.Toplevel(root)
        dlg.title("Ban list")
        dlg.geometry("380x360")
        dlg.attributes("-topmost", True)
        tk.Label(dlg, text="Banned players (flagged ⛔ in every lobby):",
                 anchor="w").pack(fill="x", padx=8, pady=6)
        listbox = tk.Listbox(dlg, height=10)
        listbox.pack(fill="both", expand=True, padx=8)
        shown = []

        def refresh_list():
            shown.clear()
            shown.extend(scout.banlist.list_entries())
            listbox.delete(0, "end")
            for e in shown:
                label = e.get("name") or e["key"]
                if e.get("id"):
                    label += f"  (ds-rating #{e['id']})"
                listbox.insert("end", label)
            if not shown:
                listbox.insert("end", "(nobody banned yet)")

        add_row = tk.Frame(dlg); add_row.pack(fill="x", padx=8, pady=6)
        add_var = tk.StringVar()
        tk.Entry(add_row, textvariable=add_var, width=24).pack(side="left")

        def add_manual():
            name = add_var.get().strip()
            if not name:
                return
            scout.banlist.add(name)
            add_var.set("")
            refresh_list()
            roster.renotify()
            status.set(f"⛔ {strip_clan(name)} added to ban list.")

        tk.Button(add_row, text="Add name to ban list",
                  command=add_manual).pack(side="left", padx=6)
        dlg.bind("<Return>", lambda _e: add_manual())

        def remove_selected():
            sel = listbox.curselection()
            if sel and sel[0] < len(shown):
                scout.banlist.remove(entry=shown[sel[0]])
                refresh_list()
                roster.renotify()

        btn_row = tk.Frame(dlg); btn_row.pack(fill="x", padx=8, pady=6)
        tk.Button(btn_row, text="Remove selected",
                  command=remove_selected).pack(side="left")
        tk.Button(btn_row, text="Close", command=dlg.destroy).pack(side="left", padx=6)
        refresh_list()

    ban_btns = tk.Frame(root); ban_btns.pack(fill="x", padx=8, pady=2)
    tk.Button(ban_btns, text="⛔ Mark/unmark selected player as bad",
              command=toggle_ban_selected).pack(side="left")
    tk.Button(ban_btns, text="Ban list…",
              command=open_ban_dialog).pack(side="left", padx=6)

    def toggle_sound():
        on = not sound_var.get()
        sound_var.set(on)
        scout.config["sound_enabled"] = on
        scout.save()
        sound_button.configure(text="🔊 Sound: ON" if on else "🔇 Sound: OFF")
        status.set("Sound alerts ON — beep on banned player / "
                   "red teammate arrival." if on else "Sound alerts OFF.")

    sound_button = tk.Button(
        ban_btns,
        text="🔊 Sound: ON" if sound_var.get() else "🔇 Sound: OFF",
        command=toggle_sound)
    sound_button.pack(side="left", padx=6)

    def toggle_autoclear():
        on = not autoclear_var.get()
        autoclear_var.set(on)
        scout.config["auto_clear"] = on
        scout.save()
        autoclear_button.configure(
            text="🧹 Auto-clear: ON" if on else "🧹 Auto-clear: OFF")
        status.set("Auto-clear ON — lobby roster clears when the game "
                   "starts." if on else "Auto-clear OFF.")

    autoclear_button = tk.Button(
        ban_btns,
        text="🧹 Auto-clear: ON" if autoclear_var.get()
        else "🧹 Auto-clear: OFF",
        command=toggle_autoclear)
    autoclear_button.pack(side="left")

    def toggle_autooff():
        on = not autooff_var.get()
        autooff_var.set(on)
        scout.config["auto_off_on_game_start"] = on
        scout.save()
        autooff_button.configure(
            text="⏹ Auto-off in game: ON" if on
            else "⏹ Auto-off in game: OFF")
        status.set("Auto-off ON — scanning/watch stop when your game "
                   "starts (kind to the APIs)." if on else
                   "Auto-off OFF — scanning keeps polling during games.")

    autooff_button = tk.Button(
        ban_btns,
        text="⏹ Auto-off in game: ON" if autooff_var.get()
        else "⏹ Auto-off in game: OFF",
        command=toggle_autooff)
    autooff_button.pack(side="left", padx=6)

    def on_right_click(event):
        iid = tree.identify_row(event.y)
        if not iid or iid not in row_players:
            return
        tree.selection_set(iid)
        raw, p = row_players[iid]
        menu = tk.Menu(root, tearoff=0)
        if scout.banlist.is_banned(raw, p.get("id")):
            menu.add_command(label="Remove from ban list",
                             command=lambda: toggle_ban(raw, p))
        else:
            menu.add_command(label="⛔ Mark as bad (ban list)",
                             command=lambda: toggle_ban(raw, p))
        menu.add_command(label="Ban list…", command=open_ban_dialog)
        menu.tk_popup(event.x_root, event.y_root)
    tree.bind("<Button-3>", on_right_click)

    def on_select(_event):
        # Section header/divider rows are not players: never selectable,
        # so ban/unmark and double-click can only act on player rows.
        sel = [iid for iid in tree.selection() if iid in row_players]
        if len(sel) != len(tree.selection()):
            tree.selection_set(sel)
    tree.bind("<<TreeviewSelect>>", on_select)

    def on_double_click(_event):
        sel = tree.selection()
        if not sel or sel[0] not in row_players:
            return
        raw, p = row_players[sel[0]]
        cands = p.get("candidates") or []
        if len(cands) < 2:
            return
        listing = "\n".join(
            f"{i+1}. {c['name']}  rating={c['rating']} games={c['games']} "
            f"region={c['region']} last={c['played_last']}"
            for i, c in enumerate(cands))
        choice = simpledialog.askinteger(
            "Pick player", f"Which '{raw}'?\n\n{listing}\n\nEnter number:",
            minvalue=1, maxvalue=len(cands))
        if choice:
            scout.remember_pick(raw, cands[choice - 1]["id"])
            status.set(f"Remembered pick for {raw}. Re-running lookup…")
            roster.refresh(raw)
    tree.bind("<Double-1>", on_double_click)

    # lobby watcher: poll every 2s, back off on feed errors. Every roster
    # change goes to the RosterScout, which only looks up NEW names - so
    # players are pre-warmed as they join, not when the lobby fills.
    # The manual "Scan lobby now" button runs through this same thread:
    # it wakes the watcher for an immediate one-shot scan (works with
    # scanning OFF) and the poll timer restarts from that scan.

    def manual_scan():
        if not scan_gate.try_acquire():
            status.set("Scan already running…")
            return
        scan_button.configure(state="disabled", text="🔍 Scanning…")
        status.set("Scanning lobby feed…")
        manual_requested.set()
        wake_watch.set()

    scan_button.configure(command=manual_scan)
    root.bind("<F5>", lambda _e: manual_scan())
    root.bind("<Control-r>", lambda _e: manual_scan())

    def run_scan(manual):
        """One lobby-feed scan. Returns True, or the exception on error."""
        try:
            tag = battletag_var.get().strip()
            if tag and tag != scout.config.get("battletag"):
                scout.config["battletag"] = tag
                scout.save()
            result = scan_lobby_once(
                scout.config["battletag"],
                scout.config.get("region_id", 1))
            last_feed_observed_at[0] = result.get("feed_observed_at")
            feed_scheduler.observe(last_feed_observed_at[0])
            when = time.strftime("%I:%M:%S %p").lstrip("0")
            note_scan(f"last scan {when} — lobby found "
                      f"({result['player_count']} players)"
                      if result["found"] else
                      f"last scan {when} — no lobby")
            if feed_should_yield_to_watch(
                    screen_watch["on"], screen_watch["has_roster"]):
                # Watch roster is instant; the laggy feed must not
                # overwrite it. Feed age/status above still updated.
                if result["found"]:
                    last_lobby_teams[0] = result["named_teams"]
                    was_in_lobby[0] = True
                return True
            if result["found"]:
                named = result["named_teams"]
                last_lobby_teams[0] = named
                changed = result["roster_key"] != last_roster_key[0]
                last_roster_key[0] = result["roster_key"]
                # History session: feed lobby id when present, else a
                # fresh session on entering a lobby. Recorded every
                # scan; PlayerHistory dedupes per session, so players
                # joining later count once and polls never recount.
                if result.get("lobby_id"):
                    session = f"lobby:{result['lobby_id']}"
                elif not was_in_lobby[0] or not current_session[0]:
                    session = f"session:{int(time.time())}"
                else:
                    session = current_session[0]
                if session != current_session[0]:
                    alert_tracker.reset()   # new lobby, alerts re-arm
                current_session[0] = session
                scout.history.record_lobby(
                    named, session, scout.config["battletag"])
                if manual or changed:
                    roster_source[0] = "lobby"
                was_in_lobby[0] = True
                if manual:
                    # Force the roster refresh even if unchanged (this
                    # is also the way back from client-API/manual
                    # views); RosterScout only looks up new names and
                    # the ds-rating cache is not busted.
                    keys = frozenset(
                        strip_clan(item[0] if isinstance(item, (tuple, list))
                                   else item).lower()
                        for items in named.values() for item in items)
                    last_scan_feedback[0] = (
                        keys, scan_status_text(result,
                                               scout.config["battletag"]))
                    roster.set_roster(named)
                    root.after(0, status.set, last_scan_feedback[0][1])
                elif changed:
                    root.after(0, status.set,
                               f"Lobby found ({result['map_name']}, "
                               f"{result['seats_taken']}/"
                               f"{result['seats_capacity']}) — looking up…")
                    roster.set_roster(named)
            else:
                last_roster_key[0] = None
                if manual:
                    last_scan_feedback[0] = None
                    root.after(0, status.set,
                               scan_status_text(result,
                                                scout.config["battletag"]))
                elif was_in_lobby[0]:
                    root.after(0, status.set,
                               "No public lobby with your BattleTag right now. "
                               "Join a Direct Strike lobby… " +
                               time.strftime("%H:%M:%S"))
                was_in_lobby[0] = False
            return True
        except Exception as e:
            when = time.strftime("%I:%M:%S %p").lstrip("0")
            note_scan(f"last scan {when} — feed error")
            if manual:
                root.after(0, status.set,
                           f"Scanned {when} — lobby feed error: {e}")
            return e

    def watch():
        delay = LOBBY_POLL_SECONDS
        while True:
            manual = manual_requested.is_set()
            if not should_scan(scanning_var.get(), manual):
                wake_watch.wait(0.5)
                wake_watch.clear()
                continue
            if manual:
                manual_requested.clear()
            outcome = run_scan(manual)
            if outcome is True:
                # In a lobby: normal 2s cadence. Idle: align to
                # sc2arcade's refresh cycle (feed content cannot
                # change between their snapshots). Manual scans wake
                # this sleep immediately either way.
                delay = feed_scheduler.next_delay(
                    time.time(), in_lobby=was_in_lobby[0])
            else:
                delay = min(LOBBY_POLL_MAX_SECONDS, delay * 2)
                if not manual:
                    root.after(0, status.set,
                               f"Lobby feed error: {outcome} "
                               f"(retrying in {delay:.0f}s)")
            if manual:
                scan_gate.release()
                root.after(0, lambda: scan_button.configure(
                    state="normal", text="🔍 Scan lobby now (F5)"))
            # Interruptible sleep: a manual scan wakes us immediately,
            # and the next auto-poll is a full interval after it.
            wake_watch.wait(delay)
            wake_watch.clear()

    # ---- persistent screen watch (worker thread; GUI via after) ----
    screen_watch = {"on": False, "stop": threading.Event(),
                    "has_roster": False, "applied_key": None,
                    "session": None, "last_action": None,
                    "guard": create_watch_guard()}

    def apply_watch_decision(decision):
        when = time.strftime("%H:%M:%S")
        if decision["action"] == "apply":
            if not screen_watch["has_roster"]:
                screen_watch["session"] = f"watch:{int(time.time())}"
                alert_tracker.reset()
            screen_watch["has_roster"] = True
            screen_watch["applied_key"] = decision["key"]
            slot_race_by_name[0] = {
                normalize_ocr_name(slot["name"]): slot["race"]
                for slots in decision.get("slots") or []
                for slot in slots
                if slot["state"] == "player" and slot["race"]}
            full = len(decision["names"]) >= 6
            hop_history[0] = record_hop_history(
                hop_history[0],
                {"teams": decision["teams"], "live": True,
                 "full": full,
                 "state": "full — countdown/starting"
                 if full else "forming",
                 "verdict": verdict_var.get()})
            hop_history_var.set(
                "🧭 Lobby hops (last 8):\n" + "\n".join(
                    f"• {h['state']} · "
                    + ", ".join(strip_clan(n)
                                for t in h["teams"] for n in t)
                    for h in hop_history[0]))
            named = {"Your team": decision["teams"][0],
                     "Opponents": decision["teams"][1]}
            current_session[0] = screen_watch["session"]
            scout.history.record_lobby(
                named, screen_watch["session"],
                scout.config["battletag"])
            roster_source[0] = "watch"
            last_roster_key[0] = None
            last_scan_feedback[0] = None
            if root.focus_get() is not entry:
                entry.delete("1.0", "end")
                entry.insert("1.0", "\n".join(decision["teams"][0]) +
                             ("\n\n" + "\n".join(decision["teams"][1])
                              if decision["teams"][1] else ""))
            roster.set_roster(named)
            screen_status.set(
                f"👁 Watching — roster updated {when} "
                f"({len(decision['names'])} players). Fix OCR "
                "misreads in the manual box; watch keeps updating.")
        elif decision["action"] == "stale":
            remain = max(0, int(decision["clear_at"] - time.time()))
            screen_status.set(
                f"👁 Watching — lobby gone, keeping last roster "
                f"({len(decision['names'])} players) for review; "
                f"clears in ~{remain}s unless you enter a lobby.")
            stale_since = decision["stale_since"]

            def expire_stale():
                if screen_watch["guard"].get("stale_since") != \
                        stale_since:
                    return
                screen_watch["guard"] = create_watch_guard()
                screen_watch["has_roster"] = False
                screen_watch["applied_key"] = None
                screen_watch["session"] = None
                roster.clear()
                roster_source[0] = "none"
                screen_status.set(
                    "👁 Watching — stale roster cleared.")
            root.after(max(0, int(
                (decision["clear_at"] - time.time()) * 1000)),
                expire_stale)
        elif decision["action"] == "clear":
            screen_watch["has_roster"] = False
            screen_watch["applied_key"] = None
            screen_watch["session"] = None
            roster.clear()
            roster_source[0] = "none"
            screen_status.set(
                "👁 Watching — stale roster cleared.")
        elif decision["action"] == "no-lobby":
            self_absent = decision.get("reason") == "self-absent"
            if screen_watch["has_roster"]:
                screen_watch["has_roster"] = False
                screen_watch["applied_key"] = None
                screen_watch["session"] = None
                screen_status.set(
                    f"👁 Watching — read {len(decision['names'])} "
                    f"names at {when} but yours wasn't among them "
                    "(menu screen, someone else's lobby, or OCR "
                    "misread your name), so nothing was applied. "
                    "Keeping the last roster; the feed can take "
                    "over again." if self_absent else
                    f"👁 Watching — no lobby roster on screen {when} "
                    "(in game or menu?). Keeping the last roster; "
                    "the feed can take over again.")
            elif screen_watch["last_action"] != (
                    decision["action"], decision.get("reason")):
                screen_status.set(
                    f"👁 Watching — read {len(decision['names'])} "
                    "names but yours wasn't among them (menu "
                    "screen, someone else's lobby, or OCR misread "
                    "your name), so nothing was applied. The lobby "
                    "feed still works." if self_absent else
                    "👁 Watching — no lobby roster seen yet. Keep "
                    "the Direct Strike lobby visible on screen.")
        elif decision["action"] == "partial":
            if screen_watch["last_action"] != \
                    ("partial", decision.get("key")):
                screen_status.set(
                    f"👁 Watching — read {len(decision['names'])} "
                    f"names at {when}, but a team box has no EMPTY "
                    "slot for the missing player, so the read "
                    "looks incomplete. Re-checking before "
                    "applying a partial roster.")
            screen_watch["last_action"] = \
                ("partial", decision.get("key"))
            return
        elif decision["action"] == "hold":
            # Weaker read than the established roster: keep the
            # roster, re-OCR soon to confirm or refute.
            if screen_watch["last_action"] != \
                    ("hold", decision.get("pending_key")):
                screen_status.set(
                    f"👁 Watching — read "
                    f"{len(decision.get('read_names') or [])} names "
                    f"at {when}, fewer/different than the "
                    f"established {len(decision['names'])}-player "
                    "roster, so nothing was applied yet. "
                    "Re-checking to confirm before shrinking the "
                    "roster (OCR reads vary on a static lobby).")
            screen_watch["last_action"] = \
                ("hold", decision.get("pending_key"))
            return
        elif decision["action"] == "unusable" \
                and screen_watch["last_action"] != (
                    decision["action"], decision.get("reason")):
            screen_status.set(
                f"👁 Watching — read {len(decision['names'])} names "
                + ("but a team block had more than 3 names "
                   "(menu/settings text read as players, or a "
                   "missed team split), so nothing was applied. "
                   "The lobby feed still works. "
                   if decision.get("reason") == "oversized" else
                   "but couldn't place the teams safely; nothing "
                   "applied. ")
                + "Keep the whole lobby roster visible.")
        screen_watch["last_action"] = (decision["action"],
                                       decision.get("reason"))

    def stop_screen_watch(reason="manual", message=None):
        if not screen_watch["on"]:
            return
        screen_watch["stop"].set()
        screen_watch["on"] = False
        screen_watch["has_roster"] = False
        screen_watch["applied_key"] = None
        screen_watch["guard"] = create_watch_guard()
        screen_watch_button.configure(
            text="👁 Watch my screen", bg="#6e7781",
            activebackground="#6e7781")
        screen_scan_button.configure(state="normal")
        screen_status.set(message or "👁 Watch stopped.")

    def screen_watch_loop():
        stop = screen_watch["stop"]
        last_signatures = None
        box_texts = [None, None]
        last_ocr_at = 0.0
        errors = 0
        while not stop.is_set():
            try:
                # Per-box signatures + OCR: chrome outside the team
                # panels can't trigger or pollute a read. Only the
                # box(es) whose pixels changed re-OCR (a team switch
                # changes both); cached text reuses for the other.
                # Regions read per iteration so a box change applies
                # to a running watch (signature mismatch re-OCRs).
                regions = normalize_ocr_regions(
                    scout.config["ocr_regions"])
                boxes = regions or [None]  # None entry = full frame
                img = grab_screen_image()
                crops = [crop_image_to_region(img, b) for b in boxes]
                signatures = [image_signature(c) for c in crops]
                now = time.time()
                guard_pending = screen_watch["guard"]["pending_count"] > 0
                force_seconds = (WATCH_PENDING_FORCE_OCR_SECONDS
                                 if guard_pending
                                 else WATCH_FORCE_OCR_SECONDS)
                forced = now - last_ocr_at >= force_seconds
                changed = signatures_changed(signatures, last_signatures)
                if forced or any(changed):
                    texts = list(box_texts)
                    for i, crop in enumerate(crops):
                        if forced or changed[i] or texts[i] is None:
                            texts[i] = (ocr_box_slots(img, boxes[i])
                                        if boxes[i] else
                                        ocr_image(crop))
                    box_texts = texts
                    last_signatures = signatures
                    last_ocr_at = time.time()
                    errors = 0
                    if regions:
                        decision = watch_roster_decision(
                            screen_watch["applied_key"],
                            teams_from_box_texts(texts),
                            strip_clan(battletag_var.get()),
                            box_teams=True,
                            occupancy=box_occupancy_from_texts(texts),
                            slot_teams=slots_from_box_texts(texts))
                    else:
                        decision = watch_roster_decision(
                            screen_watch["applied_key"],
                            _extract_ocr_teams(texts[0]),
                            strip_clan(battletag_var.get()))
                    decision = guard_watch_decision(
                        screen_watch["guard"], decision)
                    if ocr_debug_var.get():
                        debug_text = (
                            f"boxes: {regions}\n"
                            f"decision: {decision['action']}"
                            f" ({decision.get('reason')})\n"
                            + "\n".join(
                                f"--- box {i + 1} raw ---\n{t}"
                                for i, t in enumerate(texts)
                                if t is not None))
                        root.after(0, ocr_debug_text.set,
                                   debug_text[:2000])
                    if not stop.is_set():
                        root.after(0, apply_watch_decision, decision)
            except Exception as e:
                errors += 1
                if errors >= 3:
                    root.after(0, lambda e=e: stop_screen_watch(
                        "error",
                        f"👁 Watch stopped — screen OCR failed 3 "
                        f"times ({e}). Install Pillow + pytesseract "
                        "+ Tesseract (see README); manual names and "
                        "the lobby feed still work."))
                    return
            stop.wait(WATCH_FRAME_INTERVAL_SECONDS)

    def set_ocr_regions(regions, message):
        scout.config["ocr_regions"] = normalize_ocr_regions(regions)
        scout.save()
        ocr_region_var.set(
            "🎯 " + ocr_regions_label(scout.config["ocr_regions"]))
        screen_status.set(message)

    def open_ocr_region_selector():
        """Adjust the two team OCR boxes over a screenshot preview.
        Defaults already fit a normal full-screen lobby — override
        only for a different layout. Scout window hides for the grab."""
        try:
            import PIL.ImageGrab  # noqa: F401  (optional dep check)
        except Exception as e:
            messagebox.showinfo(
                "OCR boxes",
                "Setting the OCR boxes needs Pillow (see README). "
                f"The default team boxes still apply.\n\n{e}")
            return
        screen_status.set(
            "🎯 Capturing your screen for the OCR-box preview — "
            "keep the StarCraft II lobby visible…")
        root.withdraw()
        root.update_idletasks()

        def capture_and_show():
            try:
                img = grab_screen_image()
            except Exception as e:
                root.deiconify()
                screen_status.set(
                    f"🎯 Screen capture failed ({e}). Keeping " +
                    ocr_regions_label(
                        scout.config["ocr_regions"]).lower() + ".")
                return
            root.deiconify()
            show_region_preview(img)

        root.after(350, capture_and_show)

    def show_region_preview(img):
        import io
        win = tk.Toplevel(root)
        win.title("Set OCR boxes — one per team panel")
        win.attributes("-topmost", True)
        tk.Label(
            win, wraplength=760, justify="left",
            text="Two boxes, one per team panel — which box a name "
                 "is in decides its team. Drag a box to move it, "
                 "drag its bottom-right corner to resize, drag "
                 "elsewhere to redraw the nearer box. Defaults fit "
                 "a normal full-screen lobby. Saved as frame "
                 "fractions in config.json.").pack(
                     fill="x", padx=8, pady=6)
        scale = min(1.0, 1100 / img.width, 640 / img.height)
        pw = max(1, int(img.width * scale))
        ph = max(1, int(img.height * scale))
        preview = img.convert("RGB").resize((pw, ph))
        buf = io.BytesIO()
        preview.save(buf, format="PPM")
        photo = tk.PhotoImage(data=buf.getvalue())
        canvas = tk.Canvas(win, width=pw, height=ph,
                           highlightthickness=1, cursor="crosshair")
        canvas.pack(padx=8, pady=4)
        canvas.create_image(0, 0, anchor="nw", image=photo)
        canvas.photo = photo
        state = {"drag": None, "items": []}

        def current():
            return (normalize_ocr_regions(scout.config["ocr_regions"])
                    or [dict(r) for r in DEFAULT_OCR_REGIONS])

        def draw_boxes(regions):
            for item in state["items"]:
                canvas.delete(item)
            state["items"] = []
            rs = normalize_ocr_regions(regions)
            if not rs:
                return
            for i, r in enumerate(rs):
                state["items"].append(canvas.create_rectangle(
                    r["x"] * pw, r["y"] * ph,
                    (r["x"] + r["w"]) * pw, (r["y"] + r["h"]) * ph,
                    outline="#4da3ff", width=2))
                state["items"].append(canvas.create_text(
                    r["x"] * pw + 4, r["y"] * ph + 4, anchor="nw",
                    text=f"Team {i + 1}", fill="#ffd75e",
                    font=("Segoe UI", 10, "bold")))

        draw_boxes(scout.config["ocr_regions"])

        def fraction(event):
            return {"x": event.x / max(1, pw),
                    "y": event.y / max(1, ph)}

        def on_press(event):
            at = fraction(event)
            regions = current()
            index = next((i for i, r in enumerate(regions)
                          if r["x"] <= at["x"] <= r["x"] + r["w"]
                          and r["y"] <= at["y"] <= r["y"] + r["h"]),
                         None)
            mode = "move"
            if index is None:
                index = 0 if at["y"] < 0.36 else 1
                mode = "draw"
            else:
                r = regions[index]
                if (abs(at["x"] - (r["x"] + r["w"])) < 0.035
                        and abs(at["y"] - (r["y"] + r["h"])) < 0.05):
                    mode = "resize"
            state["drag"] = {"index": index, "mode": mode,
                             "start": at,
                             "orig": dict(regions[index])}

        def drag_region(at):
            d = state["drag"]
            o = d["orig"]
            if d["mode"] == "draw":
                return ocr_region_from_drag(d["start"], at)
            if d["mode"] == "resize":
                return normalize_ocr_region({
                    "x": o["x"], "y": o["y"],
                    "w": max(OCR_REGION_MIN, at["x"] - o["x"]),
                    "h": max(OCR_REGION_MIN, at["y"] - o["y"])})
            return normalize_ocr_region({
                "x": o["x"] + at["x"] - d["start"]["x"],
                "y": o["y"] + at["y"] - d["start"]["y"],
                "w": o["w"], "h": o["h"]})

        def on_drag(event):
            if state["drag"]:
                regions = current()
                regions[state["drag"]["index"]] = drag_region(
                    fraction(event))
                draw_boxes(regions)

        def on_release(event):
            if not state["drag"]:
                return
            at = fraction(event)
            region = drag_region(at)
            too_small = (state["drag"]["mode"] == "draw" and
                         (abs(at["x"] - state["drag"]["start"]["x"])
                          < OCR_REGION_MIN
                          or abs(at["y"] - state["drag"]["start"]["y"])
                          < OCR_REGION_MIN))
            index = state["drag"]["index"]
            state["drag"] = None
            if region and not too_small:
                regions = current()
                regions[index] = region
                set_ocr_regions(
                    regions,
                    f"🎯 Team {index + 1} OCR box saved — " +
                    ocr_regions_label(regions) + ".")
                draw_boxes(regions)
            else:
                draw_boxes(scout.config["ocr_regions"])
                screen_status.set(
                    "🎯 That drag was too small to be a box — "
                    "keeping " + ocr_regions_label(
                        scout.config["ocr_regions"]).lower() + ".")

        canvas.bind("<ButtonPress-1>", on_press)
        canvas.bind("<B1-Motion>", on_drag)
        canvas.bind("<ButtonRelease-1>", on_release)
        btns = tk.Frame(win)
        btns.pack(fill="x", padx=8, pady=6)
        tk.Button(
            btns, text="Use default team boxes",
            command=lambda: (set_ocr_regions(
                [dict(r) for r in DEFAULT_OCR_REGIONS],
                "🎯 Using the default team boxes."),
                draw_boxes(DEFAULT_OCR_REGIONS))).pack(side="left")
        tk.Button(
            btns, text="Use full frame",
            command=lambda: (set_ocr_regions(
                None,
                "🎯 OCR boxes off — full frame. Menu/settings text "
                "can read as players; the default team boxes are "
                "safer."),
                draw_boxes(None))).pack(side="left", padx=6)
        tk.Button(btns, text="Done", font=("Segoe UI", 10, "bold"),
                  command=win.destroy).pack(side="right")

    ocr_region_set_button.configure(command=open_ocr_region_selector)
    ocr_region_reset_button.configure(
        command=lambda: set_ocr_regions(
            [dict(r) for r in DEFAULT_OCR_REGIONS],
            "🎯 OCR boxes reset to the default team boxes."))

    def toggle_screen_watch():
        if screen_watch["on"]:
            stop_screen_watch("manual")
            return
        try:
            import PIL.ImageGrab  # noqa: F401  (optional dep check)
            import pytesseract    # noqa: F401
        except Exception as e:
            messagebox.showinfo(
                "Screen watch",
                "Screen watch needs Pillow + pytesseract + the "
                f"Tesseract binary (see README).\n\n{e}")
            return
        screen_watch["stop"] = threading.Event()
        screen_watch["on"] = True
        screen_watch["has_roster"] = False
        screen_watch["applied_key"] = None
        screen_watch["last_action"] = None
        screen_watch["guard"] = create_watch_guard()
        screen_watch_button.configure(
            text="⏹ Stop watching my screen", bg="#1a7f37",
            activebackground="#1a7f37")
        screen_scan_button.configure(state="disabled")
        screen_status.set(
            "👁 Watching your screen — keep the StarCraft II lobby "
            "visible; roster updates as players join/leave. OCR "
            "runs locally; frames are never uploaded. " +
            ocr_regions_label(scout.config["ocr_regions"]) +
            " (🎯 Set OCR boxes to adjust).")
        threading.Thread(target=screen_watch_loop, daemon=True).start()

    screen_watch_button.configure(command=toggle_screen_watch)

    def auto_off_on_game_start():
        was_watching = screen_watch["on"]
        if was_watching:
            stop_screen_watch(
                "game-start",
                "👁 Game started — screen watch stopped. Click "
                "👁 Watch my screen next lobby to re-arm.")
        if autoclear_var.get():
            clear_roster(auto=True)
        set_scanning(
            False,
            "🎮 Game started — scanning"
            + (" and screen watch" if was_watching else "")
            + " turned OFF to be kind to the APIs. Turn ● Automatic Scanning "
              "back on next lobby.")
        was_in_lobby[0] = False

    def game_start_watch():
        # Game-start detector: poll the client API at low frequency,
        # only while an automatically maintained roster is displayed
        # and a scanner is running. SC2 not running / not in game =
        # connection error or empty players, ignored silently.
        while True:
            time.sleep(CLIENT_API_POLL_SECONDS)
            if not (roster_displayed[0]
                    and roster_source[0] in ("lobby", "watch")
                    and (scanning_var.get() or screen_watch["on"])
                    and (autoclear_var.get() or autooff_var.get())):
                continue
            try:
                players = fetch_client_game_players(timeout=1)
            except Exception:
                continue
            if should_stop_on_game_start(
                    autooff_var.get(), scanning_var.get(),
                    screen_watch["on"], roster_source[0],
                    roster_displayed[0], players):
                root.after(0, auto_off_on_game_start)
            elif should_auto_clear(
                    autoclear_var.get(), scanning_var.get(),
                    roster_source[0], roster_displayed[0], players):
                was_in_lobby[0] = False
                root.after(0, lambda: clear_roster(auto=True))

    threading.Thread(target=game_start_watch, daemon=True).start()
    threading.Thread(target=watch, daemon=True).start()
    root.mainloop()


if __name__ == "__main__":
    main()
