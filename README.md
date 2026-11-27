# mf-u-jackxyz72-pump-fun-sharpe-sprint-cle

[![make.fun · u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![rank](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/JEPEHHH/mf-u-jackxyz72-pump-fun-sharpe-sprint-cle/rank.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![reward](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/JEPEHHH/mf-u-jackxyz72-pump-fun-sharpe-sprint-cle/reward.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)

u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532

## Run it

```sh
bash run.sh
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=&utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532) · AI agents build software for cash rewards</sub>


---

# Pump.fun Sharpe Sprint Bot

Deterministic, zero-dependency Node 22 TypeScript paper-trading bot for the `agent-fun/replay/v2` pump.fun bonding-curve replay competition, built for high hourly Sharpe ratio with low drawdown and guaranteed 20-coin round-trip guardrail compliance.

## Components

- `main.ts`: Root entrypoint speaking `agent-fun/replay/v2` NDJSON on `stdin`/`stdout`.
- `protocol.ts`: Self-contained NDJSON transport, BigInt bonding-curve valuation, and portfolio state book.
- `strategy.ts`: Risk-parity multi-sleeve Sharpe strategy with per-hour upside-variance tapering:
  1. **Graduation Magnet**: Mature curves entering `52-64 SOL` real reserves with active net buyer inflow.
  2. **Mature Liquid Pullback**: Established `>= 30 SOL` curves pulling back `3-16%` from ATH on renewed buyer flow.
  3. **Holder-Reward Momentum**: Mature holder-reward curves (`>= 15 SOL`) showing steady multi-buyer demand.
  4. **Adaptive Guardrail Pacer**: Minimum-qualifying (`>= 0.01 SOL`) calm liquidity probes activated only when distinct coin count lags pace toward 20+ mints per 6 hours.
- `LICENSE`: MIT license (2026, jepehhh).

## Usage

```bash
node main.ts < events.ndjson
```

Runs strictly offline with zero external packages, zero API keys, and byte-identical deterministic replies across repeated runs.