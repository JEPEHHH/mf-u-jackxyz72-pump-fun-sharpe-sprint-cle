// Entrypoint for Pump.fun Sharpe Sprint (agent-fun/replay/v2 on Node 22).
// Runs offline and deterministically over stdin/stdout JSON lines.

import { runReplayBot, type ReplayStrategy } from './protocol.ts';
import { createSharpeStrategy, DEFAULT_CONFIG, type StrategyConfig } from './strategy.ts';

function createConfiguredBot(config: StrategyConfig = DEFAULT_CONFIG): ReplayStrategy {
  return createSharpeStrategy(config);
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
