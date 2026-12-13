// FINU Tracker - ALL buys + Whale tag for $10k+ wallets
require('dotenv').config();
const { Telegraf } = require('telegraf');
const axios = require('axios');

const bot = new Telegraf(process.env.BOT_TOKEN);
const FINU_MINT = "3roGjzv4TeaWFN8VN6hfUKAsmoVUrYmmB2Dz3NYF1GAA";
const WHALE_MIN_USD = 10000;

let chatId = null;
let seenTx = new Set();

async function getWalletValueUSD(wallet) {
  try {
    const rpc = "https://api.mainnet-beta.solana.com";
    const solRes = await axios.post(rpc, { jsonrpc: "2.0", id: 1, method: "getBalance", params: [wallet] });
    const solBalance = (solRes.data.result?.value || 0) / 1e9;

    const solPriceRes = await axios.get("https://api.dexscreener.com/latest/dex/tokens/So11111111111111111111111111111111111111112");
    const solPrice = parseFloat(solPriceRes.data.pairs?.[0]?.priceUsd || 200);

    const finuRes = await axios.post(rpc, { jsonrpc: "2.0", id: 1, method: "getTokenAccountsByOwner", params: [wallet, { mint: FINU_MINT }, { encoding: "jsonParsed" }] });
    let finuBalance = 0;
    for (let acc of (finuRes.data.result?.value || [])) {
      finuBalance += parseFloat(acc.account.data.parsed.info.tokenAmount.uiAmount || 0);
    }

    const finuRes2 = await axios.get(`https://api.dexscreener.com/latest/dex/tokens/${FINU_MINT}`);
    const finuPrice = parseFloat(finuRes2.data.pairs?.[0]?.priceUsd || 0);

    const totalUSD = (solBalance * solPrice) + (finuBalance * finuPrice);
    return { totalUSD, solBalance, finuBalance, solPrice, finuPrice };
  } catch (e) {
    return { totalUSD: 0, solBalance: 0, finuBalance: 0, finuPrice: 0 };
  }
}

async function checkBuys() {
  if (!chatId) return;
  try {
    const res = await axios.get(`https://public-api.solscan.io/token/transfer`, {
      params: { token: FINU_MINT, limit: 10, offset: 0 }
    });
    const transfers = res.data?.data || [];

    for (let tx of transfers) {
      const sig = tx.signature;
      if (seenTx.has(sig)) continue;
      seenTx.add(sig);
      if (seenTx.size > 100) seenTx = new Set([...seenTx].slice(-50));

      const buyer = tx.owner;
      if (!buyer) continue;

      const wallet = await getWalletValueUSD(buyer);
      const buyAmountFINU = parseFloat(tx.amount || 0) / 1e9;
      const buyUSD = buyAmountFINU * wallet.finuPrice;

      const isWhale = wallet.totalUSD >= WHALE_MIN_USD;
      const title = isWhale ? `🐋 WHALE BUY - $FINU` : `🟢 NEW BUY - $FINU`;

      await bot.telegram.sendMessage(chatId,
        `${title}\n\n` +
        `Buy: ${buyAmountFINU.toLocaleString()} FINU (~$${buyUSD.toFixed(2)})\n` +
        `Wallet holds: $${wallet.totalUSD.toLocaleString(undefined, {maximumFractionDigits: 0})} ${isWhale ? `(WHALE $10k+)` : ``}\n` +
        `Wallet FINU: ${wallet.finuBalance.toLocaleString()} FINU\n` +
        `Wallet SOL: ${wallet.solBalance.toFixed(2)} SOL\n` +
        `FINU Price: $${wallet.finuPrice.toFixed(6)}\n\n` +
        `Wallet: \`${buyer}\`\n` +
        `🔗 https://solscan.io/account/${buyer}\n` +
        `🔗 https://solscan.io/tx/${sig}`
      );
    }
  } catch (e) { console.log("Check error:", e.message); }
}

bot.start((ctx) => {
  chatId = ctx.chat.id;
  ctx.reply(`👋 FINU Buy Tracker ON\n\nTracking: $FINU\nAlerts: ALL buys\n🐋 = Wallet holds $10,000+\n🟢 = Normal buy\n\n/status - Check price\n/stop - Stop`);
});

bot.command('status', async (ctx) => {
  try {
    const res = await axios.get(`https://api.dexscreener.com/latest/dex/tokens/${FINU_MINT}`);
    const pair = res.data.pairs?.[0];
    ctx.reply(`📊 $FINU\nPrice: $${parseFloat(pair.priceUsd).toFixed(6)}\nBuys 24h: ${pair.txns.h24.buys} | Sells: ${pair.txns.h24.sells}`);
  } catch { ctx.reply("Can't fetch now."); }
});

bot.command('stop', (ctx) => { chatId = null; ctx.reply("⏹️ Stopped."); });

bot.launch();
console.log("Bot running - ALL buys + Whale tag...");
setInterval(checkBuys, 30 * 1000);

const http = require('http');
http.createServer((req, res) => res.end("FINU Tracker Running")).listen(process.env.PORT || 3000);