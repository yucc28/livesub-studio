const DEFAULT_PREFS = {
  enabled: true,
  fontSize: 22,
  bgAlpha: 0,
  locked: true,
  showDraft: true
};

chrome.runtime.onInstalled.addListener(() => {
  chrome.storage.local.get(DEFAULT_PREFS, (stored) => {
    chrome.storage.local.set({ ...DEFAULT_PREFS, ...stored });
  });
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || typeof msg !== 'object') return;

  if (msg.type === 'LIVESUB_SUBTITLE_BROADCAST') {
    chrome.tabs.query({}, (tabs) => {
      for (const tab of tabs) {
        if (!tab.id) continue;
        chrome.tabs.sendMessage(tab.id, {
          type: 'LIVESUB_RENDER_SUBTITLE',
          payload: msg.payload
        }).catch(() => {});
      }
    });
    sendResponse({ ok: true });
    return true;
  }

  if (msg.type === 'LIVESUB_PREFS_UPDATED') {
    chrome.tabs.query({}, (tabs) => {
      for (const tab of tabs) {
        if (!tab.id) continue;
        chrome.tabs.sendMessage(tab.id, {
          type: 'LIVESUB_APPLY_PREFS',
          prefs: msg.prefs
        }).catch(() => {});
      }
    });
    sendResponse({ ok: true });
    return true;
  }
});
