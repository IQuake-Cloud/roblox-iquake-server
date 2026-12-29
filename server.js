
const express = require('express');
const axios = require('axios');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const iconv = require('iconv-lite');

const app = express();
const PORT = process.env.PORT || 3000;

const REALTIME_POINT_MAX_AGE_MS = Number(process.env.REALTIME_POINT_MAX_AGE_MS || 180 * 1000);
const POLL_INTERVAL_MS = Number(process.env.POLL_INTERVAL_MS || 6000);
const ALLOW_TEST_ENDPOINTS = process.env.ALLOW_TEST_ENDPOINTS !== 'false';
const MAX_HISTORY_ITEMS = 10;

// 利用条件を確認済みのリアルタイム震度JSON配信先がある場合のみ設定する。
// 想定形式: { updatedAt: ISO文字列, stations: [{ network, code, intensity }] }
const REALTIME_INTENSITY_FEED_URL = process.env.REALTIME_INTENSITY_FEED_URL || 'http://127.0.0.1:3100/api/realtime-intensity';
const REALTIME_INTENSITY_POLL_MS = Number(process.env.REALTIME_INTENSITY_POLL_MS || 5000);
const REALTIME_INTENSITY_MAX_AGE_MS = Number(process.env.REALTIME_INTENSITY_MAX_AGE_MS || 30000);
let realtimeIntensityStatus = { available: false, source: null, updatedAt: null, lastAttemptAt: null, error: '配信元未設定' };

app.use(express.json({ limit: '2mb' }));

// ==========================================
// 日本地図データ配信
// ==========================================

const MAP_DATA_DIR = path.join(__dirname, 'output');
const MAP_MANIFEST_PATH = path.join(MAP_DATA_DIR, 'manifest.json');

// 地図データフォルダの確認
if (fs.existsSync(MAP_MANIFEST_PATH)) {
    console.log('[MAP] 地図データを確認しました');
} else {
    console.warn('[MAP] manifest.json が見つかりません:', MAP_MANIFEST_PATH);
}

// 地図JSONファイル配信
app.use('/map-data', express.static(MAP_DATA_DIR, {
    maxAge: '1h',
    etag: true,
    index: false,
}));

// 地図データ情報確認API
app.get('/api/map-info', (req, res) => {
    if (!fs.existsSync(MAP_MANIFEST_PATH)) {
        return res.status(404).json({
            ok: false,
            error: '地図データが見つかりません',
            directory: MAP_DATA_DIR,
        });
    }

    try {
        const manifest = JSON.parse(
            fs.readFileSync(MAP_MANIFEST_PATH, 'utf8')
        );

        res.json({
            ok: true,
            manifest,
        });
    } catch (error) {
        console.error('[MAP] manifest読み込みエラー:', error.message);

        res.status(500).json({
            ok: false,
            error: 'manifest.json の読み込みに失敗しました',
        });
    }
});

process.on('uncaughtException', (err) => {
    console.error('【uncaughtException】', err && err.stack ? err.stack : err);
});

process.on('unhandledRejection', (reason) => {
    console.error('【unhandledRejection】', reason);
});

// ==========================================
// 1. 16:9 広範囲マップ座標変換
// ==========================================
const MIN_LAT = 20.0;
const MAX_LAT = 50.0;
const MIN_LNG = 118.0;
const MAX_LNG = 150.0;
const VIEWPORT_ASPECT = 16 / 9;

function convertLatLonToPosition(lat, lon) {
    const nLat = Number(lat);
    const nLon = Number(lon);
    if (!Number.isFinite(nLat) || !Number.isFinite(nLon)) {
        return null;
    }

    const latSpan = MAX_LAT - MIN_LAT;
    const lonSpan = MAX_LNG - MIN_LNG;
    const centerLat = (MIN_LAT + MAX_LAT) / 2;

    const cosRatio = Math.cos((nLat * Math.PI) / 180) / Math.cos((centerLat * Math.PI) / 180);
    const aspectRatioFix = (latSpan / lonSpan) * (1 / VIEWPORT_ASPECT);

    const normX = (nLon - MIN_LNG) / lonSpan;
    const normY = 1.0 - (nLat - MIN_LAT) / latSpan;

    const x = 0.5 + (normX - 0.5) * cosRatio * aspectRatioFix;
    const y = 0.5 + (normY - 0.5);

    return {
        x: Math.max(0.01, Math.min(0.99, parseFloat(x.toFixed(4)))),
        y: Math.max(0.01, Math.min(0.99, parseFloat(y.toFixed(4)))),
    };
}

