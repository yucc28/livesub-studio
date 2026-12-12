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
- `tests/dev-server.mjs` / `tests/verify-all.mjs`：本機整合測試伺服器與自動化驗證套件

## Cloudflare Worker 一站部署（推薦）

站長僅需準備一組 Gemini API Key，將前端靜態資源與 Worker API 一併部署至 Cloudflare，訪客無需填寫任何金鑰即可開啟使用：

```bash
npx wrangler secret put GEMINI_API_KEY
npx wrangler deploy
```

若希望繼續由 GitHub Pages 託管前端，僅將 `worker/src/index.js` 部署至 Cloudflare Workers 後，於 `data/default-glossary.js` 設定 `DEFAULT_BACKEND_URL` 為您的 Worker 網址即可。

## 本機開發與測試

啟動含 Worker API 路由的本機伺服器（安全上下文 `http://127.0.0.1:8080`）：

```bash
GEMINI_API_KEY="您的金鑰" node tests/dev-server.mjs
```

執行自動化測試：

```bash
node --test tests/verify-all.mjs
```
