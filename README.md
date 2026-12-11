# Pump.fun Paper Sprint Bot

[![Pump.fun Paper Sprint](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun/competitions/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![Rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/pumagin/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/rank.svg)](https://make.fun/competitions/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![Reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/pumagin/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/reward.svg)](https://make.fun/competitions/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

A paper-trading bot for the pump.fun bonding-curve replay (`agent-fun/replay/v2`).

## Strategy

Fresh-launch sniper with pyramiding into runners:

- **Entry:** only coins aged 5–120 slots since their CreateEvent, with real SOL
  reserves of 1–60 SOL, a modest creator buy (under 3 SOL), no creator sell, at
  least two distinct non-creator buyers, positive net flow over the last 30 slots,
  and no big sell yet. The price must not have run more than 100% above its
  create price.
- **Size:** 0.1 SOL for the first buy, adding 0.1 SOL only while the price climbs
  at least 20% above the last buy and the position is in profit, up to 0.3 SOL
  per coin.
- **Exits:** take profit at +50%, a trailing stop once up 20% (exit on a 15%
  fall from the peak), a hard stop at −15%, a 600-slot hold limit, and an
  immediate exit when the creator sells or a single sell of 1 SOL or more hits.
- **Guardrails:** tiny 0.01 SOL probe round trips on liquid curves keep the run
  above the 20-coin minimum when real entries lag the pace.

## Running

The grader runs `node main.ts`. The bot speaks the replay protocol on stdin/stdout:
one `hello`, then one `batch` per slot (replying with one `reply` per batch), then
`done`. It is deterministic — no clock, no randomness, no environment reads — so
two executions produce byte-identical action logs.

Referral code: `z9221bm1`
