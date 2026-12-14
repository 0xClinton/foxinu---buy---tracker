const fs = require("fs");
const http = require("http");
const dotenv = require("dotenv");
dotenv.config();
const { Telegraf } = require("telegraf");
const axios = require("axios");

// ---------- Config ----------
const BOT_TOKEN = process.env.BOT_TOKEN;
if (!BOT_TOKEN) {
  console.error("BOT_TOKEN missing in .env");
  process.exit(1);
}
const FINU_MINT = "3roGjzv4TeaWFN8VN6hfUKAsmoVUrYmmB2Dz3NYF1GAA";
// Use a Helius / QuickNode / Alchemy URL here. The public RPC will rate limit you.
const RPC_URL = process.env.RPC_URL || "https://api.mainnet-beta.solana.com";
const WHALE_MIN = Number(process.env.WHALE_MIN || 10000);        // wallet total value in USD
const WHALE_BUY_USD = Number(process.env.WHALE_BUY_USD || 1000); // single buy size in USD
const CHECK_INTERVAL_MS = 30 * 1000;
const CHATS_FILE = "chats.json";
const BLOCK_MENTIONS = false; // set true to also delete messages containing @username

const bot = new Telegraf(BOT_TOKEN);

// ---------- State ----------
let seenTx = new Set();
let seeded = false;
let running = false;
let cachedPair = null;
let cachedPairTime = 0;
let cachedSol = { price: 200, time: 0 };

// ---------- Alert chats (persisted, groups only) ----------
function loadChats() {
  const ids = new Set();
  try {
    const saved = JSON.parse(fs.readFileSync(CHATS_FILE, "utf8"));
    saved.forEach((id) => ids.add(id));
  } catch (e) {}
  (process.env.ALERT_CHAT_IDS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .forEach((id) => ids.add(Number(id)));
  return ids;
}
const chatIds = loadChats();
function saveChats() {
  try {
    fs.writeFileSync(CHATS_FILE, JSON.stringify([...chatIds]));
  } catch (e) {
    console.log("Could not save chats: " + e.message);
  }
}
function registerChat(ctx) {
  const type = ctx.chat && ctx.chat.type;
  if (type !== "group" && type !== "supergroup") return; // no alerts to private chats
  if (!chatIds.has(ctx.chat.id)) {
    chatIds.add(ctx.chat.id);
    saveChats();
  }
}

// ---------- Helpers ----------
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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- Market data ----------
async function getPair() {
  const now = Date.now();
  if (cachedPair && now - cachedPairTime < 30000) return cachedPair;
  try {
    const res = await axios.get("https://api.dexscreener.com/latest/dex/tokens/" + FINU_MINT, { timeout: 10000 });
    const pairs = (res.data && res.data.pairs) || [];
    const sol = pairs.filter((p) => p.chainId === "solana");
    sol.sort((a, b) => ((b.liquidity && b.liquidity.usd) || 0) - ((a.liquidity && a.liquidity.usd) || 0));
    if (sol.length === 0) throw new Error("No Solana pairs found");
    cachedPair = sol[0];
    cachedPairTime = now;
    return cachedPair;
  } catch (e) {
    if (cachedPair) return cachedPair; // stale is better than nothing
    throw e;
  }
}

async function getSolPrice() {
  const now = Date.now();
  if (now - cachedSol.time < 60000) return cachedSol.price;
  try {
    const r = await axios.get("https://api.coingecko.com/api/v3/simple/price?ids=solana&vs_currencies=usd", { timeout: 10000 });
    const p = parseFloat(r.data.solana.usd);
    if (p > 0) cachedSol = { price: p, time: now };
  } catch (e) {
    cachedSol.time = now - 45000; // retry in about 15s, keep the old price meanwhile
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

// Returns null on failure so callers never show fake zeros.
async function getWallet(wallet) {
  try {
    const balRes = await rpc("getBalance", [wallet]);
    const solBal = ((balRes && balRes.value) || 0) / 1e9;
    const solPrice = await getSolPrice();
    const tokRes = await rpc("getTokenAccountsByOwner", [wallet, { mint: FINU_MINT }, { encoding: "jsonParsed" }]);
    let finuBal = 0;
    const accs = (tokRes && tokRes.value) || [];
    for (const a of accs) {
      finuBal += parseFloat(a.account.data.parsed.info.tokenAmount.uiAmount || 0);
    }
    const pair = await getPair();
    const finuPrice = parseFloat(pair.priceUsd || 0);
    const total = solBal * solPrice + finuBal * finuPrice;
    return { total, solBal, finuBal, finuPrice, solPrice };
  } catch (e) {
    console.log("getWallet error: " + e.message);
    return null;
  }
}

// ---------- Buy detection ----------
function getSigner(tx) {
  const keys = (tx.transaction && tx.transaction.message && tx.transaction.message.accountKeys) || [];
  if (keys.length === 0) return null;
  return typeof keys[0] === "string" ? keys[0] : keys[0].pubkey;
}

// A buy = the signer's FINU went up while someone else's FINU (the pool) went down.
function parseBuy(tx) {
  const signer = getSigner(tx);
  if (!signer) return null;
  const pre = tx.meta.preTokenBalances || [];
  const post = tx.meta.postTokenBalances || [];
  const delta = {};
  for (const b of post) {
    if (b.mint !== FINU_MINT || !b.owner) continue;
    delta[b.owner] = (delta[b.owner] || 0) + parseFloat(b.uiTokenAmount.uiAmount || 0);
  }
  for (const b of pre) {
    if (b.mint !== FINU_MINT || !b.owner) continue;
    delta[b.owner] = (delta[b.owner] || 0) - parseFloat(b.uiTokenAmount.uiAmount || 0);
  }
  const signerDelta = delta[signer] || 0;
  if (signerDelta <= 0) return null;
  let othersOut = 0;
  for (const owner of Object.keys(delta)) {
    if (owner !== signer && delta[owner] < 0) othersOut += delta[owner];
  }
  if (othersOut >= 0) return null; // nobody sent tokens out, so not a swap
  return { buyer: signer, amount: signerDelta };
}

async function broadcast(msg) {
  for (const id of [...chatIds]) {
    try {
      await bot.telegram.sendMessage(id, msg);
    } catch (e) {
      const code = e.response && e.response.error_code;
      if (code === 403 || code === 400) {
        // bot was kicked or chat no longer exists
        chatIds.delete(id);
        saveChats();
      }
    }
  }
}

async function checkBuys() {
  if (running) return; // prevent overlapping runs
  if (chatIds.size === 0) return;
  running = true;
  try {
    const pair = await getPair();
    const pool = pair.pairAddress; // swaps touch the pool, not just the mint
    const sigs = (await rpc("getSignaturesForAddress", [pool, { limit: 15 }])) || [];

    // First pass: remember what already exists, send nothing.
    if (!seeded) {
      sigs.forEach((s) => seenTx.add(s.signature));
      seeded = true;
      console.log("Seeded " + sigs.length + " existing transactions");
      return;
    }

    const fresh = sigs.filter((s) => !seenTx.has(s.signature)).reverse(); // oldest first
    for (const s of fresh) {
      seenTx.add(s.signature);
      if (s.err) continue; // skip failed transactions

      let tx;
      try {
        tx = await rpc("getTransaction", [s.signature, { encoding: "jsonParsed", maxSupportedTransactionVersion: 0 }]);
      } catch (e) {
        console.log("getTransaction failed: " + e.message);
        continue;
      }
      if (!tx || !tx.meta || tx.meta.err || !tx.transaction) continue;

      const buy = parseBuy(tx);
      if (!buy) continue;

      const price = parseFloat(pair.priceUsd || 0);
      const buyUSD = buy.amount * price;
      const w = await getWallet(buy.buyer);

      const bigBuy = buyUSD >= WHALE_BUY_USD;
      const bigWallet = w ? w.total >= WHALE_MIN : false;
      const title = bigBuy ? "WHALE BUY FINU" : bigWallet ? "BIG WALLET BUY FINU" : "NEW BUY FINU";

      let msg = title + "\n\nBuy: " + Math.round(buy.amount).toLocaleString("en-US") + " FINU about $" + buyUSD.toFixed(2) + "\n";
      if (w) {
        msg += "Wallet holds: $" + w.total.toFixed(2) + "\n" +
          "Wallet SOL: " + w.solBal.toFixed(4) + " SOL about $" + (w.solBal * w.solPrice).toFixed(2) + "\n" +
          "Wallet FINU: " + Math.round(w.finuBal).toLocaleString("en-US") + " FINU about $" + (w.finuBal * w.finuPrice).toFixed(2) + "\n";
      } else {
        msg += "Wallet info: unavailable right now\n";
      }
      msg += "Price: " + fmtPrice(price) + "\n\nWallet: " + buy.buyer + "\nhttps://solscan.io/tx/" + s.signature;

      await broadcast(msg);
    }

    if (seenTx.size > 300) seenTx = new Set([...seenTx].slice(-150));
  } catch (e) {
    console.log("Check error: " + e.message);
  } finally {
    running = false;
  }
}

// ---------- Message builders ----------
async function sendStatus(ctx) {
  try {
    const pair = await getPair();
    const price = parseFloat(pair.priceUsd);
    const pc = pair.priceChange || {};
    const tx = pair.txns || {};
    const h24 = tx.h24 || {};
    const h1 = tx.h1 || {};
    const msg =
      "FOX INU FINU Price\n\n" +
      "Price: " + fmtPrice(price) + "\n" +
      "1h: " + pct(pc.h1) + " | 24h: " + pct(pc.h24) + "\n\n" +
      "Market Cap: " + fmt(pair.marketCap || pair.fdv) + "\n" +
      "Liquidity: " + fmt(pair.liquidity && pair.liquidity.usd) + "\n" +
      "Volume 24h: " + fmt(pair.volume && pair.volume.h24) + "\n" +
      "Buys 24h: " + (h24.buys || 0) + " | Sells 24h: " + (h24.sells || 0) + "\n" +
      "Buys 1h: " + (h1.buys || 0) + " | Sells 1h: " + (h1.sells || 0);
    await ctx.reply(msg);
  } catch (e) {
    await ctx.reply("Busy now, try again in 10s.");
  }
}

async function sendCA(ctx) {
  await ctx.replyWithHTML("FOX INU CA - Tap to copy:\n<code>" + FINU_MINT + "</code>");
}

function getRaidText() {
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

async function sendBuy(ctx) {
  const msg =
    "HOW TO BUY FOX INU - $FINU\n\n" +
    "1. Copy CA with /ca\n" +
    "2. Open Phantom or Solflare\n" +
    "3. Swap SOL for FINU on Jupiter\n\n" +
    "BUY HERE:\n" + "https://jup.ag/swap/SOL-" + FINU_MINT + "\n\n" +
    "CHART HERE:\n" + "https://dexscreener.com/solana/" + FINU_MINT;
  await ctx.reply(msg);
  await ctx.replyWithHTML("CA - Tap to copy:\n<code>" + FINU_MINT + "</code>");
}

// ---------- Commands ----------
bot.start(async (ctx) => {
  registerChat(ctx);
  try {
    const pair = await getPair();
    const price = parseFloat(pair.priceUsd);
    const tx = (pair.txns && pair.txns.h24) || {};
    const welcome =
      "WELCOME TO FOX INU BOT\n\n" +
      "Tracking Fox Inu FINU on Solana\n\n" +
      "Price Now: " + fmtPrice(price) + "\n" +
      "Market Cap: " + fmt(pair.marketCap || pair.fdv) + "\n" +
      "Liquidity: " + fmt(pair.liquidity && pair.liquidity.usd) + "\n" +
      "Volume 24h: " + fmt(pair.volume && pair.volume.h24) + "\n" +
      "Buys 24h: " + (tx.buys || 0) + " | Sells: " + (tx.sells || 0) + "\n\n" +
      "Commands:\n" +
      "/status Price\n" +
      "/price Price\n" +
      "/ca Contract\n" +
      "/buy How to buy\n" +
      "/raid Shill text";
    await ctx.reply(welcome);
    await ctx.replyWithHTML("Tap CA below to copy:\n<code>" + FINU_MINT + "</code>");
  } catch (e) {
    await ctx.reply("WELCOME TO FOX INU BOT. Use /status for price.");
  }
});

bot.command("status", async (ctx) => {
  registerChat(ctx);
  await sendStatus(ctx);
});
bot.command("price", async (ctx) => {
  registerChat(ctx);
  await sendStatus(ctx);
});
bot.command("ca", async (ctx) => {
  registerChat(ctx);
  await sendCA(ctx);
});
bot.command("buy", async (ctx) => {
  registerChat(ctx);
  await sendBuy(ctx);
});
bot.command("raid", async (ctx) => {
  registerChat(ctx);
  await ctx.reply(getRaidText());
});

bot.on("new_chat_members", async (ctx) => {
  registerChat(ctx);
  const members = ctx.message.new_chat_members || [];
  for (const m of members) {
    if (m.is_bot) continue;
    const name = m.first_name || "Friend";
    const welcome =
      "WELCOME TO FOX INU, " + name + "\n\n" +
      "You just joined the pack. The Fox is awake.\n\n" +
      "What to do first:\n" +
      "1. Tap /ca to copy contract\n" +
      "2. Type /price to see live price\n" +
      "3. Stay active - early pack gets rewarded\n\n" +
      "No DM first rule: Admins will NEVER DM you first. Beware of fakes.\n\n" +
      "Type /raid to help shill FINU.";
    try {
      await ctx.reply(welcome);
    } catch (e) {}
  }
});

// ---------- Link filter + keyword replies ----------
const LINK_REGEX = /(https?:\/\/|www\.|t\.me|telegram\.me|telegram\.dog|\b[a-z0-9-]+\.(com|net|org|io|xyz|app|me|co|ly|gg|fun|site|online|link|top|club|info|live)\b)/i;

function hasLink(ctx) {
  const text = ctx.message.text || "";
  if (LINK_REGEX.test(text)) return true;
  const entities = ctx.message.entities || [];
  for (const e of entities) {
    if (e.type === "url" || e.type === "text_link") return true;
    if (BLOCK_MENTIONS && e.type === "mention") return true;
  }
  return false;
}

bot.on("text", async (ctx) => {
  const text = (ctx.message.text || "").toLowerCase().trim();
  const chatType = ctx.chat.type;
  if (chatType !== "group" && chatType !== "supergroup") return;
  registerChat(ctx);

  if (hasLink(ctx)) {
    try {
      const member = await ctx.telegram.getChatMember(ctx.chat.id, ctx.from.id);
      const isAdmin = member.status === "administrator" || member.status === "creator";
      if (!isAdmin && !ctx.from.is_bot) {
        await ctx.deleteMessage();
        await ctx.reply("Links are not allowed here, " + (ctx.from.first_name || "friend") + ". Please ask an admin first. No scam links.");
        return;
      }
    } catch (e) {
      // bot probably lacks delete rights or admin status, so ignore
    }
  }

  if (text === "ca" || text === "contract" || text === "address" || text === "what is ca" || text.includes("send ca") || text.includes("drop ca")) {
    await sendCA(ctx);
    return;
  }
  if (text === "price" || text === "what is price" || text === "how much") {
    await sendStatus(ctx);
    return;
  }
});

// ---------- Error handling + startup ----------
bot.catch((err, ctx) => {
  console.log("Bot error (" + (ctx && ctx.updateType) + "): " + (err && err.message));
});
process.on("unhandledRejection", (err) => {
  console.log("Unhandled rejection: " + (err && err.message ? err.message : err));
});

bot.telegram
  .setMyCommands([
    { command: "start", description: "WELCOME TO FOX INU BOT" },
    { command: "ca", description: "Copy contract address" },
    { command: "price", description: "Live FINU price" },
    { command: "status", description: "Full FINU status" },
    { command: "raid", description: "Get shill text to raid" },
    { command: "buy", description: "How to buy FINU" }
  ])
  .catch((e) => console.log("setMyCommands failed: " + e.message));

bot.launch().catch((e) => {
  console.log("Launch failed: " + e.message);
  process.exit(1);
});
console.log("Bot running");

const timer = setInterval(checkBuys, CHECK_INTERVAL_MS);

const server = http
  .createServer((req, res) => res.end("FINU Tracker Running"))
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
