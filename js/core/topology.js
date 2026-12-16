/**
 * js/core/topology.js
 * Pure data-driven zone movement, engagement AP penalty, door opening & building first-open spawn,
 * indoor/vehicle search, objective pickup, crafting, reorganization/trade, and turn-end environment hooks.
 * ZERO hardcoded equipment, enemy, or skill IDs.
 */

import {
  computeZoneNoise,
  getAllAdjacentLinks,
  getOpenNeighbors,
  getZoneDistance,
} from "./ai_pathfinding.js";

const WEAPON_CATEGORIES = new Set(["MELEE", "RANGED", "DUAL_MODE_WEAPON", "CONSUMABLE_WEAPON"]);

export function getDangerLevelForXp(xp, gameData) {
  const levels = gameData.dangerLevels || [];
  let matched = levels[0] || { id: "BLUE", label: "BLUE", minXp: 0, maxXp: 999 };
  for (const lvl of levels) {
    if (xp >= lvl.minXp && xp <= lvl.maxXp) {
      matched = lvl;
    }
  }
  return matched;
}

export function getTeamHighestDangerLevel(state, gameData) {
  let maxXp = 0;
  for (const surv of Object.values(state.survivors)) {
    if (surv.alive && surv.xp > maxXp) {
      maxXp = surv.xp;
    }
  }
  return getDangerLevelForXp(maxXp, gameData);
}

/**
 * Returns all unlocked effect definitions for a survivor:
 * - Skills unlocked by XP danger tier (single-option tiers auto-grant; multi-option tiers require chosenSkills)
 * - Equipment attachment combinations (e.g., item with combineTargetId + grantEffectId when paired)
 */
export function getSurvivorUnlockedEffects(survivor, gameData) {
  const effects = [];
  const levels = gameData.dangerLevels || [];
  const chosenSet = new Set(Array.isArray(survivor.chosenSkills) ? survivor.chosenSkills : []);
  for (const lvl of levels) {
    if (survivor.xp >= lvl.minXp) {
      const skillIds = survivor.skills?.[lvl.id] || [];
      if (skillIds.length <= 1) {
        for (const sId of skillIds) {
          const eff = gameData.effects?.[sId];
          if (eff) effects.push({ id: sId, ...eff });
        }
      } else {
        for (const sId of skillIds) {
          if (!chosenSet.has(sId)) continue;
          const eff = gameData.effects?.[sId];
          if (eff) effects.push({ id: sId, ...eff });
        }
      }
    }
  }

  // Attachment / combination effects from carried items
  const heldItemIds = new Set(
    survivor.slots.filter(Boolean).map((entry) => entry.itemId)
  );
  for (const entry of survivor.slots) {
    if (!entry) continue;
    const eq = gameData.equipments?.[entry.itemId];
    if (eq?.combineTargetId && eq?.grantEffectId && heldItemIds.has(eq.combineTargetId)) {
      const eff = gameData.effects?.[eq.grantEffectId];
      if (eff) effects.push({ id: eq.grantEffectId, ...eff, grantedByItemId: entry.itemId });
    }
  }

  return effects;
}

export function getEffectsByType(survivor, gameData, effectType, filterCategory = null) {
  return getSurvivorUnlockedEffects(survivor, gameData).filter((eff) => {
    if (eff.type !== effectType) return false;
    if (!filterCategory || !eff.filterCategory || eff.filterCategory === "ALL") return true;
    return eff.filterCategory === filterCategory;
  });
}

export function getEnemiesInZone(state, zoneId) {
  return state.enemies.filter((e) => e.zoneId === zoneId);
}

export function getSurvivorHandSlots(survivor) {
  const hands = [];
  for (let i = 0; i < survivor.slotTypes.length; i++) {
    if (survivor.slotTypes[i] === "HAND" && survivor.slots[i]) {
      hands.push({ slotIndex: i, entry: survivor.slots[i] });
    }
  }
  return hands;
}

export function getSurvivorMaxAp(survivor, gameData) {
  const baseMax = survivor.resources.baseMaxAp ?? survivor.resources.maxAp ?? 3;
  const apMods = getEffectsByType(survivor, gameData, "MOD_AP");
  const bonus = apMods.reduce((sum, e) => sum + (e.value || 0), 0);
  return baseMax + bonus;
}

export function getAvailableFreeAction(survivor, gameData, actionType) {
  const freeEffects = getEffectsByType(survivor, gameData, "FREE_ACTION").filter(
    (e) => e.actionType === actionType
  );
  for (const eff of freeEffects) {
    const used = survivor.freeActionsUsed?.[eff.id] || 0;
    const limit = eff.usesPerTurn ?? eff.count ?? 1;
    if (used < limit) {
      return eff;
    }
  }
  return null;
}

export function consumeActionCost(survivor, gameData, actionType, apCost) {
  const freeEff = getAvailableFreeAction(survivor, gameData, actionType);
  if (freeEff) {
    survivor.freeActionsUsed[freeEff.id] = (survivor.freeActionsUsed[freeEff.id] || 0) + 1;
    return { ok: true, usedFreeEffect: freeEff, apSpent: 0 };
  }
  if (survivor.resources.ap < apCost) {
    return { ok: false, reason: `AP 不足（需要 ${apCost} AP，剩餘 ${survivor.resources.ap} AP）` };
  }
  survivor.resources.ap -= apCost;
  return { ok: true, usedFreeEffect: null, apSpent: apCost };
}

