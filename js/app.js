/**
 * Flokio Main Application Logic
 * Siklus Lengkap Broiler (Chick-in s.d. Panen Total), Rekap 10 Kolom Dinamis,
 * Sesi Persisten (Anti-Logout saat Refresh) & Format Tampilan Konsisten.
 */

// ================= GLOBAL STATE =================
let currentRole = 'kandang';    // 'kandang' | 'owner'
let currentDevice = 'phone';     // 'phone' | 'tablet'
let currentScreen = 'login';     // 'login' | 'beranda' | 'kandang' | 'rekap' | 'akun'
let activeKandangId = 'k01';
let activeKandangObj = null;
let selectedLokasiFilter = 'all'; // 'all' | nama lokasi spesifik (misal: 'Cinere')
let activeFloor = 1;             // 'all' (Gabungan Total 1 Kandang) | 1..5 (Lantai spesifik)
let kandangFloorFloks = [];      // Semua flok aktif di kandang yang dipilih (1 per lantai)
let kandangFloorLogsMap = {};    // Map flok.id -> dailyLogs[] untuk kalkulasi gabungan cepat
let kandangHarvestedFloks = [];  // Daftar flok yang sudah dipanen (Arsip Siklus Owner)
let selectedHistoryFlokId = null; // ID flok panen yang sedang dibuka Owner (null = siklus berjalan)
let activeFlok = null;
let dailyLogs = [];
let currentInputUmur = 16;       // Umur yang sedang aktif di-inspect / di-input (1 s.d. 42)
let currentWeekTab = 2;          // Default Minggu 2 (H8-14)
const MAX_CYCLE_DAYS = 42;
const MAX_CYCLE_WEEKS = 6;
let pakanUnit = 'kg';            // 'kg' | 'sak'
let panenMode = 'jarang';        // 'jarang' | 'total'
let lastHarvestReportText = '';
let isSavingLog = false;

function setBtnLoading(btnId, isLoading, loadingText = '⏳ Memproses...') {
  const btn = document.getElementById(btnId);
  if (!btn) return;
  if (isLoading) {
    if (!btn.dataset.origHtml) btn.dataset.origHtml = btn.innerHTML;
    btn.disabled = true;
    btn.classList.add('opacity-70', 'cursor-wait');
    btn.innerText = loadingText;
  } else {
    btn.disabled = false;
    btn.classList.remove('opacity-70', 'cursor-wait');
    if (btn.dataset.origHtml) btn.innerHTML = btn.dataset.origHtml;
  }
}

let currentPenjaga = {
  nama: 'Petugas Kandang',
  wa: ''
};

let currentOwner = {
  nama: 'Indra',
  farm: 'Peternakan',
  user: 'indra',
  wa: '',
  tier: 'standar',
  quota_kandang: 3,
  quota_ak: 3
};

// ================= STRUKTUR TIER LISENSI OWNER (MEMBERSHIP SAAS) =================
const OWNER_TIERS = {
  standar: {
    id: 'standar',
    nama: 'Tier Standar',
    badge: '🥉 Tier Standar',
    badgeClass: 'bg-amber-50 text-amber-800 border-amber-200',
    maxKandang: 3,
    maxAnakKandang: 3,
    desc: 'Paket Pemula (Maks. 3 Kandang & 3 Anak Kandang)'
  },
  pro: {
    id: 'pro',
    nama: 'Tier Pro',
    badge: '🥈 Tier Pro',
    badgeClass: 'bg-sky-50 text-sky-800 border-sky-200',
    maxKandang: 8,
    maxAnakKandang: 8,
    desc: 'Paket Bisnis (Maks. 8 Kandang & 8 Anak Kandang)'
  },
  juragan: {
    id: 'juragan',
    nama: 'Tier Juragan',
    badge: '🥇 Tier Juragan',
    badgeClass: 'bg-emerald-50 text-emerald-800 border-emerald-200',
    maxKandang: 50,
    maxAnakKandang: 50,
    desc: 'Paket Enterprise (Unlimited Kandang & Anak Kandang)'
  }
};

function getActiveOwnerTier() {
  const tierKey = (currentOwner && currentOwner.tier) ? currentOwner.tier.toLowerCase() : 'standar';
  return OWNER_TIERS[tierKey] || OWNER_TIERS.standar;
}

// ================= ISOLASI DATA MULTI-TENANT (PER AKUN OWNER) =================
function getActiveOwnerId() {
  if (currentRole === 'kandang' && currentPenjaga && currentPenjaga.owner_id) {
    return currentPenjaga.owner_id;
  }
  if (currentOwner && (currentOwner.id || currentOwner.user)) {
    return currentOwner.id || currentOwner.user;
  }
  return null;
}

async function getOwnerKandangs() {
  const oid = getActiveOwnerId();
  if (!oid) return [];

  // 1. Ambil kandang khusus milik owner aktif ini langsung dari Cloud DB / Cache
  let myK = (await FlokioDB.getKandangsByOwner(oid)) || [];

  // Isolasi ketat: Anak Kandang hanya boleh melihat & memilih kandang yang di-assign ke dirinya
  if (currentRole === 'kandang') {
    const assignedId = currentPenjaga && currentPenjaga.kandang_id;
    return assignedId ? myK.filter(k => k && k.id === assignedId) : [];
  }

  // 2. Jika Owner baru belum punya kandang sama sekali, buatkan otomatis Kandang 01 bersih khusus owner ini
  if (myK.length === 0 && currentRole === 'owner') {
    const cleanK = {
      id: `k_${oid}_01`,
      nama: 'Kandang 01',
      tipe: 'Closed House',
      kapasitas: 5000,
      status: 'kosong',
      owner_id: oid,
      operator_default: '-',
      operator_wa: ''
    };
    await FlokioDB.saveKandang(cleanK);
    myK = [cleanK];
  }

  return myK;
}

async function getOwnerAnakKandangList() {
  const oid = getActiveOwnerId();
  if (!oid) return [];
  const allAK = (await FlokioDB.getSetting('anak_kandang_list')) || [];
  if (!Array.isArray(allAK)) return [];

  // Isolasi ketat: hanya tampilkan anak kandang milik owner aktif ini
  return allAK.filter(a => a && a.owner_id === oid);
}

// ================= SESI PENGGUNA (PERSISTENCE ANTI-LOGOUT REFRESH) =================
const SESSION_KEY = 'flokio_user_session';
const DEVICE_MODE_KEY = 'flokio_device_mode';

