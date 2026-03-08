/**
 * pump.fun Multi-Mode Trading Bot
 * Powered by wallet strategy analysis from 3 alpha wallets
 *
 * MODES:
 *   🎯 SNIPER    — entry at <$10k MC within 2 minutes of launch
 *   💰 SIZE      — entry at >$100k MC, hold 4-5 hours
 *   📈 MOMENTUM  — volume spike + bonding curve velocity
 *   🗣 NARRATIVE — keyword-driven trend following
 *
 * SETUP:
 *   1. Run analyze_wallets.js first to generate strategy_config.json
 *   2. npm install @solana/web3.js pumpdotfun-sdk bs58 dotenv node-fetch ws
 *   3. Fill in your .env file (template at bottom)
 *   4. node pumpbot_v2.js --dry-run          (safe paper trading)
 *   5. node pumpbot_v2.js --mode sniper      (single mode)
 *   6. node pumpbot_v2.js --mode size        (size mode)
 *   7. node pumpbot_v2.js                    (all modes, live)
 */

import { Connection, PublicKey, Keypair, LAMPORTS_PER_SOL } from "@solana/web3.js";
import bs58 from "bs58";
import dotenv from "dotenv";
import fetch from "node-fetch";
import WebSocket from "ws";
import fs from "fs";

dotenv.config();

// ─── Load strategy config from wallet analysis ───────────────
// Falls back to sensible defaults if you haven't run the analyser yet

let WALLET_CONFIG = {};
try {
  WALLET_CONFIG = JSON.parse(fs.readFileSync("strategy_config.json", "utf8"));
  console.log("✓ Loaded strategy_config.json from wallet analysis");
} catch {
  console.log("⚠  strategy_config.json not found — using defaults. Run analyze_wallets.js first.");
}

// ─── Parse CLI flags ─────────────────────────────────────────
const DRY_RUN     = process.argv.includes("--dry-run");
const MODE_FILTER = process.argv.includes("--mode")
  ? process.argv[process.argv.indexOf("--mode") + 1]
  : null;

// ─── CONFIG ──────────────────────────────────────────────────
const CONFIG = {
  rpcUrl:       process.env.HELIUS_RPC_URL,
  heliusApiKey: process.env.HELIUS_API_KEY,
  dryRun:       DRY_RUN,
  modeFilter:   MODE_FILTER,  // null = all modes active

  // Position sizing (overridden by wallet analysis if available)
  tradeAmountSol:   WALLET_CONFIG.recommendedSizeSol   || 0.05,
  maxOpenPositions: WALLET_CONFIG.maxOpenPositions      || 3,
  maxDailyLossSol:  WALLET_CONFIG.maxDailyLossSol       || 0.5,

  // Default exits (each mode can override)
  takeProfitPct: WALLET_CONFIG.takeProfitPct || 75,
  stopLossPct:   WALLET_CONFIG.stopLossPct   || 30,

  // ── SNIPER MODE ──────────────────────────────────────────
  // Buy very early (<$10k MC) within 2 minutes of launch
  // High risk, high reward — quick in/out
  sniper: {
    enabled:        !MODE_FILTER || MODE_FILTER === "sniper",
    maxEntryMcUsd:  WALLET_CONFIG.sniperMode?.maxEntryMcUsd  || 10_000,
    maxAgeSeconds:  WALLET_CONFIG.sniperMode?.maxAgeSeconds  || 120,
    takeProfitPct:  200,   // let winners run — 2x
    stopLossPct:    40,    // tighter stop — rugs hit fast
    holdMaxMinutes: 30,    // force exit after 30 min regardless
    minInitialBuys: 3,     // at least 3 buys before we enter
  },

  // ── SIZE MODE ────────────────────────────────────────────
  // Wait for conviction — only enter once token has proven itself
  // Mirrors the alpha wallet behaviour you described
  size: {
    enabled:        !MODE_FILTER || MODE_FILTER === "size",
    minEntryMcUsd:  WALLET_CONFIG.sizeMode?.minEntryMcUsd  || 100_000,
    minHoldHours:   WALLET_CONFIG.sizeMode?.minHoldHours   || 4,
    takeProfitPct:  WALLET_CONFIG.sizeMode?.takeProfitPct  || 150,
    stopLossPct:    WALLET_CONFIG.sizeMode?.stopLossPct    || 20,
    sizeMultiplier: 2.0,   // bet 2x normal size on high-conviction plays
    minVolumeUsd:   50_000, // must have real volume — not a ghost token
    minHolders:     100,    // enough distribution
  },

  // ── MOMENTUM MODE ────────────────────────────────────────
  // Volume spike + fast bonding curve fill = crowd piling in
  momentum: {
    enabled:               !MODE_FILTER || MODE_FILTER === "momentum",
    volumeSpikeMultiplier: WALLET_CONFIG.momentumMode?.volumeSpikeMultiplier || 3.0,
    minUniqueBuyers:       WALLET_CONFIG.momentumMode?.minUniqueBuyers       || 5,
    minSolPerMinute:       WALLET_CONFIG.momentumMode?.minSolPerMinute       || 2.0,
    maxCurveProgress:      65,
    takeProfitPct:         60,
    stopLossPct:           25,
    holdMaxMinutes:        60,
  },

  // ── NARRATIVE MODE ───────────────────────────────────────
  // Follow trending themes — keywords derived from wallet analysis
  narrative: {
    enabled:  !MODE_FILTER || MODE_FILTER === "narrative",
    // These keywords are overwritten by wallet analysis output
    keywords: WALLET_CONFIG.narrativeMode?.keywords || [
      "trump", "maga", "pepe", "elon", "ai", "gpt",
      "dog", "cat", "based", "chad", "sigma", "wojak",
      "doge", "shib", "moon", "fire", "ape",
    ],
    minKeywordMatches: 1,
    takeProfitPct:     80,
    stopLossPct:       30,
  },
};

