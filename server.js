const express = require('express');
const axios = require('axios');
const fs = require('fs');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;

// リアルタイム震度として扱う最大経過時間（ミリ秒、デフォルト: 60秒）
const REALTIME_POINT_MAX_AGE_MS = Number(process.env.REALTIME_POINT_MAX_AGE_MS || 60 * 1000);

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

// ▼▼▼【位置と縦横の微調整パラメータ】▼▼▼
const X_OFFSET = 0.0;
const Y_OFFSET = 0.0;
const X_SCALE  = 1.0;
const Y_SCALE  = 1.0;

// 画面のアスペクト比（16:9 なら 16 / 9）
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
// 3. stations.csv の読み込みと座標変換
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

        console.log(`【サーバー】防災科研CSVの読み込みが完了しました。総観測点数: ${stations.length} 件`);
    } catch (e) {
        console.error('【エラー】stations.csv の読み込みに失敗しました:', e && e.stack ? e.stack : e);
    }
}

loadStationsCsv();

// ==========================================
// 4. P2P地震情報 API からのリアルタイムデータ取得（履歴非紐づけ）
// ==========================================
let latestEEW = {
    type: "Forecast",
    epicenter: "待機中",
    intensity: "-",
    magnitude: "-",
    time: "--:--",
    sourceEventTime: null,
    isLivePoints: false,
    activePointsCount: 0,
    matchedStationsCount: 0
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

function parseQuakeTimeMs(quakeItem) {
    const rawTime =
        (quakeItem && quakeItem.earthquake && quakeItem.earthquake.time) ||
        (quakeItem && quakeItem.time) ||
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

function applyRealtimePointsOnly(points, eventTimeIso) {
    resetStationScales();
    if (!Array.isArray(points) || points.length === 0) {
        return 0;
    }

    let matchedCount = 0;
    const nowIso = eventTimeIso || new Date().toISOString();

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
                st.updatedAt = nowIso;
                syncStationColor(st);
                matchedCount++;
            }

            // 同座標・同一正規化名の観測点（K-NET / KiK-net 重複）にも同じ震度と色を反映
            const normName = normalizeName(st.name);
            const normPref = normalizePref(st.pref);
            for (let k = 0; k < stations.length; k++) {
                const other = stations[k];
                if (other === st || other.inactive) continue;
                const sameCoord = Math.abs(other.lat - st.lat) < 0.002 && Math.abs(other.lon - st.lon) < 0.002;
                const sameName = normName && normalizeName(other.name) === normName && normalizePref(other.pref) === normPref;
                if ((sameCoord || sameName) && pt.scale > other.scale) {
                    other.scale = pt.scale;
                    other.updatedAt = nowIso;
                    syncStationColor(other);
                }
            }
        }
    }

    return matchedCount;
}

async function fetchEarthquakeData() {
    // 最新の1件のみ取得し、過去履歴との紐づけは行わない
    const url = 'https://api.p2pquake.net/v2/history?codes=551&limit=1';
    try {
        const response = await axios.get(url, {
            timeout: 8000,
            headers: {
                'User-Agent': 'IQuake-Cloud-Server/1.0'
            }
        });

        const list = Array.isArray(response.data) ? response.data : [];
        const latestData = list[0];

        let issueType = "Forecast";
        let epicenterName = "待機中";
        let intensityStr = "-";
        let magStr = "-";
        let timeStr = "--:--";
        let sourceEventTime = null;
        let isLivePoints = false;
        let activePointsCount = 0;
        let matchedStationsCount = 0;

        // 毎回全観測点を0へリセットしてから、最新イベントが条件を満たす場合のみ反映
        resetStationScales();

        if (latestData) {
            if (latestData.issue && latestData.issue.type === "EmergencyWarning") {
                issueType = "Warning";
            }

            const hypo = latestData.earthquake && latestData.earthquake.hypocenter;
            if (hypo) {
                epicenterName = hypo.name || "不明";
            }

            const maxScale = (latestData.earthquake && latestData.earthquake.maxScale) || 0;
            intensityStr = convertScaleToString(maxScale);

            const magnitude = hypo ? hypo.magnitude : -1;
            magStr = (typeof magnitude === 'number' && magnitude >= 0) ? magnitude.toFixed(1) : "-";

            const rawTime = (latestData.earthquake && latestData.earthquake.time) || null;
            timeStr = rawTime || "--:--";
            sourceEventTime = rawTime;

            const eventTimeMs = parseQuakeTimeMs(latestData);
            const ageMs = eventTimeMs !== null ? (Date.now() - eventTimeMs) : Infinity;
            const hasPoints = latestData.code === 551 && Array.isArray(latestData.points) && latestData.points.length > 0;

            if (hasPoints && ageMs <= REALTIME_POINT_MAX_AGE_MS) {
                activePointsCount = latestData.points.length;
                const eventTimeIso = eventTimeMs !== null ? new Date(eventTimeMs).toISOString() : new Date().toISOString();
                matchedStationsCount = applyRealtimePointsOnly(latestData.points, eventTimeIso);
                isLivePoints = true;
                console.log(`[リアルタイム震度反映] ${epicenterName} points=${activePointsCount}, matched=${matchedStationsCount}`);
            } else {
                console.log(`[リアルタイム震度待機] 過去情報または対象外のため観測点震度を0に維持 (ageMs=${Math.round(ageMs)})`);
            }

            console.log(`[地震情報更新] ${issueType} - 震源: ${epicenterName}, 最大震度: ${intensityStr}`);
        }

        latestEEW = {
            type: issueType,
            epicenter: epicenterName,
            intensity: intensityStr,
            magnitude: magStr,
            time: timeStr,
            sourceEventTime: sourceEventTime,
            isLivePoints: isLivePoints,
            activePointsCount: activePointsCount,
            matchedStationsCount: matchedStationsCount
        };
    } catch (error) {
        resetStationScales();
        const status = error && error.response ? error.response.status : 'NO_RESPONSE';
        const body = error && error.response && error.response.data ? JSON.stringify(error.response.data).slice(0, 300) : '';
        console.error(`地震情報の取得に失敗しました: status=${status}, message=${error.message}, body=${body}`);
    }
}

setInterval(fetchEarthquakeData, 10000);
fetchEarthquakeData();

// ==========================================
// 5. APIエンドポイントの設定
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

// ==========================================
// 6. サーバー起動
// ==========================================
app.listen(PORT, () => {
    console.log(`IQuake-Cloud 中継サーバーがポート ${PORT} で稼働中`);
});