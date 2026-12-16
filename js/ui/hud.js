/**
 * js/ui/hud.js
 * Dual-pointer HUD controller, mission selector, visual mode toggle, event dispatcher,
 * pendingDecision modals, and QA debug toolbar.
 * Strictly delegates all rule calculations to CoreEngine.
 */

import { CoreEngine } from "../core/engine.js";
import { getAllAdjacentLinks, getOpenNeighbors, getZoneDistance, hasLineOfSight } from "../core/ai_pathfinding.js";
import { buildAttackProfile, countSurvivorWounds, findNegateWoundItemSlot } from "../core/combat.js";
import {
  calculateMoveApCost,
  findCraftablePair,
  findDoorOpenerInHands,
  getEnemiesInZone,
  getSurvivorUnlockedEffects,
  getTeamHighestDangerLevel,
} from "../core/topology.js";
import { TacticalRenderer } from "./renderer.js";

let engine = null;
let renderer = null;
let baseGameData = null;
let gameData = null;
let assetManifest = null;
let missionsList = [];
let currentMissionId = "sandbox";
let currentVisualMode = "ASSETS";
let interactionMode = null; // null | { type: "MOVE" } | { type: "DRIVE_RAM", vehicleId } | { type: "ATTACK", slotIndex, modeId } | { type: "SWAP", fromSlot }

const LOCK_COLOR_LABELS = {
  BLUE: "藍色",
  GREEN: "綠色",
  RED: "紅色",
};

const VICTORY_CONDITION_LABELS = {
  OBJECTIVES_COLLECTED: "收集所有目標",
  ALL_OBJECTIVES_COLLECTED: "收集所有目標",
  ALL_OBJECTIVES_ACTIVATED: "啟動所有目標",
  ALL_EXTRACTED: "全員抵達撤離點",
  BOSS_DEFEATED: "擊敗最終 BOSS",
  ANY_SURVIVOR_DANGER_LEVEL: "任一生還者達到指定警戒等級",
  ALL_AT_CLEARED_SPAWN: "全員集合於已清空的刷怪點",
  ALL_SPAWN_POINTS_DESTROYED: "摧毀所有刷怪點",
  OCCUPY_AND_CLEAR_ZONE: "佔領並清空目標區域",
  FOOD_REQUIREMENTS_MET: "集齊指定食物物資",
  CARGO_EXTRACTED: "載具裝載指定物資並全員乘車撤離",
};

const el = {
  missionSelector: document.getElementById("mission-selector"),
  btnVisualMode: document.getElementById("btn-visual-mode"),
  missionBriefing: document.getElementById("mission-briefing"),
  turn: document.getElementById("hud-turn"),
  phase: document.getElementById("hud-phase"),
  danger: document.getElementById("hud-danger"),
  dangerPill: document.getElementById("hud-danger-pill"),
  objectives: document.getElementById("hud-objectives"),
  escapedPill: document.getElementById("hud-escaped-pill"),
  escaped: document.getElementById("hud-escaped"),
  searchDeck: document.getElementById("hud-search-deck"),
  spawnDeck: document.getElementById("hud-spawn-deck"),
  canvas: document.getElementById("tactical-canvas"),
  modeBanner: document.getElementById("mode-banner"),
  roster: document.getElementById("survivor-roster"),
  readonlyBanner: document.getElementById("readonly-banner"),
  closeQuartersAlert: document.getElementById("close-quarters-alert"),
  survivorDetail: document.getElementById("survivor-detail"),
  inventorySlots: document.getElementById("inventory-slots"),
  actionControls: document.getElementById("action-controls"),
  combatLog: document.getElementById("combat-log"),
  modalOverlay: document.getElementById("modal-overlay"),
  modalTitle: document.getElementById("modal-title"),
  modalMessage: document.getElementById("modal-message"),
  modalOptions: document.getElementById("modal-options"),
  btnEndPhase: document.getElementById("btn-end-player-phase"),
  btnReset: document.getElementById("btn-reset-game"),
  btnReturnActive: document.getElementById("btn-return-active"),
  btnClearLog: document.getElementById("btn-clear-log"),
  qaItemSelect: document.getElementById("qa-item-select"),
  qaGiveItem: document.getElementById("qa-give-item"),
  qaSpawnSelect: document.getElementById("qa-spawn-select"),
  qaForceSpawn: document.getElementById("qa-force-spawn"),
  qaAddXp: document.getElementById("qa-add-xp"),
};

function getVehiclesArray(st) {
  if (!st?.vehicles) return [];
  return Array.isArray(st.vehicles) ? st.vehicles : Object.values(st.vehicles);
}

function normalizeMissionsData(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw;
  if (Array.isArray(raw.missions)) return raw.missions;
  return Object.values(raw).filter((m) => m && typeof m === "object" && m.id);
}

async function fetchJsonOptional(url) {
  try {
    const resp = await fetch(url);
    if (!resp.ok) return null;
    return await resp.json();
  } catch {
    return null;
  }
}

