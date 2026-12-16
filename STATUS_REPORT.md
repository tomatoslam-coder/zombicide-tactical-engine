# STATUS_REPORT — Spec 01 + 官方十個任務系統（Missions 01–10）與 NB3 實物素材接入

**狀態**：✅ 已完成並通過全部 18 組自動化規則測試、零硬編碼靜態檢查與瀏覽器實機驗收  
**日期**：2026-12-16  
**資料包版本**：`data/modern_zombie_pack.json`（v2.1.0）+ `data/missions_01_10.json` + `data/asset_manifest.json`（34 份實物版塊與標記素材）

---

## 一、 本次 `/swarm` 並行交付清單

| 檔案路徑 | 職責與新增內容 | 狀態 |
| :--- | :--- | :--- |
| `data/asset_manifest.json` | 映射全部 34 份 Google Drive 實物素材（18 張 Web 安全命名版塊 `assets/board/tile_*.jpg` + 16 種門禁／目標／噪音／載具／起點／撤離點標記） | ✅ |
| `data/missions_01_10.json` | 官方十個任務完整資料定義（`mission_01` 街區 ～ `mission_10` 小鎮），含 840×540 不重疊區域佈局、版塊底圖配置、載具、暗置目標池、顏色門鎖、感應門與擴充勝利條件 | ✅ |
| `js/core/engine.js` | 新增 `CoreEngine.applyMission()` 任務覆蓋載入、暗置目標池洗混、顏色解鎖與刷怪點激活、喪屍逃脫計數與失敗判定、可摧毀起點、全 8 種擴充勝利條件與載具 Action 分發 | ✅ |
| `js/core/topology.js` | 新增目標物 `HEAL_1_WOUND` / `RECRUIT_RANDOM_SURVIVOR` / `unlocksColor`、顏色門鎖檢定、感應門連動開啟（`linkedDoorGroupId`）、摧毀刷怪點及載具上下車／搜刮／裝卸貨倉 | ✅ |
| `js/core/combat.js` | 排除車內生還者受遠攻誤傷、新增 `resolveVehicleDriveRam()` 駕車撞擊管線（起終點逐一擲骰 `4+` 傷 1，遵循官方遠攻優先序） | ✅ |
| `js/ui/renderer.js` | 升級 NB3 實物素材渲染器（`imageSmoothingEnabled = false`），支援「實物素材 / 白盒模式」即時切換、版塊底圖疊加、顏色門鎖／感應門／目標／噪音／載具（乘客與貨倉計數）精靈圖渲染 | ✅ |
| `js/ui/hud.js` / `index.html` / `styles/main.css` | 新增任務 01–10 下拉切換器、視覺模式切換鈕、任務簡報列、喪屍逃離計數徽章、顏色門鎖提示、摧毀起點與完整載具操作按鈕 | ✅ |
| `tests/run_tests.mjs` | 擴充至 **18 組確定性自動化測試**，覆蓋全部 8 項 Spec 01 驗收標準與全部官方 10 任務／載具／門鎖／逃脫規則 | ✅ |

---

## 二、 驗收與品質檢查紀錄

1. **自動化規則測試 (`node tests/run_tests.mjs`)**：✅ **18 / 18 全數通過**。
2. **零硬編碼靜態檢查 (`rg` 掃描 `js/core/`)**：✅ **0 筆匹配**（確保核心引擎 100% 數據驅動）。
3. **瀏覽器實機驗收 (`http://localhost:8088`)**：
   - ✅ 任務 03（喪屍城中的24小時競賽）：實測警車／跑車精靈圖渲染、生還者上車（`AP 2/3`、車內狀態與駕車撞擊按鈕啟用）。
   - ✅ 任務 07（刑房）：實測喪屍逃離上限徽章（`逃離 0 / 4`）、感應門 `[連動]` 標示與永久 7 噪音逃脫口渲染。
   - ✅ 任務 08（喪屍警察）：實測 18 張版塊底圖（`tile_*.jpg`）清晰呈現於區域下方、藍／綠顏色門鎖與目標標記精準對齊、實物素材與白盒模式無縫切換。
   - ✅ **零 Console 錯誤、零未捕獲例外、零 403/404 圖片資源錯誤**。
