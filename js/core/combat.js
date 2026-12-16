/**
 * js/core/combat.js
 * Pure data-driven combat pipeline:
 * - Weapon mode & dual-wield profile builder
 * - Deterministic toughness threshold (damage >= toughness => 1 HP per hit; else 0 bounce)
 * - Melee free target selection vs Ranged strict official target priority
 * - Multi-phase BOSS action-boundary phase-cap truncation
 * - Reroll offers (ammo packs & reroll skills), wound-card slot occupancy, and negate-wound items
 * ZERO hardcoded equipment, enemy, or skill IDs.
 */

import { getOpenNeighbors, getZoneDistance, hasLineOfSight } from "./ai_pathfinding.js";
import { consumeActionCost, getEffectsByType, getEnemiesInZone } from "./topology.js";

const ATTACK_CATEGORIES = new Set(["MELEE", "RANGED", "DUAL_MODE_WEAPON", "CONSUMABLE_WEAPON"]);

export function getWeaponModeSpec(eq, modeId = null) {
  if (!eq) return null;
  if (eq.category === "DUAL_MODE_WEAPON" && Array.isArray(eq.modes)) {
    const mode = modeId
      ? eq.modes.find((m) => m.modeId === modeId) || eq.modes[0]
      : eq.modes[0];
    return {
      ...mode,
      name: `${eq.name}（${mode.label}）`,
      baseItemId: eq.id,
      consumableAfterUse: Boolean(eq.consumableAfterUse || mode.consumableAfterUse),
      dualWield: Boolean(eq.dualWield || mode.dualWield),
      forbiddenZoneTags: eq.forbiddenZoneTags || mode.forbiddenZoneTags || [],
    };
  }
  return {
    ...eq,
    modeId: null,
    aoeType: eq.aoeType || "SINGLE",
    friendlyFire: eq.friendlyFire || (eq.category === "RANGED" ? "PRIORITY_FIRST" : "NONE"),
    forbiddenZoneTags: eq.forbiddenZoneTags || [],
  };
}

