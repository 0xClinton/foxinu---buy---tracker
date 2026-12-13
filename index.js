// FINU Tracker - ALL buys + Whale tag + Rich Start/Status
require('dotenv').config();
const { Telegraf } = require('telegraf');
const axios = require('axios');

const bot = new Telegraf(process.env.BOT_TOKEN);
const FINU_MINT = "3roGjzv4TeaWFN8VN6hfUKAsmoVUrYmmB2Dz3NYF1GAA";
const WHALE_MIN_USD = 10000;

let chatId = null;
let seenTx = new Set();

async function getPair() {
  const res = await axios.get(`https://api.dexscreener.com/latest/dex/tokens/${FINU_MINT}`);
  return res.data.pairs?.[0];
}

function formatNum(n) {
  if (n >= 1e6) return `$${(n/1e6).toFixed(2)}M`;
  if (n >= 1e3) return `$${(n/1e3).toFixed(1)}K`;
  return `$${n.toFixed(2)}`;
}

function getButtons(pairAddress) {
  return {
    reply_markup: {
      inline_keyboard: [
        [{ text: "📈 DexScreener", url: `https://dexscreener.com/solana/${pairAddress}` },
         { text: "🔍 Solscan", url: `https://solscan.io/token/${FINU_MINT}` }],
        [{ text: "🔄 Buy on Jupiter", url: `https://jup.ag/swap/SOL-${FINU_MINT}` },
         { text: "👛 Phantom", url: `https://phantom.app/` }],
        [{ text: "🔄 Refresh Status", callback_data: "refresh_status" }]
      ]
    }
  };
}

async function sendStatus(ctx) {
  try {
    const pair = await getPair();
    if (!pair) return ctx.reply("Can't fetch FINU data right now.");

    const price = parseFloat(pair.priceUsd);
    const priceChange1h = pair.priceChange?.h1 || 0;
    const priceChange24h = pair.priceChange?.h24 || 0;
    const mcap = pair.fdv || pair.marketCap || 0;
    const liq = pair.liquidity?.usd || 0;
    const vol24h = pair.volume?.h24 || 0;
    const vol1h = pair.volume?.h1 || 0;
    const buys1h = pair.txns?.h1?.buys || 0;
    const sells1h = pair.txns?.h1?.sells || 0;
    const buys24h = pair.txns?.h24?.buys || 0;
    const sells24h = pair.txns?.h24?.sells || 0;
    const totalTx24h = buys24h + sells24h;
    const buyRatio = totalTx24h > 0 ? Math.round((buys24h/totalTx24h)*100) : 0;

    const trend1