// ==========================================
// 2. 文字列正規化・強震モニタ配色
// ==========================================
function normalizeName(str) {
    if (!str || typeof str !== 'string') return '';
    return str
        .normalize('NFKC')
        .replace(/\s+/g, '')
        .replace(/[‐‑‒–—−ー－]/g, '-')
        .trim();
}

function normalizePref(pref) {
    return normalizeName(pref).replace(/(都|道|府|県)$/, '');
}

function stripAdministrativeSuffix(name) {
    return normalizeName(name).replace(/(市|区|町|村)$/, '');
}

const SCALE_RGB_TABLE = {
    0:  { r: 20,  g: 42,  b: 92  },
    10: { r: 0,   g: 128, b: 255 },
    20: { r: 0,   g: 215, b: 170 },
    30: { r: 245, g: 255, b: 0   },
    40: { r: 255, g: 185, b: 0   },
    45: { r: 255, g: 110, b: 0   },
    50: { r: 255, g: 30,  b: 0   },
    55: { r: 210, g: 0,   b: 15  },
    60: { r: 145, g: 0,   b: 60  },
    70: { r: 190, g: 0,   b: 160 },
};

function getColorByScale(scale) {
    const num = Number(scale) || 0;
    if (num >= 70) return SCALE_RGB_TABLE[70];
    if (num >= 60) return SCALE_RGB_TABLE[60];
    if (num >= 55) return SCALE_RGB_TABLE[55];
    if (num >= 50) return SCALE_RGB_TABLE[50];
    if (num >= 45) return SCALE_RGB_TABLE[45];
    if (num >= 40) return SCALE_RGB_TABLE[40];
    if (num >= 30) return SCALE_RGB_TABLE[30];
    if (num >= 20) return SCALE_RGB_TABLE[20];
    if (num >= 10) return SCALE_RGB_TABLE[10];
    return SCALE_RGB_TABLE[0];
}

function rgbToHex(rgb) {
    const toHex = (n) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0').toUpperCase();
    return `#${toHex(rgb.r)}${toHex(rgb.g)}${toHex(rgb.b)}`;
}

function convertScaleToString(scale) {
    switch (Number(scale) || 0) {
        case 10: return '1';
        case 20: return '2';
        case 30: return '3';
        case 40: return '4';
        case 45: return '5弱';
        case 50: return '5強';
        case 55: return '6弱';
        case 60: return '6強';
        case 70: return '7';
        default: return '-';
    }
}

// ==========================================
// 3. stations.csv 読み込み
// ==========================================
let stations = [];
const stationIndexByName = new Map();
const stationIndexByPrefAndName = new Map();

function addIndex(map, key, stationObj) {
    if (!key) return;
    if (!map.has(key)) map.set(key, []);
    const list = map.get(key);
    if (!list.includes(stationObj)) list.push(stationObj);
}

function loadStationsCsv() {
    stations = [];
    stationIndexByName.clear();
    stationIndexByPrefAndName.clear();

    const csvPath = path.join(__dirname, 'stations.csv');
    if (!fs.existsSync(csvPath)) {
        console.warn('【警告】stations.csv が見つかりません:', csvPath);
        return;
    }

    // stations.csv はCP932（Shift-JIS系）なので文字化けしないように読む
    const csvText = iconv.decode(fs.readFileSync(csvPath), 'cp932');
    const lines = csvText.split(/\r?\n/);
    for (const line of lines) {
        if (!line.trim() || line.startsWith('#')) continue;
        const cols = line.split(',').map((c) => c.trim().replace(/^"|"$/g, ''));
        if (cols.length < 9) continue;

        const network = cols[0] || '';
        const code = cols[1] || '';
        const name = cols[2] || '';
        const romaji = cols[3] || '';
        const lat = parseFloat(cols[4]);
        const lon = parseFloat(cols[5]);
        const pref = cols[8] || '';
        const status = cols[9] || '';

        if (!code || !Number.isFinite(lat) || !Number.isFinite(lon)) continue;
        const pos = convertLatLonToPosition(lat, lon);
        if (!pos) continue;

        const initRgb = getColorByScale(0);
        const st = {
            network,
            code,
            name,
            romaji,
            pref,
            status,
            inactive: status.includes('休止'),
            lat,
            lon,
            x: pos.x,
            y: pos.y,
            scale: 0,
            measuredScale: null,
            realtimeIntensity: null,
            realtimeIntensityUpdatedAt: null,
            sourceType: 'none',
            colorRgb: { ...initRgb },
            colorHex: rgbToHex(initRgb),
            updatedAt: null,
        };
        stations.push(st);

        const normName = normalizeName(name);
        const strippedName = stripAdministrativeSuffix(name);
        const normPref = normalizePref(pref);

        addIndex(stationIndexByName, normName, st);
        addIndex(stationIndexByName, strippedName, st);
        if (normPref) {
            addIndex(stationIndexByPrefAndName, `${normPref}:${normName}`, st);
            addIndex(stationIndexByPrefAndName, `${normPref}:${strippedName}`, st);
        }
    }

    console.log(`【無料中継】stations.csv 読み込み完了: ${stations.length} 件`);
}

