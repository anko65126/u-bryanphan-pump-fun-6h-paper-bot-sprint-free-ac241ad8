// Pump.fun 6H Paper Bot Sprint entry.
//
// The grader runs `node main.ts`; the strategy lives in strategy.ts and
// the protocol shim in vendor/makefun-bot.ts (the kit's TypeScript SDK,
// vendored unchanged).

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