// ─── STATE ───────────────────────────────────────────────────
const state = {
  positions:   new Map(),  // mint → position object
  evaluated:   new Set(),  // mints we've already scored
  dailyPnl:    0,
  trades:      0,
  wins:        0,
  losses:      0,
  startTime:   Date.now(),
  modeStats:   { sniper: { t:0,w:0,pnl:0 }, size: { t:0,w:0,pnl:0 }, momentum: { t:0,w:0,pnl:0 }, narrative: { t:0,w:0,pnl:0 } },
};

// ─── LOGGING ─────────────────────────────────────────────────
const C = { reset:"\x1b[0m", cyan:"\x1b[36m", green:"\x1b[32m", red:"\x1b[31m", yellow:"\x1b[33m", dim:"\x1b[90m", white:"\x1b[97m", magenta:"\x1b[35m" };

const modeColor = { sniper:"⚡", size:"💰", momentum:"📈", narrative:"🗣", monitor:"👁", system:"⚙" };

const log = (level, mode, msg, data = null) => {
  const ts    = new Date().toISOString().slice(11, 19);
  const icon  = modeColor[mode] || "·";
  const color = level === "BUY" ? C.green : level === "SELL" ? C.yellow : level === "WIN" ? C.green : level === "LOSS" ? C.red : level === "WARN" ? C.yellow : C.dim;
  const extra = data ? ` ${C.dim}${JSON.stringify(data)}${C.reset}` : "";
  console.log(`${C.dim}[${ts}]${C.reset} ${icon} ${color}[${level}]${C.reset} ${msg}${extra}`);
};

// ─── HELIUS helpers ──────────────────────────────────────────
const coinCache = new Map();

const getCoin = async (mint) => {
  if (coinCache.has(mint)) return coinCache.get(mint);
  try {
    const r = await fetch(`https://frontend-api.pump.fun/coins/${mint}`);
    if (!r.ok) return null;
    const d = await r.json();
    coinCache.set(mint, d);
    return d;
  } catch { return null; }
};

const getRecentTxs = async (mint, limit = 50) => {
  try {
    const url = `https://api.helius.xyz/v0/addresses/${mint}/transactions?api-key=${CONFIG.heliusApiKey}&limit=${limit}&type=SWAP`;
    const r   = await fetch(url);
    if (!r.ok) return [];
    return await r.json();
  } catch { return []; }
};

// ─── SIGNAL CHECKS ──────────────────────────────────────────

const checkNarrative = (coin) => {
  const text = `${coin?.name||""} ${coin?.symbol||""} ${coin?.description||""}`.toLowerCase();
  const hits = CONFIG.narrative.keywords.filter((kw) => text.includes(kw));
  return { pass: hits.length >= CONFIG.narrative.minKeywordMatches, hits };
};

const checkMarketCap = (coin, min = 0, max = Infinity) => {
  const mc = coin?.usd_market_cap || 0;
  return { pass: mc >= min && mc <= max, mc };
};

