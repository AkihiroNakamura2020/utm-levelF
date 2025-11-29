// sdsp/sdsp.js
import express from "express";
import cors from "cors";

const app = express();
app.use(express.json());
app.use(cors());

const PORT = process.env.SDSP_PORT || 5000;
const SAMPLES = Number(process.env.SDSP_SAMPLES || 20); // ★ 追加：サンプル数

// 仮の No-Fly ゾーン（矩形）
// [minLon, minLat, maxLon, maxLat]
const NO_FLY_ZONES = [
  {
    id: "NFZ1",
    name: "Test No-Fly Zone",
    bbox: [136.88, 35.15, 136.90, 35.17], // 名古屋あたりのイメージ
  },
];

// 点がNFZに入っているかチェック
function pointInBbox(lon, lat, bbox) {
  const [minLon, minLat, maxLon, maxLat] = bbox;
  return lon >= minLon && lon <= maxLon && lat >= minLat && lat <= maxLat;
}

// start→end の線分をサンプリングして NFZ との衝突を調べる
function checkRouteAgainstNoFly(route, samples = SAMPLES) {
  const [startLon, startLat] = route.start;
  const [endLon, endLat] = route.end;

  const hits = [];

  for (const zone of NO_FLY_ZONES) {
    let hitStart = false;
    let hitEnd = false;
    let hitSegment = false;

    // まず start / end をチェック（おまけ）
    hitStart = pointInBbox(startLon, startLat, zone.bbox);
    hitEnd   = pointInBbox(endLon,   endLat,   zone.bbox);

    // 線分上をサンプリングして「途中で入ってないか」を見る
    for (let i = 1; i < samples; i++) {
      const t = i / samples; // 0〜1 の間
      const lon = startLon + (endLon - startLon) * t;
      const lat = startLat + (endLat - startLat) * t;

      if (pointInBbox(lon, lat, zone.bbox)) {
        hitSegment = true;
        break; // 1回でも入れば「当たり」とみなして終了
      }
    }

    if (hitStart || hitEnd || hitSegment) {
      const where = [];
      if (hitStart)   where.push("start");
      if (hitSegment) where.push("segment"); // 途中でかすった
      if (hitEnd)     where.push("end");

      hits.push({
        id: zone.id,
        name: zone.name,
        where, // ["segment"] だけ、["start","segment"] など
      });
    }
  }

  return hits;
}

// FIMS から呼ばれるAPI
app.post("/api/geofence/check", (req, res) => {
  const { flightPlanId, route } = req.body || {};
  if (!route || !Array.isArray(route.start) || !Array.isArray(route.end)) {
    return res.status(400).json({ ok: false, error: "invalid route" });
  }

  const hits = checkRouteAgainstNoFly(route);

  res.json({
    ok: true,
    flightPlanId: flightPlanId || "(unknown)",
    noFlyHits: hits,              // 空ならOK、1つ以上あればNG
    allowed: hits.length === 0,   // true = 飛行許可, false = 禁止
  });
});

app.listen(PORT, () => {
  console.log(`[SDSP] listening on http://localhost:${PORT}`);
});
