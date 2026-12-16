/**
 * js/ui/hud.js
 * Fullscreen Mobile-First 2.5D Tabletop HUD Controller:
 * - Instant LocalStorage Auto-Save (zombicide_autosave_v2)
 * - Pan / Wheel Zoom / 1-finger Pan / 2-finger Pinch Zoom
 * - Context Radial Menu with Stage-2 Weapon Expansion & Active Skills
 * - Horizontal Companion Character Sheet Drawer (0 AP View vs 1 AP Unlock Reorganize/Trade)
 * - Orange/Red Level-Up Skill Modal & all CoreEngine pendingDecision modals
 */

import { CoreEngine } from "../core/engine.js";
import {
  getAllAdjacentLinks,
  getOpenNeighbors,
  getZoneDistance,
  hasLineOfSight,
} from "../core/ai_pathfinding.js";
import {
  buildAttackProfile,
  countSurvivorWounds,
  findNegateWoundItemSlot,
} from "../core/combat.js";
import {
  calculateMoveApCost,
  findCraftablePair,
  findDoorOpenerInHands,
  getEnemiesInZone,
  getSurvivorUnlockedEffects,
  getTeamHighestDangerLevel,
} from "../core/topology.js";
import { TacticalRenderer } from "./renderer.js";

const AUTOSAVE_KEY = "zombicide_autosave_v2";

const ACTIVE_SKILL_TYPES = new Set([
  "MAKE_HIGHEST_NOISE",
  "GRANT_ACTION",
  "HEAL_WOUND",
  "CLOSE_DOOR",
]);

const LOCK_COLOR_LABELS = {
  BLUE: "藍色",
  GREEN: "綠色",
  RED: "紅色",
};

