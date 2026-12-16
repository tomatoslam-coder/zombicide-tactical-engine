# STATUS_REPORT — Spec 02：2.5D 斜視角全螢幕桌遊棋盤、真實版塊局部座標拼接與手機優先 UI

**狀態**：✅ 已完成並通過全部 26 組自動化規則測試、零硬編碼靜態檢查與桌面＋手機橫屏（`844×390`）實機驗收  
**日期**：2026-12-16  
**基線版本**：Spec 01 + 官方 10 任務 + Spec 02（真實 18 版塊局部座標組裝 + 2.5D 棋盤 + 手機優先 UX）

---

## 一、 本次 Spec 02 交付清單

| 檔案路徑 | 類型 | 職責與改動摘要 | 狀態 |
| :--- | :--- | :--- | :--- |
| `assets/board/tile_*.jpg` & `data/asset_manifest.json` | 修正 | 逐一核對全部 18 張實物底圖印刷編號並修正 5 組正反面對調檔名（`1C↔3C`、`2B↔6B`、`2C↔6C`、`4D↔5D`、`5C↔5F`），100% 與圖面編號一致 | ✅ |
| `data/tile_definitions.json` | 新增 | 建立全部 18 張實物版塊之 `1.0 × 1.0` 標準局部多邊形、`edgePorts`（`STREET` / `BUILDING_OPEN` / `WALL`）、`hasManhole` 與內部門禁定義（基準 `tileSize: 480`） | ✅ |
| `js/core/tile_assembler.js` | 新增 | 純數據版塊組裝器：`rotatePoint` / `rotateEdgePort`（0°/90°/180°/270° 順時針旋轉）、`E↔W` / `S↔N` 自動縫合、跨版塊大建築 `buildingId` Union-Find 合併、`pointInPolygon` 與 `computeHordeScatterPositions`（同心環繞散佈） | ✅ |
| `data/missions_01_10.json` | 重構 | 廢除寫死 840×540 浮動矩形區域，全面改寫為 `boardLayout`（`tileId`, `col`, `row`, `rotation`）+ `zoneOverrides` + `doorOverrides` + `vehicles`，全 10 關 100% 單一貫通 | ✅ |
| `js/core/engine.js` & `js/core/topology.js` | 升級 | 整合 `TileAssembler.buildBoard()`、橙／紅級升級選技（`CHOOSE_LEVEL_SKILL` / `RESOLVE_SKILL_CHOICE`）、主動技能分發（`USE_SKILL`）、解鎖式整理交易（`UNLOCK_REORGANIZE` / `LOCK_REORGANIZE`）、`exportSaveState()` / `importSaveState()` 與 `QA_SPAWN_HORDE` | ✅ |
| `js/ui/renderer.js` | 升級 | 零依賴 2.5D 斜視角棋盤（`tiltAngle: 38°`、縮放 `0.45x–2.6x`、平移與旋轉、精準逆投影多邊形點擊）、Painter's Algorithm 正面紙片人 Billboard 立繪、25–30 隻喪屍同心環繞包圍（拉遠顯示總數角標）與「格線校準模式」 | ✅ |
| `index.html` / `styles/main.css` / `js/ui/hud.js` | 重構 | 100vw×100vh 全螢幕手機橫屏優先佈局（`env(safe-area-inset-*)`）：左上浮動膠囊、左下迷你隊友列、點擊角色彈出環形浮動行動輪盤（含攻擊二段武器展開）、橫向 Companion 角色卡抽屜（0 AP 免費檢視 / 1 AP 解鎖整理交易）與 `localStorage` 即時自動存檔 | ✅ |
| `tests/run_tests.mjs` | 擴充 | 保留原有 18 組測試並新增 8 組（共 **26 組**），驗證旋轉數學、跨版塊縫合、10 關貫通、28 隻屍潮散佈、0 AP vs 1 AP 整理交易、橙／紅級選技、主動技能與存檔還原 | ✅ |

---

## 二、 驗收與品質檢查紀錄

1. **自動化規則測試 (`node tests/run_tests.mjs`)**：✅ **26 / 26 全數通過**。
2. **零硬編碼靜態檢查 (`rg` 掃描 `js/core/`)**：✅ **0 筆匹配**。
3. **瀏覽器實機驗收（桌面 `1280×712` + 手機橫屏 `844×390`）**：
   - ✅ 全螢幕 2.5D 斜視角棋盤與實物版塊底圖（`1B`, `2B`, `4B`, `5C`）清晰渲染，無右側常駐側欄遮擋。
   - ✅ 環形浮動行動輪盤與攻擊二段武器展開運作流暢。
   - ✅ 單格生成 28 隻喪屍，同心環繞包圍生還者且 Y 軸前後遮擋自然。
   - ✅ 格線校準模式（`📐`）清楚呈現青色街道／洋紅室內多邊形與黃色 `edgePorts`。
   - ✅ Companion 橫向角色卡左右切換隊友 0 AP；點擊解鎖後扣 1 AP 開放自由整理／交易。
   - ✅ 跨越 19 XP 觸發橙級 2 選 1 升級彈窗；重整頁面自動顯示 `💾 已自動恢復上次戰局` 並完整還原 28 隻屍潮、技能與 AP。
   - ✅ 手機橫屏 `844×390` 零版面裁切、**零 Console 報錯、零 403/404 資源錯誤**。