async function bootstrap(packUrl = "data/modern_zombie_pack.json") {
  const [packResp, manifestJson, missionsJson] = await Promise.all([
    fetch(packUrl),
    fetchJsonOptional("data/asset_manifest.json"),
    fetchJsonOptional("data/missions_01_10.json"),
  ]);

  baseGameData = await packResp.json();
  assetManifest = manifestJson;
  missionsList = normalizeMissionsData(missionsJson).sort(
    (a, b) => (a.number || 0) - (b.number || 0)
  );

  populateMissionSelector();
  startMission(currentMissionId);
}

function populateMissionSelector() {
  if (!el.missionSelector) return;
  el.missionSelector.innerHTML = "";

  const sandboxOpt = document.createElement("option");
  sandboxOpt.value = "sandbox";
  sandboxOpt.textContent = "Spec 01 基準沙盒";
  el.missionSelector.appendChild(sandboxOpt);

  for (const m of missionsList) {
    const opt = document.createElement("option");
    opt.value = m.id;
    const numStr = String(m.number ?? "").padStart(2, "0");
    opt.textContent = m.title.startsWith("任務") ? m.title : `任務 ${numStr}：${m.title}`;
    el.missionSelector.appendChild(opt);
  }

  if (
    currentMissionId !== "sandbox" &&
    !missionsList.some((m) => m.id === currentMissionId)
  ) {
    currentMissionId = "sandbox";
  }
  el.missionSelector.value = currentMissionId;
}

function startMission(missionId = "sandbox") {
  currentMissionId = missionId || "sandbox";
  const missionDef =
    currentMissionId === "sandbox"
      ? null
      : missionsList.find((m) => m.id === currentMissionId) || null;

  if (missionDef) {
    if (typeof CoreEngine.applyMission === "function") {
      gameData = CoreEngine.applyMission(baseGameData, missionDef);
      engine = new CoreEngine(gameData);
    } else {
      gameData = baseGameData;
      engine = new CoreEngine(baseGameData, { mission: missionDef });
    }
  } else {
    gameData = baseGameData;
    engine = new CoreEngine(gameData);
  }

  renderer = new TacticalRenderer(el.canvas, gameData, assetManifest, {
    visualMode: currentVisualMode,
    onAssetLoad: () => {
      if (engine) renderAll();
    },
  });
  currentVisualMode = renderer.visualMode;
  updateVisualModeButton();
  interactionMode = null;

  populateQaControls();
  engine.subscribe(renderAll);
  renderAll();
}

function updateVisualModeButton() {
  if (!el.btnVisualMode) return;
  el.btnVisualMode.textContent =
    currentVisualMode === "ASSETS" ? "🎨 實物素材" : "⬜ 白盒模式";
}

function populateQaControls() {
  el.qaItemSelect.innerHTML = "";
  for (const [id, eq] of Object.entries(gameData.equipments)) {
    const opt = document.createElement("option");
    opt.value = id;
    opt.textContent = `${eq.name} (${id})`;
    el.qaItemSelect.appendChild(opt);
  }
  el.qaSpawnSelect.innerHTML = "";
  for (const card of gameData.decks.spawnDeck) {
    const opt = document.createElement("option");
    opt.value = String(card.cardNo);
    opt.textContent = `#${card.cardNo} [${card.type}] ${card.title || ""}`;
    el.qaSpawnSelect.appendChild(opt);
  }
}

function getHighlightZones() {
  const st = engine.state;
  const active = st.survivors[st.activeSurvivorId];
  if (!active || !active.alive || !interactionMode) return [];

  if (interactionMode.type === "MOVE" || interactionMode.type === "DRIVE_RAM") {
    return getOpenNeighbors(st, active.zoneId).map((n) => n.neighborId);
  }
  if (interactionMode.type === "ATTACK") {
    const built = buildAttackProfile(active, gameData, interactionMode.slotIndex, interactionMode.modeId);
    if (!built.ok) return [];
    const { range } = built.profile;
    return Object.keys(st.zones).filter((zId) => {
      const d = getZoneDistance(st, active.zoneId, zId, false);
      return Number.isFinite(d) && d >= range[0] && d <= range[1] && hasLineOfSight(st, active.zoneId, zId);
    });
  }
  return [];
}

function formatVictorySummary(scenario) {
  if (!scenario) return "收集所有目標並全員撤離";
  const conds = scenario.victoryConditions || [];
  if (conds.length === 0) return "達成任務目標";
  return conds
    .map((c) => {
      if (c === "ANY_SURVIVOR_DANGER_LEVEL" && scenario.requiredDangerLevel) {
        return `任一生還者達 ${scenario.requiredDangerLevel} 警戒`;
      }
      if (c === "CARGO_EXTRACTED" && scenario.requiredCargoCount) {
        return `載具運出 ${scenario.requiredCargoCount} 件物資且全員上車撤離`;
      }
      if (c === "OCCUPY_AND_CLEAR_ZONE" && scenario.targetZoneId) {
        const zName = engine?.state?.zones?.[scenario.targetZoneId]?.name || scenario.targetZoneId;
        return `佔領並清空【${zName}】`;
      }
      return VICTORY_CONDITION_LABELS[c] || c;
    })
    .join(" ＋ ");
}

