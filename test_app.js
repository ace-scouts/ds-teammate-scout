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

// --- OCR bounding boxes: two team boxes, crop, team assignment
// Calibrated from Josh's 3840x2160 full-screen shot: panels
// x 0.044-0.537, Team 1 y 0.130-0.352, Team 2 y 0.360-0.582,
// Settings starts x 0.549. Right edge 0.545 excludes Settings.
assert.deepStrictEqual(app.DEFAULT_OCR_REGIONS, [
  { x: 0.035, y: 0.120, w: 0.510, h: 0.242 },
  { x: 0.035, y: 0.350, w: 0.510, h: 0.242 }]);
for (const r of app.DEFAULT_OCR_REGIONS) {
  assert.ok(r.x + r.w < 0.549, "right edge left of Settings");
}
assert.ok(app.ocrRegionsLabel(app.DEFAULT_OCR_REGIONS)
  .includes("default team boxes"));
assert.ok(app.ocrRegionsLabel(null).includes("full frame"));
assert.strictEqual(app.normalizeOcrRegions(null), null);
assert.strictEqual(app.normalizeOcrRegions([{ x: 0.1 }]), null);
assert.deepStrictEqual(
  app.ocrRegionPixels(app.DEFAULT_OCR_REGIONS[0], 1920, 1080),
  { sx: 67, sy: 129, sw: 980, sh: 262 });
assert.deepStrictEqual(
  app.ocrRegionPixels(app.DEFAULT_OCR_REGIONS[1], 1920, 1080),
  { sx: 67, sy: 378, sw: 980, sh: 262 });
assert.deepStrictEqual(
  app.ocrRegionPixels(app.DEFAULT_OCR_REGIONS[0], 1280, 720),
  { sx: 44, sy: 86, sw: 654, sh: 175 });
assert.deepStrictEqual(
  app.ocrRegionPixels(app.DEFAULT_OCR_REGIONS[0], 3840, 2160),
  { sx: 134, sy: 259, sw: 1959, sh: 523 });
assert.deepStrictEqual(app.ocrRegionPixels(null, 800, 600),
  { sx: 0, sy: 0, sw: 800, sh: 600 });
assert.deepStrictEqual(app.ocrRegionPixels({ x: "no" }, 800, 600),
  { sx: 0, sy: 0, sw: 800, sh: 600 });
assert.strictEqual(
  app.ocrRegionPixels(app.DEFAULT_OCR_REGIONS[0], 0, 600), null);
assert.deepStrictEqual(
  app.normalizeOcrRegion({ x: -0.5, y: 0.9, w: 3, h: 0.001 }),
  { x: 0, y: 0.9, w: 1, h: 0.03 });
assert.strictEqual(
  app.normalizeOcrRegion({ x: 0, y: 0, w: 1, h: 1 }), null);
assert.deepStrictEqual(
  app.ocrRegionFromDrag({ x: 0.7, y: 0.7 }, { x: 0.1, y: 0.2 }),
  { x: 0.1, y: 0.2, w: 0.6, h: 0.5 });
assert.ok(app.ocrRegionsEqual(app.DEFAULT_OCR_REGIONS,
  app.DEFAULT_OCR_REGIONS.map((r) => ({ ...r }))));
assert.ok(!app.ocrRegionsEqual(app.DEFAULT_OCR_REGIONS, null));
// Settings/tabs/buttons outside both boxes at any resolution
for (const [w, h] of [[1920, 1080], [2560, 1440], [3840, 2160]]) {
  for (const region of app.DEFAULT_OCR_REGIONS) {
    const r = app.ocrRegionPixels(region, w, h);
    assert.ok(r.sx + r.sw <= Math.ceil(0.545 * w), `${w}x${h} right`);
    assert.ok(r.sy >= Math.floor(0.12 * h), `${w}x${h} top`);
    assert.ok(r.sy + r.sh <= Math.ceil(0.592 * h), `${w}x${h} bottom`);
  }
}
// box identity = team assignment, no Team headers needed; slot
// order preserved; EMPTY and host-added A.I. slots are not players
assert.deepStrictEqual(app.teamsFromBoxTexts([
  "Jonas(Host)\n<CO19>\nMateA Protoss\nEMPTY",
  "OppA Zerg\nElite A.I.\nComputer\nOppB Terran"]),
  [["<CO19> Jonas", "MateA"], ["OppA", "OppB"]]);
assert.deepStrictEqual(app.extractNamesFromOcr(
  "Add A.I.\nAdd Player\nVery Hard A.I.\nRealName"), ["RealName"]);
// team switch: same name moving boxes flips assignment next read;
// Josh switching boxes flips your-team/opponents orientation
{
  const before = app.watchRosterDecision(null,
    app.teamsFromBoxTexts(["Jonas\nSwitcher", "OppA"]), "jonas", true);
  assert.strictEqual(before.action, "apply");
  assert.deepStrictEqual(before.teams,
    [["Jonas", "Switcher"], ["OppA"]]);
  const after = app.watchRosterDecision(before.key,
    app.teamsFromBoxTexts(["Jonas", "OppA\nSwitcher"]), "jonas", true);
  assert.strictEqual(after.action, "apply");
  assert.deepStrictEqual(after.teams,
    [["Jonas"], ["OppA", "Switcher"]]);
  const selfSwitched = app.watchRosterDecision(after.key,
    app.teamsFromBoxTexts(["OppA\nSwitcher", "Jonas\nMateB"]),
    "jonas", true);
  assert.deepStrictEqual(selfSwitched.teams,
    [["Jonas", "MateB"], ["OppA", "Switcher"]]);
  // empty opponent box is a real empty team, not collapsed away
  const filling = app.watchRosterDecision(null,
    [["Jonas", "MateA"], []], "jonas", true);
  assert.deepStrictEqual(filling.teams, [["Jonas", "MateA"], []]);
  // AI slots don't count toward roster completeness
  const aiLobby = app.watchRosterDecision(null,
    app.teamsFromBoxTexts(["Jonas\nMateA\nMateB",
                           "OppA\nOppB\nElite A.I."]), "jonas", true);
  assert.strictEqual(aiLobby.names.length, 5);
}
// per-box signatures: only changed box flags
{
  const sig = (v) => app.frameSignature(
    new Uint8ClampedArray(4 * 4).fill(v), 2, 2);
  assert.deepStrictEqual(
    app.signaturesChanged([sig(0), sig(255)], [sig(0), sig(0)]),
    [false, true]);
  assert.deepStrictEqual(app.signaturesChanged([sig(0)], null),
    [true]);
}

console.log("web offline tests: ALL PASS");
