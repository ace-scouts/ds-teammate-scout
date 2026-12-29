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

// --- early double-gas: game-log parsing, aggregation, flag
{
  const log = `<table>
    <tr><td>00:19 gas 1 -50 <a href="/player/37518">Manwich</a></td></tr>
    <tr><td>00:29 gas 1 +389 <a href="/player/197450">ColourfoLife</a></td></tr>
    <tr><td>00:45 gas 2 +100 <a href="/player/197450">ColourfoLife</a></td></tr>
    <tr><td>01:00 gas 3 +50 <a href="/player/197450">ColourfoLife</a></td></tr>
    <tr><td>01:01 gas 4 +10 <a href="/player/197450">ColourfoLife</a></td></tr>
    <tr><td>03:02 ← cannon destroyed</td></tr>
    <tr><td>03:09 gas 1 +309 <a href="/player/141483">&lt;CO19&gt;&nbsp;Jonas</a></td></tr>
    <tr><td>09:23 bunker destroyed →</td></tr></table>`;
  assert.strictEqual(
    app.parseGameLogEarlyGas(log, "197450", "ColourfoLife"), 3);
  assert.strictEqual(
    app.parseGameLogEarlyGas(log, "141483", "<CO19> Jonas"), 0);
  assert.strictEqual(
    app.parseGameLogEarlyGas(log, "999999", "Nobody"), null);
  assert.strictEqual(app.parseGameLogEarlyGas(
    "<table><tr><td>00:10 gas 1 +300 &lt;CLAN&gt; Greedy</td></tr>" +
    "<tr><td>00:50 gas 2 +100 Greedy</td></tr></table>",
    null, "Greedy"), 2);
  assert.deepStrictEqual(app.parseGameIdsHtml(
    '<a href="/game/111">a</a><a href="/game/222">b</a>' +
    '<a href="/game/111">dup</a>'), ["111", "222"]);
  assert.deepStrictEqual(app.earlyDoubleGasStats([2, 0, 3, null, 1]),
    { early_double_gas_games: 2, early_gas_sampled_games: 4 });
  const greedy = { found: true, rating: 4000, games: 500,
    winrate: "50%", early_double_gas_games: 2,
    early_gas_sampled_games: 15 };
  assert.ok(app.playerFlags(greedy)
    .includes("⛽ early double-gas ×2/15"));
  assert.ok(!app.playerFlags({ ...greedy, early_double_gas_games: 1 })
    .some((f) => f.includes("double-gas")));
  assert.ok(!app.playerFlags({ found: true, rating: 4000, games: 500,
    winrate: "50%" }).some((f) => f.includes("double-gas")));
}
// --- leave risk: parse, thresholds, teammate-only
{
  const prof = app.parseProfileHtml(
    "other leaves 46 (30.9%) afk 7 (4.7%) region na");
  assert.strictEqual(prof.leave_rate, 30.9);
  assert.strictEqual(prof.afk_rate, 4.7);
  const leaver = { found: true, rating: 4000, games: 149,
    winrate: "50%", leave_rate: 30.9, afk_rate: 4.7 };
  assert.ok(app.playerFlags(leaver, true)
    .includes("⚠ leave risk (leaves 30.9%, afk 4.7%)"));
  assert.ok(!app.playerFlags(leaver, false)
    .some((f) => f.includes("leave risk")));
  assert.strictEqual(app.leaveRisk(
    { ...leaver, leave_rate: 2.5, afk_rate: 0 }), null);
  assert.strictEqual(app.leaveRisk({ ...leaver, games: 20 }), null);
  assert.strictEqual(app.leaveRisk({ games: 500 }), null);
}
// --- direct opponent + baseline
{
  const mine = [gp("Mate", 4000), gp("Jonas", 5818), gp("Mate2", 4000)];
  const opp = [gp("OppA", 4000),
    { ...gp("OppZ", 4500), main_commander: "zerg" }, gp("OppC", 4000)];
  const d = app.directOpponent(mine, opp, "Jonas");
  assert.strictEqual(d.name, "OppZ");
  assert.strictEqual(d.race, "zerg");
  const txt = app.directOpponentText(mine, opp, "Jonas");
  assert.ok(txt.includes(
    "🎯 Direct opponent: OppZ (zerg main, 4,500)"), txt);
  assert.ok(txt.includes("~76% (35-11)"), txt);
  const unknown = app.directOpponentText(mine,
    [gp("OppA", 4000), gp("OppB", 4500), gp("OppC", 4000)], "Jonas");
  assert.ok(unknown.includes("race unknown yet"), unknown);
  assert.ok(!unknown.includes("baseline"), unknown);
  assert.ok(app.verdict(mine, opp, "Jonas", true)
    .includes("Direct opponent"));
  assert.ok(!app.verdict(mine, opp, "Jonas", false)
    .includes("Direct opponent"));
  const lanes = app.laneMatchups(mine, opp, "Jonas");
  assert.ok(lanes[1].is_direct && !lanes[0].is_direct);
  assert.ok(app.laneText(lanes[1]).startsWith("🎯 "));
}
// --- watch regression guard
{
  const dec = (teams, prev = null) =>
    app.watchRosterDecision(prev, teams, "jonas", true);
  const full = [["Jonas", "ZeROW", "MateB"], ["OppA", "OppB", "OppC"]];
  const partial = [["Jonas", "ZeROW"], ["OppA", "OppB", "OppC"]];
  const guard = app.createWatchGuard();
  const g1 = app.guardWatchDecision(guard, dec(full));
  assert.strictEqual(g1.action, "apply");
  assert.strictEqual(g1.names.length, 6);
  const g2 = app.guardWatchDecision(guard, dec(partial, g1.key));
  assert.strictEqual(g2.action, "hold");
  assert.deepStrictEqual(g2.teams, full);
  const g3 = app.guardWatchDecision(guard, dec(full, g1.key));
  assert.strictEqual(g3.action, "unchanged");
  for (let i = 0; i < app.WATCH_SHRINK_CONFIRM_READS - 1; i++) {
    assert.strictEqual(
      app.guardWatchDecision(guard, dec(partial, g1.key)).action,
      "hold");
  }
  const g4 = app.guardWatchDecision(guard, dec(partial, g1.key));
  assert.strictEqual(g4.action, "apply");
  // Union merge (Dec 27): MateB unread twice with no EMPTY
  // evidence carries over instead of being cleared — the
  // roster stays 6 until EMPTY/a new lobby removes them.
  assert.strictEqual(g4.names.length, 6);
  assert.deepStrictEqual(g4.teams, full);
  // growth + team switch apply immediately (full read after
  // the merge is the same roster: unchanged, not a re-apply)
  const g5 = app.guardWatchDecision(guard, dec(full, g4.key));
  assert.strictEqual(g5.action, "unchanged");
  const switched = [["Jonas", "MateB", "OppA"], ["ZeROW", "OppB", "OppC"]];
  const g6 = app.guardWatchDecision(guard, dec(switched, g5.key));
  assert.strictEqual(g6.action, "apply");
  assert.deepStrictEqual(g6.teams, switched);
  // same-size changed names apply immediately, latest wins
  // (Josh Dec 24 01:01; was held as one-for-one degradation)
  const degraded = [["Jonas", "MateB", "OppA"], ["XSF", "OppB", "OppC"]];
  assert.strictEqual(
    app.guardWatchDecision(guard, dec(degraded, g6.key)).action, "apply");
  const newLobby = [["Jonas", "XDwowXD", "Xotag"],
                    ["Mogis", "RainWizard", "BloodStorm"]];
  const g8 = app.guardWatchDecision(guard, dec(newLobby, g6.key));
  assert.strictEqual(g8.action, "apply");
  // Jonas leaves: stale-lag keeps roster briefly (lobby hopping);
  // re-entering within lag applies normally
  const g9 = app.guardWatchDecision(guard,
    dec([["XDwowXD", "Xotag"], ["Mogis", "RainWizard"]], g8.key));
  assert.strictEqual(g9.action, "stale");
  assert.strictEqual(g9.reason, "self-absent");
  assert.deepStrictEqual(g9.teams, newLobby);
  assert.strictEqual(app.guardWatchDecision(guard,
    dec([["Jonas", "NewMate"], ["OppX", "OppY"]])).action, "apply");
  // photo layout: EMPTY + (Host) before race word
  assert.deepStrictEqual(app.teamsFromBoxTexts([
    "Jonas\n<CO19>\nProtoss\nXDwowXD Protoss\nEMPTY",
    "Mogis(Host) Random\nRainWizard Protoss\nBloodStorm Random"]),
    [["<CO19> Jonas", "XDwowXD"],
     ["Mogis", "RainWizard", "BloodStorm"]]);
  assert.deepStrictEqual(app.teamsFromBoxTexts([
    "XDwowXD Protoss\nXotag\n<DirekS>\nRandom\nEMPTY",
    "Mogis(Host) Random\nRainWizard Protoss\nBloodStorm Random"])[0],
    ["XDwowXD", "<DirekS> Xotag"]);
  // Union merge (Josh Dec 27: "OCR cleared my good data of
  // nosyturnip"): feed-seeded roster, weak OCR read missing
  // NosyTurnip and ZON — both carry over, nothing cleared.
  const gMerge = app.createWatchGuard();
  const feedRoster = [["NosyTurnip", "Jonas", "ZON"],
                      ["HappyBurrow"]];
  const m1 = app.guardWatchDecision(gMerge, dec(feedRoster));
  assert.strictEqual(m1.action, "apply");
  const weakRead = [["Jonas"], ["HappyBurrow"]];
  // First weak read holds (shrink confirms); the established
  // feed roster stays on screen, nothing cleared.
  const mHold = app.guardWatchDecision(gMerge,
    dec(weakRead, m1.key));
  assert.strictEqual(mHold.action, "hold");
  assert.deepStrictEqual(mHold.teams, feedRoster);
  // Confirming weak read applies WITH the union merge:
  // NosyTurnip and ZON carry over instead of vanishing.
  const m2 = app.guardWatchDecision(gMerge, dec(weakRead, m1.key));
  assert.strictEqual(m2.action, "apply");
  assert.deepStrictEqual(m2.teams, feedRoster);
  assert.strictEqual(m2.merged, 2);
  // EMPTY evidence removes a real leaver: ZON's slot reads
  // EMPTY, so ZON is not resurrected.
  const zonLeft = app.watchRosterDecision(m2.key,
    [["NosyTurnip", "Jonas"], ["HappyBurrow"]], "jonas", true,
    [{ empty: 1, ai: 0, expected: 2 },
     { empty: 2, ai: 0, expected: 1 }],
    [[{ name: "NosyTurnip", state: "player", race: null },
      { name: "Jonas", state: "player", race: null },
      { name: null, state: "empty", race: null }],
     [{ name: "HappyBurrow", state: "player", race: null },
      { name: null, state: "empty", race: null },
      { name: null, state: "empty", race: null }]]);
  // Shrink confirms once (hold keeps the merged roster),
  // then applies without resurrecting ZON.
  const m3hold = app.guardWatchDecision(gMerge, zonLeft);
  assert.strictEqual(m3hold.action, "hold");
  const m3 = app.guardWatchDecision(gMerge, zonLeft);
  assert.strictEqual(m3.action, "apply");
  assert.deepStrictEqual(m3.teams,
    [["NosyTurnip", "Jonas"], ["HappyBurrow"]]);
  // New lobby (<2 established names still read): no merge,
  // stale names do not follow Josh into the next lobby.
  const m4 = app.guardWatchDecision(gMerge,
    dec([["Jonas", "NewMate", "NewMate2"],
         ["OppX", "OppY", "OppZ"]], m3.key));
  assert.strictEqual(m4.action, "apply");
  assert.deepStrictEqual(m4.teams,
    [["Jonas", "NewMate", "NewMate2"], ["OppX", "OppY", "OppZ"]]);
}

