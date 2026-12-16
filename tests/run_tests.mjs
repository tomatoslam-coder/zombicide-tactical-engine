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
import { getSurvivorUnlockedEffects } from "../js/core/topology.js";
import {
  TileAssembler,
  computeHordeScatterPositions,
  pointInPolygon,
  rotateEdgePort,
  rotatePoint,
} from "../js/core/tile_assembler.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const packPath = path.resolve(__dirname, "../data/modern_zombie_pack.json");
const gameData = JSON.parse(fs.readFileSync(packPath, "utf8"));
const tileDefsPath = path.resolve(__dirname, "../data/tile_definitions.json");
const tileDefinitions = JSON.parse(fs.readFileSync(tileDefsPath, "utf8"));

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

// Load missions_01_10.json for Mission & Vehicle Hook tests
const missionsPath = path.resolve(__dirname, "../data/missions_01_10.json");
const missionsPack = JSON.parse(fs.readFileSync(missionsPath, "utf8"));
const missionsById = Object.fromEntries(missionsPack.missions.map((m) => [m.id, m]));

// 9. CoreEngine.applyMission & mysteryPool overlay across all 10 missions
test("9. CoreEngine.applyMission overlays all 10 missions cleanly and shuffles mysteryPool onto mystery objectives", () => {
  for (const m of missionsPack.missions) {
    const eng = new CoreEngine(gameData, { seed: 100 + m.number, mission: m, tileDefinitions });
    assert.equal(eng.state.phase, "PLAYER_PHASE");
    assert.ok(Object.keys(eng.state.zones).length > 0, `${m.id} must have zones`);
    assert.ok(Array.isArray(eng.state.boardTiles) && eng.state.boardTiles.length > 0, `${m.id} must have boardTiles`);
    for (const surv of Object.values(eng.state.survivors)) {
      assert.ok(eng.state.zones[surv.zoneId], `${m.id} survivor ${surv.id} must spawn in a valid zone`);
    }
  }

  // Mission 09 mysteryPool assignment
  const engM9 = new CoreEngine(gameData, { seed: 99, mission: missionsById.mission_09, tileDefinitions });
  const allObjs = Object.values(engM9.state.zones).flatMap((z) => z.objectives || []);
  const recruitObjs = allObjs.filter((o) => o.onActivateEffect === "RECRUIT_RANDOM_SURVIVOR");
  const blueObjs = allObjs.filter((o) => o.unlocksColor === "BLUE");
  assert.equal(recruitObjs.length, 3, "Mission 09 must assign 3 RECRUIT_RANDOM_SURVIVOR mystery objectives");
  assert.equal(blueObjs.length, 1, "Mission 09 must assign 1 BLUE unlock mystery objective");
});

// 10. Color-locked doors block OPEN_DOOR until unlocksColor objective activates doors & spawnPointColor
test("10. Color-locked door blocks OPEN_DOOR until unlocksColor objective unlocks door & activates colored spawn", () => {
  const eng = new CoreEngine(gameData, { seed: 20, mission: missionsById.mission_08, tileDefinitions });
  const blueLinkIdx = eng.state.links.findIndex((l) => l.lockColor === "BLUE");
  assert.ok(blueLinkIdx !== -1, "Mission 08 must have a BLUE locked door");
  const blueLink = eng.state.links[blueLinkIdx];

  // Move Doug (crowbar) adjacent to blue locked door
  eng.dispatch({ type: "SELECT_SURVIVOR", survivorId: "doug" });
  eng.state.survivors.doug.zoneId = blueLink.from;
  const blocked = eng.dispatch({ type: "OPEN_DOOR", linkIndex: blueLinkIdx });
  assert.equal(blocked.ok, false, "BLUE locked door must block OPEN_DOOR before unlock");

  // Inactive BLUE spawn must not spawn during SPAWN_PHASE
  const blueSpawnZone = Object.values(eng.state.zones).find((z) => z.spawnPointColor === "BLUE");
  assert.ok(blueSpawnZone, "Mission 08 must have a BLUE spawn zone");
  assert.equal(blueSpawnZone.spawnActive, false, "BLUE spawn must start inactive");

  // Find objective that unlocks BLUE
  let blueObjZoneId = null;
  let blueObjId = null;
  for (const z of Object.values(eng.state.zones)) {
    const found = (z.objectives || []).find((o) => o.unlocksColor === "BLUE");
    if (found) {
      blueObjZoneId = z.id;
      blueObjId = found.id;
      break;
    }
  }
  assert.ok(blueObjId, "Mission 08 must have a BLUE unlock objective");
  eng.state.enemies = [];
  eng.state.survivors.doug.zoneId = blueObjZoneId;
  const pickRes = eng.dispatch({ type: "PICKUP_OBJECTIVE", objectiveId: blueObjId });
  assert.equal(pickRes.ok, true);
  assert.equal(eng.state.links[blueLinkIdx].colorUnlocked, true, "BLUE door must be unlocked");
  assert.equal(blueSpawnZone.spawnActive, true, "BLUE spawn zone must be activated");

  // Now Doug can open the previously locked BLUE door
  eng.state.survivors.doug.zoneId = blueLink.from;
  const openRes = eng.dispatch({ type: "OPEN_DOOR", linkIndex: blueLinkIdx });
  assert.equal(openRes.ok, true, "Unlocked BLUE door must now open");
  assert.equal(eng.state.links[blueLinkIdx].isOpen, true);
});

