// Offline tests for the web version's pure logic (docs/app.js).
// Run: node test_app.js   (no network, no browser)
"use strict";
const assert = require("assert");
const app = require("./docs/app.js");

// --- menu screen (Custom > Arcade tabs/sub-tabs + chrome): no roster
const menuOcr = [
  "CAMPAIGN", "CO-OP", "VERSUS", "CUSTOM", "COLLECTION", "REPLAYS",
  "LOBBIES", "MELEE", "ARCADE", "CAMPAIGNS", "BOOKMARKS", "SEARCH",
  "GENRES", "MOD", "MAP", "Direct Strike",
].join("\n");
assert.deepStrictEqual(app.extractOcrGroups(menuOcr), []);
assert.strictEqual(
  app.watchRosterDecision(null, app.extractOcrGroups(menuOcr), "you")
    .action, "no-lobby");

// --- names read but self absent: never apply, even a clean 3v3
let d = app.watchRosterDecision(
  null, [["Alpha", "Bravo", "Charlie"], ["Delta", "Echo", "Foxtrot"]],
  "you");
assert.strictEqual(d.action, "no-lobby");
assert.strictEqual(d.reason, "self-absent");

// --- 6-name blocks (menu/settings pollution): unusable, never sliced
d = app.watchRosterDecision(
  null, [["You", "A", "B", "C", "D", "E"], ["F", "G", "H", "I", "J", "K"]],
  "you");
assert.strictEqual(d.action, "unusable");
assert.strictEqual(d.reason, "oversized");

// --- normal 3v3 with self still applies
d = app.watchRosterDecision(
  null, [["Alpha", "You", "Bravo"], ["Charlie", "Delta", "Echo"]], "you");
assert.strictEqual(d.action, "apply");
assert.deepStrictEqual(d.teams,
  [["Alpha", "You", "Bravo"], ["Charlie", "Delta", "Echo"]]);

// --- real lobby, Settings panel interleaved in OCR reading order:
// exact roster; (Pending..) player survives, settings chrome doesn't
const settingsLobbyOcr = [
  "CAMPAIGN", "VERSUS", "CUSTOM", "REPLAYS", "LOBBIES", "ARCADE",
  "CAMPAIGNS", "Team 1", "HostPlayer(Host)", "Settings", "Mode",
  "ndard", "<CLAN> You", "Standard", "Units", "MatePlayer",
  "Game Server", "Eastern", "Team 2", "PendingPlayer (Pending..)",
  "EMPTY", "EMPTY", "Premium", "Content", "BOOKMARKS",
].join("\n");
d = app.watchRosterDecision(
  null, app.extractOcrGroups(settingsLobbyOcr), "you");
assert.strictEqual(d.action, "apply", JSON.stringify(d));
assert.deepStrictEqual(d.teams,
  [["HostPlayer", "<CLAN> You", "MatePlayer"], ["PendingPlayer"]]);

// --- same lobby with a race-dropdown misread polluting the block:
// rejected whole (oversized), never a 4-6 man team
const polluted = settingsLobbyOcr.replace("Mode\n", "Randorr\nMode\n");
d = app.watchRosterDecision(null, app.extractOcrGroups(polluted), "you");
assert.strictEqual(d.action, "unusable");
assert.strictEqual(d.reason, "oversized");

// --- zero real ratings (winrate estimates only): verdict can't judge
// AND no stay/leave score, no win % — lines must not contradict
const gp = (name, rating, winrate) => ({
  name, query: name, found: true, rating, games: 500, winrate,
});
const unratedMine = [gp("You", null, "72.0%"), gp("MateA", null, "58.0%"),
                     gp("MateB", null, "50.0%")];
const unratedOpp = [gp("OppA", null, "28.0%"), gp("OppB", null, "42.0%"),
                    gp("OppC", null, "44.0%")];
const um = app.lobbyMetrics(unratedMine, unratedOpp, true);
assert.strictEqual(um.score, null);
assert.strictEqual(um.win_pct, null);
assert.ok(app.formatLobbyMetrics(um)
  .includes("unknown (too few ratings)"));
assert.ok(app.verdict(unratedMine, unratedOpp).includes("can't judge"));

// --- only YOUR rating in: verdict must not claim "no ratings"
const onlySelf = [gp("You", 6109), gp("MateA", null), gp("MateB", null)];
const v = app.verdict(onlySelf, unratedOpp);
assert.ok(v.startsWith("Only your rating found so far"), v);
assert.ok(!v.includes("No ratings"), v);

