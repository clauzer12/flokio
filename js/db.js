/**
 * Flokio Cloud-First + Offline-Cache Database Layer
 * Primary Engine : Supabase PostgreSQL Cloud (Multi-Device Realtime Sync)
 * Fallback Cache : Browser IndexedDB (Tetap bisa jalan saat sinyal kandang hilang)
 */

const DB_NAME = 'FlokioBroilerDB';
const DB_VERSION = 1;

// ================= KONFIGURASI SUPABASE CLOUD =================
const SUPABASE_URL = 'https://moduyedzpcqdeebcsnbw.supabase.co';
const SUPABASE_KEY = 'sb_publishable_F4EXyybV3Gp0kCcNvpNCDQ_4lELQnd4';

// Setting yang bersifat khusus perangkat lokal (tidak ditimpa antar perangkat)
const LOCAL_ONLY_SETTINGS = new Set(['owner_account', 'current_penjaga', 'cloud_sync']);

let dbInstance = null;
let cloudOnlineStatus = true;
let migrationChecked = false;

// ================= IN-MEMORY SMART CACHE & DEDUP (BIAR UI NGEBUT <50ms) =================
const SB_CACHE_TTL_MS = 15000; // 15 detik cache RAM, otomatis di-reset setiap ada simpan/hapus
const sbMemCache = new Map();
const sbInFlight = new Map();

function invalidateCloudCache(table = null) {
  if (!table) {
    sbMemCache.clear();
    return;
  }
  const cascadeMap = {
    flokio_owners: ['flokio_owners', 'flokio_anak_kandang', 'flokio_kandang', 'flokio_flok', 'flokio_catatan_harian'],
    flokio_kandang: ['flokio_kandang', 'flokio_flok', 'flokio_catatan_harian'],
    flokio_flok: ['flokio_flok', 'flokio_catatan_harian']
  };
  const targets = new Set(cascadeMap[table] || [table]);
  for (const key of sbMemCache.keys()) {
    const tbl = key.split('|')[0];
    if (targets.has(tbl)) sbMemCache.delete(key);
  }
}

// Helper HTTP Client untuk Supabase PostgREST API
async function sbFetch(path, options = {}) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 7000);

  const headers = {
    'apikey': SUPABASE_KEY,
    'Authorization': `Bearer ${SUPABASE_KEY}`,
    'Content-Type': 'application/json',
    ...(options.headers || {})
  };

  try {
    const res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
      ...options,
      headers,
      signal: controller.signal
    });
    clearTimeout(timeoutId);

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      console.warn(`[Supabase] HTTP ${res.status} pada ${path}:`, errText);
      return { ok: false, status: res.status, data: null, error: errText };
    }

    cloudOnlineStatus = true;
    const text = await res.text();
    const data = text ? JSON.parse(text) : null;
    return { ok: true, status: res.status, data };
  } catch (err) {
    clearTimeout(timeoutId);
    cloudOnlineStatus = false;
    console.warn(`[Supabase] Offline / Timeout pada ${path}:`, err.message);
    return { ok: false, status: 0, data: null, error: err.message };
  }
}

async function sbSelect(table, query = '', forceFresh = false) {
  const cacheKey = `${table}|${query}`;
  const now = Date.now();

  if (!forceFresh) {
    const cached = sbMemCache.get(cacheKey);
    if (cached && (now - cached.ts) < SB_CACHE_TTL_MS) {
      return cached.data;
    }
    if (sbInFlight.has(cacheKey)) {
      return sbInFlight.get(cacheKey);
    }
  }

  const q = query ? `?${query}` : '';
  const promise = sbFetch(`${table}${q}`, { method: 'GET' }).then((res) => {
    sbInFlight.delete(cacheKey);
    if (res.ok && Array.isArray(res.data)) {
      sbMemCache.set(cacheKey, { data: res.data, ts: Date.now() });
      return res.data;
    }
    return null;
  }).catch(() => {
    sbInFlight.delete(cacheKey);
    return null;
  });

  sbInFlight.set(cacheKey, promise);
  return promise;
}

async function sbUpsert(table, rows) {
  const payload = Array.isArray(rows) ? rows : [rows];
  if (payload.length === 0) return { ok: true };
  const res = await sbFetch(table, {
    method: 'POST',
    headers: { 'Prefer': 'resolution=merge-duplicates,return=minimal' },
    body: JSON.stringify(payload)
  });
  invalidateCloudCache(table);
  return res;
}