// 11. Linked sensor doors open simultaneously and trigger first-open building spawns
test("11. Linked sensor doors (linkedDoorGroupId) open all doors in group and trigger building spawns", () => {
  const eng = new CoreEngine(gameData, { seed: 21, noShuffle: true, mission: missionsById.mission_07, tileDefinitions });
  const sensorIndices = eng.state.links
    .map((l, idx) => ({ l, idx }))
    .filter(({ l }) => l.linkedDoorGroupId === "sensor_1");
  assert.ok(sensorIndices.length >= 2, "Mission 07 must have multiple sensor_1 linked doors");

  const first = sensorIndices[0];
  eng.dispatch({ type: "SELECT_SURVIVOR", survivorId: "doug" });
  eng.state.survivors.doug.zoneId = first.l.from;
  const res = eng.dispatch({ type: "OPEN_DOOR", linkIndex: first.idx });
  assert.equal(res.ok, true);
  for (const { idx } of sensorIndices) {
    assert.equal(eng.state.links[idx].isOpen, true, `Linked door #${idx} must open simultaneously`);
  }
  assert.ok(Object.keys(eng.state.openedBuildings).length > 0, "Opening linked doors must mark buildings opened");
});

// 12. Objective onActivateEffect: HEAL_1_WOUND & RECRUIT_RANDOM_SURVIVOR
test("12. Objective HEAL_1_WOUND removes 1 wound card; RECRUIT_RANDOM_SURVIVOR adds unused survivor with full AP", () => {
  const eng = new CoreEngine(gameData, { seed: 22 });
  eng.state.enemies = [];
  // Give Phil 1 wound card
  eng.state.survivors.phil.slots[2] = { itemId: gameData.rules.woundItemId, needsReload: false };
  assert.equal(countSurvivorWounds(eng.state.survivors.phil, gameData), 1);

  eng.state.zones.zone_safehouse.objectives = [
    { id: "obj_heal", name: "急救包", onActivateEffect: "HEAL_1_WOUND", xpReward: 5 },
    { id: "obj_recruit", name: "求救訊號", onActivateEffect: "RECRUIT_RANDOM_SURVIVOR", xpReward: 5 },
  ];

  const healRes = eng.dispatch({ type: "PICKUP_OBJECTIVE", objectiveId: "obj_heal" });
  assert.equal(healRes.ok, true);
  assert.equal(countSurvivorWounds(eng.state.survivors.phil, gameData), 0, "HEAL_1_WOUND must remove 1 wound card");

  const beforeCount = Object.keys(eng.state.survivors).length;
  const recRes = eng.dispatch({ type: "PICKUP_OBJECTIVE", objectiveId: "obj_recruit" });
  assert.equal(recRes.ok, true);
  const afterIds = Object.keys(eng.state.survivors);
  assert.equal(afterIds.length, beforeCount + 1, "RECRUIT_RANDOM_SURVIVOR must add 1 unused survivor");
  const recruited = eng.state.survivors[afterIds[afterIds.length - 1]];
  assert.equal(recruited.zoneId, "zone_safehouse", "Recruited survivor must spawn in active survivor's zone");
  assert.equal(recruited.resources.ap, recruited.resources.maxAp, "Recruited survivor must start with full AP");
  assert.ok(recruited.slots.every((s) => s === null), "Recruited survivor must start with empty slots");
});

// 13. DESTROY_SPAWN_POINT & ALL_SPAWN_POINTS_DESTROYED victory
test("13. DESTROY_SPAWN_POINT requires 0 enemies, disables spawnPoint, and triggers ALL_SPAWN_POINTS_DESTROYED victory", () => {
  const eng = new CoreEngine(gameData, { seed: 23, mission: missionsById.mission_07, tileDefinitions });
  const destructibleIds = Object.keys(eng.state.zones).filter(
    (zId) => eng.state.zones[zId].spawnPoint && eng.state.zones[zId].destructible
  );
  assert.ok(destructibleIds.length >= 1);

  // Blocked while enemy is in the zone
  eng.state.enemies = [];
  eng.spawnEnemies("walker", 1, destructibleIds[0], { isNewSpawn: false });
  eng.state.survivors.phil.zoneId = destructibleIds[0];
  const blocked = eng.dispatch({ type: "DESTROY_SPAWN_POINT" });
  assert.equal(blocked.ok, false, "DESTROY_SPAWN_POINT must be blocked when enemies occupy the zone");

  // Clear enemies and destroy all destructible spawn points
  eng.state.enemies = [];
  for (const zId of destructibleIds) {
    eng.state.survivors.phil.zoneId = zId;
    eng.state.survivors.phil.resources.ap = 3;
    const res = eng.dispatch({ type: "DESTROY_SPAWN_POINT" });
    assert.equal(res.ok, true);
    assert.equal(eng.state.zones[zId].spawnPoint, false);
    assert.equal(eng.state.zones[zId].spawnDestroyed, true);
  }
  assert.equal(eng.state.phase, "VICTORY", "Destroying all spawn points must trigger VICTORY in Mission 07");
});

// 14. Zombie Exit & Escaped Counter -> immediate DEFEAT
test("14. Zombies activating in isZombieExit zone escape off-board and trigger DEFEAT at maxEscapedZombies", () => {
  const eng = new CoreEngine(gameData, { seed: 24, mission: missionsById.mission_07, tileDefinitions });
  eng.state.enemies = [];
  // Disable spawn points so only escape logic runs
  for (const z of Object.values(eng.state.zones)) z.spawnPoint = false;

  const zExitId = Object.keys(eng.state.zones).find((zId) => eng.state.zones[zId].isZombieExit);
  assert.ok(zExitId, "Mission 07 must have an isZombieExit zone");
  const maxEsc = eng.gameData.scenario.maxEscapedZombies;
  assert.equal(maxEsc, 4);

  eng.spawnEnemies("walker", maxEsc, zExitId, { isNewSpawn: false });
  eng.dispatch({ type: "END_PLAYER_PHASE" });
  assert.equal(eng.state.escapedZombies, maxEsc, "All walkers in zombie exit must escape");
  assert.equal(eng.state.phase, "DEFEAT", "Reaching maxEscapedZombies must trigger immediate DEFEAT");
});