const TIER_LABELS = {
  BLUE: "藍色警戒",
  YELLOW: "黃色警戒",
  ORANGE: "橙色警戒",
  RED: "紅色警戒",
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

let engine = null;
let renderer = null;
let baseGameData = null;
let gameData = null;
let tileDefinitions = null;
let assetManifest = null;
let missionsList = [];
let currentMissionId = "sandbox";
let currentVisualMode = "ASSETS";

// UI transient state
let interactionMode = null; // null | { type: "MOVE" } | { type: "DRIVE_RAM", vehicleId } | { type: "ATTACK", slotIndex, modeId }
let radialState = null; // null | { survivorId, stage: "MAIN"|"ATTACK"|"DOOR"|"OBJECTIVE"|"SKILL", screenX, screenY }
let companionOpen = false;
let companionSelectedSlot = null; // null | number (slotIndex on inspected survivor)
let companionTradePartnerId = null;

const el = {
  canvas: document.getElementById("tactical-canvas"),
  missionSelector: document.getElementById("mission-selector"),
  turn: document.getElementById("hud-turn"),
  danger: document.getElementById("hud-danger"),
  dangerDot: document.getElementById("hud-danger-dot"),
  dangerPill: document.getElementById("hud-danger-pill"),
  objectives: document.getElementById("hud-objectives"),
  escapedPill: document.getElementById("hud-escaped-pill"),
  escaped: document.getElementById("hud-escaped"),
  searchDeck: document.getElementById("hud-search-deck"),
  spawnDeck: document.getElementById("hud-spawn-deck"),
  btnEndPhase: document.getElementById("btn-end-player-phase"),
  btnRotateBoard: document.getElementById("btn-rotate-board"),
  btnFitView: document.getElementById("btn-fit-view"),
  btnVisualMode: document.getElementById("btn-visual-mode"),
  btnCalibration: document.getElementById("btn-calibration"),
  btnToggleLog: document.getElementById("btn-toggle-log"),
  btnToggleQa: document.getElementById("btn-toggle-qa"),
  btnReset: document.getElementById("btn-reset-game"),
  modeBanner: document.getElementById("mode-banner"),
  toastContainer: document.getElementById("toast-container"),
  miniRoster: document.getElementById("mini-roster"),
  radialMenu: document.getElementById("radial-menu"),
  companionDrawer: document.getElementById("companion-drawer"),
  companionXpTrack: document.getElementById("companion-xp-track"),
  companionReorgBadge: document.getElementById("companion-reorg-badge"),
  btnCloseCompanion: document.getElementById("btn-close-companion"),
  btnCompanionPrev: document.getElementById("btn-companion-prev"),
  btnCompanionNext: document.getElementById("btn-companion-next"),
  companionPortrait: document.getElementById("companion-portrait"),
  companionIdentity: document.getElementById("companion-identity"),
  companionWounds: document.getElementById("companion-wounds"),
  companionSkills: document.getElementById("companion-skills"),
  companionHandSlots: document.getElementById("companion-hand-slots"),
  companionReserveSlots: document.getElementById("companion-reserve-slots"),
  companionTradePane: document.getElementById("companion-trade-pane"),
  companionTradeSelect: document.getElementById("companion-trade-select"),
  companionTradeSlots: document.getElementById("companion-trade-slots"),
  companionFooter: document.getElementById("companion-footer"),
  logDrawer: document.getElementById("log-drawer"),
  btnCloseLog: document.getElementById("btn-close-log"),
  btnClearLog: document.getElementById("btn-clear-log"),
  missionBriefing: document.getElementById("mission-briefing"),
  combatLog: document.getElementById("combat-log"),
  qaDrawer: document.getElementById("qa-drawer"),
  btnCloseQa: document.getElementById("btn-close-qa"),
  qaItemSelect: document.getElementById("qa-item-select"),
  qaGiveItem: document.getElementById("qa-give-item"),
  qaSpawnSelect: document.getElementById("qa-spawn-select"),
  qaForceSpawn: document.getElementById("qa-force-spawn"),
  qaAddXp: document.getElementById("qa-add-xp"),
  qaAddXp19: document.getElementById("qa-add-xp-19"),
  qaSpawnHorde: document.getElementById("qa-spawn-horde"),
  modalOverlay: document.getElementById("modal-overlay"),
  modalTitle: document.getElementById("modal-title"),
  modalMessage: document.getElementById("modal-message"),
  modalOptions: document.getElementById("modal-options"),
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

function showToast(message, kind = "info", durationMs = 2600) {
  if (!el.toastContainer || !message) return;
  const div = document.createElement("div");
  div.className = `toast ${kind === "error" ? "toast-error" : kind === "warn" ? "toast-warn" : ""}`;
  div.textContent = message;
  el.toastContainer.appendChild(div);
  setTimeout(() => {
    div.remove();
  }, durationMs);
}

function saveToLocalStorage() {
  if (!engine || typeof localStorage === "undefined") return;
  try {
    const snapshot =
      typeof engine.exportSaveState === "function"
        ? engine.exportSaveState()
        : { version: 2, missionId: currentMissionId, state: engine.state };
    snapshot.missionId = currentMissionId;
    localStorage.setItem(AUTOSAVE_KEY, JSON.stringify(snapshot));
  } catch {
    // Ignore storage quota or private browsing errors
  }
}

function clearLocalStorageSave() {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.removeItem(AUTOSAVE_KEY);
  } catch {
    // ignore
  }
}

function dispatchAction(action) {
  if (!engine) return { ok: false, reason: "引擎尚未初始化" };
  const res = engine.dispatch(action);
  if (res && res.ok === false && res.reason) {
    showToast(res.reason, "error");
  } else {
    saveToLocalStorage();
  }
  return res;
}

async function bootstrap(packUrl = "data/modern_zombie_pack.json") {
  const [packResp, tileDefJson, manifestJson, missionsJson] = await Promise.all([
    fetch(packUrl),
    fetchJsonOptional("data/tile_definitions.json"),
    fetchJsonOptional("data/asset_manifest.json"),
    fetchJsonOptional("data/missions_01_10.json"),
  ]);

  baseGameData = await packResp.json();
  tileDefinitions = tileDefJson;
  assetManifest = manifestJson;
  missionsList = normalizeMissionsData(missionsJson).sort(
    (a, b) => (a.number || 0) - (b.number || 0)
  );

  populateMissionSelector();

  // Attempt instant auto-save restoration
  let restored = false;
  if (typeof localStorage !== "undefined") {
    try {
      const raw = localStorage.getItem(AUTOSAVE_KEY);
      if (raw) {
        const snapshot = JSON.parse(raw);
        if (snapshot && snapshot.state && snapshot.state.zones && snapshot.state.survivors) {
          const savedMissionId = snapshot.missionId || "sandbox";
          const validMission =
            savedMissionId === "sandbox" ||
            missionsList.some((m) => m.id === savedMissionId);
          startMission(validMission ? savedMissionId : "sandbox", { skipSave: true });
          if (typeof engine.importSaveState === "function") {
            const imp = engine.importSaveState(snapshot);
            restored = Boolean(imp?.ok !== false);
          } else {
            engine.state = snapshot.state;
            restored = true;
          }
          if (restored) {
            renderer.fitBoardToViewport(engine.state);
            renderAll();
            showToast("💾 已自動恢復上次戰局", "info", 3200);
          }
        }
      }
    } catch {
      restored = false;
    }
  }

  if (!restored) {
    startMission(currentMissionId, { skipSave: true });
  }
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

function startMission(missionId = "sandbox", opts = {}) {
  currentMissionId = missionId || "sandbox";
  if (el.missionSelector) el.missionSelector.value = currentMissionId;

  const missionDef =
    currentMissionId === "sandbox"
      ? null
      : missionsList.find((m) => m.id === currentMissionId) || null;

  if (missionDef) {
    if (typeof CoreEngine.applyMission === "function") {
      gameData = CoreEngine.applyMission(baseGameData, missionDef, tileDefinitions);
      engine = new CoreEngine(gameData);
    } else {
      gameData = baseGameData;
      engine = new CoreEngine(baseGameData, { mission: missionDef });
    }
  } else {
    gameData = baseGameData;
    engine = new CoreEngine(gameData);
  }

  const prevCalibration = renderer ? renderer.camera.calibrationMode : false;
  renderer = new TacticalRenderer(el.canvas, gameData, assetManifest, {
    visualMode: currentVisualMode,
    onAssetLoad: () => {
      if (engine) renderCanvasOnly();
    },
  });
  renderer.camera.calibrationMode = prevCalibration;
  currentVisualMode = renderer.visualMode;

  interactionMode = null;
  radialState = null;
  companionOpen = false;
  companionSelectedSlot = null;

  updateTopIcons();
  populateQaControls();
  engine.subscribe(() => {
    renderAll();
  });

  renderer.fitBoardToViewport(engine.state);
  renderAll();
  if (!opts.skipSave) {
    saveToLocalStorage();
  }
}

function updateTopIcons() {
  if (el.btnVisualMode) {
    el.btnVisualMode.textContent = currentVisualMode === "ASSETS" ? "🎨" : "⬜";
    el.btnVisualMode.classList.toggle("is-active", currentVisualMode === "ASSETS");
  }
  if (el.btnCalibration && renderer) {
    el.btnCalibration.classList.toggle("is-active", Boolean(renderer.camera.calibrationMode));
  }
}

function populateQaControls() {
  if (!el.qaItemSelect || !el.qaSpawnSelect) return;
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
  if (!engine || !interactionMode) return [];
  const st = engine.state;
  const active = st.survivors[st.activeSurvivorId];
  if (!active || !active.alive) return [];

  if (interactionMode.type === "MOVE" || interactionMode.type === "DRIVE_RAM") {
    return getOpenNeighbors(st, active.zoneId).map((n) => n.neighborId);
  }
  if (interactionMode.type === "ATTACK") {
    const built = buildAttackProfile(
      active,
      gameData,
      interactionMode.slotIndex,
      interactionMode.modeId
    );
    if (!built.ok) return [];
    const { range } = built.profile;
    return Object.keys(st.zones).filter((zId) => {
      const d = getZoneDistance(st, active.zoneId, zId, false);
      return (
        Number.isFinite(d) &&
        d >= range[0] &&
        d <= range[1] &&
        hasLineOfSight(st, active.zoneId, zId)
      );
    });
  }
  return [];
}

function renderCanvasOnly() {
  if (!engine || !renderer) return;
  const st = engine.state;
  const zoneNoiseMap = {};
  for (const zId of Object.keys(st.zones)) {
    zoneNoiseMap[zId] = engine.getZoneNoise(zId);
  }
  renderer.render(st, {
    highlightZoneIds: getHighlightZones(),
    zoneNoiseMap,
  });
  el.canvas.classList.toggle("targeting-cursor", Boolean(interactionMode));
  if (radialState) {
    positionRadialMenu();
  }
}

function renderAll() {
  if (!engine || !renderer) return;
  const st = engine.state;
  const danger = getTeamHighestDangerLevel(st, gameData);
  const scenario = st.scenario || gameData.scenario || {};

  el.turn.textContent = String(st.turn);
  el.danger.textContent = danger.label.replace("警戒", "");
  if (el.dangerDot) el.dangerDot.style.background = danger.color;
  if (el.dangerPill) el.dangerPill.style.borderColor = danger.color;
  el.objectives.textContent = `${st.collectedObjectives.length}/${st.totalObjectives}`;
  if (el.searchDeck) el.searchDeck.textContent = String(st.searchDeck.length);
  if (el.spawnDeck) el.spawnDeck.textContent = String(st.spawnDeck.length);
  el.btnEndPhase.disabled = st.phase !== "PLAYER_PHASE" || Boolean(st.pendingDecision);

  if (el.escapedPill && el.escaped) {
    if (scenario.maxEscapedZombies != null) {
      el.escapedPill.classList.remove("hidden");
      el.escaped.textContent = `${st.escapedZombies ?? 0}/${scenario.maxEscapedZombies}`;
    } else {
      el.escapedPill.classList.add("hidden");
    }
  }

  renderCanvasOnly();
  renderModeBanner();
  renderMiniRoster();
  renderRadialMenu();
  renderCompanionDrawer();
  renderMissionBriefing();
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
    text = "🏃 移動模式：點擊金色高亮區域";
  } else if (interactionMode.type === "DRIVE_RAM") {
    text = "🚗 駕車撞擊：點擊相鄰區域（撞擊起點與終點車外實體）";
  } else if (interactionMode.type === "ATTACK") {
    text = "🎯 攻擊模式：點擊射程內金色高亮區域";
  }
  el.modeBanner.innerHTML = `<span>${text}</span><button id="btn-cancel-mode" class="btn btn-secondary btn-sm">取消</button>`;
  const cancelBtn = document.getElementById("btn-cancel-mode");
  if (cancelBtn) {
    cancelBtn.onclick = () => {
      interactionMode = null;
      renderAll();
    };
  }
}

function renderMiniRoster() {
  const st = engine.state;
  el.miniRoster.innerHTML = "";
  for (const surv of Object.values(st.survivors)) {
    const pill = document.createElement("button");
    pill.type = "button";
    pill.className = "roster-pill";
    if (surv.id === st.activeSurvivorId) pill.classList.add("is-active");
    if (surv.id === st.inspectedSurvivorId && surv.id !== st.activeSurvivorId) {
      pill.classList.add("is-inspected");
    }
    if (!surv.alive) pill.classList.add("is-dead");
    else if (surv.turnDone) pill.classList.add("is-done");

    const wounds = countSurvivorWounds(surv, gameData);
    const shortLabel = (surv.visual?.label || surv.name || "?").slice(0, 2);
    const apDots = [];
    for (let i = 0; i < surv.resources.maxAp; i++) {
      apDots.push(`<span class="ap-dot ${i < surv.resources.ap ? "" : "spent"}"></span>`);
    }
    const woundDots = [];
    for (let i = 0; i < wounds; i++) {
      woundDots.push(`<span class="wound-dot"></span>`);
    }

    pill.innerHTML = `
      <span class="roster-avatar" style="background:${surv.visual?.color || "#38bdf8"}">${shortLabel}</span>
      <span class="roster-pill-info">
        <span class="roster-pill-name">${surv.name.split(" ")[0]}${surv.inVehicleId ? " 🚗" : ""}</span>
        <span class="roster-dots">${surv.alive ? apDots.join("") + woundDots.join("") : "💀 陣亡"}</span>
      </span>
    `;

    pill.onclick = () => {
      interactionMode = null;
      if (!st.activeLocked && surv.alive && !surv.turnDone && st.phase === "PLAYER_PHASE") {
        dispatchAction({ type: "SELECT_SURVIVOR", survivorId: surv.id });
      } else {
        dispatchAction({ type: "INSPECT_SURVIVOR", survivorId: surv.id });
      }
      if (!surv.alive) {
        radialState = null;
        companionOpen = true;
      } else {
        const anchor = renderer.getSurvivorScreenAnchor(surv.id);
        radialState = {
          survivorId: surv.id,
          stage: "MAIN",
          screenX: anchor ? anchor.x : window.innerWidth * 0.5,
          screenY: anchor ? anchor.y : window.innerHeight * 0.5,
        };
      }
      renderAll();
    };
    el.miniRoster.appendChild(pill);
  }
}

function positionRadialMenu() {
  if (!radialState || el.radialMenu.classList.contains("hidden")) return;
  const anchor = renderer.getSurvivorScreenAnchor(radialState.survivorId);
  const ax = anchor ? anchor.x : radialState.screenX;
  const ay = anchor ? anchor.y : radialState.screenY;

  const menuRect = el.radialMenu.getBoundingClientRect();
  const mw = menuRect.width || 240;
  const mh = menuRect.height || 180;
  const vw = window.innerWidth;
  const vh = window.innerHeight;

  // Prefer placing slightly to the right/above anchor, clamped cleanly inside safe viewport
  let left = ax + 24;
  if (left + mw > vw - 12) {
    left = ax - mw - 24;
  }
  left = Math.max(10, Math.min(vw - mw - 10, left));

  let top = ay - mh * 0.45;
  top = Math.max(54, Math.min(vh - mh - 64, top));

  el.radialMenu.style.left = `${Math.round(left)}px`;
  el.radialMenu.style.top = `${Math.round(top)}px`;
}

function hasDualWieldMatch(surv, slotIdx) {
  const entry = surv.slots[slotIdx];
  if (!entry) return false;
  const eq = gameData.equipments[entry.itemId];
  if (!eq) return false;
  const otherHandIdx = surv.slotTypes.findIndex(
    (t, i) => t === "HAND" && i !== slotIdx
  );
  if (otherHandIdx === -1) return false;
  const otherEntry = surv.slots[otherHandIdx];
  if (!otherEntry || otherEntry.itemId !== entry.itemId) return false;
  if (eq.dualWield) return true;

  const unlocked = getSurvivorUnlockedEffects(surv, gameData);
  return unlocked.some(
    (ef) =>
      ef.type === "TREAT_ALL_DUAL" &&
      (ef.filterCategory === "ALL" || ef.filterCategory === eq.category)
  );
}

function getUnlockedActiveSkills(surv) {
  const unlocked = getSurvivorUnlockedEffects(surv, gameData);
  return unlocked.filter((ef) => ACTIVE_SKILL_TYPES.has(ef.type));
}

function renderRadialMenu() {
  if (!radialState || companionOpen || engine.state.pendingDecision) {
    el.radialMenu.classList.add("hidden");
    return;
  }

  const st = engine.state;
  const surv = st.survivors[radialState.survivorId];
  if (!surv || !surv.alive) {
    radialState = null;
    el.radialMenu.classList.add("hidden");
    return;
  }

  const currentZone = st.zones[surv.zoneId];
  const scenario = st.scenario || gameData.scenario || {};
  const enemiesHere = getEnemiesInZone(st, surv.zoneId);
  const moveCost = calculateMoveApCost(st, gameData, surv, surv.zoneId);

  const isReadOnly =
    surv.id !== st.activeSurvivorId ||
    !surv.alive ||
    surv.turnDone ||
    st.phase !== "PLAYER_PHASE" ||
    Boolean(st.pendingDecision);

  el.radialMenu.classList.remove("hidden");
  el.radialMenu.innerHTML = "";

  // Header
  const header = document.createElement("div");
  header.className = "radial-header";
  header.innerHTML = `
    <div>
      <div class="radial-title" style="color:${surv.visual?.color || "#fff"}">${surv.name}</div>
      <div class="radial-meta">${currentZone?.name || ""} · AP ${surv.resources.ap}/${surv.resources.maxAp}</div>
    </div>
    <button id="btn-close-radial" class="icon-btn icon-btn-sm" title="關閉">✕</button>
  `;
  el.radialMenu.appendChild(header);
  header.querySelector("#btn-close-radial").onclick = () => {
    radialState = null;
    renderAll();
  };

  if (enemiesHere.length > 0) {
    const alertDiv = document.createElement("div");
    alertDiv.className = "radial-alert";
    alertDiv.textContent = `🚨 埋身區（${enemiesHere.length} 敵）離開需 ${moveCost} AP`;
    el.radialMenu.appendChild(alertDiv);
  }

  // Stage-2: Attack Weapon Picker
  if (radialState.stage === "ATTACK") {
    const wrap = document.createElement("div");
    wrap.className = "radial-stage2";

    let weaponCount = 0;
    surv.slotTypes.forEach((slotType, idx) => {
      if (slotType !== "HAND") return;
      const entry = surv.slots[idx];
      if (!entry) return;
      const eq = gameData.equipments[entry.itemId];
      if (!eq) return;

      const isDual = hasDualWieldMatch(surv, idx);
      const dualBadge = isDual ? " 🔥雙持合併" : "";

      if (eq.category === "DUAL_MODE_WEAPON" && Array.isArray(eq.modes)) {
        for (const m of eq.modes) {
          weaponCount++;
          const btn = document.createElement("button");
          btn.className = "radial-stage2-btn";
          btn.disabled = isReadOnly || (m.requiresReload && entry.needsReload);
          btn.innerHTML = `
            <span>⚔️ ${eq.name} [${m.label}]${dualBadge}</span>
            <span class="radial-stage2-meta">射程${m.range[0]}-${m.range[1]} · ${m.dice}骰 ${m.accuracy}+ · 威${m.damage}</span>
          `;
          btn.onclick = () => {
            radialState = null;
            interactionMode = { type: "ATTACK", slotIndex: idx, modeId: m.modeId };
            renderAll();
          };
          wrap.appendChild(btn);
        }
      } else if (["MELEE", "RANGED", "CONSUMABLE_WEAPON"].includes(eq.category)) {
        weaponCount++;
        const btn = document.createElement("button");
        btn.className = "radial-stage2-btn";
        btn.disabled = isReadOnly || (eq.requiresReload && entry.needsReload);
        btn.innerHTML = `
          <span>${eq.category === "RANGED" ? "🔫" : eq.category === "CONSUMABLE_WEAPON" ? "🔥" : "🪓"} ${eq.name}${dualBadge}</span>
          <span class="radial-stage2-meta">射程${eq.range[0]}-${eq.range[1]} · ${eq.dice}骰 ${eq.accuracy}+ · 威${eq.damage}</span>
        `;
        btn.onclick = () => {
          radialState = null;
          interactionMode = { type: "ATTACK", slotIndex: idx, modeId: null };
          renderAll();
        };
        wrap.appendChild(btn);
      }
    });

    if (weaponCount === 0) {
      const empty = document.createElement("div");
      empty.className = "radial-meta";
      empty.textContent = "手持槽位目前沒有可用武器，請先開啟狀態面板整理裝備。";
      wrap.appendChild(empty);
    }

    const backBtn = document.createElement("button");
    backBtn.className = "btn btn-secondary btn-sm";
    backBtn.textContent = "◀ 返回主選單";
    backBtn.onclick = () => {
      radialState.stage = "MAIN";
      renderRadialMenu();
    };
    wrap.appendChild(backBtn);
    el.radialMenu.appendChild(wrap);
    positionRadialMenu();
    return;
  }

  // Stage-2: Door Picker
  if (radialState.stage === "DOOR") {
    const wrap = document.createElement("div");
    wrap.className = "radial-stage2";
    const closedDoors = getAllAdjacentLinks(st, surv.zoneId).filter(
      (x) => x.link.type === "DOOR" && !x.link.isOpen
    );
    const opener = findDoorOpenerInHands(surv, gameData);
    for (const d of closedDoors) {
      const otherName = st.zones[d.neighborId]?.name || d.neighborId;
      const isColorLocked = Boolean(d.link.lockColor && !d.link.colorUnlocked);
      const btn = document.createElement("button");
      btn.className = "radial-stage2-btn";
      btn.style.background = isColorLocked ? "#334155" : "#b45309";
      btn.disabled = isReadOnly || isColorLocked || !opener;
      btn.innerHTML = isColorLocked
        ? `<span>🔒 ${LOCK_COLOR_LABELS[String(d.link.lockColor).toUpperCase()] || d.link.lockColor}鎖 → ${otherName}</span>`
        : `<span>🚪 開門 → ${otherName}${d.link.linkedDoorGroupId ? " ⚡" : ""}</span><span class="radial-stage2-meta">${opener ? opener.eq.name : "需開門工具"}</span>`;
      btn.onclick = () => {
        radialState = null;
        dispatchAction({ type: "OPEN_DOOR", linkIndex: d.linkIndex });
      };
      wrap.appendChild(btn);
    }
    const backBtn = document.createElement("button");
    backBtn.className = "btn btn-secondary btn-sm";
    backBtn.textContent = "◀ 返回";
    backBtn.onclick = () => {
      radialState.stage = "MAIN";
      renderRadialMenu();
    };
    wrap.appendChild(backBtn);
    el.radialMenu.appendChild(wrap);
    positionRadialMenu();
    return;
  }

  // Stage-2: Active Skill Picker
  if (radialState.stage === "SKILL") {
    const wrap = document.createElement("div");
    wrap.className = "radial-stage2";
    const activeSkills = getUnlockedActiveSkills(surv);
    for (const sk of activeSkills) {
      if (sk.type === "MAKE_HIGHEST_NOISE") {
        const btn = document.createElement("button");
        btn.className = "radial-stage2-btn";
        btn.style.background = "#1d4ed8";
        btn.disabled = isReadOnly;
        btn.innerHTML = `<span>📣 ${sk.label}</span><span class="radial-stage2-meta">成為全場最大噪音</span>`;
        btn.onclick = () => {
          radialState = null;
          dispatchAction({ type: "USE_SKILL", effectId: sk.id });
        };
        wrap.appendChild(btn);
      } else if (sk.type === "GRANT_ACTION") {
        const allies = Object.values(st.survivors).filter(
          (a) => a.alive && a.id !== surv.id
        );
        for (const ally of allies) {
          const btn = document.createElement("button");
          btn.className = "radial-stage2-btn";
          btn.style.background = "#0f766e";
          btn.disabled = isReadOnly;
          btn.innerHTML = `<span>⭐ ${sk.label} → ${ally.name.split(" ")[0]}</span><span class="radial-stage2-meta">+${sk.count || 1} AP</span>`;
          btn.onclick = () => {
            radialState = null;
            dispatchAction({
              type: "USE_SKILL",
              effectId: sk.id,
              targetSurvivorId: ally.id,
            });
          };
          wrap.appendChild(btn);
        }
      } else if (sk.type === "HEAL_WOUND") {
        const targets = Object.values(st.survivors).filter(
          (a) => a.alive && a.zoneId === surv.zoneId && countSurvivorWounds(a, gameData) > 0
        );
        if (targets.length === 0) {
          const info = document.createElement("div");
          info.className = "radial-meta";
          info.textContent = `🩹 ${sk.label}：同區域目前沒有受傷的生還者`;
          wrap.appendChild(info);
        } else {
          for (const t of targets) {
            const btn = document.createElement("button");
            btn.className = "radial-stage2-btn";
            btn.style.background = "#15803d";
            btn.disabled = isReadOnly;
            btn.innerHTML = `<span>🩹 ${sk.label} → ${t.name.split(" ")[0]}</span><span class="radial-stage2-meta">治療 1 傷口</span>`;
            btn.onclick = () => {
              radialState = null;
              dispatchAction({
                type: "USE_SKILL",
                effectId: sk.id,
                targetSurvivorId: t.id,
              });
            };
            wrap.appendChild(btn);
          }
        }
      } else if (sk.type === "CLOSE_DOOR") {
        const openDoors = getAllAdjacentLinks(st, surv.zoneId).filter(
          (x) => x.link.type === "DOOR" && x.link.isOpen
        );
        if (openDoors.length === 0) {
          const info = document.createElement("div");
          info.className = "radial-meta";
          info.textContent = `🔐 ${sk.label}：相鄰沒有已開啟的門`;
          wrap.appendChild(info);
        } else {
          for (const d of openDoors) {
            const otherName = st.zones[d.neighborId]?.name || d.neighborId;
            const btn = document.createElement("button");
            btn.className = "radial-stage2-btn";
            btn.style.background = "#b45309";
            btn.disabled = isReadOnly;
            btn.innerHTML = `<span>🔐 ${sk.label} → ${otherName}</span><span class="radial-stage2-meta">${sk.apCost || 1} AP</span>`;
            btn.onclick = () => {
              radialState = null;
              dispatchAction({
                type: "USE_SKILL",
                effectId: sk.id,
                linkIndex: d.linkIndex,
              });
            };
            wrap.appendChild(btn);
          }
        }
      }
    }
    const backBtn = document.createElement("button");
    backBtn.className = "btn btn-secondary btn-sm";
    backBtn.textContent = "◀ 返回";
    backBtn.onclick = () => {
      radialState.stage = "MAIN";
      renderRadialMenu();
    };
    wrap.appendChild(backBtn);
    el.radialMenu.appendChild(wrap);
    positionRadialMenu();
    return;
  }

  // Stage-1: Main Radial Grid
  const grid = document.createElement("div");
  grid.className = "radial-grid";

  const addRadialBtn = (icon, label, sub, cls, onClick, disabled = false) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = `radial-btn ${cls || ""}`;
    b.disabled = disabled;
    b.innerHTML = `
      <span class="radial-btn-icon">${icon}</span>
      <span>${label}</span>
      ${sub ? `<span class="radial-btn-sub">${sub}</span>` : ""}
    `;
    b.onclick = onClick;
    grid.appendChild(b);
  };

  // Core 6 buttons
  addRadialBtn(
    "🏃",
    "移動",
    `${moveCost} AP`,
    "is-primary",
    () => {
      radialState = null;
      interactionMode = { type: "MOVE" };
      renderAll();
    },
    isReadOnly
  );

  addRadialBtn(
    "⚔️",
    "攻擊",
    "選武器",
    "is-danger",
    () => {
      radialState.stage = "ATTACK";
      renderRadialMenu();
    },
    isReadOnly
  );

  addRadialBtn(
    "🔍",
    "搜索",
    "1 AP",
    "is-success",
    () => {
      radialState = null;
      dispatchAction({ type: "SEARCH" });
    },
    isReadOnly
  );

  addRadialBtn(
    "🔊",
    "噪音",
    "1 AP",
    "",
    () => {
      radialState = null;
      dispatchAction({ type: "MAKE_NOISE" });
    },
    isReadOnly
  );

  addRadialBtn(
    "🎒",
    "狀態",
    "0 AP",
    "is-gold",
    () => {
      radialState = null;
      companionOpen = true;
      companionSelectedSlot = null;
      renderAll();
    },
    false
  );

  addRadialBtn(
    "⏭️",
    "結束",
    "本回合",
    "",
    () => {
      radialState = null;
      dispatchAction({ type: "END_SURVIVOR_TURN" });
    },
    isReadOnly
  );

  // Contextual: Closed Doors
  const closedDoors = getAllAdjacentLinks(st, surv.zoneId).filter(
    (x) => x.link.type === "DOOR" && !x.link.isOpen
  );
  if (closedDoors.length > 0) {
    const opener = findDoorOpenerInHands(surv, gameData);
    addRadialBtn(
      "🚪",
      "開門",
      closedDoors.length > 1 ? `${closedDoors.length} 扇` : opener ? opener.eq.name : "需工具",
      "is-gold",
      () => {
        if (closedDoors.length === 1 && !(closedDoors[0].link.lockColor && !closedDoors[0].link.colorUnlocked)) {
          radialState = null;
          dispatchAction({ type: "OPEN_DOOR", linkIndex: closedDoors[0].linkIndex });
        } else {
          radialState.stage = "DOOR";
          renderRadialMenu();
        }
      },
      isReadOnly || (closedDoors.length === 1 && (!opener || Boolean(closedDoors[0].link.lockColor && !closedDoors[0].link.colorUnlocked)))
    );
  }

  // Contextual: Objectives
  const zoneObjs = currentZone?.objectives || [];
  if (zoneObjs.length > 0) {
    addRadialBtn(
      "★",
      "拿目標",
      zoneObjs[0].name.slice(0, 5),
      "is-success",
      () => {
        radialState = null;
        dispatchAction({ type: "PICKUP_OBJECTIVE", objectiveId: zoneObjs[0].id });
      },
      isReadOnly
    );
  }

  // Contextual: Destructible Spawn Point
  if (currentZone?.spawnPoint && currentZone.destructible) {
    addRadialBtn(
      "💥",
      "摧毀起點",
      enemiesHere.length > 0 ? "需清怪" : "1 AP",
      "is-danger",
      () => {
        radialState = null;
        dispatchAction({ type: "DESTROY_SPAWN_POINT" });
      },
      isReadOnly || enemiesHere.length > 0
    );
  }

  // Contextual: Vehicles
  const allVehicles = getVehiclesArray(st);
  const currentVehicle = surv.inVehicleId
    ? allVehicles.find((v) => v.id === surv.inVehicleId)
    : null;
  const zoneVehicles = allVehicles.filter((v) => v.zoneId === surv.zoneId);

  if (currentVehicle) {
    addRadialBtn(
      "🚶",
      "下車",
      "1 AP",
      "is-vehicle",
      () => {
        radialState = null;
        dispatchAction({ type: "EXIT_VEHICLE", vehicleId: currentVehicle.id });
      },
      isReadOnly
    );

    const canDrive =
      scenario.allowDriving !== false && currentVehicle.drivable !== false;
    addRadialBtn(
      "🚗",
      "駕車撞擊",
      canDrive ? "1 AP" : "禁駕",
      "is-danger",
      () => {
        radialState = null;
        interactionMode = { type: "DRIVE_RAM", vehicleId: currentVehicle.id };
        renderAll();
      },
      isReadOnly || !canDrive
    );
  } else if (zoneVehicles.length > 0) {
    const v = zoneVehicles[0];
    addRadialBtn(
      "🚗",
      "上車",
      v.name.slice(0, 4),
      "is-vehicle",
      () => {
        radialState = null;
        dispatchAction({ type: "ENTER_VEHICLE", vehicleId: v.id });
      },
      isReadOnly
    );
  }

  if (zoneVehicles.length > 0) {
    const v = zoneVehicles[0];
    if (!v.searchExhausted) {
      addRadialBtn(
        "🔎",
        "搜車",
        enemiesHere.length > 0 ? "有敵" : "1 AP",
        "is-success",
        () => {
          radialState = null;
          dispatchAction({ type: "SEARCH_VEHICLE", vehicleId: v.id });
        },
        isReadOnly || enemiesHere.length > 0
      );
    }

    if (v.cargoCapacity > 0) {
      const cargoItems = v.cargoItems || [];
      const matchingSlotIdx = surv.slots.findIndex((slot) => {
        if (!slot) return false;
        const eq = gameData.equipments[slot.itemId];
        if (!eq || eq.category === "WOUND") return false;
        if (Array.isArray(v.cargoTags) && v.cargoTags.length > 0) {
          return (eq.tags || []).some((t) => v.cargoTags.includes(t));
        }
        return true;
      });
      if (matchingSlotIdx !== -1 && cargoItems.length < v.cargoCapacity) {
        addRadialBtn(
          "📦",
          "裝貨",
          `${cargoItems.length}/${v.cargoCapacity}`,
          "is-gold",
          () => {
            radialState = null;
            dispatchAction({
              type: "LOAD_CARGO",
              vehicleId: v.id,
              slotIndex: matchingSlotIdx,
            });
          },
          isReadOnly
        );
      }
      if (cargoItems.length > 0) {
        addRadialBtn(
          "📤",
          "卸貨",
          "1 AP",
          "",
          () => {
            radialState = null;
            dispatchAction({
              type: "UNLOAD_CARGO",
              vehicleId: v.id,
              cargoIndex: 0,
            });
          },
          isReadOnly
        );
      }
    }
  }

  // Contextual: Reload needed
  const reloadIdx = surv.slots.findIndex((s) => s && s.needsReload);
  if (reloadIdx !== -1) {
    addRadialBtn(
      "🔄",
      "裝填",
      "1 AP",
      "is-gold",
      () => {
        radialState = null;
        dispatchAction({ type: "RELOAD", slotIndex: reloadIdx });
      },
      isReadOnly
    );
  }

  // Contextual: Craft
  const craftPair = findCraftablePair(surv, gameData);
  if (craftPair) {
    const resEq = gameData.equipments[craftPair.resultId];
    addRadialBtn(
      "🧪",
      "合成",
      resEq?.name?.slice(0, 4) || "道具",
      "is-gold",
      () => {
        radialState = null;
        dispatchAction({
          type: "CRAFT",
          slotA: craftPair.slotA,
          slotB: craftPair.slotB,
        });
      },
      isReadOnly
    );
  }

  // Contextual: Active Skills
  const activeSkills = getUnlockedActiveSkills(surv);
  if (activeSkills.length > 0) {
    addRadialBtn(
      "✨",
      "主動技能",
      `${activeSkills.length} 項`,
      "is-primary",
      () => {
        radialState.stage = "SKILL";
        renderRadialMenu();
      },
      isReadOnly
    );
  }

  el.radialMenu.appendChild(grid);

  if (surv.id !== st.activeSurvivorId && st.activeSurvivorId) {
    const retBtn = document.createElement("button");
    retBtn.className = "btn btn-gold btn-sm";
    retBtn.textContent = "返回當前行動角色";
    retBtn.onclick = () => {
      radialState = null;
      dispatchAction({ type: "RETURN_TO_ACTIVE" });
    };
    el.radialMenu.appendChild(retBtn);
  }

  positionRadialMenu();
}