async function sbDelete(table, filterQuery) {
  const res = await sbFetch(`${table}?${filterQuery}`, {
    method: 'DELETE',
    headers: { 'Prefer': 'return=minimal' }
  });
  invalidateCloudCache(table);
  return res;
}

// Helper background batch write ke IndexedDB (tidak memblokir UI!)
function cacheBatchInBackground(db, storeName, items) {
  try {
    const tx = db.transaction(storeName, 'readwrite');
    const store = tx.objectStore(storeName);
    for (const item of items) {
      if (item) store.put(item);
    }
  } catch (_) {}
}

// ================= INDEXEDDB OFFLINE CACHE ENGINE =================
function openDB() {
  return new Promise((resolve, reject) => {
    if (dbInstance) return resolve(dbInstance);

    const request = indexedDB.open(DB_NAME, DB_VERSION);

    request.onupgradeneeded = (event) => {
      const db = event.target.result;

      if (!db.objectStoreNames.contains('kandang')) {
        db.createObjectStore('kandang', { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains('flok')) {
        db.createObjectStore('flok', { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains('catatan_harian')) {
        const store = db.createObjectStore('catatan_harian', { keyPath: 'id' });
        store.createIndex('flok_id', 'flok_id', { unique: false });
        store.createIndex('umur_hari', 'umur_hari', { unique: false });
        store.createIndex('flok_umur', ['flok_id', 'umur_hari'], { unique: true });
      }
      if (!db.objectStoreNames.contains('settings')) {
        db.createObjectStore('settings', { keyPath: 'key' });
      }
    };

    request.onsuccess = (event) => {
      dbInstance = event.target.result;
      seedInitialData(dbInstance)
        .then(() => migrateLocalToCloudIfNeeded(dbInstance))
        .then(() => resolve(dbInstance));
    };

    request.onerror = (event) => {
      console.error('[IndexedDB] Gagal membuka database:', event.target.error);
      reject(event.target.error);
    };
  });
}

// Inisialisasi pengaturan dasar lokal (TIDAK lagi membuat kandang 'k01' tanpa owner agar tidak bocor)
async function seedInitialData(db) {
  const masterPass = await getRecord(db, 'settings', 'master_passcode');
  if (!masterPass) {
    await putRecord(db, 'settings', { key: 'master_passcode', _val: 'masterflokio' });
  }

  const ownerList = await getRecord(db, 'settings', 'owner_accounts_list');
  if (!ownerList) {
    await putRecord(db, 'settings', { key: 'owner_accounts_list', _val: [] });
  }

  const curOwner = await getRecord(db, 'settings', 'owner_account');
  if (curOwner === undefined) {
    await putRecord(db, 'settings', { key: 'owner_account', _val: null });
  }

  const akList = await getRecord(db, 'settings', 'anak_kandang_list');
  if (!akList) {
    await putRecord(db, 'settings', { key: 'anak_kandang_list', _val: [] });
  }

  const syncSetting = await getRecord(db, 'settings', 'cloud_sync');
  if (!syncSetting) {
    await putRecord(db, 'settings', {
      key: 'cloud_sync',
      enabled: true,
      provider: 'supabase'
    });
  }
}

// Migrasi Merge otomatis 1x per perangkat: menggabungkan data lama dari laptop MAUPUN tablet ke Supabase tanpa saling menimpa!
async function migrateLocalToCloudIfNeeded(db) {
  if (migrationChecked) return;
  migrationChecked = true;

  const MIGRATION_FLAG = 'flokio_supabase_migrated_v2';
  try {
    if (localStorage.getItem(MIGRATION_FLAG) === 'true') return;
  } catch (_) {}

  try {
    // Pastikan online sebelum migrasi
    const cloudOwnersRes = await sbSelect('flokio_owners', 'select=id');
    if (cloudOwnersRes === null) return; // Sedang offline, coba lagi saat online

    const owRec = await getRecord(db, 'settings', 'owner_accounts_list');
    let localOwners = (owRec && Array.isArray(owRec._val)) ? owRec._val : [];
    if (localOwners.length === 0) {
      try {
        const ls = JSON.parse(localStorage.getItem('flokio_owner_accounts') || '[]');
        if (Array.isArray(ls) && ls.length > 0) localOwners = ls;
      } catch (_) {}
    }

    if (localOwners.length === 0) {
      try { localStorage.setItem(MIGRATION_FLAG, 'true'); } catch (_) {}
      return;
    }

    console.log(`[FlokioMigration] Menemukan ${localOwners.length} akun Owner lokal di perangkat ini. Menggabungkan (merge) ke Supabase Cloud...`);

    const existingCloudOwnerIds = new Set(cloudOwnersRes.map(r => r.id));
    const validOwnerIds = new Set(existingCloudOwnerIds);
    const ownerRows = [];
    for (const o of localOwners) {
      if (!o || !o.nama) continue;
      if (!o.id) o.id = 'owner_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
      validOwnerIds.add(o.id);
      if (!existingCloudOwnerIds.has(o.id)) {
        ownerRows.push({
          id: o.id,
          user_id: (o.user || '').toLowerCase(),
          wa: o.wa || '',
          data: o,
          updated_at: new Date().toISOString()
        });
      }
    }

    const firstLocalOwnerId = localOwners[0].id;
    if (ownerRows.length > 0) {
      await sbUpsert('flokio_owners', ownerRows);
    }

    // 2. Merge Anak Kandang
    const akRec = await getRecord(db, 'settings', 'anak_kandang_list');
    const localAK = (akRec && Array.isArray(akRec._val)) ? akRec._val : [];
    const akRows = [];
    for (const a of localAK) {
      if (!a || !a.id) continue;
      if (!a.owner_id || !validOwnerIds.has(a.owner_id)) a.owner_id = firstLocalOwnerId;
      akRows.push({
        id: a.id,
        owner_id: a.owner_id,
        user_id: (a.user || '').toLowerCase(),
        data: a,
        updated_at: new Date().toISOString()
      });
    }
    if (akRows.length > 0) {
      await sbUpsert('flokio_anak_kandang', akRows);
    }

    // 3. Merge Kandang (jika id 'k01' bentrok antar perangkat, beri prefix owner_id agar tidak menimpa!)
    const localK = await getAllRecords(db, 'kandang');
    const kandangIdMap = {};
    const validKandangIds = new Set();
    const kRows = [];
    for (const k of localK) {
      if (!k || !k.id) continue;
      const origId = k.id;
      if (!k.owner_id || !validOwnerIds.has(k.owner_id)) {
        k.owner_id = firstLocalOwnerId;
      }
      // Jika ID masih generik 'k01'/'k02', ubah jadi unik per owner agar aman saat digabung dari 2 perangkat
      if (k.id === 'k01' || k.id === 'k02') {
        k.id = `k_${k.owner_id}_${k.id}`;
      }
      kandangIdMap[origId] = k.id;
      validKandangIds.add(k.id);
      kRows.push({
        id: k.id,
        owner_id: k.owner_id,
        data: k,
        updated_at: new Date().toISOString()
      });
    }
    if (kRows.length > 0) {
      await sbUpsert('flokio_kandang', kRows);
    }

    // 4. Merge Flok
    const localF = await getAllRecords(db, 'flok');
    const validFlokIds = new Set();
    const fRows = [];
    for (const f of localF) {
      if (!f || !f.id || f.id === 'flok_k01_4') continue;
      const mappedKId = kandangIdMap[f.kandang_id] || f.kandang_id;
      if (!mappedKId || !validKandangIds.has(mappedKId)) continue;
      f.kandang_id = mappedKId;
      if (!f.owner_id || !validOwnerIds.has(f.owner_id)) {
        const parentK = kRows.find(kr => kr.id === mappedKId);
        f.owner_id = parentK ? parentK.owner_id : firstLocalOwnerId;
      }
      validFlokIds.add(f.id);
      fRows.push({
        id: f.id,
        kandang_id: f.kandang_id,
        owner_id: f.owner_id,
        data: f,
        updated_at: new Date().toISOString()
      });
    }
    if (fRows.length > 0) {
      await sbUpsert('flokio_flok', fRows);
    }

    // 5. Merge Catatan Harian
    const localLogs = await getAllRecords(db, 'catatan_harian');
    const logRows = [];
    for (const l of localLogs) {
      if (!l || !l.id || !l.flok_id || !validFlokIds.has(l.flok_id)) continue;
      logRows.push({
        id: l.id,
        flok_id: l.flok_id,
        umur_hari: Number(l.umur_hari) || 0,
        data: l,
        updated_at: new Date().toISOString()
      });
    }
    if (logRows.length > 0) {
      await sbUpsert('flokio_catatan_harian', logRows);
    }

    // 6. Merge Master Passcode (jika belum ada di cloud)
    const cloudPass = await sbSelect('flokio_settings', 'key=eq.master_passcode&limit=1');
    if (cloudPass && cloudPass.length === 0) {
      const mpRec = await getRecord(db, 'settings', 'master_passcode');
      if (mpRec && mpRec._val) {
        await sbUpsert('flokio_settings', {
          key: 'master_passcode',
          data: { _val: mpRec._val },
          updated_at: new Date().toISOString()
        });
      }
    }

    try { localStorage.setItem(MIGRATION_FLAG, 'true'); } catch (_) {}
    console.log(`[FlokioMigration] MERGE SUKSES! +${ownerRows.length} owner baru, ${akRows.length} anak kandang, ${kRows.length} kandang, ${fRows.length} flok, ${logRows.length} catatan harian digabungkan ke Supabase!`);
  } catch (err) {
    console.warn('[FlokioMigration] Gagal migrasi otomatis:', err);
  }
}

function putRecord(db, storeName, data) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readwrite');
    const store = tx.objectStore(storeName);
    const req = store.put(data);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function getRecord(db, storeName, key) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readonly');
    const store = tx.objectStore(storeName);
    const req = store.get(key);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function getAllRecords(db, storeName) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readonly');
    const store = tx.objectStore(storeName);
    const req = store.getAll();
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function deleteRecord(db, storeName, key) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readwrite');
    const store = tx.objectStore(storeName);
    const req = store.delete(key);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function clearStore(db, storeName) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readwrite');
    const store = tx.objectStore(storeName);
    const req = store.clear();
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

// Helper: sinkronkan daftar array ke tabel Supabase (upsert aman tanpa menghapus akun yang dibuat dari perangkat lain)
async function syncArrayToCloudTable(table, items, mapRowFn) {
  const rows = (Array.isArray(items) ? items : []).filter(x => x && x.id).map(mapRowFn);
  if (rows.length > 0) {
    return sbUpsert(table, rows);
  }
  return { ok: true };
}

// ================= EXPORT API DATABASE (CLOUD-FIRST + OFFLINE CACHE) =================
window.FlokioDB = {
  open: openDB,
  openDB: openDB,
  isCloudOnline: () => cloudOnlineStatus,
  clearCache: () => invalidateCloudCache(),

  // ---------- CATATAN HARIAN (DAILY LOGS) ----------
  saveDailyLog: async (log) => {
    const db = await openDB();
    await putRecord(db, 'catatan_harian', log);
    await sbUpsert('flokio_catatan_harian', {
      id: log.id,
      flok_id: log.flok_id,
      umur_hari: Number(log.umur_hari) || 0,
      data: log,
      updated_at: new Date().toISOString()
    });
    return log.id;
  },

  getDailyLogsByFlok: async (flokId) => {
    const db = await openDB();
    if (!flokId) return [];
    const cloudRows = await sbSelect('flokio_catatan_harian', `flok_id=eq.${encodeURIComponent(flokId)}&order=umur_hari.asc`);
    if (cloudRows !== null) {
      const logs = cloudRows.map(r => r.data).filter(Boolean).sort((a, b) => a.umur_hari - b.umur_hari);
      cacheBatchInBackground(db, 'catatan_harian', logs);
      return logs;
    }
    const all = await getAllRecords(db, 'catatan_harian');
    return all.filter(item => item.flok_id === flokId).sort((a, b) => a.umur_hari - b.umur_hari);
  },

  getDailyLogByUmur: async (flokId, umurHari) => {
    const logs = await window.FlokioDB.getDailyLogsByFlok(flokId);
    return logs.find(item => Number(item.umur_hari) === Number(umurHari)) || null;
  },

  deleteDailyLog: async (logId) => {
    const db = await openDB();
    await deleteRecord(db, 'catatan_harian', logId);
    await sbDelete('flokio_catatan_harian', `id=eq.${encodeURIComponent(logId)}`);
    return true;
  },

  clearDailyLogsByFlok: async (flokId) => {
    const db = await openDB();
    const all = await getAllRecords(db, 'catatan_harian');
    for (const item of all.filter(x => x.flok_id === flokId)) {
      await deleteRecord(db, 'catatan_harian', item.id);
    }
    await sbDelete('flokio_catatan_harian', `flok_id=eq.${encodeURIComponent(flokId)}`);
    return true;
  },

  // ---------- FLOK (SIKLUS PEMELIHARAAN) ----------
  saveFlok: async (flok) => {
    const db = await openDB();
    await putRecord(db, 'flok', flok);
    await sbUpsert('flokio_flok', {
      id: flok.id,
      kandang_id: flok.kandang_id,
      owner_id: flok.owner_id || null,
      data: flok,
      updated_at: new Date().toISOString()
    });
    return flok.id;
  },

  getFlok: async (id) => {
    const db = await openDB();
    const cloudRows = await sbSelect('flokio_flok', `id=eq.${encodeURIComponent(id)}&limit=1`);
    if (cloudRows !== null) {
      if (cloudRows.length > 0 && cloudRows[0].data) {
        await putRecord(db, 'flok', cloudRows[0].data);
        return cloudRows[0].data;
      }
      return null;
    }
    return getRecord(db, 'flok', id);
  },

  getAllFloks: async () => {
    const db = await openDB();
    const cloudRows = await sbSelect('flokio_flok', 'select=data');
    if (cloudRows !== null) {
      const floks = cloudRows.map(r => r.data).filter(Boolean);
      await clearStore(db, 'flok');
      for (const f of floks) await putRecord(db, 'flok', f);
      return floks;
    }
    return getAllRecords(db, 'flok');
  },

  getFloksByKandang: async (kandangId, ownerId = null) => {
    if (!kandangId) return [];
    const db = await openDB();
    let q = `kandang_id=eq.${encodeURIComponent(kandangId)}`;
    if (ownerId) q += `&owner_id=eq.${encodeURIComponent(ownerId)}`;

    const cloudRows = await sbSelect('flokio_flok', q);
    if (cloudRows !== null) {
      const floks = cloudRows.map(r => r.data).filter(Boolean);
      for (const f of floks) await putRecord(db, 'flok', f);
      return floks;
    }
    const all = await getAllRecords(db, 'flok');
    return all.filter(f => f.kandang_id === kandangId && (!ownerId || f.owner_id === ownerId));
  },

  getActiveFloksByKandang: async (kandangId, ownerId = null) => {
    const floks = await window.FlokioDB.getFloksByKandang(kandangId, ownerId);
    const aktif = floks.filter(f => f && f.status_siklus === 'berjalan');
    // Jika ada flok berjalan, kembalikan semuanya urut per lantai (1, 2, 3...)
    if (aktif.length > 0) {
      return aktif.sort((a, b) => (Number(a.lantai) || 1) - (Number(b.lantai) || 1));
    }
    return [];
  },

  getActiveFlokByKandang: async (kandangId, ownerId = null, lantai = null) => {
    if (!kandangId) return null;
    let floks = await window.FlokioDB.getFloksByKandang(kandangId, ownerId);

    if (lantai !== null && lantai !== undefined && lantai !== 'all') {
      const targetLantai = Number(lantai) || 1;
      floks = floks.filter(f => (Number(f.lantai) || 1) === targetLantai);
    }

    const aktif = floks.find(f => f.status_siklus === 'berjalan');
    if (aktif) return aktif;
    if (floks.length > 0) {
      floks.sort((a, b) => (b.nomor_flok || 0) - (a.nomor_flok || 0));
      return floks[0];
    }
    return null;
  },

  // ---------- KANDANG ----------
  saveKandang: async (kandang) => {
    const db = await openDB();
    await putRecord(db, 'kandang', kandang);
    await sbUpsert('flokio_kandang', {
      id: kandang.id,
      owner_id: kandang.owner_id || null,
      data: kandang,
      updated_at: new Date().toISOString()
    });
    return kandang.id;
  },

  getKandang: async (id) => {
    const db = await openDB();
    const cloudRows = await sbSelect('flokio_kandang', `id=eq.${encodeURIComponent(id)}&limit=1`);
    if (cloudRows !== null) {
      if (cloudRows.length > 0 && cloudRows[0].data) {
        await putRecord(db, 'kandang', cloudRows[0].data);
        return cloudRows[0].data;
      }
      return null;
    }
    return getRecord(db, 'kandang', id);
  },

  getAllKandang: async () => {
    const db = await openDB();
    const cloudRows = await sbSelect('flokio_kandang', 'select=data');
    if (cloudRows !== null) {
      const list = cloudRows.map(r => r.data).filter(Boolean);
      await clearStore(db, 'kandang');
      for (const k of list) await putRecord(db, 'kandang', k);
      return list;
    }
    return getAllRecords(db, 'kandang');
  },

  getKandangsByOwner: async (ownerId) => {
    const db = await openDB();
    if (!ownerId) return window.FlokioDB.getAllKandang();

    const cloudRows = await sbSelect('flokio_kandang', `owner_id=eq.${encodeURIComponent(ownerId)}`);
    if (cloudRows !== null) {
      const list = cloudRows.map(r => r.data).filter(Boolean);
      cacheBatchInBackground(db, 'kandang', list);
      return list;
    }

    const all = await getAllRecords(db, 'kandang');
    return all.filter(k => k.owner_id === ownerId);
  },

  deleteKandang: async (id) => {
    const db = await openDB();
    await deleteRecord(db, 'kandang', id);
    // Hapus juga flok & catatan harian terkait di lokal
    const localFloks = await getAllRecords(db, 'flok');
    const delFloks = localFloks.filter(f => f.kandang_id === id);
    for (const f of delFloks) {
      await deleteRecord(db, 'flok', f.id);
      const localLogs = await getAllRecords(db, 'catatan_harian');
      for (const l of localLogs.filter(x => x.flok_id === f.id)) {
        await deleteRecord(db, 'catatan_harian', l.id);
      }
    }
    // Di Supabase otomatis CASCADE DELETE flok & catatan harian!
    await sbDelete('flokio_kandang', `id=eq.${encodeURIComponent(id)}`);
    return true;
  },

  clearAllKandang: async () => {
    const db = await openDB();
    await clearStore(db, 'kandang');
    return true;
  },

  // ---------- SIMPAN & HAPUS OWNER / ANAK KANDANG SECARA ATOMIK (ANTI RACE-CONDITION) ----------
  saveOwner: async (owner) => {
    if (!owner || !owner.id) return { ok: false, error: 'Data owner tidak valid' };
    const db = await openDB();
    const res = await sbUpsert('flokio_owners', {
      id: owner.id,
      user_id: (owner.user || '').toLowerCase(),
      wa: owner.wa || '',
      data: owner,
      updated_at: new Date().toISOString()
    });
    const owRec = await getRecord(db, 'settings', 'owner_accounts_list');
    const owArr = owRec && Array.isArray(owRec._val) ? owRec._val : [];
    const idx = owArr.findIndex(o => o.id === owner.id);
    if (idx >= 0) owArr[idx] = owner;
    else owArr.unshift(owner);
    await putRecord(db, 'settings', { key: 'owner_accounts_list', _val: owArr });
    try { localStorage.setItem('flokio_owner_accounts', JSON.stringify(owArr)); } catch (_) {}
    return res;
  },

  saveAnakKandang: async (ak) => {
    if (!ak || !ak.id) return { ok: false, error: 'Data anak kandang tidak valid' };
    const db = await openDB();
    const res = await sbUpsert('flokio_anak_kandang', {
      id: ak.id,
      owner_id: ak.owner_id || null,
      user_id: (ak.user || '').toLowerCase(),
      data: ak,
      updated_at: new Date().toISOString()
    });
    const akRec = await getRecord(db, 'settings', 'anak_kandang_list');
    const akArr = akRec && Array.isArray(akRec._val) ? akRec._val : [];
    const idx = akArr.findIndex(a => a.id === ak.id);
    if (idx >= 0) akArr[idx] = ak;
    else akArr.push(ak);
    await putRecord(db, 'settings', { key: 'anak_kandang_list', _val: akArr });
    return res;
  },

  deleteAnakKandang: async (akId) => {
    if (!akId) return false;
    const db = await openDB();
    await sbDelete('flokio_anak_kandang', `id=eq.${encodeURIComponent(akId)}`);
    const akRec = await getRecord(db, 'settings', 'anak_kandang_list');
    const akArr = akRec && Array.isArray(akRec._val) ? akRec._val : [];
    const cleaned = akArr.filter(a => a.id !== akId);
    await putRecord(db, 'settings', { key: 'anak_kandang_list', _val: cleaned });
    return true;
  },

  // ---------- HAPUS OWNER BERSIH TOTAL (CASCADE DELETE CLOUD + LOKAL) ----------
  deleteOwner: async (ownerId) => {
    if (!ownerId) return false;
    const db = await openDB();

    // 1. Hapus di Supabase (PostgreSQL ON DELETE CASCADE otomatis hapus anak_kandang, kandang, flok, catatan_harian!)
    await sbDelete('flokio_owners', `id=eq.${encodeURIComponent(ownerId)}`);

    // 2. Hapus bersih seluruh data turunan di cache lokal IndexedDB
    const localK = await getAllRecords(db, 'kandang');
    const ownerKIds = new Set(localK.filter(k => k.owner_id === ownerId).map(k => k.id));
    for (const kId of ownerKIds) {
      await deleteRecord(db, 'kandang', kId);
    }

    const localF = await getAllRecords(db, 'flok');
    const ownerFIds = new Set(localF.filter(f => f.owner_id === ownerId || ownerKIds.has(f.kandang_id)).map(f => f.id));
    for (const fId of ownerFIds) {
      await deleteRecord(db, 'flok', fId);
    }

    const localLogs = await getAllRecords(db, 'catatan_harian');
    for (const l of localLogs) {
      if (ownerFIds.has(l.flok_id)) {
        await deleteRecord(db, 'catatan_harian', l.id);
      }
    }

    // Bersihkan dari cache daftar anak kandang lokal
    const akRec = await getRecord(db, 'settings', 'anak_kandang_list');
    const akArr = akRec && Array.isArray(akRec._val) ? akRec._val : [];
    const cleanedAK = akArr.filter(a => a.owner_id !== ownerId);
    await putRecord(db, 'settings', { key: 'anak_kandang_list', _val: cleanedAK });

    // Bersihkan dari cache daftar owner lokal
    const owRec = await getRecord(db, 'settings', 'owner_accounts_list');
    const owArr = owRec && Array.isArray(owRec._val) ? owRec._val : [];
    const cleanedOw = owArr.filter(o => o.id !== ownerId);
    await putRecord(db, 'settings', { key: 'owner_accounts_list', _val: cleanedOw });
    try { localStorage.setItem('flokio_owner_accounts', JSON.stringify(cleanedOw)); } catch (_) {}

    return true;
  },

  // ---------- SETTINGS & AKUN (CLOUD-SYNCED UNTUK AKUN, LOKAL UNTUK SESI) ----------
  saveSetting: async (key, value) => {
    const db = await openDB();
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
      await putRecord(db, 'settings', { key, ...value, _val: value });
    } else {
      await putRecord(db, 'settings', { key, _val: value });
    }

    if (LOCAL_ONLY_SETTINGS.has(key)) {
      return true;
    }

    if (key === 'owner_accounts_list') {
      await syncArrayToCloudTable('flokio_owners', value, (o) => ({
        id: o.id,
        user_id: (o.user || '').toLowerCase(),
        wa: o.wa || '',
        data: o,
        updated_at: new Date().toISOString()
      }));
      return true;
    }

    if (key === 'anak_kandang_list') {
      await syncArrayToCloudTable('flokio_anak_kandang', value, (a) => ({
        id: a.id,
        owner_id: a.owner_id || null,
        user_id: (a.user || '').toLowerCase(),
        data: a,
        updated_at: new Date().toISOString()
      }));
      return true;
    }

    await sbUpsert('flokio_settings', {
      key,
      data: { _val: value },
      updated_at: new Date().toISOString()
    });
    return true;
  },

  getSetting: async (key) => {
    const db = await openDB();

    if (!LOCAL_ONLY_SETTINGS.has(key)) {
      if (key === 'owner_accounts_list') {
        const cloudRows = await sbSelect('flokio_owners', 'select=data');
        if (cloudRows !== null) {
          const list = cloudRows.map(r => r.data).filter(Boolean);
          await putRecord(db, 'settings', { key, _val: list });
          try { localStorage.setItem('flokio_owner_accounts', JSON.stringify(list)); } catch (_) {}
          return list;
        }
      } else if (key === 'anak_kandang_list') {
        const cloudRows = await sbSelect('flokio_anak_kandang', 'select=data');
        if (cloudRows !== null) {
          const list = cloudRows.map(r => r.data).filter(Boolean);
          await putRecord(db, 'settings', { key, _val: list });
          return list;
        }
      } else {
        const cloudRows = await sbSelect('flokio_settings', `key=eq.${encodeURIComponent(key)}&limit=1`);
        if (cloudRows !== null && cloudRows.length > 0 && cloudRows[0].data) {
          const val = cloudRows[0].data._val !== undefined ? cloudRows[0].data._val : cloudRows[0].data;
          await putRecord(db, 'settings', { key, _val: val });
          return val;
        }
      }
    }

    const record = await getRecord(db, 'settings', key);
    if (!record) return null;
    return record._val !== undefined ? record._val : record;
  },

  // ---------- RESET & PEMBERSIHAN DATA (TERISOLASI PER OWNER JIKA ownerId DIBERIKAN) ----------
  resetAllFlokAndLogs: async (ownerId = null) => {
    const db = await openDB();
    if (ownerId) {
      // Hanya reset flok & catatan harian milik ownerId ini (aman untuk multi-owner!)
      const localF = await getAllRecords(db, 'flok');
      const ownerFIds = new Set(localF.filter(f => f.owner_id === ownerId).map(f => f.id));
      for (const fId of ownerFIds) await deleteRecord(db, 'flok', fId);
      const localLogs = await getAllRecords(db, 'catatan_harian');
      for (const l of localLogs) {
        if (ownerFIds.has(l.flok_id)) await deleteRecord(db, 'catatan_harian', l.id);
      }
      // Di Supabase: hapus flok milik ownerId (ON DELETE CASCADE otomatis hapus catatan_harian terkait!)
      await sbDelete('flokio_flok', `owner_id=eq.${encodeURIComponent(ownerId)}`);

      const kandangs = await window.FlokioDB.getKandangsByOwner(ownerId);
      for (const k of kandangs) {
        k.status = 'kosong';
        await window.FlokioDB.saveKandang(k);
      }
      return true;
    }

    // Reset global (hanya dipanggil dari Master Developer)
    await clearStore(db, 'flok');
    await clearStore(db, 'catatan_harian');
    await sbDelete('flokio_catatan_harian', 'id=neq.__never__');
    await sbDelete('flokio_flok', 'id=neq.__never__');

    const kandangs = await window.FlokioDB.getAllKandang();
    for (const k of kandangs) {
      k.status = 'kosong';
      await window.FlokioDB.saveKandang(k);
    }
    return true;
  },

  cleanLegacyDummyFlok: async () => {
    try {
      const db = await openDB();
      const floks = await getAllRecords(db, 'flok');
      const hasDummy = floks.some(f => f.id === 'flok_k01_4');
      if (hasDummy) {
        console.log('[FlokioDB] Membersihkan data dummy bawaan (flok_k01_4)...');
        await clearStore(db, 'flok');
        await clearStore(db, 'catatan_harian');
        await clearStore(db, 'kandang');
      }

      // Hapus kandang yatim 'k01' tanpa owner_id agar tidak pernah bocor antar owner
      const localK = await getAllRecords(db, 'kandang');
      for (const k of localK) {
        if (!k.owner_id) {
          await deleteRecord(db, 'kandang', k.id);
        }
      }

      const penjaga = await getRecord(db, 'settings', 'current_penjaga');
      if (penjaga && (penjaga.nama === 'Budi Santoso' || (penjaga._val && penjaga._val.nama === 'Budi Santoso'))) {
        await deleteRecord(db, 'settings', 'current_penjaga');
      }
    } catch (e) {
      console.warn('Gagal bersihkan data dummy legacy:', e);
    }
  },

  // ---------- EKSPOR & IMPOR CADANGAN ----------
  exportAllData: async () => {
    const db = await openDB();
    const payload = {
      app: 'Flokio Broiler App',
      version: DB_VERSION,
      timestamp: new Date().toISOString(),
      kandang: await window.FlokioDB.getAllKandang(),
      flok: await window.FlokioDB.getAllFloks(),
      catatan_harian: await getAllRecords(db, 'catatan_harian'),
      settings: await getAllRecords(db, 'settings')
    };
    return JSON.stringify(payload, null, 2);
  },

  importAllData: async (jsonString) => {
    const db = await openDB();
    const data = JSON.parse(jsonString);

    if (Array.isArray(data.kandang)) {
      await clearStore(db, 'kandang');
      for (const k of data.kandang) await window.FlokioDB.saveKandang(k);
    }
    if (Array.isArray(data.flok)) {
      await clearStore(db, 'flok');
      for (const f of data.flok) await window.FlokioDB.saveFlok(f);
    }
    if (Array.isArray(data.catatan_harian)) {
      await clearStore(db, 'catatan_harian');
      for (const c of data.catatan_harian) await window.FlokioDB.saveDailyLog(c);
    }
    if (Array.isArray(data.settings)) {
      await clearStore(db, 'settings');
      for (const s of data.settings) await putRecord(db, 'settings', s);
    }
    return true;
  }
};
