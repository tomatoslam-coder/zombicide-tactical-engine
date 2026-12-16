/**
 * js/ui/renderer.js
 * Pure HTML5 Canvas Greybox & NB3 Sprite-Ready Renderer.
 * Strictly zero rule calculation: only reads engine state & GAME_DATA to draw.
 */

export class TacticalRenderer {
  constructor(canvas, gameData) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d");
    this.gameData = gameData;
    this.spriteCache = new Map();
  }

  getSprite(src) {
    if (!src) return null;
    if (this.spriteCache.has(src)) return this.spriteCache.get(src);
    const img = new Image();
    img.src = src;
    this.spriteCache.set(src, img);
    return img;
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
    ctx.clearRect(0, 0, width, height);

    // Background tactical grid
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

    // 1. Draw Links
    for (const link of state.links) {
      const zA = state.zones[link.from];
      const zB = state.zones[link.to];
      if (!zA || !zB) continue;
      const ax = zA.layout.x + zA.layout.w / 2;
      const ay = zA.layout.y + zA.layout.h / 2;
      const bx = zB.layout.x + zB.layout.w / 2;
      const by = zB.layout.y + zB.layout.h / 2;

      ctx.save();
      ctx.beginPath();
      ctx.moveTo(ax, ay);
      ctx.lineTo(bx, by);
      if (link.isOpen) {
        ctx.strokeStyle = link.type === "DOOR" ? "#38bdf8" : "#475569";
        ctx.lineWidth = 6;
        if (link.type === "DOOR") ctx.setLineDash([8, 5]);
      } else {
        ctx.strokeStyle = "#f59e0b";
        ctx.lineWidth = 6;
      }
      ctx.stroke();
      ctx.restore();

      // Door badge at midpoint
      if (link.type === "DOOR" || link.type === "GATE") {
        const mx = (ax + bx) / 2;
        const my = (ay + by) / 2;
        ctx.fillStyle = link.isOpen ? "#0ea5e9" : "#b45309";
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
        ctx.fillText(link.isOpen ? "開" : "鎖", mx, my);
      }
    }

    // 2. Draw Zones
    const highlightZones = new Set(uiState.highlightZoneIds || []);
    for (const [zId, zone] of Object.entries(state.zones)) {
      const { x, y, w, h } = zone.layout;
      const isHighlighted = highlightZones.has(zId);

      ctx.save();
      ctx.fillStyle = zone.type === "INDOOR" ? "#1e293b" : "#131c31";
      if (zone.isExit) ctx.fillStyle = "#064e3b";
      ctx.fillRect(x, y, w, h);

      ctx.lineWidth = isHighlighted ? 3 : 2;
      ctx.strokeStyle = isHighlighted
        ? "#f59e0b"
        : zone.isExit
        ? "#10b981"
        : zone.spawnPoint
        ? "#ef4444"
        : "#475569";
      ctx.strokeRect(x, y, w, h);

      // Zone Header
      ctx.fillStyle = "#f8fafc";
      ctx.font = "bold 12px sans-serif";
      ctx.textAlign = "left";
      ctx.textBaseline = "top";
      ctx.fillText(zone.name, x + 8, y + 6);

      // Sub-badges (INDOOR/OUTDOOR, SPAWN, EXIT, MANHOLE, VEHICLE)
      const badges = [];
      badges.push(zone.type === "INDOOR" ? "室內" : "室外");
      if (zone.spawnPoint) badges.push("刷怪點");
      if (zone.isExit) badges.push("撤離點");
      if (zone.hasManhole) badges.push("下水道");
      if (zone.tags?.includes("SEARCHABLE_VEHICLE")) {
        badges.push(zone.searchExhausted ? "警車(耗盡)" : "警車可搜");
      }

      ctx.fillStyle = "#94a3b8";
      ctx.font = "10px sans-serif";
      ctx.fillText(badges.join(" · "), x + 8, y + 22);

      // Noise badge (top-right)
      const noise = uiState.zoneNoiseMap?.[zId] ?? 0;
      ctx.fillStyle = noise > 0 ? "#fbbf24" : "#64748b";
      ctx.font = "bold 11px sans-serif";
      ctx.textAlign = "right";
      ctx.fillText(`🔊${noise}`, x + w - 8, y + 6);

      // Objectives badge (bottom-left)
      if (zone.objectives && zone.objectives.length > 0) {
        ctx.fillStyle = "#38bdf8";
        ctx.font = "bold 11px sans-serif";
        ctx.textAlign = "left";
        ctx.fillText(
          `🎯 ${zone.objectives.map((o) => o.name).join(", ")}`,
          x + 8,
          y + h - 18
        );
      }

      // Draw Survivors in zone (upper-middle row)
      const zoneSurvivors = Object.values(state.survivors).filter(
        (s) => s.alive && s.zoneId === zId
      );
      zoneSurvivors.forEach((surv, idx) => {
        const sx = x + 28 + (idx % 4) * 40;
        const sy = y + 58 + Math.floor(idx / 4) * 34;
        this.drawEntity(ctx, surv.visual, sx, sy, 14, {
          isActive: surv.id === state.activeSurvivorId,
          isInspected:
            surv.id === state.inspectedSurvivorId &&
            surv.id !== state.activeSurvivorId,
          subText: `AP:${surv.resources.ap}`,
        });
      });

      // Draw Enemies in zone (lower-middle row, grouped nicely or individual)
      const zoneEnemies = state.enemies.filter((e) => e.zoneId === zId);
      zoneEnemies.forEach((enemy, idx) => {
        const def = this.gameData.enemies[enemy.enemyId];
        const phase = def.phases[enemy.phaseIndex] || def.phases[0];
        const ex = x + 26 + (idx % 5) * 34;
        const ey = y + 98 + Math.floor(idx / 5) * 24;
        this.drawEntity(ctx, def.visual, ex, ey, 11, {
          subText: `T${phase.toughness}`,
          isNew: enemy.isNewSpawn,
        });
      });

      ctx.restore();
    }
  }

  drawEntity(ctx, visual, cx, cy, radius, opts = {}) {
    ctx.save();

    // NB3 Asset-Ready Contract: Sprite Sheet branch with imageSmoothingEnabled = false
    if (visual?.sprite_sheet) {
      const img = this.getSprite(visual.sprite_sheet);
      if (img && img.complete && img.naturalWidth > 0) {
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
