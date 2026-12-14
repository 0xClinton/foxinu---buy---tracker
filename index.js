"use strict";
/*
 * FOX INU (FINU) Telegram bot v2
 *
 * .env options:
 *   BOT_TOKEN        (required) token from @BotFather
 *   RPC_URL          Helius / QuickNode / Alchemy URL (public RPC will rate limit you)
 *   ALERT_CHAT_IDS   comma separated group ids that always get buy alerts, e.g. -1001234567890
 *   WHALE_MIN        wallet value in USD that counts as a big wallet (default 10000)
 *   WHALE_BUY_USD    single buy size in USD that counts as a whale buy (default 1000)
 *   MIN_BUY_USD      ignore buys smaller than this (default 1)
 *   BLOCK_MENTIONS   "1" to also delete messages that contain @usernames
 *   DEBUG            "1" to log every update
 *   PORT             health check port (default 3000)
 */
const fs = require("fs");
const http = require("http");
require("dotenv").config();
const { Telegraf } = require("telegraf");
const axios = require("axios");

// ---------- Config ----------
const BOT_TOKEN = process.env.BOT_TOKEN;
if (!BOT_TOKEN && process.env.NODE_ENV !== "test") {
  console.error("BOT_TOKEN is missing in .env");
  process.exit(1);
}
const FINU_MINT = "3roGjzv4TeaWFN8VN6hfUKAsmoVUrYmmB2Dz3NYF1GAA";
const RPC_URL = process.env.RPC_URL || "https://api.mainnet-beta.solana.com";
const WHALE_MIN = Number(process.env.WHALE_MIN || 10000);
const WHALE_BUY_USD = Number(process.env.WHALE_BUY_USD || 1000);
const MIN_BUY_USD = Number(process.env.MIN_BUY_USD || 1);
const BLOCK_MENTIONS = process.env.BLOCK_MENTIONS === "1";
const DEBUG = process.env.DEBUG === "1";
const CHECK_INTERVAL_MS = 30 * 1000;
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
function safe(name, fn) {
  return async (ctx) => {
    try {
      await fn(ctx);
    } catch (e) {
      console.log("[" + name + "] error: " + (e && e.message));
    }
  };
}