export function buildAttackProfile(survivor, gameData, slotIndex, modeId = null) {
  if (survivor.slotTypes[slotIndex] !== "HAND") {
    return { ok: false, reason: "僅可使用手持（HAND）槽位中的武器攻擊" };
  }
  const entry = survivor.slots[slotIndex];
  if (!entry) return { ok: false, reason: "指定手持槽位為空" };

  const eq = gameData.equipments?.[entry.itemId];
  if (!eq || !ATTACK_CATEGORIES.has(eq.category)) {
    return { ok: false, reason: "此物品無法用於攻擊" };
  }

  const spec = getWeaponModeSpec(eq, modeId);
  if (spec.requiresReload && entry.needsReload) {
    return { ok: false, reason: `【${spec.name}】需要花費 1 AP 裝填後才能再次射擊` };
  }

  const combatCategory = spec.category === "CONSUMABLE_WEAPON" ? "RANGED" : spec.category;

  // Dual-wield detection (same itemId in another HAND slot)
  let pairedSlotIndex = null;
  const treatAllDual = getEffectsByType(survivor, gameData, "TREAT_ALL_DUAL", combatCategory).length > 0;
  if (spec.dualWield || treatAllDual) {
    for (let i = 0; i < survivor.slotTypes.length; i++) {
      if (i === slotIndex || survivor.slotTypes[i] !== "HAND") continue;
      const other = survivor.slots[i];
      if (other && other.itemId === entry.itemId) {
        if (!spec.requiresReload || !other.needsReload) {
          pairedSlotIndex = i;
          break;
        }
      }
    }
  }

  const isDualWield = pairedSlotIndex !== null;
  let dice = (spec.dice || 1) * (isDualWield ? 2 : 1);
  let pipBonus = 0;
  let damage = spec.damage || 1;
  const range = [...(spec.range || [0, 0])];

  // Apply unlocked skill modifiers
  for (const eff of getEffectsByType(survivor, gameData, "MOD_DICE", combatCategory)) {
    dice += eff.value * (isDualWield && eff.perDualWeapon ? 2 : 1);
  }
  for (const eff of getEffectsByType(survivor, gameData, "MOD_ROLL", combatCategory)) {
    pipBonus += eff.value;
  }
  for (const eff of getEffectsByType(survivor, gameData, "MOD_DMG", combatCategory)) {
    damage += eff.value;
  }
  for (const eff of getEffectsByType(survivor, gameData, "MOD_RANGE", combatCategory)) {
    range[1] += eff.maxBonus || 0;
  }

  const ignoreTargetPriority =
    getEffectsByType(survivor, gameData, "IGNORE_TARGET_PRIORITY", combatCategory).length > 0;

  // Available reroll sources (ammo packs matching itemId + unlocked REROLL skills)
  const rerollSources = [];
  for (let i = 0; i < survivor.slots.length; i++) {
    const slotItem = survivor.slots[i];
    if (!slotItem) continue;
    const utilEq = gameData.equipments?.[slotItem.itemId];
    if (Array.isArray(utilEq?.rerollWeaponIds) && utilEq.rerollWeaponIds.includes(entry.itemId)) {
      rerollSources.push({ kind: "ITEM", label: utilEq.name, slotIndex: i });
      break;
    }
  }
  for (const eff of getEffectsByType(survivor, gameData, "REROLL")) {
    if (eff.usesPerAction) {
      rerollSources.push({ kind: "SKILL_ACTION", effectId: eff.id, label: eff.label });
    } else if (eff.usesPerTurn) {
      const used = survivor.turnSkillUses?.[eff.id] || 0;
      if (used < eff.usesPerTurn) {
        rerollSources.push({ kind: "SKILL_TURN", effectId: eff.id, label: eff.label });
      }
    }
  }

  return {
    ok: true,
    profile: {
      slotIndex,
      pairedSlotIndex,
      isDualWield,
      itemId: entry.itemId,
      modeId: spec.modeId,
      name: isDualWield ? `雙持 ${spec.name}` : spec.name,
      category: combatCategory,
      range,
      dice,
      accuracy: spec.accuracy || 4,
      pipBonus,
      damage,
      noise: spec.noise || 0,
      requiresReload: Boolean(spec.requiresReload),
      consumableAfterUse: Boolean(spec.consumableAfterUse),
      aoeType: spec.aoeType || "SINGLE",
      friendlyFire: spec.friendlyFire || "NONE",
      forbiddenZoneTags: spec.forbiddenZoneTags || [],
      ignoreTargetPriority,
      rerollSources,
    },
  };
}

export function resolveReload(state, gameData, survivor, slotIndex, logFn) {
  const entry = survivor.slots[slotIndex];
  if (!entry) return { ok: false, reason: "指定槽位無武器" };
  if (!entry.needsReload) return { ok: false, reason: "此武器不需要裝填" };

  const apCost = gameData.rules?.defaultReloadApCost ?? 1;
  const costRes = consumeActionCost(survivor, gameData, "RELOAD", apCost);
  if (!costRes.ok) return costRes;

  entry.needsReload = false;
  const eq = gameData.equipments?.[entry.itemId];
  logFn(`${survivor.name} 花費 ${costRes.apSpent} AP 重新裝填【${eq?.name || entry.itemId}】。`);
  return { ok: true };
}

export function findNegateWoundItemSlot(survivor, gameData) {
  for (let i = 0; i < survivor.slots.length; i++) {
    const entry = survivor.slots[i];
    if (!entry) continue;
    const eq = gameData.equipments?.[entry.itemId];
    if (eq && eq.negateWoundAmount > 0) {
      return { slotIndex: i, eq };
    }
  }
  return null;
}

export function countSurvivorWounds(survivor, gameData) {
  const woundId = gameData.rules?.woundItemId || "WOUND";
  const cardWounds = survivor.slots.filter((s) => s && s.itemId === woundId).length;
  return cardWounds + (survivor.overflowWounds || 0);
}

/**
 * Applies 1 wound to a survivor, handling TOUGH skill, optional negate-wound item discard,
 * WOUND card slot occupancy, full-slot discard prompt, and death check.
 */
