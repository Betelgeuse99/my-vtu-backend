/**
 * Alrahuzdata VTU API client
 * Docs: https://documenter.getpostman.com/view/18957639/2s9YR6buRK
 *
 * Auth: Token header (Authorization: Token <API_KEY>)
 * Base: https://alrahuzdata.com.ng/api/
 *
 * Endpoints:
 *   GET  /user/               — wallet balance
 *   POST /data/               — buy data
 *   GET  /data/               — all data transactions
 *   GET  /data/{id}           — query data transaction
 *   POST /topup/              — buy airtime
 *   POST /epin/               — buy education pin
 *   POST /billpayment/        — pay electricity
 *   GET  /billpayment/{id}    — query bill payment
 *   POST /cablesub/           — buy cable subscription
 *   GET  /cablesub/{id}       — query cable sub
 *   GET  /validateiuc         — validate IUC (smartcard)
 *   GET  /validatemeter       — validate meter
 *
 * NOTE: there is NO plans-list endpoint on the API. Plan IDs live behind the
 * website dashboard, so getDataPlans() logs into the website with the web
 * credentials (.env: ALRAHUZ_WEB_USER / ALRAHUZ_WEB_PASS) and scrapes the
 * same JSON/HTML endpoint the buy-data page uses (/ajax/load_plans/).
 */

const axios = require("axios");

const ALRAHUZ_BASE = process.env.ALRAHUZ_BASE_URL || "https://alrahuzdata.com.ng";
const ALRAHUZ_TOKEN = process.env.ALRAHUZ_API_TOKEN || process.env.ALRAHUZ_TOKEN || "";
const ALRAHUZ_WEB_USER = process.env.ALRAHUZ_WEB_USER || "";
const ALRAHUZ_WEB_PASS = process.env.ALRAHUZ_WEB_PASS || "";

// ---------------------------------------------------------------------
// API auth — same logic as supabase/functions/_shared/providers/alrahuz.ts
//
// Long-lived reseller tokens are only issued to API/Super accounts. Any
// account can exchange its username/password for a JWT via
// POST /api/v1/authorize/ (~1 year TTL), and refresh it via
// POST /api/v1/token/refresh/. Use ALRAHUZ_API_TOKEN when valid; otherwise
// (or when it is rejected with 401) fall back to the account JWT.
// ---------------------------------------------------------------------
let apiAuthCache = null; // { header, expiresAt }
let apiAuthRefresh = null;
let configuredTokenRejected = false;

function jwtExpiryMs(token) {
  try {
    const payload = String(token || "").split(".")[1] || "";
    const b64 = payload.replace(/-/g, "+").replace(/_/g, "/");
    const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
    const json = JSON.parse(Buffer.from(padded, "base64").toString("utf8"));
    return typeof json?.exp === "number" ? json.exp * 1000 : null;
  } catch {
    return null;
  }
}

async function authorizeWithPassword() {
  if (!ALRAHUZ_WEB_USER || !ALRAHUZ_WEB_PASS) {
    throw new Error("Alrahuz API credentials missing (ALRAHUZ_API_TOKEN or ALRAHUZ_WEB_USER/ALRAHUZ_WEB_PASS)");
  }
  const res = await axios.post(
    ALRAHUZ_BASE + "/api/v1/authorize/",
    { username: ALRAHUZ_WEB_USER, password: ALRAHUZ_WEB_PASS },
    { headers: { "Content-Type": "application/json" }, timeout: 15000 }
  );
  const data = res.data || {};
  const access = typeof data.access === "string" ? data.access : "";
  if (!access) throw new Error("Alrahuz authorize did not return an access token");
  if (typeof data.refresh === "string" && data.refresh) apiAuthRefresh = data.refresh;
  apiAuthCache = {
    header: "Bearer " + access,
    expiresAt: jwtExpiryMs(access) ?? Date.now() + 55 * 60 * 1000,
  };
  return apiAuthCache;
}

async function refreshAuthorization() {
  if (!apiAuthRefresh) return null;
  try {
    const res = await axios.post(
      ALRAHUZ_BASE + "/api/v1/token/refresh/",
      { refresh: apiAuthRefresh },
      { headers: { "Content-Type": "application/json" }, timeout: 15000 }
    );
    const data = res.data || {};
    const access = typeof data.access === "string" ? data.access : "";
    if (!access) return null;
    if (typeof data.refresh === "string" && data.refresh) apiAuthRefresh = data.refresh;
    apiAuthCache = {
      header: "Bearer " + access,
      expiresAt: jwtExpiryMs(access) ?? Date.now() + 55 * 60 * 1000,
    };
    return apiAuthCache;
  } catch (err) {
    console.warn("⚠️ Alrahuz JWT refresh failed:", err.response?.status || err.message);
    return null;
  }
}

