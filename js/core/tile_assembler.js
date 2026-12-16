/**
 * js/core/tile_assembler.js
 * Pure deterministic tile assembly, 0/90/180/270 coordinate & edgePort rotation,
 * ray-casting point-in-polygon check, concentric-ring horde scatter inside arbitrary polygons,
 * and cross-tile edgePort auto-stitching with Union-Find buildingId merging.
 * ZERO hardcoded equipment, enemy, or skill IDs.
 */

const SIDES = ["N", "E", "S", "W"];

function round6(v) {
  return Math.round(v * 1e6) / 1e6;
}

function normalizeRotation(rotation = 0) {
  return ((Math.round(rotation) % 360) + 360) % 360;
}

function toPointPair(pt) {
  if (Array.isArray(pt)) return [pt[0], pt[1]];
  return [pt.x, pt.y];
}

function deepClone(obj) {
  return JSON.parse(JSON.stringify(obj));
}

/**
 * Rotates a normalized [0..1]x[0..1] point clockwise in screen coordinates (x right, y down).
 * 0   -> [x, y]
 * 90  -> [1 - y, x]
 * 180 -> [1 - x, 1 - y]
 * 270 -> [y, 1 - x]
 */
export function rotatePoint(x, y, rotation = 0) {
  const r = normalizeRotation(rotation);
  if (r === 90) return [round6(1 - y), round6(x)];
  if (r === 180) return [round6(1 - x), round6(1 - y)];
  if (r === 270) return [round6(y), round6(1 - x)];
  return [round6(x), round6(y)];
}

/**
 * Rotates an edge port `{ side, span: [a, b], portType }` clockwise by `rotation` degrees.
 * Verified by rotating the two endpoints of the edge segment via `rotatePoint` so world-axis
 * coordinates remain ordered `[min, max]` along the rotated edge.
 */
export function rotateEdgePort(port, rotation = 0) {
  const r = normalizeRotation(rotation);
  const sideIdx = SIDES.indexOf(port.side);
  if (sideIdx === -1) {
    return { ...port, span: [...(port.span || [0, 1])] };
  }
  const steps = Math.round(r / 90) % 4;
  const newSide = SIDES[(sideIdx + steps) % 4];
  const [a, b] = port.span || [0, 1];

  let p1;
  let p2;
  if (port.side === "N") {
    p1 = [a, 0];
    p2 = [b, 0];
  } else if (port.side === "E") {
    p1 = [1, a];
    p2 = [1, b];
  } else if (port.side === "S") {
    p1 = [a, 1];
    p2 = [b, 1];
  } else {
    // W
    p1 = [0, a];
    p2 = [0, b];
  }

  const r1 = rotatePoint(p1[0], p1[1], r);
  const r2 = rotatePoint(p2[0], p2[1], r);

  const axis = newSide === "N" || newSide === "S" ? 0 : 1;
  const minVal = round6(Math.min(r1[axis], r2[axis]));
  const maxVal = round6(Math.max(r1[axis], r2[axis]));

  return {
    ...port,
    side: newSide,
    span: [minVal, maxVal],
  };
}

/**
 * Standard ray-casting point-in-polygon check.
 * Supports vertices formatted as `[x, y]` or `{ x, y }`.
 */
export function pointInPolygon(px, py, polygon) {
  if (!Array.isArray(polygon) || polygon.length < 3) return false;
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const [xi, yi] = toPointPair(polygon[i]);
    const [xj, yj] = toPointPair(polygon[j]);
    const intersect =
      yi > py !== yj > py &&
      px < ((xj - xi) * (py - yi)) / (yj - yi) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function computePolygonBounds(poly) {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const pt of poly) {
    const [x, y] = toPointPair(pt);
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  return {
    x: round6(minX),
    y: round6(minY),
    w: round6(maxX - minX),
    h: round6(maxY - minY),
  };
}

function pointToSegmentDistSq(px, py, ax, ay, bx, by) {
  const dx = bx - ax;
  const dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  if (lenSq <= 1e-12) {
    const ex = px - ax;
    const ey = py - ay;
    return ex * ex + ey * ey;
  }
  let t = ((px - ax) * dx + (py - ay) * dy) / lenSq;
  if (t < 0) t = 0;
  else if (t > 1) t = 1;
  const cx = ax + t * dx;
  const cy = ay + t * dy;
  const ex = px - cx;
  const ey = py - cy;
  return ex * ex + ey * ey;
}

function minEdgeDistSq(px, py, poly) {
  let best = Infinity;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [ax, ay] = toPointPair(poly[j]);
    const [bx, by] = toPointPair(poly[i]);
    const dSq = pointToSegmentDistSq(px, py, ax, ay, bx, by);
    if (dSq < best) best = dSq;
  }
  return best;
}

