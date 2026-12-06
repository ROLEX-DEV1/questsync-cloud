const fs = require('fs');
const path = require('path');

const DATA_DIR = (process.env.DATA_DIR || '').trim();
const REDIS_URL = (process.env.UPSTASH_REDIS_REST_URL || '').trim().replace(/\/+$/, '');
const REDIS_TOKEN = (process.env.UPSTASH_REDIS_REST_TOKEN || '').trim();
const KEY_PREFIX = (process.env.REDIS_KEY_PREFIX || 'questsync:').trim();

function isRemoteEnabled() {
    return Boolean(REDIS_URL && REDIS_TOKEN);
}

function getDataPath(filename) {
    const dir = DATA_DIR || __dirname;
    if (DATA_DIR && !fs.existsSync(DATA_DIR)) {
        fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    return path.join(dir, filename);
}

function loadJsonLocal(filename, fallback) {
    try {
        const filePath = getDataPath(filename);
        if (fs.existsSync(filePath)) {
            return JSON.parse(fs.readFileSync(filePath, 'utf8'));
        }
    } catch (e) {
        console.warn(`[Storage] Failed to load ${filename}:`, e.message);
    }
    return fallback;
}

function saveJsonLocal(filename, data) {
    try {
        const filePath = getDataPath(filename);
        fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
    } catch (e) {
        console.warn(`[Storage] Failed to save ${filename}:`, e.message);
    }
}

function deleteJsonLocal(filename) {
    try {
        const filePath = getDataPath(filename);
        if (fs.existsSync(filePath)) {
            fs.unlinkSync(filePath);
        }
    } catch (e) {
        console.warn(`[Storage] Failed to delete ${filename}:`, e.message);
    }
}

// Debounced async remote writes per key to avoid flooding Upstash on rapid updates
const pendingRemoteWrites = new Map();

function saveRemote(key, data) {
    if (!isRemoteEnabled()) return;

    const existing = pendingRemoteWrites.get(key);
    if (existing) clearTimeout(existing);

    const timer = setTimeout(async () => {
        pendingRemoteWrites.delete(key);
        try {
            const res = await fetch(`${REDIS_URL}/set/${encodeURIComponent(KEY_PREFIX + key)}`, {
                method: 'POST',
                headers: {
                    'Authorization': `Bearer ${REDIS_TOKEN}`,
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify(JSON.stringify(data)),
                signal: AbortSignal.timeout(6000)
            });
            if (!res.ok) {
                console.warn(`[Storage] Remote save failed for "${key}": HTTP ${res.status}`);
            }
        } catch (e) {
            console.warn(`[Storage] Remote save error for "${key}":`, e.message);
        }
    }, 300);

    pendingRemoteWrites.set(key, timer);
}

function saveJson(key, filename, data) {
    saveJsonLocal(filename, data);
    saveRemote(key, data);
}

async function loadRemote(key) {
    if (!isRemoteEnabled()) return undefined;
    try {
        const res = await fetch(`${REDIS_URL}/get/${encodeURIComponent(KEY_PREFIX + key)}`, {
            headers: { 'Authorization': `Bearer ${REDIS_TOKEN}` },
            signal: AbortSignal.timeout(6000)
        });
        if (!res.ok) {
            console.warn(`[Storage] Remote load failed for "${key}": HTTP ${res.status}`);
            return undefined;
        }
        const payload = await res.json();
        if (payload && typeof payload.result === 'string') {
            return JSON.parse(payload.result);
        }
        return null; // key does not exist yet
    } catch (e) {
        console.warn(`[Storage] Remote load error for "${key}":`, e.message);
        return undefined;
    }
}

async function syncFromRemote(key, filename, currentLocal = null) {
    if (!isRemoteEnabled()) return null;

    const remoteData = await loadRemote(key);
    if (remoteData === undefined) return null; // network/API error

    if (remoteData !== null) {
        saveJsonLocal(filename, remoteData);
        return remoteData;
    }

    // Remote is empty; seed it with local data if present
    if (currentLocal !== null) {
        saveRemote(key, currentLocal);
    }
    return null;
}

module.exports = {
    isRemoteEnabled,
    getDataPath,
    loadJsonLocal,
    saveJsonLocal,
    deleteJsonLocal,
    saveJson,
    loadRemote,
    syncFromRemote
};
