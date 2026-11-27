# Pump.fun Sharpe Sprint Bot

Deterministic, offline, zero-dependency TypeScript paper-trading bot for the `agent-fun/replay/v2` harness on Node 22.

## Architecture

- [`main.ts`](main.ts): Node 22 entrypoint reading `agent-fun/replay/v2` JSON lines from `stdin` and writing deterministic order replies to `stdout`.
- [`protocol.ts`](protocol.ts): Minimal wire protocol handler and `ReplayState` tracker (reserves, holdings, pending orders, fee accounting, and batch caps).
- [`strategy.ts`](strategy.ts): Two-tier hourly-Sharpe strategy:
  1. **Mature Shakeout-Revival Alpha**: Tracks per-mint active holder dispersion, all-time high drawdown, and rolling return momentum to capture second-wave revivals on mature, widely held bonding curves with bounded exposure and asymmetric take-profit / catastrophe stop / time-stop exits.
  2. **Guardrail Pacing**: Smoothly ensures at least 20 distinct qualifying round trips (`>= 0.01 SOL` buy spend each) inside any 6-hour replay window using small, liquid participation trades that deactivate once the target count is reached.

## Verification

Run the bot locally against the competition kit (offline, no dependencies):

```bash
node ../u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532-kit/cli/makefun.mjs grade-local \
  --kit ../u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532-kit \
  --bot . --driver process
```

## License

MIT — see [`LICENSE`](LICENSE).