async function apiAuth() {
  if (ALRAHUZ_TOKEN && !configuredTokenRejected) {
    return { header: "Token " + ALRAHUZ_TOKEN, expiresAt: Infinity };
  }
  if (apiAuthCache && Date.now() < apiAuthCache.expiresAt - 60000) return apiAuthCache;
  const refreshed = await refreshAuthorization();
  if (refreshed) return refreshed;
  return authorizeWithPassword();
}

/**
 * Authenticated request to the Alrahuz API. A 401 means the provider rejected
 * authentication before processing the request, so retrying once with a
 * fresh JWT cannot duplicate a purchase.
 */
async function apiRequest(method, path, { data, params, headers, timeout } = {}) {
  const auth = await apiAuth();
  const call = (header) =>
    axios({
      method,
      baseURL: ALRAHUZ_BASE,
      url: path,
      data,
      params,
      headers: {
        ...(headers || {}),
        Authorization: header,
        ...(data !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      timeout: timeout || 30000,
    });

  try {
    return await call(auth.header);
  } catch (err) {
    const status = Number(err?.response?.status || 0);
    if (status !== 401 || !ALRAHUZ_WEB_USER || !ALRAHUZ_WEB_PASS) throw err;

    if (auth.header.startsWith("Token ")) configuredTokenRejected = true;
    apiAuthCache = null;
    apiAuthRefresh = null;
    const fresh = await authorizeWithPassword();
    console.warn("⚠️ Alrahuz API auth rejected — retried with a fresh JWT");
    return call(fresh.header);
  }
}

// axios-shaped wrapper: get(path, { params, headers, timeout }), post(path, body, config)
const apiClient = {
  get: (path, config = {}) =>
    apiRequest("get", path, { params: config.params, headers: config.headers, timeout: config.timeout }),
  post: (path, body, config = {}) =>
    apiRequest("post", path, { data: body, params: config.params, headers: config.headers, timeout: config.timeout }),
};

// Network IDs on Alrahuzdata: 1=MTN, 2=GLO, 3=9MOBILE, 4=AIRTEL, 5=SMILE.
// The Android app's registry is 1=MTN, 2=AIRTEL, 3=GLO, 4=9MOBILE (see
// TransactionManager.NETWORKS). The app sends either its numeric id (data
// bundles) or a slug (airtime / recharge-pin). This map translates the APP's
// ids into ALRAHUZ ids. It is the inverse of sync_alrahuz_plans.js
// ALRAHUZ_NET_TO_APP and MUST stay in sync with it.
//
// NOTE (was the root of the Airtel/Glo swap): the app's numeric ids are
// 2=AIRTEL, 3=GLO — NOT the Bigisub numbering (2=GLO, 3=AIRTEL). Passing app
// id 2 through as Alrahuz id 2 bought GLO data for Airtel and vice-versa.
function getNetworkId(network) {
  const map = {
    "1": 1, "mtn": 1,
    "2": 4, "airtel": 4,
    "3": 2, "glo": 2,
    "4": 3, "9mobile": 3, "eti": 3
  };
  return map[String(network || "").toLowerCase().trim()] || 1;
}

async function getBalance() {
  const res = await apiClient.get("/api/user/", { timeout: 6000 });
  const body = res.data?.user || res.data;
  return Number(body?.wallet_balance ?? body?.balance ?? 0);
}

// ---------------------------------------------------------------------
// Website session (cookie jar) — only needed for plan scraping
// ---------------------------------------------------------------------
let sessionCache = null; // { cookies, expires }

function jarFromResponse(jar, res) {
  const setCookies = res.headers["set-cookie"] || [];
  for (const sc of setCookies) {
    const [pair] = String(sc).split(";");
    const eq = pair.indexOf("=");
    if (eq > 0) jar[pair.slice(0, eq).trim()] = pair.slice(eq + 1).trim();
  }
}

function cookieHeader(jar) {
  return Object.entries(jar).map(([k, v]) => `${k}=${v}`).join("; ");
}

async function getWebSession() {
  if (sessionCache && Date.now() < sessionCache.expires) return sessionCache;

  if (!ALRAHUZ_WEB_USER || !ALRAHUZ_WEB_PASS) {
    throw new Error("Alrahuz website credentials missing (ALRAHUZ_WEB_USER / ALRAHUZ_WEB_PASS)");
  }

  const jar = {};
  // maxRedirects: 0 is essential — the login POST answers with a 302 that
  // carries the sessionid cookie; following redirects automatically loses it.
  const web = axios.create({
    baseURL: ALRAHUZ_BASE,
    timeout: 30000,
    maxRedirects: 0,
    validateStatus: (s) => (s >= 200 && s < 400),
  });

  const loginPage = await web.get("/login/");
  jarFromResponse(jar, loginPage);

  const csrf = String(loginPage.data).match(
    /name=['"]csrfmiddlewaretoken['"]\s+value=['"]([^'"]+)['"]/
  )?.[1];
  if (!csrf) throw new Error("Could not read Alrahuz login CSRF token");

  const form = new URLSearchParams({
    csrfmiddlewaretoken: csrf,
    username: ALRAHUZ_WEB_USER,
    password: ALRAHUZ_WEB_PASS,
  });
  const loginRes = await web.post("/login/", form.toString(), {
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Referer: ALRAHUZ_BASE + "/login/",
      Cookie: cookieHeader(jar),
    },
  });
  jarFromResponse(jar, loginRes);

  if (!jar.sessionid) {
    throw new Error("Alrahuz website login failed — check ALRAHUZ_WEB_USER / ALRAHUZ_WEB_PASS");
  }

  sessionCache = { jar, expires: Date.now() + 20 * 60 * 1000 };
  return sessionCache;
}

/**
 * Fetches Alrahuz data plans for [network] by scraping the logged-in site.
 * Returns BigiSub-shaped rows so callers can treat both providers alike:
 *   { id, plan_id, plantype, size, validity, amount }
 */
async function getDataPlans(network) {
  // [network] is ALREADY an Alrahuz network id (the sync script passes one
  // directly). Do NOT route it through getNetworkId() — that maps APP ids to
  // Alrahuz ids, so feeding it an Alrahuz id here scraped the WRONG network
  // and was the root of the Airtel/Glo plan swap in the catalog.
  const netId = Number(network) || 1;
  const { jar } = await getWebSession();

  const res = await apiClient.get("/ajax/load_plans/", {
    params: { network: netId },
    headers: {
      Cookie: cookieHeader(jar),
      Referer: ALRAHUZ_BASE + "/data_Create/",
      "X-Requested-With": "XMLHttpRequest",
    },
  });

  const html = String(res.data || "");
  const plans = [];
  const optRe = /<option\s+([^>]*)>([\s\S]*?)<\/option>/gi;
  let m;
  while ((m = optRe.exec(html)) !== null) {
    const attrs = m[1];
    const label = m[2].replace(/\s+/g, " ").trim();
    const idMatch = attrs.match(/value=["'](\d+)["']/i);
    if (!idMatch) continue;

    const plantype = (attrs.match(/plantype\s*=\s*["']([^"']+)["']/i)?.[1] || "SME").toUpperCase();
    const amount = Number((attrs.match(/amt\s*=\s*["'][^"']*?([\d][\d,.]*)["']/i)?.[1] || "").replace(/,/g, "")) ||
      Number((label.match(/[=]\s*[^=\d]*([\d][\d,.]*)/)?.[1] || "").replace(/,/g, ""));
    const sizeMatch = label.match(/^([\d.]+)\s*(GB|MB)/i);
    const validity = (label.match(/VALIDITY.*$/i)?.[0] ||
      label.split(/\d+\s*(?:DAYS?|HRS?|DAY)\b/i)[1] || "").replace(/^VALIDITY\s*/i, "").trim() ||
      (label.match(/((?:\d+\s*)?(?:DAYS?|HRS?|DAY)[^=]*)$/i)?.[1] || "").trim() || "30 DAYS";

    plans.push({
      id: idMatch[1],
      plan_id: Number(idMatch[1]),
      plantype,
      size: sizeMatch ? `${parseFloat(sizeMatch[1])}${sizeMatch[2].toUpperCase()}` : label.split(" ")[0],
      validity,
      amount,
      netname: attrs.match(/netname\s*=\s*["']([^"']+)["']/i)?.[1] || "",
    });
  }
  return plans;
}

async function buyData({ network, mobile_number, plan, Ported_number = true }) {
  const netId = getNetworkId(network);
  const res = await apiClient.post("/api/data/", {
    network: netId,
    mobile_number: String(mobile_number).trim(),
    plan: Number(plan),
    Ported_number,
  });
  return res.data;
}

// Carrier name (stored in transactions.provider) -> Alrahuz network id, used
// to reconcile a pending data order against the account's order history.
const CARRIER_TO_ALRAHUZ = { MTN: 1, GLO: 2, "9MOBILE": 3, AIRTEL: 4 };

/**
 * Queries the account's recent order history (data or airtime) for an order
 * matching the given phone (+ carrier/plan/amount when available) within the
 * last [minutes]. Used ONLY for SAFE reconciliation: we refund a pending order
 * only when this returns a definitive Status:"failed", and mark it delivered
 * only on a definitive success — never guessing.
 *
 * Returns { matches, order } where order is the most recent matching order.
 */
async function queryRecentOrder({ service, mobile_number, amount, carrier, plan, minutes = 40 }) {
  const phone = String(mobile_number || "").replace(/[^0-9]/g, "");
  if (!phone) return { matches: [], order: null };

  let list = [];
  if (service === "data") {
    const r = await apiClient.get("/api/data/", { timeout: 20000 });
    const body = r.data;
    list = Array.isArray(body) ? body : body?.data || body?.results || [];
  } else if (service === "airtime") {
    const r = await apiClient.get("/api/topup/", { timeout: 20000 });
    const body = r.data;
    list = body?.results || body?.data || (Array.isArray(body) ? body : []);
  } else {
    return { matches: [], order: null };
  }

  const since = Date.now() - minutes * 60 * 1000;
  const netId = service === "data" && carrier ? CARRIER_TO_ALRAHUZ[String(carrier).toUpperCase()] : null;

  const matches = list
    .filter((o) => {
      if (String(o.mobile_number || "").replace(/[^0-9]/g, "") !== phone) return false;
      const t = Date.parse(String(o.create_date || ""));
      if (!t || t < since) return false;
      if (service === "data" && netId && Number(o.network) !== netId) return false;
      if (service === "data" && plan && String(o.plan) !== String(plan)) return false;
      if (service === "airtime" && amount && Math.abs(Number(o.amount || o.paid_amount || 0) - Number(amount)) > 1) return false;
      return true;
    })
    .sort((a, b) => Date.parse(b.create_date || 0) - Date.parse(a.create_date || 0));

  return { matches, order: matches[0] || null };
}

// ---------------------------------------------------------------------
// RECHARGE PIN (VTU scratch card) SUPPORT — Alrahuz API: POST /api/rechargepin/
//   { "network": network_id, "network_amount": <recharge_card_network_api_id>,
//     "quantity": qty, "name_on_card": name }
// There is NO website buy page for recharge cards — the only source for the
// network_amount ids is the official "Recharge Card List" on
// alrahuzdata.com.ng/documentation (verified against the live docs 2026-08-24):
//   MTN (net 1): ₦100->13, ₦200->2, ₦500->3, ₦1000->20
//   GLO (net 2): ₦100->4,  ₦200->5, ₦500->6, ₦1000->22
//   9MOBILE (net 3): ₦100->7, ₦200->8
//   AIRTEL (net 4): ₦100->10, ₦200->11, ₦500->12, ₦1000->21
// Keyed by ALRAHUZ network id (1=MTN, 2=GLO, 3=9MOBILE, 4=AIRTEL).
// ---------------------------------------------------------------------
const RECHARGE_CARDS = {
  1: { 100: 13, 200: 2, 500: 3, 1000: 20 },
  2: { 100: 4, 200: 5, 500: 6, 1000: 22 },
  3: { 100: 7, 200: 8 },
  4: { 100: 10, 200: 11, 500: 12, 1000: 21 },
};

// Alrahuz network id -> the app's registry id (1=MTN, 2=AIRTEL, 3=GLO,
// 4=9MOBILE), so the plans the app receives carry the app's network number
// (the app's runtime guard cross-checks it against the requested network).
const ALRAHUZ_NET_TO_APP_REG = { 1: 1, 2: 3, 3: 4, 4: 2 };

/**
 * Returns Alrahuz recharge-pin denominations for [network] (slug or app id),
 * shaped like the Bigisub recharge-pin plans the app already renders:
 *   { id: network_amount_id, network: appNetId, size, regular_price, corporate_price }
 */
function getRechargePinPlans(network) {
  const netId = getNetworkId(network);
  const cards = RECHARGE_CARDS[netId] || {};
  return Object.entries(cards).map(([amount, id]) => ({
    id,
    network: ALRAHUZ_NET_TO_APP_REG[netId] ?? netId,
    size: "₦" + amount,
    regular_price: Number(amount),
    corporate_price: Number(amount),
    plan_amount: Number(amount),
  }));
}

/** Resolves the denomination (₦) for a plan id, or null. */
function resolveRechargePinAmount(network, planId) {
  const netId = getNetworkId(network);
  const cards = RECHARGE_CARDS[netId] || {};
  const entry = Object.entries(cards).find(([, id]) => Number(id) === Number(planId));
  return entry ? Number(entry[0]) : null;
}

async function buyRechargePin({ network, network_amount, quantity, name_on_card }) {
  const res = await apiClient.post("/api/rechargepin/", {
    network: getNetworkId(network),
    network_amount: Number(network_amount),
    quantity: Math.min(5, Math.max(1, Number(quantity) || 1)),
    name_on_card: String(name_on_card || ""),
  });
  return res.data;
}

// ---------------------------------------------------------------------
// CABLE SUPPORT (website plan catalog)
// Alrahuz's API has no plans endpoint; the cable plans live behind the
// logged-in buy page (/ajax/loadcableplans/?cablename=N). cablename codes:
// 1=GOTV, 2=DSTV, 3=STARTIME (4=SHOWMAX is not listed on the site).
// ---------------------------------------------------------------------
function cableCode(provider) {
  const clean = String(provider || "").toLowerCase().trim();
  if (clean.includes("gotv")) return 1;
  if (clean.includes("dstv")) return 2;
  if (clean.includes("star")) return 3;
  if (clean.includes("show")) return 4;
  return null;
}

let cablePlansCache = null; // { ts, data: { [cablename]: [ {id, product_name, amount} ] } }
const CABLE_PLANS_TTL_MS = 5 * 60 * 1000;

/**
 * Scrapes the Alrahuz cable plans for [cablename] (slug or code) from the
 * logged-in website. Returns BigiSub-shaped rows: { id, product_name, amount }.
 * Results are cached 5 minutes so the plan list and the purchase resolver
 * stay consistent without hammering the vendor's site on every request.
 */
async function getCablePlans(cablename) {
  const code = cableCode(cablename);
  if (code == null) return [];

  const now = Date.now();
  if (cablePlansCache && now - cablePlansCache.ts < CABLE_PLANS_TTL_MS && cablePlansCache.data[code]) {
    return cablePlansCache.data[code];
  }

  const { jar } = await getWebSession();
  const res = await apiClient.get("/ajax/loadcableplans/", {
    params: { cablename: code },
    headers: {
      Cookie: cookieHeader(jar),
      Referer: ALRAHUZ_BASE + "/Cablesub/",
      "X-Requested-With": "XMLHttpRequest",
    },
  });

  const html = String(res.data || "");
  const plans = [];
  const optRe = /<option\s+([^>]*)>([\s\S]*?)<\/option>/gi;
  let m;
  while ((m = optRe.exec(html)) !== null) {
    const idMatch = m[1].match(/value=["'](\d+)["']/i);
    if (!idMatch) continue;
    const label = m[2].replace(/\s+/g, " ").trim();
    const amount = Number((label.match(/(?:=|₦|N)\s*([\d,]+)/i)?.[1] || "").replace(/,/g, ""));
    if (!amount) continue;
    plans.push({
      id: idMatch[1],
      product_name: label.replace(/[=].*$/i, "").trim() || "Plan",
      amount,
    });
  }

  if (!cablePlansCache) cablePlansCache = { ts: now, data: {} };
  cablePlansCache.data[code] = plans;
  cablePlansCache.ts = now;
  return plans;
}

/**
 * Resolves the Alrahuz cable plan id whose price matches [amount] exactly.
 * Returns the plan or null. The plans endpoint returns the ACTIVE provider's
 * catalog, so the amount the app shows equals the Alrahuz plan price and the
 * match is exact — we never guess a plan by a different price.
 */
async function resolveCablePlan(cablename, amount) {
  const plans = await getCablePlans(cablename);
  const price = Number(amount) || 0;
  return plans.find((p) => Math.abs(Number(p.amount) - price) < 1) || null;
}

// ---------------------------------------------------------------------
// ELECTRICITY SUPPORT — Alrahuz disco ids (from the /billpayment/ page):
// 1=Ikeja, 2=Eko, 3=Abuja, 4=Kano, 5=Enugu, 6=Port Harcourt, 7=Ibadan,
// 8=Kaduna, 9=Jos, 10=Benin, 11=Yola. MeterType: 1=PREPAID, 2=POSTPAID.
// ---------------------------------------------------------------------
const DISCOS = [
  { id: 1,  name: "Ikeja Electric (IKEDC)",        code: "ikeja-electric" },
  { id: 2,  name: "Eko Electric (EKEDC)",          code: "eko-electric" },
  { id: 3,  name: "Abuja Electric (AEDC)",         code: "abuja-electric" },
  { id: 4,  name: "Kano Electric (KEDCO)",         code: "kano-electric" },
  { id: 5,  name: "Enugu Electric (EEDC)",         code: "enugu-electric" },
  { id: 6,  name: "Port Harcourt Electric (PHED)", code: "portharcourt-electric" },
  { id: 7,  name: "Ibadan Electric (IBEDC)",       code: "ibadan-electric" },
  { id: 8,  name: "Kaduna Electric (KAEDCO)",      code: "kaduna-electric" },
  { id: 9,  name: "Jos Electric (JED)",            code: "jos-electric" },
  { id: 10, name: "Benin Electric (BEDC)",         code: "benin-electric" },
  { id: 11, name: "Yola Electric (YEDC)",          code: "yola-electric" },
];

function getDiscoList() {
  return DISCOS.map((d) => ({ name: d.name, code: d.code }));
}

/** Maps the app's disco code ("ikeja-electric") to Alrahuz's numeric disco id. */
function discoIdForCode(code) {
  const clean = String(code || "").toLowerCase().replace(/[^a-z]/g, "");
  const hit = DISCOS.find((d) => clean.includes(d.code.replace(/[^a-z]/g, "")));
  return hit ? hit.id : null;
}

/** Maps the app's meter_type ("prepaid"/"postpaid") to Alrahuz's MeterType. */
function meterTypeCode(typ) {
  const t = String(typ || "").toLowerCase();
  return t.includes("post") ? 2 : 1;
}

async function buyAirtime({ network, mobile_number, amount, airtime_type = "VTU", Ported_number = true }) {
  const netId = getNetworkId(network);
  const res = await apiClient.post("/api/topup/", {
    network: netId,
    amount: Number(amount),
    mobile_number: String(mobile_number).trim(),
    Ported_number,
    airtime_type,
  });
  return res.data;
}

async function buyElectricity({ disco_name, amount, meter_number, MeterType }) {
  const res = await apiClient.post("/api/billpayment/", {
    disco_name: String(disco_name).trim(),
    amount: Number(amount),
    meter_number: String(meter_number).trim(),
    MeterType: Number(MeterType), // 1=PREPAID, 2=POSTPAID
  });
  return res.data;
}

async function validateMeter({ meternumber, disconame, mtype }) {
  const res = await apiClient.get(`/api/validatemeter?meternumber=${meternumber}&disconame=${disconame}&mtype=${mtype}`);
  return res.data;
}

async function buyCable({ cablename, cableplan, smart_card_number }) {
  const res = await apiClient.post("/api/cablesub/", {
    cablename: Number(cablename),
    cableplan: Number(cableplan),
    smart_card_number: String(smart_card_number).trim(),
  });
  return res.data;
}

async function validateIUC({ smart_card_number, cablename }) {
  const res = await apiClient.get(`/api/validateiuc?smart_card_number=${smart_card_number}&cablename=${cablename}`);
  return res.data;
}

async function buyEPin({ exam_name, quantity }) {
  const res = await apiClient.post("/api/epin/", {
    exam_name: String(exam_name).trim(),
    quantity: Math.min(5, Math.max(1, Number(quantity) || 1)),
  });
  return res.data;
}

module.exports = {
  client: apiClient,
  getNetworkId,
  getBalance,
  getDataPlans,
  buyData,
  buyAirtime,
  buyElectricity,
  validateMeter,
  buyCable,
  validateIUC,
  buyEPin,
  cableCode,
  getCablePlans,
  resolveCablePlan,
  getDiscoList,
  discoIdForCode,
  meterTypeCode,
  getRechargePinPlans,
  resolveRechargePinAmount,
  buyRechargePin,
  queryRecentOrder,
};
