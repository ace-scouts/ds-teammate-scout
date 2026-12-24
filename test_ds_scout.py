#!/usr/bin/env python3
"""Offline tests + optional live checks:  python test_ds_scout.py [--live]"""
import sys
import ds_scout as ds

# --- profile parsing (fixture shaped like a real ds-rating profile) ---
FIXTURE = """
<html><body><h1>&lt;CLAN&gt; You</h1>
<div>Rating 6109 #89</div><div>Games 2019 Winrate 72.2%</div>
<table>Recent games date rating mode commander duration
<tr><td>2026-12-21 06:58:50</td><td>+15</td><td>3v3 standard</td><td>protoss</td></tr>
<tr><td>2026-12-21 06:41:57</td><td>+11</td><td>3v3 standard</td><td>protoss</td></tr>
<tr><td>2026-12-16 01:13:17</td><td>+0</td><td>3v3 standard</td><td>protoss</td></tr></table>
Commanders stats commander games winrate apm tier gas duration
protoss 2019 72.2% 9 3.0 1.8 18 min
other region na average apm 9.1</body></html>
"""
p = ds.parse_profile_html(FIXTURE)
assert p["rating"] == 6109 and p["position"] == "#89", p
assert p["games"] == 2019 and p["winrate"] == "72.2%", p
assert p["main_commander"] == "protoss", p
assert p["recent_changes"] == [15, 11, 0], p
assert p["region"] == "na", p

# --- recent win% from game history (/player/{id}/games fixture) ---
# Rows: date, rating-after, signed change. '...' = not yet rated (skipped).
# '+0' is a win, '-0' is a loss (sign preserved on ds-rating).
GAMES_FIXTURE = """
<html><body><h1>Recent games of &lt;CLAN&gt; You</h1>
<table>date rating mode commander apm tier gas duration
<tr><td>2026-12-22 02:42:30</td><td>...</td><td>...</td><td>3v3 standard</td></tr>
<tr><td>2026-12-21 06:58:50</td><td>6109</td><td>+15</td><td>3v3 standard</td></tr>
<tr><td>2026-12-21 06:41:57</td><td>6094</td><td>+11</td><td>3v3 standard</td></tr>
<tr><td>2026-12-21 04:11:46</td><td>6083</td><td>+34</td><td>3v3 standard</td></tr>
<tr><td>2026-12-16 01:13:17</td><td>6049</td><td>+0</td><td>3v3 standard</td></tr>
<tr><td>2026-11-18 07:13:35</td><td>6015</td><td>-90</td><td>3v3 standard</td></tr>
<tr><td>2026-11-15 06:56:50</td><td>6060</td><td>-0</td><td>3v3 standard</td></tr>
</table></body></html>
"""
g = ds.parse_games_html(GAMES_FIXTURE)
assert g == {"recent_wins": 4, "recent_games": 6, "recent_win_pct": 67}, g
# sample capped at RECENT_WIN_SAMPLE, newest first
many = ["+1"] * 15 + ["-1"] * 15
s = ds.recent_win_stats(many)
assert s == {"recent_wins": 15, "recent_games": 20, "recent_win_pct": 75}, s
assert ds.recent_win_stats(["...", "..."]) is None
# cold-streak flag
cold = {"found": True, "rating": 3000, "games": 500, "winrate": "50%",
        "recent_games": 20, "recent_wins": 4, "recent_win_pct": 20}
assert "⚠ cold streak" in ds.player_flags(cold)
hot = dict(cold, recent_wins=17, recent_win_pct=85)
assert "⚠ cold streak" not in ds.player_flags(hot)

# --- candidate ranking: NA exact beats EU exact ---
cands = [
    {"id": "1", "name": "GeneralXTank", "region": "eu", "rating": None, "games": 1},
    {"id": "2", "name": "<NEWB4> GeneralXTank", "region": "na", "rating": 5000, "games": 9000},
]
assert ds.rank_candidates(cands, "GeneralXTank")[0]["id"] == "2"

# --- lobby finding / teams (fixture shaped like sc2arcade API) ---
# Feed tag is You#1234; Battle.net tag You#5678 must still match via
# name-part fallback, but an exact match elsewhere wins over a fallback.
lobby = {"regionId": 1, "map": {"name": "Direct Strike"},
         "seats": {"taken": 6, "capacity": 6},
         "roster": {"slots": [
             {"slot": 1, "team": 1, "kind": "human", "player": {"name": "You#1234", "handle": "1-S2-1-123456"}},
             {"slot": 2, "team": 1, "kind": "human", "player": {"name": "Weakling#123", "handle": "1-S2-1-111"}},
             {"slot": 3, "team": 1, "kind": "open"},
             {"slot": 4, "team": 2, "kind": "human", "player": {"name": "StrongFoe#999", "handle": "1-S2-2-222"}},
         ]}}
assert ds.DEFAULT_BATTLETAG == "YourName#1234"
assert ds.find_my_lobby([lobby], "You#1234") is lobby
assert ds.find_my_lobby([lobby], "You#5678") is lobby  # name-part fallback
assert ds.find_my_lobby([lobby], "Nobody#1") is None
assert ds.lobby_teams(lobby) == {1: ["You#1234", "Weakling#123"], 2: ["StrongFoe#999"]}
other_you = {"regionId": 1, "map": {"name": "Direct Strike"},
               "seats": {"taken": 1, "capacity": 6},
               "roster": {"slots": [
                   {"slot": 1, "team": 1, "kind": "human",
                    "player": {"name": "You#999"}}]}}
# exact-tag lobby preferred even when a name-part lobby is listed first
assert ds.find_my_lobby([other_you, lobby], "You#1234") is lobby
assert ds.is_me("You#1234", "You#5678") and ds.is_me("you#1234", "You#1234")
assert not ds.is_me("You2#1234", "You#1234") and not ds.is_me("", "You#1234")

# --- client API payload parsing (mock /game response) ---
payload = {"isReplay": False, "displayTime": 42, "players": [
    {"id": 1, "name": "You", "type": "user", "race": "Prot", "result": "Undecided"},
    {"id": 2, "name": "Foe", "type": "user", "race": "Terr", "result": "Undecided"},
    {"id": 3, "name": "AI", "type": "computer", "race": "Zerg", "result": "Undecided"}]}
assert ds.parse_game_payload(payload) == ["You", "Foe"]

# --- verdict flags weak teammates ---
mine = [{"name": "<CLAN> You", "rating": 6109, "found": True},
        {"name": "Weakling", "rating": 1800, "found": True},
        {"name": "Mid", "rating": 3200, "found": True}]
opp = [{"name": "A", "rating": 4500, "found": True},
       {"name": "B", "rating": 4700, "found": True},
       {"name": "C", "rating": 4300, "found": True}]
v = ds.verdict(mine, opp)
assert "Weakling" in v and "Rough lobby" in v, v
assert ds.strength_label(1800)[0] == "WEAK"
assert ds.strength_label(6109)[0] == "STRONG"

# --- OCR name extraction on synthetic lobby text ---
ocr_text = """Direct Strike
Team 1
<CLAN> You
Weakling#123
Open
Team 2
StrongFoe
MidPlayer#4567
Ready
"""
names = ds.extract_names_from_ocr(ocr_text)
assert "<CLAN> You" in names and "Weakling" in names, names
assert "StrongFoe" in names and "MidPlayer" in names, names
assert "Direct" not in names and "Ready" not in names, names
assert ds.extract_teams_from_ocr(ocr_text) == [
    ["<CLAN> You", "Weakling"], ["StrongFoe", "MidPlayer"]]
# real lobby layout: (Host) suffix, clan under name, race trailing,
# EMPTY slots and tab/button chrome filtered
lobby_ocr = """CAMPAIGN
CO-OP
VERSUS
CUSTOM
Direct Strike
Team 1
AlphaHost(Host)
Random
Bravo
<DarkP>
Zerg
You
<CLAN>
Protoss
Team 2
Charlie Terran
EMPTY
EMPTY
WAITING FOR HOST
MAKE PUBLIC
QUIT
"""
assert ds.extract_teams_from_ocr(lobby_ocr) == [
    ["AlphaHost", "<DarkP> Bravo", "<CLAN> You"], ["Charlie"]], \
    ds.extract_teams_from_ocr(lobby_ocr)
# no team headers -> flat list only, no invented split
assert ds.extract_teams_from_ocr("Alpha\nBravo\n") is None
assert ds.extract_names_from_ocr("Alpha\nBravo\n") == ["Alpha", "Bravo"]
# dedupe is clan/case-insensitive; clan form upgrades a bare entry
assert ds.extract_names_from_ocr("bravo\n<CLAN> Bravo\n") == ["<CLAN> Bravo"]

# --- fast-path merge: search data wins, enrichment fills the rest ---
fast = {"name": "Weakling", "rating": 1800, "winrate": "35%", "games": 400,
        "found": True, "stage": "fast", "query": "Weakling#123"}
merged = ds.merge_enrichment(
    fast,
    {"rating": 1900, "main_commander": "zerg", "recent_changes": [-30, 10]},
    {"recent_wins": 4, "recent_games": 20, "recent_win_pct": 20})
assert merged["rating"] == 1800 and merged["stage"] == "full", merged
assert merged["main_commander"] == "zerg" and merged["recent_win_pct"] == 20
assert fast["stage"] == "fast"  # original untouched
assert ds.player_flags({"pending": True, "found": None}) == ["looking up…"]