function renderMissionBriefing() {
  if (!el.missionBriefing) return;
  const st = engine.state;
  const missionDef =
    currentMissionId === "sandbox"
      ? null
      : missionsList.find((m) => m.id === currentMissionId) || null;
  const scenario = st.scenario || gameData.scenario || {};

  const title = missionDef
    ? missionDef.title.startsWith("任務")
      ? missionDef.title
      : `任務 ${String(missionDef.number).padStart(2, "0")}：${missionDef.title}`
    : scenario.title || "Spec 01 基準沙盒";
  const difficulty = missionDef?.difficulty ? `難度：${missionDef.difficulty}` : "基準驗證模式";
  const players = missionDef?.recommendedPlayers
    ? missionDef.recommendedPlayers.includes("玩家") || missionDef.recommendedPlayers.includes("人")
      ? `建議 ${missionDef.recommendedPlayers}`
      : `建議 ${missionDef.recommendedPlayers} 人`
    : "";
  const extras = [];
  if (scenario.allowDriving === false) extras.push("🚫 禁止駕車");
  if (scenario.maxEscapedZombies != null) {
    extras.push(`⚠ 逃離上限 ${st.escapedZombies ?? 0}/${scenario.maxEscapedZombies}`);
  }
  if (scenario.requiredFoodItems?.length) {
    extras.push(`🥫 需物資 ${scenario.requiredFoodItems.length} 種`);
  }

  el.missionBriefing.innerHTML = `
    <div>
      <span class="briefing-title">${title}</span>
      <span class="briefing-badge">${difficulty}</span>
      ${players ? `<span class="briefing-badge">${players}</span>` : ""}
      ${extras.map((t) => `<span class="briefing-badge">${t}</span>`).join("")}
    </div>
    <div class="briefing-goal">勝利條件：<strong>${formatVictorySummary(scenario)}</strong></div>
  `;
}

function renderAll() {
  const st = engine.state;
  const danger = getTeamHighestDangerLevel(st, gameData);
  const scenario = st.scenario || gameData.scenario || {};

  el.turn.textContent = String(st.turn);
  el.phase.textContent = st.phase;
  el.danger.textContent = danger.label;
  el.dangerPill.style.borderColor = danger.color;
  el.objectives.textContent = `${st.collectedObjectives.length} / ${st.totalObjectives}`;
  el.searchDeck.textContent = String(st.searchDeck.length);
  el.spawnDeck.textContent = String(st.spawnDeck.length);
  el.btnEndPhase.disabled = st.phase !== "PLAYER_PHASE" || Boolean(st.pendingDecision);

  // Escaped zombie counter pill
  if (el.escapedPill && el.escaped) {
    if (scenario.maxEscapedZombies != null) {
      el.escapedPill.classList.remove("hidden");
      el.escaped.textContent = `${st.escapedZombies ?? 0} / ${scenario.maxEscapedZombies}`;
    } else {
      el.escapedPill.classList.add("hidden");
    }
  }

  // Canvas render
  const zoneNoiseMap = {};
  for (const zId of Object.keys(st.zones)) {
    zoneNoiseMap[zId] = engine.getZoneNoise(zId);
  }
  renderer.render(st, {
    highlightZoneIds: getHighlightZones(),
    zoneNoiseMap,
  });

  renderMissionBriefing();
  renderModeBanner();
  renderRoster();
  renderInspectedPanel();
  renderLogs();
  renderModal();
}

function renderModeBanner() {
  if (!interactionMode) {
    el.modeBanner.classList.add("hidden");
    return;
  }
  el.modeBanner.classList.remove("hidden");
  let text = "";
  if (interactionMode.type === "MOVE") {
    text = "🏃 移動模式：請點擊地圖上金色高亮的相鄰區域";
  } else if (interactionMode.type === "DRIVE_RAM") {
    text = "🚗 駕車撞擊模式：請點擊地圖上金色高亮的相鄰區域（撞擊起點與終點內所有車外實體）";
  } else if (interactionMode.type === "ATTACK") {
    text = "🎯 攻擊模式：請點擊地圖上金色高亮的射程內目標區域";
  } else if (interactionMode.type === "SWAP") {
    text = `🔄 整理槽位模式：已選槽位 ${interactionMode.fromSlot + 1}，請點擊另一個槽位交換（1 AP）`;
  }
  el.modeBanner.innerHTML = `<span>${text}</span><button id="btn-cancel-mode" class="btn btn-secondary btn-sm">取消</button>`;
  document.getElementById("btn-cancel-mode").onclick = () => {
    interactionMode = null;
    renderAll();
  };
}

