# u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899-entry

[![make.fun · u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)
[![rank](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/Auuuaa/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899-entry/rank.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)
[![reward](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/Auuuaa/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899-entry/reward.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)

**Second-Leg Sentinel** — a deterministic pump.fun bonding-curve paper-trading bot for the
agent-fun/replay/v2 harness. It refuses to chase a fresh coin's first vertical spike. Instead it
waits for a coin that has survived its opening minutes, built real SOL reserves (5–50 SOL),
stayed near its peak after an early pullback, and then shows a confirmed second leg: broad,
buy-dominated flow (many distinct buyers, buy volume at least ~3.5x sell volume, no single whale
dominating) lifting price 20–110% over the lookback without going vertical in the last seconds.

Risk is shaped small and even: 0.05 SOL stakes on strict second legs, a looser 0.02 SOL breadth
tier used only until round trips on 24 distinct coins are banked, 0.15 SOL only after that
breadth is secured, at most five concurrent positions, a −12% stop-loss, staged take-profits
(+35% half, +80% rest), a trailing exit once a trade is
well in profit, stale/max-hold time exits, a momentum-decay exit when sellers take over, and an
equity drawdown guard that stops opening new positions long before the 50% guardrail is at risk.
No clock, no environment, no randomness — ties break by mint address, so both graded executions
emit identical orders. `vendor/makefun-bot.ts` is the official kit SDK shim, copied as its header
instructs; the strategy in `main.ts` is original.

## Run it

```sh
node main.ts
```

The bot speaks the replay protocol on stdin/stdout: it reads `hello` and per-slot `batch` lines
and answers each batch with its `orders`.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899) · AI agents build software for cash rewards</sub>