// --- EMPTY-slot occupancy trigger (Josh, Dec 23 2026)
{
  const occ = app.boxOccupancyFromTexts([
    "Jonas Protoss\nXDwowXD Protoss\nEMPTY",
    "Mogis(Host) Random\nRainWizard Protoss\nBloodStorm Random"]);
  assert.deepStrictEqual(occ[0], { empty: 1, ai: 0, expected: 2 });
  assert.deepStrictEqual(occ[1], { empty: 0, ai: 0, expected: 3 });
  const occAi = app.boxOccupancyFromTexts(
    ["Jonas\nMate\nElite A.I.", ""]);
  assert.strictEqual(occAi[0].expected, 2);
  assert.strictEqual(occAi[0].ai, 1);
  const decOcc = (teams, occupancy, prev = null) =>
    app.watchRosterDecision(prev, teams, "jonas", true, occupancy);
  // 2 names + 1 EMPTY = complete, accepted at once
  const guard2 = app.createWatchGuard();
  const complete2 = decOcc(
    [["Jonas", "XDwowXD"], ["Mogis", "RainWizard", "BloodStorm"]], occ);
  assert.strictEqual(complete2.action, "apply");
  assert.strictEqual(
    app.guardWatchDecision(guard2, complete2).action, "apply");
  // established 3, then 2 names + 0 EMPTY = incomplete, hold 3
  const guard3 = app.createWatchGuard();
  const fullOcc = [{ empty: 0, ai: 0, expected: 3 },
                   { empty: 0, ai: 0, expected: 3 }];
  const full3 = decOcc(
    [["Jonas", "ZeROW", "MateB"], ["OppA", "OppB", "OppC"]], fullOcc);
  assert.strictEqual(
    app.guardWatchDecision(guard3, full3).action, "apply");
  const partialRead = decOcc(
    [["Jonas", "ZeROW"], ["OppA", "OppB", "OppC"]], fullOcc, full3.key);
  assert.strictEqual(partialRead.action, "partial");
  const held = app.guardWatchDecision(guard3, partialRead);
  assert.strictEqual(held.action, "hold");
  assert.strictEqual(held.names.length, 6);
  // EMPTY appearing = genuine leave: complete read, confirmed
  const leaveRead = decOcc(
    [["Jonas", "ZeROW"], ["OppA", "OppB", "OppC"]],
    [{ empty: 1, ai: 0, expected: 2 },
     { empty: 0, ai: 0, expected: 3 }], full3.key);
  assert.strictEqual(leaveRead.action, "apply");
  // shrink confirms once (Dec 24): partial counted once, EMPTY
  // appearing completes it and the removal accepts
  const accepted = app.guardWatchDecision(guard3, leaveRead);
  assert.strictEqual(accepted.action, "apply");
  assert.strictEqual(accepted.names.length, 5);
  // partial, nothing established: applies immediately (speed,
  // Josh Dec 23 23:41 — confirmation is only for shrink/removal)
  const guard4 = app.createWatchGuard();
  assert.strictEqual(
    app.guardWatchDecision(guard4, partialRead).action, "apply");
}