export function applySingleWound(state, gameData, survivorId, options, callbacks) {
  const surv = state.survivors[survivorId];
  if (!surv || !surv.alive) return { paused: false };

  // Check IGNORE_FIRST_WOUND_PER_PHASE (e.g., TOUGH)
  const toughEffects = getEffectsByType(surv, gameData, "IGNORE_FIRST_WOUND_PER_PHASE");
  if (toughEffects.length > 0 && !surv.phaseToughUsed) {
    surv.phaseToughUsed = true;
    callbacks.log(`🛡️ ${surv.name} 觸發【${toughEffects[0].label}】，抵消本階段首次傷害！`);
    return { paused: false, negated: true };
  }

  // Check if player opted to discard a negateWoundAmount defensive utility item
  if (options?.useNegateItemSlot !== undefined && options.useNegateItemSlot !== null) {
    const entry = surv.slots[options.useNegateItemSlot];
    const eq = entry ? gameData.equipments?.[entry.itemId] : null;
    if (eq && eq.negateWoundAmount > 0) {
      surv.slots[options.useNegateItemSlot] = null;
      callbacks.log(`🛡️ ${surv.name} 免費棄掉【${eq.name}】（0 AP），抵消 1 點傷害！`);
      return { paused: false, negated: true };
    }
  }

  const woundId = gameData.rules?.woundItemId || "WOUND";
  const emptyIdx = surv.slots.findIndex((s) => s === null);

  if (emptyIdx !== -1) {
    surv.slots[emptyIdx] = { itemId: woundId, needsReload: false };
    callbacks.log(`🩸 ${surv.name} 承受 1 點傷害，獲得傷害卡（佔用槽位 ${emptyIdx + 1}）。`);
    checkSurvivorDeath(state, gameData, surv, callbacks);
    return { paused: false };
  }

  // All 5 slots are full — check if already lethal even before discarding
  const currentWounds = countSurvivorWounds(surv, gameData);
  if (currentWounds + 1 >= surv.maxWounds) {
    surv.overflowWounds = (surv.overflowWounds || 0) + 1;
    callbacks.log(`🩸 ${surv.name} 承受致命傷害！`);
    checkSurvivorDeath(state, gameData, surv, callbacks);
    return { paused: false };
  }

  // Check if there is any discardable item to make room for WOUND card
  const discardableSlots = [];
  for (let i = 0; i < surv.slots.length; i++) {
    const entry = surv.slots[i];
    if (!entry) continue;
    const eq = gameData.equipments?.[entry.itemId];
    if (!eq?.nonDiscardable) discardableSlots.push(i);
  }

  if (discardableSlots.length > 0) {
    return {
      paused: true,
      pendingDecision: {
        type: "DISCARD_FOR_SLOT",
        reason: "WOUND",
        survivorId: surv.id,
        incomingItemId: woundId,
        discardableSlots,
        message: `${surv.name} 裝備槽已滿，須丟棄 1 張道具卡以放入傷害卡！`,
      },
    };
  }

  surv.overflowWounds = (surv.overflowWounds || 0) + 1;
  checkSurvivorDeath(state, gameData, surv, callbacks);
  return { paused: false };
}

export function checkSurvivorDeath(state, gameData, survivor, callbacks) {
  const totalWounds = countSurvivorWounds(survivor, gameData);
  if (totalWounds >= survivor.maxWounds && survivor.alive) {
    survivor.alive = false;
    survivor.resources.ap = 0;
    survivor.slots = survivor.slots.map(() => null);
    if (survivor.inVehicleId && Array.isArray(state.vehicles)) {
      const veh = state.vehicles.find((v) => v.id === survivor.inVehicleId);
      if (veh && Array.isArray(veh.passengers)) {
        veh.passengers = veh.passengers.filter((id) => id !== survivor.id);
      }
      survivor.inVehicleId = null;
    }
    callbacks.log(`💀 ${survivor.name} 累計傷害達 ${totalWounds}/${survivor.maxWounds}，已陣亡並移除所有物品！`);
    return true;
  }
  return false;
}