export function calculateMoveApCost(state, gameData, survivor, fromZoneId) {
  const baseCost = gameData.rules?.defaultMoveApCost ?? 1;
  const ignoresEngagement =
    getEffectsByType(survivor, gameData, "IGNORE_ENGAGEMENT_COST").length > 0;
  if (ignoresEngagement) return baseCost;

  const enemyCount = getEnemiesInZone(state, fromZoneId).length;
  return baseCost + enemyCount;
}

export function getMaxMoveSteps(survivor, gameData) {
  const moveMods = getEffectsByType(survivor, gameData, "MOD_MOVE_STEP");
  let bonus = 0;
  let nonStackableApplied = false;
  for (const eff of moveMods) {
    if (eff.stackable === false) {
      if (!nonStackableApplied) {
        bonus += eff.bonusZones || 1;
        nonStackableApplied = true;
      }
    } else {
      bonus += eff.bonusZones || 1;
    }
  }
  return 1 + bonus;
}

export function resolveMove(state, gameData, survivor, targetZoneId, logFn) {
  if (survivor.inVehicleId) {
    return { ok: false, reason: "生還者目前位於載具內，請先下車或使用駕車移動" };
  }
  const fromZoneId = survivor.zoneId;
  if (fromZoneId === targetZoneId) {
    return { ok: false, reason: "已在目標區域內" };
  }
  const targetZone = state.zones[targetZoneId];
  if (!targetZone || targetZone.status !== "ACTIVE") {
    return { ok: false, reason: "目標區域無效或已不可通行" };
  }

  const dist = getZoneDistance(state, fromZoneId, targetZoneId, false);
  const maxSteps = getMaxMoveSteps(survivor, gameData);
  if (!Number.isFinite(dist) || dist > maxSteps) {
    return { ok: false, reason: `無法移動至 ${targetZone.name}（距離 ${dist}，上限 ${maxSteps} 格或門未開）` };
  }

  const apCost = calculateMoveApCost(state, gameData, survivor, fromZoneId);
  const costRes = consumeActionCost(survivor, gameData, "MOVE", apCost);
  if (!costRes.ok) return costRes;

  survivor.zoneId = targetZoneId;
  const freeLabel = costRes.usedFreeEffect ? `（免費技能：${costRes.usedFreeEffect.label}）` : `（消耗 ${costRes.apSpent} AP）`;
  logFn(`${survivor.name} 移動至【${targetZone.name}】${freeLabel}。`);
  return { ok: true, apSpent: costRes.apSpent };
}

export function findDoorOpenerInHands(survivor, gameData) {
  const hands = getSurvivorHandSlots(survivor);
  // Prefer quietest door opener first
  const openers = hands
    .map(({ slotIndex, entry }) => ({
      slotIndex,
      entry,
      eq: gameData.equipments?.[entry.itemId],
    }))
    .filter((x) => x.eq && x.eq.canOpenDoor === true);

  openers.sort((a, b) => (a.eq.openDoorNoise ?? 0) - (b.eq.openDoorNoise ?? 0));
  return openers[0] || null;
}

export function resolveOpenDoor(state, gameData, survivor, linkIndex, callbacks) {
  if (survivor.inVehicleId) {
    return { ok: false, reason: "請先下車再開啟門禁" };
  }
  const link = state.links[linkIndex];
  if (!link) return { ok: false, reason: "無效的門禁連線" };
  if (link.from !== survivor.zoneId && link.to !== survivor.zoneId) {
    return { ok: false, reason: "生還者未位於此門旁" };
  }
  if (link.isOpen) return { ok: false, reason: "此門已經開啟" };
  if (link.type !== "DOOR") return { ok: false, reason: "此連線非普通門禁" };
  if (link.lockColor && !link.colorUnlocked) {
    return {
      ok: false,
      reason: `此門受【${link.lockColor}】色安全鎖封鎖，需先啟動對應顏色目標物解鎖`,
    };
  }

  const opener = findDoorOpenerInHands(survivor, gameData);
  if (!opener) {
    return { ok: false, reason: "雙手未裝備可開門工具（需持有帶 canOpenDoor 屬性之武器）" };
  }

  const apCost = gameData.rules?.defaultOpenDoorApCost ?? 1;
  const costRes = consumeActionCost(survivor, gameData, "OPEN_DOOR", apCost);
  if (!costRes.ok) return costRes;

  const triggerBuildingSpawnIfFirst = (doorLink, preferredOtherZone) => {
    if (doorLink.hasBeenOpened) return;
    doorLink.hasBeenOpened = true;
    const candidateBldgs = [];
    if (doorLink.targetBuildingId) candidateBldgs.push(doorLink.targetBuildingId);
    if (preferredOtherZone?.buildingId) candidateBldgs.push(preferredOtherZone.buildingId);
    const fromBldg = state.zones[doorLink.from]?.buildingId;
    const toBldg = state.zones[doorLink.to]?.buildingId;
    if (fromBldg) candidateBldgs.push(fromBldg);
    if (toBldg) candidateBldgs.push(toBldg);

    const seen = new Set();
    for (const bldgId of candidateBldgs) {
      if (seen.has(bldgId)) continue;
      seen.add(bldgId);
      if (!state.openedBuildings[bldgId]) {
        state.openedBuildings[bldgId] = true;
        callbacks.onBuildingFirstOpened(bldgId);
      }
    }
  };

  link.isOpen = true;
  const noise = opener.eq.openDoorNoise ?? 0;
  if (noise > 0) {
    state.zones[survivor.zoneId].noiseTokens =
      (state.zones[survivor.zoneId].noiseTokens || 0) + noise;
  }

  const otherZoneId = link.from === survivor.zoneId ? link.to : link.from;
  const otherZone = state.zones[otherZoneId];
  callbacks.log(
    `${survivor.name} 使用【${opener.eq.name}】打開通往【${otherZone.name}】的大門（產生 ${noise} 噪音）。`
  );

  // First-open building spawn trigger for primary door
  triggerBuildingSpawnIfFirst(link, otherZone);

  // Linked sensor doors: opening one opens all others in the same linkedDoorGroupId
  if (link.linkedDoorGroupId) {
    const linkedDoors = state.links.filter(
      (l) => l !== link && l.linkedDoorGroupId === link.linkedDoorGroupId && !l.isOpen
    );
    for (const otherLink of linkedDoors) {
      otherLink.isOpen = true;
      const zA = state.zones[otherLink.from]?.name || otherLink.from;
      const zB = state.zones[otherLink.to]?.name || otherLink.to;
      callbacks.log(`🔗 連動感應門【${link.linkedDoorGroupId}】同步開啟：【${zA}】⇄【${zB}】！`);
      triggerBuildingSpawnIfFirst(otherLink, null);
    }
  }

  return { ok: true, noiseProduced: noise };
}