function renderCompanionDrawer() {
  if (!companionOpen) {
    el.companionDrawer.classList.add("hidden");
    return;
  }

  const st = engine.state;
  const surv =
    st.survivors[st.inspectedSurvivorId] || st.survivors[st.activeSurvivorId];
  if (!surv) {
    el.companionDrawer.classList.add("hidden");
    return;
  }

  el.companionDrawer.classList.remove("hidden");
  const isReadOnly =
    surv.id !== st.activeSurvivorId ||
    !surv.alive ||
    surv.turnDone ||
    st.phase !== "PLAYER_PHASE" ||
    Boolean(st.pendingDecision);

  const isUnlocked = !isReadOnly && Boolean(surv.reorganizeSessionActive);
  const card = el.companionDrawer.querySelector(".companion-card");
  if (card) card.classList.toggle("is-unlocked", isUnlocked);

  // Badge
  if (isUnlocked) {
    el.companionReorgBadge.textContent = "🔓 整理 / 交易已解鎖 (0 AP 自由操作)";
    el.companionReorgBadge.className = "reorg-badge unlocked";
  } else {
    el.companionReorgBadge.textContent = "👁️ 0 AP 唯讀檢視模式";
    el.companionReorgBadge.className = "reorg-badge";
  }

  // XP Track Bar (Blue 0-6, Yellow 7-18, Orange 19-42, Red 43+)
  const xp = surv.xp || 0;
  const pct = Math.min(100, Math.round((xp / 43) * 100));
  const tier =
    (gameData.dangerLevels || [])
      .slice()
      .reverse()
      .find((d) => xp >= d.minXp) || { label: "藍色警戒", color: "#3b82f6" };

  el.companionXpTrack.innerHTML = `
    <span class="xp-label" style="color:${tier.color}">${tier.label} · XP ${xp}</span>
    <div class="xp-bar" title="藍 0-6 · 黃 7-18 · 橙 19-42 · 紅 43+">
      <div class="xp-seg xp-seg-blue"></div>
      <div class="xp-seg xp-seg-yellow"></div>
      <div class="xp-seg xp-seg-orange"></div>
      <div class="xp-seg xp-seg-red"></div>
      <div class="xp-fill" style="width:${pct}%"></div>
    </div>
  `;

  // Left: Portrait, Identity, Wounds, Skills
  const shortLabel = (surv.visual?.label || surv.name || "?").slice(0, 2);
  el.companionPortrait.style.background = surv.visual?.color || "#38bdf8";
  el.companionPortrait.textContent = shortLabel;

  const zoneName = st.zones[surv.zoneId]?.name || surv.zoneId;
  el.companionIdentity.innerHTML = `
    <strong>${surv.name}</strong>
    <span>${zoneName} · AP ${surv.resources.ap}/${surv.resources.maxAp}</span>
  `;

  const wounds = countSurvivorWounds(surv, gameData);
  const hearts = [];
  for (let i = 0; i < surv.maxWounds; i++) {
    hearts.push(i < surv.maxWounds - wounds ? "❤️" : "🖤");
  }
  el.companionWounds.innerHTML = `<span>${hearts.join(" ")}</span><span>傷口 ${wounds}/${surv.maxWounds}</span>`;

  const unlocked = getSurvivorUnlockedEffects(surv, gameData);
  el.companionSkills.innerHTML = unlocked
    .map((ef) => `<span class="skill-tag">${ef.label}</span>`)
    .join("");

  // Center: HAND & RESERVE slots
  el.companionHandSlots.innerHTML = "";
  el.companionReserveSlots.innerHTML = "";

  surv.slotTypes.forEach((slotType, idx) => {
    const entry = surv.slots[idx];
    const eq = entry ? gameData.equipments[entry.itemId] : null;
    const isWound = eq?.category === "WOUND";

    const slotCard = document.createElement("div");
    slotCard.className = "slot-card";
    if (slotType === "HAND") slotCard.classList.add("is-hand");
    if (isWound) slotCard.classList.add("is-wound");
    if (isUnlocked && !isWound) slotCard.classList.add("is-selectable");
    if (isUnlocked && companionSelectedSlot === idx) slotCard.classList.add("is-selected");

    const metaParts = [];
    if (eq) {
      if (eq.range) metaParts.push(`${eq.range[0]}-${eq.range[1]}格`);
      if (eq.dice) metaParts.push(`${eq.dice}骰 ${eq.accuracy}+`);
      if (eq.damage) metaParts.push(`威${eq.damage}`);
      if (eq.canOpenDoor) metaParts.push("可開門");
      if (entry.needsReload) metaParts.push("⚠需裝填");
    }

    slotCard.innerHTML = `
      <div class="slot-card-top">
        <span class="slot-card-name">${eq ? eq.name : "（空槽）"}</span>
        <span class="slot-card-meta">#${idx + 1}</span>
      </div>
      <div class="slot-card-meta">${metaParts.join(" · ") || (slotType === "HAND" ? "手持格" : "背包格")}</div>
      <div class="slot-card-actions"></div>
    `;

    const actionsDiv = slotCard.querySelector(".slot-card-actions");

    if (isUnlocked && !isWound) {
      slotCard.onclick = (ev) => {
        if (ev.target.tagName === "BUTTON") return;
        if (companionSelectedSlot === null) {
          companionSelectedSlot = idx;
          renderCompanionDrawer();
        } else if (companionSelectedSlot === idx) {
          companionSelectedSlot = null;
          renderCompanionDrawer();
        } else {
          const fromSlot = companionSelectedSlot;
          companionSelectedSlot = null;
          dispatchAction({
            type: "REORGANIZE_OR_TRADE",
            fromSlot,
            toSlot: idx,
          });
        }
      };

      if (entry && !eq?.nonDiscardable) {
        const dropBtn = document.createElement("button");
        dropBtn.className = "btn btn-secondary btn-sm";
        dropBtn.textContent = "🗑 棄";
        dropBtn.onclick = (ev) => {
          ev.stopPropagation();
          companionSelectedSlot = null;
          dispatchAction({ type: "DISCARD_ITEM", slotIndex: idx });
        };
        actionsDiv.appendChild(dropBtn);
      }
    }

    if (slotType === "HAND") {
      el.companionHandSlots.appendChild(slotCard);
    } else {
      el.companionReserveSlots.appendChild(slotCard);
    }
  });

  // Same-Zone Teammate Trade Pane (only when unlocked & at least 1 alive teammate in same zone)
  const sameZoneAllies = Object.values(st.survivors).filter(
    (a) => a.alive && a.id !== surv.id && a.zoneId === surv.zoneId
  );

  if (isUnlocked && sameZoneAllies.length > 0) {
    el.companionTradePane.classList.remove("hidden");
    if (!sameZoneAllies.some((a) => a.id === companionTradePartnerId)) {
      companionTradePartnerId = sameZoneAllies[0].id;
    }

    el.companionTradeSelect.innerHTML = "";
    for (const ally of sameZoneAllies) {
      const opt = document.createElement("option");
      opt.value = ally.id;
      opt.textContent = ally.name.split(" ")[0];
      el.companionTradeSelect.appendChild(opt);
    }
    el.companionTradeSelect.value = companionTradePartnerId;

    const partner = st.survivors[companionTradePartnerId];
    el.companionTradeSlots.innerHTML = "";
    if (partner) {
      partner.slotTypes.forEach((sType, pIdx) => {
        const pEntry = partner.slots[pIdx];
        const pEq = pEntry ? gameData.equipments[pEntry.itemId] : null;
        const isWound = pEq?.category === "WOUND";

        const btn = document.createElement("button");
        btn.className = "trade-slot-btn";
        btn.disabled = isWound;
        btn.innerHTML = `
          <span>${sType === "HAND" ? "✋" : "🎒"} ${pEq ? pEq.name : "（空）"}</span>
          <span class="slot-card-meta">${companionSelectedSlot !== null ? "⇄ 交換" : "點擊交易"}</span>
        `;
        btn.onclick = () => {
          let fromSlot = companionSelectedSlot;
          if (fromSlot === null) {
            // Pick first empty slot on current survivor to receive item, or slot 0
            const emptyIdx = surv.slots.findIndex((s) => !s);
            fromSlot = emptyIdx !== -1 ? emptyIdx : 0;
          }
          companionSelectedSlot = null;
          dispatchAction({
            type: "REORGANIZE_OR_TRADE",
            fromSlot,
            targetSurvivorId: partner.id,
            toSlot: pIdx,
          });
        };
        el.companionTradeSlots.appendChild(btn);
      });
    }
  } else {
    el.companionTradePane.classList.add("hidden");
  }

  // Footer Action Bar
  el.companionFooter.innerHTML = "";
  const leftGroup = document.createElement("div");
  leftGroup.style.display = "flex";
  leftGroup.style.gap = "8px";
  leftGroup.style.flexWrap = "wrap";

  if (!isReadOnly) {
    if (!isUnlocked) {
      const unlockBtn = document.createElement("button");
      unlockBtn.className = "btn btn-gold";
      const hasFreeReorg = Boolean(surv.freeReorganizeAvailable || surv.freeReorganize);
      unlockBtn.textContent = hasFreeReorg
        ? "🔓 免費解鎖整理 / 交易 (0 AP)"
        : "🔓 解鎖整理 / 交易 (1 AP)";
      unlockBtn.disabled = !hasFreeReorg && surv.resources.ap < 1;
      unlockBtn.onclick = () => {
        companionSelectedSlot = null;
        dispatchAction({ type: "UNLOCK_REORGANIZE" });
      };
      leftGroup.appendChild(unlockBtn);
    } else {
      const lockBtn = document.createElement("button");
      lockBtn.className = "btn btn-success";
      lockBtn.textContent = "✅ 完成整理（鎖定）";
      lockBtn.onclick = () => {
        companionSelectedSlot = null;
        dispatchAction({ type: "LOCK_REORGANIZE" });
      };
      leftGroup.appendChild(lockBtn);
    }

    const craftPair = findCraftablePair(surv, gameData);
    if (craftPair) {
      const resEq = gameData.equipments[craftPair.resultId];
      const craftBtn = document.createElement("button");
      craftBtn.className = "btn btn-gold";
      craftBtn.textContent = `🧪 合成：${resEq?.name || craftPair.resultId} (1 AP)`;
      craftBtn.onclick = () => {
        companionSelectedSlot = null;
        dispatchAction({
          type: "CRAFT",
          slotA: craftPair.slotA,
          slotB: craftPair.slotB,
        });
      };
      leftGroup.appendChild(craftBtn);
    }
  } else if (surv.id !== st.activeSurvivorId && st.activeSurvivorId) {
    const retBtn = document.createElement("button");
    retBtn.className = "btn btn-gold";
    retBtn.textContent = "返回當前行動角色";
    retBtn.onclick = () => {
      companionSelectedSlot = null;
      dispatchAction({ type: "RETURN_TO_ACTIVE" });
    };
    leftGroup.appendChild(retBtn);
  }

  const hint = document.createElement("span");
  hint.className = "slot-card-meta";
  hint.textContent = isUnlocked
    ? companionSelectedSlot !== null
      ? `已選槽位 #${companionSelectedSlot + 1}：點擊另一格或隊友格位交換（0 AP）`
      : "點擊任一格位選擇，再點擊目標格位即可免費交換或交易"
    : "◀ ▶ 可 0 AP 自由切換檢視隊友裝備與技能";

  el.companionFooter.appendChild(leftGroup);
  el.companionFooter.appendChild(hint);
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
        const zName =
          engine?.state?.zones?.[scenario.targetZoneId]?.name ||
          scenario.targetZoneId;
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

  el.missionBriefing.innerHTML = `
    <div><strong>${title}</strong> ${missionDef?.difficulty ? `(${missionDef.difficulty})` : ""}</div>
    <div>勝利條件：<strong>${formatVictorySummary(scenario)}</strong></div>
  `;
}

