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

function fmt(n) {
  if (!n) return "$0";
  if (n >= 1e6) return "$" + (n/1e6).toFixed(2) + "M";
  if (n >= 1e3) return "$" + (n/1e3).toFixed(1) + "K";
  return "$" + n.toFixed(2);
}

function getButtons(pairAddress) {
  return {
    reply_markup: {
      inline_keyboard: [
        [{ text: "📈 DexScreener", url: `https://dexscreener.com/solana/${pairAddress}` },
         { text: "🔍 Solscan", url: `https://solscan.io/token/${FINU_MINT}` }],
        [{ text: "🔄 Buy on Jupiter", url: `https://jup.ag/swap/SOL-${FINU_MINT}` }],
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
    const ch1h = pair.priceChange?.h1 || 0;
    const ch24h = pair.priceChange?.h24 || 0;
    const msg =
      "🦊 FOX INU (FINU) - Full Status\n\n" +
      "Price: $" + price.toFixed(6) + "\n" +
      "1h: " + ch1h.toFixed(2) + "%  |  24h: " + ch24h.toFixed(2) + "%\n\n" +
      "Market Cap: " + fmt(pair.fdv) + "\n" +
      "Liquidity: " + fmt(pair.liquidity?.usd) + "\n" +
      "Volume 24h: " + fmt(pair.volume?.h24) + "  |  1h: " + fmt(pair.volume?.h1) + "\n\n" +
      "Buys 24h: " + (pair.txns?.h24?.buys || 0) + "  |  Sells 24h: " + (pair.txns?.h24?.sells || 0) + "\n" +
      "Buys 1h: " + (pair.txns?.h1?.buys || 0) + "  |  Sells 1h: " + (pair.txns?.h1?.sells || 0) + "\n\n" +
      "Whale Alert: Wallets holding $10,000+\n" +
      "Alerts: ALL buys\n\n" +
      "Mint: " + FINU_MINT + "\n\n" +
      "Updated: " + new Date().toLocaleTimeString('en-NG', { timeZone: 'Africa/Lagos' }) + " WAT";
    await ctx.reply(msg, getButtons(pair.pairAddress));
  } catch (e) {
    console.log("Status error:", e.message);
    ctx.reply("Can't fetch now, try again in 30s.");
  }
}

async function getWalletValueUSD(wallet) {
  try {
    const rpc = "https://api.mainnet-beta.solana.com";
    const solRes = await axios.post(rpc, { jsonrpc: "2.0", id: 1, method: "getBalance", params: [wallet] });
    const solBalance = (solRes.data.result?.value || 0) / 1e9;
    const solPriceRes = await axios.get("https://api.dexscreener.com/latest/dex/tokens/So11111111111111111111111111111111111111112");
    const solPrice = parseFloat(solPriceRes.data.pairs?.[0]?.priceUsd || 200);
    const finuRes = await axios.post(rpc, { jsonrpc: "2.0", id: 1, method: "getTokenAccountsByOwner", params: [wallet, { mint: FINU_MINT }, { encoding: "jsonParsed" }] });
    let finuBalance = 0;
    for (let acc of (finuRes.data.result?.value || [])) finuBalance += parseFloat(acc.account.data.parsed.info.tokenAmount.uiAmount || 0);
    const finuRes2 = await axios.get(`https://api.dexscreener.com/latest/dex/tokens/${FINU_MINT}`);
    const finuPrice = parseFloat(finuRes2.data.pairs?.[0]?.priceUsd || 0);
    const totalUSD = (solBalance * solPrice) + (finuBalance * finuPrice);
    return { totalUSD, solBalance, finuBalance, finuPrice };
  } catch (e) { return { totalUSD: 0, solBalance: 0, finuBalance: 0, finuPrice: 0 }; }
}

async function checkBuys() {
  if (!chatId) return;
  try {
    const res = await axios.get(`https://public-api.solscan.io/token/transfer`, { params: { token: FINU_MINT, limit: 10, offset: 0 } });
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
      const title = isWhale ? "🐋 WHALE BUY - FINU" : "🟢 NEW BUY - FINU";
      await bot.telegram.sendMessage(chatId,
        title + "\n\n" +
        "Buy: " + buyAmountFINU.toLocaleString() + " FINU (~$" + buyUSD.toFixed(2) + ")\n" +
        "Wallet holds: $" + wallet.totalUSD.toLocaleString(undefined, {maximumFractionDigits: 0}) + (isWhale ? " (WHALE $10k+)" : "") + "\n" +
        "Wallet FINU: " + wallet.finuBalance.toLocale
