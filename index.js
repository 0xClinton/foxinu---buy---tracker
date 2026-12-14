const dotenv = require("dotenv");
dotenv.config();
const Telegraf = require("telegraf");
const axios = require("axios");
const bot = new Telegraf.Telegraf(process.env.BOT_TOKEN);
const FINU_MINT = "3roGjzv4TeaWFN8VN6hfUKAsmoVUrYmmB2Dz3NYF1GAA";
const WHALE_MIN = 10000;
let chatIds = new Set();
let seenTx = new Set();
async function getPair() {
  const res = await axios.get("https://api.dexscreener.com/latest/dex/tokens/" + FINU_MINT);
  return res.data.pairs[0];
}
function fmt(n) {
  if (!n) return "$0";
  if (n >= 1000000) return "$" + (n / 1000000).toFixed(2) + "M";
  if (n >= 1000) return "$" + (n / 1000).toFixed(1) + "K";
  return "$" + n.toFixed(2);
}
async function sendStatus(ctx) {
  try {
    const pair = await getPair();
    const price = parseFloat(pair.priceUsd);
    const msg = "FOX INU FINU Full Status\n\n" + "Price: $" + price.toFixed(6) + "\n" + "1h: " + pair.priceChange.h1.toFixed(2) + "% | 24h: " + pair.priceChange.h24.toFixed(2) + "%\n\n" + "Market Cap: " + fmt(pair.fdv) + "\n" + "Liquidity: " + fmt(pair.liquidity.usd) + "\n" + "Volume 24h: " + fmt(pair.volume.h24) + "\n" + "Buys 24h: " + pair.txns.h24.buys + " | Sells 24h: " + pair.txns.h24.sells + "\n" + "Buys 1h: " + pair.txns.h1.buys + " | Sells 1h: " + pair.txns.h1.sells + "\n\n" + "Whale Alert: Wallets holding 10000 USD+\n" + "Alerts: ALL buys";
    await ctx.reply(msg);
  } catch (e) {
    ctx.reply("Cant fetch now, try again in 30s.");
  }
}
async function getWallet(wallet) {
  try {
    const rpc = "https://api.mainnet-beta.solana.com";
    const solRes = await axios.post(rpc, { jsonrpc: "2.0", id: 1, method: "getBalance", params: [wallet] });
    const solBal = (solRes.data.result.value || 0) / 1000000000;
    const solPriceRes = await axios.get("https://api.dexscreener.com/latest/dex/tokens/So11111111111111111111111111111111111111112");
    const solPrice = parseFloat(solPriceRes.data.pairs[0].priceUsd || 200);
    const finuRes = await axios.post(rpc, { jsonrpc: "2.0", id: 1, method: "getTokenAccountsByOwner", params: [wallet, { mint: FINU_MINT }, { encoding: "jsonParsed" }] });
    let finuBal = 0;
    const accs = finuRes.data.result.value || [];
    for (let i = 0; i < accs.length; i++) {
      finuBal = finuBal + parseFloat(accs[i].account.data.parsed.info.tokenAmount.uiAmount || 0);
    }
    const finuRes2 = await axios.get("https://api.dexscreener.com/latest/dex/tokens/" + FINU_MINT);
    const finuPrice = parseFloat(finuRes2.data.pairs[0].priceUsd || 0);
    const total = (solBal * solPrice) + (finuBal * finuPrice);
    return { total: total, solBal: solBal, finuBal: finuBal, finuPrice: finuPrice };
  } catch (e) {
    return { total: 0, solBal: 0, finuBal: 0, finuPrice: 0 };
  }
}
async function checkBuys() {
  if (chatIds.size === 0) return;
  try {
    const res = await axios.get("https://public-api.solscan.io/token/transfer", { params: { token: FINU_MINT, limit: 10, offset: 0 } });
    const list = res.data.data || [];
    for (let i = 0; i < list.length; i++) {
      const tx = list[i];
      const sig = tx.signature;
      if (seenTx.has(sig)) continue;
      seenTx.add(sig);
      const buyer = tx.owner;
      if (!buyer) continue;
      const w = await getWallet(buyer);
      const buyAmt = parseFloat(tx.amount || 0) / 1000000000;
      const buyUSD = buyAmt * w.finuPrice;
      const isWhale = w.total >= WHALE_MIN;
      const title = isWhale ? "WHALE BUY FINU" : "NEW BUY FINU";
      const msg = title + "\n\nBuy: " + buyAmt.toLocaleString() + " FINU about $" + buyUSD.toFixed(2) + "\nWallet holds: $" + w.total.toFixed(0) + "\nWallet FINU: " + w.finuBal.toLocaleString() + "\nWallet SOL: " + w.solBal.toFixed(2) + "\nPrice: $" + w.finuPrice.toFixed(6) + "\n\nWallet: " + buyer + "\nhttps://solscan.io/tx/" + sig;
      for (const id of chatIds) {
        try { await bot.telegram.sendMessage(id, msg); } catch (e) {}
      }
    }
  } catch (e) {
    console.log("Check error: " + e.message);
  }
}
bot.start(async (ctx) => {
  chatIds.add(ctx.chat.id);
  try {
    const pair = await getPair();
    const price = parseFloat(pair.priceUsd);
    const welcome = "WELCOME TO FOX INU BOT\n\n" + "Tracking Fox Inu FINU on Solana\n\n" + "Price Now: $" + price.toFixed(6) + "\n" + "Market Cap: " + fmt(pair.fdv) + "\n" + "Liquidity: " + fmt(pair.liquidity.usd) + "\n" + "Volume 24h: " + fmt(pair.volume.h24) + "\n" + "Buys 24h: " + pair.txns.h24.buys + " | Sells: " + pair.txns.h24.sells + "\n\n" + "You will get:\n" + "Alert for EVERY new buy\n" + "WHALE tag if wallet holds 10000 USD+\n" + "Wallet link plus TX link\n\n" + "Commands:\n" + "/status Full price volume buys sells\n" + "/ca Show contract address\n" + "/start Resume alerts";
    await ctx.reply(welcome);
    await ctx.replyWithHTML("Tap CA below to copy:\n<code>" + FINU_MINT + "</code>");
  } catch (e) {
    await ctx.reply("WELCOME TO FOX INU BOT. Use /status for price.");
  }
});
bot.command("status", async (ctx) => {
  chatIds.add(ctx.chat.id);
  await sendStatus(ctx);
});
bot.command("ca", async (ctx) => {
  await ctx.replyWithHTML("FOX INU CA - Tap to copy:\n<code>" + FINU_MINT + "</code>");
});
bot.on("new_chat_members", async (ctx) => {
  chatIds.add(ctx.chat.id);
  const members = ctx.message.new_chat_members || [];
  for (let i = 0; i < members.length; i++) {
    const name = members[i].first_name || "Friend";
    await ctx.reply("WELCOME TO FOX INU BOT, " + name + " - Type /ca for contract, /status for price.");
  }
});
bot.launch();
console.log("Bot running");
setInterval(checkBuys, 30 * 1000);
const http = require("http");
http.createServer((req, res) => res.end("FINU Tracker Running")).listen(process.env.PORT || 3000);