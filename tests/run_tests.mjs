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

// Load missions_01_10.json for Mission & Vehicle Hook tests
const missionsPath = path.resolve(__dirname, "../data/missions_01_10.json");
const missionsPack = JSON.parse(fs.readFileSync(missionsPath, "utf8"));
const missionsById = Object.fromEntries(missionsPack.missions.map((m) => [m.id, m]));

// 9. CoreEngine.applyMission & mysteryPool overlay across all 10 missions
test("9. CoreEngine.applyMission overlays all 10 missions cleanly and shuffles mysteryPool onto mystery objectives", () => {
  for (const m of missionsPack.missions) {
    const eng = new CoreEngine(gameData, { seed: 100 + m.number, mission: m });
    assert.equal(eng.state.phase, "PLAYER_PHASE");
    assert.ok(Object.keys(eng.state.zones).length > 0, `${m.id} must have zones`);
    assert.ok(Array.isArray(eng.state.boardTiles) && eng.state.boardTiles.length > 0, `${m.id} must have boardTiles`);
    for (const surv of Object.values(eng.state.survivors)) {
      assert.ok(eng.state.zones[surv.zoneId], `${m.id} survivor ${surv.id} must spawn in a valid zone`);
    }
  }

  // Mission 09 mysteryPool assignment
  const engM9 = new CoreEngine(gameData, { seed: 99, mission: missionsById.mission_09 });
  const allObjs = Object.values(engM9.state.zones).flatMap((z) => z.objectives || []);
  const recruitObjs = allObjs.filter((o) => o.onActivateEffect === "RECRUIT_RANDOM_SURVIVOR");
  const blueObjs = allObjs.filter((o) => o.unlocksColor === "BLUE");
  assert.equal(recruitObjs.length, 3, "Mission 09 must assign 3 RECRUIT_RANDOM_SURVIVOR mystery objectives");
  assert.equal(blueObjs.length, 1, "Mission 09 must assign 1 BLUE unlock mystery objective");
});

// 10. Color-locked doors block OPEN_DOOR until unlocksColor objective activates doors & spawnPointColor
test("10. Color-locked door blocks OPEN_DOOR until unlocksColor objective unlocks door & activates colored spawn", () => {
  const eng = new CoreEngine(gameData, { seed: 20, mission: missionsById.mission_08 });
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
  const eng = new CoreEngine(gameData, { seed: 21, noShuffle: true, mission: missionsById.mission_07 });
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
  const eng = new CoreEngine(gameData, { seed: 23, mission: missionsById.mission_07 });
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
  const eng = new CoreEngine(gameData, { seed: 24, mission: missionsById.mission_07 });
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
  });
  eng.state.enemies = [];
  const policeCar = eng.state.vehicles.find((v) => v.type === "POLICE_CAR");
  const sportsCar = eng.state.vehicles.find((v) => v.type === "SPORTS_CAR");
  assert.ok(policeCar && sportsCar, "Mission 06 must have POLICE_CAR and SPORTS_CAR");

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
  eng.state.survivors.doug.zoneId = "m6_highway_exit";
  eng.state.survivors.amy.zoneId = "m6_highway_exit";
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
  eng.state.survivors.josh.zoneId = "m6_highway_exit"; // move Josh out of destZoneId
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
  policeCar.zoneId = "m6_highway_exit";
  for (const s of Object.values(eng.state.survivors)) {
    s.zoneId = "m6_highway_exit";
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
  const engM3 = new CoreEngine(gameData, { seed: 30, mission: missionsById.mission_03 });
  engM3.state.survivors.phil.xp = 42;
  engM3.checkVictoryOrDefeat();
  assert.equal(engM3.state.phase, "PLAYER_PHASE");
  engM3.state.survivors.phil.xp = 43;
  engM3.checkVictoryOrDefeat();
  assert.equal(engM3.state.phase, "VICTORY", "Mission 03 must win when any alive survivor reaches RED");

  // Mission 04: ALL_OBJECTIVES_COLLECTED + ALL_AT_CLEARED_SPAWN
  const engM4 = new CoreEngine(gameData, { seed: 31, mission: missionsById.mission_04 });
  for (const z of Object.values(engM4.state.zones)) z.objectives = [];
  engM4.state.enemies = [];
  const spawnId = Object.keys(engM4.state.zones).find((zId) => engM4.state.zones[zId].spawnPoint);
  for (const s of Object.values(engM4.state.survivors)) s.zoneId = spawnId;
  engM4.checkVictoryOrDefeat();
  assert.equal(engM4.state.phase, "VICTORY", "Mission 04 must win when all survivors are at a cleared spawn point");

  // Mission 08: OCCUPY_AND_CLEAR_ZONE (zone_bunker)
  const engM8 = new CoreEngine(gameData, { seed: 32, mission: missionsById.mission_08 });
  engM8.state.enemies = [];
  engM8.state.survivors.phil.zoneId = "zone_bunker";
  engM8.checkVictoryOrDefeat();
  assert.equal(engM8.state.phase, "VICTORY", "Mission 08 must win when zone_bunker is occupied and clear");

  // Mission 01: ALL_OBJECTIVES_COLLECTED + FOOD_REQUIREMENTS_MET + ALL_EXTRACTED
  const engM1 = new CoreEngine(gameData, { seed: 33, mission: missionsById.mission_01 });
  for (const z of Object.values(engM1.state.zones)) z.objectives = [];
  for (const s of Object.values(engM1.state.survivors)) s.zoneId = "m1_exit_plaza";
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

console.log(`\n🎉 All ${passed} test suites completed!`);

