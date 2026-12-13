# Bryanphan Pump — crowd/surge ledger

Paper-replay bot for pump.fun bonding curves (`agent-fun/replay/v2`).

It keeps a per-coin ledger of the trade tape — distinct buyers, net SOL
inflow, sell/buy balance, wallet dominance, price travel, creator and whale
activity — and only spends capital where a broad crowd is already trading:
at least 25 distinct buyers, 3 SOL net inflow, and two-way flow, before the
price has run more than 80%.

Strong tapes get a larger stake and may pyramid while inflow continues;
weak tapes get a smaller stake, a 250-second leash, and a tight stop. Coins
near graduation enter through a looser "completer" door. Exits bank 40% at
+70%, trail the rest (wider near graduation), and cut on stop loss, demand
fade, creator/whale selling, or time. Losing coins are banned permanently.
An equity drawdown brake halves sizing at 18%, stops new entries at 22%,
and flattens everything at 30%.

Run with the harness: `node main.ts` (Node strips the types; no build step).
