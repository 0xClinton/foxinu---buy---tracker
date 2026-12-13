// FINU Whale Tracker - Only wallets holding $10k+
require('dotenv').config();
const { Telegraf } = require('telegraf');
const axios = require('axios');

const bot = new Telegraf(process.env.BOT_TOKEN);
const FINU_MINT = "3roGjzv4TeaWFN8VN6hfUKAsmoVUrYmmB2Dz3NYF1GAA";
const WHALE_MIN_USD = 10000; // $10k in wallet

let chatId = null;
let seenTx = new Set();

async function getWalletValueUSD(wallet) {
  try {
    // 1. Get SOL balance + FINU balance via Solana RPC (free, no key)
    const rpc = "https://api.mainnet-beta.solana.com";
    
    // SOL balance
    const solRes = await axios.post(rpc, {
      jsonrpc: "2.0", id: 1, method: "getBalance",
      params: [wallet]
    });
    const solLamports = solRes.data.result?.value || 0;
    const solBalance = solLamports / 1e9;

    // SOL price
    const solPriceRes = await axios.get("https://api.dexscreener.com/latest/dex/tokens/So11111111111111111111111111111111111111112");
    const solPrice = parseFloat(solPriceRes.data.pairs?.[0]?.priceUsd || 200);

    // FINU balance
    const finuRes = await axios.post(rpc, {
      jsonrpc: "2.0", id: 1, method: "getTokenAccountsByOwner",
      params: [wallet, { mint: FINU_MINT }, { encoding: "jsonParsed" }]
    });
    let finuBalance = 0;
    const accounts = finuRes.data.result?.value || [];
    for (let acc of accounts) {
      finuBalance += parseFloat(acc.account.data.parsed.info.tokenAmount.uiAmount || 0);
    }

    // FINU price
    const finuRes2 = await axios.get(`https://api.dexscreener.com/latest/dex/tokens/${FINU_MINT}`);
    const finuPrice = parseFloat(finuRes2.data.pairs?.[0]?.priceUsd || 0);

    const totalUSD = (solBalance * solPrice) + (finuBalance * finuPrice);
    return { totalUSD, solBalance, finuBalance, solPrice, finuPrice };
  } catch (e) {
    console.log("Wallet check error:", e.message);
    return { totalUSD: 0, solBalance: 0, finuBalance: 0 };
  }
}

async function checkWhaleBuys() {
  if (!chatId) return;
  try {
    // Get latest transfers for FINU from Solscan public API
    const res = await axios.get(`https://public-api.solscan.io/token/transfer`, {
      params: { token: FINU_MINT, limit: 10, offset: 0 }
    });
    const transfers = res.data?.data || [];

    for (let tx of transfers) {
      const sig = tx.signature;
      if (seenTx.has(sig)) continue;
      seenTx.add(sig);
      if (seenTx.size > 100) seenTx = new Set([...seenTx].slice(-50));

      const buyer = tx.owner; // wallet that received FINU = buyer
      if (!buyer) continue;

      const wallet = await getWalletValueUSD(buyer);
      const buyAmountFINU = parseFloat(tx.amount || 0) / 1e9; // FINU has 9 decimals
      const buyUSD = buyAmountFINU * wallet.finuPrice;

      // ONLY alert if wallet holds $10k+
      if (wallet.totalUSD >= WHALE_MIN_USD) {
        await bot.telegram.sendMessage(chatId,
          `🐋 WHALE BUY - $FINU\n\n` +
          `Buy: ${buyAmountFINU.toLocaleString()} FINU (~$${buyUSD.toFixed(2)})\n` +
          `Wallet holds: $${wallet.totalUSD.toLocaleString(undefined, {maximumFractionDigits: 0})}\n` +
          `Wallet FINU: ${wallet.finuBalance.toLocaleString()} FINU\n` +
          `Wallet SOL: ${wallet.solBalance.toFixed(2)} SOL\n` +
          `FINU Price: $${wallet.finuPrice.toFixed(6)}\n\n` +
          `Wallet: \`${buyer}\`\n` +
          `🔗 https://solscan.io/account/${buyer}\n` +
          `🔗 https://solscan.io/tx/${sig}`
        );
      } else {
        console.log(`Skipped small wallet: $${wallet.totalUSD.toFixed(0)} - ${buyer}`);
      }
    }
  } catch (e) {
    console.log("Check error:", e.message);
  }
}

bot.start((ctx) => {
  chatId = ctx.chat.id;
  ctx.reply(
    `🐋 FINU Whale Tracker ON\n\n` +
    `Tracking: $FINU\n` +
    `Filter: Only wallets holding $10,000+\n` +
    `I will ONLY alert for whale buys.\n\n` +
    `/status - Check price\n` +
    `/stop - Stop`
  );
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
console.log("Whale bot running...");
setInterval(checkWhaleBuys, 30 * 1000);

const http = require('http');
http.createServer((req, res) => res.end("FINU Whale Tracker Running")).listen(process.env.PORT || 3000);