function renderRoster() {
  const st = engine.state;
  el.roster.innerHTML = "";
  for (const surv of Object.values(st.survivors)) {
    const card = document.createElement("div");
    card.className = "roster-card";
    if (surv.id === st.activeSurvivorId) card.classList.add("is-active");
    if (surv.id === st.inspectedSurvivorId && surv.id !== st.activeSurvivorId) {
      card.classList.add("is-inspected");
    }
    if (!surv.alive) card.classList.add("is-dead");
    else if (surv.turnDone) card.classList.add("is-done");

    const wounds = countSurvivorWounds(surv, gameData);
    const vehicleTag = surv.inVehicleId ? " 🚗" : "";
    card.innerHTML = `
      <div class="roster-name">
        <span style="color:${surv.visual.color}">● ${surv.name}${vehicleTag}</span>
        <span>${surv.alive ? `AP ${surv.resources.ap}/${surv.resources.maxAp}` : "陣亡"}</span>
      </div>
      <div class="roster-stats">
        傷口 ${wounds}/${surv.maxWounds} · XP ${surv.xp} · ${st.zones[surv.zoneId]?.name || ""}
      </div>
    `;
    card.onclick = () => {
      interactionMode = null;
      if (!st.activeLocked && surv.alive && !surv.turnDone && st.phase === "PLAYER_PHASE") {
        engine.dispatch({ type: "SELECT_SURVIVOR", survivorId: surv.id });
      } else {
        engine.dispatch({ type: "INSPECT_SURVIVOR", survivorId: surv.id });
      }
    };
    el.roster.appendChild(card);
  }
}

