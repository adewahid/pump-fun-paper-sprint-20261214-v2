# Pump.fun 6H Paper Sprint — Patient Momentum, Mechanical Exits

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/adewahid/pump-fun-paper-sprint-20261214-v2/rank.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/adewahid/pump-fun-paper-sprint-20261214-v2/reward.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)

Deterministic paper-trading bot for the make.fun
[Pump.fun 6H Paper Sprint (Dec 14)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2):
10 SOL of paper money on a 6-hour pump.fun replay (`pumpfun-forward-6h`),
ranked by net PnL against a hold-cash baseline of 0 SOL. Paper money only —
no real funds, no wallet signing, no network access.

Referral code: `zsgcm8j7`

## Strategy

Most pump.fun coins die, so the edge is loss control, not prediction.

**Entries — patient momentum on liquid coins only.** A coin must be
100–12,000 slots old, still trading, with 3–48 SOL of real reserve in its
curve (so the 1%-of-real-reserve order cap allows a meaningful size and an
exit has somewhere to go), at least 25 trades from at least 12 distinct
buyers, decayed recent buy share ≥ 62% with ≥ 0.8 SOL of recent buy volume,
and price momentum of +8% to +120% versus ~300 slots ago without a >25%
pullback from its peak or a fresh dump in the last ~60 slots. Candidates are
ranked by a deterministic score (buy share × flow × momentum × liquidity);
at most one new position opens per 12 slots, so entries never cluster.

**Sizing.** Target stake 0.5 SOL, capped by 95% of the order-size cap and
15% of free cash, minimum 0.03 SOL (well above the 0.01 SOL round-trip
guardrail floor), at most 5 concurrent positions — never all-in, never
averaging down. Stakes halve after −1.2 SOL realised; new entries stop
after −2.5 SOL realised.

**Exits — mechanical, decided before entry.** Stop-loss −22%, take-profit
+90%, a trailing exit once peak profit reaches +45% (sell on a 28%
give-back from peak value or a round-trip to +15%), a 4,500-slot time stop
for flat trades and a 9,000-slot hard time stop, a dead-coin salvage exit
after 600 slots without a trade, a reserve-collapse exit, and a
flow-collapse exit when decayed sell share hits 70% on ≥ 1 SOL of flow.
No new entries in the last stretch of the window; everything is flattened
before it ends.

**Guardrail pace.** The bot prefers fresh mints and, if distinct-coin
round trips lag the pace needed for the 20-coin minimum, loosens its entry
filters one notch rather than missing the bar.

**Determinism.** No clock, no environment, no `Math.random` — decisions
depend only on batch slots and events, so two executions produce identical
order logs.

## Layout and running

- `main.ts` — the bot (entrypoint; Node 22.18+ runs it as-is).
- `vendor/makefun-bot.ts` — the kit's `agent-fun/replay/v2` SDK shim,
  vendored unchanged: it owns the hello/batch/orders wire protocol and
  hands each batch to the strategy.

The grader runs `node /bot/main.ts` and speaks the replay protocol on
stdin/stdout. Locally, grade with the competition kit:

```
node cli/makefun.mjs grade-local --kit . --bot <this repository> --driver docker --bundle <transcripts.tar.gz>
```

## License

MIT — see [LICENSE](LICENSE).