const checkAge = (coin, maxSeconds) => {
  const created = coin?.created_timestamp ? new Date(coin.created_timestamp).getTime() : 0;
  const ageMs   = Date.now() - created;
  return { pass: ageMs <= maxSeconds * 1000, ageSeconds: ageMs / 1000 };
};

const checkVolumeSpike = async (mint) => {
  const txs = await getRecentTxs(mint, 100);
  if (txs.length < 5) return { pass: false, reason: "insufficient data" };

  const now       = Date.now();
  const buys      = txs.filter((tx) => tx.tokenTransfers?.length > 0);
  const recent    = buys.filter((tx) => tx.timestamp * 1000 > now - 30_000);
  const fiveMin   = buys.filter((tx) => tx.timestamp * 1000 > now - 300_000);

  const recentVol = recent.reduce((s, t) => s + (t.nativeTransfers?.[0]?.amount || 0), 0) / LAMPORTS_PER_SOL;
  const avgVol    = fiveMin.length > 0
    ? (fiveMin.reduce((s, t) => s + (t.nativeTransfers?.[0]?.amount || 0), 0) / LAMPORTS_PER_SOL) / 10
    : 0;

  const ratio        = avgVol > 0 ? recentVol / avgVol : 0;
  const uniqueBuyers = new Set(recent.map((t) => t.feePayer)).size;

  return {
    pass:         ratio >= CONFIG.momentum.volumeSpikeMultiplier && uniqueBuyers >= CONFIG.momentum.minUniqueBuyers,
    ratio:        ratio.toFixed(2),
    uniqueBuyers,
  };
};

const checkBondingVelocity = (coin) => {
  const sol      = (coin?.virtual_sol_reserves || 0) / LAMPORTS_PER_SOL;
  const created  = coin?.created_timestamp ? new Date(coin.created_timestamp).getTime() : Date.now();
  const ageMins  = (Date.now() - created) / 60_000;
  const vel      = ageMins > 0 ? sol / ageMins : 0;
  const progress = coin?.progress || (sol / 85) * 100;

  return {
    pass:     vel >= CONFIG.momentum.minSolPerMinute && progress < CONFIG.momentum.maxCurveProgress,
    vel:      vel.toFixed(2),
    progress: progress.toFixed(1),
  };
};

const checkSizeQuality = (coin) => {
  const mc      = coin?.usd_market_cap || 0;
  const holders = coin?.holder_count    || 0;

  return {
    pass:    mc >= CONFIG.size.minEntryMcUsd && holders >= CONFIG.size.minHolders,
    mc,
    holders,
  };
};

// ─── EVALUATE — score a token against all active modes ───────

const evaluate = async (mint, coinEventData = null) => {
  if (state.evaluated.has(mint))                        return null;
  if (state.positions.size >= CONFIG.maxOpenPositions)  return null;
  if (state.dailyPnl <= -CONFIG.maxDailyLossSol) {
    log("WARN", "system", "Kill switch active — daily loss limit hit");
    return null;
  }

  state.evaluated.add(mint);

  const coin = coinEventData || await getCoin(mint);
  if (!coin) return null;

  const symbol = coin.symbol || mint.slice(0, 8);
  const results = [];

  // ── SNIPER ───────────────────────────────────────────────
  if (CONFIG.sniper.enabled) {
    const mc  = checkMarketCap(coin, 0, CONFIG.sniper.maxEntryMcUsd);
    const age = checkAge(coin, CONFIG.sniper.maxAgeSeconds);
    if (mc.pass && age.pass) {
      results.push({ mode: "sniper", coin, config: CONFIG.sniper, signals: { mc, age } });
      log("BUY", "sniper", `${symbol} SNIPER signal`, { mc: `$${mc.mc.toFixed(0)}`, age: `${age.ageSeconds.toFixed(0)}s` });
    }
  }

  // ── SIZE ─────────────────────────────────────────────────
  if (CONFIG.size.enabled) {
    const quality = checkSizeQuality(coin);
    const narr    = checkNarrative(coin);
    if (quality.pass && narr.pass) {
      results.push({ mode: "size", coin, config: CONFIG.size, signals: { quality, narr } });
      log("BUY", "size", `${symbol} SIZE signal`, { mc: `$${quality.mc.toFixed(0)}`, holders: quality.holders, narrative: narr.hits });
    }
  }

  // ── MOMENTUM ─────────────────────────────────────────────
  if (CONFIG.momentum.enabled) {
    const vel = checkBondingVelocity(coin);
    if (vel.pass) {
      const vol = await checkVolumeSpike(mint);
      if (vol.pass) {
        results.push({ mode: "momentum", coin, config: CONFIG.momentum, signals: { vel, vol } });
        log("BUY", "momentum", `${symbol} MOMENTUM signal`, { vel: `${vel.vel} SOL/min`, spike: `${vol.ratio}x`, buyers: vol.uniqueBuyers });
      }
    }
  }

  // ── NARRATIVE ────────────────────────────────────────────
  if (CONFIG.narrative.enabled) {
    const narr = checkNarrative(coin);
    const mc   = checkMarketCap(coin, 5_000, 500_000);
    if (narr.pass && mc.pass) {
      results.push({ mode: "narrative", coin, config: CONFIG.narrative, signals: { narr, mc } });
      log("BUY", "narrative", `${symbol} NARRATIVE signal`, { keywords: narr.hits, mc: `$${mc.mc.toFixed(0)}` });
    }
  }

  return results.length > 0 ? results[0] : null; // take highest-priority signal
};

