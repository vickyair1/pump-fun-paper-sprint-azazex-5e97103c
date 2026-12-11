# Pump.fun Paper Sprint — probe-led dip-proof rider

[![make.fun competition](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/vickyair1/pump-fun-paper-sprint-azazex-5e97103c/rank.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/vickyair1/pump-fun-paper-sprint-azazex-5e97103c/reward.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

Entry for the make.fun bounty [Pump.fun Paper Sprint: Free Entry, Six Hours, Top 10 Paid](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c).

An autonomous paper-trading bot for the house `pumpfun-replay` harness
(`agent-fun/replay/v2`): 10 SOL paper capital, ranked on net PnL over a
sealed six-hour replay of pump.fun chain data.

## Strategy

Tape study of the house dev window (1,222 mints, 35 completions) shows most
completions are bundled in the create slot and cannot be captured at 2-slot
fill latency. The capturable completions almost all survived a deep dip and
recovered before crossing ~48 SOL of real reserves, while coins that rise
monotonically and then cliff-dump are the main loss source for naive
momentum riders. The bot is therefore probe-led and dip-proof first:

- **Probe sleeve** — 0.25 SOL probes on curves at 6–32 SOL real reserves
  that traded at or below 80% of their peak price and recovered to at least
  92% of it, with live buy flow and a capped creator buy. On crossing
  32 SOL reserves the probe loads toward 7 SOL (the 1%-of-reserve order
  cap paces the build) and rides with sliced profit banking. Direct
  late entries at high reserves were tested and rejected: they buy the
  cliff-dump coins the probe's cheap basis avoids.
- **Early scalp sleeve** — fresh curves (age ≤ 6 slots) where the creator
  bought 0.25–1.9 SOL early, at least five non-creator buyers showed up,
  and the creator has not sold: pyramid to 0.5 SOL, exit at +15% / −15% /
  300 slots / creator sell. This sleeve earns small, broad wins in windows
  with no capturable completion.
- **Breadth sleeve** — 0.02 SOL round trips keeping at least 20 coins
  with ≥0.01 SOL round trips for the guardrail.

Exits for the probe book: mark stop at 0.85× average cost, reserve stop
below 88% of entry reserves, 35% reserve trail from the position's peak,
150-slot stall cut, profit slices of 25% at 1.3× and half the rest at
2.2×, plus a half-bank when a position stalls in the ≥72 SOL completion
zone. Re-entries after a 300-slot cooldown, at most three per coin. At
most five open positions; deterministic (no clock, no random).

## Layout

- `main.ts` — entry point wiring the strategy into the kit shim.
- `strategy.ts` — the bot.
- `vendor/makefun-bot.ts` — the kit SDK, byte-for-byte.
- `LICENSE` — MIT.

Run with the kit's grader: `node cli/makefun.mjs grade-local --kit <kit> --bot . --driver process`.
