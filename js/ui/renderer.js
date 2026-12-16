/**
 * js/ui/renderer.js
 * Pure HTML5 Canvas Greybox & NB3 Asset-Ready Renderer.
 * Strictly zero rule calculation: only reads engine state, GAME_DATA, and assetManifest to draw.
 */

const FALLBACK_ASSET_MANIFEST = {
  tiles: {
    "1B": "assets/board/Dalle A Recto.JPG",
    "3B": "assets/board/Dalle A Verso.JPG",
    "3C": "assets/board/Dalle B Recto.JPG",
    "1C": "assets/board/Dalle B Verso.JPG",
    "6B": "assets/board/Dalle C Recto.JPG",
    "2B": "assets/board/Dalle C Verso.JPG",
    "6C": "assets/board/Dalle D Recto.JPG",
    "2C": "assets/board/Dalle D Verso.JPG",
    "4B": "assets/board/Dalle E Recto.JPG",
    "5B": "assets/board/Dalle E Verso.JPG",
    "4C": "assets/board/Dalle F Recto.JPG",
    "5F": "assets/board/Dalle F Verso.JPG",
    "5D": "assets/board/Dalle G Recto.JPG",
    "4D": "assets/board/Dalle G Verso.JPG",
    "4E": "assets/board/Dalle H Recto.JPG",
    "5E": "assets/board/Dalle H Verso.JPG",
    "7B": "assets/board/Dalle I Recto.JPG",
    "5C": "assets/board/Dalle I Verso.JPG",
  },
  tokens: {
    door_closed_red: "assets/board/closed door token red.jpg",
    door_closed_blue: "assets/board/closed door token blue.jpg",
    door_closed_green: "assets/board/closed door token Green.jpg",
    door_open_red: "assets/board/open door token Red.jpg",
    door_open_blue: "assets/board/open door token blue.JPG",
    door_open_green: "assets/board/open door token green.JPG",
    objective_red: "assets/board/objective token red.JPG",
    objective_blue: "assets/board/objective token blue.jpg",
    objective_green: "assets/board/objective token green.JPG",
    noise: "assets/board/Noise Token.png",
    police_car: "assets/board/police car token.jpg",
    sports_car: "assets/board/pimp mobile token.jpg",
    spawn_blue: "assets/board/spawn token blue.jpg",
    start: "assets/board/start token.jpg",
    exit: "assets/board/exit token.jpg",
    guillotine: "assets/board/guillotine.png",
  },
};

const COLOR_HEX_MAP = {
  RED: "#ef4444",
  BLUE: "#3b82f6",
  GREEN: "#22c55e",
};

function normalizeColorKey(color) {
  const c = String(color || "RED").toLowerCase();
  if (c === "blue" || c === "green" || c === "red") return c;
  return "red";
}

function getVehiclesArray(state) {
  if (!state?.vehicles) return [];
  return Array.isArray(state.vehicles) ? state.vehicles : Object.values(state.vehicles);
}

export class TacticalRenderer {
  constructor(canvas, gameData, assetManifest = null, options = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d");
    this.gameData = gameData;
    this.spriteCache = new Map();
    this.onAssetLoad = options.onAssetLoad || null;
    this.assetManifest = this._mergeManifest(assetManifest);
    this.visualMode =
      options.visualMode || (this.assetManifest ? "ASSETS" : "GREYBOX");
    this._preloadScheduled = false;
    if (this.visualMode === "ASSETS") {
      this.preloadTokens();
    }
  }

  _mergeManifest(manifest) {
    if (!manifest) return FALLBACK_ASSET_MANIFEST;
    return {
      tiles: { ...FALLBACK_ASSET_MANIFEST.tiles, ...(manifest.tiles || {}) },
      tokens: { ...FALLBACK_ASSET_MANIFEST.tokens, ...(manifest.tokens || {}) },
    };
  }

  setAssetManifest(manifest) {
    this.assetManifest = this._mergeManifest(manifest);
    if (this.visualMode === "ASSETS") {
      this.preloadTokens();
    }
  }

