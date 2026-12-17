/**
 * js/ui/renderer.js
 * Zero-Dependency 2.5D Tilted Tabletop Renderer.
 * Strictly zero rule calculation: only reads engine state, GAME_DATA, and assetManifest to draw.
 */

import {
  pointInPolygon,
  computeHordeScatterPositions,
} from "../core/tile_assembler.js";

const FALLBACK_ASSET_MANIFEST = {
  tiles: {
    "1B": "assets/board/tile_1b.jpg",
    "3B": "assets/board/tile_3b.jpg",
    "3C": "assets/board/tile_3c.jpg",
    "1C": "assets/board/tile_1c.jpg",
    "6B": "assets/board/tile_6b.jpg",
    "2B": "assets/board/tile_2b.jpg",
    "6C": "assets/board/tile_6c.jpg",
    "2C": "assets/board/tile_2c.jpg",
    "4B": "assets/board/tile_4b.jpg",
    "5B": "assets/board/tile_5b.jpg",
    "4C": "assets/board/tile_4c.jpg",
    "5F": "assets/board/tile_5f.jpg",
    "5D": "assets/board/tile_5d.jpg",
    "4D": "assets/board/tile_4d.jpg",
    "4E": "assets/board/tile_4e.jpg",
    "5E": "assets/board/tile_5e.jpg",
    "7B": "assets/board/tile_7b.jpg",
    "5C": "assets/board/tile_5c.jpg",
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

const PORT_COLOR_MAP = {
  STREET: "#38bdf8",
  BUILDING_OPEN: "#facc15",
  WALL: "#f43f5e",
};

const MIN_ZOOM = 0.45;
const MAX_ZOOM = 2.6;
const PERSP_DIST = 3600;

function clamp(val, min, max) {
  return Math.max(min, Math.min(max, val));
}

function normalizeColorKey(color) {
  const c = String(color || "RED").toLowerCase();
  if (c === "blue" || c === "green" || c === "red") return c;
  return "red";
}

function getVehiclesArray(state) {
  if (!state?.vehicles) return [];
  return Array.isArray(state.vehicles)
    ? state.vehicles
    : Object.values(state.vehicles);
}

function rectToPoly(layout) {
  if (!layout) return [[0, 0], [100, 0], [100, 100], [0, 100]];
  const { x, y, w, h } = layout;
  return [
    [x, y],
    [x + w, y],
    [x + w, y + h],
    [x, y + h],
  ];
}

function getZonePolygon(zone) {
  if (Array.isArray(zone?.polygon) && zone.polygon.length >= 3) {
    return zone.polygon;
  }
  return rectToPoly(zone?.layout);
}

function getZoneCenter(zone) {
  if (zone?.center && Number.isFinite(zone.center.x) && Number.isFinite(zone.center.y)) {
    return zone.center;
  }
  if (zone?.layout) {
    return {
      x: zone.layout.x + zone.layout.w / 2,
      y: zone.layout.y + zone.layout.h / 2,
    };
  }
  const poly = getZonePolygon(zone);
  let sx = 0;
  let sy = 0;
  for (const [px, py] of poly) {
    sx += px;
    sy += py;
  }
  return { x: sx / poly.length, y: sy / poly.length };
}

function rotateUnitLocal(lx, ly, rotation) {
  const r = ((rotation % 360) + 360) % 360;
  if (r === 90) return [1 - ly, lx];
  if (r === 180) return [1 - lx, 1 - ly];
  if (r === 270) return [ly, 1 - lx];
  return [lx, ly];
}

function drawRoundedRectPath(ctx, x, y, w, h, r) {
  const rad = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.lineTo(x + w - rad, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + rad);
  ctx.lineTo(x + w, y + h - rad);
  ctx.quadraticCurveTo(x + w, y + h, x + w - rad, y + h);
  ctx.lineTo(x + rad, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - rad);
  ctx.lineTo(x, y + rad);
  ctx.quadraticCurveTo(x, y, x + rad, y);
  ctx.closePath();
}

/**
 * Draw an affine-mapped textured triangle from (u0,v0),(u1,v1),(u2,v2) to (x0,y0),(x1,y1),(x2,y2).
 * Slightly expands the clip triangle by 0.6px from its centroid to eliminate hairline seams.
 */
function drawTexturedTriangle(ctx, img, x0, y0, x1, y1, x2, y2, u0, v0, u1, v1, u2, v2) {
  const du1 = u1 - u0;
  const dv1 = v1 - v0;
  const du2 = u2 - u0;
  const dv2 = v2 - v0;
  const det = du1 * dv2 - dv1 * du2;
  if (Math.abs(det) < 1e-6) return;

  const dx1 = x1 - x0;
  const dy1 = y1 - y0;
  const dx2 = x2 - x0;
  const dy2 = y2 - y0;

  const a = (dx1 * dv2 - dx2 * dv1) / det;
  const b = (dy1 * dv2 - dy2 * dv1) / det;
  const c = (dx2 * du1 - dx1 * du2) / det;
  const d = (dy2 * du1 - dy1 * du2) / det;
  const e = x0 - a * u0 - c * v0;
  const f = y0 - b * u0 - d * v0;

  // Tiny outward expansion to prevent anti-aliased seams between adjacent triangles
  const cx = (x0 + x1 + x2) / 3;
  const cy = (y0 + y1 + y2) / 3;
  const expand = (px, py) => {
    const vx = px - cx;
    const vy = py - cy;
    const len = Math.hypot(vx, vy) || 1;
    return [px + (vx / len) * 0.65, py + (vy / len) * 0.65];
  };
  const [ex0, ey0] = expand(x0, y0);
  const [ex1, ey1] = expand(x1, y1);
  const [ex2, ey2] = expand(x2, y2);

  ctx.save();
  ctx.beginPath();
  ctx.moveTo(ex0, ey0);
  ctx.lineTo(ex1, ey1);
  ctx.lineTo(ex2, ey2);
  ctx.closePath();
  ctx.clip();
  ctx.transform(a, b, c, d, e, f);
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(img, 0, 0);
  ctx.restore();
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

    // 2.5D Tabletop Camera State
    this.camera = {
      panX: 0,
      panY: 0,
      zoom: 1,
      cameraYaw: 0,
      tiltAngle: 38,
      calibrationMode: false,
    };

    this.boardCenter = { x: 420, y: 270 };
    this.perspDist = PERSP_DIST;
    this.viewportWidth = canvas.clientWidth || 1280;
    this.viewportHeight = canvas.clientHeight || 800;
    this.dpr = typeof window !== "undefined" ? Math.min(window.devicePixelRatio || 1, 2) : 1;

    // Screen-space survivor billboard hitboxes from the most recent render()
    this._lastSurvivorAnchors = [];

    if (this.visualMode === "ASSETS") {
      this.preloadTokens();
    }
    this.resize();
  }

  resize() {
    if (typeof window === "undefined" || !this.canvas) return;
    const w = Math.max(320, window.innerWidth || this.canvas.clientWidth || 1280);
    const h = Math.max(240, window.innerHeight || this.canvas.clientHeight || 800);
    this.dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.viewportWidth = w;
    this.viewportHeight = h;

    const targetW = Math.round(w * this.dpr);
    const targetH = Math.round(h * this.dpr);
    if (this.canvas.width !== targetW || this.canvas.height !== targetH) {
      this.canvas.width = targetW;
      this.canvas.height = targetH;
    }
    this.canvas.style.width = `${w}px`;
    this.canvas.style.height = `${h}px`;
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

  toggleCalibrationMode() {
    this.camera.calibrationMode = !this.camera.calibrationMode;
    return this.camera.calibrationMode;
  }

  rotateCamera(deltaDeg = 90) {
    this.camera.cameraYaw = ((this.camera.cameraYaw + deltaDeg) % 360 + 360) % 360;
    return this.camera.cameraYaw;
  }

  setZoom(newZoom, pivotScreenX = null, pivotScreenY = null) {
    const clamped = clamp(newZoom, MIN_ZOOM, MAX_ZOOM);
    if (pivotScreenX != null && pivotScreenY != null) {
      const worldBefore = this.screenToWorld(pivotScreenX, pivotScreenY);
      this.camera.zoom = clamped;
      const screenAfter = this.worldToScreen(worldBefore.x, worldBefore.y);
      this.camera.panX += pivotScreenX - screenAfter.x;
      this.camera.panY += pivotScreenY - screenAfter.y;
    } else {
      this.camera.zoom = clamped;
    }
    return this.camera.zoom;
  }

  panBy(dx, dy) {
    this.camera.panX += dx;
    this.camera.panY += dy;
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

  _computeWorldBounds(state) {
    if (
      state?.worldBounds &&
      Number.isFinite(state.worldBounds.width) &&
      Number.isFinite(state.worldBounds.height) &&
      state.worldBounds.width > 0 &&
      state.worldBounds.height > 0
    ) {
      return {
        minX: 0,
        minY: 0,
        maxX: state.worldBounds.width,
        maxY: state.worldBounds.height,
      };
    }

    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;

    if (Array.isArray(state?.boardTiles) && state.boardTiles.length > 0) {
      for (const t of state.boardTiles) {
        minX = Math.min(minX, t.x);
        minY = Math.min(minY, t.y);
        maxX = Math.max(maxX, t.x + t.w);
        maxY = Math.max(maxY, t.y + t.h);
      }
    }

    if (!Number.isFinite(minX) && state?.zones) {
      for (const zone of Object.values(state.zones)) {
        const poly = getZonePolygon(zone);
        for (const [px, py] of poly) {
          minX = Math.min(minX, px);
          minY = Math.min(minY, py);
          maxX = Math.max(maxX, px);
          maxY = Math.max(maxY, py);
        }
      }
    }

    if (!Number.isFinite(minX)) {
      return { minX: 0, minY: 0, maxX: 840, maxY: 540 };
    }
    return { minX, minY, maxX, maxY };
  }

  /**
   * Exact 2.5D Tilted Tabletop Projection: World (wx, wy) -> Screen (sx, sy)
   */
  worldToScreen(wx, wy) {
    const cx = this.boardCenter.x;
    const cy = this.boardCenter.y;
    const rad = (this.camera.cameraYaw * Math.PI) / 180;
    const cosY = Math.cos(rad);
    const sinY = Math.sin(rad);
    const tiltScale = Math.cos((this.camera.tiltAngle * Math.PI) / 180);
    const zoom = this.camera.zoom;

    const dx = wx - cx;
    const dy = wy - cy;
    const rx = dx * cosY - dy * sinY;
    const ry = dx * sinY + dy * cosY;

    const denom = Math.max(0.25, 1 - ry / this.perspDist);
    const p = 1 / denom;

    const sx = this.camera.panX + rx * zoom * p;
    const sy = this.camera.panY + ry * zoom * tiltScale * p;
    return { x: sx, y: sy, p, rx, ry };
  }

  /**
   * Exact mathematical inverse of worldToScreen(wx, wy)
   */
  screenToWorld(sx, sy) {
    const cx = this.boardCenter.x;
    const cy = this.boardCenter.y;
    const rad = (this.camera.cameraYaw * Math.PI) / 180;
    const cosY = Math.cos(rad);
    const sinY = Math.sin(rad);
    const tiltScale = Math.cos((this.camera.tiltAngle * Math.PI) / 180);
    const zoom = this.camera.zoom || 1;

    const u = (sy - this.camera.panY) / (zoom * tiltScale);
    const invDenom = 1 + u / this.perspDist;
    const safeInvDenom = Math.abs(invDenom) < 1e-4 ? 1e-4 : invDenom;
    const ry = u / safeInvDenom;
    const p = safeInvDenom;
    const rx = (sx - this.camera.panX) / (zoom * p);

    const dx = rx * cosY + ry * sinY;
    const dy = -rx * sinY + ry * cosY;

    return { x: dx + cx, y: dy + cy };
  }

  /**
   * Centers and scales any 2x2, 3x2, 3x3, or sandbox board cleanly inside the viewport
   * for both desktop (1280x800) and mobile landscape (844x390).
   */
  fitBoardToViewport(state) {
    this.resize();
    const bounds = this._computeWorldBounds(state);
    this.boardCenter = {
      x: (bounds.minX + bounds.maxX) / 2,
      y: (bounds.minY + bounds.maxY) / 2,
    };

    // Temporarily evaluate projection at zoom=1, pan=(0,0)
    const savedZoom = this.camera.zoom;
    const savedPanX = this.camera.panX;
    const savedPanY = this.camera.panY;
    this.camera.zoom = 1;
    this.camera.panX = 0;
    this.camera.panY = 0;

    const corners = [
      [bounds.minX, bounds.minY],
      [bounds.maxX, bounds.minY],
      [bounds.maxX, bounds.maxY],
      [bounds.minX, bounds.maxY],
    ].map(([wx, wy]) => this.worldToScreen(wx, wy));

    let minSx = Infinity;
    let maxSx = -Infinity;
    let minSy = Infinity;
    let maxSy = -Infinity;
    for (const c of corners) {
      minSx = Math.min(minSx, c.x);
      maxSx = Math.max(maxSx, c.x);
      minSy = Math.min(minSy, c.y);
      maxSy = Math.max(maxSy, c.y);
    }

    const projW = Math.max(1, maxSx - minSx);
    const projH = Math.max(1, maxSy - minSy);

    const isCompactHeight = this.viewportHeight < 500;
    const topPad = isCompactHeight ? 52 : 66;
    const bottomPad = isCompactHeight ? 56 : 74;
    const sidePad = isCompactHeight ? 24 : 36;

    const availW = Math.max(160, this.viewportWidth - sidePad * 2);
    const availH = Math.max(140, this.viewportHeight - topPad - bottomPad);

    const fitZoom = clamp(Math.min(availW / projW, availH / projH), MIN_ZOOM, MAX_ZOOM);
    this.camera.zoom = Number.isFinite(fitZoom) ? fitZoom : savedZoom;

    // Center the projected bounding box inside the safe area
    const midSx = ((minSx + maxSx) / 2) * this.camera.zoom;
    const midSy = ((minSy + maxSy) / 2) * this.camera.zoom;
    const targetCenterX = this.viewportWidth / 2;
    const targetCenterY = topPad + availH / 2;

    this.camera.panX = Number.isFinite(targetCenterX - midSx)
      ? targetCenterX - midSx
      : savedPanX;
    this.camera.panY = Number.isFinite(targetCenterY - midSy)
      ? targetCenterY - midSy
      : savedPanY;
  }

  /**
   * Hit-test a zone using exact screenToWorld + pointInPolygon (fallback to layout rect)
   */
  hitTestZone(screenX, screenY, state) {
    if (!state?.zones) return null;
    const { x: wx, y: wy } = this.screenToWorld(screenX, screenY);

    for (const [zId, zone] of Object.entries(state.zones)) {
      if (Array.isArray(zone.polygon) && zone.polygon.length >= 3) {
        if (pointInPolygon(wx, wy, zone.polygon)) {
          return zId;
        }
      } else if (zone.layout) {
        const { x, y, w, h } = zone.layout;
        if (wx >= x && wx <= x + w && wy >= y && wy <= y + h) {
          return zId;
        }
      }
    }
    return null;
  }

  /**
   * Hit-test alive survivor billboard anchors (front-most first)
   */
  hitTestSurvivor(screenX, screenY, state) {
    if (!state?.survivors || !this._lastSurvivorAnchors.length) return null;
    for (let i = this._lastSurvivorAnchors.length - 1; i >= 0; i--) {
      const a = this._lastSurvivorAnchors[i];
      const pad = 8;
      if (
        screenX >= a.left - pad &&
        screenX <= a.right + pad &&
        screenY >= a.top - pad &&
        screenY <= a.bottom + pad
      ) {
        return a.survivorId;
      }
      const dist = Math.hypot(screenX - a.sx, screenY - (a.sy - a.height * 0.45));
      if (dist <= Math.max(24, a.width * 0.7)) {
        return a.survivorId;
      }
    }
    return null;
  }

  /**
   * Get the latest screen anchor for a specific survivor (used to position Radial Menu)
   */
  getSurvivorScreenAnchor(survivorId) {
    const found = this._lastSurvivorAnchors.find((a) => a.survivorId === survivorId);
    if (found) return { x: found.sx, y: found.sy - found.height * 0.55 };
    return null;
  }

  render(state, uiState = {}) {
    if (!this.ctx || !state) return;
    const ctx = this.ctx;
    const w = this.viewportWidth;
    const h = this.viewportHeight;
    const useAssets = this.isAssetsMode();
    const hasBoardTiles =
      useAssets && Array.isArray(state.boardTiles) && state.boardTiles.length > 0;

    // Ensure boardCenter stays synced if state bounds changed
    const bounds = this._computeWorldBounds(state);
    this.boardCenter = {
      x: (bounds.minX + bounds.maxX) / 2,
      y: (bounds.minY + bounds.maxY) / 2,
    };

    ctx.save();
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    // 0. Deep tabletop felt / dark slate radial vignette background
    const bgGrad = ctx.createRadialGradient(
      w * 0.5,
      h * 0.45,
      40,
      w * 0.5,
      h * 0.5,
      Math.max(w, h) * 0.78
    );
    bgGrad.addColorStop(0, "#151f33");
    bgGrad.addColorStop(1, "#070b14");
    ctx.fillStyle = bgGrad;
    ctx.fillRect(0, 0, w, h);

    // Subtle tabletop ambient board drop-shadow
    this._drawBoardShadow(ctx, bounds);

    // 1. Render Real Board Tiles under 2.5D perspective transform
    if (hasBoardTiles) {
      this._drawBoardTiles25D(ctx, state.boardTiles);
    }

    // 2. Render Zones (minimal overlays in normal play, full geometry in Greybox)
    const highlightZones = new Set(uiState.highlightZoneIds || []);
    this._drawZones25D(ctx, state, highlightZones, hasBoardTiles, useAssets);

    // 3. Render Links & Doors
    this._drawLinksAndDoors25D(ctx, state, useAssets, hasBoardTiles);

    // 4. Render Micro-Icons (spawn, manhole, noise, objectives, vehicles)
    this._drawZoneMicroIcons25D(ctx, state, uiState, useAssets);

    // 5. Calibration Mode Overlay (cyan/magenta polygons, localId, edgePorts)
    if (this.camera.calibrationMode) {
      this._drawCalibrationOverlay(ctx, state);
    }

    // 6. Collect & Render Billboard Sprites (Survivors + Horde Ring Scatter Enemies)
    //    Sorted by projected sy ascending (Painter's Algorithm)
    this._drawBillboards25D(ctx, state);

    ctx.restore();
  }

  _drawBoardShadow(ctx, bounds) {
    const pad = 14;
    const pts = [
      this.worldToScreen(bounds.minX - pad, bounds.minY - pad),
      this.worldToScreen(bounds.maxX + pad, bounds.minY - pad),
      this.worldToScreen(bounds.maxX + pad, bounds.maxY + pad),
      this.worldToScreen(bounds.minX - pad, bounds.maxY + pad),
    ];
    ctx.save();
    ctx.beginPath();
    ctx.moveTo(pts[0].x, pts[0].y + 14);
    ctx.lineTo(pts[1].x, pts[1].y + 14);
    ctx.lineTo(pts[2].x, pts[2].y + 20);
    ctx.lineTo(pts[3].x, pts[3].y + 20);
    ctx.closePath();
    ctx.fillStyle = "rgba(2, 6, 23, 0.72)";
    ctx.fill();

    // Tabletop rim bevel
    ctx.beginPath();
    ctx.moveTo(pts[0].x, pts[0].y);
    ctx.lineTo(pts[1].x, pts[1].y);
    ctx.lineTo(pts[2].x, pts[2].y);
    ctx.lineTo(pts[3].x, pts[3].y);
    ctx.closePath();
    ctx.fillStyle = "#0b1220";
    ctx.fill();
    ctx.strokeStyle = "rgba(148, 163, 184, 0.25)";
    ctx.lineWidth = 2;
    ctx.stroke();
    ctx.restore();
  }

  _drawBoardTiles25D(ctx, boardTiles) {
    const SUBDIV = 3; // 3x3 quads = 18 triangles per tile -> smooth perspective with <2ms frame cost
    ctx.save();
    ctx.globalAlpha = 0.94;
    for (const tile of boardTiles) {
      const src = this.assetManifest?.tiles?.[tile.tileCode];
      const img = this._getLoadedSprite(src);
      if (!img) {
        // Draw placeholder tile quad while image loads
        const p0 = this.worldToScreen(tile.x, tile.y);
        const p1 = this.worldToScreen(tile.x + tile.w, tile.y);
        const p2 = this.worldToScreen(tile.x + tile.w, tile.y + tile.h);
        const p3 = this.worldToScreen(tile.x, tile.y + tile.h);
        ctx.beginPath();
        ctx.moveTo(p0.x, p0.y);
        ctx.lineTo(p1.x, p1.y);
        ctx.lineTo(p2.x, p2.y);
        ctx.lineTo(p3.x, p3.y);
        ctx.closePath();
        ctx.fillStyle = "#162033";
        ctx.fill();
        continue;
      }

      const rot = tile.rotation || 0;
      const iw = img.naturalWidth || img.width;
      const ih = img.naturalHeight || img.height;

      // Build subdivided vertex grid in screen & UV space
      const grid = [];
      for (let gy = 0; gy <= SUBDIV; gy++) {
        const row = [];
        const ly = gy / SUBDIV;
        for (let gx = 0; gx <= SUBDIV; gx++) {
          const lx = gx / SUBDIV;
          const [rx, ry] = rotateUnitLocal(lx, ly, rot);
          const wx = tile.x + rx * tile.w;
          const wy = tile.y + ry * tile.h;
          const sp = this.worldToScreen(wx, wy);
          row.push({
            x: sp.x,
            y: sp.y,
            u: lx * iw,
            v: ly * ih,
          });
        }
        grid.push(row);
      }

      for (let gy = 0; gy < SUBDIV; gy++) {
        for (let gx = 0; gx < SUBDIV; gx++) {
          const tl = grid[gy][gx];
          const tr = grid[gy][gx + 1];
          const br = grid[gy + 1][gx + 1];
          const bl = grid[gy + 1][gx];

          drawTexturedTriangle(
            ctx,
            img,
            tl.x, tl.y, tr.x, tr.y, br.x, br.y,
            tl.u, tl.v, tr.u, tr.v, br.u, br.v
          );
          drawTexturedTriangle(
            ctx,
            img,
            tl.x, tl.y, br.x, br.y, bl.x, bl.y,
            tl.u, tl.v, br.u, br.v, bl.u, bl.v
          );
        }
      }
    }
    ctx.restore();
  }

  _drawZones25D(ctx, state, highlightZones, hasBoardTiles, useAssets) {
    const pulse = 0.5 + 0.5 * Math.sin(Date.now() * 0.006);

    for (const [zId, zone] of Object.entries(state.zones)) {
      const poly = getZonePolygon(zone);
      const pts = poly.map(([wx, wy]) => this.worldToScreen(wx, wy));
      const isHighlighted = highlightZones.has(zId);

      ctx.save();
      ctx.beginPath();
      pts.forEach((pt, idx) => {
        if (idx === 0) ctx.moveTo(pt.x, pt.y);
        else ctx.lineTo(pt.x, pt.y);
      });
      ctx.closePath();

      // Fill: transparent in ASSETS mode except for highlights / special semantic zones
      if (!hasBoardTiles) {
        if (zone.isExit) ctx.fillStyle = "#064e3b";
        else if (zone.isZombieExit) ctx.fillStyle = "#3b1118";
        else ctx.fillStyle = zone.type === "INDOOR" ? "#1e293b" : "#131c31";
        ctx.fill();
      } else {
        if (zone.isExit) {
          ctx.fillStyle = "rgba(16, 185, 129, 0.22)";
          ctx.fill();
        } else if (zone.isZombieExit) {
          ctx.fillStyle = "rgba(244, 63, 94, 0.24)";
          ctx.fill();
        }
      }

      if (isHighlighted) {
        ctx.fillStyle = `rgba(245, 158, 11, ${(0.22 + 0.14 * pulse).toFixed(3)})`;
        ctx.fill();
      }

      // Minimal crisp border
      if (isHighlighted) {
        ctx.strokeStyle = "#f59e0b";
        ctx.lineWidth = 3;
      } else if (zone.isExit) {
        ctx.strokeStyle = "rgba(16, 185, 129, 0.78)";
        ctx.lineWidth = 2;
      } else if (zone.isZombieExit) {
        ctx.strokeStyle = "rgba(244, 63, 94, 0.78)";
        ctx.lineWidth = 2;
      } else if (zone.spawnPoint && zone.spawnActive !== false) {
        ctx.strokeStyle = "rgba(239, 68, 68, 0.65)";
        ctx.lineWidth = 1.6;
      } else {
        ctx.strokeStyle = hasBoardTiles
          ? "rgba(148, 163, 184, 0.24)"
          : "rgba(100, 116, 139, 0.72)";
        ctx.lineWidth = hasBoardTiles ? 1 : 1.8;
      }
      ctx.stroke();

      // In GREYBOX mode only (no real tile art), draw short zone name in corner so sandbox is legible
      if (!hasBoardTiles && !this.camera.calibrationMode) {
        const c = getZoneCenter(zone);
        const topPt = this.worldToScreen(c.x, (zone.layout?.y ?? c.y) + 16);
        ctx.fillStyle = "rgba(226, 232, 240, 0.78)";
        ctx.font = `600 ${Math.round(clamp(10 * this.camera.zoom, 8, 13))}px sans-serif`;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        const shortName = (zone.name || zId).slice(0, 10);
        ctx.fillText(shortName, topPt.x, topPt.y);
      }

      ctx.restore();
    }
  }

  _drawLinksAndDoors25D(ctx, state, useAssets, hasBoardTiles) {
    for (const link of state.links) {
      const zA = state.zones[link.from];
      const zB = state.zones[link.to];
      if (!zA || !zB) continue;

      const cA = getZoneCenter(zA);
      const cB = getZoneCenter(zB);
      const pA = this.worldToScreen(cA.x, cA.y);
      const pB = this.worldToScreen(cB.x, cB.y);

      // In GREYBOX mode (or for closed/locked doors), draw subtle connector lines
      if (!hasBoardTiles) {
        ctx.save();
        ctx.beginPath();
        ctx.moveTo(pA.x, pA.y);
        ctx.lineTo(pB.x, pB.y);
        const isColorLocked = Boolean(link.lockColor && !link.colorUnlocked);
        if (link.isOpen) {
          ctx.strokeStyle = link.type === "DOOR" ? "rgba(56,189,248,0.65)" : "rgba(100,116,139,0.5)";
          ctx.lineWidth = 3;
          if (link.type === "DOOR") ctx.setLineDash([6, 4]);
        } else if (isColorLocked) {
          ctx.strokeStyle = COLOR_HEX_MAP[String(link.lockColor).toUpperCase()] || "#f59e0b";
          ctx.lineWidth = 3.5;
        } else {
          ctx.strokeStyle = "#f59e0b";
          ctx.lineWidth = 3.5;
        }
        ctx.stroke();
        ctx.restore();
      }

      if (link.type === "DOOR" || link.type === "GATE") {
        const anchorW = this._getDoorWorldAnchor(zA, zB, link);
        const mp = this.worldToScreen(anchorW.x, anchorW.y);
        this._drawDoorToken(ctx, link, mp.x, mp.y, mp.p, useAssets);
      }
    }
  }

  /**
   * Computes the exact world-space midpoint along the shared wall boundary between zA and zB.
   * For INDOOR <-> OUTDOOR doorways (separated by a sidewalk gap), snaps strictly onto the INDOOR wall edge.
   */
  _getDoorWorldAnchor(zA, zB, link) {
    if (link?.doorPos && typeof link.doorPos.x === "number" && typeof link.doorPos.y === "number") {
      return link.doorPos;
    }

    const polyA = getZonePolygon(zA);
    const polyB = getZonePolygon(zB);
    const toEdges = (poly) => {
      const edges = [];
      for (let i = 0; i < poly.length; i++) {
        const p0 = poly[i];
        const p1 = poly[(i + 1) % poly.length];
        edges.push({ x0: p0[0], y0: p0[1], x1: p1[0], y1: p1[1] });
      }
      return edges;
    };

    const edgesA = toEdges(polyA);
    const edgesB = toEdges(polyB);
    const candidates = [];
    const MAX_GAP = 48; // Handles touching walls (0px) and 0.05*480=24px sidewalk gaps
    const MIN_OVERLAP = 8;

    for (const eA of edgesA) {
      const aHoriz = Math.abs(eA.y0 - eA.y1) < 3;
      const aVert = Math.abs(eA.x0 - eA.x1) < 3;
      for (const eB of edgesB) {
        const bHoriz = Math.abs(eB.y0 - eB.y1) < 3;
        const bVert = Math.abs(eB.x0 - eB.x1) < 3;

        if (aHoriz && bHoriz) {
          const perpDist = Math.abs(eA.y0 - eB.y0);
          const ovStart = Math.max(Math.min(eA.x0, eA.x1), Math.min(eB.x0, eB.x1));
          const ovEnd = Math.min(Math.max(eA.x0, eA.x1), Math.max(eB.x0, eB.x1));
          const overlap = ovEnd - ovStart;
          if (overlap >= MIN_OVERLAP && perpDist <= MAX_GAP) {
            let y = (eA.y0 + eB.y0) / 2;
            if (zA.type === "INDOOR" && zB.type !== "INDOOR") y = eA.y0;
            else if (zB.type === "INDOOR" && zA.type !== "INDOOR") y = eB.y0;
            candidates.push({ x: (ovStart + ovEnd) / 2, y, perpDist, overlap });
          }
        } else if (aVert && bVert) {
          const perpDist = Math.abs(eA.x0 - eB.x0);
          const ovStart = Math.max(Math.min(eA.y0, eA.y1), Math.min(eB.y0, eB.y1));
          const ovEnd = Math.min(Math.max(eA.y0, eA.y1), Math.max(eB.y0, eB.y1));
          const overlap = ovEnd - ovStart;
          if (overlap >= MIN_OVERLAP && perpDist <= MAX_GAP) {
            let x = (eA.x0 + eB.x0) / 2;
            if (zA.type === "INDOOR" && zB.type !== "INDOOR") x = eA.x0;
            else if (zB.type === "INDOOR" && zA.type !== "INDOOR") x = eB.x0;
            candidates.push({ x, y: (ovStart + ovEnd) / 2, perpDist, overlap });
          }
        }
      }
    }

    if (candidates.length > 0) {
      candidates.sort((u, v) => {
        if (Math.abs(u.perpDist - v.perpDist) > 2) return u.perpDist - v.perpDist;
        return v.overlap - u.overlap;
      });
      return { x: candidates[0].x, y: candidates[0].y };
    }

    const cA = getZoneCenter(zA);
    const cB = getZoneCenter(zB);
    return { x: (cA.x + cB.x) / 2, y: (cA.y + cB.y) / 2 };
  }

  _drawDoorToken(ctx, link, mx, my, p, useAssets) {
    const colorKey = normalizeColorKey(link.lockColor);
    const isColorLocked = Boolean(link.lockColor && !link.colorUnlocked);
    const tokenKey = `door_${link.isOpen ? "open" : "closed"}_${colorKey}`;
    const size = clamp(22 * this.camera.zoom * p, 14, 32);

    ctx.save();
    if (useAssets) {
      const img = this._getTokenSprite(tokenKey);
      if (img) {
        ctx.imageSmoothingEnabled = false;
        ctx.drawImage(img, mx - size / 2, my - size / 2, size, size);
        ctx.strokeStyle = isColorLocked
          ? COLOR_HEX_MAP[String(link.lockColor).toUpperCase()] || "#f59e0b"
          : link.isOpen
          ? "#38bdf8"
          : "#f8fafc";
        ctx.lineWidth = isColorLocked ? 2.2 : 1.3;
        ctx.strokeRect(mx - size / 2, my - size / 2, size, size);
      } else {
        this._drawFallbackDoorBadge(ctx, link, mx, my, size * 0.5, isColorLocked);
      }
    } else {
      this._drawFallbackDoorBadge(ctx, link, mx, my, size * 0.5, isColorLocked);
    }

    if (isColorLocked) {
      ctx.fillStyle = "#0f172a";
      ctx.beginPath();
      ctx.arc(mx + size * 0.42, my - size * 0.42, 6.5, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = "#fde68a";
      ctx.font = "bold 8px sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText("鎖", mx + size * 0.42, my - size * 0.42);
    }
    if (link.linkedDoorGroupId) {
      ctx.fillStyle = "#0f172a";
      ctx.beginPath();
      ctx.arc(mx - size * 0.44, my - size * 0.42, 6, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = "#facc15";
      ctx.font = "bold 8px sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText("連", mx - size * 0.44, my - size * 0.42);
    }
    ctx.restore();
  }

  _drawFallbackDoorBadge(ctx, link, mx, my, r, isColorLocked) {
    ctx.fillStyle = isColorLocked
      ? COLOR_HEX_MAP[String(link.lockColor).toUpperCase()] || "#b45309"
      : link.isOpen
      ? "#0ea5e9"
      : "#b45309";
    ctx.beginPath();
    ctx.arc(mx, my, r, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = "#f8fafc";
    ctx.lineWidth = 1.5;
    ctx.stroke();
    ctx.fillStyle = "#fff";
    ctx.font = `bold ${Math.max(8, Math.round(r * 0.9))}px sans-serif`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(link.isOpen ? "開" : isColorLocked ? "🔒" : "門", mx, my);
  }

  _drawZoneMicroIcons25D(ctx, state, uiState, useAssets) {
    const allVehicles = getVehiclesArray(state);
    const scaleBase = clamp(this.camera.zoom, 0.6, 1.5);

    for (const [zId, zone] of Object.entries(state.zones)) {
      const poly = getZonePolygon(zone);
      const center = getZoneCenter(zone);
      // Anchor micro-icons near the top-edge interior of the zone polygon
      let minY = Infinity;
      let maxY = -Infinity;
      let minX = Infinity;
      let maxX = -Infinity;
      for (const [px, py] of poly) {
        minX = Math.min(minX, px);
        maxX = Math.max(maxX, px);
        minY = Math.min(minY, py);
        maxY = Math.max(maxY, py);
      }

      // Compute edge anchor slightly pulled toward zone center so it's always inside polygon
      const edgeTopW = {
        x: center.x * 0.55 + ((minX + maxX) / 2) * 0.45,
        y: center.y * 0.35 + minY * 0.65,
      };
      const edgeBottomW = {
        x: center.x * 0.55 + ((minX + maxX) / 2) * 0.45,
        y: center.y * 0.35 + maxY * 0.65,
      };

      const topPt = this.worldToScreen(edgeTopW.x, edgeTopW.y);
      const botPt = this.worldToScreen(edgeBottomW.x, edgeBottomW.y);
      const iconSize = clamp(18 * scaleBase * topPt.p, 12, 26);

      // Collect top-edge micro-icons
      const topIcons = [];
      const noise = uiState.zoneNoiseMap?.[zId] ?? 0;
      if (noise > 0) topIcons.push({ kind: "NOISE", value: noise });
      if (zone.spawnPoint) {
        topIcons.push({
          kind: "SPAWN",
          active: zone.spawnActive !== false,
          destructible: Boolean(zone.destructible),
          color: zone.spawnPointColor,
        });
      }
      if (zone.hasManhole) topIcons.push({ kind: "MANHOLE" });
      if (zone.isStart) topIcons.push({ kind: "START" });
      if (zone.isExit) topIcons.push({ kind: "EXIT" });
      if (zone.isZombieExit) topIcons.push({ kind: "ZOMBIE_EXIT" });

      if (topIcons.length > 0) {
        const gap = iconSize + 4;
        const startX = topPt.x - ((topIcons.length - 1) * gap) / 2;
        topIcons.forEach((ic, idx) => {
          const ix = startX + idx * gap;
          const iy = topPt.y;
          this._drawSingleMicroIcon(ctx, ic, ix, iy, iconSize, useAssets);
        });
      }

      // Bottom-edge micro-icons: Objectives & Vehicles
      const objs = zone.objectives || [];
      const zoneVehicles = allVehicles.filter((v) => v.zoneId === zId);
      const bottomItems = [];
      for (const obj of objs) bottomItems.push({ kind: "OBJECTIVE", obj });
      for (const veh of zoneVehicles) bottomItems.push({ kind: "VEHICLE", veh });

      if (bottomItems.length > 0) {
        const gap = iconSize + 10;
        const startX = botPt.x - ((bottomItems.length - 1) * gap) / 2;
        bottomItems.forEach((item, idx) => {
          const ix = startX + idx * gap;
          const iy = botPt.y;
          if (item.kind === "OBJECTIVE") {
            this._drawObjectiveMicroIcon(ctx, item.obj, ix, iy, iconSize, useAssets);
          } else {
            this._drawVehicleMicroIcon(ctx, item.veh, ix, iy, iconSize, useAssets);
          }
        });
      }
    }
  }

  _drawSingleMicroIcon(ctx, ic, x, y, size, useAssets) {
    ctx.save();
    const half = size / 2;
    if (ic.kind === "NOISE") {
      const img = useAssets ? this._getTokenSprite("noise") : null;
      if (img) {
        ctx.imageSmoothingEnabled = false;
        ctx.drawImage(img, x - half, y - half, size, size);
      } else {
        ctx.fillStyle = "rgba(15, 23, 42, 0.85)";
        ctx.beginPath();
        ctx.arc(x, y, half, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = "#fbbf24";
        ctx.lineWidth = 1.4;
        ctx.stroke();
      }
      // Crisp count pill
      ctx.fillStyle = "#0f172a";
      ctx.beginPath();
      ctx.arc(x + half * 0.72, y + half * 0.65, 6.5, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = "#fbbf24";
      ctx.font = "bold 9px sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(String(ic.value), x + half * 0.72, y + half * 0.65);
    } else if (ic.kind === "SPAWN") {
      const img = useAssets && ic.active ? this._getTokenSprite("spawn_blue") : null;
      if (img) {
        ctx.imageSmoothingEnabled = false;
        ctx.drawImage(img, x - half, y - half, size, size);
      } else {
        ctx.fillStyle = ic.active ? "#dc2626" : "#475569";
        ctx.beginPath();
        ctx.arc(x, y, half, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = "#fff";
        ctx.font = "bold 9px sans-serif";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(ic.active ? "☠" : "🔒", x, y);
      }
      ctx.strokeStyle = ic.destructible
        ? "#facc15"
        : ic.active
        ? "#ef4444"
        : COLOR_HEX_MAP[String(ic.color || "").toUpperCase()] || "#94a3b8";
      ctx.lineWidth = 1.8;
      ctx.strokeRect(x - half, y - half, size, size);
    } else if (ic.kind === "MANHOLE") {
      ctx.fillStyle = "rgba(15, 23, 42, 0.85)";
      ctx.beginPath();
      ctx.arc(x, y, half * 0.78, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = "#38bdf8";
      ctx.lineWidth = 1.4;
      ctx.stroke();
      ctx.fillStyle = "#bae6fd";
      ctx.font = "bold 8px sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText("井", x, y);
    } else if (ic.kind === "START") {
      const img = useAssets ? this._getTokenSprite("start") : null;
      if (img) {
        ctx.imageSmoothingEnabled = false;
        ctx.drawImage(img, x - half, y - half, size, size);
      } else {
        ctx.fillStyle = "#0284c7";
        ctx.fillRect(x - half, y - half, size, size);
        ctx.fillStyle = "#fff";
        ctx.font = "bold 8px sans-serif";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText("起", x, y);
      }
    } else if (ic.kind === "EXIT") {
      const img = useAssets ? this._getTokenSprite("exit") : null;
      if (img) {
        ctx.imageSmoothingEnabled = false;
        ctx.drawImage(img, x - half, y - half, size, size);
      } else {
        ctx.fillStyle = "#10b981";
        ctx.fillRect(x - half, y - half, size, size);
        ctx.fillStyle = "#fff";
        ctx.font = "bold 8px sans-serif";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText("撤", x, y);
      }
    } else if (ic.kind === "ZOMBIE_EXIT") {
      ctx.fillStyle = "#be123c";
      ctx.beginPath();
      ctx.arc(x, y, half * 0.88, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = "#fff";
      ctx.font = "bold 8px sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText("逃", x, y);
    }
    ctx.restore();
  }

  _drawObjectiveMicroIcon(ctx, obj, x, y, size, useAssets) {
    const colorKey = normalizeColorKey(obj.color);
    const half = size / 2;
    ctx.save();
    const img = useAssets ? this._getTokenSprite(`objective_${colorKey}`) : null;
    if (img) {
      ctx.imageSmoothingEnabled = false;
      ctx.drawImage(img, x - half, y - half, size, size);
      ctx.strokeStyle = "#f8fafc";
      ctx.lineWidth = 1.2;
      ctx.strokeRect(x - half, y - half, size, size);
    } else {
      ctx.fillStyle = COLOR_HEX_MAP[String(obj.color || "RED").toUpperCase()] || "#ef4444";
      ctx.beginPath();
      ctx.arc(x, y, half * 0.85, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = "#f8fafc";
      ctx.lineWidth = 1.2;
      ctx.stroke();
      ctx.fillStyle = "#fff";
      ctx.font = "bold 9px sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText("★", x, y);
    }
    ctx.restore();
  }

  _drawVehicleMicroIcon(ctx, veh, x, y, size, useAssets) {
    const w = size * 1.85;
    const h = size * 1.05;
    const tokenKey = veh.type === "SPORTS_CAR" ? "sports_car" : "police_car";
    const passengers = (veh.passengers || []).length;
    const cargo = (veh.cargoItems || []).length;

    ctx.save();
    const img = useAssets ? this._getTokenSprite(tokenKey) : null;
    if (img) {
      ctx.imageSmoothingEnabled = false;
      ctx.drawImage(img, x - w / 2, y - h / 2, w, h);
    } else {
      ctx.fillStyle = veh.type === "SPORTS_CAR" ? "#7c3aed" : "#1d4ed8";
      ctx.fillRect(x - w / 2, y - h / 2, w, h);
      ctx.fillStyle = "#f8fafc";
      ctx.font = "bold 8px sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(veh.type === "SPORTS_CAR" ? "跑車" : "警車", x, y);
    }
    ctx.strokeStyle = passengers > 0 ? "#f59e0b" : "#cbd5e1";
    ctx.lineWidth = passengers > 0 ? 2 : 1.2;
    ctx.strokeRect(x - w / 2, y - h / 2, w, h);

    // Compact passenger / cargo pill above vehicle
    const parts = [];
    if (passengers > 0) parts.push(`👤${passengers}`);
    if (veh.cargoCapacity > 0 || cargo > 0) parts.push(`📦${cargo}/${veh.cargoCapacity || 0}`);
    if (parts.length > 0) {
      const txt = parts.join(" ");
      ctx.fillStyle = "rgba(15, 23, 42, 0.88)";
      ctx.fillRect(x - w / 2, y - h / 2 - 11, w, 10);
      ctx.fillStyle = "#fde68a";
      ctx.font = "bold 8px sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(txt, x, y - h / 2 - 6);
    }
    ctx.restore();
  }

  /**
   * Calibration Mode: bright cyan/magenta zone.polygon outlines, localId labels, and edgePorts markers
   */
  _drawCalibrationOverlay(ctx, state) {
    ctx.save();
    for (const [zId, zone] of Object.entries(state.zones)) {
      const poly = getZonePolygon(zone);
      const pts = poly.map(([wx, wy]) => this.worldToScreen(wx, wy));

      ctx.beginPath();
      pts.forEach((pt, idx) => {
        if (idx === 0) ctx.moveTo(pt.x, pt.y);
        else ctx.lineTo(pt.x, pt.y);
      });
      ctx.closePath();
      ctx.strokeStyle = zone.type === "INDOOR" ? "#e879f9" : "#22d3ee";
      ctx.lineWidth = 2.4;
      ctx.stroke();

      // Draw edgePorts markers if present
      if (Array.isArray(zone.edgePorts) && zone.edgePorts.length > 0) {
        const tileSize = state.worldBounds?.tileSize || 480;
        const tileCol = zone.tileCol ?? Math.floor((zone.layout?.x ?? 0) / tileSize);
        const tileRow = zone.tileRow ?? Math.floor((zone.layout?.y ?? 0) / tileSize);
        const ox = tileCol * tileSize;
        const oy = tileRow * tileSize;

        for (const port of zone.edgePorts) {
          const [a, b] = port.span || [0, 1];
          let w0;
          let w1;
          if (port.side === "N") {
            w0 = [ox + a * tileSize, oy];
            w1 = [ox + b * tileSize, oy];
          } else if (port.side === "S") {
            w0 = [ox + a * tileSize, oy + tileSize];
            w1 = [ox + b * tileSize, oy + tileSize];
          } else if (port.side === "W") {
            w0 = [ox, oy + a * tileSize];
            w1 = [ox, oy + b * tileSize];
          } else {
            w0 = [ox + tileSize, oy + a * tileSize];
            w1 = [ox + tileSize, oy + b * tileSize];
          }
          const s0 = this.worldToScreen(w0[0], w0[1]);
          const s1 = this.worldToScreen(w1[0], w1[1]);
          ctx.beginPath();
          ctx.moveTo(s0.x, s0.y);
          ctx.lineTo(s1.x, s1.y);
          ctx.strokeStyle = PORT_COLOR_MAP[port.portType] || "#ffffff";
          ctx.lineWidth = 4;
          ctx.stroke();

          // Midpoint dot
          const mx = (s0.x + s1.x) / 2;
          const my = (s0.y + s1.y) / 2;
          ctx.fillStyle = PORT_COLOR_MAP[port.portType] || "#ffffff";
          ctx.beginPath();
          ctx.arc(mx, my, 3.5, 0, Math.PI * 2);
          ctx.fill();
        }
      }

      // Crisp localId label at center
      const c = getZoneCenter(zone);
      const cp = this.worldToScreen(c.x, c.y);
      const label = zone.localId || zId;
      ctx.font = "bold 10px ui-monospace, monospace";
      const tw = ctx.measureText(label).width + 8;
      ctx.fillStyle = "rgba(2, 6, 23, 0.82)";
      ctx.fillRect(cp.x - tw / 2, cp.y - 8, tw, 16);
      ctx.strokeStyle = zone.type === "INDOOR" ? "#e879f9" : "#22d3ee";
      ctx.lineWidth = 1;
      ctx.strokeRect(cp.x - tw / 2, cp.y - 8, tw, 16);
      ctx.fillStyle = "#f8fafc";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(label, cp.x, cp.y);
    }
    ctx.restore();
  }

  /**
   * Billboard Sprites + Horde Ring Scatter + Painter's Algorithm (sorted by sy ascending)
   */
  _drawBillboards25D(ctx, state) {
    const billboards = [];
    const hordeBadges = [];
    this._lastSurvivorAnchors = [];

    const allSurvivors = Object.values(state.survivors || {}).filter((s) => s.alive);
    const allEnemies = state.enemies || [];

    for (const [zId, zone] of Object.entries(state.zones)) {
      const poly = getZonePolygon(zone);
      const center = getZoneCenter(zone);
      const zoneSurvivors = allSurvivors.filter((s) => s.zoneId === zId);
      const zoneEnemies = allEnemies.filter((e) => e.zoneId === zId);

      // Survivors positioned tightly in the inner core around zone center
      const survCount = zoneSurvivors.length;
      const innerR = survCount <= 1 ? 0 : Math.min(20, Math.min(zone.layout?.w || 120, zone.layout?.h || 120) * 0.14);
      zoneSurvivors.forEach((surv, idx) => {
        const angle = (Math.PI * 2 * idx) / Math.max(1, survCount) - Math.PI / 2;
        const wx = center.x + Math.cos(angle) * innerR;
        const wy = center.y + Math.sin(angle) * innerR;
        const sp = this.worldToScreen(wx, wy);
        billboards.push({
          kind: "SURVIVOR",
          entity: surv,
          sx: sp.x,
          sy: sp.y,
          p: sp.p,
        });
      });

      // Enemies positioned via computeHordeScatterPositions (concentric rings surrounding survivors)
      if (zoneEnemies.length > 0) {
        let positions = [];
        try {
          positions = computeHordeScatterPositions(
            poly,
            center,
            zoneEnemies.length,
            survCount > 0
          );
        } catch {
          positions = [];
        }

        zoneEnemies.forEach((enemy, idx) => {
          const def = this.gameData?.enemies?.[enemy.enemyId];
          if (!def) return;
          const pos = positions[idx] || {
            x: center.x + ((idx % 5) - 2) * 18,
            y: center.y + (Math.floor(idx / 5) - 1) * 16,
          };
          const sp = this.worldToScreen(pos.x, pos.y);
          billboards.push({
            kind: "ENEMY",
            entity: enemy,
            def,
            sx: sp.x,
            sy: sp.y,
            p: sp.p,
          });
        });

        // Zoomed-out horde count badge when zoom < 0.65 and > 12 enemies of a type
        if (this.camera.zoom < 0.65 && zoneEnemies.length > 12) {
          const countsByType = {};
          for (const e of zoneEnemies) {
            countsByType[e.enemyId] = (countsByType[e.enemyId] || 0) + 1;
          }
          const bigTypes = Object.entries(countsByType).filter(([, c]) => c > 12);
          if (bigTypes.length > 0) {
            const cp = this.worldToScreen(center.x, center.y);
            hordeBadges.push({
              x: cp.x,
              y: cp.y - 26,
              total: zoneEnemies.length,
              label: `×${zoneEnemies.length}`,
            });
          }
        }
      }
    }

    // Painter's Algorithm: draw back-to-front by screen Y ascending
    billboards.sort((a, b) => a.sy - b.sy);

    for (const b of billboards) {
      if (b.kind === "SURVIVOR") {
        this._drawSurvivorStandee(ctx, b, state);
      } else {
        this._drawEnemyStandee(ctx, b);
      }
    }

    // Draw zoomed-out horde count badges on top (clamped below top bar so never occluded)
    for (const badge of hordeBadges) {
      ctx.save();
      const text = badge.label;
      ctx.font = "bold 12px sans-serif";
      const tw = ctx.measureText(text).width + 14;
      const bx = clamp(badge.x, tw / 2 + 8, this.viewportWidth - tw / 2 - 8);
      const by = clamp(badge.y, 50, this.viewportHeight - 56);
      drawRoundedRectPath(ctx, bx - tw / 2, by - 11, tw, 22, 11);
      ctx.fillStyle = "rgba(15, 23, 42, 0.86)";
      ctx.fill();
      ctx.strokeStyle = "#f97316";
      ctx.lineWidth = 1.6;
      ctx.stroke();
      ctx.fillStyle = "#fef08a";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(text, bx, by);
      ctx.restore();
    }
  }

  _drawSurvivorStandee(ctx, b, state) {
    const surv = b.entity;
    const scale = clamp(this.camera.zoom * b.p, 0.55, 1.85);
    const w = 28 * scale;
    const h = 36 * scale;
    const sx = b.sx;
    const sy = b.sy;
    const isActive = surv.id === state.activeSurvivorId;
    const isInspected = surv.id === state.inspectedSurvivorId && !isActive;

    ctx.save();

    // Dual-pointer ground ring (gold solid for active, cyan dashed for inspected)
    if (isActive || isInspected) {
      ctx.beginPath();
      ctx.ellipse(sx, sy, w * 0.74, w * 0.34, 0, 0, Math.PI * 2);
      ctx.strokeStyle = isActive ? "#f59e0b" : "#22d3ee";
      ctx.lineWidth = isActive ? 2.8 : 2.2;
      if (isInspected) ctx.setLineDash([4, 3]);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    // Elliptical ground shadow
    ctx.beginPath();
    ctx.ellipse(sx, sy, w * 0.54, w * 0.24, 0, 0, Math.PI * 2);
    ctx.fillStyle = "rgba(2, 6, 23, 0.55)";
    ctx.fill();

    // Upright standee card
    const left = sx - w / 2;
    const top = sy - h;
    drawRoundedRectPath(ctx, left, top, w, h, 6 * scale);
    ctx.fillStyle = surv.visual?.color || "#38bdf8";
    ctx.fill();
    ctx.strokeStyle = isActive ? "#fef08a" : isInspected ? "#67e8f9" : "#0f172a";
    ctx.lineWidth = isActive ? 2.4 : 1.6;
    ctx.stroke();

    // Optional sprite_sheet inside standee
    if (surv.visual?.sprite_sheet) {
      const img = this._getLoadedSprite(surv.visual.sprite_sheet);
      if (img) {
        ctx.imageSmoothingEnabled = false;
        const [fw, fh] = surv.visual.frame_size || [64, 64];
        ctx.drawImage(img, 0, 0, fw, fh, left + 2, top + 2, w - 4, h - 12 * scale);
      }
    } else {
      // Short label in upper body
      ctx.fillStyle = "#0f172a";
      ctx.font = `800 ${Math.max(8, Math.round(10 * scale))}px sans-serif`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      const shortLabel = (surv.visual?.label || surv.name || "?").slice(0, 2);
      ctx.fillText(shortLabel, sx, top + h * 0.42);
    }

    // Bottom stat strip: AP:x (with car icon if in vehicle)
    const barH = 11 * scale;
    ctx.fillStyle = "rgba(15, 23, 42, 0.88)";
    ctx.fillRect(left + 1, sy - barH - 1, w - 2, barH);
    ctx.fillStyle = surv.turnDone ? "#94a3b8" : "#86efac";
    ctx.font = `700 ${Math.max(7, Math.round(8.2 * scale))}px sans-serif`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    const apText = surv.inVehicleId
      ? `🚗${surv.resources.ap}`
      : `AP:${surv.resources.ap}`;
    ctx.fillText(apText, sx, sy - barH / 2 - 1);

    ctx.restore();

    // Register screen hitbox for direct click-to-radial-menu
    this._lastSurvivorAnchors.push({
      survivorId: surv.id,
      sx,
      sy,
      left,
      right: left + w,
      top,
      bottom: sy,
      width: w,
      height: h,
    });
  }

  _drawEnemyStandee(ctx, b) {
    const enemy = b.entity;
    const def = b.def;
    const phase = def.phases?.[enemy.phaseIndex] || def.phases?.[0] || { toughness: 1 };

    // Differentiated scale by enemy type: walker/runner 1.0x, fatty 1.25x, boss 1.55x
    const typeScale = def.isBoss ? 1.55 : phase.toughness >= 2 ? 1.25 : 1.0;
    const scale = clamp(this.camera.zoom * b.p, 0.48, 1.75) * typeScale;
    const w = 18 * scale;
    const h = 24 * scale;
    const sx = b.sx;
    const sy = b.sy;

    ctx.save();

    // Ground shadow
    ctx.beginPath();
    ctx.ellipse(sx, sy, w * 0.56, w * 0.24, 0, 0, Math.PI * 2);
    ctx.fillStyle = "rgba(2, 6, 23, 0.52)";
    ctx.fill();

    // Upright standee frame
    const left = sx - w / 2;
    const top = sy - h;
    drawRoundedRectPath(ctx, left, top, w, h, 4 * scale);
    ctx.fillStyle = def.visual?.color || "#22c55e";
    ctx.fill();
    ctx.strokeStyle = def.isBoss ? "#fef08a" : "#0f172a";
    ctx.lineWidth = def.isBoss ? 2 : 1.2;
    ctx.stroke();

    // Short label
    ctx.fillStyle = "#0f172a";
    ctx.font = `800 ${Math.max(6, Math.round(7.8 * scale))}px sans-serif`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    const shortLabel = (def.visual?.label || def.name || "Z").slice(0, 2);
    ctx.fillText(shortLabel, sx, top + h * 0.4);

    // Toughness tag strip
    const barH = Math.max(7, 8 * scale);
    ctx.fillStyle = "rgba(15, 23, 42, 0.86)";
    ctx.fillRect(left + 1, sy - barH - 1, w - 2, barH);
    ctx.fillStyle = "#f8fafc";
    ctx.font = `700 ${Math.max(6, Math.round(6.8 * scale))}px sans-serif`;
    ctx.fillText(`T:${phase.toughness}`, sx, sy - barH / 2 - 1);

    // NEW spawn indicator
    if (enemy.isNewSpawn) {
      ctx.fillStyle = "#38bdf8";
      ctx.fillRect(sx + w * 0.12, top - 7, 18, 9);
      ctx.fillStyle = "#0f172a";
      ctx.font = "bold 7px sans-serif";
      ctx.fillText("NEW", sx + w * 0.12 + 9, top - 2.5);
    }

    ctx.restore();
  }
}