function renderInspectedPanel() {
  const st = engine.state;
  const surv = st.survivors[st.inspectedSurvivorId] || st.survivors[st.activeSurvivorId];
  if (!surv) return;

  const currentZone = st.zones[surv.zoneId];
  const scenario = st.scenario || gameData.scenario || {};

  const isReadOnly =
    surv.id !== st.activeSurvivorId ||
    !surv.alive ||
    surv.turnDone ||
    st.phase !== "PLAYER_PHASE" ||
    Boolean(st.pendingDecision);

  if (surv.id !== st.activeSurvivorId) {
    el.readonlyBanner.classList.remove("hidden");
  } else {
    el.readonlyBanner.classList.add("hidden");
  }

  const enemiesHere = getEnemiesInZone(st, surv.zoneId);
  if (surv.alive && enemiesHere.length > 0) {
    el.closeQuartersAlert.classList.remove("hidden");
  } else {
    el.closeQuartersAlert.classList.add("hidden");
  }

  // Detail & skills
  const unlocked = getSurvivorUnlockedEffects(surv, gameData);
  const moveCost = calculateMoveApCost(st, gameData, surv, surv.zoneId);
  const allVehicles = getVehiclesArray(st);
  const currentVehicle = surv.inVehicleId
    ? allVehicles.find((v) => v.id === surv.inVehicleId)
    : null;
  const vehicleInfo = currentVehicle ? ` · 🚗 乘車中【${currentVehicle.name}】` : "";

  el.survivorDetail.innerHTML = `
    <div><strong>${surv.name}</strong> — 位於【${currentZone?.name || ""}】${vehicleInfo}</div>
    <div>AP: <strong>${surv.resources.ap}/${surv.resources.maxAp}</strong> · XP: <strong>${surv.xp}</strong> · 離開需 <strong>${moveCost} AP</strong> · 本回合搜尋 ${surv.searchesUsedThisTurn}/${surv.maxSearchesPerTurn}</div>
    <div class="skill-tags">
      ${unlocked.map((e) => `<span class="skill-tag">${e.label}</span>`).join("")}
    </div>
  `;

  // Inventory & Wound slots
  el.inventorySlots.innerHTML = "";
  surv.slotTypes.forEach((slotType, idx) => {
    const entry = surv.slots[idx];
    const eq = entry ? gameData.equipments[entry.itemId] : null;
    const isWound = eq?.category === "WOUND";

    const row = document.createElement("div");
    row.className = "slot-row";
    if (slotType === "HAND") row.classList.add("slot-hand");
    if (isWound) row.classList.add("slot-wound");

    const metaParts = [];
    if (eq) {
      if (eq.range) metaParts.push(`射程 ${eq.range[0]}–${eq.range[1]}`);
      if (eq.dice) metaParts.push(`${eq.dice}骰 ${eq.accuracy}+`);
      if (eq.damage) metaParts.push(`威${eq.damage}`);
      if (eq.canOpenDoor) metaParts.push(`開門噪音:${eq.openDoorNoise ?? 0}`);
      if (eq.dualWield) metaParts.push("可雙持");
      if (entry.needsReload) metaParts.push("⚠需裝填");
    }

    row.innerHTML = `
      <span class="slot-label">${slotType} ${idx + 1}</span>
      <div class="slot-info">
        <div class="slot-item-name">${eq ? eq.name : "（空槽位）"}</div>
        ${metaParts.length > 0 ? `<div class="slot-item-meta">${metaParts.join(" · ")}</div>` : ""}
      </div>
      <div class="slot-actions"></div>
    `;

    const actionsDiv = row.querySelector(".slot-actions");

    if (!isReadOnly) {
      if (interactionMode?.type === "SWAP") {
        const swapBtn = document.createElement("button");
        swapBtn.className = "btn btn-gold btn-sm";
        swapBtn.textContent = interactionMode.fromSlot === idx ? "已選" : "換至此格";
        swapBtn.disabled = interactionMode.fromSlot === idx;
        swapBtn.onclick = () => {
          const fromSlot = interactionMode.fromSlot;
          interactionMode = null;
          engine.dispatch({ type: "REORGANIZE_OR_TRADE", fromSlot, toSlot: idx });
        };
        actionsDiv.appendChild(swapBtn);
      } else {
        // Attack button(s) if HAND weapon
        if (slotType === "HAND" && eq) {
          if (eq.category === "DUAL_MODE_WEAPON") {
            for (const m of eq.modes) {
              const btn = document.createElement("button");
              btn.className = "btn btn-danger btn-sm";
              btn.textContent = m.label;
              btn.disabled = m.requiresReload && entry.needsReload;
              btn.onclick = () => {
                interactionMode = { type: "ATTACK", slotIndex: idx, modeId: m.modeId };
                renderAll();
              };
              actionsDiv.appendChild(btn);
            }
          } else if (["MELEE", "RANGED", "CONSUMABLE_WEAPON"].includes(eq.category)) {
            const btn = document.createElement("button");
            btn.className = "btn btn-danger btn-sm";
            btn.textContent = "攻擊";
            btn.disabled = eq.requiresReload && entry.needsReload;
            btn.onclick = () => {
              interactionMode = { type: "ATTACK", slotIndex: idx, modeId: null };
              renderAll();
            };
            actionsDiv.appendChild(btn);
          }
        }

        if (entry?.needsReload) {
          const rBtn = document.createElement("button");
          rBtn.className = "btn btn-gold btn-sm";
          rBtn.textContent = "裝填";
          rBtn.onclick = () => engine.dispatch({ type: "RELOAD", slotIndex: idx });
          actionsDiv.appendChild(rBtn);
        }

        if (entry && !eq?.nonDiscardable) {
          const swapBtn = document.createElement("button");
          swapBtn.className = "btn btn-secondary btn-sm";
          swapBtn.textContent = "整理";
          swapBtn.onclick = () => {
            interactionMode = { type: "SWAP", fromSlot: idx };
            renderAll();
          };
          actionsDiv.appendChild(swapBtn);

          const dropBtn = document.createElement("button");
          dropBtn.className = "btn btn-secondary btn-sm";
          dropBtn.textContent = "棄";
          dropBtn.onclick = () => engine.dispatch({ type: "DISCARD_ITEM", slotIndex: idx });
          actionsDiv.appendChild(dropBtn);
        }
      }
    }

    el.inventorySlots.appendChild(row);
  });

  // Action buttons
  el.actionControls.innerHTML = "";

  const addActionBtn = (label, cls, onClick, disabled = false) => {
    const b = document.createElement("button");
    b.className = `btn ${cls}`;
    b.textContent = label;
    b.disabled = isReadOnly || disabled;
    b.onclick = onClick;
    el.actionControls.appendChild(b);
  };

  addActionBtn(`移動 (${moveCost} AP)`, "", () => {
    interactionMode = { type: "MOVE" };
    renderAll();
  });

  addActionBtn("搜尋 (1 AP)", "btn-success", () => {
    interactionMode = null;
    const res = engine.dispatch({ type: "SEARCH" });
    if (!res.ok) alert(res.reason);
  });

  // Adjacent closed doors (with color-locked status support)
  const closedDoors = getAllAdjacentLinks(st, surv.zoneId).filter(
    (x) => x.link.type === "DOOR" && !x.link.isOpen
  );
  const opener = findDoorOpenerInHands(surv, gameData);
  for (const d of closedDoors) {
    const otherName = st.zones[d.neighborId]?.name || d.neighborId;
    const isColorLocked = Boolean(d.link.lockColor && !d.link.colorUnlocked);
    if (isColorLocked) {
      const colorLabel = LOCK_COLOR_LABELS[String(d.link.lockColor).toUpperCase()] || d.link.lockColor;
      addActionBtn(
        `🔒 需先開啟${colorLabel}目標解鎖（→ ${otherName}）`,
        "btn-locked",
        () => {},
        true
      );
    } else {
      const sensorHint = d.link.linkedDoorGroupId ? " [連動]" : "";
      addActionBtn(
        `開門 → ${otherName}${sensorHint} (${opener ? opener.eq.name : "需開門武器"})`,
        "btn-gold",
        () => {
          interactionMode = null;
          const res = engine.dispatch({ type: "OPEN_DOOR", linkIndex: d.linkIndex });
          if (!res.ok) alert(res.reason);
        },
        !opener
      );
    }
  }

  // Objectives in current zone
  const zoneObjs = currentZone?.objectives || [];
  for (const obj of zoneObjs) {
    addActionBtn(`拾取目標：${obj.name} (1 AP)`, "btn-success", () => {
      interactionMode = null;
      const res = engine.dispatch({ type: "PICKUP_OBJECTIVE", objectiveId: obj.id });
      if (!res.ok) alert(res.reason);
    });
  }

  // Destructible Spawn Point in current zone (Mission 07)
  if (currentZone?.spawnPoint && currentZone.destructible) {
    addActionBtn(
      enemiesHere.length > 0
        ? "摧毀刷怪點 (需清空喪屍)"
        : "摧毀刷怪點 (1 AP)",
      "btn-danger",
      () => {
        interactionMode = null;
        const res = engine.dispatch({ type: "DESTROY_SPAWN_POINT" });
        if (!res.ok) alert(res.reason);
      },
      enemiesHere.length > 0
    );
  }

  // Vehicle controls (current vehicle or vehicles in current zone)
  const zoneVehicles = allVehicles.filter((v) => v.zoneId === surv.zoneId);
  if (currentVehicle) {
    addActionBtn(`下車：${currentVehicle.name} (1 AP)`, "btn-vehicle", () => {
      interactionMode = null;
      const res = engine.dispatch({
        type: "EXIT_VEHICLE",
        vehicleId: currentVehicle.id,
      });
      if (!res.ok) alert(res.reason);
    });

    const canDrive =
      scenario.allowDriving !== false && currentVehicle.drivable !== false;
    addActionBtn(
      canDrive ? "駕車撞擊 (1 AP)" : "駕車撞擊 (本關禁駕)",
      "btn-danger",
      () => {
        interactionMode = { type: "DRIVE_RAM", vehicleId: currentVehicle.id };
        renderAll();
      },
      !canDrive
    );
  }

  for (const v of zoneVehicles) {
    if (!currentVehicle) {
      addActionBtn(`上車：${v.name} (1 AP)`, "btn-vehicle", () => {
        interactionMode = null;
        const res = engine.dispatch({ type: "ENTER_VEHICLE", vehicleId: v.id });
        if (!res.ok) alert(res.reason);
      });
    }

    const searchDisabled = Boolean(v.searchExhausted) || enemiesHere.length > 0;
    addActionBtn(
      v.searchExhausted
        ? `搜刮載具：${v.name} (已耗盡)`
        : `搜刮載具：${v.name} (1 AP)`,
      "btn-success",
      () => {
        interactionMode = null;
        const res = engine.dispatch({ type: "SEARCH_VEHICLE", vehicleId: v.id });
        if (!res.ok) alert(res.reason);
      },
      searchDisabled
    );

    // Cargo load/unload controls
    if (v.cargoCapacity > 0) {
      const cargoItems = v.cargoItems || [];
      const isCargoFull = cargoItems.length >= v.cargoCapacity;
      const matchingSlotIdx = surv.slots.findIndex((slot) => {
        if (!slot) return false;
        const eq = gameData.equipments[slot.itemId];
        if (!eq || eq.category === "WOUND") return false;
        if (Array.isArray(v.cargoTags) && v.cargoTags.length > 0) {
          return (eq.tags || []).some((t) => v.cargoTags.includes(t));
        }
        return true;
      });

      if (matchingSlotIdx !== -1) {
        const eq = gameData.equipments[surv.slots[matchingSlotIdx].itemId];
        addActionBtn(
          `裝載物資進車廂：${eq?.name || "物資"} (1 AP)`,
          "btn-gold",
          () => {
            interactionMode = null;
            const res = engine.dispatch({
              type: "LOAD_CARGO",
              vehicleId: v.id,
              slotIndex: matchingSlotIdx,
            });
            if (!res.ok) alert(res.reason);
          },
          isCargoFull
        );
      }

      if (cargoItems.length > 0) {
        const firstCargoId =
          typeof cargoItems[0] === "string" ? cargoItems[0] : cargoItems[0]?.itemId;
        const cargoEq = gameData.equipments[firstCargoId];
        addActionBtn(
          `卸載物資：${cargoEq?.name || firstCargoId || "物資"} (1 AP)`,
          "btn-secondary",
          () => {
            interactionMode = null;
            const res = engine.dispatch({
              type: "UNLOAD_CARGO",
              vehicleId: v.id,
              cargoIndex: 0,
            });
            if (!res.ok) alert(res.reason);
          }
        );
      }
    }
  }

  // Craft button if craftable pair held
  const craftPair = findCraftablePair(surv, gameData);
  if (craftPair) {
    const resEq = gameData.equipments[craftPair.resultId];
    addActionBtn(`合成：${resEq?.name || craftPair.resultId} (1 AP)`, "btn-gold", () => {
      interactionMode = null;
      engine.dispatch({ type: "CRAFT", slotA: craftPair.slotA, slotB: craftPair.slotB });
    });
  }

  addActionBtn("製造噪音 (1 AP)", "btn-secondary", () => {
    interactionMode = null;
    engine.dispatch({ type: "MAKE_NOISE" });
  });

  addActionBtn("結束此人行動", "btn-secondary", () => {
    interactionMode = null;
    engine.dispatch({ type: "END_SURVIVOR_TURN" });
  });
}

