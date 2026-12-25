const express = require('express');
const axios = require('axios');
const fs = require('fs');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;

// 地震発生から何ミリ秒間、観測点震度（scale）を保持するか（デフォルト: 30分）
const STATION_SCALE_TTL_MS = Number(process.env.STATION_SCALE_TTL_MS || 30 * 60 * 1000);

app.use(express.json());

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
    const latSpan = MAX_LAT - MIN_LAT; // 30.0
    const lonSpan = MAX_LNG - MIN_LNG; // 32.0
    const centerLat = (MIN_LAT + MAX_LAT) / 2; // 35.0

    const latRad = (lat * Math.PI) / 180;
    const centerRad = (centerLat * Math.PI) / 180;

    // 緯度による経度1度あたりの実距離比（cos補正）
    const cosRatio = Math.cos(latRad) / Math.cos(centerRad);

    // 16:9 画面上で緯度・経度の実距離比率が歪まないように合わせる係数
    const aspectRatioFix = (latSpan / lonSpan) * (1 / VIEWPORT_ASPECT);

    const normX = (lon - MIN_LNG) / lonSpan;
    const normY = 1.0 - (lat - MIN_LAT) / latSpan;

    const x = 0.5 + (normX - 0.5) * cosRatio * aspectRatioFix * X_SCALE + X_OFFSET;
    const y = 0.5 + (normY - 0.5) * Y_SCALE + Y_OFFSET;

    return { x, y };
}

// 文字列正規化（表記ゆれ・全角半角・行政区画サフィックス吸収用）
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

// ==========================================
// 2. stations.csv の読み込みと座標変換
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

