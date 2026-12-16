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
} from "./combat.js";
import {
  getEffectsByType,
  getEnemiesInZone,
  getSurvivorMaxAp,
  getTeamHighestDangerLevel,
  resolveCraft,
  resolveDiscardItem,
  resolveMove,
  resolveOpenDoor,
  resolvePickupObjective,
  resolveReorganizeOrTrade,
  resolveSearch,
  resolveTurnEndEnvironmentHooks,
} from "./topology.js";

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
  constructor(gameData, options = {}) {
    this.gameData = Object.freeze(deepClone(gameData));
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

    for (const [zId, zDef] of Object.entries(gd.zones)) {
      zones[zId] = {
        ...deepClone(zDef),
        id: zId,
        noiseTokens: 0,
        droppedItems: [],
      };
      if (zDef.buildingId && zDef.type === "INDOOR") {
        // Check if starting survivors spawn inside this building; if so mark already opened
        const rosterIds = options.roster || gd.defaultRoster || Object.keys(gd.survivors).slice(0, 4);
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

    const rosterIds = options.roster || gd.defaultRoster || Object.keys(gd.survivors).slice(0, 4);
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
      const surv = {
        id: sId,
        name: sDef.name,
        zoneId: sDef.spawnZone,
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
        visual: deepClone(sDef.visual || {}),
        turnDone: false,
        apSpentThisTurn: false,
        freeActionsUsed: {},
        turnSkillUses: {},
        phaseToughUsed: false,
      };
      survivors[sId] = surv;
    }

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

    const state = {
      turn: 1,
      phase: "PLAYER_PHASE", // PLAYER_PHASE | ZOMBIE_ACTIVATE | ZOMBIE_SPAWN | TURN_END_HOOKS | VICTORY | DEFEAT
      activeSurvivorId: firstSurvId,
      activeLocked: false,
      inspectedSurvivorId: firstSurvId,
      zones,
      links: deepClone(gd.links || []),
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
      zombiePhaseQueue: [],
      logs: [
        {
          turn: 1,
          phase: "PLAYER_PHASE",
          text: `🎮 劇本【${gd.scenario?.title || gd.meta?.title}】初始化完成。目標：收集全部 ${totalObjectives} 個目標物並全員抵達撤離點！`,
        },
      ],
    };

    return state;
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
    const defeatConds = this.gameData.scenario?.defeatConditions || ["ALL_SURVIVORS_DEAD"];

    if (defeatConds.includes("ALL_SURVIVORS_DEAD") && aliveSurvivors.length === 0) {
      this.state.phase = "DEFEAT";
      this.state.pendingDecision = null;
      this.state.zombiePhaseQueue = [];
      this.log("💀 全員陣亡，任務失敗！");
      return;
    }

    const victoryConds = this.gameData.scenario?.victoryConditions || [];
    if (victoryConds.length === 0) return;

    let allMet = true;
    for (const cond of victoryConds) {
      if (cond === "OBJECTIVES_COLLECTED") {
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
      }
    }

    if (allMet) {
      this.state.phase = "VICTORY";
      this.state.pendingDecision = null;
      this.state.zombiePhaseQueue = [];
      this.log("🏆 所有劇本勝利條件已達成！當場宣佈任務勝利！");
    }
  }

  lockActiveSurvivorIfNeeded(survivor) {
    this.state.activeSurvivorId = survivor.id;
    this.state.inspectedSurvivorId = survivor.id;
    this.state.activeLocked = true;
    survivor.apSpentThisTurn = true;
    // Update maxAp in case XP crossed a danger tier
    const newMax = getSurvivorMaxAp(survivor, this.gameData);
    if (newMax > survivor.resources.maxAp) {
      const diff = newMax - survivor.resources.maxAp;
      survivor.resources.maxAp = newMax;
      survivor.resources.ap += diff;
      this.log(`⬆️ ${survivor.name} 升級解鎖新技能，最大 AP 提升至 ${newMax}！`);
    }
  }

  autoAdvanceActiveSurvivor() {
    const active = this.state.survivors[this.state.activeSurvivorId];
    if (active && active.alive && !active.turnDone && active.resources.ap > 0) {
      return;
    }
    if (active && active.alive && active.resources.ap <= 0) {
      active.turnDone = true;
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
      drawSearchCard: () => this.drawSearchCard(),
      discardSearchCard: (c) => this.state.searchDiscard.push(c),
      giveItemToSurvivor: (sId, itemId) => this.giveItemToSurvivor(sId, itemId),
      onBuildingFirstOpened: (bId) => this.onBuildingFirstOpened(bId),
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
        const newMax = getSurvivorMaxAp(surv, this.gameData);
        if (newMax > surv.resources.maxAp) {
          surv.resources.ap += newMax - surv.resources.maxAp;
          surv.resources.maxAp = newMax;
        }
        this.log(`🧪 [QA] ${surv.name} 獲得 +${action.amount || 7} XP（總計 ${surv.xp} XP）。`);
      }
      this.emit();
      return { ok: true };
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
      case "END_SURVIVOR_TURN":
        survivor.turnDone = true;
        st.activeLocked = false;
        this.log(`⏭️ ${survivor.name} 結束本回合行動。`);
        this.autoAdvanceActiveSurvivor();
        result = { ok: true };
        break;
      default:
        break;
    }

    if (result.ok && !st.pendingDecision) {
      this.autoAdvanceActiveSurvivor();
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

    return { ok: false, reason: `請先處理當前待決策事件（${dec.type}）` };
  }

  startZombiePhase() {
    const st = this.state;
    st.activeLocked = false;
    for (const surv of Object.values(st.survivors)) {
      surv.phaseToughUsed = false;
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
          (zId) => st.zones[zId].spawnPoint === true && st.zones[zId].status === "ACTIVE"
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

      if (aliveInZone.length > 0) {
        attackTasks.push({
          step: "ATTACK_QUEUE_ITEM",
          enemyInstanceId: enemy.instanceId,
          enemyId: enemy.enemyId,
          zoneId: enemy.zoneId,
          damage: phase.damage || 1,
        });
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