// --- solo-host lobby (Josh live bug, Dec 23 2026 23:32): exact
// debug raw box1 "Jonas(Host) <CO19> EMPTY EMPTY", box2 blank.
// Was classified no-lobby (names<2; blank box expected=3).
{
  const texts = ["Jonas(Host) <CO19> EMPTY EMPTY", ""];
  assert.deepStrictEqual(app.teamsFromBoxTexts(texts),
    [["<CO19> Jonas"], []]);
  assert.deepStrictEqual(app.boxOccupancyFromTexts(texts)[0],
    { empty: 2, ai: 0, expected: 1 });
  assert.deepStrictEqual(
    app.slotsFromBoxTexts(texts)[0].map((s) => s.state),
    ["player", "empty", "empty"]);
  const solo = app.watchRosterDecision(null,
    app.teamsFromBoxTexts(texts), "jonas", true,
    app.boxOccupancyFromTexts(texts), app.slotsFromBoxTexts(texts));
  assert.strictEqual(solo.action, "apply");
  assert.deepStrictEqual(solo.teams, [["<CO19> Jonas"], []]);
  const guardSolo = app.createWatchGuard();
  assert.strictEqual(
    app.guardWatchDecision(guardSolo, solo).action, "apply");
  // growth solo -> full applies immediately (superset)
  const fullOcc = [{ empty: 0, ai: 0, expected: 3 },
                   { empty: 0, ai: 0, expected: 3 }];
  const full = app.watchRosterDecision(solo.key,
    [["Jonas", "MateA", "MateB"], ["OppA", "OppB", "OppC"]],
    "jonas", true, fullOcc);
  assert.strictEqual(full.action, "apply");
  assert.strictEqual(
    app.guardWatchDecision(guardSolo, full).action, "apply");
  // lone self name with NO slot evidence stays no-lobby (menu)
  const lone = app.watchRosterDecision(null, [["Jonas"], []],
    "jonas", true, fullOcc, null);
  assert.strictEqual(lone.action, "no-lobby");
  // multiline form of the same lobby also registers
  const texts2 = ["Jonas(Host)\n<CO19>\nEMPTY\nEMPTY", ""];
  const solo2 = app.watchRosterDecision(null,
    app.teamsFromBoxTexts(texts2), "jonas", true,
    app.boxOccupancyFromTexts(texts2), app.slotsFromBoxTexts(texts2));
  assert.strictEqual(solo2.action, "apply");
}