/**
 * Initiates an attack action. Returns either completion or a pendingDecision
 * (OFFER_REROLL, ASSIGN_WOUND_TARGET, CHOOSE_ATTACK_TARGET).
 */
export function initiateAttack(state, gameData, survivor, action, callbacks) {
  const { slotIndex, targetZoneId, modeId } = action;
  const built = buildAttackProfile(survivor, gameData, slotIndex, modeId);
  if (!built.ok) return built;

  const { profile } = built;
  const targetZone = state.zones[targetZoneId];
  if (!targetZone || targetZone.status !== "ACTIVE") {
    return { ok: false, reason: "無效的攻擊目標區域" };
  }

  // Forbidden zone tag check (e.g., VACUUM)
  const currentZone = state.zones[survivor.zoneId];
  for (const tag of profile.forbiddenZoneTags) {
    if (currentZone.tags?.includes(tag)) {
      return { ok: false, reason: `當前區域帶有環境限制標籤 ${tag}，無法使用【${profile.name}】` };
    }
  }

  const dist = getZoneDistance(state, survivor.zoneId, targetZoneId, false);
  if (!Number.isFinite(dist) || dist < profile.range[0] || dist > profile.range[1]) {
    return {
      ok: false,
      reason: `目標超出射程（距離 ${dist}，武器射程 ${profile.range[0]}–${profile.range[1]}）`,
    };
  }
  if (!hasLineOfSight(state, survivor.zoneId, targetZoneId)) {
    return { ok: false, reason: "對目標區域沒有視線（LOS）" };
  }

  const enemiesInTarget = getEnemiesInZone(state, targetZoneId);
  if (enemiesInTarget.length === 0 && profile.aoeType !== "ZONE_ALL") {
    return { ok: false, reason: "目標區域內沒有敵人" };
  }

  const apCost = gameData.rules?.defaultAttackApCost ?? 1;
  const costRes = consumeActionCost(survivor, gameData, "ATTACK", apCost);
  if (!costRes.ok) return costRes;

  // Produce noise (unless ZERO_NOISE)
  const silent = getEffectsByType(survivor, gameData, "ZERO_NOISE").length > 0;
  if (!silent && profile.noise > 0) {
    state.zones[survivor.zoneId].noiseTokens =
      (state.zones[survivor.zoneId].noiseTokens || 0) + profile.noise;
  }

  // Mark reload needed
  if (profile.requiresReload) {
    survivor.slots[profile.slotIndex].needsReload = true;
    if (profile.pairedSlotIndex !== null && survivor.slots[profile.pairedSlotIndex]) {
      survivor.slots[profile.pairedSlotIndex].needsReload = true;
    }
  }

  // Consume single-use weapon
  if (profile.consumableAfterUse) {
    survivor.slots[profile.slotIndex] = null;
  }

  // ZONE_ALL AOE pipeline (e.g., incendiary bottle)
  if (profile.aoeType === "ZONE_ALL") {
    callbacks.log(
      `🔥 ${survivor.name} 向【${targetZone.name}】投擲【${profile.name}】（全域清場，威力 ${profile.damage}）！`
    );
    const targets = [...getEnemiesInZone(state, targetZoneId)];
    for (const enemy of targets) {
      applyDamageToEnemy(state, gameData, survivor, enemy, profile.damage, callbacks, { isAoe: true });
    }
    if (profile.friendlyFire === "ALWAYS") {
      const zoneSurvivors = Object.values(state.survivors).filter(
        (s) => s.alive && s.zoneId === targetZoneId
      );
      for (const s of zoneSurvivors) {
        callbacks.log(`🔥 全域誤傷波及 ${s.name}！`);
        // Lethal / direct wounds equal to maxWounds for total incineration or 2 wounds
        const needed = Math.max(1, s.maxWounds - countSurvivorWounds(s, gameData));
        for (let w = 0; w < needed && s.alive; w++) {
          applySingleWound(state, gameData, s.id, {}, callbacks);
        }
      }
    }
    return { ok: true, resolved: true };
  }

  // Roll dice
  const rolls = [];
  for (let i = 0; i < profile.dice; i++) {
    rolls.push(callbacks.rollDie());
  }
  const hits = rolls.filter((r) => r + profile.pipBonus >= profile.accuracy).length;

  callbacks.log(
    `🎲 ${survivor.name} 以【${profile.name}】攻擊【${targetZone.name}】：擲骰 [${rolls.join(", ")}]（${profile.accuracy}+，加值 +${profile.pipBonus}）→ ${hits} 命中（威力 ${profile.damage}）。`
  );

  const combatCtx = {
    attackerId: survivor.id,
    targetZoneId,
    profile,
    rolls,
    remainingHits: hits,
    rerolled: false,
  };

  // Offer reroll if misses exist and reroll sources are available
  if (hits < profile.dice && profile.rerollSources.length > 0) {
    return {
      ok: true,
      paused: true,
      pendingDecision: {
        type: "OFFER_REROLL",
        attackerId: survivor.id,
        combatCtx,
        rerollSources: profile.rerollSources,
        message: `擲骰結果 [${rolls.join(", ")}]（${hits}/${profile.dice} 命中），是否使用重擲機會？`,
      },
    };
  }

  return continueHitResolution(state, gameData, combatCtx, callbacks);
}