loadStationsCsv();

// ==========================================
// 4. 状態管理（P2P 551 実測照合 + 過去履歴 + 署名差分）
// ==========================================
let activeEventExpiresAt = 0;
let testOverrideUntilMs = 0;
let currentSignature = '';
let recentHistory = [];

let latestEEW = {
    quakeId: null,
    type: 'Forecast',
    report: '',
    epicenter: '待機中',
    intensity: '-',
    magnitude: '-',
    depthKm: null,
    lat: null,
    lon: null,
    time: '--:--',
    sourceEventTime: null,
    x: null,
    y: null,
    isLivePoints: false,
    activePointsCount: 0,
    matchedStationsCount: 0,
    unmatchedPointsCount: 0,
    tier: 'free-p2p-551',
};

function syncStationColor(st, sourceType) {
    const rgb = getColorByScale(st.scale);
    st.sourceType = sourceType || (st.scale > 0 ? 'jma_551' : 'none');
    st.measuredScale = null;
    st.colorRgb = { ...rgb };
    st.colorHex = rgbToHex(rgb);
}

function resetStationScales() {
    for (let i = 0; i < stations.length; i++) {
        const st = stations[i];
        st.scale = 0;
        st.measuredScale = null;
        st.sourceType = 'none';
        st.updatedAt = null;
        const rgb = getColorByScale(0);
        st.colorRgb = { ...rgb };
        st.colorHex = rgbToHex(rgb);
    }
}

function clearLatestEEW() {
    latestEEW = {
        quakeId: null,
        type: 'Forecast',
        report: '',
        epicenter: '待機中',
        intensity: '-',
        magnitude: '-',
        depthKm: null,
        lat: null,
        lon: null,
        time: '--:--',
        sourceEventTime: null,
        x: null,
        y: null,
        isLivePoints: false,
        activePointsCount: 0,
        matchedStationsCount: 0,
        unmatchedPointsCount: 0,
        tier: 'free-p2p-551',
    };
}

function findCandidateStations(pointPref, pointAddr) {
    const normPref = normalizePref(pointPref);
    const normAddr = normalizeName(pointAddr);
    const strippedAddr = stripAdministrativeSuffix(pointAddr);

    if (normPref) {
        const exactPref = stationIndexByPrefAndName.get(`${normPref}:${normAddr}`);
        if (exactPref && exactPref.length) return exactPref;
        const strippedPref = stationIndexByPrefAndName.get(`${normPref}:${strippedAddr}`);
        if (strippedPref && strippedPref.length) return strippedPref;
    }

    const exactName = stationIndexByName.get(normAddr);
    if (exactName && exactName.length) {
        if (!normPref) return exactName;
        const filtered = exactName.filter((st) => !st.pref || normalizePref(st.pref) === normPref);
        if (filtered.length) return filtered;
    }

    const strippedName = stationIndexByName.get(strippedAddr);
    if (strippedName && strippedName.length) {
        if (!normPref) return strippedName;
        const filtered = strippedName.filter((st) => !st.pref || normalizePref(st.pref) === normPref);
        if (filtered.length) return filtered;
    }

    return [];
}

function upsertHistoryEntry(entry) {
    if (!entry || !entry.quakeId) return;
    recentHistory = recentHistory.filter((h) => h.quakeId !== entry.quakeId);
    recentHistory.unshift(entry);
    if (recentHistory.length > MAX_HISTORY_ITEMS) {
        recentHistory = recentHistory.slice(0, MAX_HISTORY_ITEMS);
    }
}

