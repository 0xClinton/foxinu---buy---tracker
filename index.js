"use strict";
/*
 * FOX INU (FINU) Telegram bot v4
 *
 * .env options:
 *   BOT_TOKEN          (required) token from @BotFather
 *   RPC_URL            Helius / QuickNode / Alchemy URL (the public RPC blocks or rate limits bots)
 *   ALERT_CHAT_IDS     comma separated group ids that always get buy alerts, e.g. -1001234567890
 *   MIN_BUY_USD        ignore buys smaller than this (default 1)
 *   EMOJI_USD          one fox emoji per this many dollars spent (default 15)
 *   ALERT_IMAGE_URL    direct link to the picture shown on buy alerts (optional)
 *   ALERT_IMAGE_FILE   picture file in the project folder, e.g. fox.jpg (optional).
 *                      If neither is set the bot looks for fox.jpg / fox.png / logo.jpg / logo.png
 *                      next to this file, then tries the token logo from DexScreener.
 *   TRENDING_URL       where the "Trending" link goes (default: DexScreener Solana trending)
 *   BUY_URL            where the "Buy" link goes (default: Jupiter swap for FINU)
 *   AD_TEXT            text on the ad button under each buy alert (default: "Join FINU Pay")
 *   AD_URL             where the ad button goes (default: https://x.com/FINUPAY)
 *   WELCOME_DELETE_SEC seconds before the welcome message deletes itself (default 20)
 *   CHECK_INTERVAL_SEC how often to look for new buys (default 15)
 *   WATCH_MINT         "0" to stop watching the token mint address (default on, catches extra swaps)
 *   MAX_PER_TICK       max transactions inspected per check (default 25)
 *   BLOCK_MENTIONS     "1" to also delete messages that contain @usernames
 *   DEBUG              "1" to log every update
 *   PORT               health check port (default 3000)
 *
 * Admin commands in the group:  /debug  (tracker health)   /testalert  (sends a sample alert)   /chatid
 */
const fs = require("fs");
const path = require("path");
const http = require("http");
require("dotenv").config();
require("dotenv").config({ path: "/etc/secrets/.env" }); // Render "Secret Files" named .env (ignored if missing)

