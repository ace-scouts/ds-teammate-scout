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

console.log("web offline tests: ALL PASS");