function renderLogs() {
  if (!el.combatLog) return;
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
      el.modalMessage.textContent = `已有 ${st.escapedZombies} 隻喪屍逃離（上限 ${scenario.maxEscapedZombies}），任務失敗！`;
    } else {
      el.modalMessage.textContent = "所有生還者均已陣亡。";
    }
    el.modalOptions.innerHTML = "";
    const btn = document.createElement("button");
    btn.className = "btn btn-gold";
    btn.textContent = "重新開始此任務";
    btn.onclick = () => {
      clearLocalStorageSave();
      startMission(currentMissionId);
    };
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

  if (dec.type === "CHOOSE_LEVEL_SKILL") {
    const surv = st.survivors[dec.survivorId];
    const tierName = TIER_LABELS[dec.tierId] || dec.tierId;
    el.modalTitle.textContent = `⬆️ ${surv?.name || "生還者"} 晉升【${tierName}】— 選擇技能`;
    for (const skillId of dec.skillIds || []) {
      const ef = gameData.effects?.[skillId] || { label: skillId, type: "" };
      const btn = document.createElement("button");
      btn.className = "skill-choice-btn";
      btn.innerHTML = `
        <span class="skill-choice-name">✨ ${ef.label || skillId}</span>
        <span class="skill-choice-desc">${ef.type || "特殊技能"} (${skillId})</span>
      `;
      btn.onclick = () =>
        dispatchAction({ type: "RESOLVE_SKILL_CHOICE", skillId });
      el.modalOptions.appendChild(btn);
    }
  } else if (dec.type === "ASSIGN_WOUND_TARGET") {
    el.modalTitle.textContent = `🩸 指派承傷生還者（剩餘 ${dec.remainingWounds} 點傷害）`;
    for (const sId of dec.candidateIds) {
      const s = st.survivors[sId];
      if (!s || !s.alive) continue;
      const wounds = countSurvivorWounds(s, gameData);

      const btn = document.createElement("button");
      btn.className = "btn btn-danger";
      btn.textContent = `${s.name} 承受 1 點傷害（目前傷口 ${wounds}/${s.maxWounds}）`;
      btn.onclick = () =>
        dispatchAction({ type: "RESOLVE_WOUND_TARGET", survivorId: sId });
      el.modalOptions.appendChild(btn);

      const negateItem = findNegateWoundItemSlot(s, gameData);
      if (negateItem) {
        const shieldBtn = document.createElement("button");
        shieldBtn.className = "btn btn-success";
        shieldBtn.textContent = `🛡️ ${s.name} 免費棄掉【${negateItem.eq.name}】（0 AP 抵消 1 傷）`;
        shieldBtn.onclick = () =>
          dispatchAction({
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
        dispatchAction({ type: "RESOLVE_DISCARD_SLOT", slotIndex: slotIdx });
      el.modalOptions.appendChild(btn);
    }
    if (dec.allowDropIncoming) {
      const dropBtn = document.createElement("button");
      dropBtn.className = "btn btn-danger";
      dropBtn.textContent = "放棄剛獲得的新道具";
      dropBtn.onclick = () =>
        dispatchAction({ type: "RESOLVE_DISCARD_SLOT", dropIncoming: true });
      el.modalOptions.appendChild(dropBtn);
    }
  } else if (dec.type === "OFFER_REROLL") {
    el.modalTitle.textContent = "🎲 是否使用重擲機會？";
    dec.rerollSources.forEach((src, idx) => {
      const btn = document.createElement("button");
      btn.className = "btn btn-gold";
      btn.textContent = `使用【${src.label}】重擲全部骰子`;
      btn.onclick = () =>
        dispatchAction({ type: "RESOLVE_REROLL", doReroll: true, sourceIndex: idx });
      el.modalOptions.appendChild(btn);
    });
    const skipBtn = document.createElement("button");
    skipBtn.className = "btn btn-secondary";
    skipBtn.textContent = "維持目前擲骰結果";
    skipBtn.onclick = () =>
      dispatchAction({ type: "RESOLVE_REROLL", doReroll: false });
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
        dispatchAction({ type: "RESOLVE_ATTACK_TARGET", enemyInstanceId: eInstId });
      el.modalOptions.appendChild(btn);
    }
  } else if (dec.type === "CHOOSE_BOSS_DIRECTION") {
    el.modalTitle.textContent = "👹 選擇 BOSS 移動方向";
    for (const zId of dec.firstSteps) {
      const btn = document.createElement("button");
      btn.className = "btn btn-gold";
      btn.textContent = `朝【${st.zones[zId]?.name}】推進`;
      btn.onclick = () =>
        dispatchAction({ type: "RESOLVE_BOSS_DIRECTION", targetZoneId: zId });
      el.modalOptions.appendChild(btn);
    }
  }
}

// =========================================================================
// Canvas Interaction: Click / Tap vs Mouse Drag-Pan / Wheel Zoom / Touch Pinch
// =========================================================================

function handleCanvasTap(screenX, screenY) {
  if (!engine || !renderer) return;
  const st = engine.state;

  // 1. If in an active targeting mode, hit-test zone and dispatch
  if (interactionMode) {
    const zoneId = renderer.hitTestZone(screenX, screenY, st);
    if (!zoneId) {
      interactionMode = null;
      renderAll();
      return;
    }
    const validZones = new Set(getHighlightZones());
    if (!validZones.has(zoneId)) {
      showToast("目標區域不在有效範圍內", "warn");
      return;
    }

    if (interactionMode.type === "MOVE") {
      interactionMode = null;
      dispatchAction({ type: "MOVE", targetZoneId: zoneId });
    } else if (interactionMode.type === "DRIVE_RAM") {
      const { vehicleId } = interactionMode;
      interactionMode = null;
      dispatchAction({ type: "DRIVE_RAM", vehicleId, targetZoneId: zoneId });
    } else if (interactionMode.type === "ATTACK") {
      const { slotIndex, modeId } = interactionMode;
      interactionMode = null;
      dispatchAction({ type: "ATTACK", slotIndex, modeId, targetZoneId: zoneId });
    }
    return;
  }

  // 2. Hit-test alive survivor billboard -> select/inspect & open radial menu
  const survId = renderer.hitTestSurvivor(screenX, screenY, st);
  if (survId) {
    const surv = st.survivors[survId];
    if (surv) {
      if (!st.activeLocked && surv.alive && !surv.turnDone && st.phase === "PLAYER_PHASE") {
        dispatchAction({ type: "SELECT_SURVIVOR", survivorId: survId });
      } else {
        dispatchAction({ type: "INSPECT_SURVIVOR", survivorId: survId });
      }
      radialState = {
        survivorId: survId,
        stage: "MAIN",
        screenX,
        screenY,
      };
      renderAll();
      return;
    }
  }

  // 3. Clicking empty board space dismisses open radial menu
  if (radialState) {
    radialState = null;
    renderAll();
  }
}

// Mouse drag-pan & click
let mouseState = null;

el.canvas.addEventListener("mousedown", (ev) => {
  if (ev.button !== 0) return;
  mouseState = {
    startX: ev.clientX,
    startY: ev.clientY,
    lastX: ev.clientX,
    lastY: ev.clientY,
    dragging: false,
  };
});

window.addEventListener("mousemove", (ev) => {
  if (!mouseState || !renderer) return;
  const dx = ev.clientX - mouseState.lastX;
  const dy = ev.clientY - mouseState.lastY;
  const totalDist = Math.hypot(
    ev.clientX - mouseState.startX,
    ev.clientY - mouseState.startY
  );
  if (totalDist >= 6) {
    mouseState.dragging = true;
  }
  if (mouseState.dragging) {
    renderer.panBy(dx, dy);
    mouseState.lastX = ev.clientX;
    mouseState.lastY = ev.clientY;
    renderCanvasOnly();
  }
});

window.addEventListener("mouseup", (ev) => {
  if (!mouseState) return;
  const wasDragging = mouseState.dragging;
  mouseState = null;
  if (!wasDragging && ev.target === el.canvas) {
    const rect = el.canvas.getBoundingClientRect();
    handleCanvasTap(ev.clientX - rect.left, ev.clientY - rect.top);
  }
});

// Wheel zoom toward cursor
el.canvas.addEventListener(
  "wheel",
  (ev) => {
    if (!renderer) return;
    ev.preventDefault();
    const rect = el.canvas.getBoundingClientRect();
    const px = ev.clientX - rect.left;
    const py = ev.clientY - rect.top;
    const factor = ev.deltaY < 0 ? 1.12 : 0.89;
    renderer.setZoom(renderer.camera.zoom * factor, px, py);
    renderCanvasOnly();
  },
  { passive: false }
);

// Touch 1-finger pan & 2-finger pinch zoom
let touchState = null;

el.canvas.addEventListener(
  "touchstart",
  (ev) => {
    if (!renderer) return;
    if (ev.touches.length === 1) {
      const t = ev.touches[0];
      touchState = {
        mode: "PAN",
        startX: t.clientX,
        startY: t.clientY,
        lastX: t.clientX,
        lastY: t.clientY,
        moved: false,
      };
    } else if (ev.touches.length === 2) {
      const t0 = ev.touches[0];
      const t1 = ev.touches[1];
      touchState = {
        mode: "PINCH",
        moved: true,
        lastDist: Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY),
        lastMidX: (t0.clientX + t1.clientX) / 2,
        lastMidY: (t0.clientY + t1.clientY) / 2,
      };
    }
  },
  { passive: true }
);