// 15. Vehicles: ENTER/EXIT, friendly fire exclusion, DRIVE_RAM, SEARCH_VEHICLE, LOAD/UNLOAD_CARGO, CARGO_EXTRACTED
test("15. Vehicles: enter/exit, passenger friendly-fire immunity, DRIVE_RAM priority, sports/police search, cargo extraction", () => {
  const eng = new CoreEngine(gameData, {
    seed: 25,
    diceQueue: [6, 6, 6],
    mission: missionsById.mission_06,
    tileDefinitions,
  });
  eng.state.enemies = [];
  const policeCar = eng.state.vehicles.find((v) => v.type === "POLICE_CAR");
  const sportsCar = eng.state.vehicles.find((v) => v.type === "SPORTS_CAR");
  assert.ok(policeCar && sportsCar, "Mission 06 must have POLICE_CAR and SPORTS_CAR");
  const m6ExitId = Object.keys(eng.state.zones).find((zId) => eng.state.zones[zId].isExit);
  assert.ok(m6ExitId, "Mission 06 must have an exit zone");

  // Enter police car with Phil
  eng.state.survivors.phil.zoneId = policeCar.zoneId;
  const enterRes = eng.dispatch({ type: "ENTER_VEHICLE", vehicleId: policeCar.id });
  assert.equal(enterRes.ok, true);
  assert.equal(eng.state.survivors.phil.inVehicleId, policeCar.id);
  assert.ok(policeCar.passengers.includes("phil"));

  // Walking MOVE blocked while inside vehicle
  const openNeighbor = eng.state.links.find(
    (l) => l.isOpen && (l.from === policeCar.zoneId || l.to === policeCar.zoneId)
  );
  const destZoneId = openNeighbor.from === policeCar.zoneId ? openNeighbor.to : openNeighbor.from;
  const blockedMove = eng.dispatch({ type: "MOVE", targetZoneId: destZoneId });
  assert.equal(blockedMove.ok, false, "Walking MOVE must be blocked while in vehicle");

  // Ranged friendly fire excludes passenger Phil inside vehicle (move Doug & Amy elsewhere first)
  eng.state.survivors.doug.zoneId = m6ExitId;
  eng.state.survivors.amy.zoneId = m6ExitId;
  eng.state.survivors.phil.turnDone = true;
  eng.state.activeLocked = false;
  eng.state.activeSurvivorId = "josh";
  eng.state.inspectedSurvivorId = "josh";
  eng.state.survivors.josh.zoneId = destZoneId;
  eng.state.survivors.josh.slots[0] = { itemId: "pistol", needsReload: false };
  eng.spawnEnemies("walker", 1, policeCar.zoneId, { isNewSpawn: false });
  const shotRes = eng.dispatch({ type: "ATTACK", slotIndex: 0, targetZoneId: policeCar.zoneId });
  assert.equal(shotRes.ok, true);
  assert.equal(eng.state.pendingDecision, null, "Ranged attack must NOT friendly-fire survivor inside vehicle");
  assert.equal(countSurvivorWounds(eng.state.survivors.phil, gameData), 0);
  assert.equal(eng.state.enemies.filter((e) => e.zoneId === policeCar.zoneId).length, 0, "Walker must be killed");

  // DRIVE_RAM: put 1 outside survivor (Amy) in start zone and 1 walker in dest zone; rolls [6, 6] hit both!
  eng.state.survivors.josh.turnDone = true;
  eng.state.survivors.phil.turnDone = false;
  eng.state.survivors.phil.resources.ap = 3;
  eng.state.activeLocked = false;
  eng.state.activeSurvivorId = "phil";
  eng.state.inspectedSurvivorId = "phil";
  eng.state.survivors.amy.zoneId = policeCar.zoneId;
  eng.state.survivors.josh.zoneId = m6ExitId; // move Josh out of destZoneId
  eng.spawnEnemies("walker", 1, destZoneId, { isNewSpawn: false });
  const ramRes = eng.dispatch({ type: "DRIVE_RAM", targetZoneId: destZoneId });
  assert.equal(ramRes.ok, true);
  assert.equal(policeCar.zoneId, destZoneId);
  assert.equal(eng.state.survivors.phil.zoneId, destZoneId);
  assert.equal(countSurvivorWounds(eng.state.survivors.amy, gameData), 1, "DRIVE_RAM must hit outside survivor in start zone");
  assert.equal(eng.state.enemies.filter((e) => e.zoneId === destZoneId).length, 0, "DRIVE_RAM must kill walker in dest zone");

  // EXIT_VEHICLE
  const exitRes = eng.dispatch({ type: "EXIT_VEHICLE" });
  assert.equal(exitRes.ok, true);
  assert.equal(eng.state.survivors.phil.inVehicleId, null);

  // SEARCH_VEHICLE on SPORTS_CAR draws from searchDeckSubset and exhausts at searchLimit
  eng.state.survivors.phil.zoneId = sportsCar.zoneId;
  eng.state.survivors.phil.resources.ap = 3;
  const spRes = eng.dispatch({ type: "SEARCH_VEHICLE", vehicleId: sportsCar.id });
  assert.equal(spRes.ok, true);
  assert.equal(spRes.drawnItems.length, 1);
  assert.equal(sportsCar.searchExhausted, true, "SPORTS_CAR must exhaust after searchLimit");
  const spBlocked = eng.dispatch({ type: "SEARCH_VEHICLE", vehicleId: sportsCar.id });
  assert.equal(spBlocked.ok, false, "Exhausted vehicle cannot be searched again");

  // LOAD_CARGO / UNLOAD_CARGO & CARGO_EXTRACTED victory
  eng.state.survivors.phil.zoneId = policeCar.zoneId;
  eng.state.survivors.phil.resources.ap = 5;
  eng.state.survivors.phil.slots[2] = { itemId: "canned_food", needsReload: false };
  const loadRes = eng.dispatch({ type: "LOAD_CARGO", vehicleId: policeCar.id, slotIndex: 2 });
  assert.equal(loadRes.ok, true);
  assert.equal(policeCar.cargoItems.length, 1);
  const unloadRes = eng.dispatch({ type: "UNLOAD_CARGO", vehicleId: policeCar.id, cargoIndex: 0 });
  assert.equal(unloadRes.ok, true);
  assert.equal(policeCar.cargoItems.length, 0);

  // Fill 6 cargo items, move policeCar to exit, put all alive survivors inside -> CARGO_EXTRACTED victory!
  policeCar.cargoItems = ["canned_food", "canned_food", "rice", "rice", "water", "water"];
  policeCar.zoneId = m6ExitId;
  for (const s of Object.values(eng.state.survivors)) {
    s.zoneId = m6ExitId;
    if (s.id !== "phil") {
      s.inVehicleId = policeCar.id;
      policeCar.passengers.push(s.id);
    }
  }
  eng.state.survivors.phil.resources.ap = 3;
  const finalEnter = eng.dispatch({ type: "ENTER_VEHICLE", vehicleId: policeCar.id });
  assert.equal(finalEnter.ok, true);
  assert.equal(eng.state.phase, "VICTORY", "CARGO_EXTRACTED must trigger immediate VICTORY");
});