export function applyDamageToEnemy(state, gameData, attacker, enemy, weaponDamage, callbacks, opts = {}) {
  const enemyDef = gameData.enemies[enemy.enemyId];
  const phase = enemyDef.phases[enemy.phaseIndex] || enemyDef.phases[0];

  if (weaponDamage < phase.toughness) {
    callbacks.log(
      `🛡️ 命中【${enemyDef.name}】但威力 ${weaponDamage} < 硬護甲 ${phase.toughness}，攻擊反彈（0 傷）！`
    );
    return { killed: false, phaseChanged: false, bounced: true };
  }

  enemy.hp -= 1;
  if (enemy.hp > 0) {
    callbacks.log(`💥 命中【${enemyDef.name}】（剩餘 HP ${enemy.hp}/${phase.hp}）。`);
    return { killed: false, phaseChanged: false, bounced: false };
  }

  // Phase HP reached 0: check multi-phase transition (action-boundary phase cap)
  if (enemy.phaseIndex + 1 < enemyDef.phases.length) {
    enemy.phaseIndex += 1;
    const nextPhase = enemyDef.phases[enemy.phaseIndex];
    enemy.hp = nextPhase.hp;
    callbacks.log(
      `⚡【${enemyDef.name}】階段突破，進入第 ${enemy.phaseIndex + 1} 階段（HP ${nextPhase.hp} / 護甲 ${nextPhase.toughness}），本次行動溢出傷害截斷！`
    );
    return { killed: false, phaseChanged: true, bounced: false };
  }

  // Enemy defeated
  const idx = state.enemies.findIndex((e) => e.instanceId === enemy.instanceId);
  if (idx !== -1) state.enemies.splice(idx, 1);

  const xp = enemyDef.xpReward ?? 1;
  if (attacker) {
    attacker.xp += xp;
  }
  callbacks.log(`☠️ 擊殺【${enemyDef.name}】！（${attacker ? `${attacker.name} +${xp} XP` : ""}）`);
  return { killed: true, phaseChanged: false, bounced: false };
}

/**
 * Resolves remainingHits according to official Zombicide rules:
 * - Ranged without IGNORE_TARGET_PRIORITY:
 *   1. Other alive survivors in targetZoneId (player chooses who takes wound)
 *   2. Enemies sorted by targetPriority ascending (ties prompt player choice)
 *   3. Bounced hits still consume the hit and do NOT bypass higher-priority enemies
 * - Melee or IGNORE_TARGET_PRIORITY:
 *   - Never hits survivors; player freely chooses enemy when multiple types exist
 */
