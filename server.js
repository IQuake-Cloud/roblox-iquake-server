const express = require('express');
const axios = require('axios');
const fs = require('fs');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;

// 本当のリアルタイム震度として保持する最大秒数（デフォルト: 120秒）
const REALTIME_POINT_MAX_AGE_MS = Number(process.env.REALTIME_POINT_MAX_AGE_MS || 120 * 1000);
// 同期ポーリング間隔（WebSocket補助・デフォルト: 5秒）
const POLL_INTERVAL_MS = Number(process.env.POLL_INTERVAL_MS || 5000);

app.use(express.json());

process.on('uncaughtException', (err) => {
    console.error('【致命的エラー: uncaughtException】', err && err.stack ? err.stack : err);
});

process.on('unhandledRejection', (reason) => {
    console.error('【致命的エラー: unhandledRejection】', reason);
});

// ==========================================
// 1. 16:9 広範囲マップ用（実寸の縦横比に合わせる補正）
// ==========================================
const MIN_LAT = 20.0;
const MAX_LAT = 50.0;
const MIN_LNG = 118.0;
const MAX_LNG = 150.0;

const X_OFFSET = 0.0;
const Y_OFFSET = 0.0;
const X_SCALE  = 1.0;
const Y_SCALE  = 1.0;
const VIEWPORT_ASPECT = 16 / 9;

function convertLatLonToPosition(lat, lon) {
    const latSpan = MAX_LAT - MIN_LAT;
    const lonSpan = MAX_LNG - MIN_LNG;
    const centerLat = (MIN_LAT + MAX_LAT) / 2;

    const latRad = (lat * Math.PI) / 180;
    const centerRad = (centerLat * Math.PI) / 180;

    const cosRatio = Math.cos(latRad) / Math.cos(centerRad);
    const aspectRatioFix = (latSpan / lonSpan) * (1 / VIEWPORT_ASPECT);

    const normX = (lon - MIN_LNG) / lonSpan;
    const normY = 1.0 - (lat - MIN_LAT) / latSpan;

    const x = 0.5 + (normX - 0.5) * cosRatio * aspectRatioFix * X_SCALE + X_OFFSET;
    const y = 0.5 + (normY - 0.5) * Y_SCALE + Y_OFFSET;

    return { x, y };
}

// ==========================================
// 2. 文字列正規化・震度配色定義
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
    const n = normalizeName(pref);
    return n.replace(/(都|道|府|県)$/, '');
}

function stripAdministrativeSuffix(name) {
    return normalizeName(name).replace(/(市|区|町|村)$/, '');
}