// Reads a setting forgivingly: ignores letter case, spaces and dashes in the variable NAME,
// trims the value, removes surrounding quotes and a pasted "NAME=" prefix.
function envGet(name) {
  const norm = (s) => String(s).replace(/[^A-Za-z0-9]/g, "").toUpperCase();
  const want = norm(name);
  for (const key of Object.keys(process.env)) {
    if (norm(key) !== want) continue;
    let v = String(process.env[key] || "").trim();
    v = v.replace(/^[A-Za-z_]+\s*=\s*(?=https?:\/\/|-?\d)/, "");
    v = v.replace(/^["'`]+|["'`]+$/g, "").trim();
    if (v) return v;
  }
  return "";
}
const { Telegraf } = require("telegraf");
const axios = require("axios");

// ---------- Config ----------
const BOT_TOKEN = process.env.BOT_TOKEN;
if (!BOT_TOKEN && process.env.NODE_ENV !== "test") {
  console.error("BOT_TOKEN is missing in .env");
  process.exit(1);
}
const FINU_MINT = "3roGjzv4TeaWFN8VN6hfUKAsmoVUrYmmB2Dz3NYF1GAA";
const PUBLIC_RPC = "https://api.mainnet-beta.solana.com";
const RPC_URL =
  envGet("RPC_URL") ||
  envGet("SOLANA_RPC_URL") ||
  envGet("HELIUS_RPC_URL") ||
  (envGet("HELIUS_API_KEY") ? "https://mainnet.helius-rpc.com/?api-key=" + envGet("HELIUS_API_KEY") : "") ||
  PUBLIC_RPC;
const EMOJI_USD = Math.max(1, Number(process.env.EMOJI_USD || 15)); // one fox per this many dollars
const MAX_FOXES = 40;
const BUY_URL = envGet("BUY_URL") || "https://jup.ag/swap/SOL-" + FINU_MINT;
const TRENDING_URL = envGet("TRENDING_URL") || "https://dexscreener.com/solana?rankBy=trendingScoreH6&order=desc";
const ALERT_IMAGE_URL = envGet("ALERT_IMAGE_URL");
const ALERT_IMAGE_FILE = envGet("ALERT_IMAGE_FILE");
// Ad tab shown as a button right under every buy alert
const AD_TEXT = envGet("AD_TEXT") || "\u{1F98A} Join FINU Pay";
const AD_URL = envGet("AD_URL") || "https://x.com/FINUPAY";
const AD_MARKUP = { inline_keyboard: [[{ text: AD_TEXT, url: AD_URL }]] };
// Welcome message disappears after this many seconds
const WELCOME_DELETE_SEC = Math.max(3, Number(process.env.WELCOME_DELETE_SEC || 20));
const MIN_BUY_USD = Number(process.env.MIN_BUY_USD || 1);
const CHECK_INTERVAL_MS = Math.max(5, Number(process.env.CHECK_INTERVAL_SEC || 15)) * 1000;
const WATCH_MINT = process.env.WATCH_MINT !== "0";
const MAX_PER_TICK = Number(process.env.MAX_PER_TICK || 25);
const BLOCK_MENTIONS = process.env.BLOCK_MENTIONS === "1";
const DEBUG = process.env.DEBUG === "1";
const CHATS_FILE = "chats.json";

const bot = new Telegraf(BOT_TOKEN || "test-token");

// ---------- Small helpers ----------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function withTimeout(promise, ms) {
  let t;
  const timeout = new Promise((_, rej) => {
    t = setTimeout(() => rej(new Error("timeout")), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(t));
}
function isGroup(chat) {
  return !!chat && (chat.type === "group" || chat.type === "supergroup");
}
function fmt(n) {
  if (!n) return "$0";
  if (n >= 1000000) return "$" + (n / 1000000).toFixed(2) + "M";
  if (n >= 1000) return "$" + (n / 1000).toFixed(1) + "K";
  return "$" + n.toFixed(2);
}
function fmtPrice(p) {
  if (!p) return "$0";
  if (p >= 1) return "$" + p.toFixed(4);
  if (p >= 0.0001) return "$" + p.toFixed(6);
  return "$" + p.toPrecision(4);
}
function pct(n) {
  return typeof n === "number" ? n.toFixed(2) + "%" : "n/a";
}
function ago(ts) {
  if (!ts) return "never";
  const s = Math.round((Date.now() - ts) / 1000);
  if (s < 90) return s + "s ago";
  if (s < 5400) return Math.round(s / 60) + "m ago";
  return Math.round(s / 3600) + "h ago";
}
function rpcHost() {
  try {
    return new URL(RPC_URL).host; // host only, never print the API key
  } catch (e) {
    return "invalid RPC_URL";
  }
}
function safe(name, fn) {
  return async (ctx) => {
    try {
      await fn(ctx);
    } catch (e) {
      console.log("[" + name + "] error: " + (e && e.message));
    }
  };
}
// Token amount that works even when uiAmount is null (very large balances).
function tokenAmt(b) {
  const t = (b && b.uiTokenAmount) || {};
  if (t.uiAmountString !== undefined && t.uiAmountString !== null && t.uiAmountString !== "") return parseFloat(t.uiAmountString) || 0;
  if (typeof t.uiAmount === "number") return t.uiAmount;
  if (t.amount !== undefined && typeof t.decimals === "number") return Number(t.amount) / Math.pow(10, t.decimals);
  return 0;
}

// ---------- Alert chats (groups only, saved to disk) ----------
const chatIds = new Set();
(function loadChats() {
  try {
    JSON.parse(fs.readFileSync(CHATS_FILE, "utf8")).forEach((id) => chatIds.add(id));
  } catch (e) {}
  envGet("ALERT_CHAT_IDS")
    .split(/[,;\s]+/)
    .map((s) => Number(s.replace(/[^0-9-]/g, "")))
    .filter((n) => Number.isFinite(n) && n !== 0)
    .forEach((id) => chatIds.add(id));
})();
function saveChats() {
  try {
    fs.writeFileSync(CHATS_FILE, JSON.stringify([...chatIds]));
  } catch (e) {
    console.log("Could not save chats: " + e.message);
  }
}
function addChat(id) {
  if (!chatIds.has(id)) {
    chatIds.add(id);
    saveChats();
    console.log("Alert chat added: " + id);
  }
}
function removeChat(id) {
  if (chatIds.delete(id)) {
    saveChats();
    console.log("Alert chat removed: " + id);
  }
}

// ---------- Market data ----------
let cachedPairs = null;
let cachedPairTime = 0;
let cachedSol = { price: 200, time: 0 };

// All Solana pools for FINU, biggest liquidity first.
async function getPairs() {
  const now = Date.now();
  if (cachedPairs && now - cachedPairTime < 30000) return cachedPairs;
  try {
    const res = await axios.get("https://api.dexscreener.com/latest/dex/tokens/" + FINU_MINT, { timeout: 8000 });
    const pairs = ((res.data && res.data.pairs) || []).filter((p) => p.chainId === "solana");
    pairs.sort((a, b) => ((b.liquidity && b.liquidity.usd) || 0) - ((a.liquidity && a.liquidity.usd) || 0));
    if (pairs.length === 0) throw new Error("No Solana pairs found for FINU");
    cachedPairs = pairs;
    cachedPairTime = now;
    return cachedPairs;
  } catch (e) {
    if (cachedPairs) return cachedPairs; // stale data beats no data
    throw e;
  }
}
async function getPair() {
  return (await getPairs())[0];
}

async function getSolPrice() {
  const now = Date.now();
  if (now - cachedSol.time < 60000) return cachedSol.price;
  try {
    const r = await axios.get("https://api.coingecko.com/api/v3/simple/price?ids=solana&vs_currencies=usd", { timeout: 8000 });
    const p = parseFloat(r.data.solana.usd);
    if (p > 0) cachedSol = { price: p, time: now };
  } catch (e) {
    cachedSol.time = now - 45000; // retry in about 15s, keep old price meanwhile
  }
  return cachedSol.price;
}

// ---------- Solana RPC ----------
async function rpc(method, params) {
  let delay = 1000;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const res = await axios.post(RPC_URL, { jsonrpc: "2.0", id: 1, method: method, params: params }, { timeout: 15000 });
      if (res.data.error) throw new Error(res.data.error.message || "RPC error");
      return res.data.result;
    } catch (e) {
      const status = e.response && e.response.status;
      if (status === 429 && attempt < 3) {
        await sleep(delay);
        delay *= 2;
        continue;
      }
      const body = e.response && e.response.data && e.response.data.error && e.response.data.error.message;
      if (status) e.message = "HTTP " + status + " from " + rpcHost() + " (" + e.message + (body ? ": " + body : "") + ")";
      throw e;
    }
  }
}

// Reads one transaction. Newer Solana transaction versions need a higher maxSupportedTransactionVersion,
// so when the node asks for a higher number we raise it and try again.
async function getTx(sig) {
  let maxVer = 1;
  for (let i = 0; i < 4; i++) {
    try {
      return await rpc("getTransaction", [sig, { encoding: "jsonParsed", maxSupportedTransactionVersion: maxVer, commitment: "confirmed" }]);
    } catch (e) {
      const msg = e.message || "";
      const m = /maxSupportedTransactionVersion"?\s*:?\s*(\d+)/.exec(msg);
      if (m && Number(m[1]) > maxVer) {
        maxVer = Number(m[1]);
        continue;
      }
      if (/not supported by the requesting client/i.test(msg) && maxVer < 10) {
        maxVer++;
        continue;
      }
      throw e;
    }
  }
  throw new Error("transaction version not supported");
}

// ---------- Alert helpers ----------
const WSOL = "So11111111111111111111111111111111111111112";

// SOL the buyer paid = wrapped SOL that arrived in the pool's wallets in this transaction.
// Falls back to the buyer's own SOL drop (which also includes the network fee). 0 = unknown.
function quoteSolSpent(tx, buyer) {
  const pre = (tx.meta && tx.meta.preTokenBalances) || [];
  const post = (tx.meta && tx.meta.postTokenBalances) || [];
  const d = {};
  for (const b of post) if (b.mint === WSOL && b.owner) d[b.owner] = (d[b.owner] || 0) + tokenAmt(b);
  for (const b of pre) if (b.mint === WSOL && b.owner) d[b.owner] = (d[b.owner] || 0) - tokenAmt(b);
  let sum = 0;
  for (const o of Object.keys(d)) if (poolOwners.has(o) && d[o] > 0) sum += d[o];
  if (sum > 0) return sum;
  const m = (tx.transaction && tx.transaction.message) || {};
  const keys = (m.accountKeys || m.staticAccountKeys || []).map((k) => (typeof k === "string" ? k : k && k.pubkey));
  const i = keys.indexOf(buyer);
  const preB = tx.meta && tx.meta.preBalances;
  const postB = tx.meta && tx.meta.postBalances;
  if (i >= 0 && preB && postB && preB[i] > postB[i]) return (preB[i] - postB[i]) / 1e9;
  return 0;
}

// FINU the buyer already held before this transaction (0 = new holder).
function prevFinu(tx, owner) {
  let sum = 0;
  for (const b of (tx.meta && tx.meta.preTokenBalances) || []) {
    if (b.mint === FINU_MINT && b.owner === owner) sum += tokenAmt(b);
  }
  return sum;
}

function esc(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
function fmtPriceShort(p) {
  if (!p || p <= 0) return "$0";
  if (p >= 1) return "$" + p.toFixed(2);
  return "$" + p.toFixed(Math.min(12, Math.floor(-Math.log10(p)) + 3)); // three significant digits
}
function fmtMcap(n) {
  return n ? "$" + Math.round(n).toLocaleString("en-US") : "n/a";
}

// Number of FINU holders, counted through the Helius "getTokenAccounts" call on RPC_URL.
// Cached for 2 minutes so alerts stay fast. Returns { n, capped } or null if it cannot be read.
let holderCache = { v: null, t: 0 };
const HOLDER_MAX_PAGES = 10; // 10 pages x 1000 accounts, shows "10,000+" above that
async function getHolderCount() {
  const now = Date.now();
  if (holderCache.v && now - holderCache.t < 120000) return holderCache.v;
  try {
    const owners = new Set();
    let cursor;
    let capped = false;
    for (let page = 0; page < HOLDER_MAX_PAGES; page++) {
      const params = { mint: FINU_MINT, limit: 1000 };
      if (cursor) params.cursor = cursor;
      const res = await axios.post(RPC_URL, { jsonrpc: "2.0", id: 1, method: "getTokenAccounts", params: params }, { timeout: 12000 });
      if (res.data.error) throw new Error(res.data.error.message || "holder lookup error");
      const r = res.data.result || {};
      for (const a of r.token_accounts || []) if (a.owner && Number(a.amount) > 0) owners.add(a.owner);
      cursor = r.cursor;
      if (!cursor || !(r.token_accounts || []).length) break;
      if (page === HOLDER_MAX_PAGES - 1) capped = true;
    }
    holderCache = { v: { n: owners.size, capped }, t: now };
    return holderCache.v;
  } catch (e) {
    console.log("Holder count unavailable (needs a Helius RPC_URL): " + e.message);
    holderCache.t = now - 90000; // try again in about 30s
    return holderCache.v; // last known value, or null
  }
}
function fmtHolders(h) {
  return h && h.n > 0 ? h.n.toLocaleString("en-US") + (h.capped ? "+" : "") : "n/a";
}

// The buy alert (Telegram HTML). Used as the caption of the picture.
function buildAlertHtml(d) {
  const foxes = "\u{1F98A}".repeat(Math.max(1, Math.min(MAX_FOXES, Math.round(d.spentUsd / EMOJI_USD))));
  const spent = "Spent: " + (d.spentApprox ? "~" : "") + "$" + d.spentUsd.toFixed(2) + (d.spentSol > 0 ? " (" + d.spentSol.toFixed(3) + " SOL)" : "");
  const position = d.prevBal > 0 ? "<b>+" + Math.round((d.amount / d.prevBal) * 100).toLocaleString("en-US") + "%</b>" : "<b>New holder!</b>";
  const a = (url, label) => '<a href="' + esc(url) + '">' + label + "</a>";
  const links = [
    a(BUY_URL, "Buy"),
    a(d.chartUrl, "Chart"),
    a(TRENDING_URL, "Trending"),
    a("https://solscan.io/account/" + d.buyer, "Buyer"),
    a("https://solscan.io/tx/" + d.sig, "TX")
  ].join(" | ");
  return [
    "<b>Fox Inu</b> | " + a(d.chartUrl, "$FINU"),
    foxes,
    "",
    spent,
    "Got: " + Math.round(d.amount).toLocaleString("en-US") + " FINU",
    "Position: " + position,
    "Price: " + fmtPriceShort(d.price),
    "Number of holders: " + fmtHolders(d.holders),
    "",
    links
  ].join("\n");
}

// Picture for the alert: ALERT_IMAGE_URL, else a file next to the bot, else DexScreener's token logo.
let cachedPhotoId = null; // Telegram's id for the picture after the first upload, reused afterwards
let photoDisabledUntil = 0;
function findImageFile() {
  const names = ALERT_IMAGE_FILE ? [ALERT_IMAGE_FILE] : ["fox.jpg", "fox.jpeg", "fox.png", "logo.jpg", "logo.jpeg", "logo.png"];
  for (const n of names) {
    for (const base of [process.cwd(), __dirname]) {
      const p = path.isAbsolute(n) ? n : path.join(base, n);
      try {
        if (fs.statSync(p).isFile()) return p;
      } catch (e) {}
    }
  }
  return null;
}
function alertPhoto(pair) {
  if (cachedPhotoId) return cachedPhotoId;
  if (ALERT_IMAGE_URL) return ALERT_IMAGE_URL;
  const file = findImageFile();
  if (file) return { source: fs.createReadStream(file) };
  return (pair && pair.info && pair.info.imageUrl) || null;
}
function describeImage() {
  if (Date.now() < photoDisabledUntil) return "temporarily off (last upload failed), text only";
  if (cachedPhotoId) return "ready";
  if (ALERT_IMAGE_URL) return "ALERT_IMAGE_URL";
  const f = findImageFile();
  return f ? path.basename(f) : "DexScreener token logo if it has one, else text only";
}

// ---------- Buy detection ----------
// Owners that hold a pool's FINU. Learned from clear buys so that sells are not mistaken for buys.
const poolOwners = new Set();

function getSigner(tx) {
  const m = (tx.transaction && tx.transaction.message) || {};
  const keys = m.accountKeys || m.staticAccountKeys || [];
  if (keys.length === 0) return null;
  return typeof keys[0] === "string" ? keys[0] : keys[0].pubkey;
}

// Net FINU change per owner wallet in one transaction.
function finuDeltas(tx) {
  const pre = (tx.meta && tx.meta.preTokenBalances) || [];
  const post = (tx.meta && tx.meta.postTokenBalances) || [];
  const delta = {};
  for (const b of post) {
    if (b.mint !== FINU_MINT || !b.owner) continue;
    delta[b.owner] = (delta[b.owner] || 0) + tokenAmt(b);
  }
  for (const b of pre) {
    if (b.mint !== FINU_MINT || !b.owner) continue;
    delta[b.owner] = (delta[b.owner] || 0) - tokenAmt(b);
  }
  return delta;
}

// A buy = someone gains FINU while someone else (the pool) loses it.
function parseBuy(tx, opts) {
  const viaPool = !!(opts && opts.viaPool); // true when the transaction was found through a pool address
  const delta = finuDeltas(tx);
  const owners = Object.keys(delta);
  const losers = owners.filter((o) => delta[o] < 0);
  if (losers.length === 0) return null; // nobody gave FINU away, so not a swap

  const signer = getSigner(tx);
  // Normal case: the wallet that signed received FINU.
  if (signer && delta[signer] > 0 && !poolOwners.has(signer)) {
    losers.forEach((o) => poolOwners.add(o));
    return { buyer: signer, amount: delta[signer] };
  }
  // Trading bots: the fee payer signs, but the user's wallet receives the tokens.
  // Only used once we know which owners are pools, so a sell cannot look like a buy.
  if (poolOwners.size > 0) {
    let buyer = null;
    let best = 0;
    for (const o of owners) {
      if (poolOwners.has(o)) continue;
      if (delta[o] > best) {
        best = delta[o];
        buyer = o;
      }
    }
    if (buyer && losers.some((o) => poolOwners.has(o))) return { buyer, amount: best };
  }
  // Last resort, only for transactions that came from a pool address (so the pool is involved):
  // the biggest FINU holder in the transaction is the pool. If it gave FINU away, the wallet that
  // gained the most bought. Works even when the signer cannot be read.
  if (viaPool) {
    const post = {};
    for (const b of (tx.meta && tx.meta.postTokenBalances) || []) {
      if (b.mint !== FINU_MINT || !b.owner) continue;
      post[b.owner] = (post[b.owner] || 0) + tokenAmt(b);
    }
    let top = null;
    for (const o of owners) if (top === null || (post[o] || 0) > (post[top] || 0)) top = o;
    if (top && top !== signer && delta[top] < 0) {
      let buyer = null;
      let best = 0;
      for (const o of owners) {
        if (o !== top && !poolOwners.has(o) && delta[o] > best) {
          best = delta[o];
          buyer = o;
        }
      }
      if (buyer) {
        poolOwners.add(top);
        return { buyer, amount: best };
      }
    }
  }
  return null;
}

// A failed send: forget chats that kicked the bot or moved to a new id.
function handleSendError(id, e) {
  const code = e.response && e.response.error_code;
  const desc = (e.response && e.response.description) || e.message;
  console.log("Alert to " + id + " failed: " + desc);
  stats.lastError = "send to " + id + ": " + desc;
  if (code === 403 || (code === 400 && /chat not found/i.test(desc))) removeChat(id);
  const newId = e.response && e.response.parameters && e.response.parameters.migrate_to_chat_id;
  if (newId) {
    removeChat(id);
    addChat(newId);
  }
}

// Plain text to every alert chat. Returns how many chats received it.
async function broadcast(msg) {
  let delivered = 0;
  for (const id of [...chatIds]) {
    try {
      await bot.telegram.sendMessage(id, msg, { link_preview_options: { is_disabled: true } });
      delivered++;
    } catch (e) {
      handleSendError(id, e);
    }
    await sleep(60); // stay well under Telegram flood limits
  }
  return delivered;
}

// One alert to one chat: picture with the text as caption. If the picture fails, the text is still sent.
async function sendAlertTo(id, html, pair) {
  if (Date.now() > photoDisabledUntil) {
    const photo = alertPhoto(pair);
    if (photo) {
      try {
        const m = await bot.telegram.sendPhoto(id, photo, { caption: html, parse_mode: "HTML", reply_markup: AD_MARKUP });
        const sizes = m && m.photo;
        if (!cachedPhotoId && sizes && sizes.length) cachedPhotoId = sizes[sizes.length - 1].file_id;
        return;
      } catch (e) {
        const code = e.response && e.response.error_code;
        const desc = (e.response && e.response.description) || e.message;
        if (code === 403 || code === 429 || /chat not found|migrate/i.test(desc)) throw e; // chat problem, not the picture
        console.log("sendPhoto failed, sending text only for now: " + desc);
        cachedPhotoId = null;
        photoDisabledUntil = Date.now() + 10 * 60 * 1000;
      }
    }
  }
  await bot.telegram.sendMessage(id, html, { parse_mode: "HTML", link_preview_options: { is_disabled: true }, reply_markup: AD_MARKUP });
}

async function broadcastAlert(html, pair) {
  let delivered = 0;
  for (const id of [...chatIds]) {
    try {
      await sendAlertTo(id, html, pair);
      delivered++;
    } catch (e) {
      handleSendError(id, e);
    }
    await sleep(60);
  }
  return delivered;
}

// ---------- Tracker state ----------
const stats = {
  startedAt: Date.now(), ticks: 0, lastTick: 0, lastOkTick: 0, lastError: null,
  sigsQueued: 0, txFetched: 0, buysFound: 0, alertsSent: 0, lastBuyAt: 0, sources: [],
  failStreak: 0, lastNotice: 0
};
const sourceState = new Map(); // address -> { lastSig }
const queue = []; // { sig, tries, prio }
const queued = new Set();
const seenTx = new Set();
let running = false;
let lastNoChatWarn = 0;

async function processSignature(sig, pair, viaPool) {
  if (seenTx.has(sig)) return "done";
  let tx;
  try {
    tx = await getTx(sig);
  } catch (e) {
    stats.lastError = "getTransaction: " + e.message;
    console.log("getTransaction failed: " + e.message);
    return "retry";
  }
  if (!tx) return "retry"; // not indexed yet
  stats.txFetched++;
  seenTx.add(sig);
  if (!tx.meta || tx.meta.err || !tx.transaction) return "done";

  const buy = parseBuy(tx, { viaPool });
  if (!buy) return "done";
  stats.buysFound++;

  const solPrice = await getSolPrice();
  const price = parseFloat(pair.priceUsd || 0);
  const spentSol = quoteSolSpent(tx, buy.buyer);
  const spentUsd = spentSol > 0 ? spentSol * solPrice : buy.amount * price; // estimate if the SOL side is unknown
  if (spentUsd < MIN_BUY_USD) return "done";

  const holders = await withTimeout(getHolderCount(), 15000).catch(() => null);
  const html = buildAlertHtml({
    buyer: buy.buyer,
    amount: buy.amount,
    spentUsd,
    spentSol,
    spentApprox: !(spentSol > 0),
    prevBal: prevFinu(tx, buy.buyer),
    price,
    holders,
    sig,
    chartUrl: pair.url || "https://dexscreener.com/solana/" + (pair.pairAddress || FINU_MINT)
  });
  const delivered = await broadcastAlert(html, pair);
  stats.alertsSent += delivered;
  stats.lastBuyAt = Date.now();
  console.log("Buy alert: " + Math.round(buy.amount) + " FINU ($" + spentUsd.toFixed(2) + ") sent to " + delivered + " chat(s)");
  return "done";
}

// Pools are checked before the mint address, which also sees plain transfers.
async function listSources() {
  const pairs = await getPairs();
  const out = [];
  pairs.slice(0, 3).forEach((p, i) => {
    if (!p.pairAddress) return;
    poolOwners.add(p.pairAddress);
    out.push({ address: p.pairAddress, label: (p.dexId || "pool") + (i ? "#" + (i + 1) : ""), prio: 0 });
  });
  if (WATCH_MINT) out.push({ address: FINU_MINT, label: "mint", prio: 1 });
  return out;
}

async function pollSource(src, enqueue) {
  let st = sourceState.get(src.address);
  if (!st) {
    st = { lastSig: null };
    sourceState.set(src.address, st);
  }
  if (!st.lastSig) {
    // First look: remember where we are, send nothing.
    const first = (await rpc("getSignaturesForAddress", [src.address, { limit: 1, commitment: "confirmed" }])) || [];
    if (first.length) {
      st.lastSig = first[0].signature;
      console.log("Watching " + src.label + " " + src.address + " from " + st.lastSig.slice(0, 8) + "...");
    }
    return 0;
  }
  const sigs = (await rpc("getSignaturesForAddress", [src.address, { until: st.lastSig, limit: 50, commitment: "confirmed" }])) || [];
  if (!sigs.length) return 0;
  st.lastSig = sigs[0].signature; // newest
  if (!enqueue) return 0; // nobody to alert yet, just keep the position current
  let added = 0;
  for (const s of sigs.slice().reverse()) {
    if (s.err || seenTx.has(s.signature) || queued.has(s.signature)) continue;
    queue.push({ sig: s.signature, tries: 0, prio: src.prio });
    queued.add(s.signature);
    added++;
  }
  stats.sigsQueued += added;
  return added;
}

async function processQueue(pair) {
  queue.sort((a, b) => a.prio - b.prio); // stable: pools first, oldest first inside each group
  let n = 0;
  const retry = []; // tried again on the next check, not immediately (the node may not have indexed it yet)
  while (queue.length && n < MAX_PER_TICK) {
    const item = queue.shift();
    n++;
    const result = await processSignature(item.sig, pair, item.prio === 0);
    if (result === "retry" && ++item.tries < 4) retry.push(item);
    else queued.delete(item.sig);
  }
  queue.push(...retry);
  if (queue.length > 300) queue.splice(300).forEach((i) => queued.delete(i.sig));
}

async function checkBuys() {
  if (running) return; // never overlap runs
  running = true;
  stats.ticks++;
  stats.lastTick = Date.now();
  let failed = false;
  try {
    const hasChats = chatIds.size > 0;
    if (!hasChats && Date.now() - lastNoChatWarn > 300000) {
      lastNoChatWarn = Date.now();
      console.log("No alert chats registered. Add the bot to your group and send /start there, or set ALERT_CHAT_IDS in .env");
    }
    const pair = await getPair();
    const sources = await listSources();
    stats.sources = sources.map((s) => s.label + " " + s.address.slice(0, 4) + ".." + s.address.slice(-4));
    let added = 0;
    for (const src of sources) {
      try {
        added += await pollSource(src, hasChats);
      } catch (e) {
        failed = true;
        stats.lastError = src.label + ": " + e.message;
        console.log("Poll " + src.label + " failed: " + e.message);
      }
    }
    if (hasChats) await processQueue(pair);
    if (added) console.log("Tick: " + added + " new transaction(s), " + queue.length + " waiting, " + stats.alertsSent + " alerts sent so far");
  } catch (e) {
    failed = true;
    stats.lastError = e.message;
    console.log("Check error: " + e.message);
  } finally {
    if (!failed) {
      stats.lastOkTick = Date.now();
      stats.failStreak = 0;
    } else {
      stats.failStreak++;
    }
    running = false;
  }

  // Tell the group once if the tracker cannot read Solana, instead of failing silently.
  try {
    if (stats.failStreak >= 4 && chatIds.size > 0 && process.env.PROBLEM_NOTICES !== "0" && Date.now() - stats.lastNotice > 6 * 3600 * 1000) {
      stats.lastNotice = Date.now();
      await broadcast(
        "BUY TRACKER OFFLINE\n\n" +
          "The bot cannot read Solana transactions right now, so buy alerts are paused.\n" +
          "Reason: " + (stats.lastError || "unknown") + "\n\n" +
          "Admin: set RPC_URL in .env to a Helius, QuickNode or Alchemy endpoint, restart the bot, then send /debug."
      );
    }
  } catch (e) {}
  // Heartbeat in the console about every 5 minutes
  if (stats.ticks % Math.max(1, Math.round(300000 / CHECK_INTERVAL_MS)) === 0) {
    console.log("Heartbeat: checks=" + stats.ticks + " inspected=" + stats.txFetched + " buys=" + stats.buysFound + " alerts=" + stats.alertsSent + " chats=" + chatIds.size + " lastError=" + (stats.lastError || "none"));
  }
}

// ---------- Message builders ----------
async function statusText() {
  const pair = await getPair();
  const price = parseFloat(pair.priceUsd);
  const pc = pair.priceChange || {};
  const h24 = (pair.txns && pair.txns.h24) || {};
  const h1 = (pair.txns && pair.txns.h1) || {};
  return (
    "FOX INU FINU Price\n\n" +
    "Price: " + fmtPrice(price) + "\n" +
    "1h: " + pct(pc.h1) + " | 24h: " + pct(pc.h24) + "\n\n" +
    "Market Cap: " + fmt(pair.marketCap || pair.fdv) + "\n" +
    "Liquidity: " + fmt(pair.liquidity && pair.liquidity.usd) + "\n" +
    "Volume 24h: " + fmt(pair.volume && pair.volume.h24) + "\n" +
    "Buys 24h: " + (h24.buys || 0) + " | Sells 24h: " + (h24.sells || 0) + "\n" +
    "Buys 1h: " + (h1.buys || 0) + " | Sells 1h: " + (h1.sells || 0)
  );
}

function raidText() {
  return (
    "FOX INU $FINU - THE FOX IS LOOSE\n\n" +
    "You are still early. The pack is forming. The chart has not even started.\n\n" +
    "This is not another dead meme. This is a MOVEMENT.\n\n" +
    "Why apes are buying FINU:\n" +
    "- Fox meta is next. Dogs had their run.\n" +
    "- Low cap = room to run\n" +
    "- Whales are watching. Buys are printing.\n" +
    "- Community is loud, active, and hungry\n\n" +
    "You can watch it pump. Or you can BE the pump.\n\n" +
    "APE IN NOW. JOIN THE PACK.\n\n" +
    "CA: " + FINU_MINT + "\n" +
    "Chart: https://dexscreener.com/solana/" + FINU_MINT + "\n" +
    "Buy: https://jup.ag/swap/SOL-" + FINU_MINT
  );
}

const NO_PREVIEW = { link_preview_options: { is_disabled: true } };

async function replyCA(ctx) {
  await ctx.reply("FOX INU CA - Tap to copy:\n<code>" + FINU_MINT + "</code>", { parse_mode: "HTML", ...NO_PREVIEW });
}

// ---------- Cooldowns for keyword replies ----------
const lastReply = new Map();
function onCooldown(chatId, kind, ms) {
  const key = chatId + ":" + kind;
  const now = Date.now();
  if (now - (lastReply.get(key) || 0) < ms) return true;
  lastReply.set(key, now);
  return false;
}

// ---------- Admin check (cached) ----------
const adminCache = new Map();
async function isAdmin(chatId, userId) {
  const key = chatId + ":" + userId;
  const hit = adminCache.get(key);
  if (hit && Date.now() - hit.t < 60000) return hit.v;
  const m = await bot.telegram.getChatMember(chatId, userId);
  const v = m.status === "administrator" || m.status === "creator";
  adminCache.set(key, { v, t: Date.now() });
  if (adminCache.size > 2000) adminCache.clear();
  return v;
}
async function requireAdmin(ctx) {
  if (!isGroup(ctx.chat)) return true;
  if (ctx.message && ctx.message.sender_chat) return true; // anonymous admin
  try {
    return await isAdmin(ctx.chat.id, ctx.from.id);
  } catch (e) {
    return false;
  }
}

// ---------- Link detection ----------
function messageHasLink(msg) {
  const text = msg.text || msg.caption || "";
  const ents = (msg.entities || []).concat(msg.caption_entities || []);
  for (const e of ents) {
    if (e.type === "url" || e.type === "text_link") return true; // includes hidden links
    if (BLOCK_MENTIONS && e.type === "mention") return true;
  }
  return /(https?:\/\/|www\.|t\.me\/|telegram\.me\/)/i.test(text);
}

// ---------- Middleware ----------
// 1) Log commands (and everything when DEBUG=1).
bot.use(async (ctx, next) => {
  const msg = ctx.message || ctx.update.edited_message;
  const text = msg && (msg.text || msg.caption);
  const isCmd = !!text && text.startsWith("/");
  if (ctx.chat && (DEBUG || isCmd)) {
    console.log(
      "[" + new Date().toISOString() + "] " + ctx.updateType +
      " chat=" + ctx.chat.id + " (" + ctx.chat.type + ")" +
      " from=" + (ctx.from && ctx.from.id) +
      (text ? " text=" + JSON.stringify(text.slice(0, 60)) : "")
    );
  }
  return next();
});

// 2) Register groups and delete links from non-admins.
bot.use(async (ctx, next) => {
  const msg = ctx.message || ctx.update.edited_message;
  if (!msg || !isGroup(ctx.chat)) return next();
  addChat(ctx.chat.id);
  if (!messageHasLink(msg)) return next();
  if (msg.sender_chat) return next(); // anonymous admin or linked channel
  if (!msg.from || msg.from.is_bot) return next();
  try {
    if (await isAdmin(ctx.chat.id, msg.from.id)) return next();
    await ctx.telegram.deleteMessage(ctx.chat.id, msg.message_id);
  } catch (e) {
    console.log("Link filter skipped (give the bot admin + delete rights): " + e.message);
    return next();
  }
  try {
    const name = msg.from.first_name || "friend";
    const warn = await ctx.telegram.sendMessage(ctx.chat.id, "Links are not allowed here, " + name + ". Please ask an admin first. No scam links.");
    setTimeout(() => ctx.telegram.deleteMessage(ctx.chat.id, warn.message_id).catch(() => {}), 8000);
  } catch (e) {}
  // message was deleted, so stop here
});

// 3) Track when the bot is added to or removed from a group.
bot.on("my_chat_member", safe("my_chat_member", async (ctx) => {
  const u = ctx.update.my_chat_member;
  if (!isGroup(u.chat)) return;
  const status = u.new_chat_member.status;
  if (status === "member" || status === "administrator") addChat(u.chat.id);
  else if (status === "left" || status === "kicked") removeChat(u.chat.id);
}));

// ---------- Commands ----------
bot.command(["start", "help"], safe("start", async (ctx) => {
  const head = "WELCOME TO FOX INU BOT\n\n" + "Tracking Fox Inu FINU on Solana\n\n";
  const tail =
    "Commands:\n" +
    "/status Price\n" +
    "/price Price\n" +
    "/ca Contract\n" +
    "/buy How to buy\n" +
    "/raid Shill text";
  let mid = "";
  try {
    const pair = await withTimeout(getPair(), 5000);
    const h24 = (pair.txns && pair.txns.h24) || {};
    mid =
      "Price Now: " + fmtPrice(parseFloat(pair.priceUsd)) + "\n" +
      "Market Cap: " + fmt(pair.marketCap || pair.fdv) + "\n" +
      "Liquidity: " + fmt(pair.liquidity && pair.liquidity.usd) + "\n" +
      "Volume 24h: " + fmt(pair.volume && pair.volume.h24) + "\n" +
      "Buys 24h: " + (h24.buys || 0) + " | Sells: " + (h24.sells || 0) + "\n\n";
  } catch (e) {
    console.log("start: price unavailable: " + e.message);
  }
  await ctx.reply(head + mid + tail, NO_PREVIEW); // always replies, even if price fails
  await replyCA(ctx);
}));

async function priceHandler(ctx) {
  try {
    await ctx.reply(await withTimeout(statusText(), 8000), NO_PREVIEW);
  } catch (e) {
    console.log("status error: " + e.message);
    await ctx.reply("Busy now, try again in 10s.");
  }
}
bot.command(["status", "price"], safe("status", priceHandler));
bot.command("ca", safe("ca", replyCA));
bot.command("raid", safe("raid", (ctx) => ctx.reply(raidText(), NO_PREVIEW)));
bot.command("buy", safe("buy", async (ctx) => {
  await ctx.reply(
    "HOW TO BUY FOX INU - $FINU\n\n" +
      "1. Copy CA with /ca\n" +
      "2. Open Phantom or Solflare\n" +
      "3. Swap SOL for FINU on Jupiter\n\n" +
      "BUY HERE:\nhttps://jup.ag/swap/SOL-" + FINU_MINT + "\n\n" +
      "CHART HERE:\nhttps://dexscreener.com/solana/" + FINU_MINT,
    NO_PREVIEW
  );
  await replyCA(ctx);
}));
bot.command("chatid", safe("chatid", (ctx) => ctx.reply("Chat id: " + ctx.chat.id)));

// Tracker health report (admins only). Shows the real reason when alerts are not coming.
bot.command("debug", safe("debug", async (ctx) => {
  if (!(await requireAdmin(ctx))) return;
  let probe;
  try {
    const t0 = Date.now();
    const slot = await rpc("getSlot", []);
    probe = "OK (slot " + slot + ", " + (Date.now() - t0) + "ms)";
  } catch (e) {
    probe = "FAILED: " + e.message;
  }
  const lines = [
    "BUY TRACKER STATUS",
    "",
    "RPC: " + rpcHost() + (RPC_URL === PUBLIC_RPC ? " (public endpoint, set RPC_URL to a Helius/QuickNode key)" : ""),
    "RPC test: " + probe,
    "Alert chats: " + chatIds.size + (isGroup(ctx.chat) ? " | this chat: " + (chatIds.has(ctx.chat.id) ? "yes" : "NO") : ""),
    "Watching: " + (stats.sources.length ? stats.sources.join(", ") : "nothing yet"),
    "Checks run: " + stats.ticks + " (last " + ago(stats.lastTick) + ", last clean " + ago(stats.lastOkTick) + ")",
    "Transactions queued: " + stats.sigsQueued + " | inspected: " + stats.txFetched + " | waiting: " + queue.length,
    "Buys found: " + stats.buysFound + " | alerts sent: " + stats.alertsSent + " | last buy: " + ago(stats.lastBuyAt),
    "Min buy: $" + MIN_BUY_USD + " | alert picture: " + describeImage(),
    "Last error: " + (stats.lastError || "none")
  ];
  await ctx.reply(lines.join("\n"), NO_PREVIEW);
}));

// Sends a sample alert here so you can confirm delivery works (admins only).
bot.command("testalert", safe("testalert", async (ctx) => {
  if (!(await requireAdmin(ctx))) return;
  let pair = null;
  try {
    pair = await getPair();
  } catch (e) {}
  const price = pair ? parseFloat(pair.priceUsd || 0) : 0;
  const spentSol = 1.335;
  const spentUsd = spentSol * (await getSolPrice());
  const amount = price > 0 ? spentUsd / price : 1000000;
  const holders = await withTimeout(getHolderCount(), 15000).catch(() => null);
  const html =
    "<i>TEST ALERT - this is not a real buy</i>\n\n" +
    buildAlertHtml({
      buyer: "11111111111111111111111111111111",
      amount,
      spentUsd,
      spentSol,
      spentApprox: false,
      prevBal: 0, // shows Position: New holder!
      price,
      holders,
      sig: "test",
      chartUrl: pair && pair.url ? pair.url : "https://dexscreener.com/solana/" + (pair && pair.pairAddress ? pair.pairAddress : FINU_MINT)
    });
  try {
    await sendAlertTo(ctx.chat.id, html, pair);
  } catch (e) {
    const desc = (e.response && e.response.description) || e.message;
    await ctx.reply("Could not send the test alert: " + desc);
  }
}));

// ---------- Welcome new members ----------
bot.on("new_chat_members", safe("new_chat_members", async (ctx) => {
  const chatId = ctx.chat.id;
  for (const m of ctx.message.new_chat_members || []) {
    if (m.is_bot) continue;
    // Tags the person by name (tappable) so the welcome is clearly for them
    const fullName = [m.first_name, m.last_name].filter(Boolean).join(" ") || "Friend";
    const mention = '<a href="tg://user?id=' + m.id + '">' + esc(fullName) + "</a>";
    const sent = await ctx.reply(
      "WELCOME TO FOX INU, " + mention + "\n\n" +
        "You just joined the pack. The Fox is awake.\n\n" +
        "What to do first:\n" +
        "1. Tap /ca to copy contract\n" +
        "2. Type /price to see live price\n" +
        "3. Stay active - early pack gets rewarded\n\n" +
        "No DM first rule: Admins will NEVER DM you first. Beware of fakes.\n\n" +
        "Type /raid to help shill FINU.",
      { parse_mode: "HTML", ...NO_PREVIEW }
    );
    // Remove the welcome after a few seconds so the group is not spammed (needs delete rights)
    setTimeout(() => ctx.telegram.deleteMessage(chatId, sent.message_id).catch(() => {}), WELCOME_DELETE_SEC * 1000);
  }
  // Also remove the "X joined the group" line
  ctx.deleteMessage().catch(() => {});
}));

// ---------- Keyword replies in groups ----------
const CA_REGEX = /^(ca|contract|address|what is (the )?ca|whats the ca|where is (the )?ca)$|\b(send|drop|post|share|give)( me)?( the)? ca\b/;
const PRICE_REGEX = /^(price|what is (the )?price|whats the price|how much)$/;

bot.on("text", safe("text", async (ctx) => {
  if (!isGroup(ctx.chat)) return;
  const raw = ctx.message.text || "";
  if (raw.startsWith("/")) return;
  const text = raw.toLowerCase().replace(/[^a-z0-9\s]/g, "").replace(/\s+/g, " ").trim();
  if (CA_REGEX.test(text)) {
    if (!onCooldown(ctx.chat.id, "ca", 20000)) await replyCA(ctx);
    return;
  }
  if (PRICE_REGEX.test(text)) {
    if (!onCooldown(ctx.chat.id, "price", 20000)) await priceHandler(ctx);
  }
}));

// ---------- Errors, startup, shutdown ----------
bot.catch((err, ctx) => {
  console.log("Bot error (" + (ctx && ctx.updateType) + "): " + (err && err.message));
});
process.on("unhandledRejection", (err) => {
  console.log("Unhandled rejection: " + (err && err.message ? err.message : err));
});

const COMMAND_LIST = [
  { command: "start", description: "WELCOME TO FOX INU BOT" },
  { command: "ca", description: "Copy contract address" },
  { command: "price", description: "Live FINU price" },
  { command: "status", description: "Full FINU status" },
  { command: "raid", description: "Get shill text to raid" },
  { command: "buy", description: "How to buy FINU" }
];

function main() {
  bot.telegram.setMyCommands(COMMAND_LIST).catch((e) => console.log("setMyCommands failed: " + e.message));
  bot.telegram
    .setMyCommands(COMMAND_LIST, { scope: { type: "all_group_chats" } })
    .catch((e) => console.log("setMyCommands (groups) failed: " + e.message));

  bot.telegram
    .getMe()
    .then((me) => console.log("Logged in as @" + me.username + " (privacy mode " + (me.can_read_all_group_messages ? "OFF" : "ON") + ")"))
    .catch((e) => console.log("getMe failed (check BOT_TOKEN): " + e.message));

  bot
    .launch({ dropPendingUpdates: true })
    .catch((e) => {
      const conflict = /409|Conflict/i.test(e.message || "");
      console.log("Launch failed: " + e.message + (conflict ? " (another copy of this bot is already running with the same token, stop it)" : ""));
      process.exit(1);
    });
  // Names only, never values: shows exactly which variables this running copy received.
  const seenNames = Object.keys(process.env).filter((k) => !/^(npm_|render|node|path|home|pwd|shlvl|oldpwd|hostname|term|lang|_|is_pull|port|web_concurrency|xdg|user|logname|shell|tz)/i.test(k));
  console.log("Env variable names seen: " + (seenNames.join(", ") || "(none)"));
  console.log("Bot running. RPC: " + rpcHost() + (RPC_URL === PUBLIC_RPC ? " (PUBLIC, expect rate limits, set RPC_URL)" : "") + ". Alert chats: " + chatIds.size);

  const first = setTimeout(checkBuys, 3000);
  const timer = setInterval(checkBuys, CHECK_INTERVAL_MS);
  const server = http
    .createServer((req, res) => res.end("FINU Tracker Running"))
    .on("error", (e) => console.log("HTTP server error: " + e.message))
    .listen(process.env.PORT || 3000);

  function shutdown(signal) {
    console.log("Stopping (" + signal + ")");
    clearTimeout(first);
    clearInterval(timer);
    server.close();
    try {
      bot.stop(signal);
    } catch (e) {}
  }
  process.once("SIGINT", () => shutdown("SIGINT"));
  process.once("SIGTERM", () => shutdown("SIGTERM"));
}

// Not "require.main === module": process managers like pm2 load the file via require and would never start the bot.
if (process.env.NODE_ENV !== "test") main();

module.exports = { bot, parseBuy, finuDeltas, messageHasLink, poolOwners, checkBuys, stats, rpc, getTx, getPairs, tokenAmt, rpcHost, chatIds, envGet, buildAlertHtml, sendAlertTo };