function computeInteriorAnchor(poly, preferredCenter = null) {
  if (preferredCenter) {
    const [cx, cy] = toPointPair(preferredCenter);
    if (pointInPolygon(cx, cy, poly)) {
      return { x: cx, y: cy };
    }
  }

  // Signed-area polygon centroid
  let area2 = 0;
  let cx = 0;
  let cy = 0;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [x0, y0] = toPointPair(poly[j]);
    const [x1, y1] = toPointPair(poly[i]);
    const cross = x0 * y1 - x1 * y0;
    area2 += cross;
    cx += (x0 + x1) * cross;
    cy += (y0 + y1) * cross;
  }
  if (Math.abs(area2) > 1e-9) {
    cx /= 3 * area2;
    cy /= 3 * area2;
    if (pointInPolygon(cx, cy, poly)) {
      return { x: round6(cx), y: round6(cy) };
    }
  }

  // Fallback for concave polygons (e.g. L-shaped rooms): grid search for deepest interior point
  const b = computePolygonBounds(poly);
  let bestPt = { x: round6(b.x + b.w / 2), y: round6(b.y + b.h / 2) };
  let bestDistSq = -1;
  const steps = 9;
  for (let gx = 1; gx < steps; gx++) {
    for (let gy = 1; gy < steps; gy++) {
      const px = b.x + (b.w * gx) / steps;
      const py = b.y + (b.h * gy) / steps;
      if (!pointInPolygon(px, py, poly)) continue;
      const dSq = minEdgeDistSq(px, py, poly);
      if (dSq > bestDistSq) {
        bestDistSq = dSq;
        bestPt = { x: round6(px), y: round6(py) };
      }
    }
  }
  return bestPt;
}

/**
 * Computes the distance from interior point (ox, oy) along ray (dx, dy)
 * to the nearest intersecting edge of `poly`.
 */
function rayDistanceToPolygonEdge(ox, oy, dx, dy, poly) {
  let minT = Infinity;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [ax, ay] = toPointPair(poly[j]);
    const [bx, by] = toPointPair(poly[i]);
    const ex = bx - ax;
    const ey = by - ay;
    const denom = dx * ey - dy * ex;
    if (Math.abs(denom) < 1e-10) continue;
    const qpx = ax - ox;
    const qpy = ay - oy;
    const t = (qpx * ey - qpy * ex) / denom;
    const u = (qpx * dy - qpy * dx) / denom;
    if (t > 1e-6 && u >= -1e-6 && u <= 1 + 1e-6) {
      if (t < minT) minT = t;
    }
  }
  return Number.isFinite(minT) ? minT : 0;
}

/**
 * Pure deterministic concentric ring / spiral wave scatter inside `polygon`.
 * - Every returned point `{ x, y }` is guaranteed strictly inside `polygon`.
 * - When `hasSurvivors === true`, leaves a clear inner core radius for survivors
 *   and places 1–3+ concentric rings of zombies surrounding them.
 */
