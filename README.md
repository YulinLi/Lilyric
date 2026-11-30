# 日文雙語懸浮歌詞工具（Windows + Antigravity `agy`）

專為 Windows 設計的半透明置頂雙語歌詞工具，自動偵測 **Apple Music Windows App**、**YouTube（Chrome / Edge / Firefox）**、**Spotify** 等任何支援 Windows 媒體控制（SMTC）的播放器，即時抓取時間軸同步歌詞並呼叫本機 **Antigravity CLI (`agy`)** 標注**漢字平假名注音（振り仮名）**與**繁體中文翻譯**。

---

## 主要功能

- **零 API Key**：直接使用本機已登入的 Antigravity CLI (`agy`)，透過持久化的 `stream-json` Worker 與強制 JSON Schema 翻譯，自動分段先翻目前播放段落。
- **跨播放器自動同步**：透過 Windows SMTC 即時讀取 Apple Music、YouTube、Spotify 等播放狀態、歌名、歌手與時間軸。
- **雙模式一鍵切換**：
  - **極簡雙行懸浮條**：永遠置頂，背景透明度可調至 `0%`（純透明桌面字幕＋文字描邊陰影）。
  - **完整同步滾動面板**：Apple Music 風格同步滾動高亮，點擊任一句可複製日文＋中文，手動滑動滾輪會暫停自動捲動並顯示「回到目前播放位置」。
- **漢字假名注音（振り仮名）**：使用原生 HTML `<ruby><rt>` 精準對齊漢字上方，可一鍵開關顯示。
- **滑鼠穿透鎖定**：開啟後點擊完全穿透至底層視窗（看影片、打遊戲、寫程式都不擋路），滑鼠移至右上角解鎖膠囊或按 `Alt+Shift+L` 即可解除。
- **自動本地快取與時間偏移記憶**：每首歌翻譯完成自動存於 `data/cache/`，重聽秒出不重譯；每首歌的 `-0.5s / -0.1s / +0.1s / +0.5s` 時間偏移也會獨立記憶。
- **手動搜尋與貼上歌詞**：遇到冷門曲、翻唱或 YouTube 獨佔歌曲，可點 `🔍` 手動搜尋 LRCLIB 或直接貼上日文歌詞／LRC 立即翻譯。

---

## 快速啟動

### 方式一：雙擊無黑窗啟動（推薦）
雙擊專案目錄中的 **`啟動雙語歌詞.vbs`** 即可在背景靜默開啟懸浮視窗。

### 方式二：終端機啟動
```powershell
npm start
```

> **前置確認**：請確保本機 `agy` 已完成登入（若尚未登入，在終端機執行一次 `agy` 依指示登入即可）。

---

## 啟用 YouTube & Apple Music 網頁版精準同步＋單頁鎖定（推薦）

因為 YouTube MV／鋼琴翻唱的前奏長度常和串流專輯音源不同，載入隨附的輕量伴隨擴充功能即可讓桌面視窗直接取得 **YouTube／Apple Music 網頁版的精準 `currentTime`、網址、廣告暫停狀態、YouTube 內建日文 CC 字幕，以及多頁分頁鎖定**：

1. 在 **Microsoft Edge** 打開 `edge://extensions`（或 **Chrome** 打開 `chrome://extensions`）。
2. 開啟「**開發人員模式**」。
3. 點擊「**載入解壓縮**／**載入未封裝項目**」，選擇資料夾：
   `d:\Work\gemini\lyric\browser-bridge`
4. 重新整理 YouTube 或 Apple Music 網頁版分頁即可！

### 多頁鎖定與 Apple Music 並存使用方式
* **鎖定單一 YouTube／Apple Music 網頁分頁**：點瀏覽器右上角擴充功能圖示 → 按 **「📌 鎖定目前這頁」**（圖示會出現紅色 `PIN` 徽章），或直接點桌面懸浮視窗上方的 **`📌`** 按鈕；之後切到其他分頁看別的影片都不會改變翻譯內容，直到你按解除鎖定。
* **鎖定 Apple Music Windows 桌面版**：播放 Apple Music 桌面版時，點桌面懸浮視窗上方的 **`📌`** 按鈕即可鎖定在 `Apple Music`（就算同時開瀏覽器看 YouTube 影片也不會被搶走歌詞）。

---

## 全域快捷鍵

| 快捷鍵 | 功能 |
| --- | --- |
| `Alt + Shift + M` | 切換「極簡雙行懸浮條」／「完整同步滾動面板」 |
| `Alt + Shift + L` | 鎖定／解除滑鼠穿透 |
| `Alt + Shift + H` | 顯示／隱藏懸浮視窗（可從系統匣圖示重新開啟） |
| `Alt + Shift + F` | 顯示／隱藏漢字假名注音（振り仮名） |

---

## 測試

```powershell
npm test
```