el.canvas.addEventListener(
  "touchmove",
  (ev) => {
    if (!touchState || !renderer) return;
    ev.preventDefault();
    if (ev.touches.length === 1 && touchState.mode === "PAN") {
      const t = ev.touches[0];
      const dist = Math.hypot(
        t.clientX - touchState.startX,
        t.clientY - touchState.startY
      );
      if (dist >= 10) touchState.moved = true;
      if (touchState.moved) {
        renderer.panBy(t.clientX - touchState.lastX, t.clientY - touchState.lastY);
        touchState.lastX = t.clientX;
        touchState.lastY = t.clientY;
        renderCanvasOnly();
      }
    } else if (ev.touches.length === 2) {
      const t0 = ev.touches[0];
      const t1 = ev.touches[1];
      const dist = Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY);
      const midX = (t0.clientX + t1.clientX) / 2;
      const midY = (t0.clientY + t1.clientY) / 2;

      if (touchState.mode !== "PINCH") {
        touchState = {
          mode: "PINCH",
          moved: true,
          lastDist: dist,
          lastMidX: midX,
          lastMidY: midY,
        };
        return;
      }

      const rect = el.canvas.getBoundingClientRect();
      if (touchState.lastDist > 5) {
        const scale = dist / touchState.lastDist;
        renderer.setZoom(
          renderer.camera.zoom * scale,
          midX - rect.left,
          midY - rect.top
        );
      }
      renderer.panBy(midX - touchState.lastMidX, midY - touchState.lastMidY);
      touchState.lastDist = dist;
      touchState.lastMidX = midX;
      touchState.lastMidY = midY;
      renderCanvasOnly();
    }
  },
  { passive: false }
);