// --- estimates still refine a score when real ratings exist
const est = app.lobbyMetrics(
  [gp("You", 6109), gp("MateA", null, "57.0%"), gp("MateB", null, "48.9%")],
  [gp("OppA", 4500), gp("OppB", 4500), gp("OppC", 4500)]);
assert.notStrictEqual(est.score, null);
assert.ok(app.formatLobbyMetrics(est).includes("(rough — 2 of 6 unrated)"));

// --- OCR bounding box: default, crop math, clamping, fallback
// Default is the conservative photo-derived estimate (right edge
// 70%, bottom 70%): covers headers/names/race dropdowns, excludes
// Settings/tabs/buttons. Pending full-screen calibration.
assert.deepStrictEqual(app.DEFAULT_OCR_REGION,
  { x: 0.02, y: 0.14, w: 0.68, h: 0.56 });
assert.ok(app.DEFAULT_OCR_REGION.x + app.DEFAULT_OCR_REGION.w < 0.701);
assert.ok(app.ocrRegionLabel(app.DEFAULT_OCR_REGION)
  .includes("default lobby box"));
assert.ok(app.ocrRegionLabel(null).includes("full frame"));
// fractions -> pixels at 1920x1080 (resolution-independent)
assert.deepStrictEqual(
  app.ocrRegionPixels(app.DEFAULT_OCR_REGION, 1920, 1080),
  { sx: 38, sy: 151, sw: 1306, sh: 605 });
// same fractions at another resolution scale proportionally
assert.deepStrictEqual(
  app.ocrRegionPixels(app.DEFAULT_OCR_REGION, 1280, 720),
  { sx: 25, sy: 100, sw: 871, sh: 404 });
// full frame / invalid region -> whole frame; bad dims -> null
assert.deepStrictEqual(app.ocrRegionPixels(null, 800, 600),
  { sx: 0, sy: 0, sw: 800, sh: 600 });
assert.deepStrictEqual(app.ocrRegionPixels({ x: "no" }, 800, 600),
  { sx: 0, sy: 0, sw: 800, sh: 600 });
assert.strictEqual(app.ocrRegionPixels(app.DEFAULT_OCR_REGION, 0, 600),
  null);
// clamping: out-of-frame box is pulled inside, min size enforced
assert.deepStrictEqual(
  app.normalizeOcrRegion({ x: -0.5, y: 0.9, w: 3, h: 0.001 }),
  { x: 0, y: 0.9, w: 1, h: 0.03 });
assert.strictEqual(
  app.normalizeOcrRegion({ x: 0, y: 0, w: 1, h: 1 }), null);
assert.strictEqual(app.normalizeOcrRegion(null), null);
assert.strictEqual(app.normalizeOcrRegion({ x: NaN, y: 0, w: 1, h: 1 }),
  null);
// drag corners in any order; tiny drag keeps prior (null here)
assert.deepStrictEqual(
  app.ocrRegionFromDrag({ x: 0.7, y: 0.7 }, { x: 0.1, y: 0.2 }),
  { x: 0.1, y: 0.2, w: 0.6, h: 0.5 });
assert.deepStrictEqual(
  app.ocrRegionFromDrag({ x: 0.5, y: 0.5 }, { x: 0.5, y: 0.5 }),
  { x: 0.5, y: 0.5, w: 0.03, h: 0.03 });
assert.ok(app.ocrRegionEquals(app.DEFAULT_OCR_REGION,
                              { ...app.DEFAULT_OCR_REGION }));
assert.ok(!app.ocrRegionEquals(app.DEFAULT_OCR_REGION, null));
// signature/OCR input uses the crop: pixels outside the box are
// never in the rect the caller draws from (Settings at x>0.70 and
// tabs at y<0.14 are outside the default box at any resolution)
for (const [w, h] of [[1920, 1080], [2560, 1440], [1366, 768]]) {
  const r = app.ocrRegionPixels(app.DEFAULT_OCR_REGION, w, h);
  assert.ok(r.sx + r.sw <= Math.ceil(0.70 * w), `${w}x${h} right`);
  assert.ok(r.sy >= Math.floor(0.14 * h), `${w}x${h} top`);
  assert.ok(r.sy + r.sh <= Math.ceil(0.70 * h), `${w}x${h} bottom`);
}

console.log("web offline tests: ALL PASS");