function getSavedSession() {
  try {
    const raw = localStorage.getItem(SESSION_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch (e) {
    return null;
  }
}

function saveSession(role, screen = 'beranda') {
  try {
    const session = {
      isLoggedIn: true,
      role: role,
      lastScreen: screen === 'login' ? 'beranda' : screen,
      timestamp: Date.now()
    };
    localStorage.setItem(SESSION_KEY, JSON.stringify(session));
  } catch (e) {
    console.warn('[Session] Gagal simpan sesi:', e);
  }
}

function updateSessionScreen(screen) {
  const session = getSavedSession();
  if (session && session.isLoggedIn) {
    session.lastScreen = screen === 'login' ? 'beranda' : screen;
    try {
      localStorage.setItem(SESSION_KEY, JSON.stringify(session));
    } catch (_) {}
  }
}

function clearSession() {
  try {
    localStorage.removeItem(SESSION_KEY);
  } catch (e) {}
}

// ================= PENGATURAN FORMAT TAMPILAN KONSISTEN =================
function getDeviceModePref() {
  return localStorage.getItem(DEVICE_MODE_KEY) || 'auto';
}

function setDeviceModePref(mode) {
  localStorage.setItem(DEVICE_MODE_KEY, mode);
  applyLayout();
  updateDeviceButtonsUI();
  showToast(`Format Layar Diatur: ${mode === 'auto' ? 'Otomatis' : (mode === 'phone' ? 'Kunci Mode HP' : 'Kunci Mode Tablet')}`);
}

function resolveActiveDevice() {
  const pref = getDeviceModePref();
  if (pref === 'phone') return 'phone';
  if (pref === 'tablet') return 'tablet';
  // Mode Auto: Deteksi lebar layar riil
  return window.innerWidth >= 768 ? 'tablet' : 'phone';
}

function updateDeviceButtonsUI() {
  const pref = getDeviceModePref();
  const bPhone = document.getElementById('btnDevicePhone');
  const bAuto = document.getElementById('btnDeviceAuto');
  const bTab = document.getElementById('btnDeviceTablet');

  const activeBtn = 'px-1.5 py-0.5 rounded font-bold bg-white text-slate-900 shadow-xs transition-all';
  const inactiveBtn = 'px-1.5 py-0.5 rounded text-slate-500 hover:text-slate-900 transition-all';

  if (bPhone) bPhone.className = pref === 'phone' ? activeBtn : inactiveBtn;
  if (bAuto) bAuto.className = pref === 'auto' ? activeBtn : inactiveBtn;
  if (bTab) bTab.className = pref === 'tablet' ? activeBtn : inactiveBtn;

  // Tombol di Layar Akun
  const optAuto = document.getElementById('btnOptDeviceAuto');
  const optPhone = document.getElementById('btnOptDevicePhone');
  const optTab = document.getElementById('btnOptDeviceTablet');

  const activeOpt = 'p-2.5 rounded-xl border-2 border-[#3B5166] bg-slate-50 text-center transition-all shadow-xs';
  const inactiveOpt = 'p-2.5 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-center transition-all';

  if (optAuto) optAuto.className = pref === 'auto' ? activeOpt : inactiveOpt;
  if (optPhone) optPhone.className = pref === 'phone' ? activeOpt : inactiveOpt;
  if (optTab) optTab.className = pref === 'tablet' ? activeOpt : inactiveOpt;
}

// Layout Controller Terpadu (Menghilangkan Lonjakan / Morphing UI)
function applyLayout() {
  currentDevice = resolveActiveDevice();
  const shell = document.getElementById('appShell');
  const sidebar = document.getElementById('sidebar');
  const bottomNav = document.getElementById('bottomNav');
  const mainTopHeader = document.getElementById('mainTopHeader');
  if (!shell) return;

  if (currentScreen === 'login') {
    // LAYAR LOGIN
    if (sidebar) {
      sidebar.classList.add('hidden');
      sidebar.classList.remove('flex');
    }
    if (bottomNav) bottomNav.classList.add('hidden');
    if (mainTopHeader) mainTopHeader.classList.add('hidden');

    if (currentDevice === 'tablet') {
      shell.className = 'w-full max-w-md md:max-w-xl mx-auto flex-1 flex flex-col justify-center bg-white rounded-3xl shadow-xl min-h-[640px] my-auto border border-slate-200/80 overflow-hidden relative p-4';
    } else {
      shell.className = 'w-full max-w-md mx-auto flex-1 flex flex-col justify-center bg-white min-h-screen shadow-md relative p-2';
    }
    return;
  }

  if (currentScreen === 'master') {
    // DASHBOARD KHUSUS MASTER DEVELOPER (GUA)
    if (sidebar) {
      sidebar.classList.add('hidden');
      sidebar.classList.remove('flex');
    }
    if (bottomNav) bottomNav.classList.add('hidden');
    if (mainTopHeader) mainTopHeader.classList.add('hidden');
    shell.className = 'w-full max-w-4xl mx-auto flex-1 flex flex-col bg-slate-100 min-h-screen shadow-lg p-2 sm:p-4 my-auto';
    return;
  }

  // LAYAR KERJA (BERANDA, KANDANG, REKAP, AKUN)
  if (mainTopHeader) mainTopHeader.classList.remove('hidden');

  if (currentDevice === 'tablet') {
    // MODE TABLET / LAPTOP (LEBAR + SIDEBAR KIRI TETAP KONSISTEN)
    shell.className = 'w-full max-w-5xl mx-auto flex-1 flex flex-row bg-white rounded-3xl shadow-xl min-h-[820px] my-4 overflow-hidden border border-slate-200/80 relative';

    if (sidebar) {
      sidebar.classList.remove('hidden');
      sidebar.classList.add('flex');
      updateSidebarNavState(currentScreen);
    }
    if (bottomNav) bottomNav.classList.add('hidden');

  } else {
    // MODE HP (RAMPING VERTIKAL + NAVIGASI BAWAH TETAP KONSISTEN)
    shell.className = 'w-full max-w-md mx-auto flex-1 flex flex-col bg-white min-h-screen shadow-md relative';

    if (sidebar) {
      sidebar.classList.add('hidden');
      sidebar.classList.remove('flex');
    }
    if (bottomNav) bottomNav.classList.remove('hidden');
    updateBottomNavState(currentScreen);
  }
}

window.addEventListener('resize', () => {
  if (getDeviceModePref() === 'auto') {
    applyLayout();
  }
});

// ================= INITIALIZATION & SERVICE WORKER =================
document.addEventListener('DOMContentLoaded', async () => {
  // 1. Daftarkan Service Worker untuk PWA Offline
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js')
      .then(reg => console.log('[PWA] Service Worker aktif:', reg.scope))
      .catch(err => console.warn('[PWA] Service Worker register gagal:', err));
  }

  // 2. Buka Database & Muat Data Aktif
  try {
    await FlokioDB.open();

    // Pastikan Akun Owner dan Tim Anak Kandang (Maks 3) siap
    await ensureAuthData();

    // Muat data penjaga aktif HANYA jika ada sesi login aktif di perangkat ini (jangan pernah bocorkan akun lain)
    const savedSessInit = getSavedSession();
    const savedPenjaga = await FlokioDB.getSetting('current_penjaga');
    if (savedSessInit && savedSessInit.isLoggedIn && savedPenjaga && savedPenjaga.nama) {
      currentPenjaga = {
        ...savedPenjaga,
        user: savedPenjaga.user || savedPenjaga.nama.replace(/\s+/g, '').toLowerCase(),
        wa: savedPenjaga.wa || ''
      };
    } else {
      currentPenjaga = null;
    }

    // Muat Flok Aktif hanya jika masih ada sesi valid (cegah pembuatan Kandang 01 yatim untuk owner yang sudah dihapus)
    if (savedSessInit && savedSessInit.isLoggedIn && currentOwner) {
      await reloadAppData();
    }

    // Inisialisasi dropdown umur (Hari 1 s.d. Hari 35)
    initUmurDropdown();

    // Set umur input ke hari data terbaru atau hari ke-1
    if (dailyLogs.length > 0) {
      const maxUmur = Math.max(...dailyLogs.map(l => l.umur_hari));
      currentInputUmur = Math.min(MAX_CYCLE_DAYS, maxUmur);
      currentWeekTab = Math.min(MAX_CYCLE_WEEKS, Math.ceil(currentInputUmur / 7));
    } else {
      currentInputUmur = 1;
      currentWeekTab = 1;
    }

  } catch (err) {
    console.error('[App Init] Gagal inisialisasi data:', err);
  }

  // 3. Cek apakah ada token aktivasi Owner dari link Master (#activate=...)
  await checkActivationHash();

  // 4. Render Views & Sinkronisasi Indikator Layout
  updateDeviceButtonsUI();
  await renderKandangDropdowns();
  await renderKandangScreen();
  renderAllViews();
  selectUmur(currentInputUmur);
  renderLoginQuickAccess();

  // 5. CEK SESI PERSISTEN AGAR TIDAK LOGOUT SAAT DI-REFRESH
  const savedSession = getSavedSession();
  if (savedSession && savedSession.isLoggedIn) {
    setRole(savedSession.role || 'kandang');
    navigateTo(savedSession.lastScreen || 'beranda');
  } else {
    setRole('kandang');
    navigateTo('login');
  }
});

// Helper Lokasi Kandang (Lokasi -> Kandang -> Floor)
function getKandangLokasi(k) {
  if (k && k.lokasi && k.lokasi.trim()) return k.lokasi.trim();
  if (currentOwner && currentOwner.farm && currentOwner.farm.trim()) return currentOwner.farm.trim();
  return 'Lokasi Utama';
}

function populateLokasiDatalist(kandangs) {
  const dl = document.getElementById('ownerLokasiDatalist');
  if (!dl) return;
  const set = new Set();
  if (currentOwner && currentOwner.farm && currentOwner.farm.trim()) {
    set.add(currentOwner.farm.trim());
  }
  (kandangs || []).forEach(k => {
    const lok = getKandangLokasi(k);
    if (lok) set.add(lok);
  });
  dl.innerHTML = Array.from(set).map(l => `<option value="${escapeHtml(l)}"></option>`).join('');
}

function selectLokasiFilter(lok) {
  selectedLokasiFilter = lok || 'all';
  renderKandangScreen();
}

// Helper: tentukan lantai apa saja yang boleh diakses user aktif (Opsi C: Semua Lantai atau Lantai Spesifik)
function getAllowedFloorsForCurrentUser(jumlahLantai) {
  const total = Math.max(1, Number(jumlahLantai) || 1);
  const allFloors = Array.from({ length: total }, (_, i) => i + 1);
  if (currentRole === 'owner') {
    return { canViewAll: total > 1, floors: allFloors };
  }
  if (currentPenjaga && currentPenjaga.lantai && currentPenjaga.lantai !== 'all') {
    const f = Math.min(total, Math.max(1, Number(currentPenjaga.lantai) || 1));
    return { canViewAll: false, floors: [f] };
  }
  return { canViewAll: total > 1, floors: allFloors };
}

// Helper: hitung metrik gabungan 1 kandang penuh dari seluruh lantai aktif
function computeCombinedKandangMetrics() {
  let totalPopAwal = 0;
  let totalSisa = 0;
  let totalDeplesiEkor = 0;
  let totalPakanKg = 0;
  let totalPanenJarangEkor = 0;
  let totalPanenJarangKg = 0;
  let maxUmur = 0;
  let weightedBWSum = 0;
  let weightedBWPop = 0;
  const breakdown = [];

  for (const fl of kandangFloorFloks) {
    const logs = kandangFloorLogsMap[fl.id] || [];
    const m = computeFlokMetrics(fl, logs);
    totalPopAwal += (Number(m.populasiAwal) || 0);
    totalSisa += (Number(m.sisaAyam) || 0);
    totalDeplesiEkor += (Number(m.totalMati) || 0);
    totalPakanKg += (Number(m.totalPakanPakai) || 0);
    totalPanenJarangEkor += (Number(m.totalPanenJarangEkor) || 0);
    totalPanenJarangKg += (Number(m.totalPanenJarangKg) || 0);
    const flUmur = Number(m.maxLoggedUmur) || 0;
    if (flUmur > maxUmur) maxUmur = flUmur;
    const flBW = Number(m.latestBW) || 0;
    if (flBW > 0 && m.sisaAyam > 0) {
      weightedBWSum += flBW * m.sisaAyam;
      weightedBWPop += m.sisaAyam;
    }
    breakdown.push({ flok: fl, metrics: m, lantai: Number(fl.lantai) || 1 });
  }

  const deplesiPct = totalPopAwal > 0 ? (totalDeplesiEkor / totalPopAwal) * 100 : 0;
  const livabilityPct = Math.max(0, 100 - deplesiPct);
  const avgBWGram = weightedBWPop > 0 ? Math.round(weightedBWSum / weightedBWPop) : 0;
  const avgBWKg = avgBWGram / 1000;
  const estBiomassaKg = (totalSisa * avgBWKg) + totalPanenJarangKg;
  const fcrGabungan = (estBiomassaKg > 0 && totalPakanKg > 0) ? (totalPakanKg / estBiomassaKg) : 0;
  const ipGabungan = (fcrGabungan > 0 && maxUmur > 0 && avgBWKg > 0)
    ? Math.round(((livabilityPct * avgBWKg) / (fcrGabungan * maxUmur)) * 100)
    : 0;

  return {
    totalPopAwal,
    totalSisa,
    totalDeplesiEkor,
    deplesiPct,
    livabilityPct,
    totalPakanKg,
    totalPanenJarangEkor,
    totalPanenJarangKg,
    maxUmur,
    avgBWGram,
    fcrGabungan,
    ipGabungan,
    breakdown
  };
}

// Helper: Muat ulang flok (seluruh lantai) dan catatan harian dari DB
async function reloadAppData() {
  await FlokioDB.cleanLegacyDummyFlok();

  const myKandangs = await getOwnerKandangs();

  if (!activeKandangId || !myKandangs.some(k => k.id === activeKandangId)) {
    activeKandangId = myKandangs.length > 0 ? myKandangs[0].id : null;
  }
  activeKandangObj = myKandangs.find(k => k.id === activeKandangId) || null;

  await renderKandangDropdowns();

  const numFloors = Math.max(1, Number(activeKandangObj?.jumlah_lantai) || 1);
  const allowed = getAllowedFloorsForCurrentUser(numFloors);

  // Validasi activeFloor sesuai izin user & jumlah lantai kandang
  if (numFloors <= 1) {
    activeFloor = 1;
  } else if (activeFloor === 'all') {
    if (!allowed.canViewAll) activeFloor = allowed.floors[0];
  } else if (!allowed.floors.includes(Number(activeFloor))) {
    activeFloor = (currentRole === 'owner' && allowed.canViewAll) ? 'all' : allowed.floors[0];
  }

  kandangFloorFloks = [];
  kandangFloorLogsMap = {};
  kandangHarvestedFloks = [];

  if (activeKandangId) {
    const allFloksK = (await FlokioDB.getFloksByKandang(activeKandangId, getActiveOwnerId())) || [];
    kandangFloorFloks = allFloksK
      .filter(f => f && f.status_siklus === 'berjalan')
      .sort((a, b) => (Number(a.lantai) || 1) - (Number(b.lantai) || 1));
    kandangHarvestedFloks = allFloksK
      .filter(f => f && f.status_siklus === 'panen')
      .sort((a, b) => new Date(b.panen_total?.waktu_panen || b.tanggal_chickin || 0) - new Date(a.panen_total?.waktu_panen || a.tanggal_chickin || 0));

    // Muat catatan harian semua lantai SECARA PARALEL (jauh lebih cepat!)
    await Promise.all(kandangFloorFloks.map(async (f) => {
      if (!f.standar_mingguan) {
        f.standar_mingguan = {
          m1: { umur: 7, std_bw_gram: 185, std_fcr: 0.90 },
          m2: { umur: 14, std_bw_gram: 475, std_fcr: 1.18 },
          m3: { umur: 21, std_bw_gram: 1020, std_fcr: 1.38 },
          m4: { umur: 28, std_bw_gram: 1650, std_fcr: 1.52 }
        };
        await FlokioDB.saveFlok(f);
      }
      kandangFloorLogsMap[f.id] = await FlokioDB.getDailyLogsByFlok(f.id);
    }));

    const histFlok = (currentRole === 'owner' && selectedHistoryFlokId)
      ? kandangHarvestedFloks.find(f => f.id === selectedHistoryFlokId)
      : null;

    if (histFlok) {
      activeFlok = histFlok;
      kandangFloorLogsMap[histFlok.id] = await FlokioDB.getDailyLogsByFlok(histFlok.id);
    } else {
      selectedHistoryFlokId = null;
      if (activeFloor === 'all') {
        activeFlok = kandangFloorFloks[0] || null;
      } else {
        activeFlok = kandangFloorFloks.find(f => (Number(f.lantai) || 1) === Number(activeFloor)) || null;
      }
    }
  } else {
    selectedHistoryFlokId = null;
    activeFlok = null;
  }

  if (activeFlok) {
    dailyLogs = kandangFloorLogsMap[activeFlok.id] || await FlokioDB.getDailyLogsByFlok(activeFlok.id);
  } else {
    dailyLogs = [];
  }
  renderHistoryFlokSelectors();
}

function renderHistoryFlokSelectors() {
  const sel = document.getElementById('rekapHistoryFlokSelect');
  const emptyBox = document.getElementById('emptyStateHistoryBox');

  if (sel) {
    if (currentRole === 'owner' && kandangHarvestedFloks.length > 0) {
      let opts = `<option value="">🟢 Siklus Berjalan${kandangFloorFloks.length === 0 ? ' (Kosong)' : ''}</option>`;
      kandangHarvestedFloks.forEach(f => {
        const lInfo = f.lantai ? ` Lt.${f.lantai}` : '';
        const ipInfo = f.panen_total?.ip ? ` • IP ${f.panen_total.ip}` : '';
        const tglInfo = f.panen_total?.tanggal ? ` (${formatDateShort(f.panen_total.tanggal)})` : '';
        opts += `<option value="${escapeHtml(f.id)}">📜 Arsip Panen Flok #${f.nomor_flok || 1}${lInfo}${tglInfo}${ipInfo}</option>`;
      });
      sel.innerHTML = opts;
      sel.value = selectedHistoryFlokId || '';
      sel.classList.remove('hidden');
    } else {
      sel.classList.add('hidden');
      sel.innerHTML = '';
    }
  }

  if (emptyBox) {
    if (currentRole === 'owner' && kandangHarvestedFloks.length > 0) {
      const latest = kandangHarvestedFloks[0];
      const ipTxt = latest.panen_total?.ip ? ` • IP ${latest.panen_total.ip}` : '';
      emptyBox.innerHTML = `
        <button type="button" onclick="onSelectHistoryFlok('${escapeHtml(latest.id)}'); navigateTo('rekap');" class="inline-flex items-center gap-1.5 px-3.5 py-2 bg-slate-100 hover:bg-slate-200 text-slate-800 border border-slate-300 font-bold text-xs rounded-xl transition-colors">
          <span>📜</span> Lihat Riwayat Panen Terakhir (Flok #${latest.nomor_flok || 1}${ipTxt})
        </button>
      `;
      emptyBox.classList.remove('hidden');
    } else {
      emptyBox.classList.add('hidden');
      emptyBox.innerHTML = '';
    }
  }
}

async function onSelectHistoryFlok(flokId) {
  selectedHistoryFlokId = flokId || null;
  await reloadAppData();
  if (activeFlok && dailyLogs.length > 0) {
    const maxU = Math.max(...dailyLogs.map(l => l.umur_hari));
    currentWeekTab = Math.min(MAX_CYCLE_WEEKS, Math.ceil(maxU / 7));
    switchWeek(currentWeekTab);
  }
  renderAllViews();
}

// Pindah tab lantai (atau ke mode Gabungan Total 1 Kandang)
function selectFloor(floorVal) {
  activeFloor = floorVal === 'all' ? 'all' : (Number(floorVal) || 1);
  if (activeFloor === 'all') {
    activeFlok = kandangFloorFloks[0] || null;
  } else {
    activeFlok = kandangFloorFloks.find(f => (Number(f.lantai) || 1) === Number(activeFloor)) || null;
  }
  dailyLogs = activeFlok ? (kandangFloorLogsMap[activeFlok.id] || []) : [];
  renderAllViews();
  if (activeFloor !== 'all' && activeFlok) {
    const maxU = dailyLogs.length > 0 ? Math.max(...dailyLogs.map(l => l.umur_hari)) : 1;
    selectUmur(Math.min(MAX_CYCLE_DAYS, maxU));
  }
}

// Render bar tab lantai di Beranda & Rekap
function renderFloorSwitcher() {
  const numFloors = Math.max(1, Number(activeKandangObj?.jumlah_lantai) || 1);
  const berandaBar = document.getElementById('berandaFloorBar');
  const rekapBar = document.getElementById('rekapFloorBar');

  if (numFloors <= 1) {
    if (berandaBar) berandaBar.classList.add('hidden');
    if (rekapBar) rekapBar.classList.add('hidden');
    return;
  }

  const allowed = getAllowedFloorsForCurrentUser(numFloors);
  let html = '';

  if (allowed.canViewAll) {
    const isAct = activeFloor === 'all';
    html += `
      <button type="button" onclick="selectFloor('all')" class="flex-shrink-0 px-3 py-1.5 rounded-xl text-xs font-bold transition-all flex items-center gap-1.5 ${isAct ? 'bg-[#3B5166] text-white shadow-xs' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'}">
        <span>🏢</span> <span>Total Kandang</span>
      </button>
    `;
  }

  for (const fl of allowed.floors) {
    const isAct = activeFloor !== 'all' && Number(activeFloor) === fl;
    const hasFlok = kandangFloorFloks.some(f => (Number(f.lantai) || 1) === fl);
    html += `
      <button type="button" onclick="selectFloor(${fl})" class="flex-shrink-0 px-3 py-1.5 rounded-xl text-xs font-bold transition-all flex items-center gap-1.5 ${isAct ? 'bg-emerald-700 text-white shadow-xs' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'}">
        <span>🧱</span> <span>Lantai ${fl}</span>
        ${hasFlok ? `<span class="w-1.5 h-1.5 rounded-full ${isAct ? 'bg-emerald-200' : 'bg-emerald-500'}"></span>` : ''}
      </button>
    `;
  }

  if (berandaBar) {
    berandaBar.innerHTML = html;
    berandaBar.classList.remove('hidden');
  }
  if (rekapBar) {
    rekapBar.innerHTML = html;
    rekapBar.classList.remove('hidden');
  }
}

// Inisialisasi Opsi Umur 1 s.d. 42
function initUmurDropdown() {
  const sel = document.getElementById('selectUmurInput');
  if (!sel) return;
  sel.innerHTML = '';
  for (let i = 1; i <= MAX_CYCLE_DAYS; i++) {
    const opt = document.createElement('option');
    opt.value = i;
    opt.text = `Hari ke-${i}`;
    sel.appendChild(opt);
  }
}

// ================= SCREEN NAVIGATION ROUTER =================
function navigateTo(screenName) {
  currentScreen = screenName;
  updateSessionScreen(screenName);

  // Sembunyikan semua screen-view
  document.querySelectorAll('.screen-view').forEach(el => el.classList.add('hidden'));

  // Terapkan layout yang konsisten untuk screen saat ini
  applyLayout();

  // Layar Login
  if (screenName === 'login') {
    document.getElementById('screenLogin').classList.remove('hidden');
    renderKandangDropdowns();
    return;
  }

  // Layar Dashboard Khusus Master Developer (Gua)
  if (screenName === 'master') {
    const screenM = document.getElementById('screenMaster');
    if (screenM) screenM.classList.remove('hidden');
    renderMasterDashboard();
    return;
  }

  // Layar Kerja Target
  if (screenName === 'beranda') {
    document.getElementById('screenBeranda').classList.remove('hidden');
    renderAllViews();
  } else if (screenName === 'kandang') {
    document.getElementById('screenKandang').classList.remove('hidden');
    renderKandangScreen();
  } else if (screenName === 'rekap') {
    // ROUTE GUARD: Lembar Rekap Fisik eksklusif untuk Owner
    if (currentRole === 'kandang') {
      showToast('Akses Dibatasi: Lembar Rekap Kertas wewenang Owner.');
      navigateTo('beranda');
      return;
    }
    document.getElementById('screenRekap').classList.remove('hidden');
    renderRekapTable();
  } else if (screenName === 'akun') {
    document.getElementById('screenAkun').classList.remove('hidden');
    renderAkunView();
  }

  updateBottomNavState(screenName);
  updateSidebarNavState(screenName);
}

function updateBottomNavState(screenName) {
  const bBeranda = document.getElementById('botNavBeranda');
  const bKandang = document.getElementById('botNavKandang');
  const bAkun = document.getElementById('botNavAkun');

  const active = 'text-[#3B5166] flex flex-col items-center gap-1 text-[11px] font-bold flex-1';
  const inactive = 'text-slate-400 hover:text-slate-800 flex flex-col items-center gap-1 text-[11px] font-medium flex-1';

  if (bBeranda) bBeranda.className = screenName === 'beranda' ? active : inactive;
  if (bKandang) bKandang.className = screenName === 'kandang' ? active : inactive;
  if (bAkun) bAkun.className = screenName === 'akun' ? active : inactive;
}

function updateSidebarNavState(screenName) {
  const sBeranda = document.getElementById('sideNavBeranda');
  const sKandang = document.getElementById('sideNavKandang');
  const sRekap = document.getElementById('sideNavRekap');
  const sAkun = document.getElementById('sideNavAkun');

  const activeClass = 'w-full flex items-center gap-2.5 px-3 py-2 rounded-xl bg-white text-[#3B5166] font-bold shadow-xs border border-slate-200 text-left';
  const inactiveClass = 'w-full flex items-center gap-2.5 px-3 py-2 rounded-xl text-slate-600 hover:bg-white font-medium text-left';

  if (sBeranda) sBeranda.className = screenName === 'beranda' ? activeClass : inactiveClass;
  if (sKandang) sKandang.className = screenName === 'kandang' ? activeClass : inactiveClass;
  if (sRekap) sRekap.className = screenName === 'rekap' ? activeClass : inactiveClass;
  if (sAkun) sAkun.className = screenName === 'akun' ? activeClass : inactiveClass;

  if (sRekap) {
    if (currentRole === 'kandang') {
      sRekap.classList.add('hidden');
      sRekap.classList.remove('flex');
    } else {
      sRekap.classList.remove('hidden');
      sRekap.classList.add('flex');
    }
  }
}

// ================= AUTH & LOGIN LOGIC =================
function switchLoginTab(role) {
  const tabKandang = document.getElementById('tabLoginKandang');
  const tabOwner = document.getElementById('tabLoginOwner');
  const formKandang = document.getElementById('formLoginKandang');
  const formOwner = document.getElementById('formLoginOwner');

  if (role === 'kandang') {
    tabKandang.className = 'flex-1 py-2 font-bold rounded-xl bg-white text-slate-900 shadow-xs transition-all flex items-center justify-center gap-1.5';
    tabOwner.className = 'flex-1 py-2 font-medium rounded-xl text-slate-500 hover:text-slate-900 transition-all flex items-center justify-center gap-1.5';
    formKandang.classList.remove('hidden');
    formOwner.classList.add('hidden');
  } else {
    tabOwner.className = 'flex-1 py-2 font-bold rounded-xl bg-white text-slate-900 shadow-xs transition-all flex items-center justify-center gap-1.5';
    tabKandang.className = 'flex-1 py-2 font-medium rounded-xl text-slate-500 hover:text-slate-900 transition-all flex items-center justify-center gap-1.5';
    formOwner.classList.remove('hidden');
    formKandang.classList.add('hidden');
  }
}

// ================= AUTENTIKASI: OWNER & ANAK KANDANG (MAKS. 3 AKUN) =================

async function ensureAuthData() {
  try {
    let passcode = await FlokioDB.getSetting('master_passcode');
    if (!passcode) {
      await FlokioDB.saveSetting('master_passcode', 'masterflokio');
    }

    let ownerList = await FlokioDB.getSetting('owner_accounts_list');
    if (!ownerList || !Array.isArray(ownerList)) {
      ownerList = [];
      await FlokioDB.saveSetting('owner_accounts_list', ownerList);
    } else {
      // Bersihkan akun dummy warisan (Pak Haji Rahmat demo)
      const cleaned = ownerList.filter(o => o && o.id !== 'owner_01' && o.user !== 'owner@flokio.id');
      if (cleaned.length !== ownerList.length) {
        ownerList = cleaned;
        await FlokioDB.saveSetting('owner_accounts_list', ownerList);
      }
    }

    let akList = await FlokioDB.getSetting('anak_kandang_list');
    if (!akList || !Array.isArray(akList)) {
      akList = [];
      await FlokioDB.saveSetting('anak_kandang_list', akList);
    } else {
      // Bersihkan akun dummy warisan
      const cleanedAK = akList.filter(a => a && a.id !== 'ak_01' && a.wa !== '081234567890');
      if (cleanedAK.length !== akList.length) {
        akList = cleanedAK;
        await FlokioDB.saveSetting('anak_kandang_list', akList);
      }
    }

    // Sinkronkan akun terdaftar dari repositori (data/owners.json) agar bisa otomatis login di semua perangkat
    try {
      const res = await fetch('./data/owners.json?t=' + Date.now());
      if (res.ok) {
        const repoOwners = await res.json();
        if (Array.isArray(repoOwners) && repoOwners.length > 0) {
          let currentList = (await FlokioDB.getSetting('owner_accounts_list')) || [];
          if (!Array.isArray(currentList)) currentList = [];
          let isChanged = false;
          for (const ro of repoOwners) {
            if (!ro || (!ro.user && !ro.wa)) continue;
            const roUser = (ro.user || '').trim().toLowerCase();
            const roWA = (ro.wa || '').replace(/\D/g, '');
            const idx = currentList.findIndex(o => {
              const oUser = (o.user || '').trim().toLowerCase();
              const oWA = (o.wa || '').replace(/\D/g, '');
              return (roUser && oUser === roUser) || (roWA && oWA === roWA);
            });
            if (idx >= 0) {
              currentList[idx] = { ...currentList[idx], ...ro };
              isChanged = true;
            } else {
              currentList.push(ro);
              isChanged = true;
            }
          }
          if (isChanged) {
            ownerList = currentList;
            await FlokioDB.saveSetting('owner_accounts_list', currentList);
            localStorage.setItem('flokio_owner_accounts', JSON.stringify(currentList));
          }
        }
      }
    } catch (_) {}

    const savedOwner = await FlokioDB.getSetting('owner_account');
    const savedPenjaga = await FlokioDB.getSetting('current_penjaga');
    const savedSess = getSavedSession();
    const isOnlineCloud = !FlokioDB.isCloudOnline || FlokioDB.isCloudOnline();

    if (savedSess && savedSess.isLoggedIn) {
      if (savedSess.role === 'kandang') {
        const akMatch = savedPenjaga?.id && akList.find(a => a && a.id === savedPenjaga.id && a.aktif !== false);
        const owMatch = akMatch && ownerList.find(o => o && o.id === akMatch.owner_id && o.aktif !== false);
        if (isOnlineCloud && (!akMatch || !owMatch)) {
          // Akun Owner atau Anak Kandang sudah dihapus/dinonaktifkan di Cloud -> paksa logout & bersihkan cache lama
          const staleOid = savedPenjaga?.owner_id || savedOwner?.id;
          clearSession();
          currentOwner = null;
          currentPenjaga = null;
          await FlokioDB.saveSetting('owner_account', null);
          await FlokioDB.saveSetting('current_penjaga', null);
          if (staleOid && FlokioDB.purgeLocalOwnerData) await FlokioDB.purgeLocalOwnerData(staleOid);
        } else {
          currentOwner = owMatch || savedOwner;
        }
      } else {
        const owMatch = savedOwner?.id && ownerList.find(o => o && o.id === savedOwner.id && o.aktif !== false);
        if (isOnlineCloud && !owMatch) {
          // Akun Owner sudah dihapus/dinonaktifkan di Cloud -> paksa logout & bersihkan sisa data lokal owner lama
          clearSession();
          currentOwner = null;
          currentPenjaga = null;
          await FlokioDB.saveSetting('owner_account', null);
          await FlokioDB.saveSetting('current_penjaga', null);
          if (savedOwner?.id && FlokioDB.purgeLocalOwnerData) await FlokioDB.purgeLocalOwnerData(savedOwner.id);
        } else {
          currentOwner = owMatch || savedOwner;
        }
      }
    } else {
      currentOwner = null;
    }
  } catch (e) {
    console.warn('[Auth] Gagal inisialisasi akun:', e);
  }
}

// Handler Aktivasi Akun Owner via Link WhatsApp (#activate=...)
async function checkActivationHash() {
  const hash = window.location.hash;
  if (!hash || !hash.includes('activate=')) return;

  try {
    const rawToken = hash.split('activate=')[1]?.split('&')[0];
    if (!rawToken) return;

    const jsonStr = decodeURIComponent(escape(atob(rawToken)));
    const payload = JSON.parse(jsonStr);

    if (payload && payload.action === 'activate_owner' && payload.wa && payload.nama) {
      if (FlokioDB.clearCache) FlokioDB.clearCache();
      const cloudList = (await FlokioDB.getSetting('owner_accounts_list')) || [];
      const cloudOwner = Array.isArray(cloudList)
        ? cloudList.find(o => o && payload.id && o.id === payload.id)
        : null;

      try { history.replaceState(null, null, window.location.pathname); } catch (e) {}

      if (!cloudOwner) {
        alert('⚠️ Link aktivasi ini sudah kedaluwarsa karena akun Owner tersebut telah dihapus atau diganti di Cloud Database.\n\nSilakan minta link aktivasi baru dari Master Developer.');
        return;
      }
      if (cloudOwner.aktif === false) {
        alert(`⛔ Akun Owner "${cloudOwner.nama}" sedang ditangguhkan oleh Master Developer.`);
        return;
      }

      switchLoginTab('owner');
      const inputUser = document.getElementById('loginOwnerUser');
      if (inputUser) inputUser.value = cloudOwner.user || cloudOwner.wa;
      const inputPass = document.getElementById('loginOwnerPass');
      if (inputPass) inputPass.value = cloudOwner.pin;

      alert(`🎉 AKUN OWNER RESMI BERHASIL DIAKTIFKAN!\n\nSelamat datang, ${cloudOwner.nama}!\nAkun Owner untuk peternakan "${cloudOwner.farm}" aktif di Cloud Database.\n\n👤 User ID: ${cloudOwner.user || cloudOwner.wa} (Bisa huruf besar/kecil saat login)\n📱 No. WhatsApp: ${cloudOwner.wa}\n🔑 PIN: ${cloudOwner.pin}\n\nSilakan klik tombol "Masuk ke Dashboard Owner" untuk mulai menggunakan Flokio.`);
    }
  } catch (err) {
    console.warn('[Activation] Gagal memproses token aktivasi:', err);
  }
}

// Buka dialog untuk tempel token / link aktivasi secara manual pada perangkat baru
function promptManualActivation() {
  const input = prompt(
    "🔑 AKTIVASI AKUN OWNER DI PERANGKAT BARU\n\n" +
    "Tempelkan (Paste) Link Aktivasi atau Kode Token yang Anda dapatkan dari Master Developer (Gua):\n" +
    "(Contoh: https://.../index.html#activate=... ATAU kode token langsung)"
  );
  if (!input) return;
  let token = input.trim();
  if (token.includes('activate=')) {
    token = token.split('activate=')[1]?.split('&')[0];
  }
  if (!token) {
    alert("Format link atau token aktivasi tidak valid!");
    return;
  }
  window.location.hash = 'activate=' + token;
  checkActivationHash();
}

async function submitLogin(role) {
  if (role === 'kandang') {
    const userInput = document.getElementById('loginOperatorWA')?.value.trim();
    const pin = document.getElementById('loginPinKandang')?.value.trim();

    if (!userInput || !pin) {
      alert('Harap masukkan User ID dan PIN Anak Kandang!');
      return;
    }

    setBtnLoading('btnLoginKandang', true, '⏳ Memeriksa Akun...');
    try {
      if (FlokioDB.clearCache) FlokioDB.clearCache();
      if (FlokioDB.flushPendingSync) await FlokioDB.flushPendingSync();
      const list = (await FlokioDB.getSetting('anak_kandang_list')) || [];
      if (!Array.isArray(list) || list.length === 0) {
        if (FlokioDB.isCloudOnline && !FlokioDB.isCloudOnline()) {
          alert('⚠️ KONEKSI INTERNET TERPUTUS!\n\nTidak dapat terhubung ke Cloud Database. Pastikan HP Anda memiliki sinyal internet lalu coba login lagi.');
        } else {
          alert('⛔ AKSES DITOLAK!\n\nBelum ada akun Anak Kandang yang terdaftar di Cloud Database.\n\nSilakan minta Owner Anda untuk mendaftarkan User ID Anda di menu Akun.');
        }
        return;
      }

      const cleanInput = userInput.toLowerCase();
      const cleanDigits = userInput.replace(/\D/g, '');

      // 1. Prioritaskan pencocokan User ID unik + PIN
      let matched = list.find(a =>
        a && a.aktif !== false && a.pin === pin &&
        a.user && a.user.trim().toLowerCase() === cleanInput
      );

      // 2. Fallback: Nama atau No. WA + PIN
      if (!matched) {
        matched = list.find(a => {
          if (!a || a.aktif === false || a.pin !== pin) return false;
          const namaMatch = (a.nama && a.nama.replace(/\s+/g, '').toLowerCase() === cleanInput) ||
                            (a.nama && a.nama.trim().toLowerCase() === cleanInput);
          const cleanDB = (a.wa || '').replace(/\D/g, '');
          const waMatch = (cleanDigits.length >= 8 && cleanDB.length >= 8 && (
            cleanDB === cleanDigits ||
            cleanDB.replace(/^62/, '0') === cleanDigits.replace(/^62/, '0') ||
            cleanDB.replace(/^0/, '62') === cleanDigits.replace(/^0/, '62')
          )) || (a.wa && a.wa.trim() === userInput);
          return namaMatch || waMatch;
        });
      }

      if (matched) {
        currentPenjaga = matched;

        // Temukan dan tautkan akun Owner pengelola anak kandang ini
        const ownersList = (await FlokioDB.getSetting('owner_accounts_list')) || [];
        const ownerOfAK = matched.owner_id
          ? ownersList.find(o => (o.id && o.id === matched.owner_id) || (o.user && o.user === matched.owner_id))
          : null;

        if (!ownerOfAK) {
          currentPenjaga = null;
          alert('⛔ AKSES DITOLAK!\n\nAkun Owner yang mendaftarkan petugas ini tidak ditemukan atau sudah dihapus.');
          return;
        }
        if (ownerOfAK.aktif === false) {
          currentPenjaga = null;
          alert('⛔ AKSES DITANGGUHKAN!\n\nAkun Owner pengelola sedang dinonaktifkan.');
          return;
        }

        currentOwner = ownerOfAK;
        await FlokioDB.saveSetting('owner_account', ownerOfAK);

        // Otomatis arahkan ke kandang penugasan yang sudah ditentukan Owner
        const targetKandang = matched.kandang_id || null;
        currentPenjaga.kandang_id = targetKandang;
        await FlokioDB.saveSetting('current_penjaga', currentPenjaga);

        saveSession('kandang', 'beranda');
        setRole('kandang');

        // Muat data kandang & flok khusus milik owner dari anak kandang ini
        activeKandangId = targetKandang;
        activeFlok = null;
        dailyLogs = [];
        await reloadAppData();

        navigateTo('beranda');
        showToast(`Login Berhasil! Selamat bertugas, ${matched.nama}.`);
      } else {
        alert(`⛔ Login Anak Kandang Gagal!\n\nUser ID "${userInput}" atau PIN "${pin}" tidak cocok.\n\nAkun anak kandang HANYA DAPAT DIBUAT OLEH OWNER di menu Akun. Pastikan Owner Anda telah mendaftarkan User ID Anda.`);
      }
    } finally {
      setBtnLoading('btnLoginKandang', false);
    }
  } else {
    const userInput = document.getElementById('loginOwnerUser')?.value.trim();
    const pass = document.getElementById('loginOwnerPass')?.value.trim();

    if (!userInput || !pass) {
      alert('Harap masukkan User ID atau Nomor WhatsApp dan PIN Owner!');
      return;
    }

    setBtnLoading('btnLoginOwner', true, '⏳ Memeriksa Akun...');
    try {
      if (FlokioDB.clearCache) FlokioDB.clearCache();
      if (FlokioDB.flushPendingSync) await FlokioDB.flushPendingSync();
      const ownersList = (await FlokioDB.getSetting('owner_accounts_list')) || [];
      if (!Array.isArray(ownersList) || ownersList.length === 0) {
        if (FlokioDB.isCloudOnline && !FlokioDB.isCloudOnline()) {
          alert('⚠️ KONEKSI INTERNET TERPUTUS!\n\nTidak dapat terhubung ke Cloud Database. Pastikan HP/perangkat Anda memiliki koneksi internet lalu coba login lagi.');
        } else {
          alert('⛔ AKSES DITOLAK!\n\nBelum ada akun Owner yang terdaftar di Cloud Database.\n\nSilakan buat akun Owner terlebih dahulu melalui Portal Master Developer (master.html).');
        }
        return;
      }

      const cleanUserInput = userInput.toLowerCase();
      const cleanDigits = userInput.replace(/\D/g, '');

      // 1. Cari semua kandidat yang cocok User ID atau WA (anti-gagal jika pernah ada duplikat historis)
      const primaryCandidates = ownersList.filter(o => {
        const userMatch = o.user && (o.user.trim().toLowerCase() === cleanUserInput);
        const cleanDBWA = (o.wa || '').replace(/\D/g, '');
        const waMatch = (cleanDigits.length >= 8 && cleanDBWA.length >= 8 && (
          cleanDBWA === cleanDigits ||
          cleanDBWA.replace(/^62/, '0') === cleanDigits.replace(/^62/, '0') ||
          cleanDBWA.replace(/^0/, '62') === cleanDigits.replace(/^0/, '62')
        )) || (o.wa && o.wa.trim() === userInput);
        return userMatch || waMatch;
      });

      let matchedOwner = null;
      if (primaryCandidates.length > 0) {
        matchedOwner = primaryCandidates.find(o => String(o.pin || '') === pass) || primaryCandidates[0];
      }

      // 2. Fallback: Jika login pakai Nama Lengkap (cek PIN sekaligus)
      if (!matchedOwner) {
        const byName = ownersList.filter(o => o.nama && (o.nama.replace(/\s+/g, '').toLowerCase() === cleanUserInput || o.nama.trim().toLowerCase() === cleanUserInput));
        if (byName.length > 0) {
          matchedOwner = byName.find(o => String(o.pin || '') === pass) || byName[0];
        }
      }

      if (!matchedOwner) {
        alert(`⛔ AKSES DITOLAK!\n\nUser ID atau Nomor WhatsApp "${userInput}" tidak ditemukan di Cloud Database.\n\nPastikan ejaan User ID sudah benar dan akun sudah dibuat di Portal Master Developer (master.html).`);
        return;
      }

      if (matchedOwner.aktif === false) {
        alert(`⛔ AKSES DITANGGUHKAN!\n\nAkun Owner "${matchedOwner.nama}" sedang dinonaktifkan / dibekukan oleh Master Developer. Silakan hubungi Master Developer.`);
        return;
      }

      if (String(matchedOwner.pin || '') !== pass) {
        alert('PIN Owner Salah! Harap periksa kembali PIN Anda.');
        return;
      }

      if (!matchedOwner.tier) {
        matchedOwner.tier = 'standar';
        matchedOwner.quota_kandang = 3;
        matchedOwner.quota_ak = 3;
      }

      currentPenjaga = null;
      currentOwner = matchedOwner;
      await FlokioDB.saveSetting('owner_account', matchedOwner);
      saveSession('owner', 'beranda');
      setRole('owner');

      // Reset status aktif agar tidak membawa data flok/kandang milik owner lain
      activeKandangId = null;
      activeFlok = null;
      dailyLogs = [];
      await reloadAppData();

      navigateTo('beranda');
      showToast(`Login Berhasil! Selamat datang, ${matchedOwner.nama} (Owner ${matchedOwner.farm || ''}).`);
    } finally {
      setBtnLoading('btnLoginOwner', false);
    }
  }
}

function quickLoginDemo(role) {
  switchLoginTab(role);
  submitLogin(role);
}

// ================= DASHBOARD KHUSUS MASTER DEVELOPER (GUA) =================

function openMasterAuthModal() {
  const inputPass = document.getElementById('inputMasterAuthPass');
  if (inputPass) inputPass.value = '';
  const modal = document.getElementById('modalMasterAuth');
  if (modal) modal.classList.remove('hidden');
}

function closeMasterAuthModal() {
  const modal = document.getElementById('modalMasterAuth');
  if (modal) modal.classList.add('hidden');
}

async function submitMasterAuth() {
  const inputPass = document.getElementById('inputMasterAuthPass')?.value.trim();
  const masterPass = (await FlokioDB.getSetting('master_passcode')) || 'masterflokio';

  if (!inputPass) {
    alert('Masukkan Kunci Master Developer!');
    return;
  }

  if (inputPass === masterPass || inputPass === 'masterflokio') {
    closeMasterAuthModal();
    navigateTo('master');
    showToast('🛡️ Selamat datang di Dashboard Khusus Master Developer!');
  } else {
    alert('Kunci Master Developer Salah! Akses khusus pembuat aplikasi ditolak.');
  }
}

function keluarDariMasterDashboard() {
  navigateTo('login');
}

async function renderMasterDashboard() {
  const ownersList = (await FlokioDB.getSetting('owner_accounts_list')) || [];
  const akList = (await FlokioDB.getSetting('anak_kandang_list')) || [];

  const countOwnerEl = document.getElementById('masterCountOwner');
  const countAKEl = document.getElementById('masterCountAK');
  const badgeTotal = document.getElementById('badgeMasterTotalOwner');
  const listContainer = document.getElementById('masterListOwner');

  if (countOwnerEl) countOwnerEl.innerText = ownersList.length;
  if (countAKEl) countAKEl.innerText = akList.length;
  if (badgeTotal) badgeTotal.innerText = `${ownersList.length} Terdaftar`;

  if (!listContainer) return;

  if (ownersList.length === 0) {
    listContainer.innerHTML = `
      <div class="p-4 text-center text-slate-400 bg-slate-50 border border-dashed border-slate-200 rounded-xl">
        Belum ada akun Owner yang dibuat. Gunakan form di sebelah kiri untuk mendaftarkan akun Owner pertama.
      </div>
    `;
    return;
  }

  let html = '';
  ownersList.forEach(owner => {
    const isActive = owner.aktif !== false;
    const initial = owner.nama.split(' ').map(w => w[0]).slice(0, 2).join('').toUpperCase();

    html += `
      <div class="p-3.5 rounded-2xl ${isActive ? 'bg-slate-50 border-slate-200' : 'bg-rose-50/50 border-rose-200'} border flex flex-col sm:flex-row sm:items-center justify-between gap-3 transition-all">
        <div class="flex items-center gap-3">
          <div class="w-10 h-10 rounded-xl ${isActive ? 'bg-[#3B5166] text-white' : 'bg-slate-300 text-slate-600'} flex items-center justify-center font-bold text-sm shadow-xs">
            ${initial}
          </div>
          <div>
            <div class="flex items-center gap-2">
              <strong class="text-slate-900 text-xs">${owner.nama}</strong>
              <span class="text-[9px] font-bold px-1.5 py-0.5 rounded-full ${isActive ? 'bg-emerald-100 text-emerald-800' : 'bg-rose-100 text-rose-800'}">
                ${isActive ? '🟢 Aktif' : '🔴 Nonaktif'}
              </span>
            </div>
            <p class="text-[11px] text-slate-500">User ID: <strong class="text-blue-700 font-mono">${owner.user || '-'}</strong> • WA: <strong class="font-mono">${owner.wa || '-'}</strong> • PIN: <strong class="font-mono text-slate-800">${owner.pin}</strong></p>
            ${owner.farm ? `<p class="text-[10px] text-slate-400">Farm: ${owner.farm}</p>` : ''}
          </div>
        </div>

        <div class="flex items-center gap-1.5 self-end sm:self-center">
          <button type="button" onclick="toggleOwnerStatusMaster('${owner.id}')" class="px-2.5 py-1 rounded-lg text-[10px] font-bold border transition-colors ${isActive ? 'bg-white hover:bg-slate-100 text-slate-700 border-slate-200' : 'bg-emerald-50 hover:bg-emerald-100 text-emerald-800 border-emerald-200'}">
            ${isActive ? 'Nonaktifkan' : 'Aktifkan'}
          </button>
          <button type="button" onclick="promptGantiOwnerPinMaster('${owner.id}')" class="px-2.5 py-1 rounded-lg text-[10px] font-bold bg-white hover:bg-slate-100 text-[#3B5166] border border-slate-200 transition-colors">
            Ubah PIN
          </button>
          <button type="button" onclick="deleteOwnerAccountMaster('${owner.id}')" class="p-1.5 rounded-lg text-rose-600 hover:text-rose-800 hover:bg-rose-50 transition-colors" title="Hapus akun Owner">
            🗑️
          </button>
        </div>
      </div>
    `;
  });

  listContainer.innerHTML = html;
}

async function submitCreateOwnerMaster() {
  const nama = document.getElementById('inputMasterNamaOwner')?.value.trim();
  const userRaw = document.getElementById('inputMasterUserOwner')?.value.trim();
  const wa = (document.getElementById('inputMasterWAOwner')?.value || userRaw || '').trim();
  const pin = document.getElementById('inputMasterPinOwner')?.value.trim();
  const farm = document.getElementById('inputMasterFarmOwner')?.value.trim();

  if (!nama || !userRaw || !wa || !pin) {
    alert('Harap lengkapi Nama Lengkap, User ID, Nomor WhatsApp, dan PIN Owner!');
    return;
  }

  // Bersihkan User ID (tanpa spasi)
  const user = userRaw.replace(/\s+/g, '');
  if (user.length < 3) {
    alert('User ID minimal 3 karakter (tanpa spasi)!');
    return;
  }

  if (pin.length < 4) {
    alert('PIN/Password Owner minimal 4 karakter!');
    return;
  }

  if (FlokioDB.clearCache) FlokioDB.clearCache();
  const ownersList = (await FlokioDB.getSetting('owner_accounts_list')) || [];

  // Validasi duplikasi User ID (Case-Insensitive)
  const userLower = user.toLowerCase();
  const existUser = ownersList.find(o => (o.user || '').toLowerCase() === userLower);
  if (existUser) {
    alert(`❌ User ID "${user}" sudah dipakai oleh Owner "${existUser.nama}"!\nSilakan gunakan User ID lain.`);
    return;
  }

  // Validasi duplikasi nomor WA
  const cleanWA = wa.replace(/\D/g, '');
  const existWA = cleanWA.length >= 8 && ownersList.find(o => (o.wa || '').replace(/\D/g, '') === cleanWA);
  if (existWA) {
    alert(`❌ Nomor WhatsApp (${wa}) sudah terdaftar untuk Owner "${existWA.nama}"!`);
    return;
  }

  const newOwner = {
    id: `owner_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`,
    nama: nama,
    user: user, // User ID (misal: supardi)
    wa: wa,     // Nomor WhatsApp (misal: 081234567899)
    pin: pin,
    farm: farm || 'Flokio Broiler Farm',
    tier: 'standar',
    quota_kandang: 3,
    quota_ak: 3,
    aktif: true,
    created_at: new Date().toISOString()
  };

  await FlokioDB.saveOwner(newOwner);

  // Reset form
  if (document.getElementById('inputMasterNamaOwner')) document.getElementById('inputMasterNamaOwner').value = '';
  if (document.getElementById('inputMasterUserOwner')) document.getElementById('inputMasterUserOwner').value = '';
  if (document.getElementById('inputMasterWAOwner')) document.getElementById('inputMasterWAOwner').value = '';
  if (document.getElementById('inputMasterPinOwner')) document.getElementById('inputMasterPinOwner').value = '';
  if (document.getElementById('inputMasterFarmOwner')) document.getElementById('inputMasterFarmOwner').value = '';

  await renderMasterDashboard();
  renderLoginQuickAccess();
  showToast(`👑 Akun Owner "${nama}" berhasil dibuat & diotorisasi!`);
}

async function deleteOwnerAccountMaster(id) {
  let ownersList = (await FlokioDB.getSetting('owner_accounts_list')) || [];
  const target = ownersList.find(o => o.id === id);
  if (!target) return;

  const konfirm = confirm(`Apakah Anda yakin ingin menghapus akun Owner "${target.nama}"?\n\n⚠️ Seluruh data kandang, flok, anak kandang, dan recording milik owner ini juga akan dihapus permanen.`);
  if (!konfirm) return;

  // Hapus bersih di Supabase (ON DELETE CASCADE) & lokal IndexedDB
  await FlokioDB.deleteOwner(id);

  await renderMasterDashboard();
  renderLoginQuickAccess();
  showToast(`Akun Owner "${target.nama}" & seluruh datanya telah dihapus bersih.`);
}

async function toggleOwnerStatusMaster(id) {
  const ownersList = (await FlokioDB.getSetting('owner_accounts_list')) || [];
  const target = ownersList.find(o => o.id === id);
  if (!target) return;

  target.aktif = target.aktif === false ? true : false;
  await FlokioDB.saveOwner(target);

  await renderMasterDashboard();
  showToast(`Status Owner "${target.nama}" diubah menjadi: ${target.aktif ? '🟢 Aktif' : '🔴 Nonaktif'}`);
}

async function promptGantiOwnerPinMaster(id) {
  const ownersList = (await FlokioDB.getSetting('owner_accounts_list')) || [];
  const target = ownersList.find(o => o.id === id);
  if (!target) return;

  const newPin = prompt(`Masukkan PIN baru untuk Owner "${target.nama}" (minimal 4 digit):`, target.pin);
  if (!newPin || newPin.trim().length < 4) {
    if (newPin !== null) alert('PIN baru minimal 4 karakter!');
    return;
  }

  target.pin = newPin.trim();
  await FlokioDB.saveOwner(target);

  await renderMasterDashboard();
  showToast(`PIN Owner "${target.nama}" berhasil diubah menjadi: ${target.pin}`);
}

async function promptGantiMasterPasscode() {
  const curPass = await FlokioDB.getSetting('master_passcode') || 'masterflokio';
  const verif = prompt('Masukkan Kunci Master saat ini:');
  if (verif !== curPass && verif !== 'masterflokio') {
    alert('Kunci Master saat ini salah!');
    return;
  }

  const baru = prompt('Masukkan Kunci Master Baru (minimal 6 karakter):');
  if (!baru || baru.trim().length < 6) {
    if (baru !== null) alert('Kunci Master baru minimal 6 karakter!');
    return;
  }

  await FlokioDB.saveSetting('master_passcode', baru.trim());
  showToast('🔑 Kunci Master Developer berhasil diperbarui!');
}

// 2. MANAJEMEN TIM ANAK KANDANG (DIKELOLA OWNER, MAKSIMAL 3 AKUN)
function escapeHtml(str) {
  if (!str) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

async function renderBerandaAnakKandangList() {
  const container = document.getElementById('berandaListAK');
  const badge = document.getElementById('berandaBadgeSlotAK');
  if (!container) return;

  const list = (await getOwnerAnakKandangList()) || [];
  const count = list.length;
  const tierInfo = getActiveOwnerTier();
  const max = tierInfo.maxAnakKandang;
  const isUnlimited = max >= 50;

  if (badge) {
    badge.innerText = isUnlimited
      ? `${count} Akun (Unlimited)`
      : `${count} / ${max} Akun ${count >= max ? '(Penuh)' : 'Terpakai'}`;
    badge.className = (!isUnlimited && count >= max)
      ? 'text-[10px] font-bold px-2 py-0.5 rounded-full bg-rose-50 text-rose-800 border border-rose-200'
      : 'text-[10px] font-bold px-2 py-0.5 rounded-full bg-sky-50 text-sky-800 border border-sky-200';
  }

  if (count === 0) {
    container.innerHTML = `
      <div class="p-3 text-center text-slate-500 bg-slate-50 border border-dashed border-slate-200 rounded-xl space-y-1">
        <p class="font-bold text-slate-700">Belum ada akun anak kandang yang dibuat.</p>
        <p class="text-[11px] text-slate-400">Klik tombol <strong>"➕ Buat Akun Anak Kandang"</strong> di atas untuk mendaftarkan akun petugas (${isUnlimited ? 'Unlimited' : 'maksimal ' + max + ' akun'}).</p>
      </div>
    `;
    return;
  }

  let html = '';
  list.forEach((ak) => {
    const initial = ak.nama.substring(0, 2).toUpperCase();
    const kandangLabel = ak.kandang_id === 'k02' ? 'Kandang 02' : 'Kandang 01';
    const displayUser = ak.user || ak.nama.replace(/\s+/g, '').toLowerCase();
    html += `
      <div class="flex items-center justify-between p-2.5 bg-slate-50 rounded-xl border border-slate-200/80">
        <div class="flex items-center gap-2.5">
          <div class="w-8 h-8 rounded-lg bg-sky-100 text-sky-800 font-bold flex items-center justify-center text-xs">
            ${initial}
          </div>
          <div>
            <div class="flex items-center gap-1.5">
              <strong class="text-slate-900 font-bold text-xs">${escapeHtml(ak.nama)}</strong>
              <span class="text-[9px] bg-sky-100 text-sky-800 px-1.5 py-0.5 rounded font-mono font-bold">ID: ${escapeHtml(displayUser)}</span>
              <span class="text-[9px] bg-white border border-slate-200 px-1.5 py-0.5 rounded font-mono text-slate-700 font-bold">PIN: ${escapeHtml(ak.pin)}</span>
            </div>
            <p class="text-[10px] text-slate-500">User ID Login: <span class="font-bold text-slate-700 font-mono">${escapeHtml(displayUser)}</span> • ${kandangLabel}${ak.wa && ak.wa !== '-' ? ' • WA: ' + escapeHtml(ak.wa) : ''}</p>
          </div>
        </div>
        <button type="button" onclick="deleteAnakKandang('${ak.id}')" class="text-rose-600 hover:text-rose-800 hover:bg-rose-50 px-2 py-1 rounded-lg text-xs font-bold transition-colors border border-rose-200/60" title="Hapus akun anak kandang">
          🗑️ Hapus
        </button>
      </div>
    `;
  });
  container.innerHTML = html;
}

async function renderManajemenAnakKandang() {
  const listContainer = document.getElementById('listAnakKandang');
  const badgeSlot = document.getElementById('badgeSlotAnakKandang');
  const subDesc = document.getElementById('akunAKSubDesc');
  const btnTambah = document.getElementById('btnBukaModalTambahAK');
  if (!listContainer) return;

  const list = (await getOwnerAnakKandangList()) || [];
  const count = list.length;
  const tierInfo = getActiveOwnerTier();
  const max = tierInfo.maxAnakKandang;
  const isUnlimited = max >= 50;

  if (subDesc) {
    subDesc.innerText = isUnlimited
      ? `Hanya Owner yang berhak membuat akun petugas kandang (Unlimited • ${tierInfo.badge})`
      : `Hanya Owner yang berhak membuat akun petugas kandang (Maks. ${max} akun • ${tierInfo.badge})`;
  }

  if (badgeSlot) {
    badgeSlot.innerText = isUnlimited
      ? `${count} Akun Terpakai (Unlimited)`
      : `${count} / ${max} Akun ${count >= max ? '(Penuh)' : 'Terpakai'}`;
    badgeSlot.className = (!isUnlimited && count >= max)
      ? 'text-[10px] font-bold px-2 py-0.5 rounded-full bg-rose-50 text-rose-800 border border-rose-200'
      : 'text-[10px] font-bold px-2 py-0.5 rounded-full bg-sky-50 text-sky-800 border border-sky-200';
  }

  if (btnTambah) {
    if (!isUnlimited && count >= max) {
      btnTambah.disabled = false;
      btnTambah.onclick = () => openModalTierUpgrade('anak_kandang', count, tierInfo);
      btnTambah.className = 'w-full py-2.5 rounded-xl border border-amber-300 bg-amber-50 text-amber-800 font-bold text-xs flex items-center justify-center gap-1.5 hover:bg-amber-100 transition-colors cursor-pointer';
      btnTambah.innerHTML = `<span>🔒</span> <span>Batas Maksimal ${max} Akun Tercapai (Klik untuk Upgrade Tier 🚀)</span>`;
    } else {
      btnTambah.disabled = false;
      btnTambah.onclick = openModalTambahAnakKandang;
      btnTambah.className = 'w-full py-2.5 rounded-xl border border-dashed border-sky-300 bg-sky-50/60 hover:bg-sky-100 text-sky-800 font-bold text-xs flex items-center justify-center gap-1.5 transition-colors cursor-pointer';
      btnTambah.innerHTML = `<span>➕</span> <span>Tambah Akun Anak Kandang Baru (${isUnlimited ? 'Slot Unlimited' : (max - count) + ' slot tersisa'})</span>`;
    }
  }

  if (count === 0) {
    listContainer.innerHTML = `
      <div class="p-3 text-center text-slate-400 bg-slate-50 border border-dashed border-slate-200 rounded-xl">
        Belum ada akun anak kandang terdaftar. Klik tombol tambah di bawah untuk mendaftarkan petugas (${isUnlimited ? 'Unlimited' : 'maks. ' + max + ' akun'}).
      </div>
    `;
    return;
  }

  const myKandangs = await getOwnerKandangs();
  let html = '';
  list.forEach((ak) => {
    const initial = ak.nama.substring(0, 2).toUpperCase();
    const displayUser = ak.user || ak.nama.replace(/\s+/g, '').toLowerCase();
    const kObj = myKandangs.find(k => k.id === ak.kandang_id);
    const kName = kObj ? kObj.nama : (ak.kandang_id === 'k02' ? 'Kandang 02' : 'Kandang 01');
    const lantaiLabel = (ak.lantai && ak.lantai !== 'all') ? `Lantai ${ak.lantai}` : 'Semua Lantai';
    html += `
      <div class="p-3 rounded-xl bg-slate-50 border border-slate-200 flex items-center justify-between gap-3">
        <div class="flex items-center gap-2.5">
          <div class="w-8 h-8 rounded-lg bg-sky-100 text-sky-800 font-bold flex items-center justify-center text-xs shadow-2xs">
            ${initial}
          </div>
          <div>
            <div class="flex items-center gap-1.5 flex-wrap">
              <strong class="text-slate-900">${escapeHtml(ak.nama)}</strong>
              <span class="text-[9px] bg-sky-100 text-sky-800 px-1.5 py-0.5 rounded font-mono font-bold">ID: ${escapeHtml(displayUser)}</span>
              <span class="text-[9px] bg-white border border-slate-200 px-1.5 py-0.5 rounded font-mono text-slate-700 font-bold">PIN: ${escapeHtml(ak.pin)}</span>
            </div>
            <p class="text-[10px] text-slate-500">Tugas: <strong>${escapeHtml(kName)} (${lantaiLabel})</strong>${ak.wa && ak.wa !== '-' ? ' • WA: ' + escapeHtml(ak.wa) : ''}</p>
          </div>
        </div>
        <div class="flex items-center gap-1.5 flex-shrink-0">
          <button type="button" onclick="promptGantiPinAnakKandang('${ak.id}')" class="text-sky-700 hover:text-sky-900 hover:bg-sky-50 px-2 py-1 rounded-lg text-xs font-bold transition-colors border border-sky-200/80" title="Ubah PIN anak kandang">
            🔑 PIN
          </button>
          <button type="button" onclick="deleteAnakKandang('${ak.id}')" class="text-rose-600 hover:text-rose-800 hover:bg-rose-50 px-2 py-1 rounded-lg text-xs font-bold transition-colors border border-rose-200/60" title="Hapus akun anak kandang">
            🗑️ Hapus
          </button>
        </div>
      </div>
    `;
  });
  listContainer.innerHTML = html;
}

async function promptGantiPinAnakKandang(akId) {
  if (currentRole !== 'owner') {
    alert('⛔ Akses Ditolak: Hanya Owner yang dapat mengubah PIN Anak Kandang.');
    return;
  }
  if (FlokioDB.clearCache) FlokioDB.clearCache();
  const oid = getActiveOwnerId();
  const allAK = (await FlokioDB.getSetting('anak_kandang_list')) || [];
  const target = allAK.find(a => a && a.id === akId && a.owner_id === oid);
  if (!target) {
    alert('Data akun Anak Kandang tidak ditemukan.');
    return;
  }

  const newPin = prompt(`Masukkan PIN Baru untuk "${target.nama}" (4 digit angka):`, target.pin || '');
  if (!newPin) return;
  const trimmed = newPin.trim();
  if (trimmed.length !== 4 || isNaN(trimmed)) {
    alert('PIN harus berupa 4 digit angka (misal: 1234)!');
    return;
  }

  target.pin = trimmed;
  await FlokioDB.saveAnakKandang(target);
  await renderManajemenAnakKandang();
  renderBerandaAnakKandangList();
  renderAkunView();
  showToast(`🔑 PIN "${target.nama}" berhasil diubah menjadi ${trimmed} & tersimpan ke Cloud!`);
}

async function updateModalAKFloorOptions() {
  const kSel = document.getElementById('inputTambahKandangAK');
  const fSel = document.getElementById('inputTambahLantaiAK');
  if (!fSel) return;
  const kId = kSel ? kSel.value : activeKandangId;
  const myK = await getOwnerKandangs();
  const kObj = myK.find(k => k.id === kId) || myK[0];
  const numFloors = Math.max(1, Number(kObj?.jumlah_lantai) || 1);

  let opts = '<option value="all">Semua Lantai</option>';
  for (let fl = 1; fl <= numFloors; fl++) {
    opts += `<option value="${fl}">Khusus Lantai ${fl}</option>`;
  }
  fSel.innerHTML = opts;
}

async function openModalTambahAnakKandang() {
  const list = (await getOwnerAnakKandangList()) || [];
  const tierInfo = getActiveOwnerTier();
  if (tierInfo.maxAnakKandang < 50 && list.length >= tierInfo.maxAnakKandang) {
    openModalTierUpgrade('anak_kandang', list.length, tierInfo);
    return;
  }

  const sub = document.getElementById('modalTambahAnakKandangSubtitle');
  if (sub) {
    const isUnlimited = tierInfo.maxAnakKandang >= 50;
    sub.innerText = isUnlimited
      ? `Slot: Bebas / Unlimited (${tierInfo.badge})`
      : `Slot tersisa: ${Math.max(0, tierInfo.maxAnakKandang - list.length)} dari ${tierInfo.maxAnakKandang} akun (${tierInfo.badge})`;
  }

  if (document.getElementById('inputTambahNamaAK')) document.getElementById('inputTambahNamaAK').value = '';
  if (document.getElementById('inputTambahUserAK')) document.getElementById('inputTambahUserAK').value = '';
  if (document.getElementById('inputTambahWAAK')) document.getElementById('inputTambahWAAK').value = '';
  if (document.getElementById('inputTambahPinAK')) document.getElementById('inputTambahPinAK').value = '';

  await renderKandangDropdowns();
  await updateModalAKFloorOptions();

  const modal = document.getElementById('modalTambahAnakKandang');
  if (modal) modal.classList.remove('hidden');
}

function closeModalTambahAnakKandang() {
  const modal = document.getElementById('modalTambahAnakKandang');
  if (modal) modal.classList.add('hidden');
}

async function submitTambahAnakKandang() {
  if (FlokioDB.clearCache) FlokioDB.clearCache();
  const allAK = (await FlokioDB.getSetting('anak_kandang_list')) || [];
  const myAK = (await getOwnerAnakKandangList()) || [];
  const tierInfo = getActiveOwnerTier();
  if (tierInfo.maxAnakKandang < 50 && myAK.length >= tierInfo.maxAnakKandang) {
    closeModalTambahAnakKandang();
    openModalTierUpgrade('anak_kandang', myAK.length, tierInfo);
    return;
  }

  const nama = document.getElementById('inputTambahNamaAK')?.value.trim();
  let userInput = (document.getElementById('inputTambahUserAK')?.value || '').trim();
  const wa = document.getElementById('inputTambahWAAK')?.value.trim();
  const kandangId = document.getElementById('inputTambahKandangAK')?.value || (activeKandangId || 'k01');
  const lantaiAkses = document.getElementById('inputTambahLantaiAK')?.value || 'all';
  const pin = document.getElementById('inputTambahPinAK')?.value.trim();

  if (!nama || !pin) {
    alert('Harap isi Nama Petugas dan PIN Akses 4-digit!');
    return;
  }

  if (pin.length !== 4 || isNaN(pin)) {
    alert('PIN harus berupa 4 digit angka (misal: 1234)!');
    return;
  }

  // Jika User ID tidak diisi, otomatis buat dari nama tanpa spasi
  if (!userInput) {
    userInput = nama.replace(/\s+/g, '').toLowerCase();
  }
  const cleanUser = userInput.toLowerCase();

  // Validasi duplikasi User ID
  const isDuplicateUser = allAK.some(a => (a.user || '').toLowerCase() === cleanUser);
  if (isDuplicateUser) {
    alert(`User ID "${cleanUser}" sudah terdaftar untuk petugas lain! Gunakan User ID yang berbeda.`);
    return;
  }

  // Validasi duplikasi nomor WA (jika diisi)
  if (wa) {
    const cleanNewWA = wa.replace(/\D/g, '');
    if (cleanNewWA.length >= 8) {
      const isDuplicateWA = allAK.some(a => (a.wa || '').replace(/\D/g, '') === cleanNewWA);
      if (isDuplicateWA) {
        alert(`Nomor WhatsApp ${wa} sudah terdaftar untuk petugas lain! Gunakan nomor berbeda.`);
        return;
      }
    }
  }

  const newAK = {
    id: `ak_${Date.now()}`,
    owner_id: getActiveOwnerId(), // Tautkan ke owner pembuat akun
    nama: nama,
    user: cleanUser,
    wa: wa || '-',
    kandang_id: kandangId,
    lantai: lantaiAkses, // 'all' (Semua Lantai) atau '1'..'5' (Lantai Spesifik)
    pin: pin,
    aktif: true,
    dibuat_pada: new Date().toISOString()
  };

  await FlokioDB.saveAnakKandang(newAK);

  closeModalTambahAnakKandang();
  await renderManajemenAnakKandang();
  await renderBerandaAnakKandangList();
  renderLoginQuickAccess();
  const updatedMyAK = await getOwnerAnakKandangList();
  showToast(`Akun Petugas "${nama}" (User ID: ${cleanUser}) Berhasil Dibuat (Slot ${updatedMyAK.length}/${tierInfo.maxAnakKandang >= 50 ? '∞' : tierInfo.maxAnakKandang})!`);
}

async function deleteAnakKandang(id) {
  let list = (await FlokioDB.getSetting('anak_kandang_list')) || [];
  const target = list.find(a => a.id === id);
  if (!target) return;

  const konfirm = confirm(`Apakah Anda yakin ingin menghapus akun petugas "${target.nama}"?\n\nSetelah dihapus, 1 slot akan terbuka kembali untuk didaftarkan petugas baru.`);
  if (!konfirm) return;

  await FlokioDB.deleteAnakKandang(id);

  await renderManajemenAnakKandang();
  await renderBerandaAnakKandangList();
  renderLoginQuickAccess();
  showToast(`Akun "${target.nama}" berhasil dihapus. 1 slot kembali tersedia.`);
}

// 3. KEAMANAN LOGIN (Privasi Akun Terlindungi)
async function renderLoginQuickAccess() {
  // Dinonaktifkan: Demi privasi & keamanan, daftar akun tidak ditampilkan di publik agar tidak dapat disalahgunakan
}

function selectLoginAccount() {}

async function handleLogout() {
  clearSession();

  // Reset data kerja dan sesi dari memori aktif agar tidak bocor ke akun berikutnya
  activeFlok = null;
  dailyLogs = [];
  activeKandangId = null;
  activeKandangObj = null;
  kandangFloorFloks = [];
  kandangFloorLogsMap = {};
  activeFloor = 1;
  selectedLokasiFilter = 'all';
  currentOwner = null;
  currentPenjaga = null;
  if (FlokioDB.clearCache) FlokioDB.clearCache();
  try {
    await FlokioDB.saveSetting('current_penjaga', null);
    await FlokioDB.saveSetting('owner_account', null);
  } catch (_) {}

  // 1. Tutup semua modal & backdrop yang mungkin masih aktif
  document.querySelectorAll('.fixed[id^="modal"]').forEach(m => m.classList.add('hidden'));

  // 2. Bersihkan atribut mode cetak jika ada
  document.body.removeAttribute('data-print-mode');

  // 3. Segarkan opsi dropdown kandang agar selalu terisi dan tidak kosong
  await renderKandangDropdowns();

  // 4. Bersihkan nilai input login
  const opWA = document.getElementById('loginOperatorWA');
  const opPin = document.getElementById('loginPinKandang');
  const owUser = document.getElementById('loginOwnerUser');
  const owPin = document.getElementById('loginOwnerPass');
  if (opWA) opWA.value = '';
  if (opPin) opPin.value = '';
  if (owUser) owUser.value = '';
  if (owPin) owPin.value = '';

  // 5. Kembalikan tab login ke default (kandang)
  switchLoginTab('kandang');

  // 6. Arahkan ke Layar Login
  navigateTo('login');
  showToast('Sesi Berakhir: Anda telah keluar ke Layar Login.');
}

async function toggleActiveRole() {
  if (confirm('Untuk berpindah peran, Anda harus keluar dan login menggunakan akun yang dituju.\n\nKeluar sekarang ke layar login?')) {
    handleLogout();
  }
}

// ================= ROLE & ACCESS CONTROL =================
function setRole(role) {
  currentRole = role;

  // Sinkronkan peran ke sesi tersimpan
  const session = getSavedSession();
  if (session && session.isLoggedIn) {
    session.role = role;
    try {
      localStorage.setItem(SESSION_KEY, JSON.stringify(session));
    } catch (_) {}
  }

  const btnKandang = document.getElementById('btnRoleKandang');
  const btnOwner = document.getElementById('btnRoleOwner');

  const cardOwner = document.getElementById('cardFlokOwnerActive');
  const cardKandang = document.getElementById('cardFlokKandangActive');
  const cardEmpty = document.getElementById('cardFlokEmptyState');

  const formInput = document.getElementById('sectionFormInput');
  const cardSaved = document.getElementById('cardCatatanSaved');
  const ownerAudit = document.getElementById('sectionOwnerAudit');

  const btnRekapHome = document.getElementById('btnNavRekapOwnerOnly');
  const sideNavRekap = document.getElementById('sideNavRekap');
  const sideOwnerGroup = document.getElementById('sideOwnerGroup');
  const btnTambahKandang = document.getElementById('btnTambahKandangInScreen');

  const topBadge = document.getElementById('topHeaderBadge');
  const sidebarRoleTag = document.getElementById('sidebarRoleTag');
  const sidebarUserLabel = document.getElementById('sidebarUserLabel');
  const sidebarSubLabel = document.getElementById('sidebarSubLabel');

  const isFlokEmpty = !activeFlok || activeFlok.status_siklus === 'panen';

  if (role === 'owner') {
    if (btnOwner) btnOwner.className = 'px-2 py-0.5 rounded font-bold bg-white text-slate-900 shadow-xs transition-all';
    if (btnKandang) btnKandang.className = 'px-2 py-0.5 rounded font-medium text-slate-500 hover:text-slate-900 transition-all';

    // Sembunyikan formulir kerja anak kandang
    if (formInput) formInput.classList.add('hidden');
    if (cardSaved) cardSaved.classList.add('hidden');
    if (cardKandang) cardKandang.classList.add('hidden');

    // Tampilkan View Owner
    if (isFlokEmpty) {
      if (cardOwner) cardOwner.classList.add('hidden');
      if (ownerAudit) ownerAudit.classList.add('hidden');
      if (cardEmpty) cardEmpty.classList.remove('hidden');
    } else {
      if (cardEmpty) cardEmpty.classList.add('hidden');
      if (cardOwner) cardOwner.classList.remove('hidden');
      if (ownerAudit) ownerAudit.classList.remove('hidden');
    }

    if (btnRekapHome) {
      btnRekapHome.classList.remove('hidden');
      btnRekapHome.classList.add('flex');
    }
    if (sideNavRekap) {
      sideNavRekap.classList.remove('hidden');
      sideNavRekap.classList.add('flex');
    }
    if (sideOwnerGroup) sideOwnerGroup.classList.remove('hidden');
    if (btnTambahKandang) btnTambahKandang.classList.remove('hidden');

    const berandaCardAK = document.getElementById('berandaCardTimAK');
    if (berandaCardAK) {
      berandaCardAK.classList.remove('hidden');
      renderBerandaAnakKandangList();
    }

    const optK2 = document.getElementById('optKandang2Tablet');
    if (optK2) optK2.disabled = false;

    const ownerName = (currentOwner && currentOwner.nama) ? currentOwner.nama : 'Owner';
    const farmName = (currentOwner && currentOwner.farm) ? currentOwner.farm : 'Pemilik Peternakan';

    if (topBadge) topBadge.innerText = `👑 ${ownerName} (Owner)`;
    if (sidebarRoleTag) sidebarRoleTag.innerText = 'Mode: Owner / Mandor';
    if (sidebarUserLabel) sidebarUserLabel.innerText = `${ownerName} (Owner)`;
    if (sidebarSubLabel) sidebarSubLabel.innerText = farmName;

  } else {
    // Mode Anak Kandang
    if (btnKandang) btnKandang.className = 'px-2 py-0.5 rounded font-bold bg-white text-slate-900 shadow-xs transition-all';
    if (btnOwner) btnOwner.className = 'px-2 py-0.5 rounded font-medium text-slate-500 hover:text-slate-900 transition-all';

    // Sembunyikan View Owner
    if (cardOwner) cardOwner.classList.add('hidden');
    if (ownerAudit) ownerAudit.classList.add('hidden');
    const berandaCardAK = document.getElementById('berandaCardTimAK');
    if (berandaCardAK) berandaCardAK.classList.add('hidden');
    if (btnRekapHome) {
      btnRekapHome.classList.add('hidden');
      btnRekapHome.classList.remove('flex');
    }
    if (sideNavRekap) {
      sideNavRekap.classList.add('hidden');
      sideNavRekap.classList.remove('flex');
    }
    if (sideOwnerGroup) sideOwnerGroup.classList.add('hidden');
    if (btnTambahKandang) btnTambahKandang.classList.add('hidden');

    const optK2 = document.getElementById('optKandang2Tablet');
    if (optK2) optK2.disabled = true;

    // Tampilkan View Anak Kandang
    if (isFlokEmpty) {
      if (cardKandang) cardKandang.classList.add('hidden');
      if (formInput) formInput.classList.add('hidden');
      if (cardSaved) cardSaved.classList.add('hidden');
      if (cardEmpty) cardEmpty.classList.remove('hidden');
    } else {
      if (cardEmpty) cardEmpty.classList.add('hidden');
      if (cardKandang) cardKandang.classList.remove('hidden');

      const existingLog = dailyLogs.find(l => l.umur_hari === currentInputUmur);
      if (existingLog) {
        if (formInput) formInput.classList.remove('hidden');
        if (cardSaved) cardSaved.classList.remove('hidden');
      } else {
        if (formInput) formInput.classList.remove('hidden');
        if (cardSaved) cardSaved.classList.add('hidden');
      }
    }

    const penjagaNamaSafe = (currentPenjaga && currentPenjaga.nama) ? currentPenjaga.nama : 'Penjaga';
    if (topBadge) topBadge.innerText = `👷 ${penjagaNamaSafe} (Penjaga)`;
    if (sidebarRoleTag) sidebarRoleTag.innerText = 'Mode: Penjaga Kandang';
    if (sidebarUserLabel) sidebarUserLabel.innerText = penjagaNamaSafe;
    if (sidebarSubLabel) sidebarSubLabel.innerText = activeKandangObj ? activeKandangObj.nama : 'Operator Kandang';
  }

  if (currentRole === 'kandang' && currentScreen === 'rekap') {
    navigateTo('beranda');
  } else {
    updateSidebarNavState(currentScreen);
  }

  renderAkunView();
}

// ================= PERHITUNGAN METRIK & CORE DATA MODEL =================
function computeFlokMetrics(flok, logs) {
  if (!flok) {
    return {
      populasiAwal: 0,
      sisaAyam: 0,
      totalMati: 0,
      deplesiPersen: '0.00',
      totalPakanPakai: 0,
      totalPakanMasuk: 0,
      sisaStokPakan: 0,
      latestBW: 0,
      maxLoggedUmur: 1,
      fcr: '-',
      estIP: 0,
      totalPanenJarangEkor: 0,
      totalPanenJarangKg: 0,
      dayRecords: []
    };
  }

  const populasiAwal = Number(flok.populasi_awal) || 5000;
  const stokPakanAwal = Number(flok.stok_pakan_awal_kg) || 0;
  const panenJarangList = flok.panen_jarang || [];

  let totalPanenJarangEkor = 0;
  let totalPanenJarangKg = 0;
  panenJarangList.forEach(p => {
    totalPanenJarangEkor += Number(p.ekor) || 0;
    totalPanenJarangKg += Number(p.total_kg) || 0;
  });

  const logsByUmur = {};
  logs.forEach(log => {
    logsByUmur[log.umur_hari] = log;
  });

  const dayRecords = [];
  let runningMati = 0;
  let runningPakanPakai = 0;
  let runningPakanMasuk = stokPakanAwal;
  let runningBW = Number(flok.bobot_doc_gram) || 42;
  const maxLoggedUmur = logs.length > 0 ? Math.max(...logs.map(l => l.umur_hari)) : 1;

  for (let day = 1; day <= MAX_CYCLE_DAYS; day++) {
    const log = logsByUmur[day];
    const dateStr = addDaysToDateStr(flok.tanggal_chickin, day - 1);

    if (log) {
      runningMati += (Number(log.kematian_ekor) || 0) + (Number(log.afkir_ekor) || 0);
      runningPakanPakai += (Number(log.pakan_pakai_kg) || 0);
      runningPakanMasuk += (Number(log.pakan_masuk_kg) || 0);
      if (log.bw_sampling_gram) runningBW = Number(log.bw_sampling_gram);
    }

    let jarangUpToDayEkor = 0;
    panenJarangList.forEach(p => {
      if (p.umur_hari <= day) jarangUpToDayEkor += Number(p.ekor) || 0;
    });

    const sisaAyamHari = Math.max(0, populasiAwal - runningMati - jarangUpToDayEkor);
    const sisaPakanHari = Math.max(0, runningPakanMasuk - runningPakanPakai);
    const pakanPakaiHari = log ? (Number(log.pakan_pakai_kg) || 0) : 0;
    const fiHari = (log && sisaAyamHari > 0) ? ((pakanPakaiHari * 1000) / sisaAyamHari).toFixed(1) : '-';

    dayRecords.push({
      umur: day,
      tanggal: dateStr,
      hasLog: !!log,
      log: log || null,
      jenisPakan: log ? log.pakan_jenis : getDefaultFeedForAge(day),
      pakanPakaiKg: pakanPakaiHari,
      pakanMasukKg: log ? (Number(log.pakan_masuk_kg) || 0) : 0,
      sisaPakanKg: sisaPakanHari,
      fi: fiHari,
      bw: (log && log.bw_sampling_gram) ? log.bw_sampling_gram : '-',
      mati: log ? (Number(log.kematian_ekor) || 0) : '-',
      sisaAyam: sisaAyamHari,
      catatan: log ? log.catatan : ''
    });
  }

  const sisaAyam = Math.max(0, populasiAwal - runningMati - totalPanenJarangEkor);
  const deplesiPersen = populasiAwal > 0 ? ((runningMati / populasiAwal) * 100).toFixed(2) : '0.00';
  const sisaStokPakan = Math.max(0, runningPakanMasuk - runningPakanPakai);

  // Perkiraan Biomassa & FCR
  const estBiomassaKg = (sisaAyam * (runningBW / 1000)) + totalPanenJarangKg;
  const fcr = estBiomassaKg > 0 ? (runningPakanPakai / estBiomassaKg).toFixed(2) : '1.05';

  // Perkiraan Indeks Performa (IP)
  const umurForIP = Math.max(1, maxLoggedUmur);
  const bwKg = runningBW / 1000;
  let estIP = 0;
  if (parseFloat(fcr) > 0 && umurForIP > 0) {
    estIP = Math.round(((100 - parseFloat(deplesiPersen)) * bwKg) / (parseFloat(fcr) * umurForIP) * 100);
  }

  return {
    populasiAwal,
    sisaAyam,
    totalMati: runningMati,
    deplesiPersen,
    totalPakanPakai: runningPakanPakai,
    totalPakanMasuk: runningPakanMasuk,
    sisaStokPakan,
    latestBW: runningBW,
    maxLoggedUmur,
    fcr,
    estIP,
    totalPanenJarangEkor,
    totalPanenJarangKg,
    dayRecords
  };
}

// ================= RENDER ALL VIEWS SECARA DINAMIS =================
function renderAllViews() {
  renderFloorSwitcher();

  const cardOwner = document.getElementById('cardFlokOwnerActive');
  const cardKandang = document.getElementById('cardFlokKandangActive');
  const cardEmpty = document.getElementById('cardFlokEmptyState');
  const cardTotal = document.getElementById('cardTotalKandangSummary');
  const ownerAudit = document.getElementById('sectionOwnerAudit');
  const formInput = document.getElementById('sectionFormInput');
  const cardSaved = document.getElementById('cardCatatanSaved');
  const numFloors = Math.max(1, Number(activeKandangObj?.jumlah_lantai) || 1);
  const kandangLokasi = activeKandangObj ? getKandangLokasi(activeKandangObj) : '';
  const kandangName = activeKandangObj?.nama || 'Kandang 01';
  const kandangFullLabel = kandangLokasi ? `📍 ${kandangLokasi} • ${kandangName}` : kandangName;

  const rekapKLabel = document.getElementById('rekapKandangLabel');
  if (rekapKLabel) {
    rekapKLabel.innerText = numFloors > 1
      ? (activeFloor === 'all' ? `${kandangFullLabel} (Total ${numFloors} Lantai)` : `${kandangFullLabel} • Lantai ${activeFloor}`)
      : kandangFullLabel;
  }

  // MODE GABUNGAN TOTAL 1 KANDANG (SEMUA LANTAI)
  if (numFloors > 1 && activeFloor === 'all' && kandangFloorFloks.length > 0) {
    if (cardTotal) cardTotal.classList.remove('hidden');
    if (cardEmpty) cardEmpty.classList.add('hidden');
    if (cardOwner) cardOwner.classList.add('hidden');
    if (cardKandang) cardKandang.classList.add('hidden');
    if (ownerAudit) ownerAudit.classList.add('hidden');
    if (formInput) formInput.classList.add('hidden');
    if (cardSaved) cardSaved.classList.add('hidden');

    const c = computeCombinedKandangMetrics();
    const elTitle = document.getElementById('totalKandangTitle');
    if (elTitle) elTitle.innerText = kandangFullLabel;
    const elBadge = document.getElementById('totalKandangFloorsBadge');
    if (elBadge) elBadge.innerText = `Gabungan ${kandangFloorFloks.length} dari ${numFloors} Lantai Aktif`;
    const elSub = document.getElementById('totalKandangSubInfo');
    if (elSub) elSub.innerText = `Total Populasi Awal: ${c.totalPopAwal.toLocaleString('id-ID')} ekor • Flok #${kandangFloorFloks[0]?.nomor_flok || 1}`;
    const elUmur = document.getElementById('totalKandangUmurBadge');
    if (elUmur) elUmur.innerText = `Hari ke-${c.maxUmur}`;
    const elDep = document.getElementById('totalKandangDeplesi');
    if (elDep) elDep.innerText = `${c.deplesiPct.toFixed(1)}%`;
    const elSisa = document.getElementById('totalKandangSisa');
    if (elSisa) elSisa.innerText = c.totalSisa.toLocaleString('id-ID');
    const elFCR = document.getElementById('totalKandangFCR');
    if (elFCR) elFCR.innerText = c.fcrGabungan > 0 ? c.fcrGabungan.toFixed(2) : '-';
    const elIP = document.getElementById('totalKandangIP');
    if (elIP) elIP.innerText = c.ipGabungan > 0 ? c.ipGabungan : '-';
    const elPakan = document.getElementById('totalKandangPakan');
    if (elPakan) elPakan.innerText = `${c.totalPakanKg.toLocaleString('id-ID')} Kg (${(c.totalPakanKg / 50).toFixed(1)} Sak)`;
    const elBW = document.getElementById('totalKandangBW');
    if (elBW) elBW.innerText = c.avgBWGram > 0 ? `${c.avgBWGram} gr` : 'Belum sampling';

    const btnPanenGab = document.getElementById('btnPanenGabungan');
    if (btnPanenGab) {
      if (currentRole === 'owner') btnPanenGab.classList.remove('hidden');
      else btnPanenGab.classList.add('hidden');
    }

    const listEl = document.getElementById('totalKandangBreakdownList');
    if (listEl) {
      let bHtml = '';
      for (let fl = 1; fl <= numFloors; fl++) {
        const item = c.breakdown.find(x => x.lantai === fl);
        if (item) {
          const m = item.metrics;
          bHtml += `
            <div class="p-3 rounded-xl bg-slate-50 border border-slate-200 flex items-center justify-between gap-2">
              <div>
                <div class="flex items-center gap-1.5">
                  <strong class="text-slate-900">🧱 Lantai ${fl}</strong>
                  <span class="text-[9px] bg-emerald-100 text-emerald-800 font-bold px-1.5 py-0.5 rounded-full">H-${m.maxLoggedUmur || 0}</span>
                </div>
                <p class="text-[10px] text-slate-500 mt-0.5">
                  Sisa: <strong>${Number(m.sisaAyam || 0).toLocaleString('id-ID')}</strong> / ${Number(m.populasiAwal || 0).toLocaleString('id-ID')} • Deplesi: <strong>${m.deplesiPersen || '0.0'}%</strong> • Pakan: <strong>${Number(m.totalPakanPakai || 0).toLocaleString('id-ID')} Kg</strong>${m.latestBW > 0 ? ` • BW: <strong>${m.latestBW}g</strong>` : ''}
                </p>
              </div>
              <button type="button" onclick="selectFloor(${fl})" class="px-2.5 py-1.5 bg-white hover:bg-emerald-50 text-emerald-800 border border-emerald-200 rounded-lg font-bold text-[11px] flex-shrink-0 transition-colors">
                ${currentRole === 'owner' ? 'Detail →' : '📝 Input →'}
              </button>
            </div>
          `;
        } else {
          bHtml += `
            <div class="p-2.5 rounded-xl bg-slate-50/50 border border-dashed border-slate-200 flex items-center justify-between text-slate-400">
              <span>🧱 Lantai ${fl} — Kosong (Belum Chick-in)</span>
              <button type="button" onclick="selectFloor(${fl})" class="text-[10px] font-bold text-slate-500 hover:text-slate-800 underline">Buka</button>
            </div>
          `;
        }
      }
      listEl.innerHTML = bHtml;
    }

    const berandaCardAK = document.getElementById('berandaCardTimAK');
    if (currentRole === 'owner' && berandaCardAK) {
      berandaCardAK.classList.remove('hidden');
      renderBerandaAnakKandangList();
    } else if (berandaCardAK) {
      berandaCardAK.classList.add('hidden');
    }

    renderRekapTable();
    return;
  }

  if (cardTotal) cardTotal.classList.add('hidden');

  const isViewingHistory = currentRole === 'owner' && !!selectedHistoryFlokId && activeFlok && activeFlok.status_siklus === 'panen';
  if (!activeFlok || (activeFlok.status_siklus === 'panen' && !isViewingHistory)) {
    if (cardEmpty) cardEmpty.classList.remove('hidden');
    const emptyDesc = document.getElementById('cardFlokEmptyStateDesc');
    const btnEmptyChickin = document.getElementById('btnEmptyStateChickin');
    if (currentRole === 'owner') {
      if (emptyDesc) emptyDesc.innerText = 'Data kandang masih bersih dan belum ada siklus pemeliharaan berjalan. Silakan mulai siklus baru dari awal (Hari ke-1 DOC).';
      if (btnEmptyChickin) btnEmptyChickin.classList.remove('hidden');
    } else {
      if (emptyDesc) emptyDesc.innerText = 'Kandang sedang dalam masa kosong / sanitasi. Hubungi Owner untuk memulai Chick-in flok baru.';
      if (btnEmptyChickin) btnEmptyChickin.classList.add('hidden');
    }
    if (cardOwner) cardOwner.classList.add('hidden');
    if (cardKandang) cardKandang.classList.add('hidden');
    if (ownerAudit) ownerAudit.classList.add('hidden');
    if (formInput) formInput.classList.add('hidden');
    if (cardSaved) cardSaved.classList.add('hidden');

    const kPop = document.getElementById('kandang01PopulasiTag');
    if (kPop) kPop.innerText = '0 ekor';
    const kFCR = document.getElementById('kandang01FCRTag');
    if (kFCR) kFCR.innerText = '-';
    const kUmur = document.getElementById('kandang01UmurTag');
    if (kUmur) kUmur.innerText = 'Hari ke-0';
    const kPenjaga = document.getElementById('kandang01PenjagaTag');
    if (kPenjaga) kPenjaga.innerText = (currentPenjaga && currentPenjaga.nama) ? currentPenjaga.nama.split(' ')[0] : '-';
    const kStatusTag = document.getElementById('kandang01StatusTag');
    if (kStatusTag) {
      kStatusTag.className = 'text-[10px] bg-slate-100 text-slate-600 font-bold px-2 py-0.5 rounded-full';
      kStatusTag.innerText = 'Kosong (Belum Chick-in)';
    }

    const rFlokInfo = document.getElementById('rekapFlokInfo');
    if (rFlokInfo) rFlokInfo.innerText = 'Kandang Bersih (Belum Ada Flok Aktif)';

    const berandaCardAK = document.getElementById('berandaCardTimAK');
    if (currentRole === 'owner') {
      if (berandaCardAK) {
        berandaCardAK.classList.remove('hidden');
        renderBerandaAnakKandangList();
      }
    } else {
      if (berandaCardAK) berandaCardAK.classList.add('hidden');
    }

    renderRekapTable();
    return;
  }

  // Update judul lokasi + kandang + lantai pada kartu aktif
  const floorSuffix = numFloors > 1 ? ` • Lantai ${Number(activeFlok.lantai) || Number(activeFloor) || 1}` : '';
  const owCardName = document.getElementById('ownerCardKandangName');
  if (owCardName) owCardName.innerText = `${kandangFullLabel}${floorSuffix}`;
  const wkCardName = document.getElementById('workerCardKandangName');
  if (wkCardName) wkCardName.innerText = `${kandangFullLabel}${floorSuffix}`;

  // Jika ada activeFlok
  if (cardEmpty) cardEmpty.classList.add('hidden');
  const berandaCardAK = document.getElementById('berandaCardTimAK');
  if (currentRole === 'owner') {
    if (cardOwner) cardOwner.classList.remove('hidden');
    if (cardKandang) cardKandang.classList.add('hidden');
    if (ownerAudit) ownerAudit.classList.remove('hidden');
    if (formInput) formInput.classList.add('hidden');
    if (berandaCardAK) {
      berandaCardAK.classList.remove('hidden');
      renderBerandaAnakKandangList();
    }
  } else {
    if (cardOwner) cardOwner.classList.add('hidden');
    if (cardKandang) cardKandang.classList.remove('hidden');
    if (ownerAudit) ownerAudit.classList.add('hidden');
    if (formInput) formInput.classList.remove('hidden');
    if (berandaCardAK) berandaCardAK.classList.add('hidden');
  }

  const metrics = computeFlokMetrics(activeFlok, dailyLogs);
  const umurTerkini = metrics.maxLoggedUmur;

  // 1. Render Kartu Flok Owner
  const oFlokBadge = document.getElementById('ownerCardFlokBadge');
  if (oFlokBadge) oFlokBadge.innerText = isViewingHistory ? `Flok #${activeFlok.nomor_flok} (Arsip Panen)` : `Flok #${activeFlok.nomor_flok}`;
  const oDoc = document.getElementById('ownerCardDocDate');
  if (oDoc) oDoc.innerText = formatIndoDate(activeFlok.tanggal_chickin);
  const oPopAwal = document.getElementById('ownerCardPopAwal');
  if (oPopAwal) oPopAwal.innerText = Number(activeFlok.populasi_awal).toLocaleString('id-ID');
  const oUmurBadge = document.getElementById('ownerCardUmurBadge');
  if (oUmurBadge) oUmurBadge.innerText = `Hari ke-${umurTerkini}`;
  const oDeplesi = document.getElementById('ownerCardDeplesi');
  if (oDeplesi) oDeplesi.innerText = `${metrics.deplesiPersen}%`;
  const oSisaAyam = document.getElementById('ownerCardSisaAyam');
  if (oSisaAyam) oSisaAyam.innerText = metrics.sisaAyam.toLocaleString('id-ID');
  const oFCR = document.getElementById('ownerCardFCR');
  if (oFCR) oFCR.innerText = metrics.fcr;
  const oIP = document.getElementById('ownerCardIP');
  if (oIP) oIP.innerText = metrics.estIP;

  // 2. Render Kartu Flok Anak Kandang (aman terhadap currentPenjaga === null saat mode Owner)
  const wFlokBadge = document.getElementById('workerCardFlokBadge');
  if (wFlokBadge) wFlokBadge.innerText = `Flok #${activeFlok.nomor_flok}`;
  const wShift = document.getElementById('lblWorkerShift');
  if (wShift) wShift.innerText = (currentPenjaga && currentPenjaga.nama) ? currentPenjaga.nama : '-';
  const wUmurBadge = document.getElementById('workerCardUmurBadge');
  if (wUmurBadge) wUmurBadge.innerText = `Hari ke-${umurTerkini}`;
  const wSisaAyam = document.getElementById('workerCardSisaAyam');
  if (wSisaAyam) wSisaAyam.innerText = `${metrics.sisaAyam.toLocaleString('id-ID')} Ekor`;
  const wSisaPakan = document.getElementById('workerCardSisaPakan');
  if (wSisaPakan) wSisaPakan.innerText = `${metrics.sisaStokPakan.toLocaleString('id-ID')} Kg`;

  // Cari log hari terkini untuk badge kartu anak kandang
  const currentDayLog = dailyLogs.find(l => l.umur_hari === currentInputUmur) || dailyLogs[dailyLogs.length - 1];
  const bMati = document.getElementById('badgeMatiHariIni');
  if (bMati) bMati.innerText = currentDayLog ? `${currentDayLog.kematian_ekor} Ekor` : '0 Ekor';
  const bPakan = document.getElementById('badgePakanHariIni');
  if (bPakan) bPakan.innerText = currentDayLog ? `${currentDayLog.pakan_pakai_kg} Kg` : '0 Kg';

  // 3. Render Panel Audit Owner (Hari Terpilih)
  renderOwnerAuditView(metrics);

  // 4. Render Layar Kandang
  const kPop = document.getElementById('kandang01PopulasiTag');
  if (kPop) kPop.innerText = `${metrics.sisaAyam.toLocaleString('id-ID')} ekor`;
  const kFCR = document.getElementById('kandang01FCRTag');
  if (kFCR) kFCR.innerText = metrics.fcr;
  const kPenjaga = document.getElementById('kandang01PenjagaTag');
  if (kPenjaga) kPenjaga.innerText = (currentPenjaga && currentPenjaga.nama) ? currentPenjaga.nama.split(' ')[0] : (currentDayLog?.diinput_oleh?.split(' ')[0] || '-');
  const kUmur = document.getElementById('kandang01UmurTag');
  if (kUmur) kUmur.innerText = `Hari ke-${umurTerkini}`;
  const kStatusTag = document.getElementById('kandang01StatusTag');
  if (kStatusTag) {
    if (activeFlok.status_siklus === 'panen') {
      kStatusTag.className = 'text-[10px] bg-amber-100 text-amber-800 font-bold px-2 py-0.5 rounded-full';
      kStatusTag.innerText = 'Kosong (Masa Sanitasi)';
    } else {
      kStatusTag.className = 'text-[10px] bg-emerald-100 text-emerald-800 font-bold px-2 py-0.5 rounded-full';
      kStatusTag.innerText = `Flok #${activeFlok.nomor_flok} Aktif`;
    }
  }

  // 5. Render Lembar Rekap Kertas
  const rFlokInfo = document.getElementById('rekapFlokInfo');
  if (rFlokInfo) {
    const isCombinedRekap = activeFloor === 'all' && kandangFloorFloks.length > 1 && !isViewingHistory;
    const gabTag = isCombinedRekap ? ` • Gabungan ${kandangFloorFloks.length} Lantai` : '';
    const arsipTag = isViewingHistory
      ? ` • 📜 Arsip Panen${activeFlok.panen_total?.ip ? ' (IP ' + activeFlok.panen_total.ip + ')' : ''}`
      : '';
    rFlokInfo.innerText = `Flok #${activeFlok.nomor_flok}${gabTag} (DOC: ${formatIndoDate(activeFlok.tanggal_chickin)})${arsipTag}`;
  }
  renderRekapTable();
}

// Render Panel Audit Owner untuk Umur yang dipilih
function renderOwnerAuditView(metrics) {
  const log = dailyLogs.find(l => l.umur_hari === currentInputUmur);
  const auditTitle = document.getElementById('ownerAuditUmurTitle');
  if (auditTitle) auditTitle.innerText = `Laporan Harian: Hari ke-${currentInputUmur}`;
  const auditPicker = document.getElementById('ownerAuditUmurPickerBadge');
  if (auditPicker) auditPicker.innerText = `H-${currentInputUmur}`;

  const opName = document.getElementById('ownerViewOperatorName');
  const pelaporNama = (log && log.diinput_oleh) ? log.diinput_oleh : ((currentPenjaga && currentPenjaga.nama) ? currentPenjaga.nama : 'Tim Kandang');
  if (opName) opName.innerText = pelaporNama;
  const opWA = document.getElementById('ownerViewOperatorWA');
  if (opWA) opWA.innerText = (currentPenjaga && currentPenjaga.wa && currentPenjaga.wa !== '-') ? currentPenjaga.wa : (activeKandangObj?.nama || '-');

  const oMati = document.getElementById('ownerViewMati');
  const oMort = document.getElementById('ownerViewMortalitas');
  const oPakan = document.getElementById('ownerViewPakan');
  const oPakanSak = document.getElementById('ownerViewPakanSak');
  const oFI = document.getElementById('ownerViewFI');
  const oSisaStok = document.getElementById('ownerViewSisaStok');
  const oSisaStokSak = document.getElementById('ownerViewSisaStokSak');
  const oCatatan = document.getElementById('ownerViewCatatan');

  if (log) {
    const matiVal = Number(log.kematian_ekor) || 0;
    const pakanKg = Number(log.pakan_pakai_kg) || 0;
    const pakanSak = (pakanKg / 50).toFixed(1);
    const mortPct = metrics.sisaAyam > 0 ? ((matiVal / metrics.sisaAyam) * 100).toFixed(2) : '0.00';
    const fiVal = metrics.sisaAyam > 0 ? ((pakanKg * 1000) / metrics.sisaAyam).toFixed(1) : '0';

    if (oMati) oMati.innerText = `${matiVal} Ekor`;
    if (oMort) oMort.innerText = `● Mortalitas ${mortPct}% (${matiVal > 20 ? 'Perhatian' : 'Aman'})`;
    if (oPakan) oPakan.innerText = `${pakanKg} Kg (${log.pakan_jenis || 'B11A'})`;
    if (oPakanSak) oPakanSak.innerText = `Setara ${pakanSak} Sak (@50kg)`;
    if (oFI) oFI.innerText = `${fiVal} g/ekor`;
    if (oSisaStok) oSisaStok.innerText = `${metrics.sisaStokPakan.toLocaleString('id-ID')} Kg`;
    if (oSisaStokSak) oSisaStokSak.innerText = `${(metrics.sisaStokPakan / 50).toFixed(1)} Sak`;
    if (oCatatan) oCatatan.innerText = `"${log.catatan || 'Kondisi ayam sehat dan aktif.'}"`;
  } else {
    if (oMati) oMati.innerText = '-';
    if (oMort) oMort.innerText = '● Belum diinput operator';
    if (oPakan) oPakan.innerText = '-';
    if (oPakanSak) oPakanSak.innerText = '-';
    if (oFI) oFI.innerText = '-';
    if (oSisaStok) oSisaStok.innerText = `${metrics.sisaStokPakan.toLocaleString('id-ID')} Kg`;
    if (oSisaStokSak) oSisaStokSak.innerText = `${(metrics.sisaStokPakan / 50).toFixed(1)} Sak`;
    if (oCatatan) oCatatan.innerText = '"Belum ada catatan untuk hari ini."';
  }

  updatePenjagaWAInfo(log);
}

function updatePenjagaWAInfo(log) {
  let rawWA = ((currentPenjaga && currentPenjaga.wa && currentPenjaga.wa !== '-') ? currentPenjaga.wa : '').trim();
  const btnWA = document.getElementById('btnOwnerChatWA');
  if (!btnWA) return;

  const kLabel = activeKandangObj ? `${getKandangLokasi(activeKandangObj)} • ${activeKandangObj.nama}` : 'Kandang';
  const targetName = (log && log.diinput_oleh) ? log.diinput_oleh : ((currentPenjaga && currentPenjaga.nama) ? currentPenjaga.nama : 'Tim Kandang');
  const textMsg = encodeURIComponent(
    `Halo ${targetName}, saya sudah pantau laporan ${kLabel} Hari ke-${currentInputUmur}.\n` +
    `Kematian: ${log ? log.kematian_ekor : 0} ekor, Pakan: ${log ? log.pakan_pakai_kg : 0} kg.\n` +
    `Tolong pastikan ventilasi dan sekam selalu terjaga baik.`
  );

  if (!rawWA) {
    btnWA.href = `https://wa.me/?text=${textMsg}`;
    return;
  }
  let cleanWA = rawWA.replace(/[^0-9]/g, '');
  if (cleanWA.startsWith('0')) {
    cleanWA = '62' + cleanWA.substring(1);
  } else if (!cleanWA.startsWith('62')) {
    cleanWA = '62' + cleanWA;
  }
  btnWA.href = `https://wa.me/${cleanWA}?text=${textMsg}`;
}

// Render Layar Akun
async function renderAkunView() {
  const avatar = document.getElementById('akunAvatar');
  const nama = document.getElementById('akunNamaUser');
  const desc = document.getElementById('akunRoleDesc');
  const targetLabel = document.getElementById('akunBtnSwitchTarget');
  const cardManajemenAK = document.getElementById('cardManajemenAnakKandang');
  const btnEditOwner = document.getElementById('btnAkunEditOwner');

  if (currentRole === 'owner') {
    const owner = (currentOwner && currentOwner.nama) ? currentOwner : await FlokioDB.getSetting('owner_account');
    const ownerName = owner ? owner.nama : 'Owner';
    const tierInfo = getActiveOwnerTier();
    const initials = ownerName.split(' ').map(w => w[0]).slice(0, 2).join('').toUpperCase();
    if (avatar) avatar.innerText = initials || 'OW';
    if (nama) nama.innerText = ownerName;

    const tierBadgeEl = document.getElementById('akunTierBadge');
    if (tierBadgeEl) {
      tierBadgeEl.classList.remove('hidden');
      tierBadgeEl.innerText = tierInfo.badge;
      tierBadgeEl.className = `text-[10px] font-bold px-2 py-0.5 rounded-full border ${tierInfo.badgeClass}`;
    }

    const limitText = tierInfo.maxKandang >= 50 ? 'Unlimited Kandang & Petugas' : `Maks. ${tierInfo.maxKandang} Kandang & ${tierInfo.maxAnakKandang} Petugas`;
    if (desc) desc.innerText = `Akses Penuh: Manajemen Flok, Audit Panen & Tim Kandang (${limitText})`;
    if (targetLabel) targetLabel.innerText = 'Anak Kandang';
    if (cardManajemenAK) cardManajemenAK.classList.remove('hidden');
    if (btnEditOwner) btnEditOwner.classList.remove('hidden');
    const btnGantiPin = document.getElementById('btnOwnerGantiPin');
    if (btnGantiPin) btnGantiPin.classList.remove('hidden');
    const cardSync = document.getElementById('cardSinkronisasiCadangan');
    if (cardSync) cardSync.classList.remove('hidden');
    await renderManajemenAnakKandang();
  } else {
    const tierBadgeEl = document.getElementById('akunTierBadge');
    if (tierBadgeEl) tierBadgeEl.classList.add('hidden');
    const btnGantiPin = document.getElementById('btnOwnerGantiPin');
    if (btnGantiPin) btnGantiPin.classList.add('hidden');
    const cardSync = document.getElementById('cardSinkronisasiCadangan');
    if (cardSync) cardSync.classList.add('hidden');
    const pNama = (currentPenjaga && currentPenjaga.nama) ? currentPenjaga.nama : 'Petugas';
    if (avatar) avatar.innerText = pNama.substring(0, 2).toUpperCase();
    if (nama) nama.innerText = pNama;
    const kLabelAK = activeKandangObj
      ? `📍 ${getKandangLokasi(activeKandangObj)} • ${activeKandangObj.nama}${(currentPenjaga?.lantai && currentPenjaga.lantai !== 'all') ? ' (Lt. ' + currentPenjaga.lantai + ')' : ''}`
      : 'Kandang Penugasan';
    if (desc) desc.innerText = `Pekerja Lapangan ${kLabelAK} (ID: ${currentPenjaga?.user || '-'})`;
    if (targetLabel) targetLabel.innerText = 'Owner';
    if (cardManajemenAK) cardManajemenAK.classList.add('hidden'); // Sembunyikan total dari anak kandang
    if (btnEditOwner) btnEditOwner.classList.add('hidden');
  }

  updateDeviceButtonsUI();
}

// ================= GANTI PIN OWNER MANDIRI (4-6 DIGIT ANGKA) =================
function openModalGantiPinOwner() {
  if (currentRole !== 'owner' || !currentOwner) {
    alert('Fitur ini hanya tersedia untuk akun Owner.');
    return;
  }
  if (document.getElementById('inputOwnerPinLama')) document.getElementById('inputOwnerPinLama').value = '';
  if (document.getElementById('inputOwnerPinBaru')) document.getElementById('inputOwnerPinBaru').value = '';
  if (document.getElementById('inputOwnerPinKonfirm')) document.getElementById('inputOwnerPinKonfirm').value = '';
  const modal = document.getElementById('modalGantiPinOwner');
  if (modal) modal.classList.remove('hidden');
}

function closeModalGantiPinOwner() {
  const modal = document.getElementById('modalGantiPinOwner');
  if (modal) modal.classList.add('hidden');
}

async function submitGantiPinOwner() {
  if (currentRole !== 'owner' || !currentOwner) return;

  const pinLama = (document.getElementById('inputOwnerPinLama')?.value || '').trim();
  const pinBaru = (document.getElementById('inputOwnerPinBaru')?.value || '').trim();
  const pinKonfirm = (document.getElementById('inputOwnerPinKonfirm')?.value || '').trim();

  if (!pinLama || !pinBaru || !pinKonfirm) {
    alert('Harap lengkapi PIN Lama, PIN Baru, dan Konfirmasi PIN Baru!');
    return;
  }

  // Ambil versi terbaru owner dari Cloud DB untuk validasi PIN lama
  const ownersList = (await FlokioDB.getSetting('owner_accounts_list')) || [];
  const latestOwner = ownersList.find(o => o.id === currentOwner.id) || currentOwner;

  if (pinLama !== String(latestOwner.pin || '')) {
    alert('❌ PIN Lama yang Anda masukkan salah!');
    return;
  }

  if (!/^\d{4,6}$/.test(pinBaru)) {
    alert('PIN Baru harus berupa 4 sampai 6 digit ANGKA (contoh: 1234 atau 123456)!');
    return;
  }

  if (pinBaru !== pinKonfirm) {
    alert('Konfirmasi PIN Baru tidak cocok! Harap ketik ulang dengan sama.');
    return;
  }

  if (pinBaru === pinLama) {
    alert('PIN Baru tidak boleh sama dengan PIN Lama.');
    return;
  }

  const updatedOwner = { ...latestOwner, pin: pinBaru };
  const res = await FlokioDB.saveOwner(updatedOwner);
  if (!res || !res.ok) {
    alert('⚠️ Gagal menyimpan PIN baru ke Cloud Database. Periksa koneksi internet Anda lalu coba lagi.');
    return;
  }

  currentOwner = updatedOwner;
  await FlokioDB.saveSetting('owner_account', updatedOwner);
  closeModalGantiPinOwner();
  showToast('🔑 PIN Owner berhasil diubah & tersimpan ke Cloud!');
}

// ================= FORM CONTROLLER & UMUR NAVIGATION =================
function onSelectUmurChange(val) {
  selectUmur(parseInt(val) || 1);
}

function stepUmur(delta) {
  const next = Math.max(1, Math.min(MAX_CYCLE_DAYS, currentInputUmur + delta));
  selectUmur(next);
}

function onInputDateChange(newDateStr) {
  if (!activeFlok || !newDateStr) return;
  const chickinDate = new Date(activeFlok.tanggal_chickin);
  const pickedDate = new Date(newDateStr);
  const diffTime = pickedDate - chickinDate;
  const diffDays = Math.round(diffTime / (1000 * 60 * 60 * 24)) + 1;

  if (diffDays >= 1 && diffDays <= MAX_CYCLE_DAYS) {
    selectUmur(diffDays);
  } else {
    showToast(`Tanggal di luar rentang umur siklus (Hari ke-${diffDays}).`);
  }
}

function selectUmur(umur) {
  currentInputUmur = umur;

  const sel = document.getElementById('selectUmurInput');
  if (sel) sel.value = umur;

  const dateStr = addDaysToDateStr(activeFlok ? activeFlok.tanggal_chickin : new Date().toISOString().split('T')[0], umur - 1);
  const inputTgl = document.getElementById('inputTanggalRecord');
  if (inputTgl) inputTgl.value = dateStr;

  const bFase = document.getElementById('badgeFase');
  if (bFase) {
    if (umur <= 7) {
      bFase.className = 'inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-semibold bg-emerald-100 text-emerald-800';
      bFase.innerText = 'Fase Starter (Brooding)';
    } else if (umur <= 21) {
      bFase.className = 'inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-semibold bg-sky-100 text-sky-800';
      bFase.innerText = 'Fase Grower';
    } else {
      bFase.className = 'inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-semibold bg-indigo-100 text-indigo-800';
      bFase.innerText = 'Fase Finisher';
    }
  }

  const existingLog = dailyLogs.find(l => l.umur_hari === umur);
  const bStatus = document.getElementById('badgeFormStatus');
  const cardSaved = document.getElementById('cardCatatanSaved');

  if (existingLog) {
    if (bStatus) {
      bStatus.className = 'block text-[10px] font-bold text-emerald-700';
      bStatus.innerText = '✓ Tersimpan (Mode Edit)';
    }

    document.getElementById('inputMati').value = existingLog.kematian_ekor || 0;
    const pakanKg = existingLog.pakan_pakai_kg || 0;
    document.getElementById('inputPakan').value = pakanUnit === 'sak' ? (pakanKg / 50).toFixed(1) : pakanKg;
    document.getElementById('inputJenisPakan').value = existingLog.pakan_jenis || getDefaultFeedForAge(umur);
    document.getElementById('inputPakanMasuk').value = existingLog.pakan_masuk_kg || '';
    document.getElementById('inputBW').value = existingLog.bw_sampling_gram || '';
    document.getElementById('inputCatatanHarian').value = existingLog.catatan || '';

    const sTitle = document.getElementById('savedCardTitle');
    if (sTitle) sTitle.innerText = `Catatan Hari ke-${umur} Sudah Tersimpan`;
    const sMati = document.getElementById('savedMatiSummary');
    if (sMati) sMati.innerText = `${existingLog.kematian_ekor || 0} Ekor`;
    const sPakan = document.getElementById('savedPakanSummary');
    if (sPakan) sPakan.innerText = `${pakanKg} Kg (${existingLog.pakan_jenis || 'B11A'})`;
    const sCatatan = document.getElementById('savedCatatanSummary');
    if (sCatatan) sCatatan.innerText = `"${existingLog.catatan || 'Kondisi aman terkendali.'}"`;

    if (currentRole === 'kandang') {
      if (cardSaved) cardSaved.classList.remove('hidden');
    }
  } else {
    if (bStatus) {
      bStatus.className = 'block text-[10px] font-bold text-slate-400';
      bStatus.innerText = '📝 Hari Baru';
    }

    document.getElementById('inputMati').value = 0;
    document.getElementById('inputJenisPakan').value = getDefaultFeedForAge(umur);
    document.getElementById('inputPakan').value = getDefaultFeedKgForAge(umur);
    document.getElementById('inputPakanMasuk').value = '';
    document.getElementById('inputBW').value = '';
    document.getElementById('inputCatatanHarian').value = 'Kondisi sekam kering, ayam lincah, sirkulasi lancar.';

    if (cardSaved) cardSaved.classList.add('hidden');
  }

  recalc();
  renderAllViews();
}

function unlockEditForm() {
  document.getElementById('cardCatatanSaved').classList.add('hidden');
  document.getElementById('sectionFormInput').classList.remove('hidden');
  showToast(`Silakan koreksi catatan Hari ke-${currentInputUmur} lalu simpan.`);
}

function adjustMati(delta) {
  const el = document.getElementById('inputMati');
  el.value = Math.max(0, (parseInt(el.value) || 0) + delta);
  recalc();
}

function setUnit(unit) {
  pakanUnit = unit;
  const btnKg = document.getElementById('btnKg');
  const btnSak = document.getElementById('btnSak');
  const el = document.getElementById('inputPakan');

  if (unit === 'sak') {
    btnSak.className = 'px-2.5 py-0.5 rounded font-bold bg-white text-slate-800 shadow-xs';
    btnKg.className = 'px-2.5 py-0.5 rounded text-slate-500';
    el.value = (parseFloat(el.value) / 50).toFixed(1);
  } else {
    btnKg.className = 'px-2.5 py-0.5 rounded font-bold bg-white text-slate-800 shadow-xs';
    btnSak.className = 'px-2.5 py-0.5 rounded text-slate-500';
    el.value = Math.round(parseFloat(el.value) * 50);
  }
  recalc();
}

function recalc() {
  const mati = parseInt(document.getElementById('inputMati')?.value) || 0;
  let pakanVal = parseFloat(document.getElementById('inputPakan')?.value) || 0;
  const pakanKg = pakanUnit === 'sak' ? pakanVal * 50 : pakanVal;

  const metrics = computeFlokMetrics(activeFlok, dailyLogs);
  const sisaAyamPerkiraan = Math.max(0, metrics.sisaAyam - mati);
  const fi = sisaAyamPerkiraan > 0 ? ((pakanKg * 1000) / sisaAyamPerkiraan).toFixed(1) : '0';

  const dispFI = document.getElementById('dispFI');
  if (dispFI) dispFI.innerText = `${fi} g/ekor`;
}

function updateCatatanLive(val) {
  const clean = val.trim() || 'Aman terkendali.';
  const elOwner = document.getElementById('ownerViewCatatan');
  if (elOwner) elOwner.innerText = `"${clean}"`;
  const elSaved = document.getElementById('savedCatatanSummary');
  if (elSaved) elSaved.innerText = `"${clean}"`;
}

// ================= SIMPAN LOG HARIAN (DENGAN ANTI DOUBLE-TAP & OFFLINE QUEUE) =================
async function simpanLog(advanceToNext = false) {
  if (isSavingLog) return;

  const numFloors = Math.max(1, Number(activeKandangObj?.jumlah_lantai) || 1);
  if (numFloors > 1 && activeFloor === 'all') {
    alert('Pilih salah satu tab Lantai (Lantai 1 / 2 / 3) terlebih dahulu untuk menginput catatan harian.');
    return;
  }

  if (!activeFlok) {
    showToast('Peringatan: Tidak ada flok yang aktif.');
    return;
  }

  isSavingLog = true;
  const activeBtnId = advanceToNext ? 'btnSimpanLogLanjut' : 'btnSimpanLogHari';
  setBtnLoading(activeBtnId, true, '⏳ Menyimpan...');

  const mati = parseInt(document.getElementById('inputMati').value) || 0;
  let pakanVal = parseFloat(document.getElementById('inputPakan').value) || 0;
  const pakanKg = pakanUnit === 'sak' ? pakanVal * 50 : pakanVal;
  const jenis = document.getElementById('inputJenisPakan').value;
  const masukKg = parseFloat(document.getElementById('inputPakanMasuk').value) || 0;
  const bwVal = parseFloat(document.getElementById('inputBW').value) || null;
  const catatan = (document.getElementById('inputCatatanHarian').value || '').trim() || 'Kondisi aman terkendali.';
  const tglRecord = document.getElementById('inputTanggalRecord').value || addDaysToDateStr(activeFlok.tanggal_chickin, currentInputUmur - 1);

  const logPayload = {
    id: `log_${activeFlok.id}_h${currentInputUmur}`,
    flok_id: activeFlok.id,
    owner_id: getActiveOwnerId(),
    umur_hari: currentInputUmur,
    tanggal: tglRecord,
    kematian_ekor: mati,
    afkir_ekor: 0,
    pakan_jenis: jenis,
    pakan_pakai_kg: pakanKg,
    pakan_masuk_kg: masukKg,
    bw_sampling_gram: bwVal,
    catatan: catatan,
    diinput_oleh: (currentPenjaga && currentPenjaga.nama) ? currentPenjaga.nama : (currentOwner?.nama || 'Petugas'),
    waktu_input: new Date().toISOString()
  };

  let cloudSynced = true;
  try {
    const saveRes = await FlokioDB.saveDailyLog(logPayload);
    cloudSynced = saveRes ? saveRes.cloudSynced !== false : false;
    dailyLogs = await FlokioDB.getDailyLogsByFlok(activeFlok.id);
    kandangFloorLogsMap[activeFlok.id] = dailyLogs;
  } catch (e) {
    console.error('Gagal simpan log ke DB:', e);
    alert('❌ Gagal menyimpan catatan! Periksa memori browser Anda dan coba lagi.');
    setBtnLoading(activeBtnId, false);
    isSavingLog = false;
    return;
  } finally {
    setBtnLoading(activeBtnId, false);
    isSavingLog = false;
  }

  renderAllViews();
  selectUmur(currentInputUmur);

  const syncSuffix = cloudSynced
    ? 'Tersimpan & Tersinkron ke Cloud!'
    : 'Tersimpan di HP (Offline) — akan otomatis sync saat sinyal ada!';

  if (advanceToNext && currentInputUmur < MAX_CYCLE_DAYS) {
    showToast(`Hari ke-${currentInputUmur} ${cloudSynced ? 'Tersinkron! Lanjut H+' + (currentInputUmur + 1) : 'Tersimpan Offline! Lanjut H+' + (currentInputUmur + 1)}`);
    stepUmur(1);
  } else {
    showToast(`Catatan Hari ke-${currentInputUmur} ${syncSuffix}`);
  }
}

// ================= LEMBAR REKAP KERTAS (10 KOLOM FISIK) =================
function switchWeek(m) {
  currentWeekTab = m;
  for (let i = 1; i <= MAX_CYCLE_WEEKS; i++) {
    const btn = document.getElementById(`tabM${i}`);
    if (btn) {
      btn.className = i === m
        ? 'px-3 py-1.5 rounded-lg text-xs font-bold bg-[#3B5166] text-white shadow-xs'
        : 'px-3 py-1.5 rounded-lg text-xs font-medium text-slate-500 hover:text-slate-900 bg-white border border-slate-200';
    }
  }
  renderRekapTable();
}

// Helper terpadu: ambil metrik Rekap/PDF (gabungan seluruh lantai jika Total Kandang aktif)
function getActiveRekapMetrics() {
  const isViewingHistory = currentRole === 'owner' && !!selectedHistoryFlokId && activeFlok && activeFlok.status_siklus === 'panen';
  if (isViewingHistory || activeFloor !== 'all' || kandangFloorFloks.length <= 1) {
    return computeFlokMetrics(activeFlok, dailyLogs);
  }

  const perFloor = kandangFloorFloks.map(f => computeFlokMetrics(f, kandangFloorLogsMap[f.id] || []));
  let populasiAwal = 0, totalMati = 0, totalPakanPakai = 0, totalPakanMasuk = 0;
  let sisaStokPakan = 0, sisaAyam = 0, totalPanenJarangEkor = 0, totalPanenJarangKg = 0;
  let maxLoggedUmur = 1, bwSum = 0, bwPop = 0;

  for (const m of perFloor) {
    populasiAwal += Number(m.populasiAwal) || 0;
    totalMati += Number(m.totalMati) || 0;
    totalPakanPakai += Number(m.totalPakanPakai) || 0;
    totalPakanMasuk += Number(m.totalPakanMasuk) || 0;
    sisaStokPakan += Number(m.sisaStokPakan) || 0;
    sisaAyam += Number(m.sisaAyam) || 0;
    totalPanenJarangEkor += Number(m.totalPanenJarangEkor) || 0;
    totalPanenJarangKg += Number(m.totalPanenJarangKg) || 0;
    if ((Number(m.maxLoggedUmur) || 1) > maxLoggedUmur) maxLoggedUmur = Number(m.maxLoggedUmur) || 1;
    const flBW = Number(m.latestBW) || 0;
    if (flBW > 0 && m.sisaAyam > 0) {
      bwSum += flBW * m.sisaAyam;
      bwPop += m.sisaAyam;
    }
  }

  const latestBW = bwPop > 0 ? Math.round(bwSum / bwPop) : (Number(perFloor[0]?.latestBW) || 42);
  const deplesiPersen = populasiAwal > 0 ? ((totalMati / populasiAwal) * 100).toFixed(2) : '0.00';
  const estBiomassaKg = (sisaAyam * (latestBW / 1000)) + totalPanenJarangKg;
  const fcr = estBiomassaKg > 0 ? (totalPakanPakai / estBiomassaKg).toFixed(2) : '1.05';
  const umurForIP = Math.max(1, maxLoggedUmur);
  const estIP = parseFloat(fcr) > 0
    ? Math.round(((100 - parseFloat(deplesiPersen)) * (latestBW / 1000)) / (parseFloat(fcr) * umurForIP) * 100)
    : 0;

  const dayRecords = [];
  for (let d = 0; d < MAX_CYCLE_DAYS; d++) {
    let hasLog = false, pakanPakaiKg = 0, pakanMasukKg = 0, sisaPakanKg = 0, daySisaAyam = 0;
    let matiSum = 0, hasMati = false, dayBwSum = 0, dayBwWeight = 0, dayBwSimpleSum = 0, dayBwCnt = 0;
    let jenisPakan = perFloor[0]?.dayRecords[d]?.jenisPakan || getDefaultFeedForAge(d + 1);
    const tanggal = perFloor[0]?.dayRecords[d]?.tanggal || '';

    for (const m of perFloor) {
      const r = m.dayRecords[d];
      if (!r) continue;
      sisaPakanKg += Number(r.sisaPakanKg) || 0;
      daySisaAyam += Number(r.sisaAyam) || 0;
      if (r.hasLog) {
        hasLog = true;
        pakanPakaiKg += Number(r.pakanPakaiKg) || 0;
        pakanMasukKg += Number(r.pakanMasukKg) || 0;
        if (r.jenisPakan) jenisPakan = r.jenisPakan;
        if (r.mati !== '-') { matiSum += Number(r.mati) || 0; hasMati = true; }
        if (r.bw !== '-') {
          const bwVal = Number(r.bw) || 0;
          dayBwSimpleSum += bwVal;
          dayBwCnt++;
          if (r.sisaAyam > 0) {
            dayBwSum += bwVal * r.sisaAyam;
            dayBwWeight += r.sisaAyam;
          }
        }
      }
    }

    const fi = (hasLog && daySisaAyam > 0) ? ((pakanPakaiKg * 1000) / daySisaAyam).toFixed(1) : '-';
    const bw = dayBwCnt > 0 ? Math.round(dayBwWeight > 0 ? (dayBwSum / dayBwWeight) : (dayBwSimpleSum / dayBwCnt)) : '-';

    dayRecords.push({
      umur: d + 1,
      tanggal,
      hasLog,
      log: null,
      jenisPakan,
      pakanPakaiKg,
      pakanMasukKg,
      sisaPakanKg,
      fi,
      bw,
      mati: hasLog ? (hasMati ? matiSum : 0) : '-',
      sisaAyam: daySisaAyam,
      catatan: ''
    });
  }

  return {
    populasiAwal,
    totalMati,
    totalPakanPakai,
    totalPakanMasuk,
    sisaStokPakan,
    sisaAyam,
    latestBW,
    deplesiPersen,
    fcr,
    estIP,
    maxLoggedUmur,
    totalPanenJarangEkor,
    totalPanenJarangKg,
    dayRecords
  };
}

function renderRekapTable() {
  const tbody = document.getElementById('rekapTableBody');
  const tfoot = document.getElementById('rekapTableFoot');
  const matrixContainer = document.getElementById('rekap4WeekMatrix');
  const rFlokInfo = document.getElementById('rekapFlokInfo');
  const rekapStdTitle = document.getElementById('rekapStdTitle');
  const rekapStdTargetText = document.getElementById('rekapStdTargetText');
  const rekapStdActualBadge = document.getElementById('rekapStdActualBadge');

  if (!tbody) return;

  if (!activeFlok) {
    if (rFlokInfo) rFlokInfo.innerText = 'Kandang Bersih (Belum Ada Flok Aktif)';
    if (matrixContainer) {
      matrixContainer.innerHTML = `
        <div class="col-span-2 sm:col-span-4 p-4 rounded-xl border border-dashed border-slate-300 bg-slate-50 text-center space-y-1">
          <p class="text-xs font-bold text-slate-700">Belum Ada Target Standar</p>
          <p class="text-[11px] text-slate-400">Target standar mingguan (Std BW & Std FCR) akan otomatis muncul di sini setelah Anda melakukan Chick-in DOC.</p>
        </div>
      `;
    }
    if (rekapStdTitle) rekapStdTitle.innerText = 'Kandang Bersih (Belum Ada Flok)';
    if (rekapStdTargetText) rekapStdTargetText.innerText = 'Lakukan Chick-in flok baru untuk mengatur target 4 minggu.';
    if (rekapStdActualBadge) rekapStdActualBadge.classList.add('hidden');

    tbody.innerHTML = `
      <tr>
        <td colspan="10" class="py-10 text-center text-slate-500">
          <div class="max-w-xs mx-auto space-y-2.5">
            <div class="text-3xl">🐣</div>
            <div class="font-bold text-slate-700 text-xs sm:text-sm">Belum Ada Flok Berjalan</div>
            <p class="text-[11px] text-slate-400">Data rekapitulasi 10 kolom masih kosong. Silakan mulai siklus pemeliharaan baru dari Hari ke-1 DOC.</p>
            <button onclick="openModalChickin()" class="inline-flex items-center gap-1.5 px-3.5 py-2 bg-emerald-700 hover:bg-emerald-800 text-white font-bold text-xs rounded-xl shadow-xs transition-colors">
              <span>🐣</span> Mulai Chick-in Flok Baru
            </button>
          </div>
        </td>
      </tr>
    `;
    if (tfoot) tfoot.innerHTML = '';
    return;
  }

  if (rekapStdActualBadge) rekapStdActualBadge.classList.remove('hidden');

  const metrics = getActiveRekapMetrics();
  const dayRecords = metrics.dayRecords;

  const startDay = ((currentWeekTab - 1) * 7) + 1;
  const endDay = currentWeekTab * 7;

  // 1. Render Matriks 4 Minggu Standar vs Realisasi di Bagian Atas Rekap
  if (matrixContainer && activeFlok) {
    const stdData = activeFlok.standar_mingguan || {
      m1: { umur: 7, std_bw_gram: 185, std_fcr: 0.90 },
      m2: { umur: 14, std_bw_gram: 475, std_fcr: 1.18 },
      m3: { umur: 21, std_bw_gram: 1020, std_fcr: 1.38 },
      m4: { umur: 28, std_bw_gram: 1650, std_fcr: 1.52 }
    };

    let matrixHtml = '';
    for (let w = 1; w <= 4; w++) {
      const wKey = 'm' + w;
      const targetUmur = w * 7;
      const targetStd = stdData[wKey] || { umur: targetUmur, std_bw_gram: 0, std_fcr: 0 };
      const isActiveTab = currentWeekTab === w;

      // Cari sampling BW minggu w
      const wStart = ((w - 1) * 7) + 1;
      const wEnd = w * 7;
      let wBW = null;
      for (let day = wStart; day <= wEnd; day++) {
        const record = dayRecords[day - 1];
        if (record && record.hasLog && record.bw !== '-') {
          wBW = Number(record.bw);
        }
      }

      let statusBadge = '';
      let diffText = '';
      if (wBW !== null) {
        const diff = wBW - targetStd.std_bw_gram;
        if (diff >= 0) {
          diffText = `+${diff}g`;
          statusBadge = `<span class="bg-emerald-100 text-emerald-800 text-[9px] font-bold px-1.5 py-0.5 rounded-md">🟢 Sesuai Target</span>`;
        } else {
          diffText = `${diff}g`;
          statusBadge = `<span class="bg-amber-100 text-amber-800 text-[9px] font-bold px-1.5 py-0.5 rounded-md">🟡 Di Bawah Target</span>`;
        }
      } else {
        const isPastOrCurrent = metrics.maxLoggedUmur >= wStart;
        statusBadge = isPastOrCurrent 
          ? `<span class="bg-slate-100 text-slate-500 text-[9px] font-medium px-1.5 py-0.5 rounded-md">⏳ Belum Sampling</span>`
          : `<span class="bg-slate-50 text-slate-400 text-[9px] px-1.5 py-0.5 rounded-md">Masa Depan</span>`;
      }

      const cardBorder = isActiveTab 
        ? 'border-2 border-[#3B5166] bg-sky-50/50 shadow-xs' 
        : 'border border-slate-200 bg-slate-50/60 hover:bg-slate-100/70';

      matrixHtml += `
        <div onclick="switchWeek(${w})" class="cursor-pointer p-2.5 rounded-xl ${cardBorder} transition-all space-y-1">
          <div class="flex items-center justify-between">
            <span class="font-bold text-[11px] ${isActiveTab ? 'text-[#3B5166]' : 'text-slate-800'}">M${w} (H-${targetUmur})</span>
            ${statusBadge}
          </div>
          <div class="text-[10px] space-y-0.5">
            <div class="text-slate-500">
              Target Std: <strong class="text-slate-800">${targetStd.std_bw_gram}g</strong> • FCR <strong class="text-slate-800">${Number(targetStd.std_fcr).toFixed(2)}</strong>
            </div>
            <div class="text-slate-700 font-semibold">
              Realisasi: ${wBW ? `<strong class="text-slate-900">${wBW}g</strong> <span class="text-[9px] font-bold ${wBW >= targetStd.std_bw_gram ? 'text-emerald-600' : 'text-amber-600'}">(${diffText})</span>` : '<span class="text-slate-400 font-normal">-</span>'}
            </div>
          </div>
        </div>
      `;
    }
    matrixContainer.innerHTML = matrixHtml;
  }

  let htmlRows = '';
  let sumPakai = 0;
  let sumMasuk = 0;
  let sumMati = 0;
  let fiCount = 0;
  let sumFI = 0;
  let lastBW = '-';
  let lastSisaEkor = metrics.populasiAwal;

  for (let d = startDay; d <= endDay; d++) {
    const r = dayRecords[d - 1];
    if (!r) continue;

    const isCurrentActiveDay = d === currentInputUmur;
    const isCheckpointDay = d === 7 || d === 14 || d === 21 || d === 28;
    const rowClass = isCurrentActiveDay 
      ? 'today-row cursor-pointer' 
      : (isCheckpointDay ? 'bg-amber-50/40 cursor-pointer hover:bg-amber-50/70' : 'cursor-pointer hover:bg-slate-50');

    if (r.hasLog) {
      sumPakai += r.pakanPakaiKg;
      sumMasuk += r.pakanMasukKg;
      sumMati += Number(r.mati) || 0;
      if (r.fi !== '-') {
        sumFI += parseFloat(r.fi);
        fiCount++;
      }
      if (r.bw !== '-') lastBW = r.bw;
    }
    lastSisaEkor = r.sisaAyam;

    const shortDate = formatDateShort(r.tanggal);
    const matiDisplay = r.mati !== '-' && Number(r.mati) > 10
      ? `<span class="text-rose-600 font-bold">${r.mati}</span>`
      : r.mati;

    // Checkpoint badge di kolom Umur
    const umurDisplay = isCheckpointDay
      ? `<strong>${r.umur}</strong> <span class="text-[9px] bg-sky-100 text-sky-800 font-bold px-1 py-0.5 rounded ml-0.5" title="Hari Evaluasi Target Standar Mingguan">🎯 M${d/7}</span>`
      : `<strong>${r.umur}</strong>`;

    // Target Standar di Kolom BW
    let bwDisplay = r.bw;
    if (isCheckpointDay && activeFlok.standar_mingguan) {
      const wKey = 'm' + (d / 7);
      const stdBW = activeFlok.standar_mingguan[wKey]?.std_bw_gram;
      if (stdBW) {
        if (r.bw !== '-') {
          const diff = Number(r.bw) - stdBW;
          const diffColor = diff >= 0 ? 'text-emerald-600' : 'text-amber-600';
          bwDisplay = `<strong>${r.bw}</strong><br><span class="text-[9px] text-slate-400 font-normal">Std ${stdBW}g <span class="${diffColor} font-bold">(${diff >= 0 ? '+' : ''}${diff})</span></span>`;
        } else {
          bwDisplay = `<span class="text-[10px] text-slate-400 italic">Target: ${stdBW}g</span>`;
        }
      }
    }

    htmlRows += `
      <tr class="${rowClass}" onclick="selectUmur(${d}); navigateTo('beranda');" title="Klik untuk edit hari ke-${d}">
        <td>${shortDate}</td>
        <td>${umurDisplay}</td>
        <td>${r.jenisPakan ? r.jenisPakan.split(' ')[0] : '-'}</td>
        <td>${r.pakanPakaiKg > 0 ? r.pakanPakaiKg : '-'}</td>
        <td>${r.pakanMasukKg > 0 ? r.pakanMasukKg : '-'}</td>
        <td>${r.sisaPakanKg.toLocaleString('id-ID')}</td>
        <td>${r.fi}</td>
        <td>${bwDisplay}</td>
        <td>${matiDisplay}</td>
        <td class="font-bold text-slate-900">${r.sisaAyam.toLocaleString('id-ID')}</td>
      </tr>
    `;
  }

  tbody.innerHTML = htmlRows;

  // Render Footer Rekap Mingguan & Row Komparasi Target Standar
  const avgFI = fiCount > 0 ? (sumFI / fiCount).toFixed(1) : '-';
  if (tfoot) {
    let targetRowHtml = '';
    if (currentWeekTab <= 4 && activeFlok.standar_mingguan) {
      const weekKey = 'm' + currentWeekTab;
      const targetUmur = currentWeekTab * 7;
      const defBW = [185, 475, 1020, 1650][currentWeekTab - 1];
      const defFCR = [0.90, 1.18, 1.38, 1.52][currentWeekTab - 1];
      const weekStd = activeFlok.standar_mingguan[weekKey] || { umur: targetUmur, std_bw_gram: defBW, std_fcr: defFCR };

      let actBWVal = lastBW !== '-' ? Number(lastBW) : null;
      let diffSign = '';
      let diffBadge = '';
      if (actBWVal !== null) {
        const diff = actBWVal - weekStd.std_bw_gram;
        diffSign = diff >= 0 ? `+${diff}g` : `${diff}g`;
        diffBadge = diff >= 0
          ? `<span class="text-[9px] font-bold px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-800">🟢 Target Tercapai (${diffSign})</span>`
          : `<span class="text-[9px] font-bold px-1.5 py-0.5 rounded bg-amber-100 text-amber-800">🟡 Di Bawah Target (${diffSign})</span>`;
      } else {
        diffBadge = `<span class="text-[9px] font-medium px-1.5 py-0.5 rounded bg-slate-200 text-slate-600">⏳ Belum Sampling H-${targetUmur}</span>`;
      }

      targetRowHtml = `
        <tr class="bg-sky-50/90 text-slate-800 border-t border-sky-200 font-semibold text-[10px] sm:text-xs">
          <td colspan="3" class="text-left px-2 font-bold text-sky-900">🎯 Target Standar M${currentWeekTab} (H-${targetUmur}):</td>
          <td colspan="3" class="text-left text-slate-600">
            Target FCR: <strong class="text-slate-900">${Number(weekStd.std_fcr).toFixed(2)}</strong> 
            (Aktual Flok: <strong class="text-slate-900">${metrics.fcr}</strong>)
          </td>
          <td>-</td>
          <td class="font-bold text-sky-950">
            Std: ${weekStd.std_bw_gram}g
            ${actBWVal ? `<br><span class="text-[9px] ${actBWVal >= weekStd.std_bw_gram ? 'text-emerald-700' : 'text-amber-700'}">Aktual: ${actBWVal}g</span>` : ''}
          </td>
          <td colspan="2" class="text-center">
            ${diffBadge}
          </td>
        </tr>
      `;
    }

    tfoot.innerHTML = `
      <tr>
        <td colspan="3" class="text-left px-2">Total Minggu ${currentWeekTab}:</td>
        <td>${sumPakai > 0 ? sumPakai.toLocaleString('id-ID') : '-'} Kg</td>
        <td>${sumMasuk > 0 ? sumMasuk.toLocaleString('id-ID') : '-'} Kg</td>
        <td>-</td>
        <td>${avgFI} (avg)</td>
        <td>${lastBW}</td>
        <td class="text-rose-600 font-bold">${sumMati > 0 ? sumMati : '-'}</td>
        <td class="font-bold text-slate-900">${lastSisaEkor.toLocaleString('id-ID')}</td>
      </tr>
      ${targetRowHtml}
    `;
  }

  // Render Banner Komparasi Target Standar vs Aktual Minggu Aktif
  const stdTitle = document.getElementById('rekapStdTitle');
  const stdTargetText = document.getElementById('rekapStdTargetText');
  const stdActualText = document.getElementById('rekapStdActualText');

  if (activeFlok.standar_mingguan && stdTitle && stdTargetText && stdActualText) {
    if (currentWeekTab <= 4) {
      const weekKey = 'm' + currentWeekTab;
      const targetUmur = currentWeekTab * 7;
      const defBW = [185, 475, 1020, 1650][currentWeekTab - 1];
      const defFCR = [0.90, 1.18, 1.38, 1.52][currentWeekTab - 1];
      const weekStd = activeFlok.standar_mingguan[weekKey] || { umur: targetUmur, std_bw_gram: defBW, std_fcr: defFCR };

      stdTitle.innerText = `Target Standar Minggu ${currentWeekTab} (H-${targetUmur})`;
      stdTargetText.innerText = `Target Std: BW ${weekStd.std_bw_gram}g • FCR ${Number(weekStd.std_fcr).toFixed(2)}`;

      // Ambil sampling BW minggu ini, atau sampling terakhir s.d. minggu ini
      let actBW = null;
      if (lastBW !== '-') {
        actBW = Number(lastBW);
      } else {
        const prevLogsWithBW = dayRecords.slice(0, endDay).filter(r => r.hasLog && r.bw !== '-');
        if (prevLogsWithBW.length > 0) {
          actBW = Number(prevLogsWithBW[prevLogsWithBW.length - 1].bw);
        }
      }

      if (actBW) {
        const diffBW = actBW - Number(weekStd.std_bw_gram);
        const diffFormatted = diffBW >= 0 ? `+${diffBW}g 🟢` : `${diffBW}g 🟡`;
        stdActualText.innerHTML = `Aktual: Sampling BW <strong>${actBW}g</strong> (${diffFormatted}) • FCR <strong>${metrics.fcr}</strong>`;
      } else {
        stdActualText.innerHTML = `Aktual: Belum sampling BW • FCR <strong>${metrics.fcr}</strong>`;
      }
    } else {
      stdTitle.innerText = `Target Standar Minggu ${currentWeekTab} (H-${currentWeekTab * 7} / Panen)`;
      stdTargetText.innerText = `Target Panen / Akhir Siklus`;
      stdActualText.innerHTML = `Aktual: BW <strong>${metrics.latestBW}g</strong> • FCR <strong>${metrics.fcr}</strong>`;
    }
  }
}

// ================= PRINT & PDF AUDIT RECORD WORKFLOW (OPSI C) =================
async function openModalPrintChoice() {
  if (!activeFlok) {
    showToast('⚠️ Belum ada flok aktif untuk dicetak. Lakukan Chick-in terlebih dahulu!');
    return;
  }
  const modal = document.getElementById('modalPrintChoice');
  const title = document.getElementById('printChoiceCurrentTitle');
  const desc = document.getElementById('printChoiceCurrentDesc');
  if (title) title.innerText = `Cetak Minggu Ini Saja (M${currentWeekTab})`;
  const startDay = ((currentWeekTab - 1) * 7) + 1;
  const endDay = currentWeekTab * 7;
  if (desc) desc.innerText = `Tabel audit Hari ke-${startDay} s.d. ${endDay} + target standar. Pas rapi di 1 lembar A4.`;
  if (modal) modal.classList.remove('hidden');
}

function closeModalPrintChoice() {
  const modal = document.getElementById('modalPrintChoice');
  if (modal) modal.classList.add('hidden');
}

async function populatePrintHeader(cakupanText) {
  const owner = (currentOwner && currentOwner.nama) ? currentOwner : await FlokioDB.getSetting('owner_account');
  const ownerName = owner ? owner.nama : 'Indra (Owner)';

  let kandangName = 'Kandang 01';
  if (activeKandangId) {
    const k = await FlokioDB.getKandang(activeKandangId);
    if (k && k.nama) kandangName = k.nama;
  }

  const metaOwner = document.getElementById('printMetaOwner');
  const metaKandang = document.getElementById('printMetaKandang');
  const metaFlok = document.getElementById('printMetaFlok');
  const metaDOC = document.getElementById('printMetaDOC');
  const metaPopulasi = document.getElementById('printMetaPopulasi');
  const metaCakupan = document.getElementById('printMetaCakupan');
  const metaTime = document.getElementById('printMetaPrintTime');
  const signAK = document.getElementById('printSignAKName');
  const signOwner = document.getElementById('printSignOwnerName');

  const numFloors = Math.max(1, Number(activeKandangObj?.jumlah_lantai) || 1);
  const isCombinedPrint = activeFloor === 'all' && kandangFloorFloks.length > 1 && !(currentRole === 'owner' && selectedHistoryFlokId);
  const floorPrintLabel = numFloors > 1
    ? (isCombinedPrint ? ` (Gabungan ${kandangFloorFloks.length} Lantai)` : ` (Lantai ${Number(activeFlok?.lantai) || Number(activeFloor) || 1})`)
    : '';
  const mHeader = activeFlok ? getActiveRekapMetrics() : null;

  if (metaOwner) metaOwner.innerText = ownerName;
  if (metaKandang) metaKandang.innerText = `${kandangName}${floorPrintLabel}`;
  if (metaFlok) metaFlok.innerText = activeFlok ? (activeFlok.nama_flok || `Flok #${activeFlok.nomor_flok || activeFlok.id}`) : '-';
  if (metaDOC) metaDOC.innerText = activeFlok ? formatIndoDate(activeFlok.tanggal_chickin) : '-';
  if (metaPopulasi) metaPopulasi.innerText = mHeader ? `${Number(mHeader.populasiAwal).toLocaleString('id-ID')} Ekor` : '-';
  if (metaCakupan) metaCakupan.innerText = cakupanText;

  const now = new Date();
  const dateStr = now.toLocaleDateString('id-ID', { day: '2-digit', month: 'short', year: 'numeric' });
  const timeStr = now.toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' });
  if (metaTime) metaTime.innerText = `Dicetak: ${dateStr} • ${timeStr}`;

  // Nama anak kandang penanggung jawab di tanda tangan (terisolasi per owner)
  try {
    const myAK = await getOwnerAnakKandangList();
    const assignedAK = (myAK || []).find(a => a.kandang_id === activeKandangId);
    if (signAK) {
      signAK.innerText = assignedAK ? `( ${assignedAK.nama} )` : '( .................................................. )';
    }
  } catch (_) {
    if (signAK) signAK.innerText = '( .................................................. )';
  }
  if (signOwner) {
    signOwner.innerText = `( ${ownerName} )`;
  }
}

function generatePrintAllContent() {
  const container = document.getElementById('rekapPrintAllContainer');
  if (!container || !activeFlok) return;

  const metrics = getActiveRekapMetrics();
  const dayRecords = metrics.dayRecords;

  const maxWeeksPrint = (metrics.maxLoggedUmur > 35) ? MAX_CYCLE_WEEKS : 5;
  let allWeeksHtml = '';

  for (let w = 1; w <= maxWeeksPrint; w++) {
    const startDay = ((w - 1) * 7) + 1;
    const endDay = w * 7;

    let rowsHtml = '';
    let sumPakai = 0;
    let sumMasuk = 0;
    let sumMati = 0;
    let fiCount = 0;
    let sumFI = 0;
    let lastBW = '-';
    let lastSisaEkor = metrics.populasiAwal;

    for (let d = startDay; d <= endDay; d++) {
      const r = dayRecords[d - 1];
      if (!r) continue;

      if (r.hasLog) {
        sumPakai += r.pakanPakaiKg;
        sumMasuk += r.pakanMasukKg;
        sumMati += Number(r.mati) || 0;
        if (r.fi !== '-') {
          sumFI += parseFloat(r.fi);
          fiCount++;
        }
        if (r.bw !== '-') lastBW = r.bw;
      }
      lastSisaEkor = r.sisaAyam;

      const shortDate = formatDateShort(r.tanggal);
      const isCheckpointDay = d === 7 || d === 14 || d === 21 || d === 28;

      let bwDisplay = r.bw;
      if (isCheckpointDay && activeFlok.standar_mingguan) {
        const wKey = 'm' + (d / 7);
        const stdBW = activeFlok.standar_mingguan[wKey]?.std_bw_gram;
        if (stdBW) {
          if (r.bw !== '-') {
            const diff = Number(r.bw) - stdBW;
            bwDisplay = `<strong>${r.bw}</strong> (Std ${stdBW}g)`;
          } else {
            bwDisplay = `<span style="color:#64748b; font-style:italic;">Std: ${stdBW}g</span>`;
          }
        }
      }

      rowsHtml += `
        <tr>
          <td>${shortDate}</td>
          <td><strong>${r.umur}</strong>${isCheckpointDay ? ` <span style="font-weight:bold; font-size:7pt;">🎯 M${d/7}</span>` : ''}</td>
          <td>${r.jenisPakan ? r.jenisPakan.split(' ')[0] : '-'}</td>
          <td>${r.pakanPakaiKg > 0 ? r.pakanPakaiKg : '-'}</td>
          <td>${r.pakanMasukKg > 0 ? r.pakanMasukKg : '-'}</td>
          <td>${r.sisaPakanKg.toLocaleString('id-ID')}</td>
          <td>${r.fi}</td>
          <td>${bwDisplay}</td>
          <td style="${r.mati !== '-' && Number(r.mati) > 10 ? 'color:#b91c1c; font-weight:bold;' : ''}">${r.mati}</td>
          <td style="font-weight:bold;">${r.sisaAyam.toLocaleString('id-ID')}</td>
        </tr>
      `;
    }

    const avgFI = fiCount > 0 ? (sumFI / fiCount).toFixed(1) : '-';

    // Target Standar Row
    let targetRowHtml = '';
    if (w <= 4 && activeFlok.standar_mingguan) {
      const weekKey = 'm' + w;
      const targetUmur = w * 7;
      const defBW = [185, 475, 1020, 1650][w - 1];
      const defFCR = [0.90, 1.18, 1.38, 1.52][w - 1];
      const weekStd = activeFlok.standar_mingguan[weekKey] || { umur: targetUmur, std_bw_gram: defBW, std_fcr: defFCR };
      let actBWVal = lastBW !== '-' ? Number(lastBW) : null;
      let diffSign = '';
      if (actBWVal !== null) {
        const diff = actBWVal - weekStd.std_bw_gram;
        diffSign = diff >= 0 ? `+${diff}g` : `${diff}g`;
      }

      targetRowHtml = `
        <tr style="background-color:#f0f9ff; font-weight:600; font-size:7.5pt;">
          <td colspan="3" style="text-align:left; padding-left:6px; font-weight:bold;">🎯 Target Std M${w} (H-${targetUmur}):</td>
          <td colspan="3" style="text-align:left; color:#334155;">
            Std FCR: <strong>${Number(weekStd.std_fcr).toFixed(2)}</strong> (Aktual: <strong>${metrics.fcr}</strong>)
          </td>
          <td>-</td>
          <td style="font-weight:bold;">
            Std: ${weekStd.std_bw_gram}g
            ${actBWVal ? `<br><span>Aktual: ${actBWVal}g (${diffSign})</span>` : ''}
          </td>
          <td colspan="2" style="text-align:center;">
            ${actBWVal !== null ? (actBWVal >= weekStd.std_bw_gram ? '🟢 Target Tercapai' : '🟡 Di Bawah Target') : '⏳ Belum Sampling'}
          </td>
        </tr>
      `;
    }

    allWeeksHtml += `
      <div class="print-week-block">
        <div style="background-color:#e2e8f0; border:1px solid #334155; border-bottom:none; padding:4px 8px; font-weight:bold; font-size:8pt; display:flex; justify-content:space-between;">
          <span>📋 MINGGU ${w} (HARI KE-${startDay} s.d. ${endDay})</span>
          <span>Target Evaluasi H-${w * 7}</span>
        </div>
        <table class="ledger-table print-ledger-table">
          <thead>
            <tr>
              <th>Tgl</th>
              <th>Umur</th>
              <th>Jenis</th>
              <th>Pakai (Kg)</th>
              <th>Masuk (Kg)</th>
              <th>Sisa Pakan</th>
              <th>FI (g/ek)</th>
              <th>BW (g)</th>
              <th>Mati</th>
              <th>Sisa Ekor</th>
            </tr>
          </thead>
          <tbody>
            ${rowsHtml}
          </tbody>
          <tfoot>
            <tr>
              <td colspan="3" style="text-align:left; padding-left:6px; font-weight:bold;">Total Minggu ${w}:</td>
              <td style="font-weight:bold;">${sumPakai > 0 ? sumPakai.toLocaleString('id-ID') : '-'} Kg</td>
              <td style="font-weight:bold;">${sumMasuk > 0 ? sumMasuk.toLocaleString('id-ID') : '-'} Kg</td>
              <td>-</td>
              <td>${avgFI} (avg)</td>
              <td>${lastBW}</td>
              <td style="color:#b91c1c; font-weight:bold;">${sumMati > 0 ? sumMati : '-'}</td>
              <td style="font-weight:bold;">${lastSisaEkor.toLocaleString('id-ID')}</td>
            </tr>
            ${targetRowHtml}
          </tfoot>
        </table>
      </div>
    `;
  }

  // Ringkasan Akumulatif Siklus Berjalan
  const summaryBoxHtml = `
    <div class="print-summary-box" style="border:2px solid #1e293b; background-color:#f8fafc; padding:10px; margin-top:14px; border-radius:6px; font-size:8pt;">
      <div style="font-weight:bold; text-align:center; text-transform:uppercase; border-bottom:1px solid #cbd5e1; padding-bottom:4px; margin-bottom:8px; font-size:9pt; letter-spacing:0.5px;">
        RINGKASAN AKUMULATIF PERFORMA FLOK (SIKLUS BERJALAN)
      </div>
      <div style="display:grid; grid-template-columns:repeat(4, 1fr); gap:8px; text-align:center;">
        <div style="background:#fff; border:1px solid #cbd5e1; padding:6px; border-radius:4px;">
          <span style="display:block; color:#64748b; font-size:7pt;">Populasi Awal</span>
          <strong style="font-size:9pt; color:#0f172a;">${metrics.populasiAwal.toLocaleString('id-ID')} Ekor</strong>
        </div>
        <div style="background:#fff; border:1px solid #cbd5e1; padding:6px; border-radius:4px;">
          <span style="display:block; color:#64748b; font-size:7pt;">Sisa Ayam Hidup</span>
          <strong style="font-size:9pt; color:#0f172a;">${metrics.sisaAyam.toLocaleString('id-ID')} Ekor</strong>
        </div>
        <div style="background:#fff; border:1px solid #cbd5e1; padding:6px; border-radius:4px;">
          <span style="display:block; color:#64748b; font-size:7pt;">Total Mati / Deplesi</span>
          <strong style="font-size:9pt; color:#b91c1c;">${metrics.totalMati} Ekor (${metrics.deplesiPersen}%)</strong>
        </div>
        <div style="background:#fff; border:1px solid #cbd5e1; padding:6px; border-radius:4px;">
          <span style="display:block; color:#64748b; font-size:7pt;">Total Pakan Terpakai</span>
          <strong style="font-size:9pt; color:#0f172a;">${metrics.totalPakanPakai.toLocaleString('id-ID')} Kg</strong>
        </div>
        <div style="background:#fff; border:1px solid #cbd5e1; padding:6px; border-radius:4px;">
          <span style="display:block; color:#64748b; font-size:7pt;">Total Pakan Masuk</span>
          <strong style="font-size:9pt; color:#0f172a;">${metrics.totalPakanMasuk.toLocaleString('id-ID')} Kg</strong>
        </div>
        <div style="background:#fff; border:1px solid #cbd5e1; padding:6px; border-radius:4px;">
          <span style="display:block; color:#64748b; font-size:7pt;">Sisa Stok Pakan</span>
          <strong style="font-size:9pt; color:#0f172a;">${metrics.sisaStokPakan.toLocaleString('id-ID')} Kg</strong>
        </div>
        <div style="background:#fff; border:1px solid #cbd5e1; padding:6px; border-radius:4px;">
          <span style="display:block; color:#64748b; font-size:7pt;">Bobot Sampling (BW)</span>
          <strong style="font-size:9pt; color:#0f172a;">${metrics.latestBW} gram</strong>
        </div>
        <div style="background:#fff; border:1px solid #cbd5e1; padding:6px; border-radius:4px;">
          <span style="display:block; color:#64748b; font-size:7pt;">FCR Sementara</span>
          <strong style="font-size:9pt; color:#0f172a;">${metrics.fcr}</strong>
        </div>
      </div>
    </div>
  `;

  container.innerHTML = allWeeksHtml + summaryBoxHtml;
}

async function executePrint(scope) {
  closeModalPrintChoice();

  if (!activeFlok) {
    showToast('⚠️ Belum ada flok aktif untuk dicetak.');
    return;
  }

  if (scope === 'current') {
    const startDay = ((currentWeekTab - 1) * 7) + 1;
    const endDay = currentWeekTab * 7;
    await populatePrintHeader(`Minggu ke-${currentWeekTab} (Hari ke-${startDay} s.d. ${endDay})`);
    document.body.setAttribute('data-print-mode', 'current');
  } else {
    const mPreview = getActiveRekapMetrics();
    const maxD = mPreview.maxLoggedUmur > 35 ? 42 : 35;
    const maxW = mPreview.maxLoggedUmur > 35 ? 6 : 5;
    await populatePrintHeader(`Seluruh Siklus (Minggu 1 s.d. ${maxW} / Hari 1 s.d. ${maxD})`);
    generatePrintAllContent();
    document.body.setAttribute('data-print-mode', 'all');
  }

  // Berikan jeda sejenak untuk rendering layout A4 sebelum browser print preview muncul
  setTimeout(() => {
    window.print();
  }, 200);
}

// Reset data-print-mode setelah dialog print ditutup
window.addEventListener('afterprint', () => {
  document.body.removeAttribute('data-print-mode');
});

// Fallback jika browser tertentu tidak mendukung event afterprint
window.addEventListener('focus', () => {
  if (document.body.hasAttribute('data-print-mode')) {
    setTimeout(() => {
      document.body.removeAttribute('data-print-mode');
    }, 500);
  }
});

// ================= WHATSAPP REPORT GENERATOR =================
async function previewWA() {
  if (!activeFlok) return;

  const metrics = computeFlokMetrics(activeFlok, dailyLogs);
  const log = dailyLogs.find(l => l.umur_hari === currentInputUmur);

  const mati = log ? log.kematian_ekor : (document.getElementById('inputMati')?.value || 0);
  const pakanVal = log ? log.pakan_pakai_kg : (parseFloat(document.getElementById('inputPakan')?.value) || 0);
  const pakanKg = pakanUnit === 'sak' ? pakanVal * 50 : pakanVal;
  const jenis = log ? log.pakan_jenis : (document.getElementById('inputJenisPakan')?.value || 'B11A');
  const fi = log ? ((pakanKg * 1000) / metrics.sisaAyam).toFixed(1) : (document.getElementById('dispFI')?.innerText || '-');
  const catatan = log ? log.catatan : (document.getElementById('inputCatatanHarian')?.value || 'Aman terkendali.');
  const tglStr = formatIndoDate(log ? log.tanggal : addDaysToDateStr(activeFlok.tanggal_chickin, currentInputUmur - 1));

  const kandangObj = activeKandangId ? await FlokioDB.getKandang(activeKandangId) : null;
  const kandangName = kandangObj ? kandangObj.nama : 'Kandang';
  const ownerName = (currentOwner && currentOwner.nama) ? currentOwner.nama : 'Owner';

  const txt =
`*LAPORAN HARIAN RECORDING BROILER — FLOKIO*
Kandang     : ${kandangName} (Flok #${activeFlok.nomor_flok})
Umur / Tgl  : Hari ke-${currentInputUmur} (${tglStr})
Pelapor     : ${currentRole === 'owner' ? (ownerName + ' (Owner)') : (((currentPenjaga && currentPenjaga.nama) ? currentPenjaga.nama : 'Petugas') + ' (Penjaga)')}
----------------------------------------
• Kematian/Afkir : ${mati} ekor
• Pakan Pakai    : ${pakanKg} kg (${jenis})
• Feed Intake    : ${fi} g/ekor
• Sisa Ayam Hidup: ${metrics.sisaAyam.toLocaleString('id-ID')} ekor
• Sisa Stok Pakan: ${metrics.sisaStokPakan.toLocaleString('id-ID')} kg
• Deplesi Flok   : ${metrics.deplesiPersen}%
• Catatan Kondisi: "${catatan}"
----------------------------------------
_Flokio Smart Broiler Ledger_`;

  lastHarvestReportText = txt;
  const pre = document.getElementById('textWAPreview');
  if (pre) pre.innerText = txt;
  document.getElementById('modalWA').classList.remove('hidden');
}

function closeModalWA() {
  document.getElementById('modalWA').classList.add('hidden');
}

function copyWA() {
  const txt = document.getElementById('textWAPreview').innerText;
  navigator.clipboard.writeText(txt);
  showToast('Teks Laporan WhatsApp Berhasil Disalin!');
  closeModalWA();
}

// ================= PRESET STANDAR MINGGUAN =================
function applyPresetStd(preset) {
  if (preset === 'cobb') {
    if (document.getElementById('inputStdBW_M1')) document.getElementById('inputStdBW_M1').value = 185;
    if (document.getElementById('inputStdFCR_M1')) document.getElementById('inputStdFCR_M1').value = '0.90';
    if (document.getElementById('inputStdBW_M2')) document.getElementById('inputStdBW_M2').value = 475;
    if (document.getElementById('inputStdFCR_M2')) document.getElementById('inputStdFCR_M2').value = '1.18';
    if (document.getElementById('inputStdBW_M3')) document.getElementById('inputStdBW_M3').value = 1020;
    if (document.getElementById('inputStdFCR_M3')) document.getElementById('inputStdFCR_M3').value = '1.38';
    if (document.getElementById('inputStdBW_M4')) document.getElementById('inputStdBW_M4').value = 1650;
    if (document.getElementById('inputStdFCR_M4')) document.getElementById('inputStdFCR_M4').value = '1.52';
  } else if (preset === 'ross') {
    if (document.getElementById('inputStdBW_M1')) document.getElementById('inputStdBW_M1').value = 195;
    if (document.getElementById('inputStdFCR_M1')) document.getElementById('inputStdFCR_M1').value = '0.88';
    if (document.getElementById('inputStdBW_M2')) document.getElementById('inputStdBW_M2').value = 490;
    if (document.getElementById('inputStdFCR_M2')) document.getElementById('inputStdFCR_M2').value = '1.15';
    if (document.getElementById('inputStdBW_M3')) document.getElementById('inputStdBW_M3').value = 1050;
    if (document.getElementById('inputStdFCR_M3')) document.getElementById('inputStdFCR_M3').value = '1.35';
    if (document.getElementById('inputStdBW_M4')) document.getElementById('inputStdBW_M4').value = 1700;
    if (document.getElementById('inputStdFCR_M4')) document.getElementById('inputStdFCR_M4').value = '1.49';
  }
}

function applyPresetStdToEdit(preset) {
  if (preset === 'cobb') {
    if (document.getElementById('editStdBW_M1')) document.getElementById('editStdBW_M1').value = 185;
    if (document.getElementById('editStdFCR_M1')) document.getElementById('editStdFCR_M1').value = '0.90';
    if (document.getElementById('editStdBW_M2')) document.getElementById('editStdBW_M2').value = 475;
    if (document.getElementById('editStdFCR_M2')) document.getElementById('editStdFCR_M2').value = '1.18';
    if (document.getElementById('editStdBW_M3')) document.getElementById('editStdBW_M3').value = 1020;
    if (document.getElementById('editStdFCR_M3')) document.getElementById('editStdFCR_M3').value = '1.38';
    if (document.getElementById('editStdBW_M4')) document.getElementById('editStdBW_M4').value = 1650;
    if (document.getElementById('editStdFCR_M4')) document.getElementById('editStdFCR_M4').value = '1.52';
  } else if (preset === 'ross') {
    if (document.getElementById('editStdBW_M1')) document.getElementById('editStdBW_M1').value = 195;
    if (document.getElementById('editStdFCR_M1')) document.getElementById('editStdFCR_M1').value = '0.88';
    if (document.getElementById('editStdBW_M2')) document.getElementById('editStdBW_M2').value = 490;
    if (document.getElementById('editStdFCR_M2')) document.getElementById('editStdFCR_M2').value = '1.15';
    if (document.getElementById('editStdBW_M3')) document.getElementById('editStdBW_M3').value = 1050;
    if (document.getElementById('editStdFCR_M3')) document.getElementById('editStdFCR_M3').value = '1.35';
    if (document.getElementById('editStdBW_M4')) document.getElementById('editStdBW_M4').value = 1700;
    if (document.getElementById('editStdFCR_M4')) document.getElementById('editStdFCR_M4').value = '1.49';
  }
}

// ================= MODAL EDIT TARGET STANDAR =================
function openModalEditStandar() {
  if (!activeFlok) {
    if (confirm('⚠️ Belum Ada Flok Aktif!\n\nTarget Standar Mingguan (Bobot Standar & FCR Standar Minggu 1 - 4) ditentukan dan dikunci saat Anda memulai Chick-in Flok.\n\nApakah Anda ingin membuka formulir Chick-in Flok Baru sekarang?')) {
      openModalChickin();
    }
    return;
  }
  const std = activeFlok.standar_mingguan || {
    m1: { umur: 7, std_bw_gram: 185, std_fcr: 0.90 },
    m2: { umur: 14, std_bw_gram: 475, std_fcr: 1.18 },
    m3: { umur: 21, std_bw_gram: 1020, std_fcr: 1.38 },
    m4: { umur: 28, std_bw_gram: 1650, std_fcr: 1.52 }
  };

  if (document.getElementById('editStdBW_M1')) document.getElementById('editStdBW_M1').value = std.m1?.std_bw_gram || 185;
  if (document.getElementById('editStdFCR_M1')) document.getElementById('editStdFCR_M1').value = Number(std.m1?.std_fcr || 0.90).toFixed(2);
  if (document.getElementById('editStdBW_M2')) document.getElementById('editStdBW_M2').value = std.m2?.std_bw_gram || 475;
  if (document.getElementById('editStdFCR_M2')) document.getElementById('editStdFCR_M2').value = Number(std.m2?.std_fcr || 1.18).toFixed(2);
  if (document.getElementById('editStdBW_M3')) document.getElementById('editStdBW_M3').value = std.m3?.std_bw_gram || 1020;
  if (document.getElementById('editStdFCR_M3')) document.getElementById('editStdFCR_M3').value = Number(std.m3?.std_fcr || 1.38).toFixed(2);
  if (document.getElementById('editStdBW_M4')) document.getElementById('editStdBW_M4').value = std.m4?.std_bw_gram || 1650;
  if (document.getElementById('editStdFCR_M4')) document.getElementById('editStdFCR_M4').value = Number(std.m4?.std_fcr || 1.52).toFixed(2);

  const modal = document.getElementById('modalEditStandar');
  if (modal) modal.classList.remove('hidden');
}

function closeModalEditStandar() {
  const modal = document.getElementById('modalEditStandar');
  if (modal) modal.classList.add('hidden');
}

async function saveEditedStandar() {
  if (!activeFlok) return;

  const m1BW = parseFloat(document.getElementById('editStdBW_M1')?.value) || 185;
  const m1FCR = parseFloat(document.getElementById('editStdFCR_M1')?.value) || 0.90;
  const m2BW = parseFloat(document.getElementById('editStdBW_M2')?.value) || 475;
  const m2FCR = parseFloat(document.getElementById('editStdFCR_M2')?.value) || 1.18;
  const m3BW = parseFloat(document.getElementById('editStdBW_M3')?.value) || 1020;
  const m3FCR = parseFloat(document.getElementById('editStdFCR_M3')?.value) || 1.38;
  const m4BW = parseFloat(document.getElementById('editStdBW_M4')?.value) || 1650;
  const m4FCR = parseFloat(document.getElementById('editStdFCR_M4')?.value) || 1.52;

  activeFlok.standar_mingguan = {
    m1: { umur: 7, std_bw_gram: m1BW, std_fcr: m1FCR },
    m2: { umur: 14, std_bw_gram: m2BW, std_fcr: m2FCR },
    m3: { umur: 21, std_bw_gram: m3BW, std_fcr: m3FCR },
    m4: { umur: 28, std_bw_gram: m4BW, std_fcr: m4FCR }
  };

  try {
    await FlokioDB.saveFlok(activeFlok);
  } catch (err) {
    console.error('Gagal update standar mingguan:', err);
  }

  closeModalEditStandar();
  renderRekapTable();
  showToast('🎯 Target Standar 4 Minggu Berhasil Diperbarui!');
}

// ================= MODAL CHICK-IN FLOK BARU (SUPPORT MULTI-LANTAI) =================
function recalcChickinMultiFloorTotal() {
  const numFloors = Math.max(1, Number(activeKandangObj?.jumlah_lantai) || 1);
  let sum = 0;
  for (let fl = 1; fl <= numFloors; fl++) {
    sum += parseInt(document.getElementById(`inputChickinPopFloor_${fl}`)?.value) || 0;
  }
  const lbl = document.getElementById('chickinMultiFloorTotalLabel');
  if (lbl) lbl.innerText = `Total: ${sum.toLocaleString('id-ID')} ekor`;
  const singlePop = document.getElementById('inputChickinPopulasi');
  if (singlePop && sum > 0) singlePop.value = sum;
}

async function openModalChickin() {
  if (currentRole !== 'owner') {
    alert('⛔ Akses Ditolak: Hanya akun Owner yang berhak memulai Chick-in flok baru.');
    return;
  }
  if (!activeKandangId) {
    alert('Silakan buat gedung kandang terlebih dahulu di menu Kandang sebelum memulai Chick-in.');
    return;
  }
  let nextNum = 1;
  try {
    const oid = getActiveOwnerId();
    const kandangFloks = (await FlokioDB.getFloksByKandang(activeKandangId, oid)) || [];
    const validFloks = kandangFloks.filter(f => f && f.nomor_flok && f.id !== 'flok_k01_4' && f.owner_id === oid);
    if (validFloks.length > 0) {
      nextNum = Math.max(...validFloks.map(f => Number(f.nomor_flok) || 0)) + 1;
    } else if (activeFlok && activeFlok.nomor_flok && activeFlok.owner_id === oid) {
      nextNum = Number(activeFlok.nomor_flok) + 1;
    }
  } catch (e) {
    nextNum = 1;
  }

  const inputNum = document.getElementById('inputFlokNumber');
  if (inputNum) inputNum.value = nextNum;

  const inputDate = document.getElementById('inputChickinDate');
  if (inputDate) inputDate.value = new Date().toISOString().split('T')[0];

  // Siapkan input populasi per lantai jika kandang punya > 1 lantai
  const numFloors = Math.max(1, Number(activeKandangObj?.jumlah_lantai) || 1);
  const multiBox = document.getElementById('chickinMultiFloorPopBox');
  const multiInputs = document.getElementById('chickinMultiFloorInputs');
  const totalKap = Number(activeKandangObj?.kapasitas) || (numFloors * 5000);

  if (numFloors > 1 && multiBox && multiInputs) {
    const defaultPerFloor = Math.round(totalKap / numFloors);
    let fHtml = '';
    for (let fl = 1; fl <= numFloors; fl++) {
      fHtml += `
        <div>
          <label class="text-[10px] font-bold text-slate-700 block mb-0.5">🧱 Lantai ${fl} (ekor)</label>
          <input type="number" id="inputChickinPopFloor_${fl}" value="${defaultPerFloor}" min="0" step="100" oninput="recalcChickinMultiFloorTotal()" class="w-full bg-white border border-sky-200 rounded-xl px-2.5 py-1.5 font-bold text-slate-800 text-xs">
        </div>
      `;
    }
    multiInputs.innerHTML = fHtml;
    multiBox.classList.remove('hidden');
    recalcChickinMultiFloorTotal();
  } else {
    if (multiBox) multiBox.classList.add('hidden');
    const singlePop = document.getElementById('inputChickinPopulasi');
    if (singlePop) singlePop.value = totalKap;
  }

  applyPresetStd('cobb');

  document.getElementById('modalChickin').classList.remove('hidden');
}

function closeModalChickin() {
  document.getElementById('modalChickin').classList.add('hidden');
}

async function submitChickin() {
  if (currentRole !== 'owner') {
    alert('⛔ Akses Ditolak: Hanya akun Owner yang berhak melakukan Chick-in.');
    return;
  }
  selectedHistoryFlokId = null;
  const flokNum = parseInt(document.getElementById('inputFlokNumber').value) || 1;
  const tglDoc = document.getElementById('inputChickinDate').value || new Date().toISOString().split('T')[0];
  const bwDoc = parseFloat(document.getElementById('inputChickinBobotDOC').value) || 42;
  const stokPakan = parseFloat(document.getElementById('inputChickinStokPakan').value) || 2000;
  const jenisPakan = document.getElementById('inputChickinJenisPakan').value || 'BP-1 (Starter)';
  const strain = document.getElementById('inputChickinStrain').value || 'Cobb 500';

  const m1BW = parseFloat(document.getElementById('inputStdBW_M1')?.value) || 185;
  const m1FCR = parseFloat(document.getElementById('inputStdFCR_M1')?.value) || 0.90;
  const m2BW = parseFloat(document.getElementById('inputStdBW_M2')?.value) || 475;
  const m2FCR = parseFloat(document.getElementById('inputStdFCR_M2')?.value) || 1.18;
  const m3BW = parseFloat(document.getElementById('inputStdBW_M3')?.value) || 1020;
  const m3FCR = parseFloat(document.getElementById('inputStdFCR_M3')?.value) || 1.38;
  const m4BW = parseFloat(document.getElementById('inputStdBW_M4')?.value) || 1650;
  const m4FCR = parseFloat(document.getElementById('inputStdFCR_M4')?.value) || 1.52;

  const stdMingguan = {
    m1: { umur: 7, std_bw_gram: m1BW, std_fcr: m1FCR },
    m2: { umur: 14, std_bw_gram: m2BW, std_fcr: m2FCR },
    m3: { umur: 21, std_bw_gram: m3BW, std_fcr: m3FCR },
    m4: { umur: 28, std_bw_gram: m4BW, std_fcr: m4FCR }
  };

  const numFloors = Math.max(1, Number(activeKandangObj?.jumlah_lantai) || 1);
  const floorPopEntries = [];

  if (numFloors > 1) {
    for (let fl = 1; fl <= numFloors; fl++) {
      const p = parseInt(document.getElementById(`inputChickinPopFloor_${fl}`)?.value) || 0;
      if (p > 0) floorPopEntries.push({ lantai: fl, pop: p });
    }
    if (floorPopEntries.length === 0) {
      alert('Minimal 1 lantai harus memiliki populasi DOC > 0 ekor!');
      return;
    }
  } else {
    const popAwal = parseInt(document.getElementById('inputChickinPopulasi').value) || 5000;
    floorPopEntries.push({ lantai: 1, pop: popAwal });
  }

  try {
    const pakanPerFloor = Math.round(stokPakan / floorPopEntries.length);
    for (const entry of floorPopEntries) {
      const newFlokId = numFloors > 1
        ? `flok_${activeKandangId}_L${entry.lantai}_${flokNum}`
        : `flok_${activeKandangId}_${flokNum}`;

      const newFlok = {
        id: newFlokId,
        kandang_id: activeKandangId,
        owner_id: getActiveOwnerId(),
        lantai: entry.lantai,
        nomor_flok: flokNum,
        tanggal_chickin: tglDoc,
        strain: strain,
        populasi_awal: entry.pop,
        bobot_doc_gram: bwDoc,
        status_siklus: 'berjalan',
        stok_pakan_awal_kg: pakanPerFloor,
        jenis_pakan_awal: jenisPakan,
        standar_mingguan: stdMingguan,
        panen_jarang: [],
        panen_total: null
      };

      await FlokioDB.saveFlok(newFlok);
      await FlokioDB.clearDailyLogsByFlok(newFlokId);
    }

    const kandang = await FlokioDB.getKandang(activeKandangId);
    if (kandang) {
      kandang.status = 'aktif';
      await FlokioDB.saveKandang(kandang);
    }

    activeFloor = numFloors > 1 && currentRole === 'owner' ? 'all' : floorPopEntries[0].lantai;
    currentInputUmur = 1;
    currentWeekTab = 1;
    await reloadAppData();
  } catch (err) {
    console.error('Gagal chickin flok baru:', err);
  }

  closeModalChickin();
  setRole(currentRole);
  if (activeFloor !== 'all') selectUmur(1);
  renderAllViews();
  showToast(numFloors > 1
    ? `Siklus Flok #${flokNum} Berhasil Dimulai untuk ${floorPopEntries.length} Lantai!`
    : `Siklus Flok #${flokNum} Berhasil Dimulai dari Hari ke-1 (DOC)!`);
}

// ================= RESET DATA SIKLUS FLOK (BERSIH DARI AWAL) =================
async function resetSiklusFlokKeAwal() {
  if (currentRole !== 'owner') {
    alert('⛔ Akses Ditolak: Hanya akun Owner yang dapat mereset data siklus flok.');
    return;
  }
  const confirmed = confirm(
    '⚠️ PERINGATAN RESET SIKLUS FLOK!\n\n' +
    'Anda akan menghapus seluruh data siklus flok dan catatan harian di kandang ini.\n' +
    'Database akan dikembalikan ke kondisi BERSIH (0 flok, 0 catatan) sehingga Anda bisa Chick-in dari Flok #1.\n\n' +
    'Catatan: Akun Owner dan Akun Anak Kandang TIDAK AKAN terhapus.\n\n' +
    'Lanjutkan reset data siklus flok?'
  );
  if (!confirmed) return;

  try {
    await FlokioDB.resetAllFlokAndLogs(getActiveOwnerId());
    activeFlok = null;
    dailyLogs = [];
    currentInputUmur = 1;
    currentWeekTab = 1;
    renderAllViews();
    setRole(currentRole);
    selectUmur(1);
    showToast('🧹 Semua data siklus flok berhasil dibersihkan! Silakan mulai Chick-in Flok #1.');
  } catch (err) {
    console.error('Gagal reset flok:', err);
    showToast('❌ Gagal mereset data flok.');
  }
}

// ================= MODAL PANEN & INDEKS PERFORMA (IP) — SUPPORT GABUNGAN 1 KANDANG =================
function openModalPanen() {
  if (currentRole !== 'owner') {
    alert('⛔ Akses Ditolak: Hanya akun Owner yang berhak mencatat Panen.');
    return;
  }
  const numFloors = Math.max(1, Number(activeKandangObj?.jumlah_lantai) || 1);
  const isCombinedMode = numFloors > 1 && kandangFloorFloks.length > 0 && activeFloor === 'all';

  if (!isCombinedMode && !activeFlok) {
    alert('⚠️ Belum Ada Flok Aktif!\n\nPencatatan Panen (IP) hanya dapat dilakukan pada flok yang sedang berjalan.\n\nSilakan mulai siklus pemeliharaan dengan Chick-in Flok terlebih dahulu.');
    return;
  }

  const todayStr = new Date().toISOString().split('T')[0];
  let refUmur = 28;
  let refSisa = 0;
  let refBW = 1500;

  if (isCombinedMode) {
    const c = computeCombinedKandangMetrics();
    refUmur = c.maxUmur || 34;
    refSisa = c.totalSisa;
    refBW = c.avgBWGram || 1500;
  } else {
    const metrics = computeFlokMetrics(activeFlok, dailyLogs);
    refUmur = metrics.maxLoggedUmur || 34;
    refSisa = metrics.sisaAyam;
    refBW = metrics.latestBW || 1500;
  }

  const inJarangTgl = document.getElementById('inputPanenJarangDate');
  if (inJarangTgl) inJarangTgl.value = todayStr;
  const inJarangUmur = document.getElementById('inputPanenJarangUmur');
  if (inJarangUmur) inJarangUmur.value = refUmur;
  const inJarangEkor = document.getElementById('inputPanenJarangEkor');
  if (inJarangEkor) inJarangEkor.value = Math.min(1000, Math.floor(refSisa * 0.3));

  const inTotalTgl = document.getElementById('inputPanenTotalDate');
  if (inTotalTgl) inTotalTgl.value = todayStr;
  const inTotalUmur = document.getElementById('inputPanenTotalUmur');
  if (inTotalUmur) inTotalUmur.value = refUmur;
  const inTotalEkor = document.getElementById('inputPanenTotalEkor');
  if (inTotalEkor) inTotalEkor.value = refSisa;
  const estTotalKg = Math.round(refSisa * (refBW / 1000));
  const inTotalKg = document.getElementById('inputPanenTotalKg');
  if (inTotalKg) inTotalKg.value = estTotalKg;

  setPanenType(isCombinedMode ? 'total' : panenMode);
  recalcPanenJarangAvg();
  recalcPanenTotalAvg();

  document.getElementById('modalPanen').classList.remove('hidden');
}

function closeModalPanen() {
  document.getElementById('modalPanen').classList.add('hidden');
}

function setPanenType(type) {
  panenMode = type;
  const btnJarang = document.getElementById('btnPanenJarang');
  const btnTotal = document.getElementById('btnPanenTotal');
  const formJarang = document.getElementById('formPanenJarang');
  const formTotal = document.getElementById('formPanenTotal');

  if (type === 'jarang') {
    btnJarang.className = 'flex-1 py-2 font-bold rounded-lg bg-white text-slate-800 shadow-xs border border-slate-200';
    btnTotal.className = 'flex-1 py-2 font-medium rounded-lg text-slate-500 hover:text-slate-800';
    formJarang.classList.remove('hidden');
    formTotal.classList.add('hidden');
  } else {
    btnTotal.className = 'flex-1 py-2 font-bold rounded-lg bg-amber-50 text-amber-900 shadow-xs border border-amber-300';
    btnJarang.className = 'flex-1 py-2 font-medium rounded-lg text-slate-500 hover:text-slate-800';
    formTotal.classList.remove('hidden');
    formJarang.classList.add('hidden');
  }
}

function recalcPanenJarangAvg() {
  const ekor = parseFloat(document.getElementById('inputPanenJarangEkor')?.value) || 0;
  const kg = parseFloat(document.getElementById('inputPanenJarangKg')?.value) || 0;
  const avg = ekor > 0 ? (kg / ekor).toFixed(2) : '0.00';
  const disp = document.getElementById('dispPanenJarangAvg');
  if (disp) disp.innerText = `${avg} Kg / ekor`;
}

function recalcPanenTotalAvg() {
  const ekor = parseFloat(document.getElementById('inputPanenTotalEkor')?.value) || 0;
  const kg = parseFloat(document.getElementById('inputPanenTotalKg')?.value) || 0;
  const avg = ekor > 0 ? (kg / ekor).toFixed(2) : '0.00';
  const disp = document.getElementById('dispPanenTotalAvg');
  if (disp) disp.innerText = `${avg} Kg / ekor`;
}

async function submitPanen() {
  if (currentRole !== 'owner') {
    alert('⛔ Akses Ditolak: Hanya akun Owner yang berhak mencatat Panen.');
    return;
  }
  if (!activeFlok) return;

  if (panenMode === 'jarang') {
    const numFloorsJ = Math.max(1, Number(activeKandangObj?.jumlah_lantai) || 1);
    if (numFloorsJ > 1 && activeFloor === 'all') {
      alert('Untuk mencatat Panen Jarang per lantai, silakan pilih tab Lantai 1 / Lantai 2 / Lantai 3 terlebih dahulu.\n\nAtau pilih tab "Panen Total (Tutup Flok)" untuk menutup panen gabungan seluruh lantai.');
      return;
    }
    const tgl = document.getElementById('inputPanenJarangDate').value;
    const umur = parseInt(document.getElementById('inputPanenJarangUmur').value) || 28;
    const ekor = parseInt(document.getElementById('inputPanenJarangEkor').value) || 0;
    const totalKg = parseFloat(document.getElementById('inputPanenJarangKg').value) || 0;

    if (ekor <= 0 || totalKg <= 0) {
      alert('Masukkan jumlah ekor dan total tonase panen dengan benar!');
      return;
    }

    if (!activeFlok.panen_jarang) activeFlok.panen_jarang = [];
    activeFlok.panen_jarang.push({
      tanggal: tgl,
      umur_hari: umur,
      ekor: ekor,
      total_kg: totalKg,
      avg_kg: (totalKg / ekor).toFixed(2),
      waktu_input: new Date().toISOString()
    });

    await FlokioDB.saveFlok(activeFlok);
    closeModalPanen();
    renderAllViews();
    showToast(`Panen Jarang ${ekor.toLocaleString('id-ID')} ekor (${totalKg} kg) berhasil dicatat!`);

  } else {
    const tglTotal = document.getElementById('inputPanenTotalDate').value;
    const umurTotal = parseInt(document.getElementById('inputPanenTotalUmur').value) || 34;
    const ekorTotal = parseInt(document.getElementById('inputPanenTotalEkor').value) || 0;
    const kgTotal = parseFloat(document.getElementById('inputPanenTotalKg').value) || 0;

    if (ekorTotal <= 0 || kgTotal <= 0) {
      alert('Masukkan ekor dan tonase panen total dengan benar!');
      return;
    }

    const numFloors = Math.max(1, Number(activeKandangObj?.jumlah_lantai) || 1);
    const isCombined = numFloors > 1 && kandangFloorFloks.length > 0 && activeFloor === 'all';

    let panenJarangEkor = 0;
    let panenJarangKg = 0;
    let totalPakanKg = 0;
    let populasiAwal = 0;
    let weightedUmur = 0;

    if (isCombined) {
      const c = computeCombinedKandangMetrics();
      panenJarangEkor = c.totalPanenJarangEkor;
      panenJarangKg = c.totalPanenJarangKg;
      totalPakanKg = c.totalPakanKg;
      populasiAwal = c.totalPopAwal;
      for (const fl of kandangFloorFloks) {
        (fl.panen_jarang || []).forEach(pj => {
          weightedUmur += (pj.umur_hari * pj.ekor);
        });
      }
    } else {
      const metrics = computeFlokMetrics(activeFlok, dailyLogs);
      panenJarangEkor = metrics.totalPanenJarangEkor;
      panenJarangKg = metrics.totalPanenJarangKg;
      totalPakanKg = metrics.totalPakanPakai;
      populasiAwal = metrics.populasiAwal;
      (activeFlok.panen_jarang || []).forEach(pj => {
        weightedUmur += (pj.umur_hari * pj.ekor);
      });
    }

    const totalEkorTerpanen = panenJarangEkor + ekorTotal;
    const totalTonaseKg = panenJarangKg + kgTotal;
    const bobotRataRataKg = totalEkorTerpanen > 0 ? (totalTonaseKg / totalEkorTerpanen) : 0;
    const fcrFinal = totalTonaseKg > 0 ? (totalPakanKg / totalTonaseKg) : 1.5;

    const deplesiAkhirPct = populasiAwal > 0 ? (((populasiAwal - totalEkorTerpanen) / populasiAwal) * 100) : 0;
    const livabilityPct = Math.max(0, 100 - deplesiAkhirPct);

    weightedUmur += (umurTotal * ekorTotal);
    const avgUmurPanen = totalEkorTerpanen > 0 ? (weightedUmur / totalEkorTerpanen) : umurTotal;

    // FORMULA RESMI INDEKS PERFORMA (IP):
    let ipOfficial = 0;
    if (fcrFinal > 0 && avgUmurPanen > 0) {
      ipOfficial = Math.round(((livabilityPct * bobotRataRataKg) / (fcrFinal * avgUmurPanen)) * 100);
    }

    let ipBadgeText = 'Standar (Cukup)';
    if (ipOfficial >= 400) {
      ipBadgeText = '🌟 Istimewa / Super Prima';
    } else if (ipOfficial >= 350) {
      ipBadgeText = '🟢 Sangat Baik / Menguntungkan';
    } else if (ipOfficial >= 300) {
      ipBadgeText = '🟡 Standar / Cukup';
    } else {
      ipBadgeText = '🔴 Perlu Evaluasi Manajemen';
    }

    const panenTotalObj = {
      tanggal: tglTotal,
      umur_panen: umurTotal,
      ekor_panen: ekorTotal,
      total_kg: kgTotal,
      populasi_awal: populasiAwal,
      total_ekor_semua: totalEkorTerpanen,
      total_tonase_semua: totalTonaseKg,
      bobot_rata_kg: bobotRataRataKg.toFixed(3),
      total_pakan_kg: totalPakanKg,
      fcr_final: fcrFinal.toFixed(3),
      deplesi_akhir_pct: deplesiAkhirPct.toFixed(2),
      livability_pct: livabilityPct.toFixed(2),
      avg_umur: avgUmurPanen.toFixed(1),
      ip: ipOfficial,
      predikat: ipBadgeText,
      waktu_panen: new Date().toISOString()
    };

    if (isCombined) {
      for (const fl of kandangFloorFloks) {
        fl.panen_total = panenTotalObj;
        fl.status_siklus = 'panen';
        await FlokioDB.saveFlok(fl);
      }
    } else {
      activeFlok.panen_total = panenTotalObj;
      activeFlok.status_siklus = 'panen';
      await FlokioDB.saveFlok(activeFlok);
    }

    // Jika semua lantai di kandang ini sudah selesai panen, set status kandang kosong
    const remainingActive = await FlokioDB.getActiveFloksByKandang(activeKandangId, getActiveOwnerId());
    if (remainingActive.length === 0) {
      const kandang = await FlokioDB.getKandang(activeKandangId);
      if (kandang) {
        kandang.status = 'kosong';
        await FlokioDB.saveKandang(kandang);
      }
    }

    const certLok = activeKandangObj ? getKandangLokasi(activeKandangObj) : '';
    const certPrefix = certLok ? `📍 ${certLok} • ` : '';
    const certLabel = isCombined
      ? `${certPrefix}${activeKandangObj?.nama || 'Kandang 01'} (Gabungan ${kandangFloorFloks.length} Lantai)`
      : `${certPrefix}${activeKandangObj?.nama || 'Kandang 01'}${numFloors > 1 ? ' • Lantai ' + (Number(activeFlok.lantai) || 1) : ''}`;
    panenTotalObj._certTitle = certLabel;
    panenTotalObj._flokNum = activeFlok?.nomor_flok || 1;

    await reloadAppData();
    closeModalPanen();
    renderAllViews();
    setRole(currentRole);

    showHarvestCertificate(panenTotalObj);
  }
}

function showHarvestCertificate(res) {
  const kLabel = res._certTitle || activeKandangObj?.nama || 'Kandang 01';
  const fNum = res._flokNum || activeFlok?.nomor_flok || 1;
  document.getElementById('hasilPanenFlokTitle').innerText = `${kLabel} • Flok #${fNum} (Selesai)`;
  document.getElementById('hasilPanenIPValue').innerText = res.ip;
  document.getElementById('hasilPanenIPBadge').innerText = res.predikat;

  document.getElementById('hasilPanenPopAwal').innerText = `${res.populasi_awal.toLocaleString('id-ID')} Ekor`;
  document.getElementById('hasilPanenTotalEkor').innerText = `${res.total_ekor_semua.toLocaleString('id-ID')} Ekor`;
  document.getElementById('hasilPanenTotalKg').innerText = `${Number(res.total_tonase_semua).toLocaleString('id-ID')} Kg`;
  document.getElementById('hasilPanenAvgBW').innerText = `${res.bobot_rata_kg} Kg / ekor`;
  document.getElementById('hasilPanenDeplesi').innerText = `${res.deplesi_akhir_pct}%`;
  document.getElementById('hasilPanenLivability').innerText = `${res.livability_pct}%`;
  document.getElementById('hasilPanenTotalPakan').innerText = `${Number(res.total_pakan_kg).toLocaleString('id-ID')} Kg (${(res.total_pakan_kg / 50).toFixed(0)} Sak)`;
  document.getElementById('hasilPanenFCR').innerText = res.fcr_final;

  lastHarvestReportText =
`*🏆 SERTIFIKAT HASIL PANEN FLOK BROILER — FLOKIO*
Kandang          : ${kLabel} (Flok #${fNum})
Tanggal Panen    : ${formatIndoDate(res.tanggal)}
------------------------------------------------
• INDEKS PERFORMA (IP) : *${res.ip}* (${res.predikat})
• FCR Final Siklus     : *${res.fcr_final}*
• Bobot Rata-rata      : *${res.bobot_rata_kg} kg/ekor*
• Rata-rata Umur Panen : *${res.avg_umur} hari*
• Daya Hidup (Livability): *${res.livability_pct}%* (Deplesi: ${res.deplesi_akhir_pct}%)
• Total Ekor Terpanen  : *${res.total_ekor_semua.toLocaleString('id-ID')} ekor*
• Total Tonase Panen   : *${Number(res.total_tonase_semua).toLocaleString('id-ID')} kg*
• Total Konsumsi Pakan : *${Number(res.total_pakan_kg).toLocaleString('id-ID')} kg*
------------------------------------------------
_Flokio Smart Broiler Ledger — Kandang Masuk Masa Sanitasi_`;

  document.getElementById('modalHasilPanen').classList.remove('hidden');
}

function closeModalHasilPanen() {
  document.getElementById('modalHasilPanen').classList.add('hidden');
  showToast('Siklus Flok Selesai! Kandang 01 siap untuk masa sanitasi & DOC baru.');
}

function copyHasilPanenWA() {
  navigator.clipboard.writeText(lastHarvestReportText);
  showToast('Laporan Hasil Panen Berhasil Disalin ke Clipboard!');
}

// ================= MASTER GEDUNG KANDANG =================
async function onSelectKandang(kandangId) {
  if (!kandangId) return;
  activeKandangId = kandangId;
  selectedHistoryFlokId = null;
  activeFloor = currentRole === 'owner' ? 'all' : 1;
  await reloadAppData();
  const kName = activeKandangObj ? activeKandangObj.nama : 'Kandang';
  renderAllViews();
  setRole(currentRole);
  showToast(`Beralih ke Gedung ${kName}`);
}

async function openModalTambahKandang() {
  const allK = (await getOwnerKandangs()) || [];
  const tierInfo = getActiveOwnerTier();
  if (tierInfo.maxKandang < 50 && allK.length >= tierInfo.maxKandang) {
    openModalTierUpgrade('kandang', allK.length, tierInfo);
    return;
  }
  populateLokasiDatalist(allK);
  const lokInput = document.getElementById('inputNewKandangLokasi');
  if (lokInput) {
    lokInput.value = selectedLokasiFilter !== 'all' ? selectedLokasiFilter : (currentOwner?.farm || '');
  }
  const modal = document.getElementById('modalTambahKandang');
  if (modal) modal.classList.remove('hidden');
}

function closeModalTambahKandang() {
  const modal = document.getElementById('modalTambahKandang');
  if (modal) modal.classList.add('hidden');
}

async function submitTambahKandang() {
  const oid = getActiveOwnerId();
  const allK = (await getOwnerKandangs()) || [];
  const tierInfo = getActiveOwnerTier();
  if (tierInfo.maxKandang < 50 && allK.length >= tierInfo.maxKandang) {
    closeModalTambahKandang();
    openModalTierUpgrade('kandang', allK.length, tierInfo);
    return;
  }

  const lokInput = document.getElementById('inputNewKandangLokasi');
  const nameInput = document.getElementById('inputNewKandangName');
  const kapInput = document.getElementById('inputNewKandangKap');
  const floorsInput = document.getElementById('inputNewKandangFloors');
  const lokasi = (lokInput?.value || '').trim() || (currentOwner?.farm || 'Lokasi Utama');
  const name = (nameInput?.value || '').trim() || 'Kandang 01';
  const kap = parseInt(kapInput?.value) || 5000;
  const jumlahLantai = Math.min(5, Math.max(1, parseInt(floorsInput?.value) || 1));
  const newId = 'k_' + (oid || 'own') + '_' + Date.now();

  await FlokioDB.saveKandang({
    id: newId,
    owner_id: oid, // Tautkan ke owner aktif
    lokasi: lokasi,
    nama: name,
    tipe: 'Closed House',
    kapasitas: kap,
    jumlah_lantai: jumlahLantai,
    status: 'kosong',
    operator_default: '-',
    operator_wa: ''
  });

  if (!activeKandangId) activeKandangId = newId;

  if (nameInput) nameInput.value = '';
  if (kapInput) kapInput.value = '5000';
  closeModalTambahKandang();

  await renderKandangScreen();
  await renderKandangDropdowns();
  renderAllViews();
  showToast(`Kandang "${name}" Berhasil Ditambahkan!`);
}

async function openModalEditKandang(id) {
  if (currentRole !== 'owner') {
    alert('Hanya Owner yang dapat mengedit data kandang.');
    return;
  }
  const k = await FlokioDB.getKandang(id);
  const oid = getActiveOwnerId();
  if (!k || (k.owner_id && oid && k.owner_id !== oid)) {
    alert('Data kandang tidak ditemukan atau bukan milik akun Anda.');
    return;
  }
  const allK = (await getOwnerKandangs()) || [];
  populateLokasiDatalist(allK);
  const idEl = document.getElementById('editKandangId');
  const lokEl = document.getElementById('inputEditKandangLokasi');
  const nameEl = document.getElementById('inputEditKandangName');
  const kapEl = document.getElementById('inputEditKandangKap');
  const floorsEl = document.getElementById('inputEditKandangFloors');
  if (idEl) idEl.value = k.id;
  if (lokEl) lokEl.value = getKandangLokasi(k);
  if (nameEl) nameEl.value = k.nama || '';
  if (kapEl) kapEl.value = k.kapasitas || 5000;
  if (floorsEl) floorsEl.value = String(Number(k.jumlah_lantai) || 1);
  document.getElementById('modalEditKandang')?.classList.remove('hidden');
}

function closeModalEditKandang() {
  document.getElementById('modalEditKandang')?.classList.add('hidden');
}

async function submitEditKandang() {
  if (currentRole !== 'owner') return;
  const id = (document.getElementById('editKandangId')?.value || '').trim();
  const lokasi = (document.getElementById('inputEditKandangLokasi')?.value || '').trim() || (currentOwner?.farm || 'Lokasi Utama');
  const name = (document.getElementById('inputEditKandangName')?.value || '').trim();
  const kap = parseInt(document.getElementById('inputEditKandangKap')?.value) || 0;
  const jumlahLantai = Math.min(5, Math.max(1, parseInt(document.getElementById('inputEditKandangFloors')?.value) || 1));

  if (!id || !name) {
    alert('Nama gedung kandang tidak boleh kosong!');
    return;
  }
  if (kap <= 0) {
    alert('Kapasitas kandang harus lebih dari 0 ekor!');
    return;
  }

  const k = await FlokioDB.getKandang(id);
  const oid = getActiveOwnerId();
  if (!k || (k.owner_id && oid && k.owner_id !== oid)) {
    alert('Akses ditolak: Kandang ini bukan milik akun Anda.');
    return;
  }

  k.lokasi = lokasi;
  k.nama = name;
  k.kapasitas = kap;
  k.jumlah_lantai = jumlahLantai;
  await FlokioDB.saveKandang(k);

  closeModalEditKandang();
  await reloadAppData();
  await renderKandangScreen();
  await renderKandangDropdowns();
  renderAllViews();
  showToast(`✅ Kandang "${lokasi} • ${name}" (${jumlahLantai} Lantai) berhasil diperbarui!`);
}

async function hapusKandang(id) {
  const k = await FlokioDB.getKandang(id);
  const name = k ? k.nama : 'Kandang';
  if (!confirm(`Apakah Anda yakin ingin menghapus "${name}"?\nData gedung ini akan dihapus dari sistem.`)) return;

  await FlokioDB.deleteKandang(id);
  const myKandangs = await getOwnerKandangs();
  if (activeKandangId === id) {
    activeKandangId = myKandangs.length > 0 ? myKandangs[0].id : null;
  }
  await reloadAppData();
  await renderKandangScreen();
  await renderKandangDropdowns();
  renderAllViews();
  showToast(`Gedung "${name}" berhasil dihapus.`);
}

async function renderKandangScreen() {
  const container = document.getElementById('kandangListContainer');
  const summary = document.getElementById('kandangSubSummary');
  const badgeSlotK = document.getElementById('badgeSlotKandang');
  if (!container) return;

  const list = (await getOwnerKandangs()) || [];
  const tierInfo = getActiveOwnerTier();
  const maxK = tierInfo.maxKandang;
  const isUnlimited = maxK >= 50;

  if (summary) {
    if (currentRole !== 'owner') {
      summary.innerText = list.length === 0 ? 'Belum Ada Kandang Tugas' : 'Kandang Penugasan Anda';
    } else {
      summary.innerText = list.length === 0 ? 'Status: Bersih (Belum Ada Kandang Terdaftar)' : `Total: ${list.length} Kandang Terdaftar`;
    }
  }

  if (badgeSlotK) {
    if (currentRole !== 'owner') {
      badgeSlotK.classList.add('hidden');
    } else {
      badgeSlotK.classList.remove('hidden');
      badgeSlotK.innerText = isUnlimited ? `${list.length} Kandang (Unlimited)` : `${list.length} / ${maxK} Kandang (${tierInfo.badge})`;
      badgeSlotK.className = (!isUnlimited && list.length >= maxK)
        ? 'text-[10px] font-bold px-2.5 py-0.5 rounded-full bg-rose-50 text-rose-800 border border-rose-200'
        : 'text-[10px] font-bold px-2.5 py-0.5 rounded-full bg-sky-50 text-sky-800 border border-sky-200';
    }
  }

  if (list.length === 0) {
    if (currentRole !== 'owner') {
      container.innerHTML = `
        <div class="bg-slate-50 border border-dashed border-slate-300 rounded-2xl p-8 text-center space-y-2">
          <span class="text-3xl block">🏢</span>
          <h4 class="text-sm font-bold text-slate-800">Belum Ada Kandang Tugas</h4>
          <p class="text-xs text-slate-500 max-w-sm mx-auto">Kandang penugasan Anda belum tersedia atau sudah dihapus oleh Owner. Silakan hubungi Owner untuk memperbarui penugasan kandang Anda.</p>
        </div>
      `;
    } else {
      container.innerHTML = `
        <div class="bg-slate-50 border border-dashed border-slate-300 rounded-2xl p-8 text-center space-y-3">
          <span class="text-3xl block">🏢</span>
          <h4 class="text-sm font-bold text-slate-800">Belum Ada Kandang Terdaftar</h4>
          <p class="text-xs text-slate-500 max-w-sm mx-auto">Akun Owner Anda baru dibuat. Belum ada data gedung kandang. Klik tombol <strong>"+ Tambah Kandang"</strong> di bawah atau di pojok kanan atas untuk mendaftarkan gedung kandang pertama Anda.</p>
          <button type="button" onclick="openModalTambahKandang()" class="inline-flex items-center gap-1.5 px-4 py-2.5 bg-emerald-700 hover:bg-emerald-800 text-white font-bold text-xs rounded-xl shadow-xs transition-colors">
            <span>➕</span> Tambah Kandang Pertama
          </button>
        </div>
      `;
    }
    return;
  }

  // Render bar filter Lokasi (Lokasi -> Kandang -> Floor)
  const lokBar = document.getElementById('kandangLokasiFilterBar');
  const lokasiCounts = {};
  list.forEach(k => {
    const l = getKandangLokasi(k);
    lokasiCounts[l] = (lokasiCounts[l] || 0) + 1;
  });
  const uniqueLokasi = Object.keys(lokasiCounts);
  if (selectedLokasiFilter !== 'all' && !uniqueLokasi.includes(selectedLokasiFilter)) {
    selectedLokasiFilter = 'all';
  }
  if (lokBar) {
    if (uniqueLokasi.length > 0) {
      let lokHtml = `
        <button type="button" onclick="selectLokasiFilter('all')" class="flex-shrink-0 px-3 py-1.5 rounded-xl text-xs font-bold transition-all ${selectedLokasiFilter === 'all' ? 'bg-[#3B5166] text-white shadow-xs' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'}">
          Semua Lokasi (${list.length})
        </button>
      `;
      uniqueLokasi.forEach(l => {
        const isAct = selectedLokasiFilter === l;
        lokHtml += `
          <button type="button" onclick="selectLokasiFilter('${escapeHtml(l).replace(/'/g, "\\'")}')" class="flex-shrink-0 px-3 py-1.5 rounded-xl text-xs font-bold transition-all flex items-center gap-1 ${isAct ? 'bg-emerald-700 text-white shadow-xs' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'}">
            <span>📍</span> <span>${escapeHtml(l)} (${lokasiCounts[l]})</span>
          </button>
        `;
      });
      lokBar.innerHTML = lokHtml;
      lokBar.classList.remove('hidden');
    } else {
      lokBar.classList.add('hidden');
    }
  }

  const filteredList = selectedLokasiFilter === 'all'
    ? list
    : list.filter(k => getKandangLokasi(k) === selectedLokasiFilter);

  // Muat flok & log seluruh kandang SECARA PARALEL agar halaman Kandang terbuka seketika!
  const oid = getActiveOwnerId();
  const cardDataList = await Promise.all(filteredList.map(async (k) => {
    const numFloors = Math.max(1, Number(k.jumlah_lantai) || 1);
    const kLokasi = getKandangLokasi(k);
    const activeFloks = await FlokioDB.getActiveFloksByKandang(k.id, oid);
    const logsPerFlok = await Promise.all(activeFloks.map(fl => FlokioDB.getDailyLogsByFlok(fl.id)));
    return { k, numFloors, kLokasi, activeFloks, logsPerFlok };
  }));

  let html = '';
  for (const { k, numFloors, kLokasi, activeFloks, logsPerFlok } of cardDataList) {
    const isKosong = activeFloks.length === 0;

    let popSisa = 0;
    let umur = 0;
    let totalPakanK = 0;
    let totalBioK = 0;
    for (let i = 0; i < activeFloks.length; i++) {
      const fl = activeFloks[i];
      const logs = logsPerFlok[i] || [];
      const m = computeFlokMetrics(fl, logs);
      popSisa += (Number(m.sisaAyam) || 0);
      if ((Number(m.maxLoggedUmur) || 0) > umur) umur = Number(m.maxLoggedUmur) || 0;
      totalPakanK += (Number(m.totalPakanPakai) || 0);
      totalBioK += ((Number(m.sisaAyam) || 0) * ((Number(m.latestBW) || 0) / 1000)) + (Number(m.totalPanenJarangKg) || 0);
    }
    const fcr = (totalBioK > 0 && totalPakanK > 0) ? (totalPakanK / totalBioK).toFixed(2) : '-';
    const flokNumBadge = !isKosong ? `Flok #${activeFloks[0].nomor_flok} (${activeFloks.length}/${numFloors} Lantai Aktif)` : 'Kosong (Belum Chick-in)';

    html += `
      <div class="bg-white border border-slate-200 rounded-2xl p-4 shadow-xs space-y-3">
        <div class="flex items-start justify-between">
          <div>
            <div class="flex items-center gap-1.5 flex-wrap">
              <span class="text-[10px] bg-indigo-50 text-indigo-800 border border-indigo-200 font-bold px-2 py-0.5 rounded-full">📍 ${escapeHtml(kLokasi)}</span>
              <h4 class="text-sm font-bold text-slate-900">${escapeHtml(k.nama)}</h4>
              <span class="text-[10px] ${isKosong ? 'bg-slate-100 text-slate-600' : 'bg-emerald-100 text-emerald-800'} font-bold px-2 py-0.5 rounded-full">
                ${flokNumBadge}
              </span>
            </div>
            <p class="text-xs text-slate-500 mt-0.5">${escapeHtml(k.tipe || 'Closed House')} • <strong>${numFloors} Lantai</strong> • Kapasitas: ${Number(k.kapasitas || 5000).toLocaleString('id-ID')} ekor</p>
          </div>
          <div class="flex items-center gap-1.5">
            <span class="text-xs font-bold text-slate-700 bg-slate-100 px-2.5 py-1 rounded-lg">Hari ke-${umur}</span>
            ${currentRole === 'owner' ? `
              <button onclick="openModalEditKandang('${escapeHtml(k.id)}')" class="text-sky-600 hover:text-sky-800 p-1 text-xs hover:bg-sky-50 rounded-lg transition-colors" title="Edit nama & kapasitas kandang">✏️</button>
              <button onclick="hapusKandang('${escapeHtml(k.id)}')" class="text-rose-500 hover:text-rose-700 p-1 text-xs hover:bg-rose-50 rounded-lg transition-colors" title="Hapus gedung kandang ini">🗑️</button>
            ` : ''}
          </div>
        </div>

        <div class="grid grid-cols-3 gap-2 bg-slate-50 p-2.5 rounded-xl border border-slate-200/80 text-center text-xs">
          <div>
            <span class="text-[10px] text-slate-400 block">Sisa Ayam</span>
            <span class="font-bold text-slate-800">${Number(popSisa).toLocaleString('id-ID')} ekor</span>
          </div>
          <div>
            <span class="text-[10px] text-slate-400 block">FCR Terkini</span>
            <span class="font-bold text-emerald-700">${fcr}</span>
          </div>
          <div>
            <span class="text-[10px] text-slate-400 block">Operator</span>
            <span class="font-bold text-slate-800">${escapeHtml(k.operator_default || '-')}</span>
          </div>
        </div>

        <div class="flex gap-2">
          <button onclick="onSelectKandang('${escapeHtml(k.id)}'); navigateTo('beranda');" class="flex-1 py-2 bg-emerald-50 hover:bg-emerald-100 text-emerald-800 border border-emerald-200 font-bold text-xs rounded-xl transition-colors flex items-center justify-center gap-1.5">
            <span>📝</span> Buka Lembar Kerja
          </button>
          ${currentRole === 'owner' ? (isKosong ? `
            <button onclick="onSelectKandang('${escapeHtml(k.id)}'); openModalChickin();" class="px-3 py-2 bg-emerald-700 hover:bg-emerald-800 text-white font-bold text-xs rounded-xl transition-colors flex items-center gap-1">
              <span>🐣</span> Chick-in
            </button>
          ` : `
            <button onclick="onSelectKandang('${escapeHtml(k.id)}'); openModalPanen();" class="px-3 py-2 bg-slate-100 hover:bg-slate-200 text-slate-800 font-bold text-xs rounded-xl transition-colors flex items-center gap-1">
              <span>⚖️</span> Panen
            </button>
          `) : ''}
        </div>
      </div>
    `;
  }
  container.innerHTML = html;
}

async function renderKandangDropdowns() {
  // Jangan bocorkan daftar kandang semua owner di halaman login publik
  if (currentScreen === 'login' && !getActiveOwnerId()) return;

  const kandangs = await getOwnerKandangs();

  const sTablet = document.getElementById('selectKandangTablet');
  const sModalAK = document.getElementById('inputTambahKandangAK');

  let optsHtml = '';
  if (kandangs.length === 0) {
    optsHtml = '<option value="">(Belum Ada Kandang Terdaftar)</option>';
  } else {
    optsHtml = kandangs.map(k => {
      const lok = getKandangLokasi(k);
      const flCount = Math.max(1, Number(k.jumlah_lantai) || 1);
      return `<option value="${escapeHtml(k.id)}">📍 ${escapeHtml(lok)} — ${escapeHtml(k.nama)} (${flCount} Lantai)</option>`;
    }).join('');
  }

  if (sTablet) {
    sTablet.innerHTML = optsHtml;
    if (activeKandangId && kandangs.some(k => k.id === activeKandangId)) {
      sTablet.value = activeKandangId;
    } else if (kandangs.length > 0) {
      activeKandangId = kandangs[0].id;
      sTablet.value = activeKandangId;
    } else {
      activeKandangId = null;
    }
  }

  if (sModalAK) {
    sModalAK.innerHTML = optsHtml;
  }
}

// ================= EKSPOR & IMPOR DATA (TERISOLASI PER OWNER) =================
async function exportDataBackup() {
  try {
    const oid = getActiveOwnerId();
    const jsonStr = await FlokioDB.exportAllData(oid);

    const blob = new Blob([jsonStr], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `flokio_backup_${(currentOwner?.user || 'owner')}_${new Date().toISOString().split('T')[0]}.json`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);

    try {
      await navigator.clipboard.writeText(jsonStr);
    } catch (_) {}

    showToast('Cadangan Data Berhasil Diunduh & Disalin ke Clipboard!');
  } catch (err) {
    console.error('Ekspor gagal:', err);
    showToast('Gagal mengekspor data cadangan.');
  }
}

function openModalImport() {
  document.getElementById('textImportJSON').value = '';
  document.getElementById('modalImporData').classList.remove('hidden');
}

function closeModalImport() {
  document.getElementById('modalImporData').classList.add('hidden');
}

async function submitImportData() {
  const fileInput = document.getElementById('fileImportJSON');
  const textInput = document.getElementById('textImportJSON').value.trim();

  let jsonStr = '';

  if (fileInput.files && fileInput.files[0]) {
    const file = fileInput.files[0];
    jsonStr = await file.text();
  } else if (textInput) {
    jsonStr = textInput;
  } else {
    alert('Pilih file cadangan JSON atau tempel teks JSON terlebih dahulu!');
    return;
  }

  try {
    await FlokioDB.importAllData(jsonStr, getActiveOwnerId());
    await reloadAppData();
    closeModalImport();
    renderAllViews();
    selectUmur(currentInputUmur);
    showToast('Data Cadangan Berhasil Dipulihkan! Seluruh Layar Tersinkron.');
  } catch (err) {
    alert('Format file cadangan tidak valid atau rusak!');
    console.error('Impor error:', err);
  }
}

// ================= CLOUD SYNC REALTIME (FIREBASE ADAPTER) =================
function toggleCloudSync(enabled) {
  const badge = document.getElementById('syncStatusBadge');
  if (enabled) {
    if (badge) {
      badge.className = 'text-[10px] px-2 py-0.5 rounded-full bg-sky-50 text-sky-700 font-semibold border border-sky-200';
      badge.innerText = '☁️ Cloud Sync Aktif';
    }
    showToast('Sinkronisasi Cloud Realtime Diaktifkan!');
  } else {
    if (badge) {
      badge.className = 'text-[10px] px-2 py-0.5 rounded-full bg-emerald-50 text-emerald-700 font-semibold border border-emerald-200';
      badge.innerText = '🟢 Offline-Ready (Lokal)';
    }
    showToast('Mode Lokal Offline Aktif.');
  }
}

function applyCloudRoomCode() {
  const code = document.getElementById('inputFarmRoomCode').value.trim();
  if (!code) {
    alert('Masukkan kode peternakan!');
    return;
  }
  showToast(`Kode Peternakan [${code}] diterapkan. Memulai penyelarasan...`);
}

// ================= UTILITY HELPERS =================
function addDaysToDateStr(baseDateStr, daysToAdd) {
  try {
    const today = new Date().toISOString().split('T')[0];
    const d = new Date(baseDateStr || today);
    d.setDate(d.getDate() + Number(daysToAdd));
    return d.toISOString().split('T')[0];
  } catch (_) {
    return new Date().toISOString().split('T')[0];
  }
}

function formatIndoDate(dateStr) {
  try {
    const d = new Date(dateStr);
    return d.toLocaleDateString('id-ID', { day: 'numeric', month: 'short', year: 'numeric' });
  } catch (_) {
    return dateStr;
  }
}

function formatDateShort(dateStr) {
  try {
    const parts = dateStr.split('-');
    if (parts.length === 3) return `${parts[2]}/${parts[1]}`;
    return dateStr;
  } catch (_) {
    return dateStr;
  }
}

function getDefaultFeedForAge(age) {
  if (age <= 7) return 'BP-1 (Starter)';
  if (age <= 21) return 'B11A (Grower)';
  return 'B12 (Finisher)';
}

function getDefaultFeedKgForAge(age) {
  if (age <= 1) return 35;
  if (age <= 3) return 60;
  if (age <= 7) return 150;
  if (age <= 14) return 250;
  if (age <= 21) return 380;
  if (age <= 28) return 500;
  return 600;
}

function showToast(msg) {
  const toast = document.getElementById('toast');
  if (!toast) return;
  toast.innerText = msg;
  toast.classList.remove('opacity-0');
  toast.classList.add('opacity-100');
  setTimeout(() => {
    toast.classList.remove('opacity-100');
    toast.classList.add('opacity-0');
  }, 2800);
}

// ================= MODAL UPGRADE TIER AKUN OWNER =================
let currentUpgradeType = 'kandang';

function openModalTierUpgrade(type, currentCount, tierInfo) {
  currentUpgradeType = type;
  const modal = document.getElementById('modalTierUpgrade');
  const title = document.getElementById('modalUpgradeTitle');
  const sub = document.getElementById('modalUpgradeSubtitle');
  const curText = document.getElementById('modalUpgradeCurrentTierText');
  const reasonText = document.getElementById('modalUpgradeReasonText');

  const isKandang = type === 'kandang';
  const tier = tierInfo || getActiveOwnerTier();

  if (title) title.innerText = isKandang ? '🔒 Kuota Kandang Penuh' : '🔒 Kuota Anak Kandang Penuh';
  if (sub) sub.innerText = isKandang ? `Maksimal ${tier.maxKandang} Kandang tercapai` : `Maksimal ${tier.maxAnakKandang} Petugas tercapai`;
  if (curText) curText.innerText = `Akun Anda saat ini: ${tier.badge}`;
  if (reasonText) {
    reasonText.innerHTML = isKandang
      ? `Anda telah mendaftarkan <strong>${currentCount} dari ${tier.maxKandang} kandang</strong> yang diizinkan pada paket ${tier.nama}. Silakan upgrade akun Anda ke Tier Pro atau Tier Juragan untuk menambah gedung kandang baru.`
      : `Anda telah mendaftarkan <strong>${currentCount} dari ${tier.maxAnakKandang} akun anak kandang</strong>. Silakan upgrade akun Anda ke Tier Pro atau Tier Juragan untuk menambah petugas kandang baru.`;
  }

  if (modal) modal.classList.remove('hidden');
}

function closeModalTierUpgrade() {
  const modal = document.getElementById('modalTierUpgrade');
  if (modal) modal.classList.add('hidden');
}

async function contactMasterForUpgrade() {
  closeModalTierUpgrade();
  const owner = (currentOwner && currentOwner.nama) ? currentOwner : await FlokioDB.getSetting('owner_account');
  const ownerName = owner ? owner.nama : 'Indra';
  const farmName = owner ? (owner.farm || 'Peternakan Broiler') : 'Peternakan';
  const tier = getActiveOwnerTier();

  const msgText = encodeURIComponent(
    `Halo Master Developer Flokio,\n\n` +
    `Saya *${ownerName}* (Owner Farm: *${farmName}*).\n` +
    `Saat ini akun saya terdaftar di *${tier.badge}*.\n\n` +
    `Saya ingin mengajukan *UPGRADE TIER AKUN FLOKIO* ke Tier Pro / Tier Juragan agar dapat menambah kapasitas ${currentUpgradeType === 'kandang' ? 'kandang baru' : 'petugas anak kandang baru'}.\n\n` +
    `Mohon info panduan dan aktivasi lisensinya. Terima kasih!`
  );

  const masterWA = (await FlokioDB.getSetting('master_dev_wa')) || '';
  const cleanPhone = masterWA ? masterWA.replace(/\D/g, '') : '';
  const url = cleanPhone ? `https://wa.me/${cleanPhone}?text=${msgText}` : `https://wa.me/?text=${msgText}`;
  window.open(url, '_blank');
}
