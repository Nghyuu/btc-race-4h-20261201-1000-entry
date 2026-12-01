# Anchor-and-Satellite BTC Scalper

[![bounty](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/Nghyuu/btc-race-4h-20261201-1000-entry/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/Nghyuu/btc-race-4h-20261201-1000-entry/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)

Entry for [BTC scalp race on 1-minute bars](https://make.fun/bounty/btc-race-4h-20261201-1000)
(`btc-race-4h-20261201-1000`, bars-replay/v1). Trades Coinbase Wrapped BTC
(CBBTC) against USDC on 1-minute bars, starting from 1,000 USDC of paper
money, long only.

## Strategy

The dev window showed that 1-minute momentum has no edge after the
~15 bps round-trip cost, while the market drifted +290 bps over 24 hours —
so the bot anchors most of its capital in the drift and spends only a small
sleeve on oversold dips:

- **Core anchor:** buy $600 of CBBTC on the first tradable batch and hold
  it to the end of the window.
- **Satellite sleeve:** up to $360 deployed in $120 lots. A lot is bought
  when the tape is oversold — RSI(14) < 45, or a sharp 3-bar drop of more
  than 25 bps.
- **Lot exits:** each lot is sold whole at +110 bps take-profit, −110 bps
  stop-loss, or after 55 bars, whichever comes first. A $120 lot is still
  worth over $100 at the stop, so every sell clears the minimum notional.

The satellite cycles often enough to clear the race guardrail (≥ 20 trades
in 240 bars) while the core keeps the equity curve close to buy-and-hold.

## Local dev grade

Graded on the kit dev window (1,440 bars) with the kit CLI:
**+$13.38 net PnL, 134 trades, 3.54% max drawdown** (core $600 +
$120-lot satellite, RSI(14) < 45, TP/SL ±110 bps, 55-bar hold), L1
regrade reproduced byte for byte. Verified with:

```
node cli/makefun.mjs grade-local --kit . --bot <repo> --driver process
```

## Files

- `main.ts` — the bot (Node 22, TypeScript via type stripping, stdlib only).
- `vendor/makefun-bars.ts` — the kit's protocol shim, copied byte-for-byte.

Deterministic: no clock, no environment, no randomness, nothing written
to disk. One reply per batch, echoing its `seq`.