export function getBonusSearchDraws(survivor, gameData) {
  let bonus = 0;
  for (const entry of survivor.slots) {
    if (!entry) continue;
    const eq = gameData.equipments?.[entry.itemId];
    if (eq && typeof eq.bonusSearchDraws === "number") {
      bonus += eq.bonusSearchDraws;
    }
  }
  return bonus;
}

export function resolveSearch(state, gameData, survivor, callbacks) {
  const zone = state.zones[survivor.zoneId];
  if (!zone || zone.status !== "ACTIVE") {
    return { ok: false, reason: "無法在此區域搜尋" };
  }
  if (zone.tags?.includes("NO_SEARCH")) {
    return { ok: false, reason: "此區域禁止搜尋" };
  }
  if (getEnemiesInZone(state, survivor.zoneId).length > 0) {
    return { ok: false, reason: "同格有喪屍存在，無法搜尋" };
  }

  const isVehicle = zone.tags?.includes("SEARCHABLE_VEHICLE");
  if (zone.type !== "INDOOR" && !isVehicle) {
    return { ok: false, reason: "僅限室內區域或可搜尋載具進行搜尋" };
  }
  if (isVehicle && zone.searchExhausted) {
    return { ok: false, reason: "此載具已因突襲耗盡，無法再搜尋" };
  }

  const freeSearch = getAvailableFreeAction(survivor, gameData, "SEARCH");
  if (survivor.searchesUsedThisTurn >= survivor.maxSearchesPerTurn && !freeSearch) {
    return { ok: false, reason: "本回合已達搜尋次數上限" };
  }

  const apCost = gameData.rules?.defaultSearchApCost ?? 1;
  const costRes = consumeActionCost(survivor, gameData, "SEARCH", apCost);
  if (!costRes.ok) return costRes;

  survivor.searchesUsedThisTurn += 1;
  const drawnItems = [];
  let ambushed = false;

  if (isVehicle) {
    // Searchable vehicle: keep drawing until a weapon is found or AMBUSH stops and exhausts it
    let safety = 100;
    while (safety-- > 0) {
      const card = callbacks.drawSearchCard();
      if (!card) break;
      if (card.type === "AMBUSH") {
        ambushed = true;
        zone.searchExhausted = true;
        callbacks.spawnAmbushEnemy(survivor.zoneId, card.enemyId, card.count || 1);
        callbacks.log(`🚨 ${survivor.name} 搜尋載具時觸發突襲！該載具已永久鎖死。`);
        break;
      }
      if (card.type === "ITEM") {
        const eq = gameData.equipments?.[card.itemId];
        if (eq && WEAPON_CATEGORIES.has(eq.category)) {
          drawnItems.push(card.itemId);
          callbacks.log(`${survivor.name} 在載具中搜出武器【${eq.name}】！`);
          break;
        }
        // Non-weapon card in police car is discarded back to search discard pile
        callbacks.discardSearchCard(card);
      }
    }
  } else {
    const drawCount = 1 + getBonusSearchDraws(survivor, gameData);
    callbacks.log(`${survivor.name} 在【${zone.name}】進行搜尋（抽取 ${drawCount} 張牌）...`);
    for (let i = 0; i < drawCount; i++) {
      const card = callbacks.drawSearchCard();
      if (!card) break;
      if (card.type === "AMBUSH") {
        ambushed = true;
        callbacks.spawnAmbushEnemy(survivor.zoneId, card.enemyId, card.count || 1);
        callbacks.log(`🚨 搜尋抽到突襲卡！1 隻可行動敵人立即出現在【${zone.name}】！`);
      } else if (card.type === "ITEM") {
        drawnItems.push(card.itemId);
        const eq = gameData.equipments?.[card.itemId];
        callbacks.log(`${survivor.name} 搜得【${eq?.name || card.itemId}】。`);
      }
    }
  }

  for (const itemId of drawnItems) {
    callbacks.giveItemToSurvivor(survivor.id, itemId);
  }
  survivor.freeReorganizeAvailable = true;

  return { ok: true, drawnItems, ambushed };
}

