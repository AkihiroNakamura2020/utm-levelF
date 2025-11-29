import express from "express";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import crypto from "crypto";
import yargs from "yargs";
import Ajv from "ajv";
import addFormats from "ajv-formats";
import readline from "readline";
import jwt from "jsonwebtoken";
import mqtt from "mqtt";

// ------------------------------
// utils
// ------------------------------
function newTraceId() {
  return `tr-${crypto.randomUUID()}`;
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const argv = yargs(process.argv.slice(2))
  .option("name", { type: "string", default: "UASSP_A" })
  .option("port", { type: "number", default: 4001 })
  .option("broker", { type: "string", default: "mqtt://localhost:1883" })
  .option("analyze", { type: "boolean", default: false })
  .help()
  .parse();

const app = express();
app.use(express.json({ limit: "1mb" }));

const PORT = argv.port;
const NAME = argv.name;
const BROKER_URL = argv.broker;

// ------------------------------
// security (same as before)
// ------------------------------
const JWT_SECRET = process.env.JWT_SECRET || "dev-demo-secret";
const HMAC_SECRET = process.env.HMAC_SECRET || "dev-demo-hmac";

function stableStringify(obj) {//キーの順番が安定したJSON文字列
  if (obj === null || typeof obj !== "object") return JSON.stringify(obj);
  if (Array.isArray(obj)) return "[" + obj.map(stableStringify).join(",") + "]";
  const keys = Object.keys(obj).sort();
  return "{" + keys.map(k => JSON.stringify(k) + ":" + stableStringify(obj[k])).join(",") + "}";
}

function signHmac(obj) {
  const msg = stableStringify(obj);              // キーの順番が安定したJSON文字列を作り、その後署名
  const mac = crypto.createHmac("sha256", HMAC_SECRET).update(msg).digest("base64");
  return mac.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function verifyHmac(envelope) {
  const { sig, _user, ...unsigned } = envelope; // _user も除外しておく、_user はFIMSのJWT検証情報だが、署名対象ではない
  if (!sig) return false;

   // ★ここからデバッグ
   console.log(`[DEBUG ${NAME} HMAC unsigned]`, JSON.stringify(unsigned));
   console.log(`[DEBUG ${NAME} HMAC expected]`, signHmac(unsigned));
   console.log(`[DEBUG ${NAME} HMAC actual]  `, sig);
   // ★ここまでデバッグ

  const expected = signHmac(unsigned);
  return sig === expected;
}

function makeJwt() {
  return jwt.sign(
    { sub: NAME, iss: "utm-lab", aud: "FIMS" },
    JWT_SECRET,
    { expiresIn: "1h" }
  );
}

// ------------------------------
// MQTT client
// ------------------------------
const mqttClient = mqtt.connect(BROKER_URL, {
  clientId: NAME,
  reconnectPeriod: 1000,//もし切断されても1秒ごとに自動再接続
});

mqttClient.on("connect", () => {//MQTTへの接続が成功した瞬間にやる処理
  console.log(`[MQTT] connected ${BROKER_URL} as ${NAME}`);

  // ★自分宛の通知を購読
  const myTopic = `utm/notify/${NAME}`;
  mqttClient.subscribe(myTopic);
  console.log("[MQTT] subscribed", myTopic);
});

mqttClient.on("error", (e) => console.error("[MQTT ERROR]", e.message));

// ★FIMSへ送る publish ヘルパ
function publishFims(topic, data) {
  const token = makeJwt();

  // まず jwt を載せた「署名対象ボディ」を作る
  const unsigned = { ...data, jwt: token };

  // sig は unsigned を対象に作る（jwt込み！）
  const sig = signHmac(unsigned);

  // 最後に sig を足して完成
  const envelope = { ...unsigned, sig };

  mqttClient.publish(topic, JSON.stringify(envelope));
}

// ------------------------------
// logging
// ------------------------------
const LOGDIR = path.join(__dirname, "../logs");
fs.mkdirSync(LOGDIR, { recursive: true });
const LOGFILE = path.join(LOGDIR, `${NAME}.ndjson`);
function nowISO() { return new Date().toISOString(); }

function logUASSP(msg, extra = {}) {
  const entry = { ts: nowISO(), source: NAME, msg, ...extra };
  try {
    fs.appendFileSync(LOGFILE, JSON.stringify(entry) + "\n");
    console.log(`[LOG] ${msg}`, extra);
  } catch (e) {
    console.error("[LOG WRITE ERROR]", e.message, "path:", LOGFILE);
  }
}

// ------------------------------
// schemas
// ------------------------------
const ajv = new Ajv({ allErrors: true });
addFormats(ajv);
const flightplanSchema = JSON.parse(fs.readFileSync(path.join(__dirname, "../common/schema/flightplan.schema.json")));
const eventSchema = JSON.parse(fs.readFileSync(path.join(__dirname, "../common/schema/event.schema.json")));
const validatePlan = ajv.compile(flightplanSchema);
const validateEvent = ajv.compile(eventSchema);

// ------------------------------
// state
// ------------------------------
let currentPlan = null;

// ------------------------------
// register (MQTT)
// ------------------------------
function registerToFIMS() {
  const body = {
    source: NAME,
    type: "REGISTER",
    payload: { name: NAME },
    ts: Date.now(),
  };
  publishFims("utm/register", body);
  logUASSP("REGISTER_OUT");
}

// ------------------------------
// HTTP endpoints for local sims
// ------------------------------

// Submit flight plan (pilot -> UASSP -> FIMS)
app.post("/api/flightplans", async (req, res) => {
  const plan = req.body;
  if (!validatePlan(plan)) {
    return res.status(400).json({ error: "invalid plan", details: validatePlan.errors });
  }

  currentPlan = plan;
  const traceId = newTraceId();

    //以前HTTP /register にPOSTしてた内容を、MQTT用イベント形式で作っている。
  const body = {
    source: NAME,
    type: "FLIGHT_PLAN_FILED",
    traceId,
    payload: plan,
    ts: Date.now(),
  };

  publishFims("utm/events", body);

  logUASSP("FLIGHT_PLAN_FILED_OUT", {
    traceId,
    flightPlanId: plan.flightPlanId,
  });

  res.json({ ok: true });
});

// Receive telemetry & detect deviation
app.post("/api/telemetry", async (req, res) => {
  const tel = req.body;
  res.json({ ok: true });

  if (!currentPlan) return;

  const dev = isDeviated(currentPlan, tel);
  if (!dev) return;

  const evt = {
    eventId: `evt-${Date.now()}`,
    type: "TACTICAL_DECONFLICT",
    severity: "HIGH",
    subject: {
      flightPlanId: currentPlan.flightPlanId,
      uai: currentPlan.aircraft?.uai,
    },
    advice: {
      action: "ALT_CHANGE",
      targetAlt: Math.min(currentPlan.route.altMax, tel.alt + 10),
      validForSec: 10,
    },
    trace: [{ hop: "UASSP_ORIGIN", name: NAME, t_detect: nowISO() }],
    source: NAME,
  };

  logUASSP("DEVIATION_DETECTED", { tel });

  const body = {
    source: NAME,
    type: "EVENT",
    traceId: newTraceId(),
    payload: evt,
    ts: Date.now(),
  };

  publishFims("utm/events", body);
});

// ------------------------------
// MQTT notify receiver
// ------------------------------
mqttClient.on("message", (topic, msgBuf) => {//購読しているトピックにメッセージが届いたときの処理
  const myTopic = `utm/notify/${NAME}`;//自分が購読している“自分宛の通知トピック名”を再生成
  if (topic !== myTopic) return;

  let envelope;
  try {
    envelope = JSON.parse(msgBuf.toString("utf8")) || {};//MQTTはバイナリで来るので、文字列にしてJSONとして復元
  } catch (e) {
    logUASSP("NOTIFY_PARSE_FAIL", { err: e.message });
    return;
  }

  if (!verifyHmac(envelope)) {
    logUASSP("AUTH_FAIL", {
      reason: "invalid hmac",
      from: envelope.source,
      traceId: envelope.traceId,
    });
    return;
  }

  const evt = envelope.payload ? { ...envelope.payload } : { ...envelope };//封筒のpayloadに本体があるならそれを取り出し、なければ封筒全体を本体扱い

  // ★ ここから追加 ★
  if (envelope.type === "PLAN_REJECTED") {
    const fpId = evt.flightPlanId;
    if (currentPlan && currentPlan.flightPlanId === fpId) {
      logUASSP("PLAN_REJECTED_IN", {
        flightPlanId: fpId,
        reason: evt.reason,
      });
      currentPlan = null;   // ← これで以後の telemetry は無視される
    } else {
      logUASSP("PLAN_REJECTED_IN_OTHER", {
        flightPlanId: fpId,
        reason: evt.reason,
      });
    }
    return; // このイベントはここで処理終わり
  }
  // ★ 追加ここまで ★


  if (!Array.isArray(evt.trace)) evt.trace = [];
  evt.trace.push({ hop: "UASSP_PEER", name: NAME, t_peer_in: nowISO() });

  logUASSP("NOTIFY_IN", {
    traceId: envelope.traceId,
    eventId: evt.eventId,
    trace: evt.trace,
  });
});

// ------------------------------
// deviation math (unchanged)
// ------------------------------
function isDeviated(plan, tel) {
  const dist2seg = distancePointToSegment(plan.route.start, plan.route.end, [tel.lon, tel.lat]);
  const horizThreshold = 30; // meters
  const altOk = tel.alt >= plan.route.altMin && tel.alt <= plan.route.altMax;
  return dist2seg > horizThreshold || !altOk;
}

function haversine(a, b) {
  const R = 6371000;
  const toRad = d => d * Math.PI / 180;
  const [lon1, lat1] = a, [lon2, lat2] = b;
  const dLat = toRad(lat2 - lat1), dLon = toRad(lon2 - lon1);
  const h = Math.sin(dLat/2)**2 + Math.cos(toRad(lat1))*Math.cos(toRad(lat2))*Math.sin(dLon/2)**2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

function distancePointToSegment(p1, p2, p) {
  const d1 = haversine(p1, p), d2 = haversine(p2, p), d12 = haversine(p1, p2);
  if (d12 === 0) return d1;
  const proj = Math.max(0, Math.min(1, (d12**2 + d1**2 - d2**2) / (2*d12**2)));
  const closest = [ p1[0] + (p2[0]-p1[0]) * proj, p1[1] + (p2[1]-p1[1]) * proj ];
  return haversine(closest, p);
}

// ------------------------------
// analyzer (unchanged)
// ------------------------------
async function analyzeLog() {
  const rl = readline.createInterface({
    input: fs.createReadStream(LOGFILE, "utf8"),
    crlfDelay: Infinity,
  });

  const countsByMsg = {};
  let firstTs = null, lastTs = null;

  for await (const line of rl) {
    if (!line.trim()) continue;

    let obj;
    try { obj = JSON.parse(line); } catch { continue; }

    countsByMsg[obj.msg] = (countsByMsg[obj.msg] || 0) + 1;

    const t = new Date(obj.ts).getTime();
    if (!firstTs || t < firstTs) firstTs = t;
    if (!lastTs || t > lastTs) lastTs = t;
  }

  console.log("=== LOG SUMMARY ===");
  console.log("期間:", new Date(firstTs).toISOString(), "〜", new Date(lastTs).toISOString());
  console.log("メッセージ別件数:", countsByMsg);
}


console.log(`[${NAME}] HMAC_SECRET =`, HMAC_SECRET);

// ------------------------------
// main
// ------------------------------
async function main() {
  if (argv.analyze) {
    await analyzeLog();
    process.exit(0);
  }

  registerToFIMS();
  app.listen(PORT, () => console.log(`${NAME} listening on http://localhost:${PORT}`));//シミュレータからのHTTP入力（flightplans/telemetry）を受ける口はそのまま
  logUASSP("BOOT");
}

main().catch(e => {
  console.error("[FATAL] UASSP main failed:", e);
  process.exit(1);
});
