// Surge Ledger — a pump.fun paper-trading bot for the agent-fun/replay/v2 harness.
// The grader runs `node /bot/main.ts`; all trading logic lives in strategy.ts and the
// wire protocol is handled by the kit's SDK shim, vendored byte for byte under vendor/.
//
// Parameters were selected on 6-hour sub-windows of the kit's dev data (the final
// window is six hours; the dev sample spans a day), preferring the robust region of
// the sweep over the single best dev cell. See strategy.ts for the full thesis.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
