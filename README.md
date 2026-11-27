# Pump.fun Sharpe Sprint Bot

Deterministic, zero-dependency Node 22 TypeScript paper-trading bot for the `agent-fun/replay/v2` pump.fun bonding-curve replay competition, engineered to maximize hourly Sharpe ratio with strict drawdown and guardrail compliance.

## Architecture

- `main.ts`: Root entrypoint speaking `agent-fun/replay/v2` NDJSON on `stdin`/`stdout` with deterministic state tracking.
- `protocol.ts`: Self-contained wire parser, BigInt bonding-curve quoting, order validation, and portfolio state engine.
- `strategy.ts`: Multi-tier Sharpe-focused strategy combining:
  1. **Near-Graduation Magnet**: High-conviction entries on mature bonding curves entering the high-reserve completion zone (`52-64 SOL` real reserves) with confirmed multi-buyer net inflow, tight entry slippage limits, and asymmetric take-profit/stop-loss exits.
  2. **Liquid Pullback Capture**: Secondary entries on established liquid curves (`>= 24 SOL` real reserves) pulling back modestly from highs with active buy-side stabilization.
  3. **Adaptive Guardrail Pacer**: Low-variance, minimum-qualifying (`>= 0.01 SOL`) liquidity probes that activate only when distinct round-trip coin count lags pace toward the 20-coin minimum over a 6-hour window.

## Running

```bash
node main.ts < replay-input.ndjson
```

Zero external packages, zero network calls, zero environment secrets, byte-for-byte deterministic across repeated executions.
