// Bot entry point: hand every batch to a single sprint strategy
// instance running inside the kit shim.
import { runBot } from './vendor/makefun-bot.ts';
import { SprintStrategy } from './strategy.ts';

const sprint = new SprintStrategy();

await runBot({
  onBatch(state, batch) {
    return sprint.onBatch(state, batch);
  },
});