export function resolvePickupObjective(state, gameData, survivor, objectiveId, callbacks) {
  if (survivor.inVehicleId) {
    return { ok: false, reason: "請先下車再拾取或啟動目標物" };
  }
  const zone = state.zones[survivor.zoneId];
  const idx = zone.objectives.findIndex((o) => o.id === objectiveId);
  if (idx === -1) {
    return { ok: false, reason: "此區域內找不到指定目標物" };
  }
  if (getEnemiesInZone(state, survivor.zoneId).length > 0) {
    return { ok: false, reason: "同格有喪屍阻擋，無法拾取目標物" };
  }

  const apCost = gameData.rules?.defaultPickupApCost ?? 1;
  const costRes = consumeActionCost(survivor, gameData, "PICKUP_OBJECTIVE", apCost);
  if (!costRes.ok) return costRes;

  const [obj] = zone.objectives.splice(idx, 1);
  state.collectedObjectives.push(obj.id);

  const xp = obj.xpReward ?? 5;
  survivor.xp += xp;
  callbacks.log(`${survivor.name} 拾取目標物【${obj.name}】（+${xp} XP）。`);

  if (obj.hiddenRewardItemId) {
    const rewardEq = gameData.equipments?.[obj.hiddenRewardItemId];
    callbacks.log(`🎁 目標物下方發現隱藏獎勵：【${rewardEq?.name || obj.hiddenRewardItemId}】！`);
    callbacks.giveItemToSurvivor(survivor.id, obj.hiddenRewardItemId);
  }

  if (obj.onActivateEffect === "HEAL_1_WOUND") {
    const woundId = gameData.rules?.woundItemId || "WOUND";
    const wIdx = survivor.slots.findIndex((s) => s && s.itemId === woundId);
    if (wIdx !== -1) {
      survivor.slots[wIdx] = null;
      callbacks.log(`💊 目標效果觸發：${survivor.name} 治療 1 點傷害（移除 1 張傷害卡）！`);
    } else if ((survivor.overflowWounds || 0) > 0) {
      survivor.overflowWounds -= 1;
      callbacks.log(`💊 目標效果觸發：${survivor.name} 治療 1 點傷害！`);
    } else {
      callbacks.log(`💊 目標效果觸發（治療 1 傷），但 ${survivor.name} 目前無傷害。`);
    }
  } else if (obj.onActivateEffect === "RECRUIT_RANDOM_SURVIVOR") {
    if (callbacks.recruitRandomSurvivor) {
      callbacks.recruitRandomSurvivor(survivor.zoneId);
    }
  }

  if (obj.unlocksColor) {
    let unlockedDoors = 0;
    for (const link of state.links) {
      if (link.lockColor === obj.unlocksColor && !link.colorUnlocked) {
        link.colorUnlocked = true;
        link.unlocked = true;
        unlockedDoors++;
      }
    }
    let activatedSpawns = 0;
    for (const z of Object.values(state.zones)) {
      if (z.spawnPointColor === obj.unlocksColor && z.spawnActive === false) {
        z.spawnActive = true;
        activatedSpawns++;
      }
    }
    callbacks.log(
      `🔑 啟動【${obj.unlocksColor}】色目標解鎖：解除 ${unlockedDoors} 道安全鎖門禁，並啟用 ${activatedSpawns} 個對應刷怪點！`
    );
  }

  return { ok: true, objective: obj };
}

export function findCraftablePair(survivor, gameData) {
  for (let i = 0; i < survivor.slots.length; i++) {
    const a = survivor.slots[i];
    if (!a) continue;
    const eqA = gameData.equipments?.[a.itemId];
    if (!eqA?.craftPairId || !eqA?.craftResultId) continue;
    for (let j = i + 1; j < survivor.slots.length; j++) {
      const b = survivor.slots[j];
      if (!b) continue;
      if (b.itemId === eqA.craftPairId) {
        return { slotA: i, slotB: j, resultId: eqA.craftResultId };
      }
    }
  }
  return null;
}