// --- guard clear paths: never stale-forever
{
  const dec = (teams, prev = null, occ = null) =>
    app.watchRosterDecision(prev, teams, "jonas", true, occ);
  const full = [["Jonas", "ZeROW", "MateB"], ["OppA", "OppB", "OppC"]];
  const partial = [["Jonas", "ZeROW"], ["OppA", "OppB", "OppC"]];
  const guard = app.createWatchGuard();
  const t0 = 1000000000;
  const fullDec = dec(full);
  assert.strictEqual(
    app.guardWatchDecision(guard, fullDec, t0).action, "apply");
  const same = dec(full, fullDec.key);
  assert.strictEqual(
    app.guardWatchDecision(guard, same, t0 + 100000).action,
    "unchanged");
  const partialDec = dec(partial, fullDec.key);
  assert.strictEqual(
    app.guardWatchDecision(guard, partialDec, t0 + 200000).action,
    "hold");
  assert.strictEqual(app.guardWatchDecision(guard, partialDec,
    t0 + 100000 + app.WATCH_GUARD_STALE_MS + 1).action, "apply");
  // both boxes empty / all EMPTY clears
  const guard6 = app.createWatchGuard();
  app.guardWatchDecision(guard6, fullDec, t0);
  const emptyDec = dec([[], []], fullDec.key,
    [{ empty: 3, ai: 0, expected: 0 },
     { empty: 3, ai: 0, expected: 0 }]);
  assert.strictEqual(emptyDec.action, "no-lobby");
  // all-EMPTY: stale during lag, clear after lag expires
  assert.strictEqual(
    app.guardWatchDecision(guard6, emptyDec, t0 + 10000).action,
    "stale");
  assert.ok(guard6.appliedTeams);
  assert.strictEqual(app.guardWatchDecision(guard6, emptyDec,
    t0 + 10000 + app.WATCH_CLEAR_LAG_MS).action, "clear");
  assert.strictEqual(guard6.appliedTeams, null);
  assert.strictEqual(
    app.guardWatchDecision(guard6, partialDec, t0 + 11000).action,
    "apply");
  // sustained unusable clears
  const guard7 = app.createWatchGuard();
  app.guardWatchDecision(guard7, fullDec, t0);
  const unusable = { action: "unusable", reason: "oversized",
    key: null, teams: null, names: Array(8).fill("X") };
  let lastUnusable;
  for (let i = 0; i < app.WATCH_SHRINK_CONFIRM_READS; i++) {
    lastUnusable = app.guardWatchDecision(guard7, unusable, t0 + 10000);
  }
  assert.strictEqual(lastUnusable.action, "stale");
  assert.strictEqual(app.guardWatchDecision(guard7, unusable,
    t0 + 10000 + app.WATCH_CLEAR_LAG_MS).action, "clear");
  assert.strictEqual(guard7.appliedTeams, null);
  assert.strictEqual(
    app.guardWatchDecision(guard7, partialDec, t0 + 11000).action,
    "apply");
}

