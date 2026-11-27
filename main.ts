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
  if (config.hourlyGainTaperPct <= 0n || config.hourlyGainTaperPct > 100n) {
    throw new Error('Hourly gain taper percentage must be in (0, 100]');
  }
}

interface RuntimeMetrics {
  batches: number;
  orders: number;
  lastSlot: number;
}

function createRuntimeConfig(): Readonly<StrategyConfig> {
  const config: StrategyConfig = { ...DEFAULT_CONFIG };
  validateConfig(config);
  return Object.freeze(config);
}

function buildReplayBot(config: Readonly<StrategyConfig>): ReplayHandlers {
  const strategy = createSharpeStrategy(config);
  const metrics: RuntimeMetrics = { batches: 0, orders: 0, lastSlot: -1 };

  return {
    onHello(ctx: ReplayContext): void {
      strategy.onHello?.(ctx);
    },
    onBatch(ctx, batch) {
      metrics.batches += 1;
      metrics.lastSlot = batch.slot;
      const orders = strategy.onBatch(ctx, batch);
      metrics.orders += orders.length;
      return orders;
    },
    onDone(ctx, done): void {
      strategy.onDone?.(ctx, done);
      if (done.reason !== 'end_of_data') {
        console.error(
          `replay terminated early: reason=${done.reason} batches=${metrics.batches} orders=${metrics.orders} lastSlot=${metrics.lastSlot}`,
        );
      }
    },
  };
}

async function bootstrap(): Promise<void> {
  const config = createRuntimeConfig();
  const bot = buildReplayBot(config);
  await runReplay(bot);
}

bootstrap().catch((err: unknown) => {
  const msg = err instanceof Error ? err.message : String(err);
  console.error(`fatal replay error: ${msg}`);
  process.exitCode = 1;
});
