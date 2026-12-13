# Young-Thrust Score Engine — 6h Paper Replay Bot

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/berkahmuse/young-thrust-engine-1213/rank.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/berkahmuse/young-thrust-engine-1213/reward.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)

Entry for the [Pump.fun 6h Free Paper Replay](https://make.fun/c/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
on make.fun: a deterministic paper-trading bot for the `pumpfun-replay`
harness (`agent-fun/replay/v2`), trading 10 SOL of paper money on fresh
pump.fun bonding curves. No real funds, no network.

## Strategy: score the young thrust, filter the distribution

Feature analysis on the dev window showed the repeatable shape is not
the launch slot and not a dip reclaim: it is a **young curve already
thrusting hard** — up at least 27% over 160 slots while still
220–1250 slots old, holding 8–85 SOL of real reserve, near its recent
high — **provided distribution is contained**: sells under 34% of the
last 300 slots' volume, at least eight distinct buyers, fresh net
inflow, and the creator has not dumped most of their opening buy.

- **Multi-feature score, not one trigger.** Momentum, net-flow ratio,
  buy share, buyer breadth and extension past the high combine into one
  score; only scores above the bar trade at full size.
- **Volatility-adaptive sizing.** Target stake scales with the score
  and inversely with the coin's own recent range, then ladders in
  clips under the 1%-of-reserve per-batch cap while price holds above
  the average entry and fresh net inflow keeps arriving.
- **Staged exits.** 65% banked at +14%, half the rest at +32%, an 8%
  trailing give-back once armed, a −15% hard stop, flow-reversal and
  creator-dump exits, and 650/1600-slot time stops.
- **Guardrail pacer.** A dedicated filler sleeve trades liquid, older,
  contained-distribution curves at 0.025 SOL only while round trips
  fall behind the pace needed for twenty distinct coins in six hours,
  reserving position slots for full-signal entries. An equity
  drawdown guard scales size down well clear of the 50% limit.

Parameters sit in the middle of a plateau checked across four
disjoint 6-hour slices of the dev day and at double fees, not at the
single best dev score — the final six hours are unseen data.

## Run

The grader runs `node main.ts`; the bot speaks the replay protocol
(hello / batch / orders) on stdin/stdout via the vendored SDK shim in
`vendor/`, with the strategy in `strategy.ts`. Decisions use only batch
data in batch order: no clock, no environment, no randomness, so two
executions produce byte-identical order logs.

## License

MIT, see `LICENSE`.
