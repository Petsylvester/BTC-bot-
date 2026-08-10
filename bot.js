/**
 * BTC Mean-Reversion Micro Bot — Bybit Spot
 * ------------------------------------------
 * Trades BTC/USDT on a 10-second poll loop using a short SMA
 * mean-reversion strategy, sized for a small ($10) account.
 *
 * ⚠️ IMPORTANT REALITY CHECK ⚠️
 * - This does NOT guarantee profit. 10s timeframes are dominated by noise.
 * - At $10 capital, Bybit's minimum order size forces full-balance trades.
 * - Fees (~0.055% taker, both sides ≈ 0.11% round trip) must be cleared
 *   before a trade is profitable. TAKE_PROFIT_PCT is set above that line.
 * - Start in DRY_RUN mode. Only flip to live after you've watched it
 *   make sane decisions for a while.
 * - Use an API key with TRADE permission only — never enable withdrawals.
 *
 * Deploy target: Render.com background worker (matches your other bots).
 */

const crypto = require('crypto');
const https = require('https');

// ========== CONFIG ==========
const CONFIG = {
  DRY_RUN: true,               // ⚠️ set false only when you're ready to risk real funds
  SYMBOL: 'BTCUSDT',
  CAPITAL_USD: 10,             // total capital the bot is allowed to use
  POLL_INTERVAL_MS: 10_000,    // 10 seconds
  SMA_PERIOD: 20,              // number of 10s ticks in the rolling average (~3.3 min window)
  DIP_TRIGGER_PCT: 0.15,       // buy when price is this % below SMA
  TAKE_PROFIT_PCT: 0.20,       // sell when position gains this % (clears ~0.11% fees + margin)
  STOP_LOSS_PCT: 0.5,          // hard exit if position loses this %
  DAILY_LOSS_LIMIT_PCT: 15,    // circuit breaker: halt trading for the day past this % loss
  BYBIT_BASE_URL: 'api.bybit.com', // use 'api-testnet.bybit.com' for testnet
};

const API_KEY = process.env.BYBIT_API_KEY;
const API_SECRET = process.env.BYBIT_API_SECRET;

if (!CONFIG.DRY_RUN && (!API_KEY || !API_SECRET)) {
  console.error('Missing BYBIT_API_KEY / BYBIT_API_SECRET env vars for live trading.');
  process.exit(1);
}

// ========== STATE ==========
let priceHistory = [];
let position = null; // { entryPrice, qty, entryTime }
let dailyPnlUsd = 0;
let dailyStartBalance = CONFIG.CAPITAL_USD;
let tradeLog = [];
let haltedForDay = false;

// ========== BYBIT REST HELPERS ==========
function signBybitRequest(paramsStr, timestamp) {
  const toSign = timestamp + API_KEY + '5000' + paramsStr;
  return crypto.createHmac('sha256', API_SECRET).update(toSign).digest('hex');
}

function httpGet(hostname, path) {
  return new Promise((resolve, reject) => {
    https.get({ hostname, path, headers: { 'User-Agent': 'btc-bot' } }, (res) => {
      let data = '';
      res.on('data', (chunk) => (data += chunk));
      res.on('end', () => {
        try {
          resolve(JSON.parse(data));
        } catch (e) {
          reject(e);
        }
      });
    }).on('error', reject);
  });
}

function httpPost(hostname, path, bodyObj, headers) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(bodyObj);
    const req = https.request(
      { hostname, path, method: 'POST', headers: { ...headers, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } },
      (res) => {
        let data = '';
        res.on('data', (chunk) => (data += chunk));
        res.on('end', () => {
          try {
            resolve(JSON.parse(data));
          } catch (e) {
            reject(e);
          }
        });
      }
    );
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

async function getSpotPrice() {
  const res = await httpGet(CONFIG.BYBIT_BASE_URL, `/v5/market/tickers?category=spot&symbol=${CONFIG.SYMBOL}`);
  if (res.retCode !== 0) throw new Error(`Price fetch failed: ${res.retMsg}`);
  return parseFloat(res.result.list[0].lastPrice);
}

async function placeOrder(side, qtyUsd, price) {
  const qtyBtc = (qtyUsd / price).toFixed(6);
  if (CONFIG.DRY_RUN) {
    console.log(`[DRY_RUN] ${side} ${qtyBtc} BTC (~$${qtyUsd.toFixed(2)}) @ $${price.toFixed(2)}`);
    return { simulated: true, side, qty: qtyBtc, price };
  }
  const timestamp = Date.now().toString();
  const body = {
    category: 'spot',
    symbol: CONFIG.SYMBOL,
    side, // 'Buy' or 'Sell'
    orderType: 'Market',
    qty: side === 'Buy' ? qtyUsd.toFixed(2) : qtyBtc, // Bybit spot market buys use quote qty
    marketUnit: side === 'Buy' ? 'quoteCoin' : 'baseCoin',
  };
  const paramsStr = JSON.stringify(body);
  const signature = signBybitRequest(paramsStr, timestamp);
  const headers = {
    'X-BAPI-API-KEY': API_KEY,
    'X-BAPI-TIMESTAMP': timestamp,
    'X-BAPI-RECV-WINDOW': '5000',
    'X-BAPI-SIGN': signature,
  };
  const res = await httpPost(CONFIG.BYBIT_BASE_URL, '/v5/order/create', body, headers);
  if (res.retCode !== 0) throw new Error(`Order failed: ${res.retMsg}`);
  console.log(`[LIVE] ${side} order placed:`, res.result);
  return res.result;
}