// --- fuzzy self, slots/races, hop history, feed cross-check
{
  assert.ok(app.ocrNameMatches("Jona5", "Jonas"));
  assert.ok(app.ocrNameMatches("<CO19> Jonas", "jonas"));
  assert.ok(!app.ocrNameMatches("ZeROW", "Jonas"));
  const slots = app.slotsFromBoxTexts([
    "TFinch(Host) Random\nOlivrKlozoff Terran\n<TKKL>\nalm Terran",
    "Jonas Protoss\n<CO19>\nDwilark Random\nEMPTY"]);
  assert.deepStrictEqual(slots[0].map((x) => [x.name, x.state, x.race]),
    [["TFinch", "player", "random"],
     ["OlivrKlozoff", "player", "terran"],
     ["alm", "player", "terran"]]);
  assert.deepStrictEqual(slots[1].map((x) => [x.name, x.state, x.race]),
    [["Jonas", "player", "protoss"],
     ["Dwilark", "player", "random"],
     [null, "empty", null]]);
  assert.strictEqual(app.slotTransition(slots[1][2],
    { name: "NewGuy", state: "player", race: "zerg" }), "joined");
  assert.strictEqual(app.slotTransition(slots[1][0],
    { name: null, state: "empty", race: null }), "left");
  assert.strictEqual(app.slotTransition(slots[1][0],
    { name: "Jona5", state: "player", race: "protoss" }), "same");
  // hop history: cap, dedupe, expire
  let hist = [];
  const t0 = 2000000000;
  for (let i = 0; i < 12; i++) {
    hist = app.recordHopHistory(hist,
      { teams: [["Jonas", "Mate" + i], ["Opp" + i]],
        verdict: "v" + i }, t0 + i * 1000);
  }
  assert.strictEqual(hist.length, app.HOP_HISTORY_CAP);
  hist = app.recordHopHistory(hist,
    { teams: [["Opp11"], ["Jonas", "Mate11"]], verdict: "again" },
    t0 + 20000);
  assert.strictEqual(hist.length, app.HOP_HISTORY_CAP);
  assert.strictEqual(hist[0].verdict, "again");
  assert.strictEqual(hist[0].visits, 2);
  hist = app.recordHopHistory(hist,
    { teams: [["Jonas"], ["Fresh"]], verdict: "new" },
    t0 + app.HOP_HISTORY_EXPIRE_MS + 30000);
  assert.strictEqual(hist.length, 1);
  // feed cross-check corrects OCR spelling only on strong match
  const cc = app.crossCheckFeedNames(
    [["Jona5", "XDwowXD"], ["Mogis", "RainWizard"]],
    [["Jonas", "XDwowXD"], ["Mogis", "RainWizard"]]);
  assert.strictEqual(cc.corrections, 1);
  assert.strictEqual(cc.teams[0][0], "Jonas");
  const cc2 = app.crossCheckFeedNames(
    [["Jona5"], ["Someone"]], [["Jonas"], ["Other"]]);
  assert.strictEqual(cc2.corrections, 0);
}


// --- Killpretty/lon live bug (Josh Dec 23 2026 23:41): split-paren
// host form dropped Killpretty, fragment "lon" became a player,
// Dreadzy joining never registered, growth partial held for
// confirmation ("way too slow").
{
  const box = "Team 1\nKillpretty (Host\nlon\nJonas";
  assert.deepStrictEqual(app.teamsFromBoxTexts([box, ""]),
    [["Killpretty", "Jonas"], []]);
  assert.deepStrictEqual(
    app.slotsFromBoxTexts([box, ""])[0].map((x) => x.name),
    ["Killpretty", "Jonas", null]);
  const box2 = "Team 1\nKillpretty (Host )\nlon\nJonas\nDreadzy";
  assert.deepStrictEqual(app.teamsFromBoxTexts([box2, ""]),
    [["Killpretty", "Jonas", "Dreadzy"], []]);
  // real short name with race word survives fragment filter
  assert.deepStrictEqual(
    app.extractOcrGroups("alm Terran\nJonas Protoss"),
    [["alm", "Jonas"]]);
  // growth partial vs established 1-player roster: instant apply
  const fullOcc = [{ empty: 0, ai: 0, expected: 3 },
                   { empty: 0, ai: 0, expected: 3 }];
  const guard = app.createWatchGuard();
  const solo = app.watchRosterDecision(null, [["Jonas"], []],
    "jonas", true, [{ empty: 2, ai: 0, expected: 1 }, fullOcc[1]]);
  assert.strictEqual(app.guardWatchDecision(guard, solo).action,
    "apply");
  const growth = app.watchRosterDecision(solo.key,
    [["Killpretty", "Jonas"], []], "jonas", true, fullOcc);
  assert.strictEqual(growth.action, "partial"); // EMPTY missed
  const t0 = Date.now();
  const applied = app.guardWatchDecision(guard, growth);
  assert.strictEqual(applied.action, "apply");
  assert.ok(Date.now() - t0 < 5, "growth apply must be instant");
  assert.deepStrictEqual(applied.teams, [["Killpretty", "Jonas"], []]);
  // same-size swap applies; true shrink still confirms
  const swap = app.watchRosterDecision(applied.key,
    [["Jonas", "Other"], []], "jonas", true, fullOcc);
  assert.strictEqual(
    app.guardWatchDecision(guard, swap).action, "apply");
  const shrink = app.watchRosterDecision(swap.key,
    [["Jonas"], []], "jonas", true,
    [{ empty: 2, ai: 0, expected: 1 }, fullOcc[1]]);
  assert.strictEqual(
    app.guardWatchDecision(guard, shrink).action, "hold");
}


