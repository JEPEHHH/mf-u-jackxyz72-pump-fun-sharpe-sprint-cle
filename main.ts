// Root entrypoint for the Pump.fun Sharpe Sprint paper-trading bot (agent-fun/replay/v2).
// Deterministic execution: speaks NDJSON replies on stdout; diagnostics only on stderr.

import { runReplay, type ReplayContext, type ReplayHandlers } from './protocol.ts';
import { createSharpeStrategy, DEFAULT_CONFIG, type StrategyConfig } from './strategy.ts';

function buildReplayBot(config: StrategyConfig): ReplayHandlers {
  const strategy = createSharpeStrategy(config);
  let batchCount = 0;

  return {
    onHello(ctx: ReplayContext): void {
      strategy.onHello?.(ctx);
    },
    onBatch(ctx, batch) {
      batchCount += 1;
      return strategy.onBatch(ctx, batch);
    },
    onDone(ctx, done): void {
      strategy.onDone?.(ctx, done);
      if (done.reason !== 'end_of_data') {
        console.error(`replay terminated early: reason=${done.reason} batches=${batchCount}`);
      }
    },
  };
}

async function run(): Promise<void> {
  const bot = buildReplayBot(DEFAULT_CONFIG);
  await runReplay(bot);
}

run().catch((err: unknown) => {
  const msg = err instanceof Error ? err.message : String(err);
  console.error(`fatal replay error: ${msg}`);
  process.exitCode = 1;
});