// 16. Expanded Victory Conditions: ANY_SURVIVOR_DANGER_LEVEL, ALL_AT_CLEARED_SPAWN, OCCUPY_AND_CLEAR_ZONE, FOOD_REQUIREMENTS_MET
test("16. Expanded victory conditions: ANY_SURVIVOR_DANGER_LEVEL, ALL_AT_CLEARED_SPAWN, OCCUPY_AND_CLEAR_ZONE, FOOD_REQUIREMENTS_MET", () => {
  // Mission 03: ANY_SURVIVOR_DANGER_LEVEL (RED >= 43 XP)
  const engM3 = new CoreEngine(gameData, { seed: 30, mission: missionsById.mission_03, tileDefinitions });
  engM3.state.survivors.phil.xp = 42;
  engM3.checkVictoryOrDefeat();
  assert.equal(engM3.state.phase, "PLAYER_PHASE");
  engM3.state.survivors.phil.xp = 43;
  engM3.checkVictoryOrDefeat();
  assert.equal(engM3.state.phase, "VICTORY", "Mission 03 must win when any alive survivor reaches RED");

  // Mission 04: ALL_OBJECTIVES_COLLECTED + ALL_AT_CLEARED_SPAWN
  const engM4 = new CoreEngine(gameData, { seed: 31, mission: missionsById.mission_04, tileDefinitions });
  for (const z of Object.values(engM4.state.zones)) z.objectives = [];
  engM4.state.enemies = [];
  const spawnId = Object.keys(engM4.state.zones).find((zId) => engM4.state.zones[zId].spawnPoint);
  for (const s of Object.values(engM4.state.survivors)) s.zoneId = spawnId;
  engM4.checkVictoryOrDefeat();
  assert.equal(engM4.state.phase, "VICTORY", "Mission 04 must win when all survivors are at a cleared spawn point");

  // Mission 08: OCCUPY_AND_CLEAR_ZONE
  const engM8 = new CoreEngine(gameData, { seed: 32, mission: missionsById.mission_08, tileDefinitions });
  engM8.state.enemies = [];
  const targetZoneId = engM8.gameData.scenario.targetZoneId;
  assert.ok(targetZoneId && engM8.state.zones[targetZoneId], "Mission 08 must have valid targetZoneId");
  engM8.state.survivors.phil.zoneId = targetZoneId;
  engM8.checkVictoryOrDefeat();
  assert.equal(engM8.state.phase, "VICTORY", "Mission 08 must win when targetZoneId is occupied and clear");

  // Mission 01: ALL_OBJECTIVES_COLLECTED + FOOD_REQUIREMENTS_MET + ALL_EXTRACTED
  const engM1 = new CoreEngine(gameData, { seed: 33, mission: missionsById.mission_01, tileDefinitions });
  const m1ExitId = Object.keys(engM1.state.zones).find((zId) => engM1.state.zones[zId].isExit);
  assert.ok(m1ExitId, "Mission 01 must have an exit zone");
  for (const z of Object.values(engM1.state.zones)) z.objectives = [];
  for (const s of Object.values(engM1.state.survivors)) s.zoneId = m1ExitId;
  engM1.checkVictoryOrDefeat();
  assert.equal(engM1.state.phase, "PLAYER_PHASE", "Mission 01 must NOT win before required food items are held");
  engM1.state.survivors.phil.slots[2] = { itemId: "canned_food", needsReload: false };
  engM1.state.survivors.josh.slots[2] = { itemId: "rice", needsReload: false };
  engM1.state.survivors.amy.slots[2] = { itemId: "water", needsReload: false };
  engM1.checkVictoryOrDefeat();
  assert.equal(engM1.state.phase, "VICTORY", "Mission 01 must win once food requirements + objectives + exit are met");
});