// ---------- Alert chats (groups only, saved to disk) ----------
const chatIds = new Set();
(function loadChats() {
  try {
    JSON.parse(fs.readFileSync(CHATS_FILE, "utf8")).forEach((id) => chatIds.add(id));
  } catch (e) {}
  (process.env.ALERT_CHAT_IDS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .forEach((id) => chatIds.add(Number(id)));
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
let cachedPair = null;
let cachedPairTime = 0;
let cachedSol = { price: 200, time: 0 };

async function getPair() {
  const now = Date.now();
  if (cachedPair && now - cachedPairTime < 30000) return cachedPair;
  try {
    const res = await axios.get("https://api.dexscreener.com/latest/dex/tokens/" + FINU_MINT, { timeout: 8000 });
    const pairs = ((res.data && res.data.pairs) || []).filter((p) => p.chainId === "solana");
    pairs.sort((a, b) => ((b.liquidity && b.liquidity.usd) || 0) - ((a.liquidity && a.liquidity.usd) || 0));
    if (pairs.length === 0) throw new Error("No Solana pairs found for FINU");
    cachedPair = pairs[0];
    cachedPairTime = now;
    return cachedPair;
  } catch (e) {
    if (cachedPair) return cachedPair; // stale data beats no data
    throw e;
  }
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
      throw e;
    }
  }
}

// Returns null on failure so alerts never show fake zeros.
async function getWallet(wallet) {
  try {
    const bal = await rpc("getBalance", [wallet]);
    const solBal = ((bal && bal.value) || 0) / 1e9;
    const solPrice = await getSolPrice();
    const tok = await rpc("getTokenAccountsByOwner", [wallet, { mint: FINU_MINT }, { encoding: "jsonParsed" }]);
    let finuBal = 0;
    for (const a of (tok && tok.value) || []) {
      finuBal += parseFloat(a.account.data.parsed.info.tokenAmount.uiAmount || 0);
    }
    const pair = await getPair();
    const finuPrice = parseFloat(pair.priceUsd || 0);
    return { total: solBal * solPrice + finuBal * finuPrice, solBal, finuBal, finuPrice, solPrice };
  } catch (e) {
    console.log("getWallet error: " + e.message);
    return null;
  }
}

// ---------- Buy detection ----------
// Owners that hold the pool's FINU. Learned from clear buys so that sells are not mistaken for buys.
const poolOwners = new Set();

function getSigner(tx) {
  const keys = (tx.transaction && tx.transaction.message && tx.transaction.message.accountKeys) || [];
  if (keys.length === 0) return null;
  return typeof keys[0] === "string" ? keys[0] : keys[0].pubkey;
}

// Net FINU change per owner. A buy = someone gains FINU while someone else (the pool) loses it.
function parseBuy(tx) {
  const pre = (tx.meta && tx.meta.preTokenBalances) || [];
  const post = (tx.meta && tx.meta.postTokenBalances) || [];
  const delta = {};
  for (const b of post) {
    if (b.mint !== FINU_MINT || !b.owner) continue;
    delta[b.owner] = (delta[b.owner] || 0) + parseFloat(b.uiTokenAmount.uiAmount || 0);
  }
  for (const b of pre) {
    if (b.mint !== FINU_MINT || !b.owner) continue;
    delta[b.owner] = (delta[b.owner] || 0) - parseFloat(b.uiTokenAmount.uiAmount || 0);
  }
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
  return null;
}

async function broadcast(msg) {
  for (const id of [...chatIds]) {
    try {
      await bot.telegram.sendMessage(id, msg, { link_preview_options: { is_disabled: true } });
    } catch (e) {
      const code = e.response && e.response.error_code;
      const desc = (e.response && e.response.description) || e.message;
      console.log("Alert to " + id + " failed: " + desc);
      if (code === 403 || (code === 400 && /chat not found/i.test(desc))) removeChat(id);
      // "migrated to supergroup" gives a new id
      const newId = e.response && e.response.parameters && e.response.parameters.migrate_to_chat_id;
      if (newId) {
        removeChat(id);
        addChat(newId);
      }
    }
    await sleep(60); // stay well under Telegram flood limits
  }
}

let running = false;
let lastSig = null;
let trackedPool = null;
const pending = new Map(); // signatures that were not indexed yet: sig -> attempts
const seenTx = new Set();

async function processSignature(sig, pair) {
  if (seenTx.has(sig)) return "done";
  let tx;
  try {
    tx = await rpc("getTransaction", [sig, { encoding: "jsonParsed", maxSupportedTransactionVersion: 0, commitment: "confirmed" }]);
  } catch (e) {
    console.log("getTransaction failed: " + e.message);
    return "retry";
  }
  if (!tx) return "retry"; // not indexed yet
  seenTx.add(sig);
  if (!tx.meta || tx.meta.err || !tx.transaction) return "done";

  const buy = parseBuy(tx);
  if (!buy) return "done";

  const price = parseFloat(pair.priceUsd || 0);
  const buyUSD = buy.amount * price;
  if (buyUSD < MIN_BUY_USD) return "done";

  const w = await getWallet(buy.buyer);
  const bigBuy = buyUSD >= WHALE_BUY_USD;
  const bigWallet = w ? w.total >= WHALE_MIN : false;
  const title = bigBuy ? "WHALE BUY FINU" : bigWallet ? "BIG WALLET BUY FINU" : "NEW BUY FINU";

  let msg = title + "\n\nBuy: " + Math.round(buy.amount).toLocaleString("en-US") + " FINU about $" + buyUSD.toFixed(2) + "\n";
  if (w) {
    msg +=
      "Wallet holds: $" + w.total.toFixed(2) + "\n" +
      "Wallet SOL: " + w.solBal.toFixed(4) + " SOL about $" + (w.solBal * w.solPrice).toFixed(2) + "\n" +
      "Wallet FINU: " + Math.round(w.finuBal).toLocaleString("en-US") + " FINU about $" + (w.finuBal * w.finuPrice).toFixed(2) + "\n";
  } else {
    msg += "Wallet info: unavailable right now\n";
  }
  msg += "Price: " + fmtPrice(price) + "\n\nWallet: " + buy.buyer + "\nhttps://solscan.io/tx/" + sig;
  await broadcast(msg);
  return "done";
}

async function checkBuys() {
  if (running) return; // never overlap runs
  if (chatIds.size === 0) return;
  running = true;
  try {
    const pair = await getPair();
    const pool = pair.pairAddress;
    poolOwners.add(pool);
    if (pool !== trackedPool) {
      trackedPool = pool;
      lastSig = null;
      pending.clear();
    }

    // First run: remember where we are and send nothing.
    if (!lastSig) {
      const first = (await rpc("getSignaturesForAddress", [pool, { limit: 1, commitment: "confirmed" }])) || [];
      if (first.length) {
        lastSig = first[0].signature;
        console.log("Tracking pool " + pool + " from " + lastSig.slice(0, 8) + "...");
      }
      return;
    }

    const sigs = (await rpc("getSignaturesForAddress", [pool, { until: lastSig, limit: 50, commitment: "confirmed" }])) || [];
    const todo = [...pending.keys()];
    if (sigs.length) {
      lastSig = sigs[0].signature; // newest
      for (const s of sigs.slice().reverse()) {
        if (!s.err && !todo.includes(s.signature)) todo.push(s.signature); // oldest first
      }
    }

    for (const sig of todo) {
      const result = await processSignature(sig, pair);
      if (result === "retry") {
        const n = (pending.get(sig) || 0) + 1;
        if (n >= 4) pending.delete(sig);
        else pending.set(sig, n);
      } else {
        pending.delete(sig);
      }
    }
    if (seenTx.size > 500) {
      const keep = [...seenTx].slice(-250);
      seenTx.clear();
      keep.forEach((s) => seenTx.add(s));
    }
  } catch (e) {
    console.log("Check error: " + e.message);
  } finally {
    running = false;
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

// ---------- Cooldowns for keyword replies (stops spam in busy groups) ----------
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
// 1) Log commands (and everything when DEBUG=1) so you can see whether updates arrive.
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

// ---------- Commands (all wrapped so a failure is logged, never silent) ----------
bot.command(["start", "help"], safe("start", async (ctx) => {
  const head =
    "WELCOME TO FOX INU BOT\n\n" +
    "Tracking Fox Inu FINU on Solana\n\n";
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

// ---------- Welcome new members ----------
bot.on("new_chat_members", safe("new_chat_members", async (ctx) => {
  for (const m of ctx.message.new_chat_members || []) {
    if (m.is_bot) continue;
    const name = m.first_name || "Friend";
    await ctx.reply(
      "WELCOME TO FOX INU, " + name + "\n\n" +
        "You just joined the pack. The Fox is awake.\n\n" +
        "What to do first:\n" +
        "1. Tap /ca to copy contract\n" +
        "2. Type /price to see live price\n" +
        "3. Stay active - early pack gets rewarded\n\n" +
        "No DM first rule: Admins will NEVER DM you first. Beware of fakes.\n\n" +
        "Type /raid to help shill FINU."
    );
  }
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
  // Menu for private chats and for groups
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
  console.log("Bot running");

  const timer = setInterval(checkBuys, CHECK_INTERVAL_MS);
  const server = http
    .createServer((req, res) => res.end("FINU Tracker Running"))
    .on("error", (e) => console.log("HTTP server error: " + e.message))
    .listen(process.env.PORT || 3000);

  function shutdown(signal) {
    console.log("Stopping (" + signal + ")");
    clearInterval(timer);
    server.close();
    try {
      bot.stop(signal);
    } catch (e) {}
  }
  process.once("SIGINT", () => shutdown("SIGINT"));
  process.once("SIGTERM", () => shutdown("SIGTERM"));
}

if (require.main === module) main();

module.exports = { bot, parseBuy, messageHasLink, poolOwners, checkBuys };