function renderLogs() {
  const st = engine.state;
  el.combatLog.innerHTML = "";
  const recent = st.logs.slice(-60).reverse();
  for (const entry of recent) {
    const div = document.createElement("div");
    div.className = "log-entry";
    div.innerHTML = `<span class="log-meta">[T${entry.turn}]</span>${entry.text}`;
    el.combatLog.appendChild(div);
  }
}

function renderModal() {
  const st = engine.state;
  const scenario = st.scenario || gameData.scenario || {};

  if (st.phase === "VICTORY" || st.phase === "DEFEAT") {
    el.modalOverlay.classList.remove("hidden");
    el.modalTitle.textContent = st.phase === "VICTORY" ? "🏆 任務勝利！" : "💀 任務失敗";
    if (st.phase === "VICTORY") {
      el.modalMessage.textContent = `已完成【${scenario.title || "當前任務"}】所有勝利條件！`;
    } else if (
      scenario.maxEscapedZombies != null &&
      (st.escapedZombies ?? 0) >= scenario.maxEscapedZombies
    ) {
      el.modalMessage.textContent = `已有 ${st.escapedZombies} 隻喪屍逃離刑房（上限 ${scenario.maxEscapedZombies}），任務失敗！`;
    } else {
      el.modalMessage.textContent = "所有生還者均已陣亡。";
    }
    el.modalOptions.innerHTML = "";
    const btn = document.createElement("button");
    btn.className = "btn btn-gold";
    btn.textContent = "重新開始此任務";
    btn.onclick = () => startMission(currentMissionId);
    el.modalOptions.appendChild(btn);
    return;
  }

  const dec = st.pendingDecision;
  if (!dec) {
    el.modalOverlay.classList.add("hidden");
    return;
  }

  el.modalOverlay.classList.remove("hidden");
  el.modalMessage.textContent = dec.message || "請做出決策：";
  el.modalOptions.innerHTML = "";

  if (dec.type === "ASSIGN_WOUND_TARGET") {
    el.modalTitle.textContent = `🩸 指派承傷生還者（剩餘 ${dec.remainingWounds} 點傷害）`;
    for (const sId of dec.candidateIds) {
      const s = st.survivors[sId];
      if (!s || !s.alive) continue;
      const wounds = countSurvivorWounds(s, gameData);

      const btn = document.createElement("button");
      btn.className = "btn btn-danger";
      btn.textContent = `${s.name} 承受 1 點傷害（目前傷口 ${wounds}/${s.maxWounds}）`;
      btn.onclick = () =>
        engine.dispatch({ type: "RESOLVE_WOUND_TARGET", survivorId: sId });
      el.modalOptions.appendChild(btn);

      const negateItem = findNegateWoundItemSlot(s, gameData);
      if (negateItem) {
        const shieldBtn = document.createElement("button");
        shieldBtn.className = "btn btn-success";
        shieldBtn.textContent = `🛡️ ${s.name} 免費棄掉【${negateItem.eq.name}】（0 AP 抵消 1 傷）`;
        shieldBtn.onclick = () =>
          engine.dispatch({
            type: "RESOLVE_WOUND_TARGET",
            survivorId: sId,
            useNegateItemSlot: negateItem.slotIndex,
          });
        el.modalOptions.appendChild(shieldBtn);
      }
    }
  } else if (dec.type === "DISCARD_FOR_SLOT") {
    el.modalTitle.textContent = "🎒 裝備槽已滿 — 選擇丟棄物品";
    const surv = st.survivors[dec.survivorId];
    for (const slotIdx of dec.discardableSlots) {
      const eq = gameData.equipments[surv.slots[slotIdx]?.itemId];
      const btn = document.createElement("button");
      btn.className = "btn btn-secondary";
      btn.textContent = `丟棄槽位 ${slotIdx + 1}：【${eq?.name}】`;
      btn.onclick = () =>
        engine.dispatch({ type: "RESOLVE_DISCARD_SLOT", slotIndex: slotIdx });
      el.modalOptions.appendChild(btn);
    }
    if (dec.allowDropIncoming) {
      const dropBtn = document.createElement("button");
      dropBtn.className = "btn btn-danger";
      dropBtn.textContent = "放棄剛獲得的新道具";
      dropBtn.onclick = () =>
        engine.dispatch({ type: "RESOLVE_DISCARD_SLOT", dropIncoming: true });
      el.modalOptions.appendChild(dropBtn);
    }
  } else if (dec.type === "OFFER_REROLL") {
    el.modalTitle.textContent = "🎲 是否使用重擲機會？";
    dec.rerollSources.forEach((src, idx) => {
      const btn = document.createElement("button");
      btn.className = "btn btn-gold";
      btn.textContent = `使用【${src.label}】重擲全部骰子`;
      btn.onclick = () =>
        engine.dispatch({ type: "RESOLVE_REROLL", doReroll: true, sourceIndex: idx });
      el.modalOptions.appendChild(btn);
    });
    const skipBtn = document.createElement("button");
    skipBtn.className = "btn btn-secondary";
    skipBtn.textContent = "維持目前擲骰結果";
    skipBtn.onclick = () => engine.dispatch({ type: "RESOLVE_REROLL", doReroll: false });
    el.modalOptions.appendChild(skipBtn);
  } else if (dec.type === "CHOOSE_ATTACK_TARGET") {
    el.modalTitle.textContent = "🎯 選擇命中敵人";
    for (const eInstId of dec.candidateEnemyIds) {
      const enemy = st.enemies.find((e) => e.instanceId === eInstId);
      if (!enemy) continue;
      const eDef = gameData.enemies[enemy.enemyId];
      const phase = eDef.phases[enemy.phaseIndex] || eDef.phases[0];
      const btn = document.createElement("button");
      btn.className = "btn btn-danger";
      btn.textContent = `${eDef.name}（HP:${enemy.hp} / 硬護甲 T:${phase.toughness}）`;
      btn.onclick = () =>
        engine.dispatch({ type: "RESOLVE_ATTACK_TARGET", enemyInstanceId: eInstId });
      el.modalOptions.appendChild(btn);
    }
  } else if (dec.type === "CHOOSE_BOSS_DIRECTION") {
    el.modalTitle.textContent = "👹 選擇 BOSS 移動方向";
    for (const zId of dec.firstSteps) {
      const btn = document.createElement("button");
      btn.className = "btn btn-gold";
      btn.textContent = `朝【${st.zones[zId]?.name}】推進`;
      btn.onclick = () =>
        engine.dispatch({ type: "RESOLVE_BOSS_DIRECTION", targetZoneId: zId });
      el.modalOptions.appendChild(btn);
    }
  }
}

