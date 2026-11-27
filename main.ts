// Root entrypoint for the Pump.fun Sharpe Sprint paper-trading bot (agent-fun/replay/v2).
// Deterministic execution: speaks NDJSON replies on stdout; diagnostics only on stderr.

import { runReplay, type ReplayContext, type ReplayHandlers } from './protocol.ts';
import { createSharpeStrategy, DEFAULT_CONFIG, type StrategyConfig } from './strategy.ts';

function validateConfig(config: StrategyConfig): void {
  if (config.magnetMinRqSol >= config.magnetMaxRqSol) {
    throw new Error('Invalid magnet reserve bounds');
  }
  if (config.pullbackMinRqSol >= config.pullbackMaxRqSol) {
    throw new Error('Invalid pullback reserve bounds');
  }
  if (config.rewardMinRqSol >= config.rewardMaxRqSol) {
    throw new Error('Invalid reward reserve bounds');
  }
  if (config.guardrailBuyLamports < config.qualifyingBuyFloorLamports) {
    throw new Error('Guardrail buy size must meet the round-trip floor');
  }
}

function buildReplayBot(config: StrategyConfig): ReplayHandlers {
  validateConfig(config);
  const strategy = createSharpeStrategy(config);
  let batchCount = 0;
  let orderCount = 0;

  return {
    onHello(ctx: ReplayContext): void {
      strategy.onHello?.(ctx);
    },
    onBatch(ctx, batch) {
      batchCount += 1;
      const orders = strategy.onBatch(ctx, batch);
      orderCount += orders.length;
      return orders;
    },
    onDone(ctx, done): void {
      strategy.onDone?.(ctx, done);
      if (done.reason !== 'end_of_data') {
        console.error(`replay terminated early: reason=${done.reason} batches=${batchCount} orders=${orderCount}`);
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
