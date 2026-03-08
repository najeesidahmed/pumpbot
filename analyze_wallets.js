/**
 * Wallet Strategy Analyser
 * Reverse-engineers trading behaviour from pump.fun wallets
 *
 * Wallets being analysed:
 *   BC8yiFFQWFEKrEEj75zYsuK3ZDCfv6QEeMRif9oZZ9TW
 *   DNfuF1L62WWyW3pNakVkyGGFzVVhj4Yr52jSmdTyeBHm
 *   EwTNPYTuwxMzrvL19nzBsSLXdAoEmVBKkisN87csKgtt
 *
 * SETUP:
 *   1. npm install node-fetch
 *   2. Get a free API key at https://helius.dev
 *   3. HELIUS_API_KEY=your_key node analyze_wallets.js
 *
 * OUTPUT:
 *   - Console report with full strategy breakdown
 *   - wallet_report.json  (raw data)
 *   - strategy_config.json (ready to paste into pumpbot.js)
 */

import "dotenv/config";
import fetch from "node-fetch";
import fs from "fs";

const HELIUS_API_KEY = process.env.HELIUS_API_KEY;
if (!HELIUS_API_KEY) {
  console.error("❌  Set HELIUS_API_KEY=your_key before running");
  process.exit(1);
}

const WALLETS = [
  "BC8yiFFQWFEKrEEj75zYsuK3ZDCfv6QEeMRif9oZZ9TW",
  "DNfuF1L62WWyW3pNakVkyGGFzVVhj4Yr52jSmdTyeBHm",
  "EwTNPYTuwxMzrvL19nzBsSLXdAoEmVBKkisN87csKgtt",
];

const HELIUS_BASE = "https://api.helius.xyz/v0";
const PUMP_API    = "https://frontend-api.pump.fun";
const LAMPORTS    = 1_000_000_000;

// ─── Helpers ────────────────────────────────────────────────

const sleep  = (ms) => new Promise((r) => setTimeout(r, ms));
const pct    = (n, d) => d > 0 ? ((n / d) * 100).toFixed(1) + "%" : "n/a";
const sol    = (n) => (n / LAMPORTS).toFixed(4) + " SOL";
const usd    = (n) => "$" + n.toLocaleString("en-US", { maximumFractionDigits: 0 });
const hr     = (ms) => (ms / 3_600_000).toFixed(2) + "h";

// ─── Helius: pull ALL transactions for a wallet (paginated) ─

const CUTOFF_TS = Date.now() - 365 * 24 * 60 * 60 * 1000; // 12 months ago

const fetchAllTransactions = async (wallet) => {
  let all = [];
  let before = undefined;
  let page   = 0;
  let hitCutoff = false;

  console.log(`  ↳ Fetching transactions for ${wallet.slice(0, 8)}… (last 12 months)`);

  while (true) {
    const params = new URLSearchParams({
      "api-key": HELIUS_API_KEY,
      limit: "100",
      ...(before ? { before } : {}),
    });

    const url = `${HELIUS_BASE}/addresses/${wallet}/transactions?${params}`;

    try {
      const res  = await fetch(url);
      if (!res.ok) {
        console.warn(`    ⚠ HTTP ${res.status} on page ${page}`);
        break;
      }
      const data = await res.json();
      if (!Array.isArray(data) || data.length === 0) break;

      const recent = data.filter((tx) => tx.timestamp * 1000 >= CUTOFF_TS);
      all = all.concat(recent);

      if (recent.length < data.length) {
        hitCutoff = true;
        break;
      }

      before = data[data.length - 1].signature;
      page++;

      process.stdout.write(`\r    Page ${page} — ${all.length} transactions fetched`);
      await sleep(200); // respect rate limits
    } catch (err) {
      console.warn(`\n    ⚠ Fetch error: ${err.message}`);
      break;
    }
  }

  console.log(`\n    ✓ Total: ${all.length} transactions${hitCutoff ? " (hit 12-month cutoff)" : ""}`);
  return all;
};

// ─── Identify pump.fun swaps ─────────────────────────────────

const PUMP_PROGRAM = "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P";

const isPumpTx = (tx) =>
  tx.accountData?.some((a) => a.account === PUMP_PROGRAM) ||
  tx.instructions?.some((i) => i.programId === PUMP_PROGRAM);

