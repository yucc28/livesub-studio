# LiveSub Studio v3.0｜極簡追星即時翻譯台

採 L2 純原生架構（零編譯、零外部 CDN、程式與資料硬性分離），支援網頁直播即時雙語翻譯與回放檔案（VOD）10 秒切片轉錄，全程採 BYOK 純本機運作。

## 檔案結構

- `index.html`：頁面骨架與單點清快取載入器（`window.ASSET_VERSION`）
- `css/style.css`：Minimalist Obsidian 設計系統與響應式樣式
- `data/default-glossary.js`：預設追星專有名詞庫、模擬劇本與回放範例時間軸
- `js/db.js`：IndexedDB（`LiveSubDB v1`）與 `localStorage` 金鑰隔離封裝
- `js/gemini-client.js`：Gemini BYOK API 串接、跨瀏覽器 MIME 探測、JSON 容錯解析與 429 退避
- `js/audio-live.js`：分頁音訊擷取、視訊軌釋放、麥克風外放優化、Wake Lock 自動恢復與 5 秒 VAD 閘門
- `js/vod-transcribe.js`：VOD 音訊解碼、10 秒切片級 VAD 過濾、16kHz 單聲道 WAV 編碼與轉錄佇列
- `js/app.js`：主舞台與 VOD 時間軸同步、劇院條／Document PiP 與 `.md` / `.srt` UTF-8 匯出
- `.github/workflows/ci.yml`：JS 語法檢查、L2 結構驗證、零外部 CDN 與金鑰／個資防護掃描

## 本機啟動預覽

`getDisplayMedia`、`getUserMedia`、`Wake Lock` 與 `Document PiP` 均需在 `localhost` 或正式 `HTTPS` 安全上下文下運作：

```bash
python -m http.server 8080
```

啟動後開啟 `http://localhost:8080`。

## 單點清快取與隱私聲明

- 每次更新靜態資源時，僅須遞增 `index.html` 頂端 `window.ASSET_VERSION`，CSS 與 JS 會自動同步附加 `?v=` 參數。
- Gemini API Key 僅儲存於瀏覽器 `localStorage`（`livesub_byok_key`），不寫入 IndexedDB、不經任何中繼伺服器，亦不隨匯出檔案外洩。
