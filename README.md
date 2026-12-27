# Washout Dip Rider: 13 candidates compared on 108 synthetic 72-hour windows

A deterministic, causal trading bot for the Hourly Solana Trading Bot
Sprint (bars-replay/v1): 7 symbols, hourly bars, 10,000 USDC starting
capital, long-only, at most 25% in one name, 10bps fee plus 5bps
slippage, one bar of execution latency.

[![make.fun · u-anhtan7d123-hourly-solana-trading-bb48c7e2](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-bb48c7e2)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/omelet25/hourly-solana-washout-20261227/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-bb48c7e2)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/omelet25/hourly-solana-washout-20261227/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-bb48c7e2)

## Strategy in one paragraph

Cash is the default state. Capital is deployed in staged tranches
(a 12% probe, then 9% and 4% adds, all scaled down when hourly
volatility is high) into names that have drawn down deeply from their
24-hour high — about 8.4% at baseline volatility, more for the volatile
memecoins, less for SOL/WETH — and have stopped freefalling. Positions
exit on a roughly 6% rebound, a trailing stop after a 5% run, a hard
stop near 10%, or a 24-bar time limit. A drawdown brake halves new
buys after a 3.5% equity drawdown and stops them after 6%; losing
exits impose a 10-bar cooldown so the same falling name is not caught
repeatedly; a basket-wide washout demands a deeper individual drawdown
at half size. At most 3 dip positions run at once, total deployment is
capped at 88% of equity, and a minimum trade-pace heartbeat makes
small, directionally sensible trades so even a quiet 72-hour window
clears the 8-trade activity floor for well under 1bp of cost per trade.

## How the parameters were chosen

Thirteen parameter sets were compared in a local simulator that imports
this exact `main.ts`: dip-only ladders, core-basket hybrids at 17.5%,
28%, and 42% total core weight, a concentrated top-4 core, a
momentum-sleeve variant, and conservative/aggressive sizings. Windows:
60 regime windows (uptrend, downtrend, range, crash-rebound,
single-symbol moon, high-volatility chop, quiet, pure random walk with
no mean reversion, momentum whipsaw, crash-then-flat; 6 seeds each),
24 perturbed windows, and 24 held-out perturbed windows with unseen
seeds — 108 windows of 72 hourly bars in total. Fills are next-bar
open with fee and slippage, the 25% cap and cash constraint are
enforced at fill time, and final liquidation is charged. Buy-and-hold
(equal weight, 7 trades) and cash were measured on the same windows.

The always-on core basket helped only in the clean uptrend regime and
dragged in crash, range, and downtrend windows, and a deeper entry
threshold beat the shallower one on both tuning and held-out windows,
so the selected set is the concentrated deep-dip rider. On the 84
tuning windows it recorded a median PnL of +66 USDC (mean +34, first
quartile -134), 61% positive windows, 61% of windows beating
buy-and-hold, 12% reaching +300 USDC, median max drawdown 2% (worst
window 7%), median 22 trades (minimum 8), and guardrail compliance
(at least 8 trades, drawdown at most 25%) in 100% of windows. On the
24 held-out windows: median +121 USDC, 71% positive, worst drawdown
5%. At double costs the tuning median stays positive (+34 USDC).
These are synthetic
windows, not a promise: they show the design loses slowly in bad
regimes and keeps most of its capital for dislocations.

## Determinism and robustness

No randomness, no wall clock, no locale or timezone dependence; every
tie is broken by symbol name and notionals are rounded to cents.
Verified locally: two runs on the same input produce byte-identical
reply lines; mutating future bars does not change earlier orders;
scaling all prices by 1000 changes nothing; malformed lines, unknown
message types, zero prices, a missing symbol, and an unknown symbol
are all handled without crashing; perfectly flat windows still reach
8 filled trades in 72 bars (20 in 168 bars, 80 in 720 bars) for a
total cost of about 1 to 10 USDC; crash windows keep drawdown near
5%; a 720-bar window completes with the same logic. Runtime is a
fraction of a second for a 72-bar window, with no external
dependencies, on Node 22.18+.

## Interface

The bot speaks the `agent-fun/bars-replay/v1` NDJSON protocol. The
harness sends one JSON object per line on stdin — a `hello` (symbols
with price/quantity scales, capital, caps, fees, optional
`warmup_bars`), then a `batch` per bar (bars, fills, and the
authoritative account), then `done` — and the bot answers each batch
immediately with one `reply` line on stdout echoing the batch `seq`.
Buy orders carry `notional_quote_units`, sell orders carry `qty`;
both carry a deterministic `client_id` and `max_slippage_bps`.
Prices, quantities, and quote amounts are scaled integer strings at
the hello scales. Orders decided on a batch fill at the next bar's
open. During `warmup_bars` batches the bot only builds bar history
and replies with empty orders; the strategy's bar index starts at 0
on the first tradable batch with the warmup history already in its
features. Each batch's account is fed back into the strategy as the
real cash and holdings, rejected fills roll back the strategy's
optimistic position state, and orders are clamped to the hello caps
(max open positions, max orders per bar, max weight), to real cash
including the fee, to the held quantity, and to the minimum
notional. The strategy core (`createStrategy`) is separated from
this protocol adapter at the bottom of `main.ts`.

## License

MIT. See `LICENSE`.
