# DS Teammate Scout

Pre-game Direct Strike teammate/opponent ratings, so you can decide whether
to stay in a lobby or leave before the match starts.

![DS Teammate Scout web version showing a scouted lobby (synthetic roster data)](docs/screenshot.png)

*Web version with a synthetic roster. The desktop app shows the same
roster, lanes, score, and verdict in a native window.*

## Features

- **Pre-game lobby detection** — finds your public Direct Strike lobby in
  sc2arcade's open-lobbies feed and looks everyone up as they join, so the
  verdict is ready seconds after the lobby fills. No OCR needed.
- **ds-rating stats per player** — rating, rank, winrate, Recent W% from
  their last 20 rated games, games, main race, recent form, plus sc2arcade
  DS games played as an experience signal.
- **Traffic-light rows** — green/yellow/red by rating (winrate fallback for
  unrated players), your team and opponents split by section headers.
- **Direct-cross lanes + lane-swap advice** — slot order is who you're
  across from; the app calls each lane win/toss-up/lose and suggests a slot
  swap when reassigning your team would improve the lanes.
- **Leave/stay score + win-chance estimate**, with a plain-English verdict.
- **🎯 Direct opponent** — the player across from you is highlighted,
  counts double in the verdict/score/lanes, and the verdict shows
  their selected race (watch OCR) or ds-rating main plus your
  historical direct-matchup baseline (Terran 51-7 ~88%, Protoss
  36-8 ~82%, Zerg 35-11 ~76%; baseline, not a guarantee).
- **⚠ Teammate leave risk** — ds-rating leave/AFK rates parsed during
  enrichment; teammates flag at ≥10% leaves or ≥3% AFK (50+ games).
- **⛽ Early double-gas** — enrichment samples each player's 15 most
  recent ds-rating game logs in the background; flagging
  `⛽ early double-gas ×N/15` means they built gas 2+ times within
  the first 60 seconds in more than one sampled game (greedy,
  punishable). Unknown/failed samples show no flag.
- **Manual ban list** — mark a player as bad; they're flagged instantly
  (dark red, ⛔) whenever they appear, with a sound alert.
- **Played-with-before history**, sound alerts for banned/red teammates,
  auto-clear + auto-off when your game starts, manual scan (F5),
  opt-in scanning toggle (OFF until you turn it on), persistent
  screen watch, and manual-name / OCR / client-API fallbacks.
- **Local only, stdlib only** — no dependencies for the core app, nothing
  uploaded anywhere; your ban list/history/cache stay on your machine.

## How it works (primary route: lobby feed, no OCR needed)

1. The app polls **sc2arcade.com's public open-lobbies API**
   (`/api/v2/lobbies/open`) every 2 seconds while you're in a lobby
   (backing off to 10s if the feed errors). sc2arcade's own snapshot
   only refreshes every ~30-50s, so the status line shows its age
   (*"feed 40s old"* — that's why a lobby you just created can take
   half a minute to appear), and while no lobby is found the app
   aligns its polls to that refresh cycle instead of re-fetching an
   unchanged snapshot every 2s. Manual scan always fetches immediately.
   The blue **🔍 Scan lobby now** button (or **F5** / **Ctrl+R**) forces an
   immediate scan instead of waiting for the next poll — it works even with
   scanning OFF (one-shot), resets the poll timer when scanning is on, and
   always reports back in the status line
   (*"Scanned 1:05:12 AM — lobby found (Direct Strike, 6/6, 6 players)"* or
   *"…no public lobby with YourName#1234 right now"*), even if the roster is
   unchanged. It only looks up new/changed players; cached stats aren't
   re-fetched. (Not to confuse with **Scan screen (OCR)** below, which
   screenshots the screen.)
   The **● Automatic Scanning: ON** (green) / **○ Scanning: OFF — turn on to
   scout** toggle turns auto-polling on/off — OFF means no polling at
   all, manual scan still works; ON resumes polling immediately.
   **Scanning is opt-in: it starts OFF** (kind to the community APIs)
   until you turn it on; after that your choice is saved in
   `config.json` / localStorage and survives restarts. When your game
   starts it turns itself back off (see Auto-off below), so each
   lobby session starts with one deliberate click. A status line under
   the controls always shows the scanning state plus the last scan
   result/time. **🧹 Clear** wipes the displayed roster, verdict, and
   manual-entry box back to a clean slate (cache, ban list, and config
   untouched); with scanning ON the next poll repopulates it if you're
   in a lobby.