// ========== STRATEGY ==========
function calcSMA(history) {
  const slice = history.slice(-CONFIG.SMA_PERIOD);
  return slice.reduce((a, b) => a + b, 0) / slice.length;
}

function pctDiff(a, b) {
  return ((a - b) / b) * 100;
}

async function checkDailyReset() {
  // Simple daily reset based on UTC date change
  const today = new Date().toISOString().slice(0, 10);
  if (checkDailyReset.lastDay !== today) {
    checkDailyReset.lastDay = today;
    dailyPnlUsd = 0;
    dailyStartBalance = CONFIG.CAPITAL_USD;
    haltedForDay = false;
    console.log(`--- New trading day: ${today}. Circuit breaker reset. ---`);
  }
}

async function tick() {
  await checkDailyReset();

  if (haltedForDay) {
    console.log('Trading halted for today (daily loss limit hit). Waiting for next day.');
    return;
  }

  let price;
  try {
    price = await getSpotPrice();
  } catch (e) {
    console.error('Price fetch error:', e.message);
    return;
  }

  priceHistory.push(price);
  if (priceHistory.length > CONFIG.SMA_PERIOD * 3) priceHistory.shift();

  if (priceHistory.length < CONFIG.SMA_PERIOD) {
    console.log(`Warming up SMA window: ${priceHistory.length}/${CONFIG.SMA_PERIOD}`);
    return;
  }

  const sma = calcSMA(priceHistory);
  const diffPct = pctDiff(price, sma);

  console.log(`Price: $${price.toFixed(2)} | SMA: $${sma.toFixed(2)} | Diff: ${diffPct.toFixed(3)}% | Position: ${position ? 'OPEN' : 'none'}`);

  // ---- Manage open position ----
  if (position) {
    const changePct = pctDiff(price, position.entryPrice);

    if (changePct >= CONFIG.TAKE_PROFIT_PCT) {
      await closePosition(price, 'take-profit');
    } else if (changePct <= -CONFIG.STOP_LOSS_PCT) {
      await closePosition(price, 'stop-loss');
    } else if (price >= sma) {
      await closePosition(price, 'reverted-to-mean');
    }
    return; // one action per tick
  }

  // ---- Look for entry (dip below SMA) ----
  if (diffPct <= -CONFIG.DIP_TRIGGER_PCT) {
    try {
      const order = await placeOrder('Buy', CONFIG.CAPITAL_USD, price);
      position = { entryPrice: price, qty: order.qty || (CONFIG.CAPITAL_USD / price), entryTime: Date.now() };
      console.log(`>>> Entered position @ $${price.toFixed(2)}`);
    } catch (e) {
      console.error('Buy order failed:', e.message);
    }
  }
}

async function closePosition(price, reason) {
  try {
    const qtyUsd = position.qty * price;
    await placeOrder('Sell', qtyUsd, price);
    const pnlUsd = qtyUsd - CONFIG.CAPITAL_USD;
    dailyPnlUsd += pnlUsd;
    tradeLog.push({ entry: position.entryPrice, exit: price, pnlUsd, reason, time: new Date().toISOString() });
    console.log(`<<< Closed position (${reason}) @ $${price.toFixed(2)} | Trade PnL: $${pnlUsd.toFixed(3)} | Daily PnL: $${dailyPnlUsd.toFixed(3)}`);
    position = null;

    const dailyLossPct = (-dailyPnlUsd / dailyStartBalance) * 100;
    if (dailyLossPct >= CONFIG.DAILY_LOSS_LIMIT_PCT) {
      haltedForDay = true;
      console.warn(`⚠️ Daily loss limit hit (${dailyLossPct.toFixed(1)}%). Halting trading until tomorrow.`);
    }
  } catch (e) {
    console.error('Sell order failed:', e.message);
  }
}

// ========== MAIN LOOP ==========
console.log(`Starting BTC mean-reversion bot | Mode: ${CONFIG.DRY_RUN ? 'DRY_RUN (paper)' : 'LIVE (real funds)'} | Capital: $${CONFIG.CAPITAL_USD}`);
setInterval(tick, CONFIG.POLL_INTERVAL_MS);
tick();
        
