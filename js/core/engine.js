/**
 * js/core/engine.js
 * Core Tactical Engine State Machine:
 * - Read-only GAME_DATA loading, deterministic PRNG support
 * - Dual-pointer isolation (activeSurvivorId vs inspectedSurvivorId)
 * - Turn phases: PLAYER_PHASE -> ZOMBIE_ACTIVATE -> ZOMBIE_SPAWN -> TURN_END_HOOKS
 * - Resumable pendingDecision pipeline (zero DOM coupling)
 * - Immediate victory/defeat evaluation after every action
 * ZERO hardcoded equipment, enemy, or skill IDs.
 */

import {
  computeGroupSplitPlan,
  computeZoneNoise,
  findEnemyTargetZones,
  findNearestManholeZones,
  findShortestFirstSteps,
} from "./ai_pathfinding.js";
import {
  applySingleWound,
  continueHitResolution,
  initiateAttack,
  resolveReload,
  resolveVehicleDriveRam,
} from "./combat.js";
import {
  consumeActionCost,
  getDangerLevelForXp,
  getEffectsByType,
  getEnemiesInZone,
  getSurvivorMaxAp,
  getTeamHighestDangerLevel,
  resolveCraft,
  resolveDestroySpawnPoint,
  resolveDiscardItem,
  resolveEnterVehicle,
  resolveExitVehicle,
  resolveLoadCargo,
  resolveMove,
  resolveOpenDoor,
  resolvePickupObjective,
  resolveReorganizeOrTrade,
  resolveSearch,
  resolveSearchVehicle,
  resolveTurnEndEnvironmentHooks,
  resolveUnloadCargo,
  resolveUseSkill,
} from "./topology.js";
import { TileAssembler } from "./tile_assembler.js";