el.canvas.addEventListener("touchend", (ev) => {
  if (!touchState) return;
  if (touchState.mode === "PAN" && !touchState.moved && ev.changedTouches.length > 0) {
    const t = ev.changedTouches[0];
    const rect = el.canvas.getBoundingClientRect();
    handleCanvasTap(t.clientX - rect.left, t.clientY - rect.top);
  }
  if (ev.touches.length === 0) {
    touchState = null;
  }
});

// Window resize -> keep 100% viewport crisp
window.addEventListener("resize", () => {
  if (!renderer || !engine) return;
  renderer.fitBoardToViewport(engine.state);
  renderAll();
});

// =========================================================================
// Top-Bar & Drawer Event Listeners
// =========================================================================

el.missionSelector?.addEventListener("change", () => {
  clearLocalStorageSave();
  startMission(el.missionSelector.value);
});

el.btnEndPhase?.addEventListener("click", () => {
  interactionMode = null;
  radialState = null;
  dispatchAction({ type: "END_PLAYER_PHASE" });
});

el.btnRotateBoard?.addEventListener("click", () => {
  if (!renderer || !engine) return;
  renderer.rotateCamera(90);
  renderer.fitBoardToViewport(engine.state);
  renderCanvasOnly();
});

el.btnFitView?.addEventListener("click", () => {
  if (!renderer || !engine) return;
  renderer.fitBoardToViewport(engine.state);
  renderCanvasOnly();
});

