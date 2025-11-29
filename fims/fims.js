import mqtt from "mqtt";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import crypto from "crypto";
import readline from "readline";
import yargs from "yargs";
import jwt from "jsonwebtoken";
import axios from "axios";  // すでにあればOK

const SDSP_URL = process.env.SDSP_URL || "http://localhost:5000";

async function checkGeofenceWithSdsp(plan) {
  const route = plan.route || {};
  try {
    const res = await axios.post(`${SDSP_URL}/api/geofence/check`, {
      flightPlanId: plan.flightPlanId,
      route,
    }, {
      timeout: 2000,
    });

    return res.data; // { ok, allowed, noFlyHits, ... }
  } catch (e) {
    // SDSP落ちててもFIMS全体を止めない
    logFIMS("SDSP_ERROR", {
      traceId,                          // ★ 追加
      flightPlanId: plan.flightPlanId,
      url: `${SDSP_URL}/api/geofence/check`, // ★ 追加
      err: e.message,
      code: e.code || null,             // ECONNREFUSED などが入る場合用
    });

    return { ok: false, allowed: true, noFlyHits: [], error: e.message };
  }
}


// ------------------------------
// argv
// ------------------------------
const argv = yargs(process.argv.slice(2))
  .option("analyze", { type: "boolean", default: false })
  .option("broker", { type: "string", default: "mqtt://localhost:1883" })
  .help()
  .parse();

const BROKER_URL = argv.broker;

// ------------------------------
// paths
// ------------------------------
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const LOGDIR = path.join(__dirname, "../logs");
fs.mkdirSync(LOGDIR, { recursive: true });
const LOGFILE = path.join(LOGDIR, `fims.ndjson`);

function nowISO() { return new Date().toISOString(); }

function logFIMS(msg, extra = {}) {
  const entry = { ts: nowISO(), source: "FIMS", msg, ...extra };
  try {
    fs.appendFileSync(LOGFILE, JSON.stringify(entry) + "\n");
    console.log(`[FIMS LOG] ${msg}`, extra);
  } catch (e) {
    console.error("[FIMS LOG WRITE ERROR]", e.message);
  }
}

function ensureTraceId(evt) {
  return evt?.traceId || `tr-${crypto.randomUUID()}`;
}

// ------------------------------
// security
// ------------------------------
const JWT_SECRET = process.env.JWT_SECRET || "dev-demo-secret";
const HMAC_SECRET = process.env.HMAC_SECRET || "dev-demo-hmac";

function stableStringify(obj) {
  if (obj === null || typeof obj !== "object") return JSON.stringify(obj);
  if (Array.isArray(obj)) return "[" + obj.map(stableStringify).join(",") + "]";
  const keys = Object.keys(obj).sort();
  return "{" + keys.map(k => JSON.stringify(k) + ":" + stableStringify(obj[k])).join(",") + "}";
}

