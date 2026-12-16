/**
 * js/core/ai_pathfinding.js
 * Pure data-driven line-of-sight, noise potential field, BFS shortest paths,
 * nearest-manhole lookup, and official Zombicide parity-splitting operator.
 * ZERO hardcoded equipment, enemy, or skill IDs.
 */

export function getZoneCenter(zone) {
  const layout = zone.layout || { x: 0, y: 0, w: 100, h: 100 };
  return {
    x: layout.x + layout.w / 2,
    y: layout.y + layout.h / 2,
  };
}

export function getAllAdjacentLinks(state, zoneId) {
  const result = [];
  for (let i = 0; i < state.links.length; i++) {
    const link = state.links[i];
    if (link.from === zoneId) {
      result.push({ neighborId: link.to, linkIndex: i, link });
    } else if (link.to === zoneId) {
      result.push({ neighborId: link.from, linkIndex: i, link });
    }
  }
  return result;
}

export function getOpenNeighbors(state, zoneId) {
  return getAllAdjacentLinks(state, zoneId).filter(({ neighborId, link }) => {
    const target = state.zones[neighborId];
    return Boolean(link.isOpen && target && target.status === "ACTIVE");
  });
}

export function getZoneDistance(state, fromZoneId, toZoneId, ignoreClosedDoors = false) {
  if (fromZoneId === toZoneId) return 0;
  const visited = new Set([fromZoneId]);
  const queue = [{ zoneId: fromZoneId, dist: 0 }];

  while (queue.length > 0) {
    const { zoneId, dist } = queue.shift();
    const neighbors = ignoreClosedDoors
      ? getAllAdjacentLinks(state, zoneId).filter(
          ({ neighborId }) => state.zones[neighborId]?.status === "ACTIVE"
        )
      : getOpenNeighbors(state, zoneId);

    for (const { neighborId } of neighbors) {
      if (neighborId === toZoneId) return dist + 1;
      if (!visited.has(neighborId)) {
        visited.add(neighborId);
        queue.push({ zoneId: neighborId, dist: dist + 1 });
      }
    }
  }
  return Infinity;
}

/**
 * Determines Line of Sight between two zones.
 * - Same zone: always true.
 * - Directly connected via an open link: always true (including indoor <-> outdoor).
 * - Multi-step outdoor LOS: straight horizontal or vertical chain of OPEN links through OUTDOOR ACTIVE zones.
 */
export function hasLineOfSight(state, fromZoneId, toZoneId) {
  if (fromZoneId === toZoneId) return true;
  const fromZone = state.zones[fromZoneId];
  const toZone = state.zones[toZoneId];
  if (!fromZone || !toZone || fromZone.status !== "ACTIVE" || toZone.status !== "ACTIVE") {
    return false;
  }

  const directOpen = getOpenNeighbors(state, fromZoneId).some(
    (n) => n.neighborId === toZoneId
  );
  if (directOpen) return true;

  // Indoor zones only have LOS to directly connected open zones (distance 1)
  if (fromZone.type === "INDOOR" || toZone.type === "INDOOR") {
    return false;
  }

  const cFrom = getZoneCenter(fromZone);
  const cTo = getZoneCenter(toZone);
  const dx = cTo.x - cFrom.x;
  const dy = cTo.y - cFrom.y;
  const axisTolerance = 50;

  let axis = null;
  if (Math.abs(dy) <= axisTolerance && Math.abs(dx) > axisTolerance) {
    axis = "X";
  } else if (Math.abs(dx) <= axisTolerance && Math.abs(dy) > axisTolerance) {
    axis = "Y";
  } else {
    return false;
  }

  const dirSign = axis === "X" ? Math.sign(dx) : Math.sign(dy);
  const visited = new Set([fromZoneId]);
  const queue = [fromZoneId];

  while (queue.length > 0) {
    const currId = queue.shift();
    const cCurr = getZoneCenter(state.zones[currId]);
    for (const { neighborId } of getOpenNeighbors(state, currId)) {
      if (visited.has(neighborId)) continue;
      const nZone = state.zones[neighborId];
      if (!nZone || nZone.status !== "ACTIVE") continue;
      if (neighborId !== toZoneId && nZone.type === "INDOOR") continue;

      const cNext = getZoneCenter(nZone);
      const stepDx = cNext.x - cCurr.x;
      const stepDy = cNext.y - cCurr.y;

      const aligned =
        axis === "X"
          ? Math.abs(cNext.y - cFrom.y) <= axisTolerance && Math.sign(stepDx) === dirSign
          : Math.abs(cNext.x - cFrom.x) <= axisTolerance && Math.sign(stepDy) === dirSign;

      if (!aligned) continue;
      if (neighborId === toZoneId) return true;
      visited.add(neighborId);
      queue.push(neighborId);
    }
  }

  return false;
}