// Canvas click handler
el.canvas.addEventListener("click", (ev) => {
  if (!engine || !renderer || !interactionMode) return;
  const rect = el.canvas.getBoundingClientRect();
  const scaleX = el.canvas.width / rect.width;
  const scaleY = el.canvas.height / rect.height;
  const cx = (ev.clientX - rect.left) * scaleX;
  const cy = (ev.clientY - rect.top) * scaleY;
  const zoneId = renderer.hitTestZone(cx, cy, engine.state);
  if (!zoneId) return;

  if (interactionMode.type === "MOVE") {
    interactionMode = null;
    const res = engine.dispatch({ type: "MOVE", targetZoneId: zoneId });
    if (!res.ok) alert(res.reason);
  } else if (interactionMode.type === "DRIVE_RAM") {
    const { vehicleId } = interactionMode;
    interactionMode = null;
    const res = engine.dispatch({ type: "DRIVE_RAM", vehicleId, targetZoneId: zoneId });
    if (!res.ok) alert(res.reason);
  } else if (interactionMode.type === "ATTACK") {
    const { slotIndex, modeId } = interactionMode;
    interactionMode = null;
    const res = engine.dispatch({ type: "ATTACK", slotIndex, modeId, targetZoneId: zoneId });
    if (!res.ok) alert(res.reason);
  }
});