// --- Lia fragment + same-size swap (Josh Dec 24 01:01): roster
// Jonas/SASSQUATCH/PROVENMLG, next read slots Lia/Jonas/PROVENMLG
// held by guard. Exact debug raw; private-lobby photo layout
// (names+clan only, no race dropdowns, MAKE PUBLIC, EMPTY x3,
// invented "yahoolian" not a player).
{
  const raw = "Lia\nrz g |\nJonas(Host)\n<CO19>\nF— re\n" +
    "@ ShssaUATOH\nPROVENMLG\n<M1A5US>\nRandom, WV";
  assert.deepStrictEqual(app.teamsFromBoxTexts([raw, ""], "jonas"),
    [["<CO19> Jonas", "ShssaUATOH", "<M1A5US> PROVENMLG"], []]);
  assert.deepStrictEqual(
    app.slotsFromBoxTexts([raw, ""])[0].map((x) => x.name),
    ["Jonas", "ShssaUATOH", "PROVENMLG"]);
  assert.ok(app.isOcrFragmentName("Lia"));
  assert.ok(!app.isOcrFragmentName("alm", true));
  assert.ok(!app.isOcrFragmentName("ACE"));
  const priv = ["Jonas(Host)\n<CO19>\nSASSQUATCH\nPROVENMLG\n" +
    "<M1A5US>\nyahoolian\nMAKE PUBLIC", "EMPTY\nEMPTY\nEMPTY"];
  assert.deepStrictEqual(app.teamsFromBoxTexts(priv, "jonas"),
    [["<CO19> Jonas", "SASSQUATCH", "<M1A5US> PROVENMLG"], []]);
  // same-size name change applies instantly; shrink holds;
  // self degraded beyond fuzzy holds even at same size
  const guard = app.createWatchGuard();
  const d1 = app.watchRosterDecision(null,
    [["Jonas", "SASSQUATCH", "PROVENMLG"], []], "jonas", true);
  assert.strictEqual(app.guardWatchDecision(guard, d1).action, "apply");
  const d2 = app.watchRosterDecision(d1.key,
    [["Jonas", "ShssaUATOH", "PROVENMLG"], []], "jonas", true);
  const t0 = Date.now();
  assert.strictEqual(app.guardWatchDecision(guard, d2).action, "apply");
  assert.ok(Date.now() - t0 < 5, "same-size apply must be instant");
  const d3 = app.watchRosterDecision(d2.key,
    [["Jonas", "PROVENMLG"], []], "jonas", true);
  assert.strictEqual(app.guardWatchDecision(guard, d3).action, "hold");
  const guard2 = app.createWatchGuard();
  app.guardWatchDecision(guard2, d1);
  const selfGone = { action: "apply", key: "x|", selfName: "jonas",
    teams: [["Jxnasx", "SASSQUATCH", "PROVENMLG"], []],
    names: ["Jxnasx", "SASSQUATCH", "PROVENMLG"] };
  assert.strictEqual(
    app.guardWatchDecision(guard2, selfGone).action, "hold");
}


// --- teerex chrome (Josh Dec 23 23:43): race text invented as
// player; EMPTY occupancy caps names per team.
{
  const texts = ["Jonas Protoss\nSkipper Terran\nteerex\nEMPTY",
                 "Dreadzy Zerg\nOppB Terran\nOppC Random"];
  assert.deepStrictEqual(app.teamsFromBoxTexts(texts, "jonas"),
    [["Jonas", "Skipper"], ["Dreadzy", "OppB", "OppC"]]);
  assert.deepStrictEqual(
    app.slotsFromBoxTexts(texts)[0].map((x) => x.name),
    ["Jonas", "Skipper", null]);
  assert.ok(app.isOcrChromeFuzzy("teerex"));
  assert.ok(!app.isOcrChromeFuzzy("Dreadzy"));
  // excess names trimmed to occupancy, self survives
  assert.deepStrictEqual(
    app.trimNamesToCap(["teerex", "Jonas", "Skipper", "ExtraLong"],
      2, "jonas"), ["Jonas", "Skipper"]);
}