  setVisualMode(mode) {
    this.visualMode = mode === "GREYBOX" ? "GREYBOX" : "ASSETS";
    if (this.visualMode === "ASSETS") {
      this.preloadTokens();
    }
  }

  toggleVisualMode() {
    this.setVisualMode(this.visualMode === "ASSETS" ? "GREYBOX" : "ASSETS");
    return this.visualMode;
  }

  isAssetsMode() {
    return this.visualMode === "ASSETS" && Boolean(this.assetManifest);
  }

  preloadTokens() {
    if (this._preloadScheduled || typeof Image === "undefined") return;
    this._preloadScheduled = true;
    const tokens = this.assetManifest?.tokens || {};
    for (const src of Object.values(tokens)) {
      if (src) this.getSprite(src);
    }
  }

  getSprite(src) {
    if (!src || typeof Image === "undefined") return null;
    if (this.spriteCache.has(src)) return this.spriteCache.get(src);
    const img = new Image();
    img.onload = () => {
      if (typeof this.onAssetLoad === "function") {
        this.onAssetLoad();
      }
    };
    img.onerror = () => {
      img._failed = true;
    };
    img.src = encodeURI(src);
    this.spriteCache.set(src, img);
    return img;
  }

  _getLoadedSprite(src) {
    const img = this.getSprite(src);
    if (img && !img._failed && img.complete && img.naturalWidth > 0) {
      return img;
    }
    return null;
  }

  _getTokenSprite(tokenKey) {
    const src = this.assetManifest?.tokens?.[tokenKey];
    if (!src) return null;
    return this._getLoadedSprite(src);
  }

  hitTestZone(canvasX, canvasY, state) {
    for (const [zId, zone] of Object.entries(state.zones)) {
      const { x, y, w, h } = zone.layout;
      if (canvasX >= x && canvasX <= x + w && canvasY >= y && canvasY <= y + h) {
        return zId;
      }
    }
    return null;
  }