if (el.missionSelector) {
  el.missionSelector.addEventListener("change", () => {
    startMission(el.missionSelector.value);
  });
}

if (el.btnVisualMode) {
  el.btnVisualMode.addEventListener("click", () => {
    if (!renderer) return;
    currentVisualMode = renderer.toggleVisualMode();
    updateVisualModeButton();
    renderAll();
  });
}

el.btnEndPhase.addEventListener("click", () => {
  interactionMode = null;
  engine.dispatch({ type: "END_PLAYER_PHASE" });
});
el.btnReset.addEventListener("click", () => startMission(currentMissionId));
el.btnReturnActive.addEventListener("click", () => {
  interactionMode = null;
  engine.dispatch({ type: "RETURN_TO_ACTIVE" });
});
el.btnClearLog.addEventListener("click", () => {
  engine.state.logs = [];
  renderLogs();
});

el.qaGiveItem.addEventListener("click", () => {
  engine.dispatch({
    type: "QA_GIVE_ITEM",
    survivorId: engine.state.inspectedSurvivorId,
    itemId: el.qaItemSelect.value,
  });
});
el.qaForceSpawn.addEventListener("click", () => {
  engine.dispatch({
    type: "QA_FORCE_SPAWN_CARD",
    cardNo: Number(el.qaSpawnSelect.value),
  });
});
el.qaAddXp.addEventListener("click", () => {
  engine.dispatch({
    type: "QA_ADD_XP",
    survivorId: engine.state.inspectedSurvivorId,
    amount: 7,
  });
});

bootstrap();