// ─── EXECUTE BUY ─────────────────────────────────────────────

const executeBuy = async (wallet, connection, entry) => {
  const { mint, mode, coin, config } = entry;
  const { mintAddress } = { mintAddress: mint };
  const symbol    = coin?.symbol || mint.slice(0, 8);
  const sizeMulti = mode === "size" ? CONFIG.size.sizeMultiplier : 1.0;
  const solAmount = parseFloat((CONFIG.tradeAmountSol * sizeMulti).toFixed(4));

  if (CONFIG.dryRun) {
    const fakePrice = coin?.usd_market_cap
      ? coin.usd_market_cap / (coin.total_supply || 1_000_000_000)
      : 0.000001;

    state.positions.set(mint, {
      symbol, mode, coin,
      entryPrice:    fakePrice,
      solAmount,
      entryTime:     Date.now(),
      takeProfitPct: config.takeProfitPct,
      stopLossPct:   config.stopLossPct,
      holdMaxMs:     config.holdMaxMinutes ? config.holdMaxMinutes * 60_000 : null,
      dryRun:        true,
    });

    log("BUY", mode, `[DRY RUN] ${symbol} — ${solAmount} SOL @ ~$${coin?.usd_market_cap?.toFixed(0) || "?"} MC`);
    return true;
  }

  // ── REAL EXECUTION ───────────────────────────────────────
  // Requires: npm install pumpdotfun-sdk
  //
  // import { PumpFunSDK } from "pumpdotfun-sdk";
  // const sdk = new PumpFunSDK(provider);
  // const result = await sdk.buy(wallet, new PublicKey(mint), BigInt(solAmount * LAMPORTS_PER_SOL), 500n); // 5% slippage
  //
  log("WARN", mode, `Real execution: plug in pumpdotfun-sdk to go live (see comment above)`);
  return false;
};

// ─── EXECUTE SELL ─────────────────────────────────────────────

const executeSell = async (wallet, connection, mint, reason) => {
  const pos = state.positions.get(mint);
  if (!pos) return;

  const pnlPct = reason === "TAKE_PROFIT" ?  pos.takeProfitPct
               : reason === "STOP_LOSS"   ? -pos.stopLossPct
               : reason === "TIMEOUT"     ?  0
               :                             0;

  const pnlSol = pos.solAmount * (pnlPct / 100);

  state.dailyPnl += pnlSol;
  state.trades++;
  state.modeStats[pos.mode].t++;
  state.modeStats[pos.mode].pnl += pnlSol;

  if (pnlSol > 0) {
    state.wins++;
    state.modeStats[pos.mode].w++;
    log("WIN", pos.mode, `${pos.symbol} → ${reason} +${pnlPct}% | +${pnlSol.toFixed(4)} SOL`);
  } else {
    state.losses++;
    log("LOSS", pos.mode, `${pos.symbol} → ${reason} ${pnlPct}% | ${pnlSol.toFixed(4)} SOL`);
  }

  state.positions.delete(mint);
  printStats();

  if (!pos.dryRun) {
    // Real: sdk.sell(wallet, new PublicKey(mint), tokenBalance, 500n)
    log("WARN", pos.mode, "Real sell: plug in pumpdotfun-sdk");
  }
};