export function resolveCraft(state, gameData, survivor, slotA, slotB, callbacks) {
  if (slotA === slotB) return { ok: false, reason: "需選擇兩個不同槽位的材料" };
  const itemA = survivor.slots[slotA];
  const itemB = survivor.slots[slotB];
  if (!itemA || !itemB) return { ok: false, reason: "指定槽位無道具" };

  const eqA = gameData.equipments?.[itemA.itemId];
  const eqB = gameData.equipments?.[itemB.itemId];
  if (!eqA || !eqB || eqA.craftPairId !== itemB.itemId || eqB.craftPairId !== itemA.itemId) {
    return { ok: false, reason: "這兩項材料無法合成" };
  }

  const apCost = gameData.rules?.defaultCraftApCost ?? 1;
  const costRes = consumeActionCost(survivor, gameData, "CRAFT", apCost);
  if (!costRes.ok) return costRes;

  const resultId = eqA.craftResultId;
  survivor.slots[slotA] = null;
  survivor.slots[slotB] = null;

  let outputCount = 1;
  const multipliers = getEffectsByType(survivor, gameData, "CRAFT_MULTIPLIER");
  for (const eff of multipliers) {
    if (!eff.recipeResult || eff.recipeResult === resultId) {
      outputCount = Math.max(outputCount, eff.outputCount || 2);
    }
  }

  const resEq = gameData.equipments?.[resultId];
  callbacks.log(`${survivor.name} 消耗【${eqA.name}】+【${eqB.name}】合成了 ${outputCount} 個【${resEq?.name || resultId}】！`);
  for (let k = 0; k < outputCount; k++) {
    callbacks.giveItemToSurvivor(survivor.id, resultId);
  }
  return { ok: true, resultId, outputCount };
}

export function resolveReorganizeOrTrade(state, gameData, survivor, action, logFn) {
  const apCost = gameData.rules?.defaultReorganizeApCost ?? 1;
  const { targetSurvivorId, fromSlot, toSlot } = action;
  const target = targetSurvivorId ? state.survivors[targetSurvivorId] : survivor;
  if (!target || !target.alive) return { ok: false, reason: "無效的交換對象" };
  if (target.id !== survivor.id && target.zoneId !== survivor.zoneId) {
    return { ok: false, reason: "僅能與同格隊友交換裝備" };
  }

  const itemFrom = survivor.slots[fromSlot];
  const itemTo = target.slots[toSlot];

  if (target.id !== survivor.id) {
    if (itemFrom && gameData.equipments?.[itemFrom.itemId]?.nonTradable) {
      return { ok: false, reason: "傷害卡或不可交易物品無法交換" };
    }
    if (itemTo && gameData.equipments?.[itemTo.itemId]?.nonTradable) {
      return { ok: false, reason: "對方的傷害卡或不可交易物品無法交換" };
    }
  }

  let apSpent = 0;
  if (!survivor.reorganizeSessionActive) {
    const costRes = consumeActionCost(survivor, gameData, "REORGANIZE_OR_TRADE", apCost);
    if (!costRes.ok) return costRes;
    apSpent = costRes.apSpent;
  }

  survivor.slots[fromSlot] = itemTo;
  target.slots[toSlot] = itemFrom;

  if (target.id === survivor.id) {
    logFn(`${survivor.name} 整理裝備槽位（槽 ${fromSlot + 1} ⇄ 槽 ${toSlot + 1}）${survivor.reorganizeSessionActive ? "（已解鎖整理 0 AP）" : ""}。`);
  } else {
    logFn(`${survivor.name} 與 ${target.name} 交換了裝備${survivor.reorganizeSessionActive ? "（已解鎖交易 0 AP）" : ""}。`);
  }
  return { ok: true, apSpent };
}

export function resolveDiscardItem(state, gameData, survivor, slotIndex, logFn) {
  const entry = survivor.slots[slotIndex];
  if (!entry) return { ok: false, reason: "該槽位為空" };
  const eq = gameData.equipments?.[entry.itemId];
  if (eq?.nonDiscardable) {
    return { ok: false, reason: "傷害卡不可主動丟棄" };
  }
  survivor.slots[slotIndex] = null;
  logFn(`${survivor.name} 免費丟棄了【${eq?.name || entry.itemId}】（0 AP）。`);
  return { ok: true };
}

/**
 * Turn-end environment & equipment hooks:
 * - VACUUM zones inflict 1 wound on survivors without an OXYGEN_SUPPLY tagged item
 * - Auto-reload all weapons with needsReload === true
 */
export function resolveTurnEndEnvironmentHooks(state, gameData, callbacks) {
  for (const surv of Object.values(state.survivors)) {
    if (!surv.alive) continue;

    // Auto-reload weapons
    for (const entry of surv.slots) {
      if (entry && entry.needsReload) {
        entry.needsReload = false;
        const eq = gameData.equipments?.[entry.itemId];
        callbacks.log(`🔄 ${surv.name} 的【${eq?.name || entry.itemId}】已於回合末自動裝填完畢。`);
      }
    }

    // VACUUM check
    const zone = state.zones[surv.zoneId];
    if (zone && zone.tags?.includes("VACUUM")) {
      const hasOxygen = surv.slots.some((entry) => {
        if (!entry) return false;
        const eq = gameData.equipments?.[entry.itemId];
        return eq?.tags?.includes("OXYGEN_SUPPLY");
      });
      if (!hasOxygen) {
        callbacks.log(`⚠️ ${surv.name} 身處真空區且無氧氣補給，受到 1 點環境傷害！`);
        callbacks.inflictDirectWound(surv.id);
      }
    }
  }
}