/**
 * Total noise in a zone:
 * - Each alive survivor not protected by ZERO_NOISE(ignoreModelNoise) counts as baseSurvivorNoise (default 1)
 * - Plus zone.noiseTokens + zone.permanentNoise
 */
export function computeZoneNoise(state, gameData, zoneId, hasEffectTypeFn) {
  const zone = state.zones[zoneId];
  if (!zone || zone.status !== "ACTIVE") return 0;

  const basePerSurvivor = gameData.rules?.baseSurvivorNoise ?? 1;
  let survivorNoise = 0;
  for (const surv of Object.values(state.survivors)) {
    if (!surv.alive || surv.zoneId !== zoneId) continue;
    const stealthEffects = hasEffectTypeFn
      ? hasEffectTypeFn(surv, gameData, "ZERO_NOISE")
      : [];
    const ignoresModelNoise = stealthEffects.some((e) => e.ignoreModelNoise);
    if (!ignoresModelNoise) {
      survivorNoise += basePerSurvivor;
    }
  }

  return survivorNoise + (zone.noiseTokens || 0) + (zone.permanentNoise || 0);
}

/**
 * Finds the highest-priority target zone(s) for zombies in fromZoneId.
 * Priority 1: Zones with alive survivors in Line of Sight (if multiple, highest noise among them).
 * Priority 2: Loudest zone(s) on the entire board (noise > 0).
 */
export function findEnemyTargetZones(state, gameData, fromZoneId, hasEffectTypeFn) {
  const zonesWithAliveSurvivors = new Set();
  for (const surv of Object.values(state.survivors)) {
    if (surv.alive && surv.zoneId !== fromZoneId) {
      zonesWithAliveSurvivors.add(surv.zoneId);
    }
  }

  // 1. Check Line of Sight to alive survivors
  const visibleSurvivorZones = [];
  for (const zId of zonesWithAliveSurvivors) {
    if (hasLineOfSight(state, fromZoneId, zId)) {
      visibleSurvivorZones.push(zId);
    }
  }

  if (visibleSurvivorZones.length > 0) {
    let maxNoise = -1;
    let best = [];
    for (const zId of visibleSurvivorZones) {
      const n = computeZoneNoise(state, gameData, zId, hasEffectTypeFn);
      if (n > maxNoise) {
        maxNoise = n;
        best = [zId];
      } else if (n === maxNoise) {
        best.push(zId);
      }
    }
    return { reason: "SIGHT", targetZones: best };
  }

  // 2. Fallback to loudest zone(s) on the board
  let maxNoise = 0;
  let loudest = [];
  for (const zId of Object.keys(state.zones)) {
    if (zId === fromZoneId) continue;
    if (state.zones[zId].status !== "ACTIVE") continue;
    const n = computeZoneNoise(state, gameData, zId, hasEffectTypeFn);
    if (n > maxNoise) {
      maxNoise = n;
      loudest = [zId];
    } else if (n === maxNoise && n > 0) {
      loudest.push(zId);
    }
  }

  if (loudest.length > 0) {
    return { reason: "NOISE", targetZones: loudest };
  }

  return { reason: "NONE", targetZones: [] };
}

/**
 * Computes all first-step open neighbor zone IDs that lie on a shortest path
 * from `fromZoneId` to any zone in `targetZoneIds`.
 */