export function computeHordeScatterPositions(polygon, center, count, hasSurvivors = false) {
  if (!count || count <= 0) return [];
  if (!Array.isArray(polygon) || polygon.length < 3) {
    const [cx, cy] = center ? toPointPair(center) : [0, 0];
    return Array.from({ length: count }, () => ({ x: cx, y: cy }));
  }

  const anchor = computeInteriorAnchor(polygon, center);
  if (count === 1 && !hasSurvivors) {
    return [{ x: round6(anchor.x), y: round6(anchor.y) }];
  }

  // Partition entities into concentric rings (scales cleanly from 1 to 30+ entities)
  const baseCaps = hasSurvivors ? [8, 12, 16, 20, 24] : [6, 12, 16, 20, 24];
  const ringCounts = [];
  let remaining = count;
  let ringIdx = 0;
  while (remaining > 0) {
    const cap = baseCaps[ringIdx] ?? 24 + ringIdx * 4;
    const take = Math.min(remaining, cap);
    ringCounts.push(take);
    remaining -= take;
    ringIdx++;
  }

  const numRings = ringCounts.length;
  const minFrac = hasSurvivors ? 0.44 : numRings === 1 ? 0.34 : 0.24;
  const maxFrac = 0.85;
  const positions = [];

  for (let r = 0; r < numRings; r++) {
    const n = ringCounts[r];
    const tRing = numRings === 1 ? 0.55 : r / (numRings - 1);
    const radiusFrac = minFrac + tRing * (maxFrac - minFrac);
    const phaseOffset = r * 0.47 - Math.PI / 2;

    for (let i = 0; i < n; i++) {
      const theta = phaseOffset + (2 * Math.PI * i) / n;
      const dx = Math.cos(theta);
      const dy = Math.sin(theta);
      const edgeDist = rayDistanceToPolygonEdge(anchor.x, anchor.y, dx, dy, polygon);
      // Slight deterministic radial wave so dense rings look organic while staying strictly inside
      const wave = 1 + 0.04 * Math.sin(i * 2.3 + r * 1.7);
      let frac = Math.min(0.88, radiusFrac * wave);
      let px = anchor.x + dx * edgeDist * frac;
      let py = anchor.y + dy * edgeDist * frac;

      // Safety guarantee: shrink toward anchor if numerical edge case ever lands outside
      let guard = 0;
      while (!pointInPolygon(px, py, polygon) && guard < 12) {
        frac *= 0.85;
        px = anchor.x + dx * edgeDist * frac;
        py = anchor.y + dy * edgeDist * frac;
        guard++;
      }
      if (!pointInPolygon(px, py, polygon)) {
        px = anchor.x;
        py = anchor.y;
      }

      positions.push({ x: round6(px), y: round6(py) });
    }
  }

  return positions;
}

class UnionFind {
  constructor() {
    this.parent = new Map();
  }
  find(x) {
    if (!x) return x;
    if (!this.parent.has(x)) {
      this.parent.set(x, x);
      return x;
    }
    let root = x;
    while (this.parent.get(root) !== root) {
      root = this.parent.get(root);
    }
    let cur = x;
    while (cur !== root) {
      const next = this.parent.get(cur);
      this.parent.set(cur, root);
      cur = next;
    }
    return root;
  }
  union(a, b) {
    if (!a || !b) return;
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra === rb) return;
    // Deterministic canonical root: lexicographically smaller buildingId
    if (ra < rb) {
      this.parent.set(rb, ra);
    } else {
      this.parent.set(ra, rb);
    }
  }
}