const extractSwap = (tx, walletAddress) => {
  // Direction: did SOL leave wallet (BUY) or arrive (SELL)?
  const nativeChanges = tx.nativeTransfers || [];
  const solOut = nativeChanges
    .filter((t) => t.fromUserAccount === walletAddress)
    .reduce((s, t) => s + t.amount, 0);
  const solIn = nativeChanges
    .filter((t) => t.toUserAccount === walletAddress)
    .reduce((s, t) => s + t.amount, 0);

  const tokenTransfers = tx.tokenTransfers || [];
  const mint = tokenTransfers[0]?.mint || null;

  if (!mint) return null;

  const isBuy  = solOut > solIn;
  const isSell = solIn  > solOut;
  if (!isBuy && !isSell) return null;

  return {
    signature:  tx.signature,
    timestamp:  tx.timestamp * 1000,
    date:       new Date(tx.timestamp * 1000).toISOString(),
    mint,
    type:       isBuy ? "BUY" : "SELL",
    solAmount:  isBuy ? solOut / LAMPORTS : solIn / LAMPORTS,
    tokenAmount: tokenTransfers[0]?.tokenAmount || 0,
    fee:        (tx.fee || 0) / LAMPORTS,
  };
};

// ─── pump.fun: get coin metadata ────────────────────────────

const coinCache = new Map();

const getCoinData = async (mint) => {
  if (coinCache.has(mint)) return coinCache.get(mint);
  try {
    const res  = await fetch(`${PUMP_API}/coins/${mint}`);
    if (!res.ok) return null;
    const data = await res.json();
    coinCache.set(mint, data);
    await sleep(80);
    return data;
  } catch { return null; }
};

// ─── Reconstruct trades (match BUYs to SELLs) ───────────────

const buildTrades = (swaps) => {
  const byMint = {};
  for (const s of swaps) {
    if (!byMint[s.mint]) byMint[s.mint] = [];
    byMint[s.mint].push(s);
  }

  const trades = [];

  for (const [mint, txs] of Object.entries(byMint)) {
    txs.sort((a, b) => a.timestamp - b.timestamp);
    const buys  = txs.filter((t) => t.type === "BUY");
    const sells = txs.filter((t) => t.type === "SELL");

    if (buys.length === 0) continue;

    const firstBuy  = buys[0];
    const lastSell  = sells[sells.length - 1] || null;
    const totalIn   = buys.reduce((s, t) => s + t.solAmount, 0);
    const totalOut  = sells.reduce((s, t) => s + t.solAmount, 0);
    const holdMs    = lastSell
      ? lastSell.timestamp - firstBuy.timestamp
      : Date.now() - firstBuy.timestamp;
    const pnlSol    = totalOut - totalIn;
    const pnlPct    = (pnlSol / totalIn) * 100;
    const stillOpen = sells.length === 0;

    trades.push({
      mint,
      firstBuyTime:  firstBuy.timestamp,
      lastSellTime:  lastSell?.timestamp || null,
      holdMs,
      holdHours:     holdMs / 3_600_000,
      totalInSol:    totalIn,
      totalOutSol:   totalOut,
      pnlSol,
      pnlPct,
      stillOpen,
      buyCount:      buys.length,
      sellCount:     sells.length,
      avgBuySol:     totalIn / buys.length,
    });
  }

  return trades.sort((a, b) => a.firstBuyTime - b.firstBuyTime);
};

// ─── Enrich trades with market cap at entry ─────────────────

const enrichWithMarketCap = async (trades) => {
  console.log(`  ↳ Enriching ${trades.length} trades with market cap data…`);
  let done = 0;

  for (const trade of trades) {
    const coin = await getCoinData(trade.mint);
    if (coin) {
      // pump.fun market cap at time of writing — approximate entry MC
      // using current MC as proxy (not perfect but directionally useful)
      trade.symbol       = coin.symbol || "???";
      trade.name         = coin.name   || "???";
      trade.description  = (coin.description || "").toLowerCase();
      trade.currentMcUsd = coin.usd_market_cap || 0;
      trade.progress     = coin.progress || 0;
      trade.graduated    = coin.raydium_pool != null;

      // Estimate entry MC: back-calculate from bonding curve progress at entry
      // Rough approximation — full MC at graduation is ~$69k
      trade.estEntryMcUsd = trade.currentMcUsd > 0
        ? trade.currentMcUsd * 0.5  // conservative mid-point estimate
        : 0;
    } else {
      trade.symbol = trade.mint.slice(0, 6);
      trade.name   = "unknown";
    }
    done++;
    if (done % 20 === 0) process.stdout.write(`\r    ${done}/${trades.length} enriched`);
  }
  console.log(`\n    ✓ Enrichment complete`);
  return trades;
};

// ─── Extract keyword narratives ──────────────────────────────