// 気象庁震度階級配色（P2P scale 値準拠）
const SCALE_RGB_TABLE = {
    0:  { r: 40,  g: 95,  b: 190 }, // 震度0（無感・待機）
    10: { r: 50,  g: 155, b: 235 }, // 震度1
    20: { r: 65,  g: 215, b: 125 }, // 震度2
    30: { r: 245, g: 225, b: 60  }, // 震度3
    40: { r: 250, g: 165, b: 40  }, // 震度4
    45: { r: 240, g: 95,  b: 35  }, // 震度5弱
    50: { r: 215, g: 40,  b: 40  }, // 震度5強
    55: { r: 170, g: 20,  b: 45  }, // 震度6弱
    60: { r: 130, g: 20,  b: 110 }, // 震度6強
    70: { r: 165, g: 85,  b: 220 }  // 震度7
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

// ==========================================
// 3. stations.csv の読み込み
// ==========================================
let stations = [];
const stationIndexByName = new Map();
const stationIndexByPrefAndName = new Map();

function addIndex(map, key, stationObj) {
    if (!key) return;
    if (!map.has(key)) {
        map.set(key, []);
    }
    const list = map.get(key);
    if (!list.includes(stationObj)) {
        list.push(stationObj);
    }
}

function loadStationsCsv() {
    stations = [];
    stationIndexByName.clear();
    stationIndexByPrefAndName.clear();

    try {
        const csvPath = path.join(__dirname, 'stations.csv');
        if (!fs.existsSync(csvPath)) {
            console.warn('【警告】stations.csv が見つかりません。パス:', csvPath);
            return;
        }

        const rawContent = fs.readFileSync(csvPath, 'utf8');
        const lines = rawContent.split(/\r?\n/);

        lines.forEach((line) => {
            if (!line.trim() || line.startsWith('#')) return;

            const cols = line.split(',').map(c => c.trim().replace(/^"|"$/g, ''));
            if (cols.length < 9) return;

            const network = cols[0];
            const code = cols[1];
            const name = cols[2];
            const romaji = cols[3] || "";
            const lat = parseFloat(cols[4]);
            const lon = parseFloat(cols[5]);
            const pref = cols[8] || "";
            const status = cols[9] || "";

            if (code && !isNaN(lat) && !isNaN(lon)) {
                const pos = convertLatLonToPosition(lat, lon);
                const initRgb = getColorByScale(0);
                const stationObj = {
                    network: network || "",
                    code: code,
                    name: name || "",
                    romaji: romaji,
                    pref: pref,
                    status: status,
                    inactive: status.includes('休止'),
                    lat: lat,
                    lon: lon,
                    x: parseFloat(pos.x.toFixed(4)),
                    y: parseFloat(pos.y.toFixed(4)),
                    scale: 0,
                    measuredScale: 0,
                    colorRgb: { r: initRgb.r, g: initRgb.g, b: initRgb.b },
                    colorHex: rgbToHex(initRgb),
                    updatedAt: null
                };
                stations.push(stationObj);

                const normName = normalizeName(name);
                const strippedName = stripAdministrativeSuffix(name);
                const normPref = normalizePref(pref);

                addIndex(stationIndexByName, normName, stationObj);
                addIndex(stationIndexByName, strippedName, stationObj);

                if (normPref) {
                    addIndex(stationIndexByPrefAndName, `${normPref}:${normName}`, stationObj);
                    addIndex(stationIndexByPrefAndName, `${normPref}:${strippedName}`, stationObj);
                }
            }
        });

        console.log(`【サーバー】防災科研CSV読み込み完了: ${stations.length} 件`);
    } catch (e) {
        console.error('【エラー】stations.csv 読み込み失敗:', e && e.stack ? e.stack : e);
    }
}

loadStationsCsv();

// ==========================================
// 4. リアルタイム震度状態管理（履歴フォールバックなし）
// ==========================================
let activeLiveEvent = null; // { id, timeMs, timeIso, epicenter, intensity, magnitude, type, points }
let testOverrideUntilMs = 0;

let latestEEW = {
    type: "Forecast",
    epicenter: "待機中",
    intensity: "-",
    magnitude: "-",
    time: "--:--",
    sourceEventTime: null,
    isLivePoints: false,
    activePointsCount: 0,
    matchedStationsCount: 0,
    streamMode: "polling"
};

function convertScaleToString(scale) {
    switch (scale) {
        case 10: return "1";
        case 20: return "2";
        case 30: return "3";
        case 40: return "4";
        case 45: return "5弱";
        case 50: return "5強";
        case 55: return "6弱";
        case 60: return "6強";
        case 70: return "7";
        default: return "-";
    }
}

function syncStationColor(stationObj) {
    const rgb = getColorByScale(stationObj.scale);
    stationObj.measuredScale = stationObj.scale / 10;
    stationObj.colorRgb = { r: rgb.r, g: rgb.g, b: rgb.b };
    stationObj.colorHex = rgbToHex(rgb);
}

function resetStationScales() {
    for (let i = 0; i < stations.length; i++) {
        stations[i].scale = 0;
        stations[i].updatedAt = null;
        syncStationColor(stations[i]);
    }
}

function parseQuakeTimeMs(item) {
    const rawTime =
        (item && item.earthquake && item.earthquake.time) ||
        (item && item.time) ||
        null;
    if (!rawTime || typeof rawTime !== 'string') return null;

    const normalized = rawTime.includes('T') ? rawTime : rawTime.replace(/\//g, '-').replace(' ', 'T');
    const parsed = Date.parse(normalized);
    if (!isNaN(parsed)) return parsed;

    const fallback = Date.parse(rawTime);
    return isNaN(fallback) ? null : fallback;
}

function findCandidateStations(pointPref, pointAddr) {
    const normPref = normalizePref(pointPref);
    const normAddr = normalizeName(pointAddr);
    const strippedAddr = stripAdministrativeSuffix(pointAddr);

    if (!normAddr && !strippedAddr) return [];

    if (normPref) {
        const exactPref = stationIndexByPrefAndName.get(`${normPref}:${normAddr}`);
        if (exactPref && exactPref.length > 0) return exactPref;

        const strippedPref = stationIndexByPrefAndName.get(`${normPref}:${strippedAddr}`);
        if (strippedPref && strippedPref.length > 0) return strippedPref;
    }

    const exactName = stationIndexByName.get(normAddr);
    if (exactName && exactName.length > 0) {
        if (!normPref) return exactName;
        const filtered = exactName.filter(st => !st.pref || normalizePref(st.pref) === normPref);
        if (filtered.length > 0) return filtered;
    }

    const strippedName = stationIndexByName.get(strippedAddr);
    if (strippedName && strippedName.length > 0) {
        if (!normPref) return strippedName;
        const filtered = strippedName.filter(st => !st.pref || normalizePref(st.pref) === normPref);
        if (filtered.length > 0) return filtered;
    }

    const partialMatches = [];
    for (let i = 0; i < stations.length; i++) {
        const st = stations[i];
        if (normPref && st.pref && normalizePref(st.pref) !== normPref) continue;

        const stNorm = normalizeName(st.name);
        const stStripped = stripAdministrativeSuffix(st.name);
        if (stNorm.length < 2 && stStripped.length < 2) continue;

        const hit =
            (stNorm.length >= 2 && (normAddr.includes(stNorm) || stNorm.includes(normAddr))) ||
            (stStripped.length >= 2 && (strippedAddr.includes(stStripped) || stStripped.includes(strippedAddr)));

        if (hit) {
            partialMatches.push(st);
        }
    }

    return partialMatches;
}

function applyExactLivePoints(points, eventTimeIso) {
    resetStationScales();
    if (!Array.isArray(points) || points.length === 0) {
        return 0;
    }

    let matchedCount = 0;

    for (let i = 0; i < points.length; i++) {
        const pt = points[i];
        if (!pt || typeof pt.scale !== 'number' || pt.scale <= 0) continue;

        const candidates = findCandidateStations(pt.pref || '', pt.addr || '');
        if (candidates.length === 0) continue;

        for (let j = 0; j < candidates.length; j++) {
            const st = candidates[j];
            if (st.inactive) continue;
            if (pt.scale > st.scale) {
                st.scale = pt.scale;
                st.updatedAt = eventTimeIso;
                syncStationColor(st);
                matchedCount++;
            }

            // K-NET / KiK-net 等の同座標・同名ペアのみ同期
            const normName = normalizeName(st.name);
            const normPref = normalizePref(st.pref);
            for (let k = 0; k < stations.length; k++) {
                const other = stations[k];
                if (other === st || other.inactive) continue;
                const sameCoord = Math.abs(other.lat - st.lat) < 0.002 && Math.abs(other.lon - st.lon) < 0.002;
                const sameName = normName && normalizeName(other.name) === normName && normalizePref(other.pref) === normPref;
                if ((sameCoord || sameName) && pt.scale > other.scale) {
                    other.scale = pt.scale;
                    other.updatedAt = eventTimeIso;
                    syncStationColor(other);
                }
            }
        }
    }

    return matchedCount;
}

function ingestRealtimeItem(item, sourceLabel) {
    if (Date.now() < testOverrideUntilMs) return;
    if (!item || typeof item !== 'object') return;

    const issueType = (item.issue && item.issue.type === "EmergencyWarning") ? "Warning" : "Forecast";
    const hypo = item.earthquake && item.earthquake.hypocenter;
    const epicenterName = (hypo && hypo.name) || "不明";
    const maxScale = (item.earthquake && item.earthquake.maxScale) || 0;
    const intensityStr = convertScaleToString(maxScale);
    const magnitude = hypo ? hypo.magnitude : -1;
    const magStr = (typeof magnitude === 'number' && magnitude >= 0) ? magnitude.toFixed(1) : "-";
    const rawTime = (item.earthquake && item.earthquake.time) || item.time || null;
    const eventTimeMs = parseQuakeTimeMs(item);
    const ageMs = eventTimeMs !== null ? (Date.now() - eventTimeMs) : Infinity;

    const isFresh551 =
        item.code === 551 &&
        Array.isArray(item.points) &&
        item.points.length > 0 &&
        eventTimeMs !== null &&
        ageMs <= REALTIME_POINT_MAX_AGE_MS;

    if (isFresh551) {
        const eventTimeIso = new Date(eventTimeMs).toISOString();
        activeLiveEvent = {
            id: item.id || rawTime || String(eventTimeMs),
            timeMs: eventTimeMs,
            timeIso: eventTimeIso,
            points: item.points
        };
        const matched = applyExactLivePoints(item.points, eventTimeIso);
        latestEEW = {
            type: issueType,
            epicenter: epicenterName,
            intensity: intensityStr,
            magnitude: magStr,
            time: rawTime || "--:--",
            sourceEventTime: rawTime,
            isLivePoints: true,
            activePointsCount: item.points.length,
            matchedStationsCount: matched,
            streamMode: latestEEW.streamMode
        };
        console.log(`[REALTIME 551:${sourceLabel}] ${epicenterName} points=${item.points.length} matched=${matched}`);
        return;
    }

    // 期限切れ・過去イベントは即座に 0 リセット
    if (activeLiveEvent && (Date.now() - activeLiveEvent.timeMs) > REALTIME_POINT_MAX_AGE_MS) {
        activeLiveEvent = null;
        resetStationScales();
    }

    if (!activeLiveEvent) {
        resetStationScales();
        latestEEW = {
            type: issueType,
            epicenter: epicenterName,
            intensity: intensityStr,
            magnitude: magStr,
            time: rawTime || "--:--",
            sourceEventTime: rawTime,
            isLivePoints: false,
            activePointsCount: 0,
            matchedStationsCount: 0,
            streamMode: latestEEW.streamMode
        };
    }
}

async function pollLatestOnce() {
    if (Date.now() < testOverrideUntilMs) return;
    const url = 'https://api.p2pquake.net/v2/history?codes=551&limit=1';
    try {
        const response = await axios.get(url, {
            timeout: 8000,
            headers: { 'User-Agent': 'IQuake-Cloud-Server/2.0' }
        });
        const list = Array.isArray(response.data) ? response.data : [];
        if (list[0]) {
            ingestRealtimeItem(list[0], 'poll');
        } else {
            activeLiveEvent = null;
            resetStationScales();
        }
    } catch (error) {
        const status = error && error.response ? error.response.status : 'NO_RESPONSE';
        console.error(`【POLL失敗】status=${status} msg=${error.message}`);
    }
}

// Node 22+ 標準 WebSocket があればリアルタイムストリーム接続
function startRealtimeWebSocket() {
    if (typeof WebSocket !== 'function') {
        console.log('【WS】グローバル WebSocket 非対応のためポーリングのみで稼働します。');
        return;
    }

    let ws = null;
    let reconnectTimer = null;

    const connect = () => {
        try {
            ws = new WebSocket('wss://api.p2pquake.net/v2/ws');

            ws.onopen = () => {
                latestEEW.streamMode = 'websocket+poll';
                console.log('【WS】P2P地震情報 WebSocket に接続しました。');
            };

            ws.onmessage = (event) => {
                try {
                    const data = JSON.parse(String(event.data));
                    if (data && data.code === 551) {
                        ingestRealtimeItem(data, 'ws');
                    }
                } catch (e) {
                    console.error('【WS】JSONパース失敗:', e.message);
                }
            };

            ws.onclose = () => {
                latestEEW.streamMode = 'polling';
                if (!reconnectTimer) {
                    reconnectTimer = setTimeout(() => {
                        reconnectTimer = null;
                        connect();
                    }, 5000);
                }
            };

            ws.onerror = () => {
                // onclose で再接続
            };
        } catch (e) {
            console.error('【WS】接続例外:', e.message);
        }
    };

    connect();
}

setInterval(() => {
    if (Date.now() >= testOverrideUntilMs && activeLiveEvent && (Date.now() - activeLiveEvent.timeMs) > REALTIME_POINT_MAX_AGE_MS) {
        activeLiveEvent = null;
        resetStationScales();
        latestEEW.isLivePoints = false;
        latestEEW.activePointsCount = 0;
        latestEEW.matchedStationsCount = 0;
    }
    pollLatestOnce();
}, POLL_INTERVAL_MS);

pollLatestOnce();
startRealtimeWebSocket();

// ==========================================
// 5. APIエンドポイント
// ==========================================
app.get('/', (req, res) => {
    res.send("IQuake-Cloud Server is running and active!");
});

app.get('/api/stations', (req, res) => {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    const activeOnly = req.query.activeOnly === 'true';
    const includeInactive = req.query.includeInactive === 'true';

    let payloadStations = stations;
    if (!includeInactive) {
        payloadStations = payloadStations.filter(st => !st.inactive);
    }
    if (activeOnly) {
        payloadStations = payloadStations.filter(st => st.scale > 0);
    }

    res.json({
        stations: payloadStations,
        eew: latestEEW
    });
});

app.get('/api/eew', (req, res) => {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.json(latestEEW);
});

// テスト用: 指定秒数だけ観測点に震度色を強制反映（?scale=50&count=50&seconds=60）
app.get('/api/test-quake', (req, res) => {
    const scale = Number(req.query.scale || 50);
    const count = Math.max(1, Math.min(stations.length, Number(req.query.count || 50)));
    const seconds = Math.max(10, Math.min(300, Number(req.query.seconds || 60)));

    resetStationScales();
    let applied = 0;
    for (let i = 0; i < stations.length && applied < count; i++) {
        if (stations[i].inactive) continue;
        stations[i].scale = scale;
        stations[i].updatedAt = new Date().toISOString();
        syncStationColor(stations[i]);
        applied++;
    }

    testOverrideUntilMs = Date.now() + seconds * 1000;
    latestEEW = {
        type: scale >= 50 ? "Warning" : "Forecast",
        epicenter: "テスト震源",
        intensity: convertScaleToString(scale),
        magnitude: "6.2",
        time: new Date().toISOString(),
        sourceEventTime: new Date().toISOString(),
        isLivePoints: true,
        activePointsCount: applied,
        matchedStationsCount: applied,
        streamMode: "test-override"
    };

    res.json({ ok: true, applied, scale, seconds });
});

app.get('/api/test-clear', (req, res) => {
    testOverrideUntilMs = 0;
    resetStationScales();
    latestEEW.isLivePoints = false;
    latestEEW.activePointsCount = 0;
    latestEEW.matchedStationsCount = 0;
    res.json({ ok: true });
});

app.listen(PORT, () => {
    console.log(`IQuake-Cloud 中継サーバーがポート ${PORT} で稼働中`);
});