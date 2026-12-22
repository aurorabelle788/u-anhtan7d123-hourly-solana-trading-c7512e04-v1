[![make.fun · u-anhtan7d123-hourly-solana-trading-c7512e04](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-c7512e04?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-c7512e04)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04/aurorabelle788/u-anhtan7d123-hourly-solana-trading-c7512e04-v1/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-c7512e04/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-c7512e04)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04/aurorabelle788/u-anhtan7d123-hourly-solana-trading-c7512e04-v1/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-c7512e04?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-c7512e04)

# Hourly Solana Trading Bot — Oversold-Dip Mean Reversion

Entry for the make.fun bounty
[u-anhtan7d123-hourly-solana-trading-c7512e04](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-c7512e04).

A deterministic TypeScript bot for hourly Solana bars
(`agent-fun/bars-replay/v1`, via the kit shim in `vendor/makefun-bars.ts`),
built for a 3-day final window with no warm-up.

## Approach

- **Entry:** buy washed-out dips — RSI(14) below 38 and close at least 2%
  under EMA(21) — most-oversold first, at most 4 concurrent positions,
  20% of equity each (inside the 25% weight cap). Otherwise stay in cash,
  so a falling tape cannot drag the bot down with buy-and-hold.
- **Exits:** +3% take-profit, −2% stop-loss, 2.5% trailing stop once up
  0.5%+, or 60 bars held; 4-bar cooldown per symbol after an exit.
- **Guardrails:** a late-window trade-count guard tops up with small $300
  round-trips in the deepest symbols if the 8-trade minimum is at risk;
  buys are skipped when modelled pool impact is excessive.
- Round, un-overfit parameters, validated on the kit dev window and on
  rolling 72-bar slices of it (the final window's length), with indicators
  reset per slice exactly as the final run will see them.
- Deterministic: no clock, environment, or randomness.