export function resolveDestroySpawnPoint(state, gameData, survivor, logFn) {
  if (survivor.inVehicleId) {
    return { ok: false, reason: "請先下車再摧毀刷怪點" };
  }
  const zone = state.zones[survivor.zoneId];
  if (!zone || !zone.spawnPoint || !zone.destructible) {
    return { ok: false, reason: "此區域沒有可摧毀的刷怪點" };
  }
  if (getEnemiesInZone(state, survivor.zoneId).length > 0) {
    return { ok: false, reason: "同格有喪屍阻擋，無法摧毀刷怪點" };
  }

  const apCost = gameData.rules?.defaultDestroySpawnApCost ?? 1;
  const costRes = consumeActionCost(survivor, gameData, "DESTROY_SPAWN_POINT", apCost);
  if (!costRes.ok) return costRes;

  zone.spawnPoint = false;
  zone.spawnDestroyed = true;
  logFn(`💥 ${survivor.name} 摧毀了【${zone.name}】的刷怪點！`);
  return { ok: true, zoneId: zone.id };
}

export function findVehicleInZone(state, zoneId, vehicleId = null) {
  const vehicles = state.vehicles || [];
  if (vehicleId) {
    return vehicles.find((v) => v.id === vehicleId && v.zoneId === zoneId) || null;
  }
  return vehicles.find((v) => v.zoneId === zoneId) || null;
}

export function resolveEnterVehicle(state, gameData, survivor, vehicleId, logFn) {
  if (survivor.inVehicleId) {
    return { ok: false, reason: "生還者已在載具內" };
  }
  const vehicle = findVehicleInZone(state, survivor.zoneId, vehicleId);
  if (!vehicle) {
    return { ok: false, reason: "同格內找不到可進入的載具" };
  }
  if (
    typeof vehicle.passengerCapacity === "number" &&
    vehicle.passengers.length >= vehicle.passengerCapacity
  ) {
    return { ok: false, reason: `【${vehicle.name}】已達載客上限（${vehicle.passengerCapacity}）` };
  }

  const apCost = gameData.rules?.defaultVehicleApCost ?? 1;
  const costRes = consumeActionCost(survivor, gameData, "ENTER_VEHICLE", apCost);
  if (!costRes.ok) return costRes;

  if (!vehicle.passengers.includes(survivor.id)) {
    vehicle.passengers.push(survivor.id);
  }
  survivor.inVehicleId = vehicle.id;
  logFn(`🚘 ${survivor.name} 進入了【${vehicle.name}】。`);
  return { ok: true, vehicleId: vehicle.id };
}

export function resolveExitVehicle(state, gameData, survivor, logFn) {
  if (!survivor.inVehicleId) {
    return { ok: false, reason: "生還者目前不在載具內" };
  }
  const vehicle = (state.vehicles || []).find((v) => v.id === survivor.inVehicleId);
  const apCost = gameData.rules?.defaultVehicleApCost ?? 1;
  const costRes = consumeActionCost(survivor, gameData, "EXIT_VEHICLE", apCost);
  if (!costRes.ok) return costRes;

  if (vehicle && Array.isArray(vehicle.passengers)) {
    vehicle.passengers = vehicle.passengers.filter((id) => id !== survivor.id);
  }
  const vName = vehicle?.name || survivor.inVehicleId;
  survivor.inVehicleId = null;
  logFn(`🚶 ${survivor.name} 離開了【${vName}】。`);
  return { ok: true };
}

export function resolveSearchVehicle(state, gameData, survivor, vehicleId, callbacks) {
  const vehicle = findVehicleInZone(state, survivor.zoneId, vehicleId);
  if (!vehicle) {
    return { ok: false, reason: "同格內找不到可搜刮的載具" };
  }
  if (getEnemiesInZone(state, survivor.zoneId).length > 0) {
    return { ok: false, reason: "同格有喪屍存在，無法搜刮載具" };
  }
  if (vehicle.searchExhausted) {
    return { ok: false, reason: `【${vehicle.name}】已搜刮完畢或鎖死，無法再搜刮` };
  }

  const apCost = gameData.rules?.defaultSearchApCost ?? 1;
  const costRes = consumeActionCost(survivor, gameData, "SEARCH_VEHICLE", apCost);
  if (!costRes.ok) return costRes;

  const drawnItems = [];
  let ambushed = false;

  if (Array.isArray(vehicle.searchDeckSubset) && vehicle.searchDeckSubset.length > 0) {
    const randVal = callbacks.random ? callbacks.random() : Math.random();
    const pickIdx = Math.floor(randVal * vehicle.searchDeckSubset.length);
    const [pickedItemId] = vehicle.searchDeckSubset.splice(pickIdx, 1);
    vehicle.searchesUsed = (vehicle.searchesUsed || 0) + 1;
    const limit = vehicle.searchLimit || 1;
    if (vehicle.searchesUsed >= limit || vehicle.searchDeckSubset.length === 0) {
      vehicle.searchExhausted = true;
    }
    drawnItems.push(pickedItemId);
    const eq = gameData.equipments?.[pickedItemId];
    callbacks.log(
      `🏎️ ${survivor.name} 搜刮【${vehicle.name}】獲得稀有裝備【${eq?.name || pickedItemId}】！`
    );
  } else {
    let safety = 100;
    while (safety-- > 0) {
      const card = callbacks.drawSearchCard();
      if (!card) break;
      if (card.type === "AMBUSH") {
        ambushed = true;
        vehicle.searchExhausted = true;
        callbacks.spawnAmbushEnemy(survivor.zoneId, card.enemyId, card.count || 1);
        callbacks.log(`🚨 ${survivor.name} 搜刮【${vehicle.name}】時觸發突襲！該載具已永久鎖死。`);
        break;
      }
      if (card.type === "ITEM") {
        const eq = gameData.equipments?.[card.itemId];
        if (eq && WEAPON_CATEGORIES.has(eq.category)) {
          drawnItems.push(card.itemId);
          callbacks.log(`🚓 ${survivor.name} 在【${vehicle.name}】中搜出武器【${eq.name}】！`);
          break;
        }
        callbacks.discardSearchCard(card);
      }
    }
  }

  for (const itemId of drawnItems) {
    callbacks.giveItemToSurvivor(survivor.id, itemId);
  }

  return { ok: true, drawnItems, ambushed, vehicleId: vehicle.id };
}