export class TileAssembler {
  /**
   * Builds world-space `boardTiles`, `zones`, `links`, and `worldBounds`
   * from normalized `tileDefinitions` and `missionDef.boardLayout`.
   */
  static buildBoard(tileDefinitions, missionDef) {
    const S = tileDefinitions?.tileSize || 480;
    const tilesMap = tileDefinitions?.tiles || tileDefinitions || {};
    const layoutList = missionDef?.boardLayout || [];

    const boardTiles = [];
    const zones = {};
    const links = [];
    const linkKeySet = new Set();
    const tileZonesByGrid = new Map(); // "col,row" -> Array<zoneObj>
    const uf = new UnionFind();

    const makeLinkKey = (a, b) => (a < b ? `${a}::${b}` : `${b}::${a}`);
    const addLink = (linkObj) => {
      const key = makeLinkKey(linkObj.from, linkObj.to);
      if (linkKeySet.has(key)) return;
      linkKeySet.add(key);
      links.push(linkObj);
    };

    let maxCol = 0;
    let maxRow = 0;

    for (const entry of layoutList) {
      const { tileId, col, row } = entry;
      const rotation = normalizeRotation(entry.rotation || 0);
      const tileDef = tilesMap[tileId];
      if (!tileDef) {
        throw new Error(`TileAssembler: unknown tileId "${tileId}"`);
      }

      if (col > maxCol) maxCol = col;
      if (row > maxRow) maxRow = row;

      const originX = col * S;
      const originY = row * S;

      boardTiles.push({
        tileCode: tileId,
        col,
        row,
        x: originX,
        y: originY,
        w: S,
        h: S,
        rotation,
      });

      const gridKey = `${col},${row}`;
      const tileZoneList = [];
      tileZonesByGrid.set(gridKey, tileZoneList);

      for (const z of tileDef.zones || []) {
        const zoneId = `t_${col}_${row}_${z.localId}`;
        let localPoly = null;
        if (Array.isArray(z.polygon) && z.polygon.length >= 3) {
          localPoly = z.polygon.map(toPointPair);
        } else if (z.rect) {
          const rx = Array.isArray(z.rect) ? z.rect[0] : z.rect.x;
          const ry = Array.isArray(z.rect) ? z.rect[1] : z.rect.y;
          const rw = Array.isArray(z.rect) ? z.rect[2] : z.rect.w;
          const rh = Array.isArray(z.rect) ? z.rect[3] : z.rect.h;
          localPoly = [
            [rx, ry],
            [rx + rw, ry],
            [rx + rw, ry + rh],
            [rx, ry + rh],
          ];
        } else {
          localPoly = [
            [0, 0],
            [1, 0],
            [1, 1],
            [0, 1],
          ];
        }

        const worldPolygon = localPoly.map(([lx, ly]) => {
          const [rx, ry] = rotatePoint(lx, ly, rotation);
          return [round6(originX + rx * S), round6(originY + ry * S)];
        });

        const layout = computePolygonBounds(worldPolygon);
        const center = computeInteriorAnchor(worldPolygon, null);
        const edgePorts = (z.edgePorts || []).map((p) => rotateEdgePort(p, rotation));
        const buildingId = z.localBuildingId
          ? `bldg_${col}_${row}_${z.localBuildingId}`
          : null;
        if (buildingId) uf.find(buildingId);

        const zoneObj = {
          id: zoneId,
          tileId,
          col,
          row,
          localId: z.localId,
          name: z.name || `${tileId} ${z.localId}`,
          type: z.type || "OUTDOOR",
          buildingId,
          status: z.status || "ACTIVE",
          tags: Array.isArray(z.tags) ? [...z.tags] : [],
          hasManhole: Boolean(z.hasManhole),
          spawnPoint: Boolean(z.spawnPoint),
          spawnActive: z.spawnActive !== undefined ? z.spawnActive : true,
          spawnPointColor: z.spawnPointColor || null,
          destructible: Boolean(z.destructible),
          permanentNoise: z.permanentNoise || 0,
          isZombieExit: Boolean(z.isZombieExit),
          isExit: Boolean(z.isExit),
          isStart: Boolean(z.isStart),
          objectives: [],
          initialEnemies: [],
          polygon: worldPolygon,
          layout,
          center,
          edgePorts,
        };

        zones[zoneId] = zoneObj;
        tileZoneList.push(zoneObj);
      }

      // Internal links within this tile
      for (const il of tileDef.internalLinks || []) {
        const fromId = `t_${col}_${row}_${il.from}`;
        const toId = `t_${col}_${row}_${il.to}`;
        if (!zones[fromId] || !zones[toId]) continue;
        const type = il.type || "OPEN";
        const isOpen = il.isOpen !== undefined ? Boolean(il.isOpen) : type === "OPEN";
        const targetBuildingId =
          il.targetBuildingId ||
          (type === "DOOR"
            ? zones[fromId].buildingId || zones[toId].buildingId || null
            : null);
        addLink({
          from: fromId,
          to: toId,
          type,
          isOpen,
          hasBeenOpened: Boolean(il.hasBeenOpened),
          targetBuildingId,
          lockColor: il.lockColor || null,
          linkedDoorGroupId: il.linkedDoorGroupId || null,
        });
      }
    }

    // Auto-stitch adjacent tiles: (col+1, row) via E<->W and (col, row+1) via S<->N
    const stitchPair = (zonesA, sideA, zonesB, sideB) => {
      for (const zA of zonesA) {
        const portsA = (zA.edgePorts || []).filter((p) => p.side === sideA);
        if (portsA.length === 0) continue;
        for (const zB of zonesB) {
          const portsB = (zB.edgePorts || []).filter((p) => p.side === sideB);
          if (portsB.length === 0) continue;
          for (const pA of portsA) {
            for (const pB of portsB) {
              if (pA.portType !== pB.portType || pA.portType === "WALL") continue;
              const overlap =
                Math.min(pA.span[1], pB.span[1]) - Math.max(pA.span[0], pB.span[0]);
              if (overlap > 0.02) {
                addLink({
                  from: zA.id,
                  to: zB.id,
                  type: "OPEN",
                  isOpen: true,
                  hasBeenOpened: false,
                  targetBuildingId: null,
                  lockColor: null,
                  linkedDoorGroupId: null,
                  crossTile: true,
                });
                if (pA.portType === "BUILDING_OPEN") {
                  if (zA.buildingId && zB.buildingId) {
                    uf.union(zA.buildingId, zB.buildingId);
                  } else if (zA.buildingId && !zB.buildingId) {
                    zB.buildingId = zA.buildingId;
                  } else if (!zA.buildingId && zB.buildingId) {
                    zA.buildingId = zB.buildingId;
                  }
                }
              }
            }
          }
        }
      }
    };

    for (const entry of layoutList) {
      const { col, row } = entry;
      const curZones = tileZonesByGrid.get(`${col},${row}`) || [];
      const eastZones = tileZonesByGrid.get(`${col + 1},${row}`);
      if (eastZones) {
        stitchPair(curZones, "E", eastZones, "W");
      }
      const southZones = tileZonesByGrid.get(`${col},${row + 1}`);
      if (southZones) {
        stitchPair(curZones, "S", southZones, "N");
      }
    }

    // Canonicalize merged buildingIds across all zones & door links
    for (const z of Object.values(zones)) {
      if (z.buildingId) {
        z.buildingId = uf.find(z.buildingId);
      }
    }
    for (const l of links) {
      if (l.targetBuildingId) {
        l.targetBuildingId = uf.find(l.targetBuildingId);
      }
    }

    // Apply missionDef.zoneOverrides
    for (const [zId, ov] of Object.entries(missionDef?.zoneOverrides || {})) {
      const target = zones[zId];
      if (!target || !ov) continue;
      for (const [k, v] of Object.entries(ov)) {
        target[k] = deepClone(v);
      }
      target.id = zId;
    }

    // Apply missionDef.doorOverrides (update existing link or insert new link)
    for (const dov of missionDef?.doorOverrides || []) {
      if (!dov || !dov.from || !dov.to) continue;
      const existing = links.find(
        (l) =>
          (l.from === dov.from && l.to === dov.to) ||
          (l.from === dov.to && l.to === dov.from)
      );
      const nextType = dov.type || existing?.type || "DOOR";
      const defaultOpen = nextType === "OPEN";
      if (existing) {
        existing.type = nextType;
        if (dov.isOpen !== undefined) existing.isOpen = Boolean(dov.isOpen);
        else if (dov.type && dov.type !== "OPEN") existing.isOpen = false;
        if (dov.hasBeenOpened !== undefined) existing.hasBeenOpened = Boolean(dov.hasBeenOpened);
        if (dov.lockColor !== undefined) existing.lockColor = dov.lockColor;
        if (dov.linkedDoorGroupId !== undefined) existing.linkedDoorGroupId = dov.linkedDoorGroupId;
        if (dov.targetBuildingId !== undefined) {
          existing.targetBuildingId = dov.targetBuildingId;
        } else if (nextType === "DOOR" && !existing.targetBuildingId) {
          existing.targetBuildingId =
            zones[existing.from]?.buildingId || zones[existing.to]?.buildingId || null;
        }
      } else if (zones[dov.from] && zones[dov.to]) {
        const targetBuildingId =
          dov.targetBuildingId !== undefined
            ? dov.targetBuildingId
            : nextType === "DOOR"
              ? zones[dov.from]?.buildingId || zones[dov.to]?.buildingId || null
              : null;
        addLink({
          from: dov.from,
          to: dov.to,
          type: nextType,
          isOpen: dov.isOpen !== undefined ? Boolean(dov.isOpen) : defaultOpen,
          hasBeenOpened: Boolean(dov.hasBeenOpened),
          targetBuildingId,
          lockColor: dov.lockColor || null,
          linkedDoorGroupId: dov.linkedDoorGroupId || null,
        });
      }
    }

    const cols = layoutList.length > 0 ? maxCol + 1 : 0;
    const rows = layoutList.length > 0 ? maxRow + 1 : 0;

    return {
      boardTiles,
      zones,
      links,
      worldBounds: {
        width: cols * S,
        height: rows * S,
        cols,
        rows,
        tileSize: S,
      },
    };
  }
}