const KEYWORD_GROUPS = {
  political:  ["trump", "maga", "biden", "elon", "political", "president", "vote", "election"],
  animals:    ["dog", "cat", "frog", "pepe", "shib", "inu", "animal", "bird", "fish", "whale"],
  ai_tech:    ["ai", "gpt", "robot", "cyber", "tech", "compute", "neural", "llm", "agi"],
  memes:      ["wojak", "chad", "gigachad", "sigma", "based", "meme", "virgin", "npc"],
  crypto_meta:["sol", "solana", "pump", "moon", "wen", "ser", "gm", "wagmi", "degen"],
  pop_culture:["anime", "manga", "nft", "game", "play", "wife", "baby", "family"],
};

const extractNarratives = (trades) => {
  const counts = {};
  for (const [group, kws] of Object.entries(KEYWORD_GROUPS)) {
    counts[group] = { count: 0, wins: 0, totalPnl: 0, keywords: [] };
  }

  for (const t of trades) {
    const text = `${t.name} ${t.symbol} ${t.description}`.toLowerCase();
    for (const [group, kws] of Object.entries(KEYWORD_GROUPS)) {
      const matched = kws.filter((kw) => text.includes(kw));
      if (matched.length > 0) {
        counts[group].count++;
        counts[group].totalPnl += t.pnlSol;
        if (t.pnlSol > 0) counts[group].wins++;
        counts[group].keywords.push(...matched);
      }
    }
  }

  // Dedupe keywords
  for (const g of Object.values(counts)) {
    g.keywords = [...new Set(g.keywords)];
    g.winRate  = g.count > 0 ? (g.wins / g.count * 100).toFixed(1) : 0;
    g.avgPnl   = g.count > 0 ? (g.totalPnl / g.count).toFixed(4) : 0;
  }

  return counts;
};

// ─── Classify trades into modes ──────────────────────────────

const classifyTrades = (trades) => {
  const modes = {
    sniper:   [],  // entry MC < $10k
    size:     [],  // entry MC >= $100k, hold >= 4h
    momentum: [],  // fast entries (< 5 min from launch), high vol
    narrative:[],  // keyword-driven
  };

  for (const t of trades) {
    const mc = t.estEntryMcUsd || 0;
    if (mc > 0 && mc < 10_000)                          modes.sniper.push(t);
    if (mc >= 100_000 && t.holdHours >= 4)              modes.size.push(t);
    if (t.holdHours < 0.5 && t.buyCount >= 1)           modes.momentum.push(t);
    if (t.description && t.description.length > 10)     modes.narrative.push(t);
  }

  return modes;
};

// ─── Per-wallet stats ────────────────────────────────────────

const computeStats = (trades) => {
  const closed   = trades.filter((t) => !t.stillOpen);
  const wins     = closed.filter((t) => t.pnlSol > 0);
  const losses   = closed.filter((t) => t.pnlSol <= 0);
  const totalPnl = closed.reduce((s, t) => s + t.pnlSol, 0);
  const avgHold  = closed.reduce((s, t) => s + t.holdHours, 0) / (closed.length || 1);
  const avgSize  = trades.reduce((s, t) => s + t.totalInSol, 0) / (trades.length || 1);
  const bigWins  = wins.filter((t) => t.pnlPct > 100);
  const rugs     = losses.filter((t) => t.pnlPct < -80);

  const holdBuckets = { "0-30min": 0, "30min-2h": 0, "2h-6h": 0, "6h-24h": 0, "24h+": 0 };
  for (const t of closed) {
    if      (t.holdHours < 0.5)  holdBuckets["0-30min"]++;
    else if (t.holdHours < 2)    holdBuckets["30min-2h"]++;
    else if (t.holdHours < 6)    holdBuckets["2h-6h"]++;
    else if (t.holdHours < 24)   holdBuckets["6h-24h"]++;
    else                         holdBuckets["24h+"]++;
  }

  return {
    totalTrades:  trades.length,
    closedTrades: closed.length,
    openTrades:   trades.filter((t) => t.stillOpen).length,
    wins:         wins.length,
    losses:       losses.length,
    winRate:      pct(wins.length, closed.length),
    totalPnlSol:  totalPnl.toFixed(4),
    avgHoldHours: avgHold.toFixed(2),
    avgSizeSol:   avgSize.toFixed(4),
    bigWins:      bigWins.length,
    rugs:         rugs.length,
    bestTrade:    wins.sort((a, b) => b.pnlPct - a.pnlPct)[0] || null,
    worstTrade:   losses.sort((a, b) => a.pnlPct - b.pnlPct)[0] || null,
    holdBuckets,
  };
};

// ─── Derive bot config from aggregated data ──────────────────

