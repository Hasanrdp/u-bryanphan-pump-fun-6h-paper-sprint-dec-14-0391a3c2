# Pump.fun 6H Paper Sprint bot

[![make.fun bounty](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/Hasanrdp/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/Hasanrdp/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)

A deterministic paper-trading bot for make.fun's `pumpfun-replay` template
(`pumpfun-forward-6h`, ranked by `net_pnl`), entered in the
[Pump.fun 6H Paper Sprint (Dec 14)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
bounty on [make.fun](https://make.fun). Paper money only; no real funds are traded.

## Strategy

Most fresh pump.fun launches die and a small share run 5-15x, so the bot plays for the
tail while keeping the guardrails (at least 20 round-tripped coins, max drawdown 50%):

- **Entry** only in a coin's first few slots, and only when the opening tape already
  shows broad demand: several distinct buyers in a 5-slot window, real SOL already in
  the curve, sells still a small share of buys, and the creator has not sold.
- **Sizing** pyramids into strength: the per-batch cap is 1% of real reserve, so the bot
  adds on every batch while the tape stays net-positive and the position is not
  underwater, up to a quarter of current equity per position. When equity falls well
  below its peak, targets shrink to a third (drawdown brake).
- **Exits**: hard stop against cost, trailing stop after a meaningful run, net-flow
  fade exit, creator-sell exit, and a time stop for positions that never got going.
- **Guardrail probes**: tiny round trips on liquid curves if the distinct-coin count
  lags behind the minimum bar a few hours in.

Parameters were chosen on the kit's dev window split into 6-hour slices (the final runs
on a fresh 6-hour window), favouring tail outcomes with drawdown inside the guardrail
on every slice over median return.

## Layout

- `main.ts` — the whole strategy; the grader runs it with Node's TypeScript support.
- `vendor/makefun-bot.ts` — the kit's SDK shim, vendored byte for byte.
- `.makefun/owner.json` — the payout wallet claim file.

No clock, no randomness, no network: every decision is a pure function of past batches,
so the two graded executions produce byte-identical action logs.