export function continueHitResolution(state, gameData, combatCtx, callbacks, chosenEnemyInstanceId = null) {
  const attacker = state.survivors[combatCtx.attackerId];
  const { profile, targetZoneId } = combatCtx;
  const isRanged = profile.range[1] >= 1;
  const enforcePriority = isRanged && !profile.ignoreTargetPriority;

  let nextChosenId = chosenEnemyInstanceId;

  while (combatCtx.remainingHits > 0) {
    // Step 1: Ranged friendly fire priority (other alive survivors outside vehicles in target zone)
    if (enforcePriority && profile.friendlyFire === "PRIORITY_FIRST") {
      const otherSurvivors = Object.values(state.survivors).filter(
        (s) => s.alive && s.zoneId === targetZoneId && s.id !== combatCtx.attackerId && !s.inVehicleId
      );
      if (otherSurvivors.length > 0) {
        combatCtx.remainingHits -= 1;
        return {
          ok: true,
          paused: true,
          pendingDecision: {
            type: "ASSIGN_WOUND_TARGET",
            sourceLabel: `${attacker.name} 的遠攻誤傷`,
            zoneId: targetZoneId,
            candidateIds: otherSurvivors.map((s) => s.id),
            remainingWounds: 1,
            resumeType: "COMBAT",
            combatCtx,
            message: `遠攻射向有隊友的【${state.zones[targetZoneId].name}】，命中優先擊中同格生還者！請指派承傷角色：`,
          },
        };
      }
    }

    const enemies = getEnemiesInZone(state, targetZoneId);
    if (enemies.length === 0) {
      combatCtx.remainingHits = 0;
      break;
    }

    let targetEnemy = null;

    if (nextChosenId) {
      targetEnemy = enemies.find((e) => e.instanceId === nextChosenId) || null;
      nextChosenId = null;
    }

    if (!targetEnemy) {
      if (enforcePriority) {
        // Strict priority ascending
        let minPrio = Infinity;
        for (const e of enemies) {
          const p = gameData.enemies[e.enemyId].targetPriority ?? 99;
          if (p < minPrio) minPrio = p;
        }
        const topTier = enemies.filter(
          (e) => (gameData.enemies[e.enemyId].targetPriority ?? 99) === minPrio
        );
        const distinctTypes = [...new Set(topTier.map((e) => e.enemyId))];
        if (distinctTypes.length > 1) {
          return {
            ok: true,
            paused: true,
            pendingDecision: {
              type: "CHOOSE_ATTACK_TARGET",
              combatCtx,
              candidateEnemyIds: topTier.map((e) => e.instanceId),
              message: `同優先級目標並列（剩餘 ${combatCtx.remainingHits} 命中），請選擇要命中的敵人：`,
            },
          };
        }
        targetEnemy = topTier[0];
      } else {
        // Melee or Sniper: free target selection if multiple enemy types exist
        const distinctTypes = [...new Set(enemies.map((e) => e.enemyId))];
        if (distinctTypes.length > 1) {
          return {
            ok: true,
            paused: true,
            pendingDecision: {
              type: "CHOOSE_ATTACK_TARGET",
              combatCtx,
              candidateEnemyIds: enemies.map((e) => e.instanceId),
              message: `自由選擇目標（剩餘 ${combatCtx.remainingHits} 命中），請選擇要命中的敵人：`,
            },
          };
        }
        targetEnemy = enemies[0];
      }
    }

    combatCtx.remainingHits -= 1;
    const dmgRes = applyDamageToEnemy(state, gameData, attacker, targetEnemy, profile.damage, callbacks);
    if (dmgRes.phaseChanged) {
      // Action-boundary phase cap: truncate all remaining hits
      combatCtx.remainingHits = 0;
      break;
    }
  }

  return { ok: true, resolved: true };
}

/**
 * Vehicle DRIVE_RAM action (1 AP):
 * - Moves vehicle + all passengers to an open adjacent targetZoneId.
 * - Rolls 1 die (4+ hit, damage 1) per non-passenger entity in both start & destination zones,
 *   applying hits in official ranged target priority order:
 *   1. Other alive survivors outside vehicles in that zone
 *   2. Enemies sorted by targetPriority ascending
 */