el.btnVisualMode?.addEventListener("click", () => {
  if (!renderer) return;
  currentVisualMode = renderer.toggleVisualMode();
  updateTopIcons();
  renderCanvasOnly();
});

el.btnCalibration?.addEventListener("click", () => {
  if (!renderer) return;
  const on = renderer.toggleCalibrationMode();
  updateTopIcons();
  renderCanvasOnly();
  showToast(on ? "📐 已開啟座標校準模式" : "📐 已關閉座標校準模式");
});

el.btnToggleLog?.addEventListener("click", () => {
  const willOpen = el.logDrawer.classList.contains("hidden");
  el.logDrawer.classList.toggle("hidden", !willOpen);
  el.btnToggleLog.classList.toggle("is-active", willOpen);
  if (willOpen) {
    el.qaDrawer.classList.add("hidden");
    el.btnToggleQa.classList.remove("is-active");
  }
});

el.btnCloseLog?.addEventListener("click", () => {
  el.logDrawer.classList.add("hidden");
  el.btnToggleLog.classList.remove("is-active");
});

el.btnClearLog?.addEventListener("click", () => {
  if (!engine) return;
  engine.state.logs = [];
  renderLogs();
});

el.btnToggleQa?.addEventListener("click", () => {
  const willOpen = el.qaDrawer.classList.contains("hidden");
  el.qaDrawer.classList.toggle("hidden", !willOpen);
  el.btnToggleQa.classList.toggle("is-active", willOpen);
  if (willOpen) {
    el.logDrawer.classList.add("hidden");
    el.btnToggleLog.classList.remove("is-active");
  }
});