  render(state, uiState = {}) {
    const ctx = this.ctx;
    const { width, height } = this.canvas;
    const useAssets = this.isAssetsMode();
    const hasBoardTiles = useAssets && Array.isArray(state.boardTiles) && state.boardTiles.length > 0;

    ctx.clearRect(0, 0, width, height);

    // 0. Background tactical grid
    ctx.fillStyle = "#0b1120";
    ctx.fillRect(0, 0, width, height);
    ctx.strokeStyle = "rgba(51, 65, 85, 0.25)";
    ctx.lineWidth = 1;
    for (let gx = 0; gx < width; gx += 40) {
      ctx.beginPath();
      ctx.moveTo(gx, 0);
      ctx.lineTo(gx, height);
      ctx.stroke();
    }
    for (let gy = 0; gy < height; gy += 40) {
      ctx.beginPath();
      ctx.moveTo(0, gy);
      ctx.lineTo(width, gy);
      ctx.stroke();
    }

    // 0.5 Board Tiles Layer (ASSETS mode only)
    if (hasBoardTiles) {
      this._drawBoardTiles(ctx, state.boardTiles);
    }

    // 1. Draw Links (lines first; door badges drawn after zones so they stay on top!)
    for (const link of state.links) {
      const zA = state.zones[link.from];
      const zB = state.zones[link.to];
      if (!zA || !zB) continue;
      const ax = zA.layout.x + zA.layout.w / 2;
      const ay = zA.layout.y + zA.layout.h / 2;
      const bx = zB.layout.x + zB.layout.w / 2;
      const by = zB.layout.y + zB.layout.h / 2;

      const isColorLocked = Boolean(link.lockColor && !link.colorUnlocked);
      ctx.save();
      ctx.beginPath();
      ctx.moveTo(ax, ay);
      ctx.lineTo(bx, by);
      if (link.isOpen) {
        ctx.strokeStyle = link.type === "DOOR" ? "#38bdf8" : "#64748b";
        ctx.lineWidth = 6;
        if (link.type === "DOOR") ctx.setLineDash([8, 5]);
      } else if (isColorLocked) {
        ctx.strokeStyle = COLOR_HEX_MAP[String(link.lockColor).toUpperCase()] || "#f59e0b";
        ctx.lineWidth = 6;
      } else {
        ctx.strokeStyle = "#f59e0b";
        ctx.lineWidth = 6;
      }
      ctx.stroke();
      ctx.restore();
    }

    // 2. Draw Zones
    const highlightZones = new Set(uiState.highlightZoneIds || []);
    const allVehicles = getVehiclesArray(state);

    for (const [zId, zone] of Object.entries(state.zones)) {
      const { x, y, w, h } = zone.layout;
      const isHighlighted = highlightZones.has(zId);

      ctx.save();
      if (hasBoardTiles) {
        if (zone.isExit) {
          ctx.fillStyle = "rgba(6, 78, 59, 0.56)";
        } else if (zone.isZombieExit) {
          ctx.fillStyle = "rgba(127, 29, 29, 0.52)";
        } else {
          ctx.fillStyle =
            zone.type === "INDOOR"
              ? "rgba(30, 41, 59, 0.62)"
              : "rgba(15, 23, 42, 0.44)";
        }
      } else {
        if (zone.isExit) {
          ctx.fillStyle = "#064e3b";
        } else if (zone.isZombieExit) {
          ctx.fillStyle = "#3b1118";
        } else {
          ctx.fillStyle = zone.type === "INDOOR" ? "#1e293b" : "#131c31";
        }
      }
      ctx.fillRect(x, y, w, h);

      // Highlight glow fill for targetable zones
      if (isHighlighted) {
        ctx.fillStyle = "rgba(245, 158, 11, 0.16)";
        ctx.fillRect(x, y, w, h);
      }

      ctx.lineWidth = isHighlighted ? 3 : 2;
      ctx.strokeStyle = isHighlighted
        ? "#f59e0b"
        : zone.isExit
        ? "#10b981"
        : zone.isZombieExit
        ? "#f43f5e"
        : zone.spawnPoint && zone.spawnActive !== false
        ? "#ef4444"
        : "#475569";
      ctx.strokeRect(x, y, w, h);

      // Subtle top header scrim in ASSETS mode for crisp text readability
      if (hasBoardTiles) {
        ctx.fillStyle = "rgba(9, 14, 26, 0.65)";
        ctx.fillRect(x + 1, y + 1, w - 2, 34);
      }

      // Zone Header
      ctx.fillStyle = "#f8fafc";
      ctx.font = "bold 12px sans-serif";
      ctx.textAlign = "left";
      ctx.textBaseline = "top";
      ctx.fillText(zone.name, x + 8, y + 6);

      // Sub-badges (INDOOR/OUTDOOR, SPAWN, EXIT, START, MANHOLE, ZOMBIE_EXIT, VEHICLE)
      const badges = [];
      badges.push(zone.type === "INDOOR" ? "室內" : "室外");
      if (zone.isStart) badges.push("起點");
      if (zone.isExit) badges.push("撤離點");
      if (zone.isZombieExit) badges.push("喪屍逃離口");
      if (zone.spawnPoint) {
        if (zone.spawnActive === false) {
          badges.push(`刷怪點(鎖:${zone.spawnPointColor || "色"})`);
        } else if (zone.destructible) {
          badges.push("可摧毀刷怪點");
        } else {
          badges.push("刷怪點");
        }
      } else if (zone.spawnDestroyed) {
        badges.push("刷怪點已毀");
      }
      if (zone.hasManhole) badges.push("下水道");
      if (zone.tags?.includes("NO_SEARCH")) badges.push("不可搜");
      if (zone.tags?.includes("SEARCHABLE_VEHICLE")) {
        badges.push(zone.searchExhausted ? "警車(耗盡)" : "警車可搜");
      }

      ctx.fillStyle = "#cbd5e1";
      ctx.font = "10px sans-serif";
      ctx.fillText(badges.join(" · "), x + 8, y + 21);

      // Top-right token strip: Noise + Spawn + Start + Exit
      const noise = uiState.zoneNoiseMap?.[zId] ?? 0;
      let rightCursorX = x + w - 8;

      // Noise badge / token
      if (useAssets && noise > 0) {
        const noiseImg = this._getTokenSprite("noise");
        if (noiseImg) {
          const size = 20;
          ctx.imageSmoothingEnabled = false;
          ctx.drawImage(noiseImg, rightCursorX - size, y + 4, size, size);
          // Count pill on corner
          ctx.fillStyle = "#0f172a";
          ctx.beginPath();
          ctx.arc(rightCursorX - 2, y + 22, 7, 0, Math.PI * 2);
          ctx.fill();
          ctx.fillStyle = "#fbbf24";
          ctx.font = "bold 9px sans-serif";
          ctx.textAlign = "center";
          ctx.textBaseline = "middle";
          ctx.fillText(String(noise), rightCursorX - 2, y + 22);
          rightCursorX -= size + 6;
        } else {
          ctx.fillStyle = "#fbbf24";
          ctx.font = "bold 11px sans-serif";
          ctx.textAlign = "right";
          ctx.textBaseline = "top";
          ctx.fillText(`🔊${noise}`, rightCursorX, y + 6);
          rightCursorX -= 32;
        }
      } else {
        ctx.fillStyle = noise > 0 ? "#fbbf24" : "#64748b";
        ctx.font = "bold 11px sans-serif";
        ctx.textAlign = "right";
        ctx.textBaseline = "top";
        ctx.fillText(`🔊${noise}`, rightCursorX, y + 6);
        rightCursorX -= 32;
      }

      // Active spawn point token
      if (useAssets && zone.spawnPoint && zone.spawnActive !== false) {
        const spawnImg = this._getTokenSprite("spawn_blue");
        if (spawnImg) {
          const size = 20;
          ctx.imageSmoothingEnabled = false;
          ctx.drawImage(spawnImg, rightCursorX - size, y + 4, size, size);
          ctx.strokeStyle = zone.destructible ? "#facc15" : "#ef4444";
          ctx.lineWidth = 1.5;
          ctx.strokeRect(rightCursorX - size, y + 4, size, size);
          rightCursorX -= size + 4;
        }
      }

      // Exit token
      if (useAssets && zone.isExit) {
        const exitImg = this._getTokenSprite("exit");
        if (exitImg) {
          const size = 20;
          ctx.imageSmoothingEnabled = false;
          ctx.drawImage(exitImg, rightCursorX - size, y + 4, size, size);
          rightCursorX -= size + 4;
        }
      }

      // Start token
      if (useAssets && zone.isStart) {
        const startImg = this._getTokenSprite("start");
        if (startImg) {
          const size = 20;
          ctx.imageSmoothingEnabled = false;
          ctx.drawImage(startImg, rightCursorX - size, y + 4, size, size);
          rightCursorX -= size + 4;
        }
      }

      // Objectives (bottom-left)
      if (zone.objectives && zone.objectives.length > 0) {
        this._drawZoneObjectives(ctx, zone, useAssets);
      }

      // Vehicles (bottom-right)
      const zoneVehicles = allVehicles.filter((v) => v.zoneId === zId);
      if (zoneVehicles.length > 0) {
        this._drawZoneVehicles(ctx, zone, zoneVehicles, useAssets);
      }

      // Draw Survivors in zone (upper-middle row)
      const zoneSurvivors = Object.values(state.survivors).filter(
        (s) => s.alive && s.zoneId === zId
      );
      zoneSurvivors.forEach((surv, idx) => {
        const sx = x + 26 + (idx % 4) * 38;
        const sy = y + 58 + Math.floor(idx / 4) * 34;
        const apText = surv.inVehicleId
          ? `🚗AP:${surv.resources.ap}`
          : `AP:${surv.resources.ap}`;
        this.drawEntity(ctx, surv.visual, sx, sy, 13, {
          isActive: surv.id === state.activeSurvivorId,
          isInspected:
            surv.id === state.inspectedSurvivorId &&
            surv.id !== state.activeSurvivorId,
          subText: apText,
        });
      });

      // Draw Enemies in zone (lower-middle row)
      const zoneEnemies = state.enemies.filter((e) => e.zoneId === zId);
      zoneEnemies.forEach((enemy, idx) => {
        const def = this.gameData.enemies[enemy.enemyId];
        if (!def) return;
        const phase = def.phases[enemy.phaseIndex] || def.phases[0];
        const ex = x + 24 + (idx % 5) * 32;
        const ey = y + 98 + Math.floor(idx / 5) * 24;
        this.drawEntity(ctx, def.visual, ex, ey, 10, {
          subText: `T${phase.toughness}`,
          isNew: enemy.isNewSpawn,
        });
      });

      ctx.restore();
    }

    // 3. Draw Door/Gate tokens on top of zone borders so they are never obscured
    for (const link of state.links) {
      if (link.type !== "DOOR" && link.type !== "GATE") continue;
      const zA = state.zones[link.from];
      const zB = state.zones[link.to];
      if (!zA || !zB) continue;
      const ax = zA.layout.x + zA.layout.w / 2;
      const ay = zA.layout.y + zA.layout.h / 2;
      const bx = zB.layout.x + zB.layout.w / 2;
      const by = zB.layout.y + zB.layout.h / 2;
      const mx = (ax + bx) / 2;
      const my = (ay + by) / 2;
      this._drawDoorToken(ctx, link, mx, my, useAssets);
    }
  }