export function resolveVehicleDriveRam(state, gameData, survivor, targetZoneId, callbacks) {
  if (!survivor.inVehicleId) {
    return { ok: false, reason: "生還者必須先上車才能駕車移動" };
  }
  const vehicle = (state.vehicles || []).find((v) => v.id === survivor.inVehicleId);
  if (!vehicle) {
    return { ok: false, reason: "找不到所在載具" };
  }
  if (gameData.scenario?.allowDriving === false || vehicle.drivable === false) {
    return { ok: false, reason: "此任務或載具禁止駕駛移動" };
  }
  const targetZone = state.zones[targetZoneId];
  if (!targetZone || targetZone.status !== "ACTIVE") {
    return { ok: false, reason: "目標區域無效或不可通行" };
  }
  if (targetZone.tags?.includes("NO_VEHICLE")) {
    return { ok: false, reason: "該區域禁止載具駛入" };
  }
  const isOpenNeighbor = getOpenNeighbors(state, vehicle.zoneId).some(
    (n) => n.neighborId === targetZoneId
  );
  if (!isOpenNeighbor) {
    return { ok: false, reason: `【${targetZone.name}】不是相鄰且暢通的區域，無法駕車駛入` };
  }

  const apCost = gameData.rules?.defaultDriveApCost ?? 1;
  const costRes = consumeActionCost(survivor, gameData, "DRIVE_RAM", apCost);
  if (!costRes.ok) return costRes;

  const startZoneId = vehicle.zoneId;
  const startZone = state.zones[startZoneId];
  vehicle.zoneId = targetZoneId;
  for (const pId of vehicle.passengers || []) {
    const pSurv = state.survivors[pId];
    if (pSurv && pSurv.alive) {
      pSurv.zoneId = targetZoneId;
    }
  }

  callbacks.log(
    `🚗 ${survivor.name} 駕駛【${vehicle.name}】從【${startZone?.name || startZoneId}】衝向【${targetZone.name}】！`
  );

  const ramZones = [startZoneId, targetZoneId];
  const ramResults = [];

  for (const zId of ramZones) {
    const nonPassengerSurvivors = Object.values(state.survivors).filter(
      (s) => s.alive && s.zoneId === zId && !s.inVehicleId
    );
    const enemies = getEnemiesInZone(state, zId);
    const totalEntities = nonPassengerSurvivors.length + enemies.length;
    if (totalEntities === 0) continue;

    const rolls = [];
    for (let i = 0; i < totalEntities; i++) {
      rolls.push(callbacks.rollDie());
    }
    let hits = rolls.filter((r) => r >= 4).length;
    callbacks.log(
      `💥 載具撞擊【${state.zones[zId]?.name || zId}】（目標 ${totalEntities}）：擲骰 [${rolls.join(", ")}]（4+）→ ${hits} 命中（威力 1）！`
    );
    ramResults.push({ zoneId: zId, rolls, hits });

    while (hits > 0) {
      const aliveOutside = Object.values(state.survivors).filter(
        (s) => s.alive && s.zoneId === zId && !s.inVehicleId
      );
      if (aliveOutside.length > 0) {
        hits -= 1;
        callbacks.log(`🚗 撞擊優先波及車外生還者 ${aliveOutside[0].name}！`);
        applySingleWound(state, gameData, aliveOutside[0].id, {}, callbacks);
        continue;
      }

      const currEnemies = getEnemiesInZone(state, zId);
      if (currEnemies.length === 0) break;

      let minPrio = Infinity;
      for (const e of currEnemies) {
        const p = gameData.enemies[e.enemyId]?.targetPriority ?? 99;
        if (p < minPrio) minPrio = p;
      }
      const targetEnemy = currEnemies.find(
        (e) => (gameData.enemies[e.enemyId]?.targetPriority ?? 99) === minPrio
      );
      hits -= 1;
      applyDamageToEnemy(state, gameData, survivor, targetEnemy, 1, callbacks);
    }
  }

  return { ok: true, startZoneId, targetZoneId, ramResults };
}

