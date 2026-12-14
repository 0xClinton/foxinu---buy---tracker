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
    const msg = "FOX INU FINU Price\n\n" + "Price: $" + price.toFixed(6) + "\n" + "1h: " + pair.priceChange.h1.toFixed(2) + "% | 24h: " + pair.priceChange.h24.toFixed(2) + "%\n\n" + "Market Cap: " + fmt(pair.fdv) + "\n" + "Liquidity: " + fmt(pair.liquidity.usd) + "\n" + "Volume 24h: " + fmt(pair.volume.h24) + "\n" + "Buys 24h: " + pair.txns.h24.buys + " | Sells 24h: " + pair.txns.h24.sells;
    await ctx.reply(msg);
  } catch (e) {
    ctx.reply("Cant fetch now, try again in 30s.");
  }
}
async function sendCA(ctx) {
  await ctx.replyWithHTML("FOX INU CA - Tap to copy:\n<code>" + FINU_MINT + "</code>");
}
function getRaidText() {
  return "FOX INU $FINU - THE FOX IS LOOSE\n\n" + "You are still early. The pack is forming. The chart has not even started.\n\n" + "This is not another dead meme. This is a MOVEMENT.\n\n" + "Why apes are buying FINU:\n" + "- Fox meta is next. Dogs had their run.\n" + "- Low cap = room to run 10x, 50x, 100x\n" + "- Whales are watching. Buys are printing.\n" + "- Community is loud, active, and hungry\n\n" + "You can watch it pump. Or you can BE the pump.\n\n" + "APE IN NOW. JOIN THE PACK.\n\n" + "CA: " + FINU_MINT + "\n" + "Chart: https://dexscreener.com/solana/" + FINU_MINT + "\n" + "Buy: https://jup.ag/swap/SOL-" + FINU_MINT;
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
    const welcome = "WELCOME TO FOX INU BOT\n\n" + "Tracking Fox Inu FINU on Solana\n\n" + "Price Now: $" + price.toFixed(6) + "\n" + "Market Cap: " + fmt(pair.fdv) + "\n" + "Liquidity: " + fmt(pair.liquidity.usd) + "\n" + "Volume 24h: " + fmt(pair.volume.h24) + "\n" + "Buys 24h: " + pair.txns.h24.buys + " | Sells: " + pair.txns.h24.sells + "\n\n" + "Commands:\n" + "/status Price\n" + "/price Price\n" + "/ca Contract\n" + "/raid Shill text";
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
bot.command("price", async (ctx) => {
  chatIds.add(ctx.chat.id);
  await sendStatus(ctx);
});
bot.command("ca", async (ctx) => {
  await sendCA(ctx);
});
bot.command("raid", async (ctx) => {
  await ctx.reply(getRaidText());
});
bot.on("new_chat_members", async (ctx) => {
  chatIds.add(ctx.chat.id);
  const members = ctx.message.new_chat_members || [];
  for (let i = 0; i < members.length; i++) {
    const name = members[i].first_name || "Friend";
    const welcome = "WELCOME TO FOX INU, " + name + "\n\n" + "You just joined the pack. The Fox is awake.\n\n" + "What to do first:\n" + "1. Tap /ca to copy contract\n" + "2. Type /price to see live price\n" + "3. Stay active - early pack gets rewarded\n\n" + "No DM first rule: Admins will NEVER DM you first. Beware of fakes.\n\n" + "Type /raid to help shill FINU.";
    await ctx.reply(welcome);
  }
});
bot.on("text", async (ctx) => {
  const text = (ctx.message.text || "").toLowerCase();
  const chatType = ctx.chat.type;
  if (chatType === "group" || chatType === "supergroup") {
    chatIds.add(ctx.chat.id);
    const hasLink = text.includes("http") || text.includes("t.me/") || text.includes("www.");
    if (hasLink) {
      try {
        const member = await ctx.telegram.getChatMember(ctx.chat.id, ctx.from.id);
        const isAdmin = member.status === "administrator" || member.status === "creator";
        const isBot = ctx.from.is_bot;
        if (!isAdmin && !isBot) {
          await ctx.deleteMessage();
          await ctx.reply("Links are not allowed here, " + (ctx.from.first_name || "friend") + ". Please ask an admin first. No scam links.");
          return;
        }
      } catch (e) {}
    }
    if (text === "ca" || text === "contract" || text === "address" || text === "what is ca" || text.includes("send ca") || text.includes("drop ca")) {
      await sendCA(ctx);
      return;
    }
    if (text === "price" || text === "what is price" || text === "how much") {
      await sendStatus(ctx);
      return;
    }
  }
});
bot.launch();
console.log("Bot running");
setInterval(checkBuys, 30 * 1000);
const http = require("http");
http.createServer((req, res) => res.end("FINU Tracker Running")).listen(process.env.PORT || 3000);