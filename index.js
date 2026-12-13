// Solana Buy Tracker - FINU - Tracker only, no buying
require('dotenv').config();
const { Telegraf } = require('telegraf');
const axios = require('axios');

const bot = new Telegraf(process.env.BOT_TOKEN);
const FINU_MINT = "3roGjzv4TeaWFN8VN6hfUKAsmoVUrYmmB2Dz3NYF1GAA";

let lastBuys = 0;
let lastPrice = 0;
let chatId = null;

async function checkFINU() {
  if (!chatId) return;
  try {
    const res = await axios.get(`https://api.dexscreener.com/latest/dex/tokens/${FINU_MINT}`);
    const pair = res.data.pairs?.[0];
    if (!pair) return;

    const price = parseFloat(pair.priceUsd || 0);
    const buys24h = pair.txns?.h24?.buys || 0;
    const volume24h = pair.volume?.h24 || 0;

    // First run - just save, don't alert
    if (lastBuys === 0) {
      lastBuys = buys24h;
      lastPrice = price;
      return;
    }

    // New buy detected
    if (buys24h > lastBuys) {
      const newBuys = buys24h - lastBuys;
      await bot.telegram.sendMessage(chatId,
        `🟢 NEW BUY - $FINU (Fox Inu)\n\n` +
        `New buys: ${newBuys}\n` +
        `Price: $${price.toFixed(6)}\n` +
        `Volume 24h: $${volume24h.toLocaleString()}\n` +
        `Buys 24h: ${buys24h}\n\n` +
        `🔗 https://dexscreener.com/solana/${pair.pairAddress}\n` +
        `🔗 https://solscan.io/token/${FINU_MINT}`
      );
      lastBuys = buys24h;
      lastPrice = price;
    }
  } catch (e) {
    console.log("Check error:", e.message);
  }
}

bot.start((ctx) => {
  chatId = ctx.chat.id;
  ctx.reply(
    `👋 Fox Inu Buy Tracker ON\n\n` +
    `Tracking: $FINU\n` +
    `Mint: ${FINU_MINT}\n\n` +
    `I will alert you here when new buys happen.\n` +
    `Commands:\n` +
    `/start - Start tracking\n` +
    `/status - Check price now\n` +
    `/stop - Stop alerts`
  );
  checkFINU();
});

bot.command('status', async (ctx) => {
  try {
    const res = await axios.get(`https://api.dexscreener.com/latest/dex/tokens/${FINU_MINT}`);
    const pair = res.data.pairs?.[0];
    ctx.reply(`📊 $FINU Status\nPrice: $${parseFloat(pair.priceUsd).toFixed(6)}\nMarket Cap: $${Number(pair.fdv).toLocaleString()}\nLiquidity: $${Number(pair.liquidity.usd).toLocaleString()}\nBuys 24h: ${pair.txns.h24.buys} | Sells 24h: ${pair.txns.h24.sells}`);
  } catch { ctx.reply("Can't fetch price right now, try again."); }
});

bot.command('stop', (ctx) => {
  chatId = null;
  ctx.reply("⏹️ Stopped. Send /start to resume.");
});

bot.launch();
console.log("Bot running...");

// Check every 30 seconds
setInterval(checkFINU, 30 * 1000);

// For Render (needs a port)
const http = require('http');
http.createServer((req, res) => res.end("FINU Tracker Running")).listen(process.env.PORT || 3000);