// 17. Zero-hardcoding guard in js/core/
test("17. Zero-hardcoding guard: js/core/ contains 0 hardcoded equipment, enemy, or skill IDs", () => {
  const coreDir = path.resolve(__dirname, "../js/core");
  const forbidden = /\b(molotov|pistol|fire_axe|crowbar|shotgun|flintlock|gunblade|flashlight|hockey_mask|walker|fatty|runner|abomination_boss|SLIPPERY|SNIPER)\b/;
  for (const file of fs.readdirSync(coreDir)) {
    if (!file.endsWith(".js")) continue;
    const content = fs.readFileSync(path.join(coreDir, file), "utf8");
    const match = content.match(forbidden);
    assert.equal(match, null, `Forbidden hardcoded ID found in js/core/${file}: ${match?.[0]}`);
  }
});

// 18. Rotation math (0/90/180/270) & pointInPolygon consistency
test("18. Rotation math (0/90/180/270) & pointInPolygon consistency", () => {
  assert.deepEqual(rotatePoint(0.2, 0.3, 0), [0.2, 0.3]);
  assert.deepEqual(rotatePoint(0.2, 0.3, 90), [0.7, 0.2]);
  assert.deepEqual(rotatePoint(0.2, 0.3, 180), [0.8, 0.7]);
  assert.deepEqual(rotatePoint(0.2, 0.3, 270), [0.3, 0.8]);

  // 4x90 degrees returns to original point
  let pt = [0.15, 0.85];
  for (let i = 0; i < 4; i++) pt = rotatePoint(pt[0], pt[1], 90);
  assert.deepEqual(pt, [0.15, 0.85]);

  // rotateEdgePort: N->E [a,b], E->S [1-b,1-a], S->W [a,b], W->N [1-b,1-a]
  const nPort = { side: "N", span: [0.25, 0.75], portType: "STREET" };
  assert.deepEqual(rotateEdgePort(nPort, 90), { side: "E", span: [0.25, 0.75], portType: "STREET" });
  const ePort = { side: "E", span: [0.1, 0.4], portType: "BUILDING_OPEN" };
  assert.deepEqual(rotateEdgePort(ePort, 90), { side: "S", span: [0.6, 0.9], portType: "BUILDING_OPEN" });
  const sPort = { side: "S", span: [0.1, 0.4], portType: "STREET" };
  assert.deepEqual(rotateEdgePort(sPort, 90), { side: "W", span: [0.1, 0.4], portType: "STREET" });
  const wPort = { side: "W", span: [0.1, 0.4], portType: "STREET" };
  assert.deepEqual(rotateEdgePort(wPort, 90), { side: "N", span: [0.6, 0.9], portType: "STREET" });

  // pointInPolygon on concave L-shaped polygon
  const lPoly = [
    [0, 0],
    [100, 0],
    [100, 100],
    [40, 100],
    [40, 40],
    [0, 40],
  ];
  assert.equal(pointInPolygon(50, 20, lPoly), true);
  assert.equal(pointInPolygon(70, 70, lPoly), true);
  assert.equal(pointInPolygon(20, 70, lPoly), false, "Concave cutout must be outside L-polygon");
  assert.equal(pointInPolygon(120, 50, lPoly), false);
});

// 19. TileAssembler.buildBoard() cross-tile edgePorts auto-stitching, WALL isolation, & multi-tile buildingId merge
test("19. TileAssembler.buildBoard() cross-tile edgePorts auto-stitching, WALL isolation, & multi-tile buildingId merge", () => {
  const synthDefs = {
    tileSize: 480,
    tiles: {
      T_A: {
        zones: [
          {
            localId: "road",
            name: "Road A",
            type: "OUTDOOR",
            localBuildingId: null,
            polygon: [[0, 0], [1, 0], [1, 0.25], [0, 0.25]],
            edgePorts: [{ side: "E", span: [0, 0.25], portType: "STREET" }],
          },
          {
            localId: "room",
            name: "Room A",
            type: "INDOOR",
            localBuildingId: "b1",
            polygon: [[0, 0.3], [1, 0.3], [1, 0.7], [0, 0.7]],
            edgePorts: [{ side: "E", span: [0.3, 0.7], portType: "BUILDING_OPEN" }],
          },
          {
            localId: "vault",
            name: "Vault A",
            type: "INDOOR",
            localBuildingId: "b2",
            polygon: [[0, 0.7], [1, 0.7], [1, 1], [0, 1]],
            edgePorts: [{ side: "E", span: [0.7, 1], portType: "WALL" }],
          },
        ],
        internalLinks: [],
      },
      T_B: {
        zones: [
          {
            localId: "road",
            name: "Road B",
            type: "OUTDOOR",
            localBuildingId: null,
            polygon: [[0, 0], [1, 0], [1, 0.25], [0, 0.25]],
            edgePorts: [{ side: "W", span: [0, 0.25], portType: "STREET" }],
          },
          {
            localId: "room",
            name: "Room B",
            type: "INDOOR",
            localBuildingId: "b1",
            polygon: [[0, 0.3], [1, 0.3], [1, 0.7], [0, 0.7]],
            edgePorts: [{ side: "W", span: [0.3, 0.7], portType: "BUILDING_OPEN" }],
          },
          {
            localId: "vault",
            name: "Vault B",
            type: "INDOOR",
            localBuildingId: "b2",
            polygon: [[0, 0.7], [1, 0.7], [1, 1], [0, 1]],
            edgePorts: [{ side: "W", span: [0.7, 1], portType: "WALL" }],
          },
        ],
        internalLinks: [],
      },
    },
  };

  const board = TileAssembler.buildBoard(synthDefs, {
    boardLayout: [
      { tileId: "T_A", col: 0, row: 0, rotation: 0 },
      { tileId: "T_B", col: 1, row: 0, rotation: 0 },
    ],
  });

  const hasLink = (a, b) =>
    board.links.some((l) => (l.from === a && l.to === b) || (l.from === b && l.to === a));

  assert.equal(hasLink("t_0_0_road", "t_1_0_road"), true, "STREET ports must auto-stitch");
  assert.equal(hasLink("t_0_0_room", "t_1_0_room"), true, "BUILDING_OPEN ports must auto-stitch");
  assert.equal(hasLink("t_0_0_vault", "t_1_0_vault"), false, "WALL ports must stay isolated");
  assert.equal(
    board.zones.t_0_0_room.buildingId,
    board.zones.t_1_0_room.buildingId,
    "BUILDING_OPEN stitching must merge both rooms into one shared buildingId"
  );
  assert.notEqual(
    board.zones.t_0_0_vault.buildingId,
    board.zones.t_1_0_vault.buildingId,
    "WALL-separated vaults must keep distinct buildingIds"
  );
  assert.deepEqual(board.worldBounds, { width: 960, height: 480, cols: 2, rows: 1, tileSize: 480 });
});

