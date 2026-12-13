// Entrypoint: wire the absorption-reclaim strategy into the vendored
// replay shim. The grader runs `node main.ts`; the bot speaks
// agent-fun/replay/v2 (hello / batch / orders) on stdin/stdout.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

const engine = createStrategy();

await runBot({
  onBatch(state, batch) {
    return engine.onBatch(state, batch);
  },
});