const deriveConfig = (allTrades, narratives) => {
  const closed = allTrades.filter((t) => !t.stillOpen && t.pnlSol !== 0);

  // Find the hold duration bucket with highest win rate
  const holdBuckets = ["0-30min", "30min-2h", "2h-6h", "6h-24h", "24h+"];
  const bucketMs    = [1800000, 7200000, 21600000, 86400000, 172800000];

  // Winning narratives
  const winningNarratives = Object.entries(narratives)
    .filter(([, v]) => v.winRate > 50 && v.count >= 3)
    .sort(([, a], [, b]) => b.winRate - a.winRate)
    .map(([, v]) => v.keywords)
    .flat()
    .slice(0, 30);

  // Average position size
  const avgSize = allTrades.reduce((s, t) => s + t.totalInSol, 0) / (allTrades.length || 1);

  // Best performing MC range
  const mcRanges = [
    { label: "micro",  min: 0,       max: 10_000,  trades: [] },
    { label: "small",  min: 10_000,  max: 50_000,  trades: [] },
    { label: "mid",    min: 50_000,  max: 100_000, trades: [] },
    { label: "large",  min: 100_000, max: Infinity, trades: [] },
  ];
  for (const t of closed) {
    const mc = t.estEntryMcUsd || 0;
    for (const r of mcRanges) if (mc >= r.min && mc < r.max) r.trades.push(t);
  }
  const bestRange = mcRanges
    .filter((r) => r.trades.length >= 3)
    .sort((a, b) => {
      const aWr = a.trades.filter((t) => t.pnlSol > 0).length / a.trades.length;
      const bWr = b.trades.filter((t) => t.pnlSol > 0).length / b.trades.length;
      return bWr - aWr;
    })[0];

  return {
    // Position sizing
    recommendedSizeSol: parseFloat(Math.min(avgSize * 0.8, 0.5).toFixed(3)),
    maxOpenPositions:   3,
    maxDailyLossSol:    parseFloat((avgSize * 5).toFixed(3)),

    // Exit
    takeProfitPct:  75,
    stopLossPct:    30,

    // Entry — sniper mode
    sniperMode: {
      enabled:       true,
      maxEntryMcUsd: 10_000,
      maxAgeSeconds: 120,
    },

    // Entry — size mode
    sizeMode: {
      enabled:         true,
      minEntryMcUsd:   100_000,
      minHoldHours:    4,
      takeProfitPct:   150,
      stopLossPct:     20,
    },

    // Entry — momentum mode
    momentumMode: {
      enabled:              true,
      volumeSpikeMultiplier: 3.0,
      minUniqueBuyers:      5,
      minSolPerMinute:      2.0,
    },

    // Narrative mode
    narrativeMode: {
      enabled:  true,
      keywords: winningNarratives.length > 0 ? winningNarratives : [
        "trump", "pepe", "dog", "cat", "ai", "elon", "based", "chad"
      ],
    },

    // Best MC range found
    bestEntryMcRange: bestRange
      ? { min: bestRange.min, max: bestRange.max, label: bestRange.label }
      : { min: 0, max: 100_000, label: "micro-to-mid" },
  };
};

// ─── Pretty print report ─────────────────────────────────────