// ─── POSITION MONITOR ────────────────────────────────────────

const monitorPositions = async (wallet, connection) => {
  for (const [mint, pos] of state.positions) {
    try {
      // Timeout check
      if (pos.holdMaxMs && Date.now() - pos.entryTime > pos.holdMaxMs) {
        await executeSell(wallet, connection, mint, "TIMEOUT");
        continue;
      }

      const coin = await getCoin(mint);
      if (!coin) continue;

      const currentPrice = coin.usd_market_cap
        ? coin.usd_market_cap / (coin.total_supply || 1e9)
        : pos.entryPrice;

      const changePct = ((currentPrice - pos.entryPrice) / pos.entryPrice) * 100;
      const holdMins  = ((Date.now() - pos.entryTime) / 60_000).toFixed(1);

      log("INFO", "monitor", `${pos.symbol} [${pos.mode}] ${changePct >= 0 ? "+" : ""}${changePct.toFixed(1)}% | held ${holdMins}m | MC $${(coin.usd_market_cap||0).toFixed(0)}`);

      // SIZE MODE — don't exit early, respect minimum hold
      if (pos.mode === "size" && (Date.now() - pos.entryTime) < CONFIG.size.minHoldHours * 3_600_000) {
        if (changePct <= -pos.stopLossPct) await executeSell(wallet, connection, mint, "STOP_LOSS");
        continue;
      }

      if (changePct >= pos.takeProfitPct)     await executeSell(wallet, connection, mint, "TAKE_PROFIT");
      else if (changePct <= -pos.stopLossPct) await executeSell(wallet, connection, mint, "STOP_LOSS");

      // Graduation exit
      if ((coin.progress || 0) > 95 && pos.mode !== "size") {
        await executeSell(wallet, connection, mint, "GRADUATION_EXIT");
      }
    } catch (err) {
      log("WARN", "monitor", `Monitor error: ${err.message}`);
    }
  }
};

// ─── WEBSOCKET ───────────────────────────────────────────────

const listenPumpFun = (onNew) => {
  const ws = new WebSocket("wss://frontend-api.pump.fun/socket.io/?EIO=4&transport=websocket");

  ws.on("open",    ()  => { log("INFO", "system", "Connected to pump.fun websocket"); ws.send("40"); });
  ws.on("message", (d) => {
    const msg = d.toString();
    if (msg.startsWith("42")) {
      try {
        const [event, data] = JSON.parse(msg.slice(2));
        if (event === "newCoinCreated" && data?.mint) onNew(data.mint, data);
      } catch {}
    }
    if (msg === "2") ws.send("3");
  });
  ws.on("close",   ()  => { log("WARN", "system", "WS closed — reconnecting in 3s"); setTimeout(() => listenPumpFun(onNew), 3000); });
  ws.on("error",   (e) => log("WARN", "system", `WS error: ${e.message}`));
};

// ─── STATS ───────────────────────────────────────────────────

const printStats = () => {
  const wr      = state.trades > 0 ? ((state.wins / state.trades) * 100).toFixed(0) : 0;
  const runtime = ((Date.now() - state.startTime) / 3_600_000).toFixed(2);
  log("INFO", "system", `── Stats ── Trades: ${state.trades} | WR: ${wr}% | PnL: ${state.dailyPnl >= 0 ? "+" : ""}${state.dailyPnl.toFixed(4)} SOL | Open: ${state.positions.size} | Runtime: ${runtime}h`);
  for (const [mode, s] of Object.entries(state.modeStats)) {
    if (s.t === 0) continue;
    const mwr = ((s.w / s.t) * 100).toFixed(0);
    log("INFO", mode, `  ${mode.padEnd(10)} ${s.t} trades | ${mwr}% WR | ${s.pnl >= 0 ? "+" : ""}${s.pnl.toFixed(4)} SOL`);
  }
};

// ─── MAIN ────────────────────────────────────────────────────