// 20. All 10 missions in missions_01_10.json assemble cleanly with 100% BFS graph connectivity
test("20. All 10 missions in missions_01_10.json assemble cleanly with 100% BFS graph connectivity", () => {
  assert.equal(missionsPack.missions.length, 10);
  for (const m of missionsPack.missions) {
    const board = TileAssembler.buildBoard(tileDefinitions, m);
    const zoneIds = Object.keys(board.zones);
    assert.ok(zoneIds.length >= 20, `${m.id} should assemble full tile zones (got ${zoneIds.length})`);

    // Build undirected adjacency across all links (OPEN + DOOR)
    const adj = new Map(zoneIds.map((z) => [z, []]));
    for (const l of board.links) {
      if (adj.has(l.from) && adj.has(l.to)) {
        adj.get(l.from).push(l.to);
        adj.get(l.to).push(l.from);
      }
    }

    const visited = new Set([zoneIds[0]]);
    const queue = [zoneIds[0]];
    while (queue.length > 0) {
      const cur = queue.shift();
      for (const nxt of adj.get(cur) || []) {
        if (!visited.has(nxt)) {
          visited.add(nxt);
          queue.push(nxt);
        }
      }
    }
    assert.equal(
      visited.size,
      zoneIds.length,
      `${m.id} must have 100% BFS connectivity (${visited.size}/${zoneIds.length} reachable)`
    );
  }
});

// 21. 28-zombie Horde Ring Scatter (computeHordeScatterPositions) & QA_SPAWN_HORDE
test("21. 28-zombie Horde Ring Scatter: all 28 points strictly inside polygon & surrounding inner survivor core", () => {
  // Rectangular room
  const rectPoly = [[0, 0], [200, 0], [200, 160], [0, 160]];
  const center = { x: 100, y: 80 };
  const pts = computeHordeScatterPositions(rectPoly, center, 28, true);
  assert.equal(pts.length, 28);
  for (const p of pts) {
    assert.equal(pointInPolygon(p.x, p.y, rectPoly), true, `Point (${p.x},${p.y}) must be strictly inside rectPoly`);
    const dist = Math.hypot(p.x - center.x, p.y - center.y);
    assert.ok(dist > 25, `When hasSurvivors=true, zombie point (${p.x},${p.y}) must leave inner core clear (dist=${dist})`);
  }

  // Concave L-shaped room (like 3B room_garage)
  const garagePoly = [
    [163.2, 144],
    [480, 144],
    [480, 480],
    [220.8, 480],
    [220.8, 345.6],
    [163.2, 345.6],
  ];
  const garagePts = computeHordeScatterPositions(garagePoly, null, 30, true);
  assert.equal(garagePts.length, 30);
  for (const p of garagePts) {
    assert.equal(pointInPolygon(p.x, p.y, garagePoly), true, `Point (${p.x},${p.y}) must be inside concave L-shaped garage`);
  }

  // QA_SPAWN_HORDE action spawns 28 enemies in active survivor zone
  const eng = new CoreEngine(gameData, { seed: 40 });
  eng.state.enemies = [];
  const hordeRes = eng.dispatch({ type: "QA_SPAWN_HORDE", zoneId: "zone_safehouse", enemyId: "walker", count: 28 });
  assert.equal(hordeRes.ok, true);
  assert.equal(eng.state.enemies.filter((e) => e.zoneId === "zone_safehouse").length, 28);
});

// 22. Companion 0 AP inspection vs UNLOCK_REORGANIZE (1 AP unlock -> multiple free swaps & same-zone trades)
test("22. Companion 0 AP inspection vs UNLOCK_REORGANIZE (1 AP unlock -> multiple free swaps & same-zone trades)", () => {
  const eng = new CoreEngine(gameData, { seed: 41 });
  const phil = eng.state.survivors.phil;
  const josh = eng.state.survivors.josh;
  const startAp = phil.resources.ap;

  // 0 AP inspection of teammates
  assert.equal(eng.dispatch({ type: "INSPECT_SURVIVOR", survivorId: "josh" }).ok, true);
  assert.equal(eng.state.inspectedSurvivorId, "josh");
  assert.equal(phil.resources.ap, startAp, "Inspecting teammate costs 0 AP");
  assert.equal(eng.dispatch({ type: "RETURN_TO_ACTIVE" }).ok, true);

  // Unlock reorganize (1 AP)
  const unlockRes = eng.dispatch({ type: "UNLOCK_REORGANIZE" });
  assert.equal(unlockRes.ok, true);
  assert.equal(unlockRes.apSpent, 1);
  assert.equal(phil.resources.ap, startAp - 1);
  assert.equal(phil.reorganizeSessionActive, true);

  // Multiple swaps & same-zone trades cost 0 extra AP!
  const swap1 = eng.dispatch({ type: "REORGANIZE_OR_TRADE", fromSlot: 0, toSlot: 1 });
  assert.equal(swap1.ok, true);
  assert.equal(swap1.apSpent, 0);
  assert.equal(phil.resources.ap, startAp - 1);
  assert.equal(phil.slots[1]?.itemId, "pistol");

  const trade1 = eng.dispatch({ type: "REORGANIZE_OR_TRADE", targetSurvivorId: "josh", fromSlot: 1, toSlot: 0 });
  assert.equal(trade1.ok, true);
  assert.equal(trade1.apSpent, 0);
  assert.equal(phil.resources.ap, startAp - 1, "Same-zone trade inside unlocked session costs 0 extra AP");
  assert.equal(phil.slots[1]?.itemId, "fire_axe");
  assert.equal(josh.slots[0]?.itemId, "pistol");

  // Lock reorganize
  assert.equal(eng.dispatch({ type: "LOCK_REORGANIZE" }).ok, true);
  assert.equal(phil.reorganizeSessionActive, false);

  // Search grants 0 AP free UNLOCK_REORGANIZE
  eng.state.enemies = [];
  const apBeforeSearch = phil.resources.ap;
  assert.equal(eng.dispatch({ type: "SEARCH" }).ok, true);
  assert.equal(phil.freeReorganizeAvailable, true);
  const freeUnlock = eng.dispatch({ type: "UNLOCK_REORGANIZE" });
  assert.equal(freeUnlock.ok, true);
  assert.equal(freeUnlock.apSpent, 0, "UNLOCK_REORGANIZE after SEARCH must cost 0 AP");
  assert.equal(phil.resources.ap, apBeforeSearch - 1);
});

// 23. Orange (19 XP, 2-choose-1) & Red (43 XP, 3-choose-1) CHOOSE_LEVEL_SKILL decision & passive activation
test("23. Orange (19 XP, 2-choose-1) & Red (43 XP, 3-choose-1) CHOOSE_LEVEL_SKILL decision & passive activation", () => {
  const customData = JSON.parse(JSON.stringify(gameData));
  // Put EXTRA_BAG_SLOT (ADD_SLOT) in Phil's ORANGE choices to test ADD_SLOT passive too
  customData.survivors.phil.skills.ORANGE = ["EXTRA_BAG_SLOT", "FREE_SEARCH_ACTION"];
  const eng = new CoreEngine(customData, { seed: 42 });
  const phil = eng.state.survivors.phil;

  // Gain 7 XP -> YELLOW auto-grants PLUS_1_ACTION (MOD_AP -> maxAp 4) without blocking decision
  eng.dispatch({ type: "QA_ADD_XP", survivorId: "phil", amount: 7 });
  assert.equal(eng.state.pendingDecision, null, "Single-option YELLOW tier must auto-resolve");
  assert.equal(phil.resources.maxAp, 4, "YELLOW PLUS_1_ACTION must increase maxAp to 4");

  // Gain 12 more XP (total 19 XP) -> ORANGE 2-choose-1 pendingDecision
  eng.dispatch({ type: "QA_ADD_XP", survivorId: "phil", amount: 12 });
  assert.equal(eng.state.pendingDecision?.type, "CHOOSE_LEVEL_SKILL");
  assert.equal(eng.state.pendingDecision?.tierId, "ORANGE");
  assert.deepEqual(eng.state.pendingDecision?.skillIds, ["EXTRA_BAG_SLOT", "FREE_SEARCH_ACTION"]);

  // Before choosing, neither ORANGE skill is active
  const beforeUnlocked = getSurvivorUnlockedEffects(phil, customData).map((e) => e.id);
  assert.equal(beforeUnlocked.includes("EXTRA_BAG_SLOT"), false);
  assert.equal(beforeUnlocked.includes("FREE_SEARCH_ACTION"), false);

  // Choose EXTRA_BAG_SLOT -> adds 1 BAG slot immediately
  const slotsBefore = phil.slots.length;
  const pickOrange = eng.dispatch({ type: "RESOLVE_SKILL_CHOICE", skillId: "EXTRA_BAG_SLOT" });
  assert.equal(pickOrange.ok, true);
  assert.equal(eng.state.pendingDecision, null);
  assert.equal(phil.slots.length, slotsBefore + 1, "ADD_SLOT passive must append 1 slot immediately");
  assert.ok(phil.chosenSkills.includes("EXTRA_BAG_SLOT"));
  assert.equal(
    getSurvivorUnlockedEffects(phil, customData).some((e) => e.id === "FREE_SEARCH_ACTION"),
    false,
    "Unchosen ORANGE skill must stay locked"
  );

  // Gain 24 more XP (total 43 XP) -> RED 3-choose-1 pendingDecision
  eng.dispatch({ type: "QA_ADD_XP", survivorId: "phil", amount: 24 });
  assert.equal(eng.state.pendingDecision?.type, "CHOOSE_LEVEL_SKILL");
  assert.equal(eng.state.pendingDecision?.tierId, "RED");
  assert.equal(eng.state.pendingDecision?.skillIds.length, 3);
  const pickRed = eng.dispatch({ type: "RESOLVE_SKILL_CHOICE", skillId: "BORN_LEADER" });
  assert.equal(pickRed.ok, true);
  assert.ok(phil.chosenSkills.includes("BORN_LEADER"));
  assert.equal(
    getSurvivorUnlockedEffects(phil, customData).some((e) => e.id === "BORN_LEADER"),
    true
  );
});

