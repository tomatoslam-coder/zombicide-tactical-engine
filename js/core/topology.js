/**
 * js/core/topology.js
 * Pure data-driven zone movement, engagement AP penalty, door opening & building first-open spawn,
 * indoor/vehicle search, objective pickup, crafting, reorganization/trade, and turn-end environment hooks.
 * ZERO hardcoded equipment, enemy, or skill IDs.
 */

import { getAllAdjacentLinks, getOpenNeighbors, getZoneDistance } from "./ai_pathfinding.js";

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
 * - Skills unlocked by XP danger tier
 * - Equipment attachment combinations (e.g., item with combineTargetId + grantEffectId when paired)
 */
export function getSurvivorUnlockedEffects(survivor, gameData) {
  const effects = [];
  const levels = gameData.dangerLevels || [];
  for (const lvl of levels) {
    if (survivor.xp >= lvl.minXp) {
      const skillIds = survivor.skills?.[lvl.id] || [];
      for (const sId of skillIds) {
        const eff = gameData.effects?.[sId];
        if (eff) effects.push({ id: sId, ...eff });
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
  const link = state.links[linkIndex];
  if (!link) return { ok: false, reason: "無效的門禁連線" };
  if (link.from !== survivor.zoneId && link.to !== survivor.zoneId) {
    return { ok: false, reason: "生還者未位於此門旁" };
  }
  if (link.isOpen) return { ok: false, reason: "此門已經開啟" };
  if (link.type !== "DOOR") return { ok: false, reason: "此連線非普通門禁" };

  const opener = findDoorOpenerInHands(survivor, gameData);
  if (!opener) {
    return { ok: false, reason: "雙手未裝備可開門工具（需持有帶 canOpenDoor 屬性之武器）" };
  }

  const apCost = gameData.rules?.defaultOpenDoorApCost ?? 1;
  const costRes = consumeActionCost(survivor, gameData, "OPEN_DOOR", apCost);
  if (!costRes.ok) return costRes;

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

  // First-open building spawn trigger
  if (!link.hasBeenOpened) {
    link.hasBeenOpened = true;
    const bldgId = link.targetBuildingId || otherZone.buildingId;
    if (bldgId && !state.openedBuildings[bldgId]) {
      state.openedBuildings[bldgId] = true;
      callbacks.onBuildingFirstOpened(bldgId);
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

  return { ok: true, drawnItems, ambushed };
}

export function resolvePickupObjective(state, gameData, survivor, objectiveId, callbacks) {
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

  const costRes = consumeActionCost(survivor, gameData, "REORGANIZE_OR_TRADE", apCost);
  if (!costRes.ok) return costRes;

  survivor.slots[fromSlot] = itemTo;
  target.slots[toSlot] = itemFrom;

  if (target.id === survivor.id) {
    logFn(`${survivor.name} 整理裝備槽位（槽 ${fromSlot + 1} ⇄ 槽 ${toSlot + 1}）。`);
  } else {
    logFn(`${survivor.name} 與 ${target.name} 交換了裝備。`);
  }
  return { ok: true };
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
