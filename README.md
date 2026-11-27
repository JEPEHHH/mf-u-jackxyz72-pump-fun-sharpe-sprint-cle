# Pump.fun Sharpe Sprint Bot

Deterministic, offline, zero-dependency TypeScript paper-trading bot for the `agent-fun/replay/v2` harness on Node 22.

## Architecture

- [`main.ts`](main.ts): Node 22 entrypoint reading `agent-fun/replay/v2` JSON lines from `stdin` and emitting deterministic order replies to `stdout`.
- [`protocol.ts`](protocol.ts): Minimal wire protocol runtime and `ReplayState` tracker (bonding-curve reserves, holdings, pending orders, fee accounting, and batch caps).
- [`strategy.ts`](strategy.ts): Two-tier hourly-Sharpe strategy:
  1. **Mature Shakeout-Revival Alpha**: Identifies mature, widely held bonding curves (`>= 80` active holders, age `>= 200` slots) with live multi-buyer demand (`>= 12` distinct recent buyers) experiencing second-wave revivals after an initial drawdown from all-time high. Uses conviction-tiered sizing, realized hourly-PnL variance smoothing, and asymmetric exits (52% take-profit, 22%/14% trailing profit lock, 35% catastrophe stop, and 260-slot time stop).
  2. **Guardrail Pacing**: Smoothly reaches 24 distinct qualifying round-trip mints (`>= 0.01 SOL` buy spend each) within 4.5 hours using small, liquid participation trades, ensuring compliance with the 20-coin guardrail in any 6-hour replay window and deactivating once satisfied.

## Local Verification

```bash
node ../u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532-kit/cli/makefun.mjs grade-local \
  --kit ../u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532-kit \
  --bot . --driver process
```

## License

MIT — see [`LICENSE`](LICENSE).