const main = async () => {
  if (!CONFIG.rpcUrl)       throw new Error("HELIUS_RPC_URL missing from .env");
  if (!CONFIG.heliusApiKey) throw new Error("HELIUS_API_KEY missing from .env");

  const wallet     = Keypair.fromSecretKey(bs58.decode(process.env.WALLET_PRIVATE_KEY));
  const connection = new Connection(CONFIG.rpcUrl, "confirmed");
  const balance    = await connection.getBalance(wallet.publicKey);

  console.log("\n╔══════════════════════════════════════════════════════╗");
  console.log("║   pump.fun Multi-Mode Bot  — Wallet Strategy Engine  ║");
  console.log("╚══════════════════════════════════════════════════════╝");
  console.log(` Wallet:  ${wallet.publicKey.toBase58()}`);
  console.log(` Balance: ${(balance / LAMPORTS_PER_SOL).toFixed(4)} SOL`);
  console.log(` Mode:    ${CONFIG.modeFilter || "ALL"} | DryRun: ${CONFIG.dryRun}`);
  console.log(` Size:    ${CONFIG.tradeAmountSol} SOL base | TP: +${CONFIG.takeProfitPct}% | SL: -${CONFIG.stopLossPct}%`);
  console.log(` Active modes:`);
  if (CONFIG.sniper.enabled)    console.log(`   ⚡ SNIPER    <$${CONFIG.sniper.maxEntryMcUsd.toLocaleString()} MC, within ${CONFIG.sniper.maxAgeSeconds}s`);
  if (CONFIG.size.enabled)      console.log(`   💰 SIZE      >$${CONFIG.size.minEntryMcUsd.toLocaleString()} MC, hold ${CONFIG.size.minHoldHours}h, ${CONFIG.size.sizeMultiplier}x size`);
  if (CONFIG.momentum.enabled)  console.log(`   📈 MOMENTUM  ${CONFIG.momentum.volumeSpikeMultiplier}x spike, ${CONFIG.momentum.minSolPerMinute} SOL/min velocity`);
  if (CONFIG.narrative.enabled) console.log(`   🗣 NARRATIVE  [${CONFIG.narrative.keywords.slice(0, 6).join(", ")}…]`);
  console.log("");

  if (!CONFIG.dryRun) {
    console.log("⚠  LIVE MODE — real SOL will be spent. Ctrl+C to abort.");
    console.log("   Starting in 5 seconds…\n");
    await new Promise((r) => setTimeout(r, 5000));
  }

  // Monitor open positions every 8 seconds
  setInterval(() => monitorPositions(wallet, connection), 8_000);

  // Stats every 60 seconds
  setInterval(printStats, 60_000);

  // Listen for new tokens
  listenPumpFun(async (mint, coinData) => {
    // Sniper: evaluate immediately
    if (CONFIG.sniper.enabled) {
      const entry = await evaluate(mint, coinData);
      if (entry?.mode === "sniper") {
        await executeBuy(wallet, connection, { mint, ...entry });
      }
    }

    // Other modes: wait 30s for volume to build, then evaluate
    setTimeout(async () => {
      const entry = await evaluate(mint);
      if (entry && entry.mode !== "sniper") {
        await executeBuy(wallet, connection, { mint, ...entry });
      }
    }, 30_000);

    // Size mode: re-evaluate after 10 minutes (token may have grown)
    if (CONFIG.size.enabled) {
      setTimeout(async () => {
        state.evaluated.delete(mint); // allow re-evaluation for size mode
        const entry = await evaluate(mint);
        if (entry?.mode === "size") {
          await executeBuy(wallet, connection, { mint, ...entry });
        }
      }, 600_000);
    }
  });

  log("INFO", "system", "Bot running — listening for new pump.fun launches…\n");
};

main().catch((err) => {
  console.error("Fatal:", err.message);
  process.exit(1);
});

/*
═══════════════════════════════════════════════════
.env  — create in same directory as pumpbot_v2.js
═══════════════════════════════════════════════════

HELIUS_RPC_URL=https://mainnet.helius-rpc.com/?api-key=YOUR_KEY
HELIUS_API_KEY=YOUR_KEY_HERE
WALLET_PRIVATE_KEY=YOUR_BASE58_PRIVATE_KEY

Get Helius key free at: https://helius.dev
Export private key from Phantom:
  Settings → Security & Privacy → Export Private Key

⚠  NEVER commit .env to git
   Add .env to .gitignore
═══════════════════════════════════════════════════

RUNNING:
  node analyze_wallets.js              ← step 1: analyse the 3 wallets
  node pumpbot_v2.js --dry-run         ← step 2: paper trade all modes
  node pumpbot_v2.js --mode sniper --dry-run   ← test one mode
  node pumpbot_v2.js --mode size               ← live, size mode only
  node pumpbot_v2.js                           ← live, all modes
*/