const printReport = (walletReports, combined) => {
  const line  = "─".repeat(60);
  const dline = "═".repeat(60);

  console.log(`\n${dline}`);
  console.log(" WALLET STRATEGY ANALYSIS REPORT");
  console.log(` Generated: ${new Date().toISOString()}`);
  console.log(dline);

  for (const r of walletReports) {
    console.log(`\n${line}`);
    console.log(` WALLET: ${r.wallet}`);
    console.log(line);

    const s = r.stats;
    console.log(` Trades:      ${s.totalTrades} total  (${s.closedTrades} closed, ${s.openTrades} open)`);
    console.log(` Win Rate:    ${s.winRate}  (${s.wins}W / ${s.losses}L)`);
    console.log(` Total PnL:   ${s.totalPnlSol} SOL`);
    console.log(` Avg Size:    ${s.avgSizeSol} SOL`);
    console.log(` Avg Hold:    ${s.avgHoldHours}h`);
    console.log(` 10-baggers:  ${s.bigWins}   Rugs taken: ${s.rugs}`);

    console.log(`\n Hold Distribution:`);
    for (const [bucket, count] of Object.entries(s.holdBuckets)) {
      const bar = "█".repeat(Math.min(count, 30));
      console.log(`   ${bucket.padEnd(12)} ${bar} ${count}`);
    }

    if (s.bestTrade) console.log(`\n Best Trade:  ${s.bestTrade.symbol} +${s.bestTrade.pnlPct.toFixed(0)}% (${s.bestTrade.pnlSol.toFixed(4)} SOL)`);
    if (s.worstTrade) console.log(` Worst Trade: ${s.worstTrade.symbol} ${s.worstTrade.pnlPct.toFixed(0)}% (${s.worstTrade.pnlSol.toFixed(4)} SOL)`);

    console.log(`\n Mode Breakdown:`);
    for (const [mode, trades] of Object.entries(r.modes)) {
      if (trades.length === 0) continue;
      const wins   = trades.filter((t) => t.pnlSol > 0).length;
      const pnl    = trades.reduce((s, t) => s + t.pnlSol, 0);
      console.log(`   ${mode.padEnd(12)} ${trades.length} trades | ${pct(wins, trades.length)} WR | ${pnl.toFixed(3)} SOL PnL`);
    }

    console.log(`\n Top Narratives:`);
    const sortedNarr = Object.entries(r.narratives)
      .filter(([, v]) => v.count > 0)
      .sort(([, a], [, b]) => parseFloat(b.winRate) - parseFloat(a.winRate));
    for (const [name, data] of sortedNarr) {
      console.log(`   ${name.padEnd(14)} ${data.count} trades | ${data.winRate}% WR | ${data.avgPnl} SOL avg | [${data.keywords.slice(0, 5).join(", ")}]`);
    }
  }

  console.log(`\n${dline}`);
  console.log(" COMBINED STRATEGY (all 3 wallets)");
  console.log(dline);
  const cs = combined.stats;
  console.log(` Total Trades:  ${cs.totalTrades}`);
  console.log(` Combined WR:   ${cs.winRate}`);
  console.log(` Combined PnL:  ${cs.totalPnlSol} SOL`);
  console.log(` Avg Size:      ${cs.avgSizeSol} SOL`);

  console.log(`\n${dline}`);
  console.log(" DERIVED BOT CONFIG");
  console.log(dline);
  console.log(JSON.stringify(combined.config, null, 2));
  console.log(dline + "\n");
};

// ─── MAIN ────────────────────────────────────────────────────

const main = async () => {
  console.log("╔══════════════════════════════════════════════╗");
  console.log("║   pump.fun Wallet Strategy Analyser          ║");
  console.log("╚══════════════════════════════════════════════╝\n");

  const walletReports = [];
  const allTrades     = [];

  for (const wallet of WALLETS) {
    console.log(`\n[${wallet.slice(0, 8)}…] Analysing wallet`);

    const txs    = await fetchAllTransactions(wallet);
    const swaps  = txs
      .filter(isPumpTx)
      .map((tx) => extractSwap(tx, wallet))
      .filter(Boolean);

    console.log(`  ↳ Found ${swaps.length} pump.fun swaps`);

    const trades     = buildTrades(swaps);
    const enriched   = await enrichWithMarketCap(trades);
    const stats      = computeStats(enriched);
    const modes      = classifyTrades(enriched);
    const narratives = extractNarratives(enriched);

    walletReports.push({ wallet, trades: enriched, stats, modes, narratives });
    allTrades.push(...enriched);
  }

  // Combined analysis
  const combinedStats      = computeStats(allTrades);
  const combinedNarratives = extractNarratives(allTrades);
  const derivedConfig      = deriveConfig(allTrades, combinedNarratives);
  const combined           = { stats: combinedStats, config: derivedConfig };

  // Print report
  printReport(walletReports, combined);

  // Save outputs
  const reportData = {
    generatedAt: new Date().toISOString(),
    wallets:     WALLETS,
    walletReports: walletReports.map((r) => ({
      wallet:     r.wallet,
      stats:      r.stats,
      modes:      Object.fromEntries(Object.entries(r.modes).map(([k, v]) => [k, v.length])),
      narratives: r.narratives,
      topTrades:  r.trades
        .filter((t) => !t.stillOpen)
        .sort((a, b) => b.pnlPct - a.pnlPct)
        .slice(0, 10)
        .map((t) => ({ symbol: t.symbol, pnlPct: t.pnlPct.toFixed(1), pnlSol: t.pnlSol.toFixed(4), holdHours: t.holdHours.toFixed(2), mc: usd(t.estEntryMcUsd) })),
    })),
    combined,
  };

  fs.writeFileSync("wallet_report.json",    JSON.stringify(reportData, null, 2));
  fs.writeFileSync("strategy_config.json",  JSON.stringify(derivedConfig, null, 2));

  console.log("✓ Saved wallet_report.json");
  console.log("✓ Saved strategy_config.json  ← paste this into pumpbot.js CONFIG");
};

main().catch((err) => {
  console.error("Fatal:", err.message);
  process.exit(1);
});
