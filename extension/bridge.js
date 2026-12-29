window.addEventListener('message', (event) => {
  if (event.source !== window) return;
  const data = event.data;
  if (!data || data.source !== 'livesub-studio' || data.type !== 'LIVESUB_OVERLAY_EVENT') {
    return;
  }
  chrome.runtime.sendMessage({
    type: 'LIVESUB_SUBTITLE_BROADCAST',
    payload: {
      kind: data.kind || 'final',
      original: data.original || '',
      translated: data.translated || '',
      glossaryTerms: Array.isArray(data.glossaryTerms) ? data.glossaryTerms : [],
      ts: data.ts || Date.now()
    }
  }).catch(() => {});
});