# --- lookup_fast/enrich split with stubbed network + temp cache ---
import os, tempfile, threading
tmp = tempfile.mkdtemp()
scout = ds.Scout(cache_path=os.path.join(tmp, "cache.json"),
                 config_path=os.path.join(tmp, "config.json"))
assert scout.config["battletag"] == "YourName#1234"  # fresh-install placeholder
calls = {"search": 0, "get": 0}
real_search, real_get = ds.dsr_search, ds.dsr_get
ds.dsr_search = lambda q: (calls.__setitem__("search", calls["search"] + 1) or
    [{"id": "42", "name": "Weakling", "region": "na", "rating": 1800,
      "position": "#9000", "games": 400, "winrate": "35%",
      "played_last": "2026-12-21", "hours": "100"}])
ds.dsr_get = lambda url: (calls.__setitem__("get", calls["get"] + 1) or
    (GAMES_FIXTURE if url.endswith("/games") else FIXTURE))
try:
    f = scout.lookup_fast("Weakling#123")
    assert f["stage"] == "fast" and f["rating"] == 1800, f
    assert "recent_win_pct" not in f and calls == {"search": 1, "get": 0}, calls
    full = scout.enrich(f)
    assert full["stage"] == "full" and full["recent_win_pct"] == 67, full
    assert full["main_commander"] == "protoss", full
    again = scout.lookup_fast("Weakling#123")  # cache hit, no new requests
    assert again["stage"] == "full" and again["recent_win_pct"] == 67
    assert calls == {"search": 1, "get": 2}, calls
finally:
    ds.dsr_search, ds.dsr_get = real_search, real_get

# --- negative results: short TTL; errors: never cached as not-found ---
import json, time
now = time.time()
assert ds.cache_entry_fresh({"found": True, "_ts": now - 11 * 3600}, now)
assert not ds.cache_entry_fresh({"found": True, "_ts": now - 13 * 3600}, now)
assert ds.cache_entry_fresh({"found": False, "_ts": now - 9 * 60}, now)
assert not ds.cache_entry_fresh({"found": False, "_ts": now - 11 * 60}, now)
assert not ds.cache_entry_fresh(
    {"found": False, "error": "HTTP 401", "_ts": now}, now)
assert not ds.cache_entry_fresh(None, now)
assert not ds.cache_entry_fresh("junk", now)
assert ds.player_flags({"found": False, "error": "HTTP 401"}) == \
    ["⚠ lookup failed — will retry"]

neg_calls = {"search": 0}
def neg_then_found(query):
    neg_calls["search"] += 1
    if neg_calls["search"] <= 2:  # both constrained + plain search: nobody
        return []
    return [{"id": "77", "name": "Ghost", "region": "na", "rating": 4000,
             "position": "#100", "games": 500, "winrate": "55%",
             "played_last": "2026-12-21", "hours": "100"}]
ds.dsr_search = neg_then_found
try:
    ghost = scout.lookup_fast("Ghost#123")
    assert ghost["found"] is False and neg_calls["search"] == 2, ghost
    ghost = scout.lookup_fast("Ghost#123")  # fresh negative: cache hit
    assert ghost["found"] is False and neg_calls["search"] == 2, ghost
    # Age the negative past its short TTL: next lookup re-searches and
    # self-heals instead of sticking "not on ds-rating" for 12h.
    scout.cache["players"]["ghost"]["_ts"] -= ds.NEGATIVE_CACHE_TTL + 1
    ghost = scout.lookup_fast("Ghost#123")
    assert ghost["found"] is True and ghost["rating"] == 4000, ghost
    assert neg_calls["search"] == 3, neg_calls

    # A lookup ERROR raises and leaves nothing in the cache.
    def boom(query):
        raise RuntimeError("HTTP 401")
    ds.dsr_search = boom
    try:
        scout.lookup_fast("ErrorGuy#123")
        raise AssertionError("lookup_fast should have raised")
    except RuntimeError:
        pass
    assert "errorguy" not in scout.cache["players"], scout.cache["players"]
    ds.dsr_search = lambda q: [{"id": "78", "name": "ErrorGuy",
        "region": "na", "rating": 4500, "position": "#50", "games": 600,
        "winrate": "58%", "played_last": "2026-12-21", "hours": "100"}]
    assert scout.lookup_fast("ErrorGuy#123")["found"] is True

    # Error-shaped search responses are errors, not empty results.
    ds.dsr_search = real_search
    for bad in ('{"error": "proxy down"}', "not json", '{"players": {}}'):
        ds.dsr_get = lambda url, bad=bad: bad
        try:
            ds.dsr_search("Ghost")
            raise AssertionError(f"dsr_search accepted {bad!r}")
        except Exception:
            pass
    ds.dsr_get = lambda url: '{"players": []}'
    assert ds.dsr_search("Ghost") == []
finally:
    ds.dsr_search, ds.dsr_get = real_search, real_get

# Poisoned cache file self-heals on load: stale negative + error entry
# dropped, fresh negative + positive kept.
poison_dir = tempfile.mkdtemp()
with open(os.path.join(poison_dir, "cache.json"), "w") as fh:
    json.dump({"players": {
        "staleghost": {"found": False, "_ts": now - 3600},
        "freshghost": {"found": False, "_ts": now},
        "errorguy": {"found": False, "error": "HTTP 401", "_ts": now},
        "veteran": {"found": True, "rating": 5000, "_ts": now - 3600},
    }, "picks": {}}, fh)
healed = ds.Scout(cache_path=os.path.join(poison_dir, "cache.json"),
                  config_path=os.path.join(poison_dir, "config.json"))
assert sorted(healed.cache["players"]) == ["freshghost", "veteran"], \
    healed.cache["players"]

# RosterScout: an errored row shows retry state and retries after backoff
class FlakyStubScout:
    def __init__(self):
        self.calls = 0
    def lookup_fast(self, raw):
        self.calls += 1
        if self.calls == 1:
            raise RuntimeError("HTTP 401")
        return {"query": raw, "name": ds.strip_clan(raw), "found": True,
                "rating": 4500, "stage": "fast"}
    def enrich(self, result):
        return dict(result, stage="full")

flaky = FlakyStubScout()
flaky_roster = ds.RosterScout(flaky, lambda snap: None, max_workers=2)
flaky_roster.set_roster({"Your team": ["Flaky#123"]})
flaky_roster.wait_idle(timeout=10)
entry = flaky_roster.snapshot()[0]
assert entry["data"]["error"] == "HTTP 401", entry
assert ds.player_flags(entry["data"]) == ["⚠ lookup failed — will retry"]
# Immediate re-scan respects the backoff; aged error retries and heals.
assert flaky_roster.set_roster({"Your team": ["Flaky#123"]}) == []
flaky_roster._entries["flaky"]["data"]["_ts"] -= \
    ds.LOOKUP_ERROR_RETRY_SECONDS + 1
assert flaky_roster.set_roster({"Your team": ["Flaky#123"]}) == ["Flaky#123"]
flaky_roster.wait_idle(timeout=10)
entry = flaky_roster.snapshot()[0]
assert entry["data"]["found"] is True and entry["data"]["rating"] == 4500, entry

# --- RosterScout: new-name-only lookups + progressive stages ---
class StubScout:
    def __init__(self):
        self.fast_calls, self.enrich_gate = [], threading.Event()
    def lookup_fast(self, raw):
        self.fast_calls.append(raw)
        return {"query": raw, "name": ds.strip_clan(raw), "found": True,
                "rating": 1800 if "Weak" in raw else 4500, "stage": "fast"}
    def enrich(self, result):
        self.enrich_gate.wait(5)
        return dict(result, stage="full", recent_win_pct=50)

stub = StubScout()
snapshots = []
roster = ds.RosterScout(stub, snapshots.append, max_workers=4)
submitted = roster.set_roster({"Your team": ["You#1234", "Weakling#123"],
                               "Opponents": ["StrongFoe#999"]})
assert sorted(submitted) == ["StrongFoe#999", "Weakling#123", "You#1234"]
# wait until all fast stages land (enrich still gated)
for _ in range(200):
    if roster.counts()[0] == 0:
        break
    threading.Event().wait(0.01)
assert roster.counts() == (0, 3, 0), roster.counts()
snap = roster.snapshot()
assert [e["raw"] for e in snap] == ["You#1234", "Weakling#123", "StrongFoe#999"]
assert all(e["data"]["rating"] for e in snap)  # verdict data already present
# roster change: one joins, one leaves -> ONLY the new name is looked up
submitted = roster.set_roster({"Your team": ["You#1234", "Weakling#123"],
                               "Opponents": ["NewFoe#111"]})
assert submitted == ["NewFoe#111"], submitted
assert stub.fast_calls.count("You#1234") == 1  # pre-warmed, not re-looked-up
stub.enrich_gate.set()
roster.wait_idle(timeout=10)
assert roster.counts() == (0, 0, 3), roster.counts()
assert any(e["stage"] == "fast" for s in snapshots for e in s)  # progressive
assert snapshots[-1][0]["stage"] == "full"