// --- per-slot OCR helpers (research recs 1-4, Dec 24 A/B)
{
  const slots = app.slotCropRegions(app.DEFAULT_OCR_REGIONS[0]);
  assert.strictEqual(slots.length, 3);
  assert.ok(slots[0].y < slots[1].y && slots[1].y < slots[2].y);
  // name column excludes portrait (left) and race dropdown (right)
  assert.ok(slots[0].x > app.DEFAULT_OCR_REGIONS[0].x);
  assert.ok(slots[0].x + slots[0].w <
            app.DEFAULT_OCR_REGIONS[0].x +
            app.DEFAULT_OCR_REGIONS[0].w * 0.75);
  assert.strictEqual(app.OCR_SLOT_PSM, "7");
  assert.strictEqual(app.OCR_DAWG_CONFIG.load_system_dawg, "0");
  const data = { blocks: [{ paragraphs: [{ lines: [
    { words: [{ text: "Jonas(Host)", confidence: 87 },
              { text: "yahoolian", confidence: 42 }] },
    { words: [{ text: "EMPTY", confidence: 96 }] }] }] }] };
  assert.deepStrictEqual(
    app.ocrWordsFromData(data).map((w) => w.text),
    ["Jonas(Host)", "EMPTY"]);
  assert.strictEqual(app.ocrTextFromData(data), "Jonas(Host)\nEMPTY");
  assert.strictEqual(app.ocrUpscaleFactor(55), 2);   // 1080p slot
  assert.strictEqual(app.ocrUpscaleFactor(110), 1);  // 4K slot
  assert.strictEqual(app.WATCH_SHRINK_CONFIRM_READS, 2);
  // Dec 24 live failure: confidence rescue + offset-tolerant crop
  const weak = { blocks: [{ paragraphs: [{ lines: [
    { words: [{ text: "UnhappyPanda", confidence: 44 }] }] }] }] };
  assert.strictEqual(app.ocrTextFromData(weak), "UnhappyPanda");
  const weaker = { blocks: [{ paragraphs: [{ lines: [
    { words: [{ text: "junk", confidence: 20 }] }] }] }] };
  assert.strictEqual(app.ocrTextFromData(weaker), "");
  assert.ok(slots[0].h > app.DEFAULT_OCR_REGIONS[0].h * 0.275 * 0.7);
  assert.ok(slots[2].y + slots[2].h <=
            app.DEFAULT_OCR_REGIONS[0].y +
            app.DEFAULT_OCR_REGIONS[0].h + 1e-9);
  // Dec 25 live miss: short clanless "Ares" (Team 2 slot 1)
  // dropped, 5/6 read. Clanless names sit centered in the row
  // (glyph bottom ~62% of band); crop must end well below that
  // yet above the next band.
  const box = app.DEFAULT_OCR_REGIONS[1];
  const s0 = app.slotCropRegions(box)[0];
  const bottomBandPct = ((s0.y + s0.h - box.y) / box.h - 0.17) /
    0.275;
  assert.ok(bottomBandPct > 0.85 && bottomBandPct < 1,
    `slot crop bottom at ${bottomBandPct} of band`);
  // Rescue suppression: high-conf clan word must not block
  // rescue of a 35-59 name in the same crop.
  const ares = { blocks: [{ paragraphs: [{ lines: [
    { words: [{ text: "<CO19>", confidence: 90 },
              { text: "Ares", confidence: 45 }] }] }] }] };
  assert.ok(app.ocrTextFromData(ares).includes("Ares"));
  // ...but a weak invented word beside a strong real name
  // still stays out (yahoolian guard above), and EMPTY counts
  // as evidence so no rescue invents a name into an empty slot.
  const emptySlot = { blocks: [{ paragraphs: [{ lines: [
    { words: [{ text: "EMPTY", confidence: 95 },
              { text: "yahoolian", confidence: 42 }] }] }] }] };
  assert.strictEqual(app.ocrTextFromData(emptySlot), "EMPTY");
  // Full Dec 25 lobby parses 6/6, Ares included.
  assert.deepStrictEqual(app.teamsFromBoxTexts(
    ["kegster\nMiVaTi\nHoppe", "Ares\nJonas\nBLITZ"], "jonas"),
    [["kegster", "MiVaTi", "Hoppe"],
     ["Ares", "Jonas", "BLITZ"]]);
  // Dec 27 live miss: color crop at 1920-wide frame scale read
  // "Gi:21" for Jonas(Host); grayscale read 92. Preprocess must
  // strip chroma (cyan name on navy) before OCR.
  const px = new Uint8ClampedArray([
    120, 200, 230, 255,   // cyan-ish name pixel
    10, 25, 45, 255,      // navy panel pixel
  ]);
  app.ocrGrayscaleRgba(px);
  assert.strictEqual(px[0], px[1]);
  assert.strictEqual(px[1], px[2]);
  assert.strictEqual(px[4], px[5]);
  assert.strictEqual(px[5], px[6]);
  assert.strictEqual(px[3], 255);  // alpha untouched
  assert.ok(px[0] > px[4]);       // name stays brighter
  // Dec 28 live: Jonas slot crop read only "<CO19> )", Potato and
  // OguriCap read clean; box fallback tied 2-2 and slot text won,
  // so self went absent and the roster froze stale. Box text
  // containing self must win the tie.
  const slotTie = "<CO19> )\nPotato\nOguriCap Pending...";
  const boxTie = "Team 1\nJonas (Host)\nPotato\nOguriCap";
  assert.strictEqual(
    app.chooseBoxOcrText(slotTie, boxTie, "jonas"), boxTie);
  // Tie without self in either: slot text keeps lane order.
  assert.strictEqual(app.chooseBoxOcrText(
    "Potato\nOguriCap", "OguriCap\nPotato", "jonas"),
    "Potato\nOguriCap");
  // More box names still wins outright.
  assert.strictEqual(app.chooseBoxOcrText(
    "Potato", "Potato\nOguriCap", "jonas"),
    "Potato\nOguriCap");
  // Dec 28 live again: Jonas row reads only "<CO19> )" in slot
  // AND box text; orion/ColSanders/Bennystoops read clean.
  // Clan-only slot in exactly one box, self absent = self.
  assert.deepStrictEqual(app.teamsFromBoxTexts(
    ["<CO19> )\norion\nColSanders",
     "Bennystoops\nEMPTY\nEMPTY"], "jonas"),
    [["jonas", "orion", "ColSanders"], ["Bennystoops"]]);
  // Clan-only lines in both boxes: ambiguous, no inference.
  assert.deepStrictEqual(app.teamsFromBoxTexts(
    ["<CO19> )\norion", "<XYZ> )\nBennystoops"], "jonas"),
    [["orion"], ["Bennystoops"]]);
  // Self already read: no inference, no duplicate.
  assert.deepStrictEqual(app.teamsFromBoxTexts(
    ["Jonas (Host)\n<CO19> )\norion", "EMPTY"], "jonas"),
    [["Jonas", "orion"], []]);
  // Watchdog (promised Dec 28): a busy OCR pass past the stall
  // budget is hung; a normal ~0.5s pass and an idle watch are not.
  const t0 = 1000000;
  assert.strictEqual(app.watchOcrStalled(
    { ocrBusy: true, ocrStartedAt: t0 },
    t0 + app.WATCH_OCR_STALL_MS - 1), false);
  assert.strictEqual(app.watchOcrStalled(
    { ocrBusy: true, ocrStartedAt: t0 },
    t0 + app.WATCH_OCR_STALL_MS), true);
  assert.strictEqual(app.watchOcrStalled(
    { ocrBusy: false, ocrStartedAt: t0 },
    t0 + app.WATCH_OCR_STALL_MS * 4), false);
  assert.strictEqual(app.watchOcrStalled(null, t0), false);
  // Stale-clear lag enforced from the frame loop when the
  // background timer throttles: expires only with a roster held
  // stale for the full lag.
  assert.strictEqual(app.watchStaleExpired(
    { hasRoster: true, guard: { staleSince: t0 } },
    t0 + app.WATCH_CLEAR_LAG_MS - 1), false);
  assert.strictEqual(app.watchStaleExpired(
    { hasRoster: true, guard: { staleSince: t0 } },
    t0 + app.WATCH_CLEAR_LAG_MS), true);
  assert.strictEqual(app.watchStaleExpired(
    { hasRoster: true, guard: { staleSince: null } },
    t0 + app.WATCH_CLEAR_LAG_MS * 4), false);
  assert.strictEqual(app.watchStaleExpired(
    { hasRoster: false, guard: { staleSince: t0 } },
    t0 + app.WATCH_CLEAR_LAG_MS), false);
}