export function resolveLoadCargo(state, gameData, survivor, vehicleId, slotIndex, logFn) {
  const vehicle = findVehicleInZone(state, survivor.zoneId, vehicleId);
  if (!vehicle) {
    return { ok: false, reason: "同格內找不到可裝載物資的載具" };
  }
  const cap = vehicle.cargoCapacity ?? 0;
  if (cap <= 0) {
    return { ok: false, reason: `【${vehicle.name}】沒有車廂裝載空間` };
  }
  if (!Array.isArray(vehicle.cargoItems)) {
    vehicle.cargoItems = [];
  }
  if (vehicle.cargoItems.length >= cap) {
    return { ok: false, reason: `【${vehicle.name}】車廂已滿（${vehicle.cargoItems.length}/${cap}）` };
  }
  const entry = survivor.slots[slotIndex];
  if (!entry) {
    return { ok: false, reason: "指定槽位沒有物品" };
  }
  const eq = gameData.equipments?.[entry.itemId];
  if (Array.isArray(vehicle.cargoTags) && vehicle.cargoTags.length > 0) {
    const matchesTag =
      (Array.isArray(eq?.tags) && eq.tags.some((t) => vehicle.cargoTags.includes(t))) ||
      vehicle.cargoTags.includes(entry.itemId);
    if (!matchesTag) {
      return { ok: false, reason: `【${eq?.name || entry.itemId}】不符合此載具可裝載的物資類型` };
    }
  }

  const apCost = gameData.rules?.defaultVehicleApCost ?? 1;
  const costRes = consumeActionCost(survivor, gameData, "LOAD_CARGO", apCost);
  if (!costRes.ok) return costRes;

  vehicle.cargoItems.push(entry.itemId);
  survivor.slots[slotIndex] = null;
  logFn(
    `📦 ${survivor.name} 將【${eq?.name || entry.itemId}】裝入【${vehicle.name}】車廂（${vehicle.cargoItems.length}/${cap}）。`
  );
  return { ok: true, vehicleId: vehicle.id, itemId: entry.itemId };
}

export function resolveUnloadCargo(state, gameData, survivor, vehicleId, cargoIndex, callbacks) {
  const vehicle = findVehicleInZone(state, survivor.zoneId, vehicleId);
  if (!vehicle) {
    return { ok: false, reason: "同格內找不到載具" };
  }
  const idx = cargoIndex ?? 0;
  if (!Array.isArray(vehicle.cargoItems) || idx < 0 || idx >= vehicle.cargoItems.length) {
    return { ok: false, reason: "載具車廂中沒有指定的物資" };
  }

  const apCost = gameData.rules?.defaultVehicleApCost ?? 1;
  const costRes = consumeActionCost(survivor, gameData, "UNLOAD_CARGO", apCost);
  if (!costRes.ok) return costRes;

  const [itemId] = vehicle.cargoItems.splice(idx, 1);
  const eq = gameData.equipments?.[itemId];
  callbacks.log(`📤 ${survivor.name} 從【${vehicle.name}】車廂卸下【${eq?.name || itemId}】。`);
  callbacks.giveItemToSurvivor(survivor.id, itemId);
  return { ok: true, vehicleId: vehicle.id, itemId };
}

/**
 * Pure data-driven active skill execution dispatched by `gameData.effects[effectId].type`.
 * Supports: MAKE_HIGHEST_NOISE, GRANT_ACTION, HEAL_WOUND, CLOSE_DOOR.
 */