# --- ban list: id/name matching, persistence, verdict dominance ---
ban_path = os.path.join(tmp, "banlist.json")
bl = ds.BanList(ban_path)
assert not bl.is_banned("Weakling#123", "42")
bl.add("Weakling#123", "42", "<NEWB> Weakling")
assert bl.is_banned("Weakling#123", "42")
assert bl.is_banned("<OTHER> Weakling", "42")       # clan change
assert bl.is_banned("RenamedGuy#999", "42")         # rename, id match
assert bl.is_banned("Weakling#123")                 # name, id unknown
assert not bl.is_banned("Weakling#555", "777")      # same name, other player
assert not bl.is_banned("SomeoneElse#1", "43")
# persistence round-trip
bl2 = ds.BanList(ban_path)
assert bl2.is_banned("Weakling#123", "42") and len(bl2.list_entries()) == 1
assert bl2.remove("Weakling#123", "42") and not bl2.is_banned("Weakling#123", "42")
assert ds.BanList(ban_path).list_entries() == []
# manual name-only add flags by name, then learns id and tightens
bl.add("ManualBad")
assert bl.is_banned("<XYZ> ManualBad#321")
assert bl.is_banned("ManualBad", "100")  # id not yet known on entry
bl.learn_id("ManualBad#321", "100", "ManualBad")
assert bl.is_banned("ManualBad", "100")
assert not bl.is_banned("ManualBad", "200")  # namesake no longer flagged
assert bl.is_banned("NewName#1", "100")      # rename still caught by id
# flags + verdict wording
banned_p = {"name": "Weakling", "rating": 1800, "found": True, "banned": True,
            "games": 400, "winrate": "35%"}
assert ds.player_flags(banned_p)[0] == "⛔ BANNED"
assert ds.player_flags({"pending": True, "found": None, "banned": True}) == \
    ["⛔ BANNED", "looking up…"]
v_ban = ds.verdict(mine[:1] + [banned_p], opp)
assert v_ban.startswith("⛔ Banned player on your team: Weakling — leave."), v_ban
v_opp = ds.verdict(mine, opp[:2] + [dict(banned_p, name="FoeBad")])
assert "⛔ Banned player opposite: FoeBad." in v_opp, v_opp
assert "leave" not in v_opp.split("Banned player opposite")[1], v_opp
# banned dominates even with no ratings at all
v_norate = ds.verdict([{"name": "Weakling", "banned": True, "found": None}], [])
assert v_norate.startswith("⛔ Banned player on your team: Weakling — leave."), v_norate

# --- RosterScout: ban flag is instant, before lookup completes ---
stub2 = StubScout()
bl.add("Weakling#123", "42")
roster2 = ds.RosterScout(stub2, lambda snap: None, banlist=bl)
roster2.set_roster({"Your team": ["You#1234", "Weakling#123"],
                    "Opponents": ["ManualBad#321"]})
snap2 = {e["raw"]: e for e in roster2.snapshot()}
assert snap2["Weakling#123"]["banned"] is True   # pending, still flagged
assert snap2["ManualBad#321"]["banned"] is True
assert snap2["You#1234"]["banned"] is False
stub2.enrich_gate.set()
roster2.wait_idle(timeout=10)
snap2 = {e["raw"]: e for e in roster2.snapshot()}
assert snap2["Weakling#123"]["banned"] is True   # still flagged when full

# --- traffic-light colors: rating bands primary, fallback only unrated ---
def rated(r, **kw):
    return dict({"found": True, "rating": r, "games": 500,
                 "winrate": "50%"}, **kw)
assert ds.player_color(rated(6109)) == "green"
assert ds.player_color(rated(4500)) == "green"
assert ds.player_color(rated(4499)) == "yellow"
assert ds.player_color(rated(3000)) == "yellow"
assert ds.player_color(rated(2999)) == "red"
assert ds.player_color(rated(1800)) == "red"
# rating is the sole basis when present: form/winrate cannot move it
assert ds.player_color(rated(2000, winrate="90%", recent_games=20,
                             recent_win_pct=100)) == "red"
assert ds.player_color(rated(6000, winrate="10%", recent_games=20,
                             recent_win_pct=0)) == "green"
# unrated fallback, fast pass (winrate only, Recent W% not in yet)
def unrated(wr, **kw):
    return dict({"found": True, "rating": None, "games": 500,
                 "winrate": wr}, **kw)
assert ds.player_color(unrated("57.0%")) == "green"    # StrongMate-like
assert ds.player_color(unrated("55%")) == "green"
assert ds.player_color(unrated("54.9%")) == "yellow"
assert ds.player_color(unrated("48.9%")) == "yellow"   # MidMate-like
assert ds.player_color(unrated("45%")) == "yellow"
assert ds.player_color(unrated("44.9%")) == "red"
assert ds.player_color(unrated("33.1%")) == "red"      # WeakMate-like
# enrichment (Recent W%) adjusts unrated rows only
assert ds.player_color(unrated("57%", recent_games=20,
                               recent_win_pct=25)) == "yellow"  # cold drop
assert ds.player_color(unrated("48%", recent_games=20,
                               recent_win_pct=20)) == "red"     # cold streak
assert ds.player_color(unrated("44%", recent_games=20,
                               recent_win_pct=80)) == "yellow"  # hot rescue
assert ds.player_color(unrated("52%", recent_games=20,
                               recent_win_pct=65)) == "green"   # hot lift
assert ds.player_color(unrated("55%", recent_games=5,
                               recent_win_pct=0)) == "green"    # sample too small
# banned overrides everything, incl. pending and green-rated
assert ds.player_color(rated(6109, banned=True)) == "banned"
assert ds.player_color({"pending": True, "found": None,
                        "banned": True}) == "banned"
# pending / not found / no usable stats stay neutral gray
assert ds.player_color({"pending": True, "found": None}) == "unknown"
assert ds.player_color({"found": False}) == "unknown"
assert ds.player_color(unrated("")) == "unknown"
assert ds.player_color(unrated("100%", games=3)) == "unknown"  # tiny sample
# banned color is visually distinct from plain red
assert ds.ROW_COLORS["banned"] != ds.ROW_COLORS["red"]
assert len({ds.ROW_COLORS[t][0] for t in
            ("green", "yellow", "red", "unknown", "banned")}) == 5

# --- team/opponent section headers in the display plan ---
def entry(label, raw):
    return {"label": label, "raw": raw, "key": raw.lower(),
            "data": None, "stage": "pending"}
plan = ds.roster_display_rows(
    [entry("Your team", "You#1234"), entry("Your team", "Weakling#123"),
     entry("Opponents", "FoeA#1"), entry("Opponents", "FoeB#2")])
assert [(k, v if k == "section" else v["raw"]) for k, v in plan] == [
    ("section", "Your team"), ("player", "You#1234"),
    ("player", "Weakling#123"), ("section", "Opponents"),
    ("player", "FoeA#1"), ("player", "FoeB#2")], plan
assert ds.roster_display_rows([]) == []
assert [k for k, _ in ds.roster_display_rows(
    [entry("Your team", "You#1234")])] == ["section", "player"]

# --- sc2arcade DS games: handle -> profile, most-played parsing ---
assert ds.parse_handle("1-S2-1-123456") == ("1", "1", "123456")
assert ds.parse_handle("2-S2-2-785147") == ("2", "2", "785147")
assert ds.parse_handle("You#1234") is None and ds.parse_handle(None) is None
assert ds.arcade_profile_url("1-S2-1-123456") == \
    "https://sc2arcade.com/profile/1/1/123456/most-played"
assert ds.arcade_profile_url("garbage") is None
# fixture shaped like a real most-played page (anonymized);
# "Direct Strike TE" is a different map and must not match
ARCADE_FIXTURE = """
<html><body><h1>You#1234</h1><div>Most played maps Games played from
public lobbies, most first. Most games
1. Direct Strike 2825 games \u00b7 hosted 704 \u00b7 2026-12-22
2. StarJeweled 108 games \u00b7 hosted 110 \u00b7 2026-10-03
3. Direct Strike TE 7 games \u00b7 hosted 1 \u00b7 2025-01-13
4. Risk Legacy 0 games \u00b7 1970-01-01</div></body></html>
"""
assert ds.parse_most_played_html(ARCADE_FIXTURE) == 2825
# DS absent but list reaches 0-game maps -> 0 public DS games
assert ds.parse_most_played_html(
    "1. Squadron TD 961 games 2. Direct Strike TE 7 games "
    "3. Nexus Wars 0 games") == 0
# DS absent, list truncated above zero -> unknown, not a false 0
assert ds.parse_most_played_html(
    "1. Squadron TD 961 games 2. Nexus Wars 300 games") is None
assert ds.parse_most_played_html("<html>no list here</html>") is None
# lobby_roster carries handles; lobby_teams stays names-only
assert ds.lobby_roster(lobby) == {
    1: [("You#1234", "1-S2-1-123456"), ("Weakling#123", "1-S2-1-111")],
    2: [("StrongFoe#999", "1-S2-2-222")]}, ds.lobby_roster(lobby)
# new-player flag: threshold, unknown, and not-on-ds-rating visibility
newbie = {"found": True, "rating": None, "games": 400, "winrate": "50%",
          "arcade_ds_games": 12}
assert "⚠ new (12 DS games)" in ds.player_flags(newbie)
assert not any("new" in f for f in
               ds.player_flags(dict(newbie, arcade_ds_games=50)))
assert not any("new" in f for f in
               ds.player_flags(dict(newbie, arcade_ds_games=None)))
assert ds.player_flags({"found": False, "arcade_ds_games": 3}) == \
    ["⚠ new (3 DS games)", "not on ds-rating"]
assert ds.player_flags({"pending": True, "found": None,
                        "arcade_ds_games": 0}) == \
    ["⚠ new (0 DS games)", "looking up…"]
# Scout.arcade_ds_games: fetch once, cache 24h, failures not cached
arcade_calls = {"n": 0}
real_arcade_get = ds.arcade_get
ds.arcade_get = lambda url: (arcade_calls.__setitem__(
    "n", arcade_calls["n"] + 1) or ARCADE_FIXTURE)
try:
    assert scout.arcade_ds_games("1-S2-1-123456") == 2825
    assert scout.arcade_ds_games("1-S2-1-123456") == 2825
    assert arcade_calls["n"] == 1  # second call served from cache
    assert scout.arcade_cached("1-S2-1-123456") == 2825
    assert scout.arcade_ds_games("not-a-handle") is None
    assert arcade_calls["n"] == 1
    def boom(url):
        raise OSError("down")
    ds.arcade_get = boom
    assert scout.arcade_ds_games("1-S2-1-999999") is None
    assert "1-S2-1-999999" not in scout.cache.get("arcade", {})
finally:
    ds.arcade_get = real_arcade_get
# RosterScout: handle players get the count in enrichment, manual don't
class ArcadeStubScout(StubScout):
    def arcade_cached(self, handle):
        return None
    def arcade_ds_games(self, handle):
        return {"1-S2-1-123456": 2825}.get(handle)
astub = ArcadeStubScout(); astub.enrich_gate.set()
aroster = ds.RosterScout(astub, lambda snap: None, max_workers=4)
aroster.set_roster({"Your team": [("You#1234", "1-S2-1-123456"),
                                  "Manual#1"],
                    "Opponents": [("Foe#2", "1-S2-1-555")]})
aroster.wait_idle(timeout=10)
by_raw = {e["raw"]: e["data"] for e in aroster.snapshot()}
assert by_raw["You#1234"]["arcade_ds_games"] == 2825, by_raw
assert "arcade_ds_games" not in by_raw["Manual#1"], by_raw
assert by_raw["Foe#2"]["arcade_ds_games"] is None, by_raw

# --- manual scan: one-shot core, status feedback, in-flight guard ---
gate = ds.ScanGate()
assert gate.try_acquire() and gate.busy
assert not gate.try_acquire()          # spam click blocked while in flight
gate.release()
assert not gate.busy and gate.try_acquire()
gate.release()
# watch off + manual request still scans (one-shot); watch off alone doesn't
assert ds.should_scan(False, True) and ds.should_scan(True, False)
assert not ds.should_scan(False, False)
scan = ds.scan_lobby_once("You#1234", fetch=lambda: [lobby])
assert scan["found"] and scan["player_count"] == 3, scan
assert scan["named_teams"] == {
    "Your team": [("You#1234", "1-S2-1-123456"),
                  ("Weakling#123", "1-S2-1-111")],
    "Opponents": [("StrongFoe#999", "1-S2-2-222")]}, scan["named_teams"]
assert list(scan["named_teams"]) == ["Your team", "Opponents"]
assert ds.scan_status_text(scan, "You#1234", when="1:05:12 AM") == \
    "Scanned 1:05:12 AM — lobby found (Direct Strike, 6/6, 3 players)."
miss = ds.scan_lobby_once("You#1234", fetch=lambda: [])
assert not miss["found"] and miss["named_teams"] is None
assert ds.scan_status_text(miss, "You#1234", when="1:05:12 AM") == \
    "Scanned 1:05:12 AM — no public lobby with You#1234 right now."
# name-part fallback works through the scan path too (You#5678)
assert ds.scan_lobby_once("You#5678", fetch=lambda: [lobby])["found"]

# --- feed age: observedAt parsing, region preference, formatting ---
feed_payload = {
    "items": [lobby],
    "observedAt": "2026-12-22T09:06:20.453Z",
    "regions": {"1": {"observedAt": "2026-12-22T09:05:40Z"},
                "2": {"observedAt": "2026-12-22T09:06:24.860+00:00"}},
}
scan2 = ds.scan_lobby_once("You#1234", region_id=1,
                           fetch=lambda: feed_payload)
assert scan2["found"] and scan2["feed_observed_at"] == \
    ds.parse_feed_timestamp("2026-12-22T09:05:40Z"), scan2
assert ds.feed_observed_at(feed_payload, 2) == \
    ds.parse_feed_timestamp("2026-12-22T09:06:24.860Z")
# unknown region / region 0 (any) falls back to top-level stamp
assert ds.feed_observed_at(feed_payload, 3) == \
    ds.parse_feed_timestamp("2026-12-22T09:06:20.453Z")
assert ds.feed_observed_at(feed_payload, 0) == \
    ds.parse_feed_timestamp("2026-12-22T09:06:20.453Z")
# missing / junk timestamps -> None, age omitted
assert ds.feed_observed_at({"items": []}, 1) is None
assert ds.feed_observed_at({"observedAt": "not a date"}, 1) is None
assert ds.feed_observed_at(None, 1) is None
assert ds.parse_feed_timestamp("") is None
assert ds.parse_feed_timestamp(None) is None
base = ds.parse_feed_timestamp("2026-12-22T09:00:00Z")
assert ds.format_feed_age(base, now=base + 40) == "feed 40s old"
assert ds.format_feed_age(base, now=base + 125) == "feed 2m 05s old"
assert ds.format_feed_age(base, now=base - 5) == "feed 0s old"  # skew
assert ds.format_feed_age(None, now=base) is None
assert ds.scan_status_line(True, "last scan 1:00:00 AM — no lobby",
                           "feed 40s old").endswith(
    "last scan 1:00:00 AM — no lobby · feed 40s old")
assert "feed" not in ds.scan_status_line(True, "last scan x")

# --- poll scheduler: learn period, align idle polls, never slow lobby ---
sched = ds.FeedPollScheduler()
assert sched.next_delay(1000, in_lobby=False) == 2  # nothing learned yet
sched.observe(1000)
assert sched.next_delay(1000, in_lobby=False) == 2  # one sample, no period
sched.observe(1040)  # 40s period learned
assert sched.period == 40
# idle just after a refresh: wait until predicted next + epsilon
assert sched.next_delay(1040, in_lobby=False) == 41
assert sched.next_delay(1070, in_lobby=False) == 11
# in a lobby: always the responsive 2s cadence
assert sched.next_delay(1040, in_lobby=True) == 2
# overdue refresh (cycle slipped): back to 2s until it advances
assert sched.next_delay(1090, in_lobby=False) == 2
sched.observe(1082)  # delta 42 -> EMA period 41
assert sched.period == 41
assert sched.next_delay(1082, in_lobby=False) == 42
# slept through a refresh: delta is a multiple, not a longer period
sched.observe(1082 + 82)
assert abs(sched.period - 41) < 1, sched.period
# junk / missing / stale observations never break the estimate
sched.observe(None)
sched.observe(500)  # older stamp ignored
assert sched.last_observed_at == 1082 + 82
# period clamps to sane bounds
fast = ds.FeedPollScheduler()
fast.observe(0); fast.observe(4)   # delta < 3 ignored? 4 -> clamped to 10
assert fast.period == 10
slow = ds.FeedPollScheduler()
slow.observe(0); slow.observe(500)  # huge first delta ignored (>180)
assert slow.period is None
slow.observe(560)  # delta 60 from 500
assert slow.period == 60
# idle wait is capped even with a long period
assert slow.next_delay(560, in_lobby=False) == 60  # 61 capped at 60

# --- client API: no team data -> cross-reference or teams-unknown ---
# Real /game payload shape: id/name/type/race/result, NO team field.
assert ds.parse_game_player_records(payload) == [
    {"name": "You", "team": None}, {"name": "Foe", "team": None}]
last_lobby = scan["named_teams"]
# clan-tagged in-game names match lobby BattleTags by name part;
# matched players keep (name, handle) so DS games/colors carry over
in_game = [{"name": "<CLAN> You", "team": None},
           {"name": "Weakling", "team": None},
           {"name": "StrongFoe", "team": None}]
teams = ds.client_api_teams(in_game, last_lobby, "You#1234")
assert teams == last_lobby, teams
# unmatched player lands in teams-unknown, never silently on your team
teams = ds.client_api_teams(
    in_game + [{"name": "Stranger", "team": None}], last_lobby, "You#1234")
assert teams["Your team"] == last_lobby["Your team"]
assert teams[ds.TEAMS_UNKNOWN_LABEL] == ["Stranger"], teams
# no lobby roster to cross-reference: explicit unknown section for all
teams = ds.client_api_teams(in_game, None, "You#1234")
assert teams == {ds.TEAMS_UNKNOWN_LABEL:
                 ["<CLAN> You", "Weakling", "StrongFoe"]}, teams
assert "Your team" not in teams
# roster that matches nobody also falls back to unknown
teams = ds.client_api_teams([{"name": "X", "team": None},
                             {"name": "Y", "team": None}],
                            last_lobby, "You#1234")
assert teams == {ds.TEAMS_UNKNOWN_LABEL: ["X", "Y"]}, teams
# if a payload ever carries team fields for everyone, use them
teamed = [{"name": "You", "team": 1}, {"name": "Weakling", "team": 1},
          {"name": "StrongFoe", "team": 2}]
assert ds.client_api_teams(teamed, None, "You#1234") == {
    "Your team": ["You", "Weakling"], "Opponents": ["StrongFoe"]}
# section headers render for the unknown presentation
plan = ds.roster_display_rows(
    [entry(ds.TEAMS_UNKNOWN_LABEL, "You"),
     entry(ds.TEAMS_UNKNOWN_LABEL, "Foe")])
assert [(k, v if k == "section" else v["raw"]) for k, v in plan] == [
    ("section", ds.TEAMS_UNKNOWN_LABEL), ("player", "You"),
    ("player", "Foe")], plan
# verdict: unknown roster gets NO bogus team average / leave call,
# but a banned player is still called out
unknown_grouped = {ds.TEAMS_UNKNOWN_LABEL: mine + opp}
v_unknown = ds.roster_verdict(unknown_grouped)
assert "Teams unknown" in v_unknown and "avg" not in v_unknown, v_unknown
assert "leave" not in v_unknown.lower().split("scan lobby")[0], v_unknown
v_unknown_ban = ds.roster_verdict(
    {ds.TEAMS_UNKNOWN_LABEL: [banned_p] + opp})
assert v_unknown_ban.startswith("⛔ Banned player in game: Weakling."), \
    v_unknown_ban
# two known teams still get the normal verdict; unknown extras noted
v_mixed = ds.roster_verdict({"Your team": mine, "Opponents": opp,
                             ds.TEAMS_UNKNOWN_LABEL: [
                                 {"name": "Stranger", "found": True}]})
assert "your teammates avg" in v_mixed, v_mixed
assert "Team unknown for: Stranger" in v_mixed, v_mixed
assert ds.roster_verdict({}) == ""
# colors/ban formatting still apply per player in unknown section
assert ds.player_color(banned_p) == "banned"
assert ds.player_color(rated(6109)) == "green"

# --- scanning toggle: indicator states, persistence, status line ---
assert ds.scanning_button_state(True)[0] == "● Automatic Scanning: ON"
assert ds.scanning_button_state(False)[0].startswith("○ Automatic Scanning: OFF")
assert ds.scanning_button_state(True)[1] != ds.scanning_button_state(False)[1]
assert ds.scanning_from_config({}) is False           # opt-in default OFF
assert ds.scanning_from_config({"scanning": False}) is False
assert ds.scanning_from_config({"scanning": "off"}) is False
assert ds.scanning_from_config({"scanning": "on"}) is True
assert ds.scan_status_line(True) == \
    "● Auto-scanning ON (every 2s) · no scan yet"
assert ds.scan_status_line(False, "last scan 1:05:12 AM — no lobby") == \
    "○ Auto-scanning OFF (manual scan still works) · " \
    "last scan 1:05:12 AM — no lobby"
# persisted through Scout config save/load (survives restart)
cfg_dir = tempfile.mkdtemp()
cfg_path = os.path.join(cfg_dir, "config.json")
s1 = ds.Scout(cache_path=os.path.join(cfg_dir, "cache.json"),
              config_path=cfg_path)
assert s1.config["scanning"] is False   # fresh install: opt-in OFF
s1.config["scanning"] = True            # user turns it on
s1.save()
s2 = ds.Scout(cache_path=os.path.join(cfg_dir, "cache.json"),
              config_path=cfg_path)
assert s2.config["scanning"] is True    # persisted preference respected
# one-time migration: pre-opt-in config (scanning=true, no marker)
# is forced OFF once, then the user's choice sticks
mig_path = os.path.join(cfg_dir, "mig-config.json")
with open(mig_path, "w") as f:
    f.write('{"battletag": "YourName#1234", "scanning": true}')
sm = ds.Scout(cache_path=os.path.join(cfg_dir, "cache.json"),
              config_path=mig_path)
assert sm.config["scanning"] is False
sm.config["scanning"] = True
sm.save()
sm2 = ds.Scout(cache_path=os.path.join(cfg_dir, "cache.json"),
               config_path=mig_path)
assert sm2.config["scanning"] is True
# OFF = no auto scan, manual one-shot still allowed
assert not ds.should_scan(False, False)
assert ds.should_scan(False, True)
assert ds.should_scan(True, False)

# --- clear: empties roster display, status honest about repopulation ---
assert ds.clear_status_text(True) == \
    "Cleared — scanning on, will repopulate on next poll."
assert ds.clear_status_text(False) == "Cleared."
clear_stub = StubScout(); clear_stub.enrich_gate.set()
clear_snaps = []
clear_roster = ds.RosterScout(clear_stub, clear_snaps.append)
clear_roster.set_roster({"Your team": ["You#1234"],
                         "Opponents": ["StrongFoe#999"]})
clear_roster.wait_idle(timeout=10)
assert len(clear_roster.snapshot()) == 2
clear_roster.clear()
assert clear_roster.snapshot() == []
assert clear_snaps[-1] == []
assert ds.roster_verdict({}) == ""   # verdict blank after clear

# --- sound alerts: triggers, dedupe, mute, escalation, patterns ---
def gp(name, rating=None, **kw):
    return dict({"name": name, "query": name, "found": True,
                 "rating": rating, "games": 500, "winrate": "50%"}, **kw)
alert_grouped = {"Your team": [gp("You", 6109), gp("Weakling", 1800),
                               gp("Solid", 4500)],
                 "Opponents": [gp("BannedFoe", 4500, banned=True),
                               gp("RedFoe", 1500)]}
tracker = ds.AlertTracker()
alerts = tracker.update(alert_grouped)
assert sorted(alerts) == [("banned", "BannedFoe"),
                          ("red", "Weakling")], alerts
assert tracker.update(alert_grouped) == []          # no re-alert per poll
# red opponent never alerts; You yourself never alerts (even banned/red)
assert ds.AlertTracker().update(
    {"Your team": [gp("You", 1000, banned=True)],
     "Opponents": [gp("RedFoe", 1000)]}) == []
# muted: tracking still runs, unmuting mid-lobby doesn't blast
muted = ds.AlertTracker()
assert muted.update(alert_grouped, enabled=False) == []
assert muted.update(alert_grouped, enabled=True) == []
# leave + rejoin alerts again; red -> banned escalation alerts
tracker.update({"Your team": [gp("You", 6109)], "Opponents": []})
assert tracker.update(alert_grouped) != []
esc = ds.AlertTracker()
assert esc.update({"Your team": [gp("Weakling", 1800)]}) == \
    [("red", "Weakling")]
assert esc.update({"Your team": [gp("Weakling", 1800, banned=True)]}) == \
    [("banned", "Weakling")]
tracker.reset()
assert tracker.update(alert_grouped) != []
# patterns: banned double high beep, red single lower; bell fallback
beeps = []
assert ds.play_alert("banned", beeper=lambda f, m: beeps.append((f, m)))
assert beeps == [(1320, 180), (1320, 180)], beeps
beeps.clear()
assert ds.play_alert("red", beeper=lambda f, m: beeps.append((f, m)))
assert beeps == [(660, 250)], beeps
bells = []
assert ds.play_alert("banned", beeper=None,
                     bell=lambda: bells.append(1)) or bells
# (on Windows winsound exists; bell path only when no beeper available)
assert not ds.play_alert("nope", beeper=lambda f, m: None)

# --- history: once per session, prior-encounter flag, prune, migrate ---
hist_path = os.path.join(tmp, "history.json")
hist = ds.PlayerHistory(hist_path)
lobby1 = {"Your team": [("You#1234", "1-S2-1-123456"),
                        ("MidMate#1", "1-S2-1-111")],
          "Opponents": [("FoeA#2", "1-S2-1-222")]}
counted = hist.record_lobby(lobby1, "lobby:1", "You#1234",
                            when="2026-12-21")
assert sorted(counted) == ["FoeA#2", "MidMate#1"], counted  # self excluded
# first meeting: no flag during the session itself
assert hist.flag_for("MidMate#1", "1-S2-1-111", "lobby:1") is None
# same session re-polled: no recount; late joiner counts once
assert hist.record_lobby(lobby1, "lobby:1", "You#1234",
                         when="2026-12-21") == []
late = {"Your team": lobby1["Your team"] + [("Late#3", "1-S2-1-333")],
        "Opponents": lobby1["Opponents"]}
assert hist.record_lobby(late, "lobby:1", "You#1234",
                         when="2026-12-21") == ["Late#3"]
assert hist.lookup("MidMate#1", "1-S2-1-111")["seen"] == 1
assert hist.lookup("MidMate#1", "1-S2-1-111")["teammate"] == 1
assert hist.lookup("FoeA#2", "1-S2-1-222")["opponent"] == 1
# next lobby: prior encounter shows, with last date
hist.record_lobby(lobby1, "lobby:2", "You#1234", when="2026-12-22")
assert hist.flag_for("MidMate#1", "1-S2-1-111", "lobby:2") == \
    "seen 1× (last Dec 21)"
assert hist.flag_for("MidMate#1", "1-S2-1-111") == "seen 2× (last Dec 22)"
assert hist.flag_for("Stranger#9", "1-S2-1-999", "lobby:2") is None
# persistence + same-session dedupe survives reload
hist2 = ds.PlayerHistory(hist_path)
assert hist2.record_lobby(lobby1, "lobby:2", "You#1234",
                          when="2026-12-22") == []
assert hist2.lookup("MidMate#1", "1-S2-1-111")["seen"] == 2
# name-keyed entry migrates to handle key
hist2.record_lobby({"Your team": ["ManualMate"]}, "lobby:3", "You#1234",
                   when="2026-12-22")
hist2.record_lobby({"Your team": [("ManualMate#5", "1-S2-1-555")]},
                   "lobby:4", "You#1234", when="2026-12-22")
assert hist2.lookup("ManualMate#5", "1-S2-1-555")["seen"] == 2
assert "name:manualmate" not in hist2.players
# prune to cap by recency
small = ds.PlayerHistory(os.path.join(tmp, "history-small.json"),
                         max_players=2)
for i in range(4):
    small.record_lobby({"Opponents": [(f"P{i}#1", f"1-S2-1-{i}")]},
                       f"lobby:{i}", "You#1234",
                       when=f"2026-12-{20 + i}")
assert len(small.players) == 2
assert small.lookup("P3#1", "1-S2-1-3") is not None
assert small.lookup("P0#1", "1-S2-1-0") is None
# seen flag renders through player_flags
assert "seen 3× (last Dec 21)" in ds.player_flags(
    dict(gp("MidMate", 4000), seen_flag="seen 3× (last Dec 21)"))

# --- score + win chance: formulas, weak/banned, insufficient data ---
assert ds.win_probability(4500, 4500) == 0.5
assert 0.75 < ds.win_probability(5000, 4500) < 0.80   # +500 ≈ 78%
assert ds.win_probability(5000, 4500) > ds.win_probability(4600, 4500) > 0.5
fair = ds.lobby_metrics([gp("You", 6109), gp("A", 4500), gp("B", 4500)],
                        [gp("X", 4500), gp("Y", 4500), gp("Z", 4500)])
assert fair["score"] == 0 and fair["label"] == "fair", fair
assert fair["win_pct"] > 50  # you included in win chance
rough_m = ds.lobby_metrics(mine, opp)
assert rough_m["label"] == "leave" and rough_m["score"] < -7, rough_m
banned_m = ds.lobby_metrics(
    [gp("You", 6109), gp("Bad", 4500, banned=True), gp("B", 4500)],
    [gp("X", 4500), gp("Y", 4500), gp("Z", 4500)])
assert banned_m["score"] == -9.9 and banned_m["label"] == "leave"
few = ds.lobby_metrics([gp("You", 6109), gp("A", 4500)],
                       [gp("X", 4500), gp("Y", 4500), gp("Z", 4500)])
assert few["score"] is None and few["win_pct"] is not None, few
assert "unknown (too few ratings)" in ds.format_lobby_metrics(few)
none_m = ds.lobby_metrics([{"name": "A", "found": False}],
                          [{"name": "X", "found": False}])
assert none_m["score"] is None and none_m["win_pct"] is None
assert ds.format_lobby_metrics(none_m) == \
    "Lobby score: unknown (too few ratings) · " \
    "win chance unknown (too few ratings)"
# unrated winrate-implied estimates feed the score, marked rough
est = ds.lobby_metrics(
    [gp("You", 6109),
     gp("StrongMate", None, winrate="57.0%"),
     gp("MidMate", None, winrate="48.9%")],
    [gp("X", 4500), gp("Y", 4500), gp("Z", 4500)])
assert est["score"] is not None and est["unrated"] == 2, est
assert "(rough — 2 of 6 unrated)" in ds.format_lobby_metrics(est)
assert ds.estimate_strength(gp("U", None, winrate="57.0%"))[0] == 4060.0
assert ds.estimate_strength({"found": False,
                             "arcade_ds_games": 2825})[1] is False

# --- lanes: slot order, thresholds, fallback, banned, omission ---
# feed slots sorted within team even when interleaved/out of order
interleaved = {"regionId": 1, "map": {"name": "Direct Strike"},
               "roster": {"slots": [
                   {"slot": 5, "team": 1, "kind": "human",
                    "player": {"name": "C#3", "handle": "1-S2-1-3"}},
                   {"slot": 1, "team": 1, "kind": "human",
                    "player": {"name": "A#1", "handle": "1-S2-1-1"}},
                   {"slot": 6, "team": 2, "kind": "human",
                    "player": {"name": "Z#6", "handle": "1-S2-1-6"}},
                   {"slot": 3, "team": 2, "kind": "human",
                    "player": {"name": "X#4", "handle": "1-S2-1-4"}},
                   {"slot": 2, "team": 1, "kind": "human",
                    "player": {"name": "B#2", "handle": "1-S2-1-2"}},
                   {"slot": 4, "team": 2, "kind": "human",
                    "player": {"name": "Y#5", "handle": "1-S2-1-5"}}]}}
assert [n for n, _ in ds.lobby_roster(interleaved)[1]] == ["A#1", "B#2", "C#3"]
assert [n for n, _ in ds.lobby_roster(interleaved)[2]] == ["X#4", "Y#5", "Z#6"]
lanes = ds.lane_matchups(
    [gp("You", 6109), gp("MidMate", None, winrate="48.9%"),
     gp("WeakMate", 2700)],
    [gp("X", 3200), gp("Y", 4500), gp("Z", 4500)])
assert [l["result"] for l in lanes] == ["win", "lose", "lose"], lanes
assert lanes[0]["diff"] == 2909 and not lanes[0]["rough"]
assert lanes[1]["rough"]  # winrate-implied estimate
assert ds.lane_text(lanes[0]) == "1) You ▸ win (+2,909)"
# thresholds: >500 win, 500 toss-up, <-500 lose
assert ds.lane_matchups([gp("A", 4001)], [gp("X", 3500)])[0]["result"] == "win"
assert ds.lane_matchups([gp("A", 4000)], [gp("X", 3500)])[0]["result"] == "toss-up"
assert ds.lane_matchups([gp("A", 2999)], [gp("X", 3500)])[0]["result"] == "lose"
# unknown when no data; banned teammate auto-lose; 2v2 works
assert ds.lane_matchups([{"name": "A", "found": False}],
                        [gp("X", 3500)])[0]["result"] == "unknown"
bl_lane = ds.lane_matchups([gp("Bad", 6000, banned=True)], [gp("X", 2000)])
assert bl_lane[0]["result"] == "banned"
assert "⛔" in ds.lane_text(bl_lane[0])
assert len(ds.lane_matchups([gp("A", 4000), gp("B", 4000)],
                            [gp("X", 4000), gp("Y", 4000)])) == 2
# incomplete / uneven lobby: lanes omitted gracefully
assert ds.lane_matchups([gp("A", 4000)] * 3, [gp("X", 4000)] * 2) == []
assert ds.lane_matchups([], []) == []
# lanes feed the score: losing 2, winning 0 = extra -2.0 total
lane_mine = [gp("You", 6109), gp("A", 3000), gp("B", 3000)]
lane_opp = [gp("X", 6109), gp("Y", 5000), gp("Z", 5000)]
no_lane = ds.lobby_metrics(lane_mine, lane_opp, use_lanes=False)
with_lane = ds.lobby_metrics(lane_mine, lane_opp, use_lanes=True)
assert abs((with_lane["score"] - no_lane["score"]) - (-2.0)) < 1e-9, \
    (no_lane, with_lane)
assert len(with_lane["lanes"]) == 3 and no_lane["lanes"] == []

# --- lane-swap advice: permutations, tie-breaks, banned, omission ---
# already optimal (all toss-ups, no better assignment): no suggestion
assert ds.lane_swap_advice(
    [gp("You", 4500), gp("A", 4500), gp("B", 4500)],
    [gp("X", 4500), gp("Y", 4500), gp("Z", 4500)]) is None
# single swap improves, you stay put: 1W-0T-2L -> 1W-1T-1L
swap_mine = [gp("You", 6109), gp("MidMate", 3400), gp("WeakMate", 2500)]
swap_opp = [gp("X", 5100), gp("Y", 6000), gp("Z", 3100)]
adv = ds.lane_swap_advice(swap_mine, swap_opp)
assert adv["perm"] == (0, 2, 1) and not adv["moved_self"], adv
assert adv["text"] == ("💡 Swap slots 2↔3 (MidMate↔WeakMate) → lanes "
                       "1W-1T-1L (now 1W-0T-2L)"), adv["text"]
assert adv["current_counts"] == (1, 0, 2)
assert adv["new_counts"] == (1, 1, 1)
# rotation improves: sacrifice weakest across strongest, you to lane 2
rot = ds.lane_swap_advice(
    [gp("You", 6109), gp("MidMate", 3900), gp("WeakMate", 3000)],
    [gp("X", 5500), gp("Y", 4500), gp("Z", 3300)])
assert rot["perm"] == (2, 0, 1) and rot["moved_self"], rot
assert rot["text"] == ("💡 Reorder: WeakMate→1, You→2, MidMate→3 → "
                       "lanes 2W-0T-1L (now 1W-1T-1L)"), rot["text"]
# Self-move tie-break: a rotation moving you ties the 2<->3 swap on
# score; the swap that leaves you in place wins
tie = ds.lane_swap_advice(
    [gp("You", 6109), gp("MidMate", 4700), gp("WeakMate", 4000)],
    [gp("X", 4950), gp("Y", 5700), gp("Z", 4900)])
assert tie["perm"] == (0, 2, 1) and not tie["moved_self"], tie
# banned teammate: optimizer sacrifices them across from the strongest
# opponent (slot 1 vs X 6000); verdict score still auto-leave -9.9
banned_mine = [gp("You", 6109), gp("MidMate", 3900),
               gp("Bad", 4500, banned=True)]
banned_opp = [gp("X", 6000), gp("Y", 4500), gp("Z", 3000)]
badv = ds.lane_swap_advice(banned_mine, banned_opp)
assert badv["perm"] == (2, 0, 1), badv
assert badv["lanes"][0]["mine"] == "Bad"
assert badv["lanes"][0]["result"] == "banned"
assert badv["new_counts"] == (2, 0, 1)
banned_metrics = ds.lobby_metrics(banned_mine, banned_opp, use_lanes=True)
assert banned_metrics["score"] == -9.9
assert banned_metrics["swap"]["perm"] == (2, 0, 1)
# no lanes (manual/incomplete) -> no swap advice in metrics
assert ds.lobby_metrics(swap_mine, swap_opp,
                        use_lanes=False)["swap"] is None
assert ds.lane_swap_advice(swap_mine, swap_opp[:2]) is None
assert ds.lane_swap_advice([], []) is None
assert ds.lane_swap_advice([gp("You", 6109)], [gp("X", 3000)]) is None
# 2v2: the one possible swap
adv2 = ds.lane_swap_advice([gp("You", 6109), gp("MidMate", 3000)],
                           [gp("X", 6000), gp("Y", 3200)])
assert adv2["perm"] == (1, 0), adv2
assert adv2["text"].startswith("💡 Swap slots 1↔2 (You↔MidMate)"), adv2
# unknown strength: diff treated as 0, suggestion marked rough;
# still-pending lookups suppress advice entirely
unk = ds.lane_swap_advice(
    [gp("You", 6109), gp("MidMate", 3400),
     {"name": "Mystery", "found": False}], swap_opp)
assert unk["perm"] == (0, 2, 1) and unk["rough"], unk
assert unk["text"].endswith("(rough)"), unk["text"]
assert ds.lane_swap_advice(
    [gp("You", 6109), gp("MidMate", 3400),
     {"name": "Mystery", "found": None, "pending": True}],
    swap_opp) is None
# diff-only improvement: <250 capped gain is noise (no suggestion),
# >=250 with identical W/T/L still suggests
assert ds.lane_swap_advice(
    [gp("You", 6109), gp("B", 3000), gp("C", 2900)],
    [gp("X", 4300), gp("Y", 4500), gp("Z", 4400)]) is None
diff_only = ds.lane_swap_advice(
    [gp("You", 6109), gp("B", 3000), gp("C", 2900)],
    [gp("X", 4000), gp("Y", 4500), gp("Z", 4400)])
assert diff_only["perm"] == (1, 0, 2), diff_only
assert diff_only["current_counts"] == diff_only["new_counts"] == (1, 0, 2)

# --- auto-clear: only lobby roster, only scanning, only in game ---
in_game_players = [{"name": "You", "team": None},
                   {"name": "Foe", "team": None}]
assert ds.game_in_progress(in_game_players)
assert not ds.game_in_progress([{"name": "You", "team": None}])
assert not ds.game_in_progress([])
assert ds.should_auto_clear(True, True, "lobby", True, in_game_players)
assert not ds.should_auto_clear(False, True, "lobby", True, in_game_players)
assert not ds.should_auto_clear(True, False, "lobby", True, in_game_players)
assert not ds.should_auto_clear(True, True, "manual", True, in_game_players)
assert not ds.should_auto_clear(True, True, "client", True, in_game_players)
assert not ds.should_auto_clear(True, True, "lobby", False, in_game_players)
assert not ds.should_auto_clear(True, True, "lobby", True, [])

# --- sound/auto-clear config defaults + persistence ---
assert ds.config_bool({}, "sound_enabled", True) is True
assert ds.config_bool({"sound_enabled": "off"}, "sound_enabled", True) is False
s3 = ds.Scout(cache_path=os.path.join(cfg_dir, "cache.json"),
              config_path=cfg_path)
assert s3.config["sound_enabled"] is True
assert s3.config["auto_clear"] is True
assert s3.config["auto_off_on_game_start"] is True  # default ON
s3.config["sound_enabled"] = False
s3.config["auto_clear"] = False
s3.save()
s4 = ds.Scout(cache_path=os.path.join(cfg_dir, "cache.json"),
              config_path=cfg_path)
assert s4.config["sound_enabled"] is False
assert s4.config["auto_clear"] is False

# --- auto-off on game start: stop scanners, kind to APIs ---
assert ds.should_stop_on_game_start(True, True, False, "lobby", True, in_game_players)
assert ds.should_stop_on_game_start(True, False, True, "watch", True, in_game_players)
assert not ds.should_stop_on_game_start(False, True, True, "lobby", True, in_game_players)
assert not ds.should_stop_on_game_start(True, False, False, "lobby", True, in_game_players)
assert not ds.should_stop_on_game_start(True, True, True, "manual", True, in_game_players)
assert not ds.should_stop_on_game_start(True, True, True, "client", True, in_game_players)
assert not ds.should_stop_on_game_start(True, True, True, "watch", False, in_game_players)
assert not ds.should_stop_on_game_start(True, True, True, "watch", True, [])

# --- screen watch pure logic (mirrors web watchRosterDecision) ---
sig_a = ds.frame_signature([0] * (160 * 90), 160, 90)
sig_b = ds.frame_signature([0] * (160 * 90), 160, 90)
assert sig_a and not ds.frame_changed(sig_a, sig_b)
changed_px = [0] * (160 * 90)
for i in range(100):
    changed_px[i] = 255
assert ds.frame_changed(ds.frame_signature(changed_px, 160, 90), sig_a)
assert ds.frame_signature([], 160, 90) is None
assert ds.frame_change_ratio(None, sig_a) == 1.0
assert ds.feed_should_yield_to_watch(True, True)
assert not ds.feed_should_yield_to_watch(True, False)
assert not ds.feed_should_yield_to_watch(False, True)
d1 = ds.watch_roster_decision(None, [["You", "Alpha"], ["Bravo", "Charlie"]], "you")
assert d1["action"] == "apply" and d1["teams"][0] == ["You", "Alpha"]
d2 = ds.watch_roster_decision(d1["key"], [["You", "Alpha"], ["Bravo", "Charlie"]], "you")
assert d2["action"] == "unchanged"
# orientation: self in second block -> swapped to Your team
d3 = ds.watch_roster_decision(None, [["Bravo"], ["You", "Alpha"]], "you")
assert d3["teams"] == [["You", "Alpha"], ["Bravo"]]
# single block with self (2-3 names) = your team only
d4 = ds.watch_roster_decision(None, [["You", "Alpha"]], "you")
assert d4["action"] == "apply" and d4["teams"] == [["You", "Alpha"], []]
# >3 in one block = missed split, never guess
assert ds.watch_roster_decision(None, [["You", "A", "B", "C"]], "you")["action"] == "unusable"
assert ds.watch_roster_decision(None, [], "you")["action"] == "no-lobby"
assert ds.watch_roster_decision(None, [["You"]], "you")["action"] == "no-lobby"
# OCR groups feed the decision end-to-end (synthetic text)
groups = ds._extract_ocr_teams(lobby_ocr)
d5 = ds.watch_roster_decision(None, groups, "alphahost")
assert d5["action"] == "apply" and len(d5["names"]) >= 4, d5
# menu screen (Custom > Arcade tabs/sub-tabs + chrome): no roster,
# never applied, watch must not block the feed with invented players
menu_ocr = """CAMPAIGN
CO-OP
VERSUS
CUSTOM
COLLECTION
REPLAYS
LOBBIES
MELEE
ARCADE
CAMPAIGNS
BOOKMARKS
SEARCH
GENRES
MOD
MAP
Direct Strike
"""
menu_groups = ds._extract_ocr_teams(menu_ocr)
assert menu_groups == [], menu_groups
assert ds.watch_roster_decision(None, menu_groups, "you")["action"] == \
    "no-lobby"
# names read but self absent (menu / someone else's lobby / misread):
# do not apply even when the blocks look like a clean 3v3
d6 = ds.watch_roster_decision(
    None, [["Alpha", "Bravo", "Charlie"], ["Delta", "Echo", "Foxtrot"]],
    "you")
assert d6["action"] == "no-lobby" and d6["reason"] == "self-absent", d6
# 6-name blocks (settings/menu pollution) never apply, never sliced
d7 = ds.watch_roster_decision(
    None, [["You", "A", "B", "C", "D", "E"], ["F", "G", "H", "I", "J", "K"]],
    "you")
assert d7["action"] == "unusable" and d7["reason"] == "oversized", d7
# normal 3v3 with self still applies, orientation preserved
d8 = ds.watch_roster_decision(
    None, [["Alpha", "You", "Bravo"], ["Charlie", "Delta", "Echo"]], "you")
assert d8["action"] == "apply" and d8["teams"] == [
    ["Alpha", "You", "Bravo"], ["Charlie", "Delta", "Echo"]], d8
# real lobby with Settings panel interleaved in OCR reading order:
# exact 3v1 roster or unusable — never a 6-man team. (Pending..)
# player must survive extraction; settings chrome must not.
settings_lobby_ocr = """CAMPAIGN
VERSUS
CUSTOM
REPLAYS
LOBBIES
ARCADE
CAMPAIGNS
Team 1
HostPlayer(Host)
Settings
Mode
ndard
<CLAN> You
Standard
Units
MatePlayer
Game Server
Eastern
Team 2
PendingPlayer (Pending..)
EMPTY
EMPTY
Premium
Content
BOOKMARKS
"""
sl_groups = ds._extract_ocr_teams(settings_lobby_ocr)
sl = ds.watch_roster_decision(None, sl_groups, "you")
assert sl["action"] == "apply", sl
assert sl["teams"] == [["HostPlayer", "<CLAN> You", "MatePlayer"],
                       ["PendingPlayer"]], sl