try {
    const csvPath = path.join(__dirname, 'stations.csv');
    if (fs.existsSync(csvPath)) {
        const rawContent = fs.readFileSync(csvPath, 'utf8');
        const lines = rawContent.split(/\r?\n/);

        lines.forEach((line) => {
            if (!line.trim() || line.startsWith('#')) return;

            const cols = line.split(',').map(c => c.trim().replace(/^"|"$/g, ''));
            if (cols.length < 9) return;

            const network = cols[0];        // K-NET / KiK-net
            const code = cols[1];           // 観測点コード (例: ABSH01)
            const name = cols[2];           // 観測点名 (例: 雄武)
            const romaji = cols[3] || "";   // ローマ字 (例: OMU)
            const lat = parseFloat(cols[4]); // 緯度
            const lon = parseFloat(cols[5]); // 経度
            const pref = cols[8] || "";     // 都道府県名 (例: 北海道)
            const status = cols[9] || "";   // 機種 / 休止状態

            if (code && !isNaN(lat) && !isNaN(lon)) {
                const pos = convertLatLonToPosition(lat, lon);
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
    } else {
        console.warn('【警告】stations.csv が見つかりません。');
    }
} catch (e) {
    console.error('【エラー】stations.csv の読み込みに失敗しました:', e);
}

// ==========================================
// 3. P2P地震情報 API からのリアルタイムデータ取得
// ==========================================
let latestEEW = {
    type: "Forecast",
    epicenter: "待機中",
    intensity: "-",
    magnitude: "-",
    time: "--:--",
    sourceEventTime: null,
    activePointsCount: 0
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

// 全観測点の震度を一旦リセット
function resetStationScales() {
    for (let i = 0; i < stations.length; i++) {
        stations[i].scale = 0;
        stations[i].updatedAt = null;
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

// 1つの point に対して候補観測点を検索（都道府県一致を最優先）
function findCandidateStations(pointPref, pointAddr) {
    const normPref = normalizePref(pointPref);
    const normAddr = normalizeName(pointAddr);
    const strippedAddr = stripAdministrativeSuffix(pointAddr);

    if (!normAddr && !strippedAddr) return [];

    // 1. 都道府県 + 完全一致
    if (normPref) {
        const exactPref = stationIndexByPrefAndName.get(`${normPref}:${normAddr}`);
        if (exactPref && exactPref.length > 0) return exactPref;

        const strippedPref = stationIndexByPrefAndName.get(`${normPref}:${strippedAddr}`);
        if (strippedPref && strippedPref.length > 0) return strippedPref;
    }

    // 2. 名称のみの完全一致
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

    // 3. 住所文字列に観測点名が含まれる／観測点名が住所に含まれる部分一致（誤爆防止のため2文字以上）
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

// P2P地震情報 points 配列から各観測点の scale を更新
function applyPointsToStations(points, eventTimeIso) {
    resetStationScales();
    if (!Array.isArray(points) || points.length === 0) {
        return 0;
    }

    let matchedCount = 0;
    const nowIso = eventTimeIso || new Date().toISOString();

    for (let i = 0; i < points.length; i++) {
        const pt = points[i];
        if (!pt || typeof pt.scale !== 'number' || pt.scale <= 0) continue;

        const pointScale = pt.scale;
        const pointAddr = pt.addr || '';
        const pointPref = pt.pref || '';

        const candidates = findCandidateStations(pointPref, pointAddr);
        if (candidates.length > 0) {
            for (let j = 0; j < candidates.length; j++) {
                const st = candidates[j];
                if (pointScale > st.scale) {
                    st.scale = pointScale;
                    st.updatedAt = nowIso;
                    matchedCount++;
                }
            }
        }
    }

    console.log(`[観測点震度反映] points件数: ${points.length}, 反映件数: ${matchedCount}`);
    return matchedCount;
}

async function fetchEarthquakeData() {
    const url = 'https://api.p2pquake.net/v2/history?codes=551&limit=10';
    try {
        const response = await axios.get(url, {
            timeout: 5000
        });

        const historyList = Array.isArray(response.data) ? response.data : [];
        const latestData = historyList[0];

        let issueType = "Forecast";
        let epicenterName = "待機中";
        let intensityStr = "-";
        let magStr = "-";
        let timeStr = "--:--";
        let sourceEventTime = null;

        if (latestData) {
            if (latestData.issue && latestData.issue.type === "EmergencyWarning") {
                issueType = "Warning";
            }

            if (latestData.earthquake && latestData.earthquake.hypocenter) {
                epicenterName = latestData.earthquake.hypocenter.name || "不明";
            }

            let maxScale = 0;
            if (latestData.earthquake) {
                maxScale = latestData.earthquake.maxScale || 0;
            }
            intensityStr = convertScaleToString(maxScale);

            let magnitude = -1;
            if (latestData.earthquake && latestData.earthquake.hypocenter) {
                magnitude = latestData.earthquake.hypocenter.magnitude;
            }
            magStr = (typeof magnitude === 'number' && magnitude >= 0) ? magnitude.toFixed(1) : "-";

            if (latestData.earthquake) {
                timeStr = latestData.earthquake.time || "--:--";
                sourceEventTime = latestData.earthquake.time || null;
            }

            console.log(`[地震情報更新] ${issueType} - 震源: ${epicenterName}, 最大震度: ${intensityStr}`);
        }

        const quakeWithPoints = historyList.find(
            item => item && item.code === 551 && Array.isArray(item.points) && item.points.length > 0
        );

        let activePointsCount = 0;
        if (quakeWithPoints) {
            const eventTimeMs = parseQuakeTimeMs(quakeWithPoints);
            const isFresh = eventTimeMs === null || (Date.now() - eventTimeMs) <= STATION_SCALE_TTL_MS;

            if (isFresh) {
                const eventTimeIso = eventTimeMs !== null ? new Date(eventTimeMs).toISOString() : new Date().toISOString();
                activePointsCount = applyPointsToStations(quakeWithPoints.points, eventTimeIso);
            } else {
                resetStationScales();
                console.log(`[観測点震度リセット] 最新の551データがTTL(${STATION_SCALE_TTL_MS}ms)を超過しているためscaleを0に戻しました。`);
            }
        } else {
            resetStationScales();
        }

        latestEEW = {
            type: issueType,
            epicenter: epicenterName,
            intensity: intensityStr,
            magnitude: magStr,
            time: timeStr,
            sourceEventTime: sourceEventTime,
            activePointsCount: activePointsCount
        };
    } catch (error) {
        const status = error.response ? error.response.status : 'NO_RESPONSE';
        console.error(`地震情報の取得に失敗しました: status=${status}, message=${error.message}`);
    }
}

        // 観測点ごとの震度（points）を持つ最新の地震情報（code === 551）を検索
        const quakeWithPoints = historyList.find(
            item => item && item.code === 551 && Array.isArray(item.points) && item.points.length > 0
        );

        let activePointsCount = 0;
        if (quakeWithPoints) {
            const eventTimeMs = parseQuakeTimeMs(quakeWithPoints);
            const isFresh = eventTimeMs === null || (Date.now() - eventTimeMs) <= STATION_SCALE_TTL_MS;

            if (isFresh) {
                const eventTimeIso = eventTimeMs !== null ? new Date(eventTimeMs).toISOString() : new Date().toISOString();
                activePointsCount = applyPointsToStations(quakeWithPoints.points, eventTimeIso);
            } else {
                resetStationScales();
                console.log(`[観測点震度リセット] 最新の551データがTTL(${STATION_SCALE_TTL_MS}ms)を超過しているためscaleを0に戻しました。`);
            }
        } else {
            resetStationScales();
        }

        latestEEW = {
            type: issueType,
            epicenter: epicenterName,
            intensity: intensityStr,
            magnitude: magStr,
            time: timeStr,
            sourceEventTime: sourceEventTime,
            activePointsCount: activePointsCount
        };
    } catch (error) {
        console.error("地震情報の取得に失敗しました:", error.message);
    }
}

setInterval(fetchEarthquakeData, 10000);
fetchEarthquakeData();

// ==========================================
// 4. APIエンドポイントの設定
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
// 5. サーバー起動
// ==========================================
app.listen(PORT, () => {
    console.log(`IQuake-Cloud 中継サーバーがポート ${PORT} で稼働中`);
});