function signHmac(obj) {
  const msg = stableStringify(obj);
  const mac = crypto.createHmac("sha256", HMAC_SECRET).update(msg).digest("base64");
  return mac.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function verifyJwtEnvelope(envelope) {
  const token = envelope.jwt;
  if (!token) {
    logFIMS("AUTH_FAIL", { reason: "missing jwt" });
    return false;
  }
  try {
    //envelope.user = jwt.verify(token, JWT_SECRET);
    const decoded = jwt.verify(token, JWT_SECRET);//正しい場合header/payload/signature）のpayloadをJSオブジェクトとして返す
    envelope._user = decoded; // 
    return true;
  } catch (e) {
    logFIMS("AUTH_FAIL", { reason: "invalid jwt", err: e.message });
    return false;
  }
}

function verifyHmacEnvelope(envelope) {
  const { sig, ...unsigned } = envelope;
  if (!sig) {
    logFIMS("AUTH_FAIL", { reason: "missing hmac" });
    return false;
  }
  const expected = signHmac(unsigned);//自分でも同じ計算をして「本来あるべきsig」を作る
  if (sig !== expected) {
    logFIMS("AUTH_FAIL", { reason: "invalid hmac" });
    return false;
  }
  return true;
}

// ------------------------------
// core state
// ------------------------------
const peers = new Map();     // name -> true
const activePlans = [];      // conflict detector用

function parseIsoOrNull(v) {
  if (!v) return null;
  const d = new Date(v);
  return isNaN(d.getTime()) ? null : d;
}
function isTimeOverlap(aStart, aEnd, bStart, bEnd) {
  if (!aStart || !aEnd || !bStart || !bEnd) return true;
  return aStart <= bEnd && bStart <= aEnd;
}
function isAltOverlap(aMin, aMax, bMin, bMax) {
  if (
    typeof aMin !== "number" || typeof aMax !== "number" ||
    typeof bMin !== "number" || typeof bMax !== "number"
  ) return true;
  return aMin <= bMax && bMin <= aMax;
}
function isConflict(planA, planB) {
  return isTimeOverlap(planA.tStart, planA.tEnd, planB.tStart, planB.tEnd) &&
         isAltOverlap(planA.altMin, planA.altMax, planB.altMin, planB.altMax);
}

// ------------------------------
// handlers
// ------------------------------
function handleRegister(envelope) {
  if (!verifyHmacEnvelope(envelope)) return;  // ★先にHMAC
  if (!verifyJwtEnvelope(envelope)) return;   // ★後でJWT

  const { payload } = envelope || {};
  const { name } = payload || {};
  if (!name) return;

  peers.set(name, true);
  logFIMS("REGISTER_IN", { who: name });
  console.log("[FIMS] peers now:", [...peers.keys()]);
}

async function handleEvent(envelope, mqttClient) {
if (!verifyHmacEnvelope(envelope)) return;  // ★先にHMAC
if (!verifyJwtEnvelope(envelope)) return;   // ★後でJWT

  const evt = envelope;
  const { source, type, ts } = evt || {};
  if (!source || !type || ts == null) return;

  const traceId = ensureTraceId(evt);
  evt.traceId = traceId;

  // filedが来たら activePlans に保存＋conflictチェック
  if (evt.type === "FLIGHT_PLAN_FILED" && evt.payload) {
    const plan = evt.payload;
    const route = plan.route || {};

    const newPlan = {
      flightPlanId: plan.flightPlanId || "(unknown)",
      who: evt.source || "(unknown UASSP)",
      route,
      tStart: parseIsoOrNull(route.tStart),
      tEnd: parseIsoOrNull(route.tEnd),
      altMin: route.altMin,
      altMax: route.altMax,
    };
    // ★ ここで SDSP に問い合わせ
    const sdsp = await checkGeofenceWithSdsp(plan, traceId);

    logFIMS("SDSP_GEOFENCE_RESULT", {
      traceId,
      flightPlanId: newPlan.flightPlanId,
      who: newPlan.who,
      ok: sdsp.ok,
      allowed: sdsp.allowed,
      noFlyHits: sdsp.noFlyHits,
    });

    // Geofence でブロックされた場合は、ここで reject して return
    if (!sdsp.allowed) {
      logFIMS("FLIGHT_PLAN_REJECTED", {
        traceId,
        flightPlanId: newPlan.flightPlanId,
        reason: "GEOFENCE_BLOCKED",
      });
      // ★★ ここから追加 ★★
      const rejBody = {
        source: "FIMS",
        type: "PLAN_REJECTED",
        traceId,
        payload: {
          flightPlanId: plan.flightPlanId,
          reason: "GEOFENCE_BLOCKED",
        },
        ts: Date.now(),
      };
      const sig = signHmac(rejBody);
      const envelope = { ...rejBody, sig };

      // 申請元だけに返す（UASSP_A）
      mqttClient.publish(`utm/notify/${evt.source}`, JSON.stringify(envelope));
      // ★★ ここまで ★★

      // activePlans.push(...) はしない
      // 他 peer への NOTIFY_OUT もしない（= return して終わり）
      // activePlans にも入れないし、NOTIFY もしない
      return;
    }

    // ここから先は「Geofence OK な計画だけ」が通過する
    logFIMS("FLIGHT_PLAN_FILED_IN", {
      traceId,
      flightPlanId: newPlan.flightPlanId,
      who: newPlan.who,
    });
   

    const conflicts = [];
    for (const p of activePlans) if (isConflict(p, newPlan)) conflicts.push(p);
    if (conflicts.length) {
      console.log("[FIMS][CONFLICT] new:", newPlan.who, newPlan.flightPlanId,
        "with:", conflicts.map(c => `${c.who}:${c.flightPlanId}`).join(", "));
    }
    activePlans.push(newPlan);
  }

  // notifyを各peerへpublish
  for (const name of peers.keys()) {
    if (name === evt.source) continue;

    const flightPlanId =
      evt.payload?.flightPlanId ||
      evt.flightPlanId ||
      evt.payload?.subject?.flightPlanId ||
      "(unknown)";

    logFIMS("NOTIFY_OUT", {
      traceId,
      flightPlanId,
      to: name,
      originalType: evt.type,
    });

    //const body = { ...evt, traceId };
    // ★ まずベースになるオブジェクトを作る
    const base = { ...evt, traceId };

    // ★ 署名対象から除外したいフィールドを消す
    const unsigned = { ...base };
    delete unsigned.sig;     // もともと入っていた sig は使わない
    delete unsigned._user;   // JWT検証の内部情報も署名対象外にする

  // ★ デバッグ用に unsigned を表示
    console.log("[DEBUG FIMS HMAC unsigned]", JSON.stringify(unsigned));
    console.log("[DEBUG FIMS HMAC sig]", signHmac(unsigned));

    //const sig = signHmac(body);
    //const signedBody = { ...body, sig };

    // ★ 署名は「unsigned」に対してだけかける
    const sig = signHmac(unsigned);
    // ★ 最後に sig を足して送る
    const signedBody = { ...unsigned, sig };

    mqttClient.publish(`utm/notify/${name}`, JSON.stringify(signedBody));
  }
}

console.log("[FIMS] HMAC_SECRET =", HMAC_SECRET);

// ------------------------------
// MQTT main
// ------------------------------
async function main() {
  if (argv.analyze) {
    await analyzeLog();
    process.exit(0);
  }

  const mqttClient = mqtt.connect(BROKER_URL, {
    clientId: "FIMS",
    reconnectPeriod: 1000,
  });

  mqttClient.on("connect", () => {
    console.log(`[MQTT] FIMS connected ${BROKER_URL}`);
    mqttClient.subscribe("utm/register");
    mqttClient.subscribe("utm/events");
  });

  mqttClient.on("message", async (topic, msgBuf) => {
    let envelope;
    try {
      envelope = JSON.parse(msgBuf.toString("utf8")) || {};
    } catch (e) {
      logFIMS("MSG_PARSE_FAIL", { topic, err: e.message });
      return;
    }

    if (topic === "utm/register") handleRegister(envelope);
    if (topic === "utm/events") await handleEvent(envelope, mqttClient);
  });

  mqttClient.on("error", (e) => console.error("[MQTT ERROR]", e.message));
}

main().catch(e => {
  console.error("[FATAL] FIMS main failed:", e);
  process.exit(1);
});

// ------------------------------
// analyzer (元のまま)
// ------------------------------
async function analyzeLog() {
  const rl = readline.createInterface({
    input: fs.createReadStream(LOGFILE, "utf8"),
    crlfDelay: Infinity,
  });

  const countsByMsg = {};
  let firstTs = null;
  let lastTs = null;
  const byPlan = new Map();

  for await (const line of rl) {
    if (!line.trim()) continue;

    let obj;
    try { obj = JSON.parse(line); } catch { continue; }

    countsByMsg[obj.msg] = (countsByMsg[obj.msg] || 0) + 1;

    const t = new Date(obj.ts).getTime();
    if (!firstTs || t < firstTs) firstTs = t;
    if (!lastTs || t > lastTs) lastTs = t;

    const flightPlanId = obj.flightPlanId || "(unknown)";
    if (flightPlanId === "(unknown)") continue;

    if (!byPlan.has(flightPlanId)) {
      byPlan.set(flightPlanId, {
        flightPlanId,
        traceId: obj.traceId || null,
        tFiledIn: null,
        tNotifyOut: null,
        notifyToSet: new Set(),
      });
    }

    const rec = byPlan.get(flightPlanId);

    if (obj.msg === "FLIGHT_PLAN_FILED_IN") {
      rec.tFiledIn = t;
      if (obj.traceId) rec.traceId = obj.traceId;
    }

    if (obj.msg === "NOTIFY_OUT") {
      const isSlaNotify = obj.originalType === "FLIGHT_PLAN_FILED";
      if (!isSlaNotify) continue;
      if (rec.tFiledIn != null && t < rec.tFiledIn) continue;
      if (rec.tNotifyOut == null) rec.tNotifyOut = t;
      if (obj.to) rec.notifyToSet.add(obj.to);
      if (obj.traceId) rec.traceId = obj.traceId;
    }
  }

  const samples = [];
  const incomplete = [];

  for (const rec of byPlan.values()) {
    if (rec.tFiledIn != null && rec.tNotifyOut != null) {
      samples.push({
        flightPlanId: rec.flightPlanId,
        traceId: rec.traceId || "(no-trace)",
        delayMs: rec.tNotifyOut - rec.tFiledIn,
        notifyPeers: [...rec.notifyToSet],
      });
    } else {
      incomplete.push(rec);
    }
  }

  console.log("=== FIMS SLA ANALYZE ===");
  if (firstTs && lastTs) {
    console.log("期間:", new Date(firstTs).toISOString(), "〜", new Date(lastTs).toISOString());
  }
  console.log("メッセージ別件数:", countsByMsg);
  console.log("flightPlan総数:", byPlan.size);
  console.log("有効サンプル数:", samples.length);
  console.log("不完全(plan片側欠損):", incomplete.length);

  if (!samples.length) {
    console.log("SLAサンプルがありません");
    return;
  }

  const delays = samples.map(s => s.delayMs).sort((a, b) => a - b);
  const n = delays.length;

  const quant = (q) => delays[Math.floor(q * (n - 1))];
  const avg = delays.reduce((a, b) => a + b, 0) / n;

  const ms = (x) => `${Math.round(x)} ms (${(x / 1000).toFixed(3)} s)`;

  console.log("--- SLA Stats (FiledIn -> NotifyOut, only FLIGHT_PLAN_FILED) ---");
  console.log("COUNT:", n);
  console.log("MIN :", ms(delays[0]));
  console.log("AVG :", ms(avg));
  console.log("MAX :", ms(delays[n - 1]));
  console.log("P50 :", ms(quant(0.50)));
  console.log("P95 :", ms(quant(0.95)));
  console.log("P99 :", ms(quant(0.99)));

  console.log("--- Samples ---");
  for (const s of samples) {
    console.log(`flightPlanId=${s.flightPlanId} traceId=${s.traceId} delay=${ms(s.delayMs)} peers=${s.notifyPeers.join(",")}`);
  }
}