# same lobby with a race-dropdown misread ("Randorr") polluting the
# block: oversized -> rejected whole, feed keeps working
polluted = settings_lobby_ocr.replace("Mode\n", "Randorr\nMode\n")
pl = ds.watch_roster_decision(
    None, ds._extract_ocr_teams(polluted), "you")
assert pl["action"] == "unusable" and pl["reason"] == "oversized", pl
# zero real ratings (winrate estimates only): verdict can't judge AND
# no stay/leave score, no win % — the two lines must not contradict
unrated_mine = [gp("You", None, winrate="72.0%"),
                gp("MateA", None, winrate="58.0%"),
                gp("MateB", None, winrate="50.0%")]
unrated_opp = [gp("OppA", None, winrate="28.0%"),
               gp("OppB", None, winrate="42.0%"),
               gp("OppC", None, winrate="44.0%")]
um = ds.lobby_metrics(unrated_mine, unrated_opp, use_lanes=True)
assert um["score"] is None and um["win_pct"] is None, um
assert "unknown (too few ratings)" in ds.format_lobby_metrics(um)
assert "can't judge" in ds.verdict(unrated_mine, unrated_opp)
# only YOUR rating in: verdict must not claim "no ratings"
only_self = [gp("You", 6109), gp("MateA", None), gp("MateB", None)]
assert ds.verdict(only_self, unrated_opp).startswith(
    "Only your rating found so far"), ds.verdict(only_self, unrated_opp)
assert "No ratings" not in ds.verdict(only_self, unrated_opp)

# --- OCR bounding boxes: two team boxes, crop, team assignment ---
# Calibrated from Josh's 3840x2160 full-screen shot: panels
# x 0.044-0.537, Team 1 y 0.130-0.352, Team 2 y 0.360-0.582,
# Settings starts x 0.549. Right edge 0.545 excludes Settings.
assert ds.DEFAULT_OCR_REGIONS == [
    {"x": 0.035, "y": 0.120, "w": 0.510, "h": 0.242},
    {"x": 0.035, "y": 0.350, "w": 0.510, "h": 0.242}]
assert all(r["x"] + r["w"] < 0.549 for r in ds.DEFAULT_OCR_REGIONS)
assert "default team boxes" in ds.ocr_regions_label(
    ds.DEFAULT_OCR_REGIONS)
assert "full frame" in ds.ocr_regions_label(None)
assert ds.normalize_ocr_regions(None) is None
assert ds.normalize_ocr_regions([{"x": 0.1}]) is None
assert ds.ocr_region_pixels(ds.DEFAULT_OCR_REGIONS[0], 1920, 1080) == \
    (67, 129, 1047, 391)
assert ds.ocr_region_pixels(ds.DEFAULT_OCR_REGIONS[1], 1920, 1080) == \
    (67, 378, 1047, 640)
assert ds.ocr_region_pixels(ds.DEFAULT_OCR_REGIONS[0], 1280, 720) == \
    (44, 86, 698, 261)
assert ds.ocr_region_pixels(None, 800, 600) == (0, 0, 800, 600)
assert ds.ocr_region_pixels({"x": "no"}, 800, 600) == (0, 0, 800, 600)
assert ds.ocr_region_pixels(ds.DEFAULT_OCR_REGIONS[0], 0, 600) is None
assert ds.normalize_ocr_region(
    {"x": -0.5, "y": 0.9, "w": 3, "h": 0.001}) == \
    {"x": 0, "y": 0.9, "w": 1, "h": 0.03}
assert ds.normalize_ocr_region({"x": 0, "y": 0, "w": 1, "h": 1}) is None
assert ds.ocr_region_from_drag({"x": 0.7, "y": 0.7},
                               {"x": 0.1, "y": 0.2}) == \
    {"x": 0.1, "y": 0.2, "w": 0.6, "h": 0.5}
class _FakeImg:
    width, height = 1920, 1080
    def crop(self, box):
        return box
assert ds.crop_image_to_region(_FakeImg(), ds.DEFAULT_OCR_REGIONS[0]) == \
    (67, 129, 1047, 391)
assert ds.crop_image_to_region(_FakeImg(), ds.DEFAULT_OCR_REGIONS[1]) == \
    (67, 378, 1047, 640)
assert ds.crop_image_to_region(_FakeImg(), None).width == 1920
try:
    from PIL import Image as _Image
    _cropped = ds.crop_image_to_region(
        _Image.new("RGB", (1920, 1080)), ds.DEFAULT_OCR_REGIONS[0])
    assert _cropped.size == (980, 262), _cropped.size
    assert ds.image_signature(_cropped) is not None
except ImportError:
    pass
# box identity = team assignment, no headers needed; EMPTY and
# host-added A.I. slots are not players, never counted
assert ds.teams_from_box_texts([
    "Jonas(Host)\n<CO19>\nMateA Protoss\nEMPTY",
    "OppA Zerg\nElite A.I.\nComputer\nOppB Terran"]) == \
    [["<CO19> Jonas", "MateA"], ["OppA", "OppB"]]
assert ds.extract_names_from_ocr(
    "Add A.I.\nAdd Player\nVery Hard A.I.\nRealName") == ["RealName"]
# team switch flips assignment; Josh switching flips orientation
_before = ds.watch_roster_decision(
    None, ds.teams_from_box_texts(["Jonas\nSwitcher", "OppA"]),
    "jonas", box_teams=True)
assert _before["teams"] == [["Jonas", "Switcher"], ["OppA"]], _before
_after = ds.watch_roster_decision(
    _before["key"],
    ds.teams_from_box_texts(["Jonas", "OppA\nSwitcher"]),
    "jonas", box_teams=True)
assert _after["action"] == "apply"
assert _after["teams"] == [["Jonas"], ["OppA", "Switcher"]], _after
_self = ds.watch_roster_decision(
    _after["key"],
    ds.teams_from_box_texts(["OppA\nSwitcher", "Jonas\nMateB"]),
    "jonas", box_teams=True)
assert _self["teams"] == [["Jonas", "MateB"], ["OppA", "Switcher"]]
_filling = ds.watch_roster_decision(
    None, [["Jonas", "MateA"], []], "jonas", box_teams=True)
assert _filling["teams"] == [["Jonas", "MateA"], []]
_ai = ds.watch_roster_decision(
    None, ds.teams_from_box_texts(
        ["Jonas\nMateA\nMateB", "OppA\nOppB\nElite A.I."]),
    "jonas", box_teams=True)
assert len(_ai["names"]) == 5, _ai  # AI not counted as 6th player
# per-box signatures: only changed box flags
try:
    from PIL import Image as _Img2
    _black = ds.image_signature(_Img2.new("RGB", (64, 64), "black"))
    _white = ds.image_signature(_Img2.new("RGB", (64, 64), "white"))
    assert ds.signatures_changed([_black, _white],
                                 [_black, _black]) == [False, True]
    assert ds.signatures_changed([_black], None) == [True]
except ImportError:
    pass
# config: defaults ON unset, explicit full frame preserved, custom
# pair preserved, invalid falls back, single-box form migrates
import tempfile as _tempfile
with _tempfile.TemporaryDirectory() as _d:
    _cfg = os.path.join(_d, "config.json")
    _s = ds.Scout(cache_path=os.path.join(_d, "cache.json"),
                  config_path=_cfg)
    assert _s.config["ocr_regions"] == ds.DEFAULT_OCR_REGIONS
    _s.config["ocr_regions"] = None
    _s.save()
    _s2 = ds.Scout(cache_path=os.path.join(_d, "cache.json"),
                   config_path=_cfg)
    assert _s2.config["ocr_regions"] is None
    _custom = [{"x": 0.1, "y": 0.2, "w": 0.5, "h": 0.2},
               {"x": 0.1, "y": 0.45, "w": 0.5, "h": 0.2}]
    _s2.config["ocr_regions"] = _custom
    _s2.save()
    _s3 = ds.Scout(cache_path=os.path.join(_d, "cache.json"),
                   config_path=_cfg)
    assert _s3.config["ocr_regions"] == _custom
    _s3.config["ocr_regions"] = [{"bogus": True}]
    _s3.save()
    _s4 = ds.Scout(cache_path=os.path.join(_d, "cache.json"),
                   config_path=_cfg)
    assert _s4.config["ocr_regions"] == ds.DEFAULT_OCR_REGIONS
    assert "ocr_region" not in _s4.config

print("offline tests: ALL PASS")
print("sample verdict:", v)
print("OCR names:", names)

if "--live" in sys.argv:
    # Live checks use YOUR configured BattleTag (config.json); set it in
    # the app first. Skipped gracefully on a fresh install.
    scout = ds.Scout()
    tag = scout.config["battletag"]
    if tag == ds.DEFAULT_BATTLETAG:
        print("live: skipped player lookup (BattleTag not configured)")
    else:
        me = scout.lookup(tag)
        print("live self:", {k: me.get(k) for k in
              ("name", "rating", "position", "games", "winrate", "region",
               "main_commander", "recent_changes", "recent_wins",
               "recent_games", "recent_win_pct", "ambiguous")})
        assert me["found"], me
    items = ds.fetch_open_lobbies()
    ds_lobbies = [i for i in items if "direct strike" in i["map"]["name"].lower()]
    print(f"live sc2arcade: {len(items)} open lobbies, {len(ds_lobbies)} Direct Strike")
    print("live tests: PASS")
