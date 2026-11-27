// Entrypoint for Pump.fun Sharpe Sprint (agent-fun/replay/v2 on Node 22).
// Runs offline and deterministically over stdin/stdout JSON lines.

import {
  runReplayBot,
  type BatchMessage,
  type DoneMessage,
  type OrderIntent,
  type ReplayState,
  type ReplayStrategy,
} from './protocol.ts';
import { createSharpeStrategy, DEFAULT_CONFIG, type StrategyConfig } from './strategy.ts';

function createConfiguredBot(config: StrategyConfig = DEFAULT_CONFIG): ReplayStrategy {
  const inner = createSharpeStrategy(config);
  let processedBatches = 0;

  return {
    onHello(state: ReplayState): void {
      inner.onHello?.(state);
    },
    onBatch(state: ReplayState, batch: BatchMessage): OrderIntent[] {
      processedBatches += 1;
      return inner.onBatch(state, batch);
    },
    onDone(state: ReplayState, done: DoneMessage): void {
      inner.onDone?.(state, done);
      if (done.reason !== 'end_of_data') {
        console.error(`replay aborted after ${processedBatches} batches`);
      }
    },
  };
}

async function run(): Promise<void> {
  const bot = createConfiguredBot(DEFAULT_CONFIG);
  await runReplayBot(bot);
}

run().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  console.error(`replay bot error: ${message}`);
  process.exitCode = 1;
});