function createSeededRng(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffleInPlace(arr, rng) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function deepClone(obj) {
  return JSON.parse(JSON.stringify(obj));
}

export class CoreEngine {
  static applyMission(baseGameData, missionDef, tileDefinitions = null) {
    const merged = deepClone(baseGameData);
    if (!missionDef) return merged;

    if (Array.isArray(missionDef.boardLayout) && missionDef.boardLayout.length > 0 && tileDefinitions) {
      const assembled = TileAssembler.buildBoard(tileDefinitions, missionDef);
      merged.zones = assembled.zones;
      merged.links = assembled.links;
      merged.boardTiles = assembled.boardTiles;
      merged.worldBounds = assembled.worldBounds;
    } else {
      if (missionDef.zones) {
        merged.zones = deepClone(missionDef.zones);
      }
      if (missionDef.links) {
        merged.links = deepClone(missionDef.links);
      }
      if (missionDef.boardTiles !== undefined) {
        merged.boardTiles = deepClone(missionDef.boardTiles);
      } else if (!Array.isArray(merged.boardTiles)) {
        merged.boardTiles = [];
      }
      if (missionDef.worldBounds !== undefined) {
        merged.worldBounds = deepClone(missionDef.worldBounds);
      }
    }

    if (missionDef.vehicles !== undefined) {
      merged.vehicles = deepClone(missionDef.vehicles);
    } else if (!Array.isArray(merged.vehicles)) {
      merged.vehicles = [];
    }
    if (missionDef.mysteryPool !== undefined) {
      merged.mysteryPool = deepClone(missionDef.mysteryPool);
    }

    const missionScenario = deepClone(missionDef.scenario || {});
    for (const metaKey of ["id", "missionNo", "number", "title", "subtitle", "difficulty", "description", "startZoneId"]) {
      if (missionDef[metaKey] !== undefined && missionScenario[metaKey] === undefined) {
        missionScenario[metaKey] = deepClone(missionDef[metaKey]);
      }
    }
    merged.scenario = {
      ...(merged.scenario || {}),
      ...missionScenario,
    };

    if (Array.isArray(missionDef.defaultRoster)) {
      merged.defaultRoster = [...missionDef.defaultRoster];
    }

    // Resolve mission start zone so survivors spawn cleanly on mission maps
    const zoneIds = Object.keys(merged.zones || {});
    let startZoneId = missionDef.startZoneId || merged.scenario?.startZoneId || null;
    if (!startZoneId || !merged.zones?.[startZoneId]) {
      const flaggedStart = zoneIds.find((zId) => merged.zones[zId]?.isStart === true);
      startZoneId = flaggedStart || null;
    }

    if (merged.survivors && zoneIds.length > 0) {
      for (const [sId, sDef] of Object.entries(merged.survivors)) {
        if (missionDef.survivorSpawns?.[sId] && merged.zones[missionDef.survivorSpawns[sId]]) {
          sDef.spawnZone = missionDef.survivorSpawns[sId];
        } else if (startZoneId) {
          sDef.spawnZone = startZoneId;
        } else if (!merged.zones[sDef.spawnZone]) {
          sDef.spawnZone = zoneIds[0];
        }
      }
    }

    return merged;
  }

  constructor(gameData, options = {}) {
    const effectiveData = options.mission
      ? CoreEngine.applyMission(gameData, options.mission, options.tileDefinitions || null)
      : gameData;
    this.gameData = Object.freeze(deepClone(effectiveData));
    this.rng = typeof options.seed === "number" ? createSeededRng(options.seed) : Math.random;
    this.diceQueue = Array.isArray(options.diceQueue) ? [...options.diceQueue] : [];
    this.listeners = new Set();
    this.nextEnemyInstanceSeq = 1;
    this.state = this.buildInitialState(options);
  }

  subscribe(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit() {
    for (const fn of this.listeners) {
      fn(this.state);
    }
  }

  log(message) {
    this.state.logs.push({
      turn: this.state.turn,
      phase: this.state.phase,
      text: message,
    });
    if (this.state.logs.length > 200) {
      this.state.logs.shift();
    }
  }

  rollDie() {
    if (this.diceQueue.length > 0) {
      return this.diceQueue.shift();
    }
    return Math.floor(this.rng() * 6) + 1;
  }

  buildInitialState(options = {}) {
    const gd = this.gameData;
    const zones = {};
    const enemies = [];
    const openedBuildings = {};
    const rosterIds = options.roster || gd.defaultRoster || Object.keys(gd.survivors).slice(0, 4);
    const firstZoneId = Object.keys(gd.zones || {})[0] || null;

    for (const [zId, zDef] of Object.entries(gd.zones)) {
      zones[zId] = {
        ...deepClone(zDef),
        id: zId,
        objectives: deepClone(zDef.objectives || []),
        spawnActive: zDef.spawnActive !== undefined ? zDef.spawnActive : true,
        spawnDestroyed: Boolean(zDef.spawnDestroyed),
        noiseTokens: 0,
        droppedItems: [],
      };
      if (zDef.buildingId && zDef.type === "INDOOR") {
        // Check if starting survivors spawn inside this building; if so mark already opened
        const hasStartingSurvivor = rosterIds.some(
          (sId) => gd.survivors[sId]?.spawnZone === zId
        );
        if (hasStartingSurvivor) {
          openedBuildings[zDef.buildingId] = true;
        }
      }
      for (const initGroup of zDef.initialEnemies || []) {
        for (let i = 0; i < initGroup.count; i++) {
          enemies.push(this.createEnemyInstance(initGroup.enemyId, zId, false));
        }
      }
    }

    // Assign shuffled mysteryPool entries onto objectives marked isMystery: true
    if (Array.isArray(gd.mysteryPool) && gd.mysteryPool.length > 0) {
      const mysteryObjs = [];
      for (const z of Object.values(zones)) {
        for (const obj of z.objectives || []) {
          if (obj.isMystery) mysteryObjs.push(obj);
        }
      }
      const pool = deepClone(gd.mysteryPool);
      if (!options.noShuffle) shuffleInPlace(pool, this.rng);
      for (let i = 0; i < mysteryObjs.length && i < pool.length; i++) {
        const entry = pool[i];
        const obj = mysteryObjs[i];
        if (entry.onActivateEffect !== undefined) obj.onActivateEffect = entry.onActivateEffect;
        if (entry.unlocksColor !== undefined) obj.unlocksColor = entry.unlocksColor;
        if (entry.color !== undefined) obj.color = entry.color;
        if (entry.hiddenRewardItemId !== undefined) obj.hiddenRewardItemId = entry.hiddenRewardItemId;
        if (entry.xpReward !== undefined) obj.xpReward = entry.xpReward;
        if (entry.label !== undefined) obj.revealedLabel = entry.label;
      }
    }

    const computeInitialResolvedTiers = (sDef) => {
      const tiers = [];
      for (const lvl of gd.dangerLevels || []) {
        if ((lvl.minXp ?? 0) <= 0 && (sDef.skills?.[lvl.id]?.length || 0) <= 1) {
          tiers.push(lvl.id);
        }
      }
      return tiers;
    };

    const survivors = {};
    for (const sId of rosterIds) {
      const sDef = gd.survivors[sId];
      if (!sDef) continue;
      const slots = new Array(sDef.slotTypes.length).fill(null);
      for (const initItem of sDef.initialInventory || []) {
        if (initItem.slotIndex >= 0 && initItem.slotIndex < slots.length) {
          slots[initItem.slotIndex] = { itemId: initItem.itemId, needsReload: false };
        }
      }
      const spawnZone = zones[sDef.spawnZone] ? sDef.spawnZone : firstZoneId;
      const surv = {
        id: sId,
        name: sDef.name,
        zoneId: spawnZone,
        inVehicleId: null,
        alive: true,
        xp: 0,
        maxWounds: sDef.maxWounds ?? 2,
        overflowWounds: 0,
        maxSearchesPerTurn: sDef.maxSearchesPerTurn ?? 1,
        searchesUsedThisTurn: 0,
        canDiscardFreely: sDef.canDiscardFreely ?? true,
        slotTypes: [...sDef.slotTypes],
        slots,
        resources: {
          ap: sDef.resources?.ap ?? 3,
          maxAp: sDef.resources?.maxAp ?? 3,
          baseMaxAp: sDef.resources?.maxAp ?? 3,
        },
        armorSave: sDef.armorSave ?? null,
        skills: deepClone(sDef.skills || {}),
        chosenSkills: [],
        resolvedSkillTiers: computeInitialResolvedTiers(sDef),
        reorganizeSessionActive: false,
        freeReorganizeAvailable: false,
        visual: deepClone(sDef.visual || {}),
        turnDone: false,
        apSpentThisTurn: false,
        freeActionsUsed: {},
        turnSkillUses: {},
        phaseToughUsed: false,
      };
      survivors[sId] = surv;
    }

    // Normalize vehicles
    const vehicles = (gd.vehicles || []).map((v) => ({
      ...deepClone(v),
      drivable: v.drivable !== false,
      passengers: Array.isArray(v.passengers) ? [...v.passengers] : [],
      cargoItems: Array.isArray(v.cargoItems) ? [...v.cargoItems] : [],
      cargoCapacity: v.cargoCapacity ?? 0,
      cargoTags: Array.isArray(v.cargoTags) ? [...v.cargoTags] : [],
      searchDeckSubset: Array.isArray(v.searchDeckSubset) ? [...v.searchDeckSubset] : [],
      searchLimit: v.searchLimit ?? (v.searchDeckSubset?.length ? 1 : 0),
      searchesUsed: v.searchesUsed ?? 0,
      searchExhausted: Boolean(v.searchExhausted),
    }));

    // Build 62-card search deck
    const searchDeck = [];
    for (const cardSpec of gd.decks?.searchDeck || []) {
      const copies = cardSpec.copies || 1;
      for (let i = 0; i < copies; i++) {
        const { copies: _c, ...card } = cardSpec;
        searchDeck.push(deepClone(card));
      }
    }
    if (!options.noShuffle) shuffleInPlace(searchDeck, this.rng);

    // Build 42-card spawn deck
    const spawnDeck = (gd.decks?.spawnDeck || []).map((c) => deepClone(c));
    if (!options.noShuffle) shuffleInPlace(spawnDeck, this.rng);

    const firstSurvId = Object.keys(survivors)[0] || null;
    const totalObjectives = Object.values(zones).reduce(
      (sum, z) => sum + (z.objectives?.length || 0),
      0
    );

    const links = (gd.links || []).map((l) => ({
      ...deepClone(l),
      lockColor: l.lockColor || null,
      colorUnlocked: Boolean(l.colorUnlocked),
      linkedDoorGroupId: l.linkedDoorGroupId || null,
    }));

    const state = {
      turn: 1,
      phase: "PLAYER_PHASE", // PLAYER_PHASE | ZOMBIE_ACTIVATE | ZOMBIE_SPAWN | TURN_END_HOOKS | VICTORY | DEFEAT
      activeSurvivorId: firstSurvId,
      activeLocked: false,
      inspectedSurvivorId: firstSurvId,
      zones,
      links,
      vehicles,
      boardTiles: deepClone(gd.boardTiles || []),
      worldBounds: gd.worldBounds ? deepClone(gd.worldBounds) : null,
      escapedZombies: 0,
      openedBuildings,
      survivors,
      enemies,
      searchDeck,
      searchDiscard: [],
      spawnDeck,
      spawnDiscard: [],
      collectedObjectives: [],
      totalObjectives,
      pendingDecision: null,
      pendingItemQueue: [],
      pendingSkillChoices: [],
      zombiePhaseQueue: [],
      logs: [
        {
          turn: 1,
          phase: "PLAYER_PHASE",
          text: `🎮 劇本【${gd.scenario?.title || gd.meta?.title}】初始化完成。${gd.scenario?.description || `目標：收集全部 ${totalObjectives} 個目標物並完成任務條件！`}`,
        },
      ],
    };

    return state;
  }

  exportSaveState() {
    return {
      version: 2,
      missionId: this.gameData.scenario?.id || null,
      nextEnemyInstanceSeq: this.nextEnemyInstanceSeq,
      state: deepClone(this.state),
    };
  }

  importSaveState(snapshot) {
    if (
      !snapshot ||
      typeof snapshot !== "object" ||
      !snapshot.state ||
      !snapshot.state.zones ||
      !snapshot.state.survivors
    ) {
      return { ok: false, reason: "無效的存檔快照格式" };
    }
    this.state = deepClone(snapshot.state);
    this.nextEnemyInstanceSeq =
      typeof snapshot.nextEnemyInstanceSeq === "number"
        ? snapshot.nextEnemyInstanceSeq
        : (this.state.enemies?.length || 0) + 1;
    if (!Array.isArray(this.state.pendingSkillChoices)) {
      this.state.pendingSkillChoices = [];
    }
    this.emit();
    return { ok: true };
  }

  recruitRandomSurvivor(zoneId) {
    const unusedIds = Object.keys(this.gameData.survivors || {}).filter(
      (sId) => !this.state.survivors[sId]
    );
    if (unusedIds.length === 0) {
      this.log("⚠️ 沒有可招募的未使用生還者。");
      return null;
    }
    const pickIdx = Math.floor(this.rng() * unusedIds.length);
    const sId = unusedIds[pickIdx];
    const sDef = this.gameData.survivors[sId];
    const baseMaxAp = sDef.resources?.maxAp ?? 3;
    const initialResolvedTiers = (this.gameData.dangerLevels || [])
      .filter((lvl) => (lvl.minXp ?? 0) <= 0 && (sDef.skills?.[lvl.id]?.length || 0) <= 1)
      .map((lvl) => lvl.id);
    const surv = {
      id: sId,
      name: sDef.name,
      zoneId,
      inVehicleId: null,
      alive: true,
      xp: 0,
      maxWounds: sDef.maxWounds ?? 2,
      overflowWounds: 0,
      maxSearchesPerTurn: sDef.maxSearchesPerTurn ?? 1,
      searchesUsedThisTurn: 0,
      canDiscardFreely: sDef.canDiscardFreely ?? true,
      slotTypes: [...sDef.slotTypes],
      slots: new Array(sDef.slotTypes.length).fill(null),
      resources: {
        ap: baseMaxAp,
        maxAp: baseMaxAp,
        baseMaxAp,
      },
      armorSave: sDef.armorSave ?? null,
      skills: deepClone(sDef.skills || {}),
      chosenSkills: [],
      resolvedSkillTiers: initialResolvedTiers,
      reorganizeSessionActive: false,
      freeReorganizeAvailable: false,
      visual: deepClone(sDef.visual || {}),
      turnDone: false,
      apSpentThisTurn: false,
      freeActionsUsed: {},
      turnSkillUses: {},
      phaseToughUsed: false,
    };
    surv.resources.maxAp = getSurvivorMaxAp(surv, this.gameData);
    surv.resources.ap = surv.resources.maxAp;
    this.state.survivors[sId] = surv;
    this.log(`🤝 招募新隊友！【${surv.name}】在【${this.state.zones[zoneId]?.name || zoneId}】加入小隊（${surv.resources.ap} AP）！`);
    return surv;
  }

  createEnemyInstance(enemyId, zoneId, isNewSpawn = true) {
    const def = this.gameData.enemies[enemyId];
    const phase0 = def.phases[0];
    return {
      instanceId: `e_${this.nextEnemyInstanceSeq++}`,
      enemyId,
      zoneId,
      phaseIndex: 0,
      hp: phase0.hp,
      isNewSpawn,
      actedThisStep: false,
    };
  }

  getAvailableSupply(enemyId) {
    const def = this.gameData.enemies[enemyId];
    const limit = def?.supplyLimit ?? 99;
    const onBoard = this.state.enemies.filter((e) => e.enemyId === enemyId).length;
    return Math.max(0, limit - onBoard);
  }

  drawSearchCard() {
    if (this.state.searchDeck.length === 0 && this.state.searchDiscard.length > 0) {
      this.state.searchDeck = shuffleInPlace(this.state.searchDiscard, this.rng);
      this.state.searchDiscard = [];
      this.log("♻️ 搜尋牌庫抽乾，已重新洗勻棄牌堆。");
    }
    return this.state.searchDeck.shift() || null;
  }

  drawSpawnCard() {
    if (this.state.spawnDeck.length === 0 && this.state.spawnDiscard.length > 0) {
      this.state.spawnDeck = shuffleInPlace(this.state.spawnDiscard, this.rng);
      this.state.spawnDiscard = [];
      this.log("♻️ 喪屍遭遇牌庫抽乾，已重新洗勻棄牌堆。");
    }
    const card = this.state.spawnDeck.shift() || null;
    if (card) this.state.spawnDiscard.push(card);
    return card;
  }

  giveItemToSurvivor(survivorId, itemId) {
    const surv = this.state.survivors[survivorId];
    if (!surv || !surv.alive) return;
    const emptyIdx = surv.slots.findIndex((s) => s === null);
    if (emptyIdx !== -1) {
      surv.slots[emptyIdx] = { itemId, needsReload: false };
      return;
    }
    // Slots full: queue item discard decision
    this.state.pendingItemQueue.push({ survivorId, itemId });
    this.pumpPendingItemQueue();
  }

  pumpPendingItemQueue() {
    if (this.state.pendingDecision || this.state.pendingItemQueue.length === 0) return;
    const next = this.state.pendingItemQueue.shift();
    const surv = this.state.survivors[next.survivorId];
    if (!surv || !surv.alive) {
      this.pumpPendingItemQueue();
      return;
    }
    const emptyIdx = surv.slots.findIndex((s) => s === null);
    if (emptyIdx !== -1) {
      surv.slots[emptyIdx] = { itemId: next.itemId, needsReload: false };
      this.pumpPendingItemQueue();
      return;
    }
    const discardableSlots = [];
    for (let i = 0; i < surv.slots.length; i++) {
      const entry = surv.slots[i];
      if (!entry) continue;
      if (!this.gameData.equipments?.[entry.itemId]?.nonDiscardable) {
        discardableSlots.push(i);
      }
    }
    const newEq = this.gameData.equipments?.[next.itemId];
    this.state.pendingDecision = {
      type: "DISCARD_FOR_SLOT",
      reason: "NEW_ITEM",
      survivorId: surv.id,
      incomingItemId: next.itemId,
      discardableSlots,
      allowDropIncoming: true,
      message: `${surv.name} 裝備槽已滿，獲得【${newEq?.name || next.itemId}】！請選擇免費丟棄 1 張舊道具或放棄新卡：`,
    };
  }

  /**
   * Spawns enemies of `enemyId` at `zoneId`, honoring:
   * - maxOnBoard + overflowReplacement (replaces overflow boss with configured replacement list)
   * - escortSpawn (spawns configured escort units alongside primary unit, unless excludeOnSplit && isSplit)
   * - supplyLimit exhaustion -> triggers extra activation of all on-board enemies of that type
   */
  spawnEnemies(enemyId, count, zoneId, options = {}) {
    const { isNewSpawn = true, isSplit = false } = options;
    const def = this.gameData.enemies[enemyId];
    if (!def || count <= 0) return;

    for (let c = 0; c < count; c++) {
      // Check maxOnBoard overflow replacement
      if (typeof def.maxOnBoard === "number") {
        const currentCount = this.state.enemies.filter((e) => e.enemyId === enemyId).length;
        if (currentCount >= def.maxOnBoard) {
          if (Array.isArray(def.overflowReplacement) && def.overflowReplacement.length > 0) {
            this.log(
              `⚠️ 場上【${def.name}】已達上限（${def.maxOnBoard}），依規則改刷替代組合！`
            );
            for (const rep of def.overflowReplacement) {
              this.spawnEnemies(rep.enemyId, rep.count, zoneId, {
                isNewSpawn,
                isSplit: true, // overflowReplacement already specifies exact counts
              });
            }
            continue;
          }
        }
      }

      const avail = this.getAvailableSupply(enemyId);
      if (avail <= 0) {
        this.log(`🚨 【${def.name}】模型庫存耗盡！場上所有同類敵人立即獲得 1 次額外行動！`);
        this.queueExtraActivation(enemyId);
        break;
      }

      this.state.enemies.push(this.createEnemyInstance(enemyId, zoneId, isNewSpawn));

      // Escort spawn configured in enemy schema
      if (def.escortSpawn && !(isSplit && def.escortSpawn.excludeOnSplit)) {
        const escDef = this.gameData.enemies[def.escortSpawn.enemyId];
        this.log(
          `👥 【${def.name}】登場伴隨生成 ${def.escortSpawn.count} 隻【${escDef?.name || def.escortSpawn.enemyId}】！`
        );
        this.spawnEnemies(def.escortSpawn.enemyId, def.escortSpawn.count, zoneId, {
          isNewSpawn,
          isSplit: true,
        });
      }
    }
  }

  resolveSpawnCardAtZone(card, zoneId, contextLabel = "刷怪點") {
    if (!card) return;
    const danger = getTeamHighestDangerLevel(this.state, this.gameData);
    const tierSpec = card.tiers?.[danger.id];

    if (card.type === "EXTRA_ACTIVATION") {
      if (!tierSpec) {
        this.log(`🃏 抽到 #${card.cardNo}「${card.title}」（${danger.label}）：沒事！`);
        return;
      }
      const tDef = this.gameData.enemies[tierSpec.targetEnemyId];
      this.log(
        `⚡ 抽到 #${card.cardNo}「${card.title}」（${danger.label}）：場上所有【${tDef?.name || tierSpec.targetEnemyId}】立即額外行動 ${tierSpec.activations || 1} 次！`
      );
      for (let i = 0; i < (tierSpec.activations || 1); i++) {
        this.queueExtraActivation(tierSpec.targetEnemyId);
      }
      return;
    }

    if (card.type === "SEWER_SPAWN") {
      if (!tierSpec) {
        this.log(`🃏 抽到 #${card.cardNo}「${card.title}」（${danger.label}）：無效果。`);
        return;
      }
      const manholes = findNearestManholeZones(this.state);
      const eDef = this.gameData.enemies[tierSpec.enemyId];
      this.log(
        `🕳️ 抽到 #${card.cardNo}「${card.title}」（${danger.label}）：於最近下水道口（${manholes.map((z) => this.state.zones[z].name).join("、")}）各生成 ${tierSpec.count} 隻【${eDef?.name || tierSpec.enemyId}】！`
      );
      for (const mId of manholes) {
        this.spawnEnemies(tierSpec.enemyId, tierSpec.count, mId, { isNewSpawn: true });
      }
      return;
    }

    // STANDARD spawn card
    if (!tierSpec) {
      this.log(
        `🃏 ${contextLabel}【${this.state.zones[zoneId].name}】抽到 #${card.cardNo}（${danger.label}）：無喪屍出現。`
      );
      return;
    }
    const eDef = this.gameData.enemies[tierSpec.enemyId];
    this.log(
      `🧟 ${contextLabel}【${this.state.zones[zoneId].name}】抽到 #${card.cardNo}（${danger.label}）：生成 ${tierSpec.count} 隻【${eDef?.name || tierSpec.enemyId}】！`
    );
    this.spawnEnemies(tierSpec.enemyId, tierSpec.count, zoneId, { isNewSpawn: true });
  }

  onBuildingFirstOpened(buildingId) {
    const rooms = Object.values(this.state.zones).filter(
      (z) => z.buildingId === buildingId && z.status === "ACTIVE"
    );
    this.log(`🚪 建築首次開門！立即對 ${rooms.length} 個室內房間抽取喪屍遭遇卡...`);
    for (const room of rooms) {
      const card = this.drawSpawnCard();
      this.resolveSpawnCardAtZone(card, room.id, "首次破門室內刷怪");
    }
    if (this.state.zombiePhaseQueue.length > 0 && !this.state.pendingDecision) {
      this.processZombiePhaseQueue();
    }
  }

  queueExtraActivation(enemyId) {
    // Queue at front so extra activation executes immediately
    this.state.zombiePhaseQueue.unshift(
      { step: "ACTIVATE_STEP", filterEnemyId: enemyId, includeNewSpawn: false, isExtra: true }
    );
  }

  checkVictoryOrDefeat() {
    if (this.state.phase === "VICTORY" || this.state.phase === "DEFEAT") return;

    const aliveSurvivors = Object.values(this.state.survivors).filter((s) => s.alive);
    const scenario = this.gameData.scenario || {};
    const defeatConds = scenario.defeatConditions || ["ALL_SURVIVORS_DEAD"];

    if (defeatConds.includes("ALL_SURVIVORS_DEAD") && aliveSurvivors.length === 0) {
      this.state.phase = "DEFEAT";
      this.state.pendingDecision = null;
      this.state.zombiePhaseQueue = [];
      this.log("💀 全員陣亡，任務失敗！");
      return;
    }

    if (
      typeof scenario.maxEscapedZombies === "number" &&
      (this.state.escapedZombies || 0) >= scenario.maxEscapedZombies
    ) {
      this.state.phase = "DEFEAT";
      this.state.pendingDecision = null;
      this.state.zombiePhaseQueue = [];
      this.log(
        `💀 逃離戰場的喪屍已達上限（${this.state.escapedZombies}/${scenario.maxEscapedZombies}），任務失敗！`
      );
      return;
    }

    const victoryConds = scenario.victoryConditions || [];
    if (victoryConds.length === 0) return;

    let allMet = true;
    for (const cond of victoryConds) {
      if (
        cond === "OBJECTIVES_COLLECTED" ||
        cond === "ALL_OBJECTIVES_COLLECTED" ||
        cond === "ALL_OBJECTIVES_ACTIVATED"
      ) {
        const remaining = Object.values(this.state.zones).reduce(
          (sum, z) => sum + (z.objectives?.length || 0),
          0
        );
        if (remaining > 0) allMet = false;
      } else if (cond === "ALL_EXTRACTED") {
        if (
          aliveSurvivors.length === 0 ||
          !aliveSurvivors.every((s) => this.state.zones[s.zoneId]?.isExit === true)
        ) {
          allMet = false;
        }
      } else if (cond === "BOSS_DEFEATED") {
        const hasBoss = this.state.enemies.some((e) => this.gameData.enemies[e.enemyId]?.isBoss);
        if (hasBoss) allMet = false;
      } else if (cond === "ANY_SURVIVOR_DANGER_LEVEL") {
        const reqId = scenario.requiredDangerLevel;
        const reqLvl = (this.gameData.dangerLevels || []).find((l) => l.id === reqId);
        const reached = reqLvl
          ? aliveSurvivors.some((s) => s.xp >= reqLvl.minXp)
          : aliveSurvivors.some((s) => getDangerLevelForXp(s.xp, this.gameData).id === reqId);
        if (!reached) allMet = false;
      } else if (cond === "ALL_AT_CLEARED_SPAWN") {
        if (aliveSurvivors.length === 0) {
          allMet = false;
        } else {
          const zId = aliveSurvivors[0].zoneId;
          const allSameZone = aliveSurvivors.every((s) => s.zoneId === zId);
          const isSpawn = this.state.zones[zId]?.spawnPoint === true;
          const noEnemies = getEnemiesInZone(this.state, zId).length === 0;
          if (!allSameZone || !isSpawn || !noEnemies) allMet = false;
        }
      } else if (cond === "ALL_SPAWN_POINTS_DESTROYED") {
        const anyRemainingSpawn = Object.values(this.state.zones).some(
          (z) => z.spawnPoint === true
        );
        if (anyRemainingSpawn) allMet = false;
      } else if (cond === "OCCUPY_AND_CLEAR_ZONE") {
        const tZoneId = scenario.targetZoneId;
        const hasAliveHere = aliveSurvivors.some((s) => s.zoneId === tZoneId);
        const noEnemiesHere = getEnemiesInZone(this.state, tZoneId).length === 0;
        if (!tZoneId || !hasAliveHere || !noEnemiesHere) allMet = false;
      } else if (cond === "FOOD_REQUIREMENTS_MET") {
        const requiredItems = scenario.requiredFoodItems || [];
        const heldCounts = new Map();
        for (const s of aliveSurvivors) {
          for (const slot of s.slots || []) {
            if (!slot) continue;
            heldCounts.set(slot.itemId, (heldCounts.get(slot.itemId) || 0) + 1);
          }
        }
        for (const reqItemId of requiredItems) {
          const cnt = heldCounts.get(reqItemId) || 0;
          if (cnt <= 0) {
            allMet = false;
            break;
          }
          heldCounts.set(reqItemId, cnt - 1);
        }
      } else if (cond === "CARGO_EXTRACTED") {
        const reqCargo = scenario.requiredCargoCount ?? 1;
        const extractedVehicle = (this.state.vehicles || []).find(
          (v) =>
            this.state.zones[v.zoneId]?.isExit === true &&
            (v.cargoItems?.length || 0) >= reqCargo &&
            aliveSurvivors.length > 0 &&
            aliveSurvivors.every((s) => s.inVehicleId === v.id)
        );
        if (!extractedVehicle) allMet = false;
      }
    }

    if (allMet) {
      this.state.phase = "VICTORY";
      this.state.pendingDecision = null;
      this.state.zombiePhaseQueue = [];
      this.log("🏆 所有劇本勝利條件已達成！當場宣佈任務勝利！");
    }
  }

  applySkillPassiveUpgrades(survivor, newlyUnlockedSkillIds = []) {
    if (!survivor || !survivor.alive) return;
    const newMax = getSurvivorMaxAp(survivor, this.gameData);
    if (newMax > survivor.resources.maxAp) {
      const diff = newMax - survivor.resources.maxAp;
      survivor.resources.maxAp = newMax;
      survivor.resources.ap += diff;
      this.log(`⬆️ ${survivor.name} 升級解鎖新技能，最大 AP 提升至 ${newMax}！`);
    }
    for (const sId of newlyUnlockedSkillIds) {
      const eff = this.gameData.effects?.[sId];
      if (eff?.type === "ADD_SLOT") {
        const count = eff.count || 1;
        const slotType = eff.slotType || "BAG";
        for (let i = 0; i < count; i++) {
          survivor.slotTypes.push(slotType);
          survivor.slots.push(null);
        }
        this.log(`🎒 ${survivor.name} 解鎖【${eff.label || sId}】，新增 ${count} 個 ${slotType} 槽位！`);
      }
    }
  }

  checkLevelUpSkillChoices() {
    const st = this.state;
    if (st.phase === "VICTORY" || st.phase === "DEFEAT") return;
    if (!Array.isArray(st.pendingSkillChoices)) st.pendingSkillChoices = [];

    const levels = this.gameData.dangerLevels || [];
    for (const surv of Object.values(st.survivors)) {
      if (!surv.alive) continue;
      if (!Array.isArray(surv.chosenSkills)) surv.chosenSkills = [];
      if (!Array.isArray(surv.resolvedSkillTiers)) surv.resolvedSkillTiers = [];

      for (const lvl of levels) {
        if (surv.xp < lvl.minXp) continue;
        if (surv.resolvedSkillTiers.includes(lvl.id)) continue;

        const skillIds = surv.skills?.[lvl.id] || [];
        if (skillIds.length <= 1) {
          surv.resolvedSkillTiers.push(lvl.id);
          this.applySkillPassiveUpgrades(surv, skillIds);
        } else {
          const alreadyQueued = st.pendingSkillChoices.some(
            (q) => q.survivorId === surv.id && q.tierId === lvl.id
          );
          const isCurrent =
            st.pendingDecision?.type === "CHOOSE_LEVEL_SKILL" &&
            st.pendingDecision.survivorId === surv.id &&
            st.pendingDecision.tierId === lvl.id;
          if (!alreadyQueued && !isCurrent) {
            st.pendingSkillChoices.push({
              survivorId: surv.id,
              tierId: lvl.id,
              skillIds: [...skillIds],
            });
          }
        }
      }
    }

    this.pumpPendingSkillChoices();
  }

  pumpPendingSkillChoices() {
    const st = this.state;
    if (st.pendingDecision || st.phase === "VICTORY" || st.phase === "DEFEAT") return;
    if (!Array.isArray(st.pendingSkillChoices) || st.pendingSkillChoices.length === 0) return;

    while (st.pendingSkillChoices.length > 0) {
      const next = st.pendingSkillChoices.shift();
      const surv = st.survivors[next.survivorId];
      if (!surv || !surv.alive) continue;
      if (surv.resolvedSkillTiers?.includes(next.tierId)) continue;
      const tierDef = (this.gameData.dangerLevels || []).find((l) => l.id === next.tierId);
      st.pendingDecision = {
        type: "CHOOSE_LEVEL_SKILL",
        survivorId: surv.id,
        tierId: next.tierId,
        skillIds: [...next.skillIds],
        message: `⬆️ ${surv.name} 晉升至【${tierDef?.label || next.tierId}】！請從以下技能中選擇 1 項解鎖：`,
      };
      return;
    }
  }

  lockActiveSurvivorIfNeeded(survivor) {
    this.state.activeSurvivorId = survivor.id;
    this.state.inspectedSurvivorId = survivor.id;
    this.state.activeLocked = true;
    survivor.apSpentThisTurn = true;
    this.applySkillPassiveUpgrades(survivor);
  }

  autoAdvanceActiveSurvivor() {
    const active = this.state.survivors[this.state.activeSurvivorId];
    if (
      active &&
      active.alive &&
      !active.turnDone &&
      (active.resources.ap > 0 || active.reorganizeSessionActive)
    ) {
      return;
    }
    if (active && active.alive && active.resources.ap <= 0) {
      active.turnDone = true;
      active.reorganizeSessionActive = false;
      active.freeReorganizeAvailable = false;
    }
    this.state.activeLocked = false;
    const next = Object.values(this.state.survivors).find((s) => s.alive && !s.turnDone);
    if (next) {
      this.state.activeSurvivorId = next.id;
      this.state.inspectedSurvivorId = next.id;
    }
  }

  getCallbacks() {
    return {
      log: (msg) => this.log(msg),
      rollDie: () => this.rollDie(),
      random: () => this.rng(),
      drawSearchCard: () => this.drawSearchCard(),
      discardSearchCard: (c) => this.state.searchDiscard.push(c),
      giveItemToSurvivor: (sId, itemId) => this.giveItemToSurvivor(sId, itemId),
      onBuildingFirstOpened: (bId) => this.onBuildingFirstOpened(bId),
      recruitRandomSurvivor: (zId) => this.recruitRandomSurvivor(zId),
      spawnAmbushEnemy: (zId, enemyId, count) => {
        this.spawnEnemies(enemyId, count, zId, { isNewSpawn: false });
      },
      inflictDirectWound: (sId) => {
        applySingleWound(this.state, this.gameData, sId, {}, this.getCallbacks());
      },
    };
  }

  dispatch(action) {
    if (!action || !action.type) return { ok: false, reason: "無效指令" };
    const st = this.state;

    // Inspection actions are always allowed (dual-pointer isolation)
    if (action.type === "INSPECT_SURVIVOR") {
      if (st.survivors[action.survivorId]) {
        st.inspectedSurvivorId = action.survivorId;
        this.emit();
        return { ok: true };
      }
      return { ok: false, reason: "找不到指定生還者" };
    }
    if (action.type === "RETURN_TO_ACTIVE") {
      st.inspectedSurvivorId = st.activeSurvivorId;
      this.emit();
      return { ok: true };
    }

    if (st.phase === "VICTORY" || st.phase === "DEFEAT") {
      return { ok: false, reason: "遊戲已結束" };
    }

    // Pending decision resolution
    if (st.pendingDecision) {
      const res = this.resolvePendingDecision(action);
      this.checkLevelUpSkillChoices();
      this.checkVictoryOrDefeat();
      this.emit();
      return res;
    }

    // QA / Debug test helpers (data-driven, never hardcoded IDs)
    if (action.type === "QA_GIVE_ITEM") {
      this.giveItemToSurvivor(action.survivorId || st.activeSurvivorId, action.itemId);
      this.log(`🧪 [QA] 已發放【${this.gameData.equipments?.[action.itemId]?.name || action.itemId}】。`);
      this.emit();
      return { ok: true };
    }
    if (action.type === "QA_FORCE_SPAWN_CARD") {
      const card = this.gameData.decks.spawnDeck.find((c) => c.cardNo === action.cardNo);
      if (!card) return { ok: false, reason: "找不到指定編號遭遇卡" };
      const targetZone =
        action.zoneId ||
        Object.keys(st.zones).find((zId) => st.zones[zId].spawnPoint) ||
        Object.keys(st.zones)[0];
      this.resolveSpawnCardAtZone(deepClone(card), targetZone, "QA 強制抽卡");
      if (st.zombiePhaseQueue.length > 0 && !st.pendingDecision) {
        this.processZombiePhaseQueue();
      }
      this.checkVictoryOrDefeat();
      this.emit();
      return { ok: true };
    }
    if (action.type === "QA_ADD_XP") {
      const surv = st.survivors[action.survivorId || st.activeSurvivorId];
      if (surv) {
        surv.xp += action.amount || 7;
        this.log(`🧪 [QA] ${surv.name} 獲得 +${action.amount || 7} XP（總計 ${surv.xp} XP）。`);
        this.checkLevelUpSkillChoices();
      }
      this.checkVictoryOrDefeat();
      this.emit();
      return { ok: true };
    }
    if (action.type === "QA_SPAWN_HORDE") {
      const targetZoneId =
        action.zoneId ||
        st.survivors[st.activeSurvivorId]?.zoneId ||
        Object.keys(st.zones)[0];
      const enemyId = action.enemyId || Object.keys(this.gameData.enemies || {})[0];
      const eDef = this.gameData.enemies?.[enemyId];
      if (!targetZoneId || !st.zones[targetZoneId] || !eDef) {
        return { ok: false, reason: "無效的屍潮生成區域或敵人類型" };
      }
      const count = Math.max(1, Math.min(100, Number(action.count) || 28));
      for (let i = 0; i < count; i++) {
        st.enemies.push(this.createEnemyInstance(enemyId, targetZoneId, false));
      }
      this.log(`🧪 [QA] 已於【${st.zones[targetZoneId].name}】生成 ${count} 隻【${eDef.name}】屍潮！`);
      this.emit();
      return { ok: true, count, zoneId: targetZoneId, enemyId };
    }

    if (st.phase !== "PLAYER_PHASE") {
      return { ok: false, reason: "目前非玩家行動階段" };
    }

    // Switch active survivor only when not locked
    if (action.type === "SELECT_SURVIVOR") {
      if (st.activeLocked) {
        st.inspectedSurvivorId = action.survivorId;
        this.emit();
        return { ok: true, readOnly: true };
      }
      const target = st.survivors[action.survivorId];
      if (!target || !target.alive || target.turnDone) {
        st.inspectedSurvivorId = action.survivorId;
        this.emit();
        return { ok: true, readOnly: true };
      }
      st.activeSurvivorId = action.survivorId;
      st.inspectedSurvivorId = action.survivorId;
      this.emit();
      return { ok: true };
    }

    if (action.type === "END_PLAYER_PHASE") {
      this.startZombiePhase();
      this.checkVictoryOrDefeat();
      this.emit();
      return { ok: true };
    }

    const survivor = st.survivors[st.activeSurvivorId];
    if (!survivor || !survivor.alive || survivor.turnDone) {
      return { ok: false, reason: "目前沒有可行動的生還者，請結束玩家階段" };
    }

    // Enforce dual-pointer read-only guard: cannot act while inspecting someone else
    if (st.inspectedSurvivorId !== st.activeSurvivorId) {
      return { ok: false, reason: "目前處於唯讀檢視模式，請先返回當前行動角色" };
    }

    const REORG_SESSION_SAFE_ACTIONS = new Set([
      "UNLOCK_REORGANIZE",
      "LOCK_REORGANIZE",
      "REORGANIZE_OR_TRADE",
      "DISCARD_ITEM",
    ]);
    if (!REORG_SESSION_SAFE_ACTIONS.has(action.type) && survivor.reorganizeSessionActive) {
      survivor.reorganizeSessionActive = false;
    }

    const cbs = this.getCallbacks();
    let result = { ok: false, reason: `未知指令：${action.type}` };

    switch (action.type) {
      case "MOVE":
        result = resolveMove(st, this.gameData, survivor, action.targetZoneId, cbs.log);
        if (result.ok) this.lockActiveSurvivorIfNeeded(survivor);
        break;
      case "OPEN_DOOR":
        result = resolveOpenDoor(st, this.gameData, survivor, action.linkIndex, cbs);
        if (result.ok) this.lockActiveSurvivorIfNeeded(survivor);
        break;
      case "SEARCH":
        result = resolveSearch(st, this.gameData, survivor, cbs);
        if (result.ok) this.lockActiveSurvivorIfNeeded(survivor);
        break;
      case "PICKUP_OBJECTIVE":
        result = resolvePickupObjective(st, this.gameData, survivor, action.objectiveId, cbs);
        if (result.ok) this.lockActiveSurvivorIfNeeded(survivor);
        break;
      case "CRAFT":
        result = resolveCraft(st, this.gameData, survivor, action.slotA, action.slotB, cbs);
        if (result.ok) this.lockActiveSurvivorIfNeeded(survivor);
        break;
      case "UNLOCK_REORGANIZE": {
        if (survivor.reorganizeSessionActive) {
          result = { ok: true, apSpent: 0, alreadyUnlocked: true };
          break;
        }
        if (survivor.freeReorganizeAvailable) {
          survivor.freeReorganizeAvailable = false;
          survivor.reorganizeSessionActive = true;
          this.lockActiveSurvivorIfNeeded(survivor);
          this.log(`🎒 ${survivor.name} 使用搜尋附贈的免費整理（0 AP），已解鎖本回合裝備整理與同格交易！`);
          result = { ok: true, apSpent: 0 };
        } else {
          const apCost = this.gameData.rules?.defaultReorganizeApCost ?? 1;
          const costRes = consumeActionCost(survivor, this.gameData, "REORGANIZE_OR_TRADE", apCost);
          if (!costRes.ok) {
            result = costRes;
          } else {
            survivor.reorganizeSessionActive = true;
            this.lockActiveSurvivorIfNeeded(survivor);
            this.log(`🎒 ${survivor.name} 消耗 ${costRes.apSpent} AP 解鎖裝備整理與同格交易模式（後續交換 0 AP）！`);
            result = { ok: true, apSpent: costRes.apSpent };
          }
        }
        break;
      }
      case "LOCK_REORGANIZE":
        survivor.reorganizeSessionActive = false;
        this.log(`🔒 ${survivor.name} 結束裝備整理模式。`);
        result = { ok: true };
        break;
      case "REORGANIZE_OR_TRADE":
        result = resolveReorganizeOrTrade(st, this.gameData, survivor, action, cbs.log);
        if (result.ok) this.lockActiveSurvivorIfNeeded(survivor);
        break;
      case "DISCARD_ITEM":
        result = resolveDiscardItem(st, this.gameData, survivor, action.slotIndex, cbs.log);
        break;
      case "RELOAD":
        result = resolveReload(st, this.gameData, survivor, action.slotIndex, cbs.log);
        if (result.ok) this.lockActiveSurvivorIfNeeded(survivor);
        break;
      case "ATTACK":
        result = initiateAttack(st, this.gameData, survivor, action, cbs);
        if (result.ok) {
          this.lockActiveSurvivorIfNeeded(survivor);
          if (result.paused && result.pendingDecision) {
            st.pendingDecision = result.pendingDecision;
          }
        }
        break;
      case "USE_SKILL":
        result = resolveUseSkill(st, this.gameData, survivor, action, cbs);
        if (result.ok) this.lockActiveSurvivorIfNeeded(survivor);
        break;
      case "MAKE_NOISE": {
        if (survivor.resources.ap < 1) {
          result = { ok: false, reason: "AP 不足" };
        } else {
          survivor.resources.ap -= 1;
          st.zones[survivor.zoneId].noiseTokens =
            (st.zones[survivor.zoneId].noiseTokens || 0) + 1;
          this.log(`📢 ${survivor.name} 刻意製造噪音（+1 噪音標記）。`);
          this.lockActiveSurvivorIfNeeded(survivor);
          result = { ok: true };
        }
        break;
      }
      case "DESTROY_SPAWN_POINT":
        result = resolveDestroySpawnPoint(st, this.gameData, survivor, cbs.log);
        if (result.ok) this.lockActiveSurvivorIfNeeded(survivor);
        break;
      case "ENTER_VEHICLE":
        result = resolveEnterVehicle(st, this.gameData, survivor, action.vehicleId, cbs.log);
        if (result.ok) this.lockActiveSurvivorIfNeeded(survivor);
        break;
      case "EXIT_VEHICLE":
        result = resolveExitVehicle(st, this.gameData, survivor, cbs.log);
        if (result.ok) this.lockActiveSurvivorIfNeeded(survivor);
        break;
      case "DRIVE_RAM":
        result = resolveVehicleDriveRam(st, this.gameData, survivor, action.targetZoneId, cbs);
        if (result.ok) this.lockActiveSurvivorIfNeeded(survivor);
        break;
      case "SEARCH_VEHICLE":
        result = resolveSearchVehicle(st, this.gameData, survivor, action.vehicleId, cbs);
        if (result.ok) this.lockActiveSurvivorIfNeeded(survivor);
        break;
      case "LOAD_CARGO":
        result = resolveLoadCargo(st, this.gameData, survivor, action.vehicleId, action.slotIndex, cbs.log);
        if (result.ok) this.lockActiveSurvivorIfNeeded(survivor);
        break;
      case "UNLOAD_CARGO":
        result = resolveUnloadCargo(st, this.gameData, survivor, action.vehicleId, action.cargoIndex, cbs);
        if (result.ok) this.lockActiveSurvivorIfNeeded(survivor);
        break;
      case "END_SURVIVOR_TURN":
        survivor.turnDone = true;
        survivor.reorganizeSessionActive = false;
        survivor.freeReorganizeAvailable = false;
        st.activeLocked = false;
        this.log(`⏭️ ${survivor.name} 結束本回合行動。`);
        this.autoAdvanceActiveSurvivor();
        result = { ok: true };
        break;
      default:
        break;
    }

    if (result.ok) {
      if (action.type !== "SEARCH" && !REORG_SESSION_SAFE_ACTIONS.has(action.type)) {
        survivor.freeReorganizeAvailable = false;
      }
      this.checkLevelUpSkillChoices();
      if (!st.pendingDecision) {
        this.autoAdvanceActiveSurvivor();
      }
    }

    this.checkVictoryOrDefeat();
    this.emit();
    return result;
  }

  resolvePendingDecision(action) {
    const st = this.state;
    const dec = st.pendingDecision;
    const cbs = this.getCallbacks();

    if (dec.type === "OFFER_REROLL" && action.type === "RESOLVE_REROLL") {
      st.pendingDecision = null;
      const ctx = dec.combatCtx;
      const attacker = st.survivors[ctx.attackerId];
      if (action.doReroll && action.sourceIndex !== undefined) {
        const src = dec.rerollSources[action.sourceIndex];
        if (src?.kind === "SKILL_TURN") {
          attacker.turnSkillUses[src.effectId] = (attacker.turnSkillUses[src.effectId] || 0) + 1;
        }
        const newRolls = [];
        for (let i = 0; i < ctx.profile.dice; i++) {
          newRolls.push(this.rollDie());
        }
        ctx.rolls = newRolls;
        ctx.remainingHits = newRolls.filter(
          (r) => r + ctx.profile.pipBonus >= ctx.profile.accuracy
        ).length;
        ctx.rerolled = true;
        this.log(
          `🔄 ${attacker.name} 使用【${src?.label || "重擲"}】重擲：[${newRolls.join(", ")}] → ${ctx.remainingHits} 命中！`
        );
      }
      const res = continueHitResolution(st, this.gameData, ctx, cbs);
      if (res.paused && res.pendingDecision) {
        st.pendingDecision = res.pendingDecision;
      } else {
        this.autoAdvanceActiveSurvivor();
      }
      return { ok: true };
    }

    if (dec.type === "CHOOSE_ATTACK_TARGET" && action.type === "RESOLVE_ATTACK_TARGET") {
      if (!dec.candidateEnemyIds.includes(action.enemyInstanceId)) {
        return { ok: false, reason: "無效的目標敵人" };
      }
      st.pendingDecision = null;
      const res = continueHitResolution(st, this.gameData, dec.combatCtx, cbs, action.enemyInstanceId);
      if (res.paused && res.pendingDecision) {
        st.pendingDecision = res.pendingDecision;
      } else {
        this.autoAdvanceActiveSurvivor();
      }
      return { ok: true };
    }

    if (dec.type === "ASSIGN_WOUND_TARGET" && action.type === "RESOLVE_WOUND_TARGET") {
      if (!dec.candidateIds.includes(action.survivorId)) {
        return { ok: false, reason: "無效的承傷生還者" };
      }
      st.pendingDecision = null;
      const woundRes = applySingleWound(
        st,
        this.gameData,
        action.survivorId,
        { useNegateItemSlot: action.useNegateItemSlot },
        cbs
      );

      const remainingAfterThis = (dec.remainingWounds || 1) - 1;
      const resumeCallback = () => {
        if (remainingAfterThis > 0) {
          const aliveCands = dec.candidateIds.filter((id) => st.survivors[id]?.alive);
          if (aliveCands.length > 0) {
            st.pendingDecision = {
              ...dec,
              candidateIds: aliveCands,
              remainingWounds: remainingAfterThis,
            };
            return;
          }
        }
        if (dec.resumeType === "COMBAT" && dec.combatCtx) {
          const res = continueHitResolution(st, this.gameData, dec.combatCtx, cbs);
          if (res.paused && res.pendingDecision) {
            st.pendingDecision = res.pendingDecision;
          } else {
            this.autoAdvanceActiveSurvivor();
          }
        } else if (dec.resumeType === "ZOMBIE_PHASE") {
          this.processZombiePhaseQueue();
        }
      };

      if (woundRes.paused && woundRes.pendingDecision) {
        st.pendingDecision = {
          ...woundRes.pendingDecision,
          afterDiscardResume: {
            remainingAfterThis,
            origDec: dec,
          },
        };
      } else {
        resumeCallback();
      }
      return { ok: true };
    }

    if (dec.type === "DISCARD_FOR_SLOT" && action.type === "RESOLVE_DISCARD_SLOT") {
      const surv = st.survivors[dec.survivorId];
      st.pendingDecision = null;
      if (action.dropIncoming && dec.allowDropIncoming) {
        const eq = this.gameData.equipments?.[dec.incomingItemId];
        this.log(`${surv.name} 放棄了剛獲得的【${eq?.name || dec.incomingItemId}】。`);
      } else {
        const slotIdx = action.slotIndex;
        if (!dec.discardableSlots.includes(slotIdx)) {
          st.pendingDecision = dec;
          return { ok: false, reason: "無法丟棄此槽位物品" };
        }
        const oldEq = this.gameData.equipments?.[surv.slots[slotIdx]?.itemId];
        const newEq = this.gameData.equipments?.[dec.incomingItemId];
        surv.slots[slotIdx] = { itemId: dec.incomingItemId, needsReload: false };
        this.log(
          `${surv.name} 丟棄【${oldEq?.name}】，將【${newEq?.name || dec.incomingItemId}】放入槽位 ${slotIdx + 1}。`
        );
      }

      if (dec.afterDiscardResume) {
        const { remainingAfterThis, origDec } = dec.afterDiscardResume;
        if (remainingAfterThis > 0) {
          const aliveCands = origDec.candidateIds.filter((id) => st.survivors[id]?.alive);
          if (aliveCands.length > 0) {
            st.pendingDecision = {
              ...origDec,
              candidateIds: aliveCands,
              remainingWounds: remainingAfterThis,
            };
            return { ok: true };
          }
        }
        if (origDec.resumeType === "COMBAT" && origDec.combatCtx) {
          const res = continueHitResolution(st, this.gameData, origDec.combatCtx, cbs);
          if (res.paused && res.pendingDecision) {
            st.pendingDecision = res.pendingDecision;
          } else {
            this.autoAdvanceActiveSurvivor();
          }
        } else if (origDec.resumeType === "ZOMBIE_PHASE") {
          this.processZombiePhaseQueue();
        }
      } else {
        this.pumpPendingItemQueue();
      }
      return { ok: true };
    }

    if (dec.type === "CHOOSE_BOSS_DIRECTION" && action.type === "RESOLVE_BOSS_DIRECTION") {
      if (!dec.firstSteps.includes(action.targetZoneId)) {
        return { ok: false, reason: "無效的移動方向" };
      }
      st.pendingDecision = null;
      const boss = st.enemies.find((e) => e.instanceId === dec.bossInstanceId);
      if (boss) {
        boss.zoneId = action.targetZoneId;
        const bDef = this.gameData.enemies[boss.enemyId];
        this.log(
          `👹 【${bDef.name}】朝玩家指定的【${st.zones[action.targetZoneId].name}】推進！`
        );
      }
      this.processZombiePhaseQueue();
      return { ok: true };
    }

    if (dec.type === "CHOOSE_LEVEL_SKILL" && action.type === "RESOLVE_SKILL_CHOICE") {
      if (!dec.skillIds.includes(action.skillId)) {
        return { ok: false, reason: "無效的升級技能選項" };
      }
      const surv = st.survivors[dec.survivorId];
      st.pendingDecision = null;
      if (surv) {
        if (!Array.isArray(surv.chosenSkills)) surv.chosenSkills = [];
        if (!Array.isArray(surv.resolvedSkillTiers)) surv.resolvedSkillTiers = [];
        if (!surv.chosenSkills.includes(action.skillId)) {
          surv.chosenSkills.push(action.skillId);
        }
        if (!surv.resolvedSkillTiers.includes(dec.tierId)) {
          surv.resolvedSkillTiers.push(dec.tierId);
        }
        const eff = this.gameData.effects?.[action.skillId];
        this.log(
          `🌟 ${surv.name} 在【${dec.tierId}】階段選擇並解鎖技能：【${eff?.label || action.skillId}】！`
        );
        this.applySkillPassiveUpgrades(surv, [action.skillId]);
      }
      this.pumpPendingSkillChoices();
      if (!st.pendingDecision) {
        this.pumpPendingItemQueue();
      }
      if (!st.pendingDecision && st.phase === "PLAYER_PHASE") {
        this.autoAdvanceActiveSurvivor();
      }
      return { ok: true };
    }

    return { ok: false, reason: `請先處理當前待決策事件（${dec.type}）` };
  }

  startZombiePhase() {
    const st = this.state;
    st.activeLocked = false;
    for (const surv of Object.values(st.survivors)) {
      surv.phaseToughUsed = false;
      surv.reorganizeSessionActive = false;
      surv.freeReorganizeAvailable = false;
    }

    this.log(`--- 進入第 ${st.turn} 回合：喪屍階段 ---`);
    st.phase = "ZOMBIE_ACTIVATE";

    // Strict official sequence:
    // 1. All existing (!isNewSpawn) zombies do Action 1 (attack if sharing zone, else move)
    // 2. All fast zombies (actionsPerTurn >= 2, !isNewSpawn) do Action 2 (attack if sharing zone, else move)
    // 3. ZOMBIE_SPAWN across all spawnPoints clockwise
    // 4. TURN_END_HOOKS
    st.zombiePhaseQueue = [
      { step: "ACTIVATE_STEP", actionRound: 1, filterEnemyId: null, includeNewSpawn: false },
      { step: "ACTIVATE_STEP", actionRound: 2, filterEnemyId: null, includeNewSpawn: false },
      { step: "SPAWN_PHASE" },
      { step: "TURN_END" },
    ];

    this.processZombiePhaseQueue();
  }

  processZombiePhaseQueue() {
    const st = this.state;
    while (st.zombiePhaseQueue.length > 0 && !st.pendingDecision && st.phase !== "DEFEAT" && st.phase !== "VICTORY") {
      const task = st.zombiePhaseQueue.shift();

      if (task.step === "ACTIVATE_STEP") {
        st.phase = "ZOMBIE_ACTIVATE";
        const paused = this.executeActivationRound(task);
        if (paused) return;
      } else if (task.step === "ATTACK_QUEUE_ITEM") {
        const aliveInZone = Object.values(st.survivors).filter(
          (s) => s.alive && s.zoneId === task.zoneId
        );
        if (aliveInZone.length === 0) continue;
        const eDef = this.gameData.enemies[task.enemyId];
        this.log(
          `🚨 埋身攻擊！【${this.state.zones[task.zoneId].name}】的【${eDef.name}】造成 ${task.damage} 點必中傷害！`
        );
        st.pendingDecision = {
          type: "ASSIGN_WOUND_TARGET",
          sourceLabel: `${eDef.name} 攻擊`,
          zoneId: task.zoneId,
          candidateIds: aliveInZone.map((s) => s.id),
          remainingWounds: task.damage,
          resumeType: "ZOMBIE_PHASE",
          message: `【${eDef.name}】在【${st.zones[task.zoneId].name}】發動必中攻擊（${task.damage} 點傷害），請指派承傷生還者：`,
        };
        return;
      } else if (task.step === "MOVE_GROUP") {
        const paused = this.executeMoveGroup(task);
        if (paused) return;
      } else if (task.step === "SPAWN_PHASE") {
        st.phase = "ZOMBIE_SPAWN";
        const spawnZones = Object.keys(st.zones).filter(
          (zId) =>
            st.zones[zId].spawnPoint === true &&
            st.zones[zId].spawnActive !== false &&
            st.zones[zId].status === "ACTIVE"
        );
        for (const zId of spawnZones) {
          const card = this.drawSpawnCard();
          this.resolveSpawnCardAtZone(card, zId, "刷怪點");
        }
      } else if (task.step === "TURN_END") {
        this.executeTurnEndHooks();
      }
    }
  }

  executeActivationRound(task) {
    const st = this.state;
    const { actionRound = 1, filterEnemyId = null, includeNewSpawn = false } = task;

    // Snapshot eligible enemies at start of this activation step
    const eligible = st.enemies.filter((e) => {
      if (!includeNewSpawn && e.isNewSpawn) return false;
      if (filterEnemyId && e.enemyId !== filterEnemyId) return false;
      const def = this.gameData.enemies[e.enemyId];
      if (!task.isExtra && (def.actionsPerTurn || 1) < actionRound) return false;
      return true;
    });

    if (eligible.length === 0) return false;

    const attackTasks = [];
    const moveGroupsMap = new Map();

    for (const enemy of eligible) {
      const aliveInZone = Object.values(st.survivors).filter(
        (s) => s.alive && s.zoneId === enemy.zoneId
      );
      const def = this.gameData.enemies[enemy.enemyId];
      const phase = def.phases[enemy.phaseIndex] || def.phases[0];
      const enemyZone = st.zones[enemy.zoneId];

      if (aliveInZone.length > 0) {
        attackTasks.push({
          step: "ATTACK_QUEUE_ITEM",
          enemyInstanceId: enemy.instanceId,
          enemyId: enemy.enemyId,
          zoneId: enemy.zoneId,
          damage: phase.damage || 1,
        });
      } else if (enemyZone?.isZombieExit === true) {
        const idx = st.enemies.findIndex((e) => e.instanceId === enemy.instanceId);
        if (idx !== -1) st.enemies.splice(idx, 1);
        st.escapedZombies = (st.escapedZombies || 0) + 1;
        const maxEsc = this.gameData.scenario?.maxEscapedZombies;
        this.log(
          `🏃 1 隻【${def.name}】從【${enemyZone.name}】逃離戰場！（累計逃離：${st.escapedZombies}${typeof maxEsc === "number" ? ` / ${maxEsc}` : ""}）`
        );
        if (typeof maxEsc === "number" && st.escapedZombies >= maxEsc) {
          this.checkVictoryOrDefeat();
          return true;
        }
      } else {
        const key = `${enemy.zoneId}::${enemy.enemyId}`;
        if (!moveGroupsMap.has(key)) {
          moveGroupsMap.set(key, {
            step: "MOVE_GROUP",
            fromZoneId: enemy.zoneId,
            enemyId: enemy.enemyId,
            enemyInstanceIds: [],
          });
        }
        moveGroupsMap.get(key).enemyInstanceIds.push(enemy.instanceId);
      }
    }

    // Strict official order within the step: ALL attacks first, then ALL moves
    const subTasks = [...attackTasks, ...moveGroupsMap.values()];
    if (subTasks.length > 0) {
      st.zombiePhaseQueue.unshift(...subTasks);
    }
    return false;
  }

  executeMoveGroup(task) {
    const st = this.state;
    const groupEnemies = task.enemyInstanceIds
      .map((id) => st.enemies.find((e) => e.instanceId === id))
      .filter((e) => e && e.zoneId === task.fromZoneId);

    if (groupEnemies.length === 0) return false;

    const { reason, targetZones } = findEnemyTargetZones(
      st,
      this.gameData,
      task.fromZoneId,
      getEffectsByType
    );
    if (targetZones.length === 0) return false;

    const { firstSteps } = findShortestFirstSteps(st, task.fromZoneId, targetZones);
    if (firstSteps.length === 0) return false;

    const def = this.gameData.enemies[task.enemyId];
    const availableSupply = this.getAvailableSupply(task.enemyId);
    const plan = computeGroupSplitPlan(groupEnemies, firstSteps, def, availableSupply);

    if (plan.type === "BOSS_CHOICE") {
      st.pendingDecision = {
        type: "CHOOSE_BOSS_DIRECTION",
        bossInstanceId: plan.bossEnemy.instanceId,
        firstSteps: plan.firstSteps,
        message: `【${def.name}】面臨等距分岔路徑（BOSS 不分裂），請選擇其移動方向：`,
      };
      return true;
    }

    if (plan.type === "MOVE") {
      const destId = plan.assignments[0].targetZoneId;
      for (const e of plan.assignments[0].existingEnemies) {
        e.zoneId = destId;
      }
      this.log(
        `👣 ${groupEnemies.length} 隻【${def.name}】依${reason === "SIGHT" ? "視線" : "噪音"}移動至【${st.zones[destId].name}】。`
      );
      this.checkCloseQuartersAlert(destId);
    } else if (plan.type === "SPLIT") {
      this.log(
        `🔀 ${groupEnemies.length} 隻【${def.name}】遇 ${firstSteps.length} 條等距路徑分流${plan.extrasToSpawn > 0 ? `（從供應池補出 ${plan.extrasToSpawn} 隻湊齊雙數分裂）` : ""}！`
      );
      for (const branch of plan.assignments) {
        for (const e of branch.existingEnemies) {
          e.zoneId = branch.targetZoneId;
        }
        if (branch.extraCount > 0) {
          this.spawnEnemies(task.enemyId, branch.extraCount, branch.targetZoneId, {
            isNewSpawn: false,
            isSplit: true,
          });
        }
        this.checkCloseQuartersAlert(branch.targetZoneId);
      }
      if (plan.supplyExhausted) {
        this.log(`🚨 分裂補數時【${def.name}】供應池耗盡！場上同類敵人立即獲得額外行動！`);
        this.queueExtraActivation(task.enemyId);
      }
    }

    return false;
  }

  checkCloseQuartersAlert(zoneId) {
    const hasSurv = Object.values(this.state.survivors).some(
      (s) => s.alive && s.zoneId === zoneId
    );
    if (hasSurv) {
      this.log(`🚨 埋身警報！敵人已衝入【${this.state.zones[zoneId].name}】與生還者同格！`);
    }
  }

  executeTurnEndHooks() {
    const st = this.state;
    st.phase = "TURN_END_HOOKS";
    const cbs = this.getCallbacks();

    // Environment hooks (VACUUM check, auto-reload weapons)
    resolveTurnEndEnvironmentHooks(st, this.gameData, cbs);

    // Clear isNewSpawn on all enemies
    for (const e of st.enemies) {
      e.isNewSpawn = false;
    }

    // Clear all extra noise tokens (survivor base noise is computed dynamically)
    for (const z of Object.values(st.zones)) {
      z.noiseTokens = 0;
    }

    // Reset survivors for next turn
    for (const surv of Object.values(st.survivors)) {
      if (!surv.alive) continue;
      surv.resources.maxAp = getSurvivorMaxAp(surv, this.gameData);
      surv.resources.ap = surv.resources.maxAp;
      surv.searchesUsedThisTurn = 0;
      surv.turnDone = false;
      surv.apSpentThisTurn = false;
      surv.freeActionsUsed = {};
      surv.turnSkillUses = {};
      surv.phaseToughUsed = false;
      surv.reorganizeSessionActive = false;
      surv.freeReorganizeAvailable = false;
    }

    this.checkVictoryOrDefeat();
    if (st.phase === "VICTORY" || st.phase === "DEFEAT") return;

    st.turn += 1;
    st.phase = "PLAYER_PHASE";
    st.activeLocked = false;
    const firstAlive = Object.values(st.survivors).find((s) => s.alive);
    st.activeSurvivorId = firstAlive?.id || null;
    st.inspectedSurvivorId = firstAlive?.id || null;
    this.log(`=== 第 ${st.turn} 回合：玩家行動階段開始（已清除額外噪音並重置 AP） ===`);
  }

  getZoneNoise(zoneId) {
    return computeZoneNoise(this.state, this.gameData, zoneId, getEffectsByType);
  }
}
