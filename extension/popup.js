const STUDIO_URL = 'https://yucc28.github.io/livesub-studio/';
const defaults = {
  enabled: true,
  fontSize: 22,
  bgAlpha: 0,
  locked: true,
  showDraft: true
};

const elEnabled = document.getElementById('opt-enabled');
const elLocked = document.getElementById('opt-locked');
const elDraft = document.getElementById('opt-draft');
const elSize = document.getElementById('opt-size');
const elAlpha = document.getElementById('opt-alpha');
const valSize = document.getElementById('val-size');
const valAlpha = document.getElementById('val-alpha');

function saveAndBroadcast() {
  const prefs = {
    enabled: Boolean(elEnabled.checked),
    locked: Boolean(elLocked.checked),
    showDraft: Boolean(elDraft.checked),
    fontSize: Number(elSize.value) || 22,
    bgAlpha: Number(elAlpha.value) / 100
  };
  valSize.textContent = `${prefs.fontSize}px`;
  valAlpha.textContent = `${Math.round(prefs.bgAlpha * 100)}%`;
  chrome.storage.local.set(prefs);
  chrome.runtime.sendMessage({ type: 'LIVESUB_PREFS_UPDATED', prefs }).catch(() => {});
}

chrome.storage.local.get(defaults, (stored) => {
  const p = { ...defaults, ...stored };
  elEnabled.checked = p.enabled !== false;
  elLocked.checked = p.locked !== false;
  elDraft.checked = p.showDraft !== false;
  elSize.value = Number(p.fontSize) || 22;
  elAlpha.value = Math.round((Number(p.bgAlpha) || 0) * 100);
  valSize.textContent = `${elSize.value}px`;
  valAlpha.textContent = `${elAlpha.value}%`;
});

[elEnabled, elLocked, elDraft, elSize, elAlpha].forEach((el) => {
  el.addEventListener('input', saveAndBroadcast);
  el.addEventListener('change', saveAndBroadcast);
});

document.getElementById('open-studio-btn').addEventListener('click', () => {
  chrome.tabs.create({ url: STUDIO_URL });
});
