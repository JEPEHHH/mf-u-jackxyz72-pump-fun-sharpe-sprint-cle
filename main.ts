// Entrypoint for Pump.fun Sharpe Sprint (agent-fun/replay/v2 on Node 22).
// Runs purely offline and deterministically over stdin/stdout JSON lines.

import { runReplayBot } from './protocol.ts';
import { createSharpeStrategy, DEFAULT_CONFIG } from './strategy.ts';

async function main(): Promise<void> {
  const strategy = createSharpeStrategy(DEFAULT_CONFIG);
  await runReplayBot(strategy);
}

await main();
