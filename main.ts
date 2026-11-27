// Root entrypoint for the Pump.fun Sharpe Sprint paper-trading bot (agent-fun/replay/v2).

import { runReplay } from './protocol.ts';
import { createSharpeStrategy, DEFAULT_CONFIG } from './strategy.ts';

async function main(): Promise<void> {
  const strategy = createSharpeStrategy(DEFAULT_CONFIG);
  await runReplay(strategy);
}

await main();