el.btnCloseQa?.addEventListener("click", () => {
  el.qaDrawer.classList.add("hidden");
  el.btnToggleQa.classList.remove("is-active");
});

el.btnReset?.addEventListener("click", () => {
  clearLocalStorageSave();
  startMission(currentMissionId);
  showToast("🔄 已重置戰局並清除自動存檔");
});

// Companion Drawer Navigation (0 AP free switching)
function cycleCompanionSurvivor(delta) {
  if (!engine) return;
  const ids = Object.keys(engine.state.survivors);
  if (ids.length === 0) return;
  const curId =
    engine.state.inspectedSurvivorId || engine.state.activeSurvivorId || ids[0];
  const idx = Math.max(0, ids.indexOf(curId));
  const nextId = ids[(idx + delta + ids.length) % ids.length];
  companionSelectedSlot = null;
  dispatchAction({ type: "INSPECT_SURVIVOR", survivorId: nextId });
}

el.btnCompanionPrev?.addEventListener("click", () => cycleCompanionSurvivor(-1));
el.btnCompanionNext?.addEventListener("click", () => cycleCompanionSurvivor(1));
el.btnCloseCompanion?.addEventListener("click", () => {
  companionOpen = false;
  companionSelectedSlot = null;
  renderAll();
});

el.companionTradeSelect?.addEventListener("change", () => {
  companionTradePartnerId = el.companionTradeSelect.value;
  renderCompanionDrawer();
});

// QA Debug Drawer Controls
el.qaGiveItem?.addEventListener("click", () => {
  dispatchAction({
    type: "QA_GIVE_ITEM",
    survivorId: engine.state.inspectedSurvivorId,
    itemId: el.qaItemSelect.value,
  });
});

el.qaForceSpawn?.addEventListener("click", () => {
  dispatchAction({
    type: "QA_FORCE_SPAWN_CARD",
    cardNo: Number(el.qaSpawnSelect.value),
  });
});

el.qaAddXp?.addEventListener("click", () => {
  dispatchAction({
    type: "QA_ADD_XP",
    survivorId: engine.state.inspectedSurvivorId,
    amount: 7,
  });
});

el.qaAddXp19?.addEventListener("click", () => {
  dispatchAction({
    type: "QA_ADD_XP",
    survivorId: engine.state.inspectedSurvivorId,
    amount: 19,
  });
});

el.qaSpawnHorde?.addEventListener("click", () => {
  if (!engine) return;
  const st = engine.state;
  const surv = st.survivors[st.inspectedSurvivorId] || st.survivors[st.activeSurvivorId];
  const targetZoneId = surv?.zoneId || Object.keys(st.zones)[0];
  const enemyId = gameData.enemies?.walker ? "walker" : Object.keys(gameData.enemies)[0];
  const res = dispatchAction({
    type: "QA_SPAWN_HORDE",
    zoneId: targetZoneId,
    enemyId,
    count: 28,
  });
  if (res?.ok !== false) {
    showToast("🧟 已在當前區域生成 28 隻屍潮（環狀包圍測試）");
  }
});

bootstrap();