export function resolveUseSkill(state, gameData, survivor, action, callbacks) {
  const { effectId, targetSurvivorId, linkIndex } = action;
  if (!effectId) return { ok: false, reason: "未指定技能 ID" };

  const unlocked = getSurvivorUnlockedEffects(survivor, gameData);
  const eff = unlocked.find((e) => e.id === effectId);
  if (!eff) {
    return { ok: false, reason: "生還者尚未解鎖此技能" };
  }

  if (typeof eff.usesPerTurn === "number") {
    const used = survivor.turnSkillUses?.[effectId] || 0;
    if (used >= eff.usesPerTurn) {
      return { ok: false, reason: `本回合已達【${eff.label || effectId}】使用上限` };
    }
  }

  const recordTurnUse = () => {
    if (!survivor.turnSkillUses) survivor.turnSkillUses = {};
    survivor.turnSkillUses[effectId] = (survivor.turnSkillUses[effectId] || 0) + 1;
  };

  if (eff.type === "MAKE_HIGHEST_NOISE") {
    const apCost = eff.apCost ?? 0;
    if (apCost > 0) {
      const costRes = consumeActionCost(survivor, gameData, "USE_SKILL", apCost);
      if (!costRes.ok) return costRes;
    }
    let maxOtherNoise = 0;
    for (const zId of Object.keys(state.zones)) {
      if (zId === survivor.zoneId) continue;
      if (state.zones[zId].status !== "ACTIVE") continue;
      const n = computeZoneNoise(state, gameData, zId, getEffectsByType);
      if (n > maxOtherNoise) maxOtherNoise = n;
    }
    const currNoise = computeZoneNoise(state, gameData, survivor.zoneId, getEffectsByType);
    const needed = currNoise <= maxOtherNoise ? maxOtherNoise - currNoise + 1 : 0;
    if (needed > 0) {
      state.zones[survivor.zoneId].noiseTokens =
        (state.zones[survivor.zoneId].noiseTokens || 0) + needed;
    }
    recordTurnUse();
    const finalNoise = computeZoneNoise(state, gameData, survivor.zoneId, getEffectsByType);
    callbacks.log(
      `📣 ${survivor.name} 發動【${eff.label || effectId}】，使【${state.zones[survivor.zoneId].name}】成為全場最高噪音區（噪音 ${finalNoise}）！`
    );
    return { ok: true, effectType: eff.type, noise: finalNoise };
  }

  if (eff.type === "GRANT_ACTION") {
    const target = state.survivors[targetSurvivorId];
    if (!target || !target.alive) {
      return { ok: false, reason: "找不到有效的目標生還者" };
    }
    if (eff.target === "ALLY" && target.id === survivor.id) {
      return { ok: false, reason: "此技能必須指定其他存活隊友" };
    }
    const apCost = eff.apCost ?? 0;
    if (apCost > 0) {
      const costRes = consumeActionCost(survivor, gameData, "USE_SKILL", apCost);
      if (!costRes.ok) return costRes;
    }
    const bonusAp = eff.count || 1;
    target.resources.ap += bonusAp;
    if (target.turnDone) {
      target.turnDone = false;
    }
    recordTurnUse();
    callbacks.log(
      `⭐ ${survivor.name} 發動【${eff.label || effectId}】，賦予 ${target.name} +${bonusAp} 額外行動（目前 ${target.resources.ap} AP）！`
    );
    return { ok: true, effectType: eff.type, targetSurvivorId: target.id, grantedAp: bonusAp };
  }

  if (eff.type === "HEAL_WOUND") {
    const target = targetSurvivorId ? state.survivors[targetSurvivorId] : survivor;
    if (!target || !target.alive) {
      return { ok: false, reason: "找不到有效的治療目標" };
    }
    const [minR, maxR] = Array.isArray(eff.range) ? eff.range : [0, 0];
    const dist = getZoneDistance(state, survivor.zoneId, target.zoneId, false);
    if (!Number.isFinite(dist) || dist < minR || dist > maxR) {
      return { ok: false, reason: `目標不在治療射程內（距離 ${dist}，允許 ${minR}..${maxR}）` };
    }
    const woundId = gameData.rules?.woundItemId || "WOUND";
    const amount = eff.amount || 1;
    let healed = 0;
    for (let k = 0; k < amount; k++) {
      const wIdx = target.slots.findIndex((s) => s && s.itemId === woundId);
      if (wIdx !== -1) {
        target.slots[wIdx] = null;
        healed++;
      } else if ((target.overflowWounds || 0) > 0) {
        target.overflowWounds -= 1;
        healed++;
      }
    }
    if (healed === 0) {
      return { ok: false, reason: `${target.name} 目前沒有可治療的傷害` };
    }
    const apCost = eff.apCost ?? 0;
    if (apCost > 0) {
      const costRes = consumeActionCost(survivor, gameData, "USE_SKILL", apCost);
      if (!costRes.ok) return costRes;
    }
    recordTurnUse();
    callbacks.log(
      `🩹 ${survivor.name} 發動【${eff.label || effectId}】，為 ${target.name} 治療了 ${healed} 點傷害！`
    );
    return { ok: true, effectType: eff.type, targetSurvivorId: target.id, healed };
  }

  if (eff.type === "CLOSE_DOOR") {
    const link = state.links[linkIndex];
    if (!link) return { ok: false, reason: "無效的門禁連線" };
    if (link.type !== "DOOR") return { ok: false, reason: "此連線非門禁" };
    if (!link.isOpen) return { ok: false, reason: "此門目前已經關閉" };
    if (link.from !== survivor.zoneId && link.to !== survivor.zoneId) {
      return { ok: false, reason: "生還者未位於此門旁" };
    }
    const apCost = eff.apCost ?? 1;
    if (apCost > 0) {
      const costRes = consumeActionCost(survivor, gameData, "USE_SKILL", apCost);
      if (!costRes.ok) return costRes;
    }
    link.isOpen = false;
    link.hasBeenOpened = true;
    recordTurnUse();
    const otherZoneId = link.from === survivor.zoneId ? link.to : link.from;
    callbacks.log(
      `🔒 ${survivor.name} 發動【${eff.label || effectId}】，重新關閉通往【${state.zones[otherZoneId]?.name || otherZoneId}】的大門！`
    );
    return { ok: true, effectType: eff.type, linkIndex };
  }

  return { ok: false, reason: `不支援的主動技能類型：${eff.type}` };
}