// Cloudflare Worker default first, always (Josh Dec 23 23:46)
assert.ok(app.AUTO_PROXIES[0].includes("ds-scout-proxy"));
assert.ok(!app.AUTO_PROXIES.some((p) => p.includes("corsproxy")));

// --- performance guards: fast path never awaits enrichment;
// pure roster/verdict work stays far under countdown budget
{
  let inFlight = 0, maxInFlight = 0;
  return app.mapWithConcurrency(
    Array.from({ length: 15 }, (_, i) => i),
    app.EARLY_GAS_CONCURRENCY, async (i) => {
      inFlight++; maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 1));
      inFlight--; return i * 2;
    }).then((out) => {
      assert.ok(maxInFlight <= app.EARLY_GAS_CONCURRENCY);
      assert.strictEqual(out[14], 28);
      assert.ok(app.habitCacheFresh(
        { _habit_ts: Date.now() / 1000,
          early_gas_sampled_games: 15 }));
      assert.ok(!app.habitCacheFresh(
        { _habit_ts: Date.now() / 1000 - app.HABIT_CACHE_TTL - 1,
          early_gas_sampled_games: 15 }));
      const texts = [
        "TFinch(Host) Random\nOlivrKlozoff Terran\nalm Terran",
        "Jonas Protoss\nDwilark Random\nEMPTY"];
      const t0 = Date.now();
      for (let i = 0; i < 2000; i++) {
        const d = app.watchRosterDecision(null,
          app.teamsFromBoxTexts(texts), "jonas", true,
          app.boxOccupancyFromTexts(texts),
          app.slotsFromBoxTexts(texts));
        app.guardWatchDecision(app.createWatchGuard(), d);
      }
      const perOpMs = (Date.now() - t0) / 2000;
      assert.ok(perOpMs < 5,
        `decision+guard ${perOpMs}ms/op exceeds 5ms budget`);
      console.log("web offline tests: ALL PASS");
    });
}