function recomputeSignature() {
    const active = [];
    for (let i = 0; i < stations.length; i++) {
        const st = stations[i];
        if (st.scale > 0) {
            active.push(`${st.network}:${st.code}=${st.scale}:${st.sourceType}`);
        }
    }
    active.sort();
    const historySig = recentHistory.map((h) => `${h.quakeId}:${h.intensity}`).join(';');
    const rawSig = [
        latestEEW.quakeId || '',
        latestEEW.x ?? '',
        latestEEW.y ?? '',
        latestEEW.intensity,
        latestEEW.tier,
        latestEEW.isLivePoints ? 1 : 0,
        active.join(','),
        historySig,
    ].join('|');
    currentSignature = crypto.createHash('sha1').update(rawSig).digest('hex').slice(0, 12);
}

function parseQuakeTimeMs(item) {
    const raw = (item && item.earthquake && item.earthquake.time) || (item && item.time) || null;
    if (!raw || typeof raw !== 'string') return null;
    const normalized = raw.includes('T') ? raw : raw.replace(/\//g, '-').replace(' ', 'T');
    const ms = Date.parse(normalized);
    return Number.isNaN(ms) ? null : ms;
}

function ingestP2p551(item, sourceLabel) {
    if (!item || item.code !== 551) return;

    const issue = item.issue || {};
    const eq = item.earthquake || {};
    const hypo = eq.hypocenter || {};

    const issueType = issue.type === 'EmergencyWarning' ? 'Warning' : 'Forecast';
    const serial = issue.serial ? `第${issue.serial}報` : '';
    const epicenter = hypo.name || '不明';
    const maxScale = eq.maxScale || 0;
    const mag = typeof hypo.magnitude === 'number' && hypo.magnitude >= 0 ? hypo.magnitude.toFixed(1) : '-';
    const depthKm = typeof hypo.depth === 'number' && hypo.depth >= 0 ? hypo.depth : null;
    const rawTime = eq.time || item.time || null;
    const eventTimeMs = parseQuakeTimeMs(item);
    const ageMs = eventTimeMs !== null ? Date.now() - eventTimeMs : Infinity;

    const originPos = convertLatLonToPosition(hypo.latitude, hypo.longitude);
    const quakeId = String(item.id || rawTime || epicenter);

    // 過去履歴には実発表イベントを保存（最大10件）
    const compactPoints = [];
    if (Array.isArray(item.points)) {
        for (const pt of item.points) {
            if (!pt || typeof pt.scale !== 'number' || pt.scale <= 0) continue;
            const candidates = findCandidateStations(pt.pref || '', pt.addr || '');
            for (const st of candidates) {
                if (st.inactive) continue;
                compactPoints.push({
                    network: st.network,
                    code: st.code,
                    x: st.x,
                    y: st.y,
                    scale: pt.scale,
                    sourceType: 'jma_551',
                });
            }
        }
    }

    if (epicenter !== '待機中' && (maxScale > 0 || compactPoints.length > 0)) {
        upsertHistoryEntry({
            quakeId,
            type: issueType,
            report: serial,
            epicenter,
            intensity: convertScaleToString(maxScale),
            magnitude: mag,
            depthKm,
            time: rawTime || '--:--',
            x: originPos ? originPos.x : null,
            y: originPos ? originPos.y : null,
            points: compactPoints,
        });
    }

    if (Date.now() < testOverrideUntilMs) {
        recomputeSignature();
        return;
    }

    const isFresh =
        Array.isArray(item.points) &&
        item.points.length > 0 &&
        eventTimeMs !== null &&
        ageMs <= REALTIME_POINT_MAX_AGE_MS;

    resetStationScales();
    let matched = 0;
    let unmatched = 0;

    if (isFresh) {
        const iso = new Date(eventTimeMs).toISOString();
        activeEventExpiresAt = Date.now() + REALTIME_POINT_MAX_AGE_MS;

        for (const pt of item.points) {
            if (!pt || typeof pt.scale !== 'number' || pt.scale <= 0) continue;
            const candidates = findCandidateStations(pt.pref || '', pt.addr || '');
            if (!candidates.length) {
                unmatched++;
                continue;
            }
            let hit = false;
            for (const st of candidates) {
                if (st.inactive) continue;
                if (pt.scale > st.scale) {
                    st.scale = pt.scale;
                    st.updatedAt = iso;
                    syncStationColor(st, 'jma_551');
                    matched++;
                    hit = true;
                }
            }
            if (!hit) unmatched++;
        }

        latestEEW = {
            quakeId,
            type: issueType,
            report: serial,
            epicenter,
            intensity: convertScaleToString(maxScale),
            magnitude: mag,
            depthKm,
            lat: Number.isFinite(Number(hypo.latitude)) ? Number(hypo.latitude) : null,
            lon: Number.isFinite(Number(hypo.longitude)) ? Number(hypo.longitude) : null,
            time: rawTime || '--:--',
            sourceEventTime: rawTime,
            x: originPos ? originPos.x : null,
            y: originPos ? originPos.y : null,
            isLivePoints: true,
            activePointsCount: item.points.length,
            matchedStationsCount: matched,
            unmatchedPointsCount: unmatched,
            tier: 'free-p2p-551',
        };
        console.log(`[P2P-551:${sourceLabel}] ${epicenter} matched=${matched}`);
    } else {
        clearLatestEEW();
    }

    recomputeSignature();
}

async function pollP2pOnce() {
    try {
        const res = await axios.get(`https://api.p2pquake.net/v2/history?codes=551&limit=${MAX_HISTORY_ITEMS}`, {
            timeout: 8000,
            headers: { 'User-Agent': 'IQuake-Free-Relay/1.0' },
        });
        const list = Array.isArray(res.data) ? res.data : [];
        // 古い順に投入して最新が先頭に来るようにする
        for (let i = list.length - 1; i >= 0; i--) {
            ingestP2p551(list[i], 'poll');
        }
    } catch (err) {
        console.error('[P2P-POLL]', err.message);
    }
}

function startP2pWebSocket() {
    if (typeof WebSocket !== 'function') return;
    const connect = () => {
        try {
            const ws = new WebSocket('wss://api.p2pquake.net/v2/ws');
            ws.onmessage = (ev) => {
                try {
                    const data = JSON.parse(String(ev.data));
                    if (data && data.code === 551) ingestP2p551(data, 'ws');
                } catch (_) {}
            };
            ws.onclose = () => setTimeout(connect, 8000);
            ws.onerror = () => {};
        } catch (_) {}
    };
    connect();
}

setInterval(() => {
    if (Date.now() >= testOverrideUntilMs && activeEventExpiresAt > 0 && Date.now() > activeEventExpiresAt) {
        activeEventExpiresAt = 0;
        resetStationScales();
        clearLatestEEW();
        recomputeSignature();
    }
    pollP2pOnce();
}, POLL_INTERVAL_MS);

pollP2pOnce();
startP2pWebSocket();

// ==========================================
// 4.5 利用条件を確認済みのリアルタイム震度JSONフィード
// ==========================================
// このサーバーは画像解析・画面スクレイピングを行わない。
// 配信元の利用条件で取得・再配信が認められた数値JSONのみ受け付ける。
const stationByNetworkAndCode = new Map();
function rebuildStationCodeIndex() {
    stationByNetworkAndCode.clear();
    for (const st of stations) stationByNetworkAndCode.set(`${st.network}:${st.code}`, st);
}
rebuildStationCodeIndex();

async function pollRealtimeIntensityFeed() {
    if (!REALTIME_INTENSITY_FEED_URL) {
        realtimeIntensityStatus = { ...realtimeIntensityStatus, available: false, error: 'REALTIME_INTENSITY_FEED_URL が未設定です', lastAttemptAt: new Date().toISOString() };
        return;
    }
    const attemptedAt = new Date().toISOString();
    try {
        const response = await axios.get(REALTIME_INTENSITY_FEED_URL, {
            timeout: 8000,
            headers: { 'Accept': 'application/json', 'User-Agent': 'IQuake-Free-Relay/1.0' }
        });
        const body = response.data;
        if (!body || !Array.isArray(body.stations)) throw new Error('JSON形式が不正です。stations配列が必要です');
        let accepted = 0;
        const updatedAt = body.updatedAt || new Date().toISOString();
        for (const point of body.stations) {
            if (!point || !point.network || !point.code) continue;
            const value = Number(point.intensity);
            if (!Number.isFinite(value) || value < -2 || value > 8) continue;
            const st = stationByNetworkAndCode.get(`${point.network}:${point.code}`);
            if (!st || st.inactive) continue;
            st.realtimeIntensity = value;
            st.realtimeIntensityUpdatedAt = updatedAt;
            accepted++;
        }
        realtimeIntensityStatus = {
            available: accepted > 0,
            source: 'configured-json-feed',
            updatedAt,
            lastAttemptAt: attemptedAt,
            acceptedStations: accepted,
            error: accepted ? null : '有効な観測点データがありません'
        };
    } catch (err) {
        realtimeIntensityStatus = { ...realtimeIntensityStatus, available: false, lastAttemptAt: attemptedAt, error: err.message };
        console.error('[REALTIME-INTENSITY]', err.message);
    }
}

setInterval(pollRealtimeIntensityFeed, Math.max(1000, REALTIME_INTENSITY_POLL_MS));
pollRealtimeIntensityFeed();

// ==========================================
// 5. HTTP エンドポイント
// ==========================================
app.get('/', (req, res) => {
    res.json({
        ok: true,
        tier: 'free-p2p-551',
        stationsLoaded: stations.length,
        realtimeIntensity: realtimeIntensityStatus,
        historyCount: recentHistory.length,
        signature: currentSignature,
        eew: latestEEW,
    });
});

app.get('/api/realtime-intensity', (req, res) => {
    const now = Date.now();
    const list = stations.filter((st) => !st.inactive && st.realtimeIntensity !== null && st.realtimeIntensityUpdatedAt && (now - Date.parse(st.realtimeIntensityUpdatedAt)) <= REALTIME_INTENSITY_MAX_AGE_MS)
        .map((st) => ({ network: st.network, code: st.code, name: st.name, pref: st.pref, latitude: st.lat, longitude: st.lon, x: st.x, y: st.y, intensity: st.realtimeIntensity, updatedAt: st.realtimeIntensityUpdatedAt }));
    res.json({ ok: true, status: realtimeIntensityStatus, count: list.length, stations: list });
});

app.get('/api/stations', (req, res) => {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    const activeOnly = req.query.activeOnly === 'true';
    const list = activeOnly
        ? stations.filter((st) => !st.inactive && st.scale > 0)
        : stations.filter((st) => !st.inactive);

    res.json({
        signature: currentSignature,
        eew: latestEEW,
        history: recentHistory,
        realtimeIntensity: realtimeIntensityStatus,
        stations: list,
    });
});

app.get('/api/test-quake', (req, res) => {
    if (!ALLOW_TEST_ENDPOINTS) return res.status(403).json({ ok: false });

    const scale = Number(req.query.scale || 40);
    const lat = Number(req.query.lat);
    const lon = Number(req.query.lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
        return res.status(400).json({ ok: false, error: 'lat と lon をクエリで指定してください' });
    }

    const epicenter = String(req.query.epicenter || 'テスト震源');
    const report = String(req.query.report || 'テスト報');
    const magnitude = String(req.query.magnitude || '5.5');
    const depthKm = Number.isFinite(Number(req.query.depth)) ? Number(req.query.depth) : 30;
    const seconds = Math.max(15, Math.min(180, Number(req.query.seconds || 60)));

    resetStationScales();
    let applied = 0;
    for (const st of stations) {
        if (st.inactive) continue;
        const dist = Math.hypot(st.lat - lat, st.lon - lon);
        if (dist <= 3.5) {
            const s = dist < 1.2 ? scale : dist < 2.2 ? Math.max(10, scale - 10) : 20;
            st.scale = s;
            st.updatedAt = new Date().toISOString();
            syncStationColor(st, 'simulation_test');
            applied++;
        }
    }

    const originPos = convertLatLonToPosition(lat, lon);
    testOverrideUntilMs = Date.now() + seconds * 1000;
    const nowIso = new Date().toISOString();

    latestEEW = {
        quakeId: `test-${lat.toFixed(2)}-${lon.toFixed(2)}-${Date.now()}`,
        type: scale >= 50 ? 'Warning' : 'Forecast',
        report,
        epicenter,
        intensity: convertScaleToString(scale),
        magnitude,
        depthKm,
        lat,
        lon,
        time: nowIso,
        sourceEventTime: nowIso,
        x: originPos ? originPos.x : null,
        y: originPos ? originPos.y : null,
        isLivePoints: true,
        activePointsCount: applied,
        matchedStationsCount: applied,
        unmatchedPointsCount: 0,
        tier: 'simulation-test',
    };

    recomputeSignature();
    res.json({ ok: true, epicenter, lat, lon, applied, signature: currentSignature });
});

app.get('/api/test-clear', (req, res) => {
    if (!ALLOW_TEST_ENDPOINTS) return res.status(403).json({ ok: false });
    testOverrideUntilMs = 0;
    resetStationScales();
    clearLatestEEW();
    recomputeSignature();
    res.json({ ok: true, signature: currentSignature });
});

app.listen(PORT, () => {
    console.log(`Free P2P-551 Relay running on ${PORT}`);
});