2. It looks for your tag in the feed. **First run:** replace the
   `YourName#1234` placeholder in the BattleTag box with your own tag
   (it's saved to `config.json` next to the app). The number sc2arcade
   lists for you can differ from your Battle.net number; matching falls
   back to the name part, so either form works. (The web version's
   **Find it** helper can show your exact feed tag while you're sitting
   in a lobby.) It finds you in a Direct Strike lobby roster. The roster
   includes team assignments.
3. Players are looked up **as they join** (pre-warmed, in parallel), so by
   the time the lobby fills most are already resolved. Each lookup is two
   passes: ds-rating's search endpoint first (rating/winrate/games — enough
   for the verdict, row appears immediately), then profile + games page
   (Recent W%, main race, form) plus the sc2arcade DS games count,
   updating the row in place. Local caching (12h; "not on ds-rating"
   only 10 min and lookup errors never cached, so a transient outage
   can't stick; games count 24h);
   request starts spaced 0.2s (ds-rating) / 0.5s (sc2arcade profiles).
4. You get a color-coded table per team — rating, rank, overall winrate,
   **Recent W%** (win percentage computed from the player's actual game
   history on ds-rating: wins/losses over their last 20 rated games, shown
   as e.g. `85% (17/20)`; `+0` counts as a win, `-0` as a loss, unrated
   games skipped), games, **DS games** (Direct Strike games played in
   public lobbies per sc2arcade — an experience signal; resolved from the
   lobby feed's player handle, so manual/OCR names show `—`), **Main**
   (main race for standard players; commander mode shows the commander), recent rating changes, flags (weak rating <2500,
   very few
   games, **⚠ new (N DS games)** under 50 DS games, low winrate, cold
   streak = ≤30% over ≥10 recent games, ambiguous match) — and a
   plain-English verdict, e.g.
   *"your teammates avg 2,500; opponents avg 4,500. Weak teammate(s):
   Weakling. Rough lobby — leaving is defensible."*

## Color coding (red / yellow / green)

Every player row is traffic-light colored so a lobby reads at a glance,
with **Your team** and **Opponents** separated by dark section headers.
A legend sits above the table. Color is based on **rating** wherever a
rating exists:

- 🟢 **Green — strong:** rating ≥4,500
- 🟡 **Yellow — ok:** rating 3,000–4,499
- 🔴 **Red — weak:** rating <3,000
- ⛔ **Banned:** dark red with white text (never blends with plain red)

The bands are tighter than the old weak<2500 / strong≥5500 extremes,
which left nearly everyone yellow/uncolored. (The "⚠ weak rating" flag
still uses <2500 — that's the severe case; red is the glance band.)

**Unrated players** (no current ds-rating rating — most lobby players)
are colored by fallback instead, or most rows would be gray: winrate
≥55% green, 45–54% yellow, <45% red, adjusted by Recent W% when it
lands (a hot streak can lift red→yellow or yellow→green; a cold streak
drops a sub-50% player to red). Rows color as soon as the first lookup
pass lands and update when Recent W% arrives. Pending / not-found /
too-few-games rows stay gray.

## Ban list (mark a player as bad)

- **Right-click a player row** → **⛔ Mark as bad (ban list)**, or select the
  row and click **⛔ Mark/unmark selected player as bad**. Same actions
  remove them again.
- **Ban list…** button opens the list: review everyone banned, remove
  selected, or type a name and **Add name to ban list** even if they're not
  in the current lobby.
- Banned players show as a dark-red row with **⛔ BANNED** the instant they
  appear in a roster (local check, no waiting on ds-rating), in every route:
  lobby feed, manual names, OCR, client API. The verdict calls it out:
  *"⛔ Banned player on your team: X — leave."* A banned opponent is noted
  without the leave recommendation.
- Stored in `banlist.json` next to the app. Entries keep the ds-rating
  player id when known, so a rename/clan change doesn't evade the ban and a
  different player with the same name isn't falsely flagged. Name-only
  entries learn the id once that player is looked up unambiguously.

## Alerts, history, score, lanes, auto-clear

- **Sound alerts** (🔊 Sound toggle, default ON, persisted): a banned
  player joining either team = urgent double-beep; a red-band teammate
  arriving = single lower beep (Windows `winsound`, stdlib; tkinter bell
  fallback elsewhere). Fires once per new arrival — no beeping every
  poll; leaving and rejoining re-alerts, red→banned escalates. Tracking
  runs while muted, so unmuting mid-lobby doesn't blast old arrivals.
  You yourself never alert.
- **Played-with-before history** (`history.json`): every lobby-feed
  session records who shared the lobby (once per session per player,
  however many polls see them; keyed by sc2arcade handle, else name;
  teammate/opponent counts, first/last seen; pruned to the 2,000 most
  recent). Repeat players get a flag like `seen 3× (last Dec 21)` —
  prior encounters only, so a first meeting shows nothing.
- **Leave/stay score**: one number under the verdict, e.g.
  `Lobby score: +2.3 (stay)` / `−4.1 (leave)`, colored green/yellow/red.
  Formula: (teammate avg − opponent avg)/300 — teammates excluding you
  (the question is lobby quality, not your own rating) — minus 1.0 per
  red-band teammate, plus the lane adjustment below. A banned teammate
  caps it at −9.9 (auto-leave). Labels: ≥+0.5 stay, >−1.5 fair,
  >−3 uphill, else leave.
- **Win-chance estimate**: logistic on full team averages *including*
  you (equal teams 50%, +500 avg diff ≈78%), shown as
  `est. win chance ~62% (rough — 2 of 6 unrated)`. Unrated players use
  a winrate-implied strength estimate (3500 + 80/winrate-point from 50,
  clamped 1500–5500; DS-games experience estimate if no winrate) —
  that's why it's labeled rough. Fewer than 2 strength estimates per
  side: score and win chance show `unknown (too few ratings)` instead
  of a fake number.
- **Direct-cross lanes**: in 3v3 the lobby order is who you're across
  from, so under the score: `Lanes (direct cross): 1) You ▸ win
  (+2,909) · 2) MidMate ▸ toss-up · 3) WeakMate ▸ lose (−1,800)`, each
  lane colored green/yellow/red. The sc2arcade feed carries explicit
  slot+team per player (verified live); each team is sorted by slot so
  teammate row i lines up with opponent row i across the divider, and
  lane i pairs those two. Diff >+500 win, <−500 lose, between toss-up;
  unrated sides use the strength estimate above and the diff is marked
  `~` (rough); no data = `unknown`; banned teammate = ⛔ auto-lose.
  Lanes feed the score: +0.5 per net lane won, extra −1.0 when losing
  2+ lanes and winning none. Shown only for equal teams from the lobby
  feed (3v3, 2v2); incomplete lobbies and manual entry omit them.
  Rating diff is the lane signal — no race-counter table (standard
  mode); opponent race is in the Main column on the aligned row.
- **Lane-swap advice**: when reassigning your team's slots would
  improve the lanes, a highlighted line under the readout says how,
  e.g. `💡 Swap slots 2↔3 (MidMate↔WeakMate) → lanes 1W-1T-1L (now
  1W-0T-2L)`, or `💡 Reorder: WeakMate→1, You→2, MidMate→3 → …` for a
  rotation. Every permutation is scored by (lanes won, fewest lanes
  lost, sum of per-lane diffs capped at ±1,500 so one blowout can't
  dominate); advice shows only when the best assignment strictly
  beats the current one — a same-W/T/L change needs ≥250 capped-diff
  gain, else it's noise. Ties prefer not moving you, then fewer
  players moved. A banned teammate's lane counts as a fixed auto-lose,
  so the optimizer sacrifices them across from the strongest opponent
  (the verdict still says leave). Unknown strength counts as diff 0
  and marks the advice `(rough)`; advice is suppressed while lookups
  are still pending, and omitted for incomplete/manual rosters.
- **Auto-off + auto-clear on game start** (⏹ Auto-off in game and
  🧹 Auto-clear toggles, both default ON, persisted): while scanning
  or screen watch is running and an automatically maintained roster
  (lobby feed or watch) is displayed, the desktop app checks the SC2
  client API every 5s; when a match has loaded (2+ players reported)
  it **stops scanning/watching** — *"Game started — scanning turned
  OFF to be kind to the APIs"* — and clears the roster so the next
  lobby starts clean. Manual/client-API rosters you pulled up
  yourself never trigger this, and SC2 not running is ignored
  silently. The web version has no client API, so it infers game
  start from sustained evidence instead: a full lobby vanishing from
  the feed (snapshot clock advanced, ~35s gone), or watch OCR seeing
  no lobby for ~20s after a full roster. One transient reading never
  triggers it; leaving a full lobby by hand eventually does — one
  click turns scanning back on. Web toggle: **Settings → Turn
  scanning/watch off when my game starts**.

- **Watch roster lifecycle**: slot-based reads (player/EMPTY/A.I./
  unknown per slot, race from the dropdown), EMPTY-slot occupancy
  ground truth (fewer names than slots-minus-EMPTY = incomplete
  read, held for re-OCR), a regression guard (a weaker read must
  repeat 3× before shrinking an established roster; ≥2 new names =
  new lobby, applies at once), fuzzy self-name matching (one OCR
  character off still counts as you), feed exact-name correction of
  OCR spellings on strong match, and a 60-second stale lag after
  the lobby disappears — roster kept, marked stale with countdown,
  for lobby-hop review, then cleared (game-start auto-off overrides
  the lag). **🧭 Lobby hops** keeps the last 8 lobbies this session
  (deduped by player-set fingerprint, 10-minute expiry, collapsed,
  one line each; full lobbies mark countdown/starting). **🐛 OCR
  debug** shows the boxes, decision, slots, and raw OCR text per
  pass. Periodic forced re-OCR (30s; 5s while a weaker read awaits
  confirmation) runs regardless of pixel signatures.

- **Speed**: the fast verdict renders from search results before
  enrichment starts; profile/games/early-gas sampling runs in the
  background with bounded concurrency (4 game-log fetches in
  flight, ds-rating request spacing respected) and never blocks
  the verdict. Leave/early-gas habits cache for 7 days locally
  (ratings 12h), so repeat opponents skip game-log sampling.
  Pure roster decision+guard+verdict work measures well under
  1ms; OCR pass duration shows in 🐛 OCR debug. The shared edge
  cache Worker lives in `worker/` (public ds-rating data only;
  see `worker/README.md` for deploy).

## Run it (Windows)

1. Install Python 3.9+ from https://www.python.org/downloads/
   (tick **"Add python.exe to PATH"**). No other dependencies for the core app.
2. Double-click **`run.bat`**. (Or: `python ds_scout.py` in this folder.)
3. Leave it running next to StarCraft II. Join a public Direct Strike lobby;
   stats appear as players join; the verdict lands ~1-3s after
   the final player joins (measured live).
   The window stays on top by default (toggle in the window). A second
   monitor is ideal; windowed/fullscreen-windowed SC2 also works.

There is no prebuilt `.exe`. If you want one, build it on your PC:
`pip install pyinstaller && pyinstaller --onefile --windowed ds_scout.py`

## Web version

**https://ace-scouts.github.io/ds-teammate-scout** — the same scout in your
browser, no install. Enter your BattleTag, join a public Direct Strike
lobby, get the same color-coded roster, lanes, score, verdict, ban list,
history, and sound alerts. Your tag/ban list/history/cache live in your
browser's localStorage; nothing is uploaded. Works on a phone, too.

Don't know your tag? The number sc2arcade lists for you (your "feed tag")
can differ from your Battle.net BattleTag number. While sitting in an open
public Direct Strike lobby, click **Don't know your feed tag? Find it**,
type just your player name, and click your exact feed tag from the
results — it fills in (and sets your region) for you.

The status line shows the feed snapshot's age (*"feed 40s old"*):
sc2arcade refreshes it only every ~30-50s, so a lobby you just created
may not appear until their next snapshot. To skip that wait — or for
private lobbies the feed never sees — use the screen controls at the
top of the page. **👁 Watch my screen** is the persistent version:
pick your StarCraft II window once (browsers deliberately cannot
preselect it for you — that choice is yours, by platform design; the
page only steers the picker toward window surfaces and excludes
itself) and the roster updates itself as players join/leave, even
while you alt-tab to the game. It re-reads the screen only when the
picture changes, supersedes the laggy feed while it can see a lobby,
and never wipes the roster when you tab into a game or menu. A
watch read only applies when your own name is in it and each team
block has at most 3 names — menu tabs and the lobby Settings panel
read as "players" otherwise, so those reads are rejected whole and
the feed keeps working. Your
preference to watch is remembered, so re-arming next session is one
click plus the picker. **📷 Scan my screen** reads a single frame
instead; pasting or dropping a lobby screenshot onto the page does
the same.

**OCR bounding boxes — two, one per team (on by default, no
setup):** watch/scan OCR and change detection only look inside two
boxes, one over each team panel, and each box is read separately —
which box a name is in decides its team, re-derived on every read,
so players switching teams (host moves included) and you switching
sides flip the readout correctly. Slot order in a box is lane
order. Menu tabs, the Settings panel, Premium Content, and the
bottom buttons are outside both boxes, so they can't be read as
players; host-added A.I. slots are filtered and never counted as
players. Defaults are calibrated from a real 3840×2160 full-screen
lobby (Team 1: left 3.5%–54.5%, top 12%–36.2%; Team 2: left
3.5%–54.5%, top 35%–59.2% — Settings starts at ~54.9%, just
outside). If your layout differs, click **🎯 Set OCR boxes** and
drag each box to move it (bottom-right corner resizes; live preview
while watching, one captured frame otherwise), or **↺ Reset OCR
boxes** to return to the defaults. Boxes save as frame fractions,
so resolution changes keep working. Full frame is available in the
panel but not recommended (team split then falls back to reading
the Team headers). Paste/drop screenshots are read whole, since
they may already be cropped. After an update, hard-refresh the
page (Ctrl+Shift+R) so the new version loads. OCR (Tesseract.js, loaded from CDN on first use only) runs
locally in your browser; frames are never uploaded, and sharing
stops when you toggle watch off, use Chrome's stop-sharing bar, or
close the tab. Watch uses some CPU while it's on. OCR misreads
happen — names land in the manual box so you can fix and re-look-up.
Background behavior depends on frame callbacks: in Chrome the watch
keeps running with the tab hidden; in browsers without
`requestVideoFrameCallback` it falls back to a timer, which hidden
tabs throttle hard, so background updates may lag there.

Honest differences from the desktop app:

- **CORS proxy required.** sc2arcade.com and ds-rating.com don't send CORS
  headers, so a web page can't call them directly — requests route through
  a proxy. Out of the box the page uses the project's own **Cloudflare
  Worker** (`ds-scout-proxy.ace-scouts.workers.dev`, allowlisted to
  sc2arcade.com + ds-rating.com), with a direct fetch and a few public
  proxies (allorigins, codetabs, corsproxy.io) as fallbacks. If you'd
  rather run your own Worker (free tier is plenty), create one with the
  snippet below, deploy it, and paste its URL
  (e.g. `https://your-worker.workers.dev/?url=`) into the page's
  **Settings → CORS proxy prefix** to override the default. The target
  URL is appended URL-encoded.

  ```js
  export default {
    async fetch(request) {
      const target = new URL(request.url).searchParams.get("url");
      if (!target) return new Response("missing ?url=", { status: 400 });
      const host = new URL(target).hostname;
      if (!["sc2arcade.com", "ds-rating.com"].includes(host)) {
        return new Response("host not allowed", { status: 403 });
      }
      const upstream = await fetch(target, {
        headers: { "User-Agent": "DS-Teammate-Scout (web)" },
      });
      const headers = new Headers(upstream.headers);
      headers.set("Access-Control-Allow-Origin", "*");
      return new Response(upstream.body,
                          { status: upstream.status, headers });
    },
  };
  ```

- **No client-API features.** A web page can't reach the SC2 client
  API on `localhost:6119`, so the in-game roster button is
  desktop-only, and auto-off on game start uses the sustained-
  evidence inference described above instead of the client API.
  Screen OCR works in the browser
  (above); the primary pre-game lobby-feed route — the whole point of
  the tool — works the same.

Source is in [`docs/`](docs/) (`index.html` + `style.css` + `app.js`,
no build step; Tesseract.js is the only external load, lazy, for
screen scan), served by GitHub Pages from this repo. **Maintainers:**
GitHub Pages serves `Cache-Control: max-age=600` and the three files
cache independently, so bump the `?v=` query on both asset references
in `docs/index.html` (`style.css?v=…`, `app.js?v=…`) on **every**
`docs/` change — otherwise users can get new HTML with stale JS/CSS
for up to 10 minutes.

## Fallbacks

- **Manual names**: type/paste names, one per line; a blank line separates
  your team from opponents. Click **Look up manual names**.
- **Ambiguous names**: if several NA players share a name and the match
  isn't confident, the row is flagged. **Double-click the row** to pick the
  right player; the pick is remembered in `cache.json`.
- **Screen watch / OCR** (optional, desktop + web): **👁 Watch my
  screen** is persistent — on desktop it grabs the whole screen every
  ~2.5s (keep the SC2 lobby visible; there is no window picker),
  OCRs only when the picture changes, and updates the roster as
  players join/leave, superseding the laggy feed while it can see a
  lobby. **📷 Scan my screen** reads one frame into the manual box
  for review (team-split with a blank line when the Team 1 / Team 2
  headers are read). The web version's **📷 Scan my screen** does the same from a
  browser screen-share frame or a pasted/dropped screenshot, and looks
  the names up immediately when the team split is read; **👁 Watch my
  screen** keeps the share alive and re-reads on change (see Web
  version above).
  Desktop watch/scan use the same two team OCR boxes as the web
  version (same calibrated defaults, on by default): **🎯 Set OCR
  boxes** opens a screenshot preview to move/resize each box (saved
  as frame fractions in `config.json` as `ocr_regions`; `null` =
  explicit full frame), **↺ Reset OCR boxes** restores the
  defaults. Only inside the boxes is OCR'd or change-checked, each
  box separately, so team switches flip assignment on the next
  read.
  Setup: `pip install Pillow pytesseract` and install the Tesseract binary
  from https://github.com/UB-Mannheim/tesseract/wiki (default install path
  is auto-detected by pytesseract only if it's on PATH — if not, add
  `C:\Program Files\Tesseract-OCR` to PATH). OCR is the least reliable
  route: stylized fonts, clan tags, and similar-looking characters
  (l/I/1, O/0) cause errors, and it reads whatever is on screen. Review
  names before looking up. `synthetic_lobby.png` is included to sanity-check
  OCR name extraction.
- **In-game client API** (bonus): button **In-game players (client API)**
  queries `http://127.0.0.1:6119/game`. This only works once a match has
  loaded — Blizzard's client API exposes no lobby roster, which is exactly
  why the sc2arcade feed is the primary route. It also gives **no team
  data** (just names), so the app cross-references the last lobby-feed
  roster to recover the Your team / Opponents split (colors, ban flags,
  and DS games carry over). If there's no lobby roster to cross-reference,
  everyone renders under an **IN GAME — TEAMS UNKNOWN** header with no
  team verdict, rather than falsely as your teammates. **🔍 Scan lobby
  now** switches back to the normal lobby split.

## Honest limits

- **Public lobbies only.** Private/invite lobbies don't appear in the
  sc2arcade open-lobbies feed; use manual entry or OCR there.
- **Feed lag.** sc2arcade observes lobbies externally on a ~30-50s
  cycle; their snapshot can lag reality by that much (the status line
  shows *"feed Ns old"*), so a lobby you just created — or one that
  fills and starts very fast — may appear late or only briefly.
  Polling is every 2s in a lobby, aligned to their refresh when idle.
  Screen OCR / watch (above) reads your own lobby instantly and has
  no lag.
- **Names are BattleTags** (`Name#1234`) in the feed; ds-rating is searched
  by the name part, preferring NA + exact match + most games. A player whose
  in-game character name differs from their BattleTag name, or a common name
  with several active NA players, can mismatch — that's what the ambiguous
  flag + double-click pick is for.
- **ds-rating coverage**: players with no uploaded replays won't be found
  ("not on ds-rating"), and some profiles have no current rating (shown as
  —). Ratings only move when replays are uploaded/parsed, so they can lag.
- **No game-file route exists** for lobby names: replay/battle-lobby records
  are only written at game start, and the client API (`/game`, `/ui`) does
  not expose lobby rosters. Verified against Blizzard/client-API references
  and community tooling; that's why this app uses the public lobby feed.

## Files

- `ds_scout.py` — the desktop app (stdlib only)
- `docs/` — the web version (static site for GitHub Pages, no build step)
- `run.bat` — Windows launcher
- `requirements.txt` — optional OCR deps only
- `test_ds_scout.py` — tests: `python test_ds_scout.py` (offline) or
  `python test_ds_scout.py --live` (real ds-rating + sc2arcade checks)
- `test_app.js` — web pure-logic tests: `node test_app.js` (offline)
- `cache.json` / `config.json` / `banlist.json` / `history.json` —
  created at runtime (lookups, picks, BattleTag, toggles, ban list,
  played-with history). Updating by unzipping over the folder
  preserves all four; the zip never contains them.
- `synthetic_lobby.png` — OCR test image

Everything runs locally. Network calls go only to sc2arcade.com,
ds-rating.com, and 127.0.0.1:6119. Nothing about you is uploaded anywhere.
Your `config.json`, `cache.json`, `banlist.json`, and `history.json` are
personal data — they're gitignored and should never be committed or shared.

## Disclaimer

Not affiliated with or endorsed by Blizzard Entertainment, ds-rating.com,
or sc2arcade.com. StarCraft II is a trademark of Blizzard Entertainment.
This tool only reads public data (sc2arcade's public lobby feed and
ds-rating's public player pages) and your own local SC2 client API. It
rate-limits its requests and caches aggressively — please keep it that way
if you fork it; those are small community sites. Stats can be incomplete
or stale (see "Honest limits" above); use your own judgment in lobbies.

## License

GPL-3.0 — see [LICENSE](LICENSE).
