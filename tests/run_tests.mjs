/**
 * tests/run_tests.mjs
 * Automated deterministic verification suite for Spec 01 Acceptance Criteria (1..8)
 * plus deck integrity and multi-phase BOSS phase-cap truncation.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CoreEngine } from "../js/core/engine.js";
import { countSurvivorWounds } from "../js/core/combat.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const packPath = path.resolve(__dirname, "../data/modern_zombie_pack.json");
const gameData = JSON.parse(fs.readFileSync(packPath, "utf8"));

let passed = 0;
function test(name, fn) {
  try {
    fn();
    console.log(`✅ PASS: ${name}`);
    passed++;
  } catch (err) {
    console.error(`❌ FAIL: ${name}`);
    console.error(err);
    process.exitCode = 1;
  }
}

// 0. Data pack integrity (62 search cards, 42 spawn cards)
test("0. Data pack integrity: 62 searchDeck cards & 42 spawnDeck cards", () => {
  const eng = new CoreEngine(gameData, { seed: 42 });
  assert.equal(eng.state.searchDeck.length, 62, "searchDeck must have exactly 62 cards");
  assert.equal(eng.state.spawnDeck.length, 42, "spawnDeck must have exactly 42 cards");
  assert.equal(Object.keys(eng.state.survivors).length, 4, "default roster has 4 active survivors");
});

// 1. Official Ranged Target Priority vs Melee Free Selection
test("1. Ranged hits teammate first -> walker -> fatty/boss tie -> runner; Scope+Rifle ignores priority; Melee free select", () => {
  const eng = new CoreEngine(gameData, { seed: 1, diceQueue: [6, 6, 6, 6] });
  // Move Phil (pistol) to crossroad, Josh to alley_east (which has 1 fatty)
  eng.state.survivors.phil.zoneId = "zone_crossroad";
  eng.state.survivors.josh.zoneId = "zone_alley_east";
  // Place 1 walker and 1 runner alongside the existing fatty in alley_east
  eng.spawnEnemies("walker", 1, "zone_alley_east", { isNewSpawn: false });
  eng.spawnEnemies("runner", 1, "zone_alley_east", { isNewSpawn: false });

  // Give Phil shotgun (2 dice, 4+, dmg 2) in HAND 0
  eng.state.survivors.phil.slots[0] = { itemId: "shotgun", needsReload: false };
  eng.state.activeSurvivorId = "phil";
  eng.state.inspectedSurvivorId = "phil";

  // Shoot into zone_alley_east with 2 hits (diceQueue: [6, 6])
  let res = eng.dispatch({ type: "ATTACK", slotIndex: 0, targetZoneId: "zone_alley_east" });
  assert.equal(res.ok, true);
  // Hit #1 MUST hit teammate Josh first!
  assert.equal(eng.state.pendingDecision?.type, "ASSIGN_WOUND_TARGET");
  assert.deepEqual(eng.state.pendingDecision.candidateIds, ["josh"]);
  eng.dispatch({ type: "RESOLVE_WOUND_TARGET", survivorId: "josh" });
  assert.equal(countSurvivorWounds(eng.state.survivors.josh, gameData), 1);

  // Hit #2 MUST hit teammate Josh again (he's still alive at 1/2 wounds) -> Josh dies!
  assert.equal(eng.state.pendingDecision?.type, "ASSIGN_WOUND_TARGET");
  eng.dispatch({ type: "RESOLVE_WOUND_TARGET", survivorId: "josh" });
  assert.equal(eng.state.survivors.josh.alive, false);

  // Now shoot again (2 more hits: [6, 6]) -> Hit #1 kills walker (prio 1), Hit #2 kills fatty (prio 2), runner (prio 3) survives!
  eng.dispatch({ type: "ATTACK", slotIndex: 0, targetZoneId: "zone_alley_east" });
  const remaining = eng.state.enemies.filter((e) => e.zoneId === "zone_alley_east");
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0].enemyId, "runner");

  // Scope + Rifle ignores target priority & does not hit teammate
  const eng2 = new CoreEngine(gameData, { seed: 2, diceQueue: [6] });
  eng2.state.survivors.phil.zoneId = "zone_crossroad";
  eng2.state.survivors.josh.zoneId = "zone_alley_east";
  eng2.spawnEnemies("runner", 1, "zone_alley_east", { isNewSpawn: false });
  eng2.state.survivors.phil.slots[0] = { itemId: "rifle", needsReload: false };
  eng2.state.survivors.phil.slots[2] = { itemId: "scope", needsReload: false };
  eng2.dispatch({ type: "ATTACK", slotIndex: 0, targetZoneId: "zone_alley_east" });
  // Must prompt CHOOSE_ATTACK_TARGET (NOT ASSIGN_WOUND_TARGET) because SNIPER ignores priority
  assert.equal(eng2.state.pendingDecision?.type, "CHOOSE_ATTACK_TARGET");
  const runner = eng2.state.enemies.find((e) => e.enemyId === "runner" && e.zoneId === "zone_alley_east");
  eng2.dispatch({ type: "RESOLVE_ATTACK_TARGET", enemyInstanceId: runner.instanceId });
  assert.equal(countSurvivorWounds(eng2.state.survivors.josh, gameData), 0);
  assert.equal(eng2.state.enemies.some((e) => e.instanceId === runner.instanceId), false);
});

// 2. Deterministic Toughness bounce, Dual-wield, Reload & Auto-Reload, Craft Molotov
test("2. Toughness bounce, dual-wield machetes, flintlock reload/auto-reload, gasoline+bottle craft molotov", () => {
  const eng = new CoreEngine(gameData, { seed: 3, diceQueue: [6, 6, 6] });
  // Pistol (dmg 1) vs Fatty (toughness 2) in alley_east -> bounces 0 damage
  eng.state.survivors.phil.zoneId = "zone_crossroad";
  eng.dispatch({ type: "ATTACK", slotIndex: 0, targetZoneId: "zone_alley_east" });
  assert.equal(
    eng.state.enemies.filter((e) => e.zoneId === "zone_alley_east" && e.enemyId === "fatty").length,
    1,
    "Fatty must survive 1-damage pistol hit"
  );

  // Dual-wield machetes (2 dice total, dmg 2) on Amy in alley_east
  eng.state.survivors.phil.turnDone = true;
  eng.state.activeLocked = false;
  eng.state.activeSurvivorId = "amy";
  eng.state.inspectedSurvivorId = "amy";
  eng.state.survivors.amy.zoneId = "zone_alley_east";
  eng.state.survivors.amy.slots[1] = { itemId: "machete", needsReload: false };
  eng.spawnEnemies("walker", 1, "zone_alley_east", { isNewSpawn: false });
  // 2 dice -> both roll 6 -> kills both enemies (prompts choose target for 1st hit since 2 types)
  eng.dispatch({ type: "ATTACK", slotIndex: 0, targetZoneId: "zone_alley_east" });
  assert.equal(eng.state.pendingDecision?.type, "CHOOSE_ATTACK_TARGET");
  const fatty = eng.state.enemies.find((e) => e.zoneId === "zone_alley_east" && e.enemyId === "fatty");
  eng.dispatch({ type: "RESOLVE_ATTACK_TARGET", enemyInstanceId: fatty.instanceId });
  assert.equal(eng.state.enemies.filter((e) => e.zoneId === "zone_alley_east").length, 0);

  // Flintlock requires reload after firing, and auto-reloads at TURN_END_HOOKS
  const eng2 = new CoreEngine(gameData, { seed: 4, diceQueue: [6, 6] });
  eng2.state.survivors.phil.zoneId = "zone_crossroad";
  eng2.state.survivors.phil.slots[0] = { itemId: "flintlock", needsReload: false };
  eng2.dispatch({ type: "ATTACK", slotIndex: 0, targetZoneId: "zone_street_west" });
  assert.equal(eng2.state.survivors.phil.slots[0].needsReload, true);
  const blocked = eng2.dispatch({ type: "ATTACK", slotIndex: 0, targetZoneId: "zone_street_west" });
  assert.equal(blocked.ok, false, "Unreloaded flintlock must be blocked");
  // End player phase -> TURN_END_HOOKS auto-reloads flintlock
  eng2.dispatch({ type: "END_PLAYER_PHASE" });
  assert.equal(eng2.state.survivors.phil.slots[0].needsReload, false, "Flintlock must auto-reload at turn end");

  // Craft gasoline + glass_bottle -> molotov, then throw molotov to wipe zone including teammate
  const eng3 = new CoreEngine(gameData, { seed: 5 });
  eng3.state.survivors.phil.zoneId = "zone_crossroad";
  eng3.state.survivors.josh.zoneId = "zone_alley_east";
  eng3.spawnEnemies("abomination_boss", 1, "zone_alley_east", { isNewSpawn: false });
  eng3.state.survivors.phil.slots[0] = { itemId: "gasoline", needsReload: false };
  eng3.state.survivors.phil.slots[1] = { itemId: "glass_bottle", needsReload: false };
  const craftRes = eng3.dispatch({ type: "CRAFT", slotA: 0, slotB: 1 });
  assert.equal(craftRes.ok, true);
  assert.equal(eng3.state.survivors.phil.slots[0]?.itemId, "molotov");
  const throwRes = eng3.dispatch({ type: "ATTACK", slotIndex: 0, targetZoneId: "zone_alley_east" });
  assert.equal(throwRes.ok, true);
  assert.equal(eng3.state.enemies.filter((e) => e.zoneId === "zone_alley_east").length, 0);
  assert.equal(eng3.state.survivors.josh.alive, false, "Molotov must kill teammate in target zone");
});

// 3. Silent Crowbar vs Noisy Fire Axe door opening & First-open building spawn
test("3. Crowbar opens door silently (0 noise), Fire Axe opens noisily (1 noise), first open triggers armory spawn", () => {
  const eng = new CoreEngine(gameData, { seed: 6, noShuffle: true });
  // Doug has crowbar in HAND 0, starts in zone_safehouse
  eng.dispatch({ type: "SELECT_SURVIVOR", survivorId: "doug" });
  const doorIdx = eng.state.links.findIndex((l) => l.type === "DOOR");
  const beforeNoise = eng.state.zones.zone_safehouse.noiseTokens;
  const res = eng.dispatch({ type: "OPEN_DOOR", linkIndex: doorIdx });
  assert.equal(res.ok, true);
  assert.equal(eng.state.zones.zone_safehouse.noiseTokens, beforeNoise, "Crowbar openDoorNoise must be 0");
  assert.equal(eng.state.links[doorIdx].isOpen, true);
  // Card #1 (noShuffle) spawns 1 walker in BLUE tier inside zone_armory
  assert.equal(
    eng.state.enemies.filter((e) => e.zoneId === "zone_armory").length,
    1,
    "First door open must spawn enemies inside armory"
  );

  // Test Fire Axe produces 1 noise
  const eng2 = new CoreEngine(gameData, { seed: 7, noShuffle: true });
  eng2.dispatch({ type: "SELECT_SURVIVOR", survivorId: "josh" }); // Josh has fire_axe
  const res2 = eng2.dispatch({ type: "OPEN_DOOR", linkIndex: doorIdx });
  assert.equal(res2.ok, true);
  assert.equal(eng2.state.zones.zone_safehouse.noiseTokens, 1, "Fire Axe openDoorNoise must be 1");
});

// 4. Official Zombie Phase timing, Fatty escort, Max 1 Boss, Parity Split, Extra Activation (#37-40), Sewer Spawn (#41-42)
test("4. Runner 2nd action after all 1st actions, Fatty +2 walkers, Max 1 Boss overflow, Odd split adds mini, #38 Extra Activation, #41 Sewer Spawn", () => {
  // Fatty escort + Max 1 Abomination overflow
  const eng = new CoreEngine(gameData, { seed: 8 });
  const beforeCount = eng.state.enemies.length;
  eng.spawnEnemies("fatty", 1, "zone_crossroad", { isNewSpawn: true });
  // +1 fatty + 2 walkers = +3
  assert.equal(eng.state.enemies.length, beforeCount + 3, "Fatty spawn must include 2 escort walkers");

  eng.spawnEnemies("abomination_boss", 1, "zone_crossroad", { isNewSpawn: true });
  assert.equal(eng.state.enemies.filter((e) => e.enemyId === "abomination_boss").length, 1);
  // Second abomination must overflow into 1 fatty + 2 walkers
  const beforeOverflow = eng.state.enemies.length;
  eng.spawnEnemies("abomination_boss", 1, "zone_crossroad", { isNewSpawn: true });
  assert.equal(eng.state.enemies.filter((e) => e.enemyId === "abomination_boss").length, 1);
  assert.equal(eng.state.enemies.length, beforeOverflow + 3);

  // Odd parity split test: 1 walker at zone_crossroad with equal noise at street_west & alley_east
  const engSplit = new CoreEngine(gameData, { seed: 9 });
  engSplit.state.enemies = [];
  engSplit.state.survivors.phil.zoneId = "zone_street_west";
  engSplit.state.survivors.josh.zoneId = "zone_alley_east";
  engSplit.state.survivors.doug.alive = false;
  engSplit.state.survivors.amy.alive = false;
  // Place 1 walker at crossroad (LOS to both street_west and alley_east, both noise 1)
  engSplit.spawnEnemies("walker", 1, "zone_crossroad", { isNewSpawn: false });
  // Clear spawnPoints so spawn phase doesn't add extras
  engSplit.state.zones.zone_street_west.spawnPoint = false;
  engSplit.state.zones.zone_alley_east.spawnPoint = false;
  engSplit.dispatch({ type: "END_PLAYER_PHASE" });
  // 1 walker split across 2 branches -> adds 1 extra from supply -> 1 in street_west, 1 in alley_east!
  assert.equal(engSplit.state.enemies.filter((e) => e.zoneId === "zone_street_west").length, 1);
  assert.equal(engSplit.state.enemies.filter((e) => e.zoneId === "zone_alley_east").length, 1);

  // Runner 2nd action test: runner at street_west -> move 1 to crossroad -> move 2 to safehouse (where survivors are)
  const engRun = new CoreEngine(gameData, { seed: 10 });
  engRun.state.enemies = [];
  engRun.state.zones.zone_street_west.spawnPoint = false;
  engRun.state.zones.zone_alley_east.spawnPoint = false;
  engRun.spawnEnemies("runner", 1, "zone_street_west", { isNewSpawn: false });
  engRun.dispatch({ type: "END_PLAYER_PHASE" });
  assert.equal(engRun.state.enemies[0].zoneId, "zone_safehouse", "Runner must move 2 zones across 2 activation rounds");

  // Extra Activation card (#38 in YELLOW tier -> walkers activate extra time) & Sewer Spawn card (#41 -> zone_crossroad manhole)
  const engCards = new CoreEngine(gameData, { seed: 11 });
  engCards.state.enemies = [];
  engCards.state.survivors.phil.xp = 10; // YELLOW danger level
  engCards.spawnEnemies("walker", 1, "zone_street_west", { isNewSpawn: false });
  engCards.dispatch({ type: "QA_FORCE_SPAWN_CARD", cardNo: 38 });
  assert.equal(
    engCards.state.enemies[0].zoneId,
    "zone_crossroad",
    "Card #38 EXTRA_ACTIVATION must immediately move walker toward safehouse"
  );

  engCards.dispatch({ type: "QA_FORCE_SPAWN_CARD", cardNo: 41 });
  assert.equal(
    engCards.state.enemies.filter((e) => e.zoneId === "zone_crossroad" && e.isNewSpawn).length,
    1,
    "Card #41 SEWER_SPAWN must spawn at nearest manhole (zone_crossroad)"
  );
});

// 5. Search + Flashlight (2 draws), Ambush (isNewSpawn: false), Wound card slot occupancy & Hockey Mask 0 AP negate
test("5. Flashlight draws 2 cards, Ambush spawns active walker, Wound occupies slot, Hockey Mask 0 AP negates wound", () => {
  const eng = new CoreEngine(gameData, { seed: 12 });
  // Put 1 item + 1 AMBUSH on top of searchDeck
  eng.state.searchDeck.unshift(
    { type: "ITEM", itemId: "pan" },
    { type: "AMBUSH", enemyId: "walker", count: 1 }
  );
  // Doug starts with flashlight in BAG slot 2
  eng.dispatch({ type: "SELECT_SURVIVOR", survivorId: "doug" });
  const res = eng.dispatch({ type: "SEARCH" });
  assert.equal(res.ok, true);
  assert.equal(res.drawnItems.length, 1);
  assert.equal(res.ambushed, true);
  const ambushedWalker = eng.state.enemies.find((e) => e.zoneId === "zone_safehouse");
  assert.ok(ambushedWalker, "Ambush must spawn walker in current zone");
  assert.equal(ambushedWalker.isNewSpawn, false, "Ambush walker must NOT have isNewSpawn immunity");

  // Give Doug hockey_mask and trigger zombie phase -> ambushed walker attacks Doug -> use hockey_mask 0 AP to negate!
  eng.state.survivors.doug.slots[3] = { itemId: "hockey_mask", needsReload: false };
  eng.dispatch({ type: "END_PLAYER_PHASE" });
  assert.equal(eng.state.pendingDecision?.type, "ASSIGN_WOUND_TARGET");
  eng.dispatch({
    type: "RESOLVE_WOUND_TARGET",
    survivorId: "doug",
    useNegateItemSlot: 3,
  });
  assert.equal(countSurvivorWounds(eng.state.survivors.doug, gameData), 0, "Hockey mask must negate 1 wound");
  assert.equal(eng.state.survivors.doug.slots[3], null, "Hockey mask must be consumed");
});

// 6. Dual-Pointer State Isolation
test("6. Dual-pointer isolation: spending 1 AP locks activeSurvivorId, inspecting teammate is read-only", () => {
  const eng = new CoreEngine(gameData, { seed: 13 });
  assert.equal(eng.state.activeSurvivorId, "phil");
  eng.dispatch({ type: "MAKE_NOISE" }); // Phil spends 1 AP -> locked
  assert.equal(eng.state.activeLocked, true);
  eng.dispatch({ type: "INSPECT_SURVIVOR", survivorId: "josh" });
  assert.equal(eng.state.activeSurvivorId, "phil");
  assert.equal(eng.state.inspectedSurvivorId, "josh");
  const blocked = eng.dispatch({ type: "MAKE_NOISE" });
  assert.equal(blocked.ok, false, "Actions must be rejected while in read-only inspection mode");
  eng.dispatch({ type: "RETURN_TO_ACTIVE" });
  assert.equal(eng.state.inspectedSurvivorId, "phil");
  const allowed = eng.dispatch({ type: "MAKE_NOISE" });
  assert.equal(allowed.ok, true, "Returning to active survivor restores control");
});

// 7. Immediate Victory Condition (All Objectives Collected + All Alive Survivors at Exit)
test("7. Immediate victory declared as soon as objectives are collected and all alive survivors reach helipad", () => {
  const eng = new CoreEngine(gameData, { seed: 14 });
  // Collect both objectives
  eng.state.zones.zone_safehouse.objectives = [];
  eng.state.zones.zone_armory.objectives = [];
  eng.state.collectedObjectives = ["obj_med_supply", "obj_hard_drive"];
  // Place 3 survivors at helipad, 1 at crossroad
  eng.state.survivors.josh.zoneId = "zone_helipad";
  eng.state.survivors.doug.zoneId = "zone_helipad";
  eng.state.survivors.amy.zoneId = "zone_helipad";
  eng.state.survivors.phil.zoneId = "zone_crossroad";
  eng.state.activeSurvivorId = "phil";
  eng.state.inspectedSurvivorId = "phil";

  assert.equal(eng.state.phase, "PLAYER_PHASE");
  const moveRes = eng.dispatch({ type: "MOVE", targetZoneId: "zone_helipad" });
  assert.equal(moveRes.ok, true);
  assert.equal(eng.state.phase, "VICTORY", "Victory must trigger immediately upon final survivor reaching exit");
});

// 8. Multi-Phase BOSS Action-Boundary Phase-Cap Truncation (Future Fantasy/Sci-Fi readiness)
test("8. Multi-phase BOSS action-boundary phase-cap truncates overflow hits within same attack action", () => {
  const customData = JSON.parse(JSON.stringify(gameData));
  customData.enemies.test_dragon = {
    name: "測試紅龍",
    isBoss: true,
    supplyLimit: 1,
    actionsPerTurn: 1,
    xpReward: 10,
    targetPriority: 2,
    phases: [
      { hp: 2, toughness: 2, damage: 2, tags: ["GROUND"] },
      { hp: 3, toughness: 3, damage: 2, tags: ["AIRBORNE"] },
    ],
    visual: { shape: "OCTAGON", color: "#ef4444", label: "龍", sprite_sheet: null },
  };
  const eng = new CoreEngine(customData, { seed: 15, diceQueue: [6, 6, 6, 6, 6] });
  eng.state.enemies = [];
  eng.spawnEnemies("test_dragon", 1, "zone_safehouse", { isNewSpawn: false });
  // Chainsaw has 5 dice, damage 2 -> all 5 hit, phase 1 has 2 HP -> 3 overflow hits MUST be truncated!
  eng.state.survivors.phil.slots[0] = { itemId: "chainsaw", needsReload: false };
  eng.dispatch({ type: "ATTACK", slotIndex: 0, targetZoneId: "zone_safehouse" });
  const dragon = eng.state.enemies[0];
  assert.ok(dragon, "Dragon must survive into phase 2");
  assert.equal(dragon.phaseIndex, 1, "Dragon must transition to phase 2");
  assert.equal(dragon.hp, 3, "Phase 2 HP must remain untouched (3/3) due to phase-cap truncation");
});

console.log(`\n🎉 All ${passed} test suites completed!`);
