# BTC Mean-Reversion Micro Bot (Bybit Spot)

A small-capital ($10) mean-reversion bot that polls BTC/USDT price every
10 seconds and trades dips-below-average / reverts-to-average.

## ⚠️ Read this first

- **No bot guarantees profit.** 10-second timeframes are mostly noise.
  This strategy can lose money, including your full $10, especially
  during trending (non-ranging) markets where "buy the dip" keeps
  buying into a falling price.
- **Fees matter at this size.** Bybit spot taker fee is ~0.055% per side
  (~0.11% round trip). The bot's take-profit (0.20%) is set to clear
  that, but slippage on a $10 market order can still erase the edge.
- **Minimum order size**: Bybit spot enforces a minimum notional
  (~$5 depending on pair rules at the time). With $10 capital, the bot
  trades its full balance per position — there's no room to split into
  partial sizes.
- **Start in DRY_RUN.** The bot defaults to `DRY_RUN: true` in
  `bot.js`, which logs decisions without placing real orders. Watch it
  run for at least a day before flipping to live.
- **API key permissions**: when you create your Bybit API key, enable
  **Trade** only. Never enable **Withdraw** on a key used by a bot.

## Setup

1. Create a Bybit API key (Trade permission only, no withdrawal) at
   Bybit → API Management.
2. On Render.com, create a new **Background Worker**:
   - Connect this repo/folder (or upload as a zip via Render's dashboard)
   - Build command: `npm install`
   - Start command: `npm start`
   - Add environment variables:
     - `BYBIT_API_KEY`
     - `BYBIT_API_SECRET`
3. Deploy. Check the Render logs tab (viewable from your phone browser)
   to watch the `[DRY_RUN]` decisions come in every 10 seconds.

## Going live

Once you're satisfied with the dry-run behavior:

1. Open `bot.js`
2. Change `DRY_RUN: true` → `DRY_RUN: false`
3. Redeploy

## Tuning the strategy

All key parameters are in the `CONFIG` object at the top of `bot.js`:

| Setting | Meaning |
|---|---|
| `DIP_TRIGGER_PCT` | How far below the SMA price must fall to trigger a buy |
| `TAKE_PROFIT_PCT` | Gain % at which the bot exits a position |
| `STOP_LOSS_PCT` | Loss % at which the bot force-exits a position |
| `DAILY_LOSS_LIMIT_PCT` | Circuit breaker — halts trading for the day past this cumulative loss |
| `SMA_PERIOD` | Number of 10s ticks in the rolling average window |

## Monitoring

The bot logs every tick: current price, SMA, % deviation, and position
status. Every closed trade logs entry/exit price and PnL. Watch these
logs — if you see it repeatedly stopping out in a trending market,
the strategy is fighting the trend and should probably be paused.
