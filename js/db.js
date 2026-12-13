/* ==========================================================================
   LiveSub Studio v3.0 - Native IndexedDB (LiveSubDB v1) & Key Isolation
   ========================================================================== */
const DB_NAME = 'LiveSubDB';
const DB_VERSION = 1;
const BYOK_STORAGE_KEY = 'livesub_byok_key';
const BACKEND_URL_STORAGE_KEY = 'livesub_backend_url';
const PREFS_STORAGE_KEY = 'livesub_v3_prefs';

let db = null;

function normalizeGlossaryItem(item) {
  const src = String(item.src != null ? item.src : (item.source || '')).trim();
  const tgt = String(item.tgt != null ? item.tgt : (item.target || '')).trim();
  return {
    id: item.id,
    src,
    tgt,
    source: src,
    target: tgt,
    enabled: item.enabled !== false,
    updatedAt: item.updatedAt || Date.now()
  };
}

function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (e) => {
      const database = e.target.result;
      if (!database.objectStoreNames.contains('sessions')) {
        database.createObjectStore('sessions', { keyPath: 'id' });
      }
      if (!database.objectStoreNames.contains('lines')) {
        const lineStore = database.createObjectStore('lines', { keyPath: 'id' });
        lineStore.createIndex('sessionId', 'sessionId', { unique: false });
      }
      if (!database.objectStoreNames.contains('glossary')) {
        database.createObjectStore('glossary', { keyPath: 'id' });
      }
    };
    req.onsuccess = () => {
      db = req.result;
      resolve(db);
    };
    req.onerror = () => reject(req.error);
  });
}

function dbTx(storeName, mode = 'readonly') {
  return db.transaction(storeName, mode).objectStore(storeName);
}

function dbGetAll(storeName) {
  return new Promise((resolve, reject) => {
    if (!db) {
      resolve([]);
      return;
    }
    const req = dbTx(storeName).getAll();
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error);
  });
}

function dbPut(storeName, value) {
  return new Promise((resolve, reject) => {
    if (!db) {
      resolve(value);
      return;
    }
    const req = dbTx(storeName, 'readwrite').put(value);
    req.onsuccess = () => resolve(value);
    req.onerror = () => reject(req.error);
  });
}

function dbDelete(storeName, key) {
  return new Promise((resolve, reject) => {
    if (!db) {
      resolve();
      return;
    }
    const req = dbTx(storeName, 'readwrite').delete(key);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

function dbGetLinesBySession(sessionId) {
  return new Promise((resolve, reject) => {
    if (!db) {
      resolve([]);
      return;
    }
    const idx = dbTx('lines').index('sessionId');
    const req = idx.getAll(sessionId);
    req.onsuccess = () => {
      const rows = req.result || [];
      rows.sort((a, b) => {
        if (a.sourceSec != null && b.sourceSec != null && a.sourceSec !== b.sourceSec) {
          return a.sourceSec - b.sourceSec;
        }
        return (a.createdAt || 0) - (b.createdAt || 0);
      });
      resolve(rows);
    };
    req.onerror = () => reject(req.error);
  });
}

async function dbDeleteSessionAndLines(sessionId) {
  if (!db) return;
  const lines = await dbGetLinesBySession(sessionId);
  const tx = db.transaction(['sessions', 'lines'], 'readwrite');
  tx.objectStore('sessions').delete(sessionId);
  const lineStore = tx.objectStore('lines');
  lines.forEach(l => lineStore.delete(l.id));
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

function dbClearSessionsAndLines() {
  return new Promise((resolve, reject) => {
    if (!db) {
      resolve();
      return;
    }
    const tx = db.transaction(['sessions', 'lines'], 'readwrite');
    tx.objectStore('sessions').clear();
    tx.objectStore('lines').clear();
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

function getStoredApiKey() {
  try {
    return (localStorage.getItem(BYOK_STORAGE_KEY) || '').trim();
  } catch (e) {
    return '';
  }
}

function setStoredApiKey(val) {
  try {
    const clean = String(val || '').trim();
    if (clean) {
      localStorage.setItem(BYOK_STORAGE_KEY, clean);
    } else {
      localStorage.removeItem(BYOK_STORAGE_KEY);
    }
  } catch (e) {}
}

function clearStoredApiKey() {
  try {
    localStorage.removeItem(BYOK_STORAGE_KEY);
  } catch (e) {}
}

function normalizeBackendUrl(val) {
  const clean = String(val || '').trim().replace(/\/+$/, '');
  if (!clean) return '';
  if (/^https?:\/\//i.test(clean)) return clean;
  if (/^(localhost|127\.0\.0\.1)(:\d+)?(\/.*)?$/i.test(clean)) {
    return 'http://' + clean;
  }
  return 'https://' + clean;
}

function getStoredBackendUrl() {
  try {
    return normalizeBackendUrl(localStorage.getItem(BACKEND_URL_STORAGE_KEY) || '');
  } catch (e) {
    return '';
  }
}

function setStoredBackendUrl(val) {
  try {
    const clean = normalizeBackendUrl(val);
    if (clean) {
      localStorage.setItem(BACKEND_URL_STORAGE_KEY, clean);
    } else {
      localStorage.removeItem(BACKEND_URL_STORAGE_KEY);
    }
  } catch (e) {}
}

function loadStoredPrefs(defaults) {
  try {
    const raw = localStorage.getItem(PREFS_STORAGE_KEY);
    if (!raw) return { ...defaults };
    const parsed = JSON.parse(raw);
    return { ...defaults, ...parsed };
  } catch (e) {
    return { ...defaults };
  }
}

function saveStoredPrefs(prefsObj) {
  try {
    localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify(prefsObj));
  } catch (e) {}
}

async function estimateStorageText(sessionCount) {
  if (navigator.storage && navigator.storage.estimate) {
    const est = await navigator.storage.estimate();
    const kb = Math.max(1, Math.round((est.usage || 0) / 1024));
    return kb > 1024 ? (kb / 1024).toFixed(2) + ' MB' : kb + ' KB';
  }
  return `${sessionCount} 筆場次`;
}
