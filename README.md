# LiveSub Studio v4.0｜2 秒內即時串流追星翻譯台

採零外部編譯與零 CDN 依賴架構，透過 `AudioWorklet` 人聲頻帶 VAD、Gemini Live API WebSocket 雙向串流與 SSE 串流翻譯，將直播翻譯延遲壓至 2 秒內，並由 Cloudflare Worker 集中託管站長金鑰，訪客開啟網頁即可免接 API 直接使用。

## 檔案結構

- `index.html`：頁面骨架與單點清快取載入器（`window.ASSET_VERSION`）
- `css/style.css`：Broadcast Obsidian 與 Studio Teal 設計系統與響應式樣式
- `data/default-glossary.js`：預設追星專有名詞庫、後端預設位址與多語模擬劇本
- `js/db.js`：IndexedDB（`LiveSubDB v1`）與 `localStorage` 隔離封裝
- `js/vad-processor.js`：人聲頻帶（280–3,400 Hz）DSP VAD、`AudioWorkletProcessor` 與 VOD 自然停頓分段器
- `js/gemini-client.js`：雲端零金鑰探測、Ephemeral Token WebSocket 串流與無縫續線、SSE 即時口譯與 VOD 客戶端
- `js/audio-live.js`：分頁與外放麥克風 16 kHz PCM 串流擷取、Hybrid VAD 快速定句與連續靜默自動暫停
- `js/vod-transcribe.js`：回放檔案人聲分段與 2 路平行轉錄佇列、播放高亮同步
- `js/app.js`：主舞台串流草稿列、即時字幕搜尋與收藏過濾、劇院條／Document PiP 與 `.md` / `.srt` 匯出
- `worker/src/index.js`：零相依 Cloudflare Worker（簽發短期 Token、WebSocket 中繼、SSE 串流翻譯、VOD 轉錄）
- `wrangler.toml` / `.assetsignore`：Cloudflare Workers 靜態資源與 API 路由設定
- `extension/`：Manifest V3 Chrome 透明字幕擴充功能（支援 Bilibili、YouTube、Twitch、Weverse、fromm 全螢幕透明滑鼠穿透疊字）
- `tests/dev-server.mjs` / `tests/verify-all.mjs`：本機整合測試伺服器與自動化驗證套件

## 選配透明疊字擴充功能與本機 Ollama 翻譯

1. Chrome 透明字幕擴充功能：開啟 `chrome://extensions`，開啟右上角開發人員模式，點「載入未封裝項目」並選取本專案的 `extension` 資料夾。開啟網站開始翻譯後，影片分頁會自動疊上透明滑鼠穿透字幕並支援全螢幕。
2. 零限流本機翻譯（TranslateGemma）：本機安裝 Ollama 並執行 `ollama pull translategemma:4b` 後，於網站「系統設定 > 進階設定」開啟本機 Ollama 翻譯即可免除 429 頻率限制（需設定 `OLLAMA_ORIGINS=https://yucc28.github.io` 放行跨網域呼叫）。

## 方式 B 部署說明：GitHub Pages 前端 ＋ Cloudflare API Worker（預設設定）

目前專案預設將前端託管於 GitHub Pages（`https://yucc28.github.io/livesub-studio/`），由 Cloudflare Worker `livesub-studio-api` 負責託管 `GEMINI_API_KEY` 並鎖定僅允許授權網域呼叫：

1. 至 Cloudflare Dashboard 連結 `yucc28/livesub-studio` 倉庫建立 Worker（會自動讀取 `wrangler.toml`）。
2. 在 Worker 的 `Settings > Variables and Secrets` 新增 Secret `GEMINI_API_KEY` 並部署。
3. 取得 `https://livesub-studio.<子網域>.workers.dev` 網址後，填入 `data/default-glossary.js` 的 `DEFAULT_BACKEND_URL` 並推送即可。

若偏好透過 CLI 部署：

```bash
npx wrangler secret put GEMINI_API_KEY
npx wrangler deploy
```

## 本機開發與測試

啟動含 Worker API 路由的本機伺服器（安全上下文 `http://127.0.0.1:8787`）：

```bash
GEMINI_API_KEY="您的金鑰" PORT=8787 node tests/dev-server.mjs
```

執行自動化測試：

```bash
node --test tests/verify-all.mjs
```