  _drawBoardTiles(ctx, boardTiles) {
    ctx.save();
    ctx.imageSmoothingEnabled = false;
    for (const tile of boardTiles) {
      const src = this.assetManifest?.tiles?.[tile.tileCode];
      const img = this._getLoadedSprite(src);
      if (!img) continue;
      const { x, y, w, h } = tile;
      const rot = ((tile.rotation || 0) * Math.PI) / 180;

      ctx.save();
      ctx.globalAlpha = 0.48;
      if (rot !== 0) {
        ctx.translate(x + w / 2, y + h / 2);
        ctx.rotate(rot);
        ctx.drawImage(img, -w / 2, -h / 2, w, h);
      } else {
        ctx.drawImage(img, x, y, w, h);
      }
      ctx.restore();
    }
    ctx.restore();
  }

  _drawDoorToken(ctx, link, mx, my, useAssets) {
    const colorKey = normalizeColorKey(link.lockColor);
    const isColorLocked = Boolean(link.lockColor && !link.colorUnlocked);
    const tokenKey = `door_${link.isOpen ? "open" : "closed"}_${colorKey}`;

    ctx.save();
    if (useAssets) {
      const img = this._getTokenSprite(tokenKey);
      if (img) {
        const size = 26;
        ctx.imageSmoothingEnabled = false;
        ctx.drawImage(img, mx - size / 2, my - size / 2, size, size);
        ctx.strokeStyle = isColorLocked
          ? COLOR_HEX_MAP[String(link.lockColor).toUpperCase()] || "#f59e0b"
          : link.isOpen
          ? "#38bdf8"
          : "#f8fafc";
        ctx.lineWidth = isColorLocked ? 2.5 : 1.5;
        ctx.strokeRect(mx - size / 2, my - size / 2, size, size);

        if (isColorLocked) {
          ctx.fillStyle = "#0f172a";
          ctx.beginPath();
          ctx.arc(mx + 10, my - 10, 7, 0, Math.PI * 2);
          ctx.fill();
          ctx.font = "9px sans-serif";
          ctx.textAlign = "center";
          ctx.textBaseline = "middle";
          ctx.fillText("🔒", mx + 10, my - 10);
        }
        if (link.linkedDoorGroupId) {
          ctx.fillStyle = "#facc15";
          ctx.font = "bold 9px sans-serif";
          ctx.textAlign = "center";
          ctx.textBaseline = "middle";
          ctx.fillText("⚡", mx - 11, my - 10);
        }
        ctx.restore();
        return;
      }
    }

    // Greybox / fallback door badge
    ctx.fillStyle = isColorLocked
      ? COLOR_HEX_MAP[String(link.lockColor).toUpperCase()] || "#b45309"
      : link.isOpen
      ? "#0ea5e9"
      : "#b45309";
    ctx.beginPath();
    ctx.arc(mx, my, 13, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = "#f8fafc";
    ctx.lineWidth = 1.5;
    ctx.stroke();
    ctx.fillStyle = "#fff";
    ctx.font = "bold 11px sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(link.isOpen ? "開" : isColorLocked ? "🔒" : "鎖", mx, my);
    ctx.restore();
  }

  _drawZoneObjectives(ctx, zone, useAssets) {
    const { x, y, h } = zone.layout;
    let cursorX = x + 8;
    const baseY = y + h - 22;

    if (useAssets) {
      for (const obj of zone.objectives) {
        const colorKey = normalizeColorKey(obj.color);
        const img = this._getTokenSprite(`objective_${colorKey}`);
        if (img) {
          const size = 18;
          ctx.imageSmoothingEnabled = false;
          ctx.drawImage(img, cursorX, baseY, size, size);
          ctx.strokeStyle = "#f8fafc";
          ctx.lineWidth = 1;
          ctx.strokeRect(cursorX, baseY, size, size);
          cursorX += size + 4;
        }
      }
      ctx.fillStyle = "#e0f2fe";
      ctx.font = "bold 10px sans-serif";
      ctx.textAlign = "left";
      ctx.textBaseline = "middle";
      ctx.fillText(
        zone.objectives.map((o) => o.name).join(", "),
        cursorX,
        baseY + 9
      );
      return;
    }

    ctx.fillStyle = "#38bdf8";
    ctx.font = "bold 11px sans-serif";
    ctx.textAlign = "left";
    ctx.textBaseline = "top";
    ctx.fillText(
      `🎯 ${zone.objectives.map((o) => o.name).join(", ")}`,
      x + 8,
      y + h - 18
    );
  }

  _drawZoneVehicles(ctx, zone, zoneVehicles, useAssets) {
    const { x, y, w, h } = zone.layout;
    const cardW = 46;
    const cardH = 26;

    zoneVehicles.forEach((v, idx) => {
      const vx = x + w - 8 - cardW - idx * (cardW + 6);
      const vy = y + h - cardH - 6;
      const passengersCount = (v.passengers || []).length;
      const cargoCount = (v.cargoItems || []).length;
      const tokenKey = v.type === "SPORTS_CAR" ? "sports_car" : "police_car";

      ctx.save();
      if (useAssets) {
        const img = this._getTokenSprite(tokenKey);
        if (img) {
          ctx.imageSmoothingEnabled = false;
          ctx.drawImage(img, vx, vy, cardW, cardH);
          ctx.strokeStyle = passengersCount > 0 ? "#f59e0b" : "#94a3b8";
          ctx.lineWidth = passengersCount > 0 ? 2 : 1.2;
          ctx.strokeRect(vx, vy, cardW, cardH);
        } else {
          this._drawVehicleFallbackRect(ctx, v, vx, vy, cardW, cardH, passengersCount);
        }
      } else {
        this._drawVehicleFallbackRect(ctx, v, vx, vy, cardW, cardH, passengersCount);
      }

      // Badges overlay (passenger count & cargo count)
      const badgeParts = [`👤${passengersCount}`];
      if (v.cargoCapacity > 0 || cargoCount > 0) {
        badgeParts.push(`📦${cargoCount}/${v.cargoCapacity || 0}`);
      }
      const badgeText = badgeParts.join(" ");
      ctx.fillStyle = "rgba(15, 23, 42, 0.86)";
      ctx.fillRect(vx - 2, vy - 12, cardW + 4, 12);
      ctx.fillStyle = "#fde68a";
      ctx.font = "bold 9px sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(badgeText, vx + cardW / 2, vy - 6);
      ctx.restore();
    });
  }

  _drawVehicleFallbackRect(ctx, v, vx, vy, cardW, cardH, passengersCount) {
    ctx.fillStyle = v.type === "SPORTS_CAR" ? "#7c3aed" : "#1d4ed8";
    ctx.fillRect(vx, vy, cardW, cardH);
    ctx.strokeStyle = passengersCount > 0 ? "#f59e0b" : "#e2e8f0";
    ctx.lineWidth = passengersCount > 0 ? 2 : 1.2;
    ctx.strokeRect(vx, vy, cardW, cardH);
    ctx.fillStyle = "#f8fafc";
    ctx.font = "bold 9px sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(v.type === "SPORTS_CAR" ? "跑車" : "警車", vx + cardW / 2, vy + cardH / 2);
  }

  drawEntity(ctx, visual, cx, cy, radius, opts = {}) {
    ctx.save();

    // NB3 Asset-Ready Contract: Sprite Sheet branch with imageSmoothingEnabled = false
    if (visual?.sprite_sheet) {
      const img = this._getLoadedSprite(visual.sprite_sheet);
      if (img) {
        ctx.imageSmoothingEnabled = false;
        const [fw, fh] = visual.frame_size || [64, 64];
        ctx.drawImage(img, 0, 0, fw, fh, cx - radius, cy - radius, radius * 2, radius * 2);
      }
    } else {
      ctx.fillStyle = visual?.color || "#cbd5e1";
      const shape = visual?.shape || "CIRCLE";
      ctx.beginPath();
      if (shape === "CIRCLE") {
        ctx.arc(cx, cy, radius, 0, Math.PI * 2);
      } else if (shape === "SQUARE") {
        ctx.rect(cx - radius, cy - radius, radius * 2, radius * 2);
      } else if (shape === "TRIANGLE") {
        ctx.moveTo(cx, cy - radius);
        ctx.lineTo(cx + radius, cy + radius);
        ctx.lineTo(cx - radius, cy + radius);
        ctx.closePath();
      } else if (shape === "HEXAGON" || shape === "OCTAGON") {
        const sides = shape === "HEXAGON" ? 6 : 8;
        for (let i = 0; i < sides; i++) {
          const angle = (Math.PI * 2 * i) / sides - Math.PI / 2;
          const px = cx + Math.cos(angle) * radius;
          const py = cy + Math.sin(angle) * radius;
          if (i === 0) ctx.moveTo(px, py);
          else ctx.lineTo(px, py);
        }
        ctx.closePath();
      } else {
        ctx.arc(cx, cy, radius, 0, Math.PI * 2);
      }
      ctx.fill();
      ctx.strokeStyle = "#0f172a";
      ctx.lineWidth = 1.5;
      ctx.stroke();
    }

    // Dual-pointer rings
    if (opts.isActive) {
      ctx.beginPath();
      ctx.arc(cx, cy, radius + 4, 0, Math.PI * 2);
      ctx.strokeStyle = "#f59e0b";
      ctx.lineWidth = 2.5;
      ctx.stroke();
    } else if (opts.isInspected) {
      ctx.beginPath();
      ctx.setLineDash([4, 3]);
      ctx.arc(cx, cy, radius + 4, 0, Math.PI * 2);
      ctx.strokeStyle = "#22d3ee";
      ctx.lineWidth = 2.5;
      ctx.stroke();
      ctx.setLineDash([]);
    }

    // Center label
    ctx.fillStyle = "#0f172a";
    ctx.font = "bold 9px sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    const shortLabel = (visual?.label || "?").slice(0, 2);
    ctx.fillText(shortLabel, cx, cy);

    // Sub-stat text
    if (opts.subText) {
      ctx.fillStyle = "#e2e8f0";
      ctx.font = "bold 9px sans-serif";
      ctx.fillText(opts.subText, cx, cy + radius + 8);
    }

    // NEW spawn badge
    if (opts.isNew) {
      ctx.fillStyle = "#38bdf8";
      ctx.fillRect(cx + radius - 6, cy - radius - 6, 22, 11);
      ctx.fillStyle = "#0f172a";
      ctx.font = "bold 8px sans-serif";
      ctx.fillText("NEW", cx + radius + 5, cy - radius);
    }

    ctx.restore();
  }
}