// 24. Active skills (USE_SKILL: HEAL_WOUND, GRANT_ACTION, MAKE_HIGHEST_NOISE, CLOSE_DOOR)
test("24. Active skills (USE_SKILL: HEAL_WOUND, GRANT_ACTION, MAKE_HIGHEST_NOISE, CLOSE_DOOR)", () => {
  const customData = JSON.parse(JSON.stringify(gameData));
  customData.survivors.phil.skills.BLUE = ["MEDIC"];
  customData.survivors.josh.skills.BLUE = ["BORN_LEADER"];
  customData.survivors.doug.skills.BLUE = ["TAUNT"];
  customData.survivors.amy.skills.BLUE = ["LOCK_DOOR"];

  const eng = new CoreEngine(customData, { seed: 43 });
  eng.state.enemies = [];

  // 1) HEAL_WOUND (MEDIC): Phil heals 1 wound on Josh in same zone (1/turn)
  eng.state.survivors.josh.slots[2] = { itemId: customData.rules.woundItemId, needsReload: false };
  const healRes = eng.dispatch({ type: "USE_SKILL", effectId: "MEDIC", targetSurvivorId: "josh" });
  assert.equal(healRes.ok, true);
  assert.equal(countSurvivorWounds(eng.state.survivors.josh, customData), 0);
  // 2nd use same turn blocked
  eng.state.survivors.josh.slots[2] = { itemId: customData.rules.woundItemId, needsReload: false };
  const healAgain = eng.dispatch({ type: "USE_SKILL", effectId: "MEDIC", targetSurvivorId: "josh" });
  assert.equal(healAgain.ok, false, "HEAL_WOUND must enforce 1/turn limit");

  // 2) GRANT_ACTION (BORN_LEADER): Josh grants +1 AP to Phil (also reactivates Phil's turnDone=false)
  eng.dispatch({ type: "END_SURVIVOR_TURN" }); // advances to josh
  const philApBefore = eng.state.survivors.phil.resources.ap;
  const grantRes = eng.dispatch({ type: "USE_SKILL", effectId: "BORN_LEADER", targetSurvivorId: "phil" });
  assert.equal(grantRes.ok, true);
  assert.equal(eng.state.survivors.phil.resources.ap, philApBefore + 1);
  assert.equal(eng.state.survivors.phil.turnDone, false);

  // 3) MAKE_HIGHEST_NOISE (TAUNT): Doug sets safehouse noise strictly higher than helipad's 5 noise
  eng.dispatch({ type: "END_SURVIVOR_TURN" });
  eng.dispatch({ type: "SELECT_SURVIVOR", survivorId: "doug" });
  eng.state.zones.zone_helipad.noiseTokens = 5;
  const tauntRes = eng.dispatch({ type: "USE_SKILL", effectId: "TAUNT" });
  assert.equal(tauntRes.ok, true);
  assert.ok(
    eng.getZoneNoise("zone_safehouse") > eng.getZoneNoise("zone_helipad"),
    "MAKE_HIGHEST_NOISE must make current zone strictly loudest"
  );

  // 4) CLOSE_DOOR (LOCK_DOOR): Amy closes an open door, setting hasBeenOpened: true
  eng.dispatch({ type: "END_SURVIVOR_TURN" });
  eng.dispatch({ type: "SELECT_SURVIVOR", survivorId: "amy" });
  const doorIdx = eng.state.links.findIndex((l) => l.type === "DOOR");
  eng.state.links[doorIdx].isOpen = true;
  eng.state.links[doorIdx].hasBeenOpened = false;
  const amyApBefore = eng.state.survivors.amy.resources.ap;
  const closeRes = eng.dispatch({ type: "USE_SKILL", effectId: "LOCK_DOOR", linkIndex: doorIdx });
  assert.equal(closeRes.ok, true);
  assert.equal(eng.state.links[doorIdx].isOpen, false);
  assert.equal(eng.state.links[doorIdx].hasBeenOpened, true, "Closed door must keep hasBeenOpened=true so no respawn on reopen");
  assert.equal(eng.state.survivors.amy.resources.ap, amyApBefore - 1);
});

// 25. exportSaveState() / importSaveState() full round-trip fidelity
test("25. exportSaveState() / importSaveState() full round-trip fidelity (decks, AP, chosenSkills, pendingDecision)", () => {
  const engA = new CoreEngine(gameData, { seed: 44 });
  engA.dispatch({ type: "MOVE", targetZoneId: "zone_crossroad" });
  engA.dispatch({ type: "QA_ADD_XP", survivorId: "phil", amount: 19 }); // triggers ORANGE CHOOSE_LEVEL_SKILL
  assert.equal(engA.state.pendingDecision?.type, "CHOOSE_LEVEL_SKILL");

  const rawJson = JSON.stringify(engA.exportSaveState());
  const parsed = JSON.parse(rawJson);
  assert.equal(parsed.version, 2);

  // Restore into a brand-new engine instance
  const engB = new CoreEngine(gameData, { seed: 999 });
  const importRes = engB.importSaveState(parsed);
  assert.equal(importRes.ok, true);
  assert.equal(engB.state.survivors.phil.zoneId, "zone_crossroad");
  assert.equal(engB.state.survivors.phil.xp, 19);
  assert.equal(engB.state.survivors.phil.resources.ap, engA.state.survivors.phil.resources.ap);
  assert.equal(engB.state.searchDeck.length, engA.state.searchDeck.length);
  assert.equal(engB.state.spawnDeck.length, engA.state.spawnDeck.length);
  assert.equal(engB.state.pendingDecision?.type, "CHOOSE_LEVEL_SKILL");

  // Resolve pendingDecision on restored engine and verify chosenSkills updates cleanly
  const res = engB.dispatch({ type: "RESOLVE_SKILL_CHOICE", skillId: "PLUS_1_PIP_RANGED" });
  assert.equal(res.ok, true);
  assert.ok(engB.state.survivors.phil.chosenSkills.includes("PLUS_1_PIP_RANGED"));
});

console.log(`\n🎉 All ${passed} test suites completed!`);