export function findShortestFirstSteps(state, fromZoneId, targetZoneIds) {
  if (!targetZoneIds || targetZoneIds.length === 0) {
    return { distance: Infinity, firstSteps: [] };
  }
  const targetSet = new Set(targetZoneIds);
  if (targetSet.has(fromZoneId)) {
    return { distance: 0, firstSteps: [] };
  }

  const neighbors = getOpenNeighbors(state, fromZoneId);
  let minDist = Infinity;
  const bestSteps = [];

  for (const { neighborId } of neighbors) {
    let bestFromNeighbor = Infinity;
    for (const tId of targetSet) {
      const d = getZoneDistance(state, neighborId, tId, false);
      if (d < bestFromNeighbor) bestFromNeighbor = d;
    }
    const totalDist = bestFromNeighbor + 1;
    if (totalDist < minDist) {
      minDist = totalDist;
      bestSteps.length = 0;
      bestSteps.push(neighborId);
    } else if (totalDist === minDist && Number.isFinite(totalDist)) {
      if (!bestSteps.includes(neighborId)) {
        bestSteps.push(neighborId);
      }
    }
  }

  return { distance: minDist, firstSteps: bestSteps };
}

/**
 * Computes how a homogeneous group of enemies in a zone moves/splits across K tied shortest paths.
 * Official Zombicide rule:
 * - K === 1: entire group moves to firstSteps[0].
 * - K > 1 & isBoss: boss does not split; player chooses direction.
 * - K > 1 & non-boss: if N % K !== 0, add extra models from supply to make N divisible by K, then split evenly.
 */
export function computeGroupSplitPlan(groupEnemies, firstSteps, enemyDef, availableSupply) {
  const k = firstSteps.length;
  if (k === 0 || groupEnemies.length === 0) {
    return { type: "STAY", assignments: [] };
  }
  if (k === 1) {
    return {
      type: "MOVE",
      assignments: [{ targetZoneId: firstSteps[0], existingEnemies: [...groupEnemies], extraCount: 0 }],
      extrasToSpawn: 0,
      supplyExhausted: false,
    };
  }
  if (enemyDef.isBoss) {
    return {
      type: "BOSS_CHOICE",
      firstSteps: [...firstSteps],
      bossEnemy: groupEnemies[0],
    };
  }

  const n = groupEnemies.length;
  const remainder = n % k;
  const neededExtras = remainder === 0 ? 0 : k - remainder;
  const extrasToSpawn = Math.min(neededExtras, Math.max(0, availableSupply));
  const supplyExhausted = neededExtras > availableSupply;

  const totalCount = n + extrasToSpawn;
  const basePerBranch = Math.floor(totalCount / k);
  const extraRemainder = totalCount % k;

  const assignments = firstSteps.map((zId) => ({
    targetZoneId: zId,
    existingEnemies: [],
    extraCount: 0,
  }));

  let existingIdx = 0;
  let remainingExtras = extrasToSpawn;

  for (let b = 0; b < k; b++) {
    const branchQuota = basePerBranch + (b < extraRemainder ? 1 : 0);
    while (assignments[b].existingEnemies.length < branchQuota && existingIdx < groupEnemies.length) {
      assignments[b].existingEnemies.push(groupEnemies[existingIdx++]);
    }
    const deficit = branchQuota - assignments[b].existingEnemies.length;
    if (deficit > 0 && remainingExtras > 0) {
      const add = Math.min(deficit, remainingExtras);
      assignments[b].extraCount = add;
      remainingExtras -= add;
    }
  }

  return {
    type: "SPLIT",
    assignments,
    extrasToSpawn,
    supplyExhausted,
  };
}

/**
 * Finds all ACTIVE zones with `hasManhole === true` that are closest to any alive survivor.
 */
export function findNearestManholeZones(state) {
  const manholes = Object.keys(state.zones).filter(
    (zId) => state.zones[zId].status === "ACTIVE" && state.zones[zId].hasManhole === true
  );
  if (manholes.length === 0) return [];

  const aliveSurvivors = Object.values(state.survivors).filter((s) => s.alive);
  if (aliveSurvivors.length === 0) return manholes;

  let minDist = Infinity;
  let nearest = [];

  for (const mId of manholes) {
    let bestSurvDist = Infinity;
    for (const surv of aliveSurvivors) {
      let d = getZoneDistance(state, surv.zoneId, mId, false);
      if (!Number.isFinite(d)) {
        d = getZoneDistance(state, surv.zoneId, mId, true);
      }
      if (d < bestSurvDist) bestSurvDist = d;
    }
    if (bestSurvDist < minDist) {
      minDist = bestSurvDist;
      nearest = [mId];
    } else if (bestSurvDist === minDist) {
      nearest.push(mId);
    }
  }

  return nearest;
}
