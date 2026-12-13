# Surge Ledger — pump.fun 6h paper-replay bot

![make.fun competition](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)
![make.fun rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/ifulchina-ops/pump-bryanphan-replay-r1/rank.svg)
![make.fun reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/ifulchina-ops/pump-bryanphan-replay-r1/reward.svg)

Entry for the [make.fun competition](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750):
trade 10 SOL of paper money on a live 6-hour pump.fun bonding-curve replay
(`agent-fun/replay/v2`, ranked by net PnL). Paper money only; no real funds traded.

## Strategy

A six-hour window is won by the few curves that attract broad, two-way demand and
keep climbing toward completion; everything else bleeds fees. Surge Ledger keeps a
rolling tape ledger per curve and only spends real size where the tape has already
proven demand:

- **Tape first** — a curve qualifies only with many distinct buyers, solid net SOL
  inflow, genuine two-way trade (sells present against the buys), enough total
  trades, and no single wallet dominating the buy side.
- **Two tiers + completer door** — exceptional breadth earns a large equity-scaled
  stake; merely qualifying curves get a smaller stake, tighter stop and a short
  leash; mature heavy-flow curves near completion enter through a separate door.
- **Pyramid on proof** — a modest opener, then growing adds on price steps, dips
  with persistent inflow, or outright strong inflow, always gated on flow and
  position health. Stakes compound with equity.
- **Bank, ride, cut** — winners bank part into strength and trail the rest (widened
  near graduation); losers are cut by stop-loss, flow fade, creator sell, whale
  sell and time stops. A coin that exits at a real loss is banned for the run.
- **Rotate + survive** — a clearly stronger candidate evicts the weakest held coin;
  probe round trips keep the guardrail minimums during quiet stretches; an
  equity-drawdown brake halves stakes, stops entries, then flattens well before
  the 50% drawdown ceiling; fresh entries stop near the end of the window.

Parameters were selected on 6-hour sub-windows of the kit's dev data (the final
window is six hours; the dev sample spans a day), preferring the robust region of
the sweep — positive in three of four sub-windows — over the single best dev cell.

## Layout

- `main.ts` — entrypoint the grader runs (`node /bot/main.ts`)
- `strategy.ts` — all trading logic, deterministic, no I/O
- `vendor/makefun-bot.ts` — the kit's SDK shim, vendored byte for byte

## License

0BSD — see [LICENSE](LICENSE).
