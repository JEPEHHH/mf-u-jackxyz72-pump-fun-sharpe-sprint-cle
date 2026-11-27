// Risk-Parity Multi-Sleeve Hourly-Sharpe Strategy for pump.fun bonding curves.
// Combines three weakly-correlated structural alpha sleeves, per-hour upside-variance
// tapering for hourly Sharpe ratio, and an adaptive 6-hour guardrail pacer:
//   1. Graduation Magnet: mature curves entering 52-64 SOL real reserves with net buyer inflow.
//   2. Mature Liquid Pullback: established >= 30 SOL curves pulling back 3-16% from ATH on buyers.
//   3. Holder-Reward Momentum: mature holder-reward curves (>= 15 SOL) showing organic buy demand.
//   4. Adaptive Guardrail Pacer: guarantees >= 20 distinct qualifying (>= 0.01 SOL) round trips
//      within any 6-hour window with minimal variance and fee drag.
//
// Strictly deterministic: pure function of harness batches (no clock, no env, no Math.random).

import {
  LAMPORTS_PER_SOL,
  type BatchMsg,
  type DraftOrder,
  type ReplayContext,
  type ReplayHandlers,
} from './protocol.ts';

export type PositionTier = 'magnet' | 'pullback' | 'reward' | 'pacer';

export interface StrategyConfig {
  // Sleeve 1: Near-graduation magnet
  magnetMinRqSol: number;
  magnetMaxRqSol: number;
  magnetMinAgeSlots: number;
  magnetFlowWindowSlots: number;
  magnetMinRecentBuyers: number;
  magnetStakeLamports: bigint;
  magnetSlipBps: number;
  magnetTpBps: number;
  magnetSlBps: number;
  magnetMaxHoldSlots: number;

  // Sleeve 2: Mature high-liquidity pullback
  pullbackMinRqSol: number;
  pullbackMaxRqSol: number;
  pullbackMinAgeSlots: number;
  pullbackMinDd: number;
  pullbackMaxDd: number;
  pullbackFlowWindowSlots: number;
  pullbackMinNetSol: number;
  pullbackMinRecentBuyers: number;
  pullbackStakeLamports: bigint;
  pullbackSlipBps: number;
  pullbackTpBps: number;
  pullbackSlBps: number;
  pullbackMaxHoldSlots: number;

  // Sleeve 3: Mature holder-reward momentum
  rewardMinRqSol: number;
  rewardMaxRqSol: number;
  rewardMinAgeSlots: number;
  rewardFlowWindowSlots: number;
  rewardMinNetSol: number;
  rewardMinRecentBuyers: number;
  rewardStakeLamports: bigint;
  rewardSlipBps: number;
  rewardTpBps: number;
  rewardSlBps: number;
  rewardMaxHoldSlots: number;

  // Sleeve 4: Adaptive guardrail pacer (>= 20 qualifying coins per 6h)
  guardrailTargetCoins: number;
  guardrailWindowSecs: number;
  guardrailWarmupSecs: number;
  guardrailBuyLamports: bigint;
  guardrailMinRqSol: number;
  guardrailMaxRqSol: number;
  guardrailMinAgeSlots: number;
  guardrailSlipBps: number;
  guardrailMaxHoldSlots: number;
  guardrailTpBps: number;
  guardrailSlBps: number;

  // Portfolio-level risk & hourly Sharpe variance smoothing
  qualifyingBuyFloorLamports: bigint;
  capSafetyPct: bigint;
  maxExposureLamports: bigint;
  drawdownThrottleBps: number;
  hourlyGainSoftCapLamports: bigint;
  hourlyGainTaperPct: bigint;
}

export const DEFAULT_CONFIG: StrategyConfig = {
  magnetMinRqSol: 52,
  magnetMaxRqSol: 64,
  magnetMinAgeSlots: 90,
  magnetFlowWindowSlots: 30,
  magnetMinRecentBuyers: 2,
  magnetStakeLamports: 350_000_000n,
  magnetSlipBps: 350,
  magnetTpBps: 3000,
  magnetSlBps: 1000,
  magnetMaxHoldSlots: 220,

  pullbackMinRqSol: 30,
  pullbackMaxRqSol: 51.9,
  pullbackMinAgeSlots: 600,
  pullbackMinDd: 0.03,
  pullbackMaxDd: 0.16,
  pullbackFlowWindowSlots: 25,
  pullbackMinNetSol: 0.2,
  pullbackMinRecentBuyers: 2,
  pullbackStakeLamports: 240_000_000n,
  pullbackSlipBps: 250,
  pullbackTpBps: 2800,
  pullbackSlBps: 1000,
  pullbackMaxHoldSlots: 450,

  rewardMinRqSol: 15,
  rewardMaxRqSol: 51.9,
  rewardMinAgeSlots: 300,
  rewardFlowWindowSlots: 30,
  rewardMinNetSol: 0.3,
  rewardMinRecentBuyers: 2,
  rewardStakeLamports: 150_000_000n,
  rewardSlipBps: 300,
  rewardTpBps: 3500,
  rewardSlBps: 1200,
  rewardMaxHoldSlots: 600,

  guardrailTargetCoins: 24,
  guardrailWindowSecs: 21_600,
  guardrailWarmupSecs: 600,
  guardrailBuyLamports: 10_600_000n,
  guardrailMinRqSol: 16,
  guardrailMaxRqSol: 50,
  guardrailMinAgeSlots: 120,
  guardrailSlipBps: 150,
  guardrailMaxHoldSlots: 10,
  guardrailTpBps: 600,
  guardrailSlBps: 500,

  qualifyingBuyFloorLamports: 10_000_000n,
  capSafetyPct: 96n,
  maxExposureLamports: 2_200_000_000n,
  drawdownThrottleBps: 500,
  hourlyGainSoftCapLamports: 55_000_000n,
  hourlyGainTaperPct: 35n,
};

interface TapeTick {
  slot: number;
  isBuy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface MintState {
  createdSlot: number | null;
  creator: string | null;
  isHolderReward: boolean;
  peakPrice: number;
  recent: TapeTick[];
  attemptedAlpha: boolean;
  attemptedPacer: boolean;
}

interface ActivePositionMeta {
  tier: PositionTier;
  openedSlot: number;
  tpBps: number;
  slBps: number;
  maxHoldSlots: number;
  exiting: boolean;
  filledBuyLamports: bigint;
}

interface FlowSnapshot {
  netSol: number;
  buyers: number;
  priceSwing: number;
}

function marginalPrice(vq: bigint, vt: bigint): number {
  if (vt <= 0n) return 0;
  return Number(vq) / Number(vt);
}

function analyzeFlow(ticks: readonly TapeTick[], nowSlot: number, windowSlots: number): FlowSnapshot {
  let buySol = 0;
  let sellSol = 0;
  let loP = Infinity;
  let hiP = 0;
  const buyerSet = new Set<string>();
  const cutoff = nowSlot - windowSlots;

  for (let i = ticks.length - 1; i >= 0; i--) {
    const t = ticks[i]!;
    if (t.slot < cutoff) break;
    if (t.price > 0) {
      if (t.price < loP) loP = t.price;
      if (t.price > hiP) hiP = t.price;
    }
    if (t.isBuy) {
      buySol += t.sol;
      buyerSet.add(t.user);
    } else {
      sellSol += t.sol;
    }
  }

  return {
    netSol: buySol - sellSol,
    buyers: buyerSet.size,
    priceSwing: loP < Infinity && loP > 0 ? (hiP - loP) / loP : 0,
  };
}

export function createSharpeStrategy(cfg: StrategyConfig = DEFAULT_CONFIG): ReplayHandlers {
  const mints = new Map<string, MintState>();
  const active = new Map<string, ActivePositionMeta>();
  const pendingTier = new Map<string, PositionTier>();
  const qualifiedCompletedMints = new Set<string>();

  let firstBlockTime: number | null = null;
  let latestBlockTime: number | null = null;
  let peakEquityLamports = 0n;
  let currentHourBucket = -1;
  let hourStartEquityLamports = 0n;

  const ensureMint = (mint: string): MintState => {
    let st = mints.get(mint);
    if (st === undefined) {
      st = {
        createdSlot: null,
        creator: null,
        isHolderReward: false,
        peakPrice: 0,
        recent: [],
        attemptedAlpha: false,
        attemptedPacer: false,
      };
      mints.set(mint, st);
    }
    return st;
  };

  const safeBuyCap = (ctx: ReplayContext, mint: string): bigint => {
    return (ctx.maxBuyLamports(mint) * cfg.capSafetyPct) / 100n;
  };

  const totalExposureLamports = (ctx: ReplayContext): bigint => {
    let total = 0n;
    for (const h of ctx.holdings.values()) total += h.costLamports;
    for (const p of ctx.pending.values()) {
      if (p.order.side === 'buy') total += BigInt(p.order.quote_lamports);
    }
    return total;
  };

  const activeQualifyingCount = (ctx: ReplayContext): number => {
    let count = 0;
    for (const [mint, meta] of active) {
      if (qualifiedCompletedMints.has(mint)) continue;
      if (meta.filledBuyLamports >= cfg.qualifyingBuyFloorLamports && ctx.holdings.has(mint)) {
        count += 1;
      }
    }
    for (const p of ctx.pending.values()) {
      if (p.order.side === 'buy' && !qualifiedCompletedMints.has(p.order.mint) && !active.has(p.order.mint)) {
        if (BigInt(p.order.quote_lamports) >= cfg.qualifyingBuyFloorLamports) {
          count += 1;
        }
      }
    }
    return count;
  };

  const requiredPaceCoins = (): number => {
    if (firstBlockTime === null || latestBlockTime === null) return 0;
    const elapsed = Math.max(0, latestBlockTime - firstBlockTime);
    if (elapsed < cfg.guardrailWarmupSecs) return 0;
    const frac = Math.min(1, elapsed / cfg.guardrailWindowSecs);
    return Math.ceil(frac * cfg.guardrailTargetCoins);
  };

  const makeMeta = (tier: PositionTier, openedSlot: number, filledBuyLamports: bigint): ActivePositionMeta => {
    if (tier === 'magnet') {
      return {
        tier,
        openedSlot,
        tpBps: cfg.magnetTpBps,
        slBps: cfg.magnetSlBps,
        maxHoldSlots: cfg.magnetMaxHoldSlots,
        exiting: false,
        filledBuyLamports,
      };
    }
    if (tier === 'pullback') {
      return {
        tier,
        openedSlot,
        tpBps: cfg.pullbackTpBps,
        slBps: cfg.pullbackSlBps,
        maxHoldSlots: cfg.pullbackMaxHoldSlots,
        exiting: false,
        filledBuyLamports,
      };
    }
    if (tier === 'reward') {
      return {
        tier,
        openedSlot,
        tpBps: cfg.rewardTpBps,
        slBps: cfg.rewardSlBps,
        maxHoldSlots: cfg.rewardMaxHoldSlots,
        exiting: false,
        filledBuyLamports,
      };
    }
    return {
      tier,
      openedSlot,
      tpBps: cfg.guardrailTpBps,
      slBps: cfg.guardrailSlBps,
      maxHoldSlots: cfg.guardrailMaxHoldSlots,
      exiting: false,
      filledBuyLamports,
    };
  };

  return {
    onHello(ctx: ReplayContext): void {
      peakEquityLamports = ctx.cashLamports;
      hourStartEquityLamports = ctx.cashLamports;
    },

    onBatch(ctx: ReplayContext, batch: BatchMsg): DraftOrder[] {
      const now = batch.slot;

      // 1. Reconcile fills and maintain round-trip guardrail counters.
      for (const f of batch.fills) {
        if (f.side === 'buy') {
          const tier = pendingTier.get(f.client_id) ?? 'pacer';
          pendingTier.delete(f.client_id);
          if (f.status === 'filled') {
            const paid = BigInt(f.quote_lamports);
            const existing = active.get(f.mint);
            if (existing !== undefined) {
              existing.filledBuyLamports += paid;
            } else {
              active.set(f.mint, makeMeta(tier, f.slot, paid));
            }
          } else if (f.status === 'rejected' && f.reason === 'max_slippage') {
            const st = mints.get(f.mint);
            if (st !== undefined && tier !== 'pacer') {
              st.attemptedAlpha = false;
            }
          }
        } else {
          const meta = active.get(f.mint);
          if (meta !== undefined) {
            meta.exiting = false;
            if (!ctx.holdings.has(f.mint)) {
              if (meta.filledBuyLamports >= cfg.qualifyingBuyFloorLamports) {
                qualifiedCompletedMints.add(f.mint);
              }
              active.delete(f.mint);
            }
          }
        }
      }

      for (const mint of [...active.keys()]) {
        if (!ctx.holdings.has(mint)) {
          const meta = active.get(mint)!;
          if (meta.filledBuyLamports >= cfg.qualifyingBuyFloorLamports) {
            qualifiedCompletedMints.add(mint);
          }
          active.delete(mint);
        }
      }

      // 2. Track mark-to-market peak equity and hourly gain for Sharpe variance smoothing.
      const eq = ctx.estimatedEquityLamports();
      if (eq > peakEquityLamports) peakEquityLamports = eq;
      const ddBps =
        peakEquityLamports > 0n ? Number(((peakEquityLamports - eq) * 10_000n) / peakEquityLamports) : 0;
      const hourBucket =
        firstBlockTime !== null && latestBlockTime !== null
          ? Math.floor(Math.max(0, latestBlockTime - firstBlockTime) / 3600)
          : 0;
      if (hourBucket > currentHourBucket) {
        currentHourBucket = hourBucket;
        hourStartEquityLamports = eq;
      }
      const hourGainLamports = eq - hourStartEquityLamports;
      let sizePct = 100n;
      if (ddBps >= cfg.drawdownThrottleBps) {
        sizePct = 50n;
      } else if (hourGainLamports >= cfg.hourlyGainSoftCapLamports) {
        sizePct = cfg.hourlyGainTaperPct;
      }

      // 3. Ingest batch events in canonical chain order.
      const tradedThisSlot: string[] = [];
      const tradedSet = new Set<string>();
      for (const ev of batch.events) {
        if (ev.block_time !== null) {
          if (firstBlockTime === null || ev.block_time < firstBlockTime) firstBlockTime = ev.block_time;
          if (latestBlockTime === null || ev.block_time > latestBlockTime) latestBlockTime = ev.block_time;
        }
        if (ev.event === 'CreateEvent') {
          const st = ensureMint(ev.mint);
          st.createdSlot = ev.slot;
          st.creator = ev.creator;
          st.isHolderReward = Boolean(ev.is_holder_reward);
          const p0 = marginalPrice(BigInt(ev.virtual_quote_reserves), BigInt(ev.virtual_token_reserves));
          if (p0 > st.peakPrice) st.peakPrice = p0;
        } else if (ev.event === 'TradeEvent') {
          const st = ensureMint(ev.mint);
          const price = marginalPrice(BigInt(ev.virtual_quote_reserves), BigInt(ev.virtual_token_reserves));
          if (price > st.peakPrice) st.peakPrice = price;
          st.recent.push({
            slot: ev.slot,
            isBuy: ev.is_buy,
            sol: Number(ev.sol_amount) / Number(LAMPORTS_PER_SOL),
            user: ev.user,
            price,
          });
          if (st.recent.length > 160) {
            st.recent.splice(0, st.recent.length - 120);
          }
          if (!tradedSet.has(ev.mint)) {
            tradedSet.add(ev.mint);
            tradedThisSlot.push(ev.mint);
          }
        }
      }

      const orders: DraftOrder[] = [];
      const orderCap = ctx.hello.caps.max_orders_per_batch;
      const txFee = ctx.txFeeLamports();
      let freeCash = ctx.freeCashLamports();
      let exposure = totalExposureLamports(ctx);
      let openSlots = ctx.hello.caps.max_open_positions - ctx.committedOpenCount();

      // 4. Exit management in sorted mint order.
      const heldMints = [...ctx.holdings.keys()].sort();
      for (const mint of heldMints) {
        if (orders.length >= orderCap) break;
        const holding = ctx.holdings.get(mint)!;
        const curve = ctx.curves.get(mint);
        if (curve === undefined || curve.completed) continue;
        if (ctx.hasPendingOrder(mint)) continue;

        let meta = active.get(mint);
        if (meta === undefined) {
          meta = makeMeta('pacer', now, holding.costLamports);
          active.set(mint, meta);
        }
        if (meta.exiting) continue;

        const estValue = ctx.estimateSellProceeds(mint, holding.tokens);
        const netValue = estValue > txFee ? estValue - txFee : 0n;
        const cost = holding.costLamports > 0n ? holding.costLamports : 1n;
        const pnlBps = Number(((netValue - cost) * 10_000n) / cost);
        const heldSlots = now - meta.openedSlot;

        if (pnlBps >= meta.tpBps || pnlBps <= -meta.slBps || heldSlots >= meta.maxHoldSlots) {
          if (freeCash < txFee) continue;
          orders.push({
            side: 'sell',
            mint,
            token_amount: holding.tokens,
            max_slippage_bps: 10_000,
          });
          meta.exiting = true;
          freeCash -= txFee;
        }
      }

      const submitBuy = (mint: string, tier: PositionTier, rawTarget: bigint, slipBps: number): boolean => {
        if (orders.length >= orderCap || openSlots <= 0) return false;
        const target = tier === 'pacer' ? rawTarget : (rawTarget * sizePct) / 100n;
        const cap = safeBuyCap(ctx, mint);
        const amount = target < cap ? target : cap;
        if (amount < cfg.qualifyingBuyFloorLamports) return false;
        if (freeCash < amount + txFee) return false;
        if (exposure + amount > cfg.maxExposureLamports) return false;

        const clientId = `t${tier[0]}${now}_${orders.length}`;
        pendingTier.set(clientId, tier);
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: amount,
          max_slippage_bps: slipBps,
          client_id: clientId,
        });
        freeCash -= amount + txFee;
        exposure += amount;
        openSlots -= 1;
        return true;
      };

      // 5. Evaluate the three alpha sleeves in priority order.
      for (const mint of tradedThisSlot) {
        if (orders.length >= orderCap || openSlots <= 0) break;
        if (ctx.holdings.has(mint) || ctx.hasPendingOrder(mint)) continue;
        const curve = ctx.curves.get(mint);
        if (curve === undefined || curve.completed) continue;
        const st = mints.get(mint);
        if (st === undefined || st.createdSlot === null || st.attemptedAlpha) continue;

        const age = now - st.createdSlot;
        const rqSol = Number(curve.realQuote) / Number(LAMPORTS_PER_SOL);
        const lastTick = st.recent.length > 0 ? st.recent[st.recent.length - 1]! : null;
        if (lastTick === null || !lastTick.isBuy) continue;

        // Sleeve 1: Graduation Magnet (52-64 SOL)
        if (rqSol >= cfg.magnetMinRqSol && rqSol <= cfg.magnetMaxRqSol && age >= cfg.magnetMinAgeSlots) {
          const flow = analyzeFlow(st.recent, now, cfg.magnetFlowWindowSlots);
          if (flow.netSol > 0 && flow.buyers >= cfg.magnetMinRecentBuyers) {
            if (submitBuy(mint, 'magnet', cfg.magnetStakeLamports, cfg.magnetSlipBps)) {
              st.attemptedAlpha = true;
              continue;
            }
          }
        }

        // Sleeve 2: Mature Liquid Pullback (30-51.9 SOL, age >= 600, 3-16% dip from ATH)
        if (
          rqSol >= cfg.pullbackMinRqSol &&
          rqSol <= cfg.pullbackMaxRqSol &&
          age >= cfg.pullbackMinAgeSlots &&
          st.peakPrice > 0
        ) {
          const priceNow = marginalPrice(curve.virtualQuote, curve.virtualToken);
          const dd = 1 - priceNow / st.peakPrice;
          if (dd >= cfg.pullbackMinDd && dd <= cfg.pullbackMaxDd) {
            const flow = analyzeFlow(st.recent, now, cfg.pullbackFlowWindowSlots);
            if (flow.netSol >= cfg.pullbackMinNetSol && flow.buyers >= cfg.pullbackMinRecentBuyers) {
              if (submitBuy(mint, 'pullback', cfg.pullbackStakeLamports, cfg.pullbackSlipBps)) {
                st.attemptedAlpha = true;
                continue;
              }
            }
          }
        }

        // Sleeve 3: Mature Holder-Reward Momentum (15-51.9 SOL, age >= 300)
        if (
          st.isHolderReward &&
          rqSol >= cfg.rewardMinRqSol &&
          rqSol <= cfg.rewardMaxRqSol &&
          age >= cfg.rewardMinAgeSlots
        ) {
          const flow = analyzeFlow(st.recent, now, cfg.rewardFlowWindowSlots);
          if (flow.netSol >= cfg.rewardMinNetSol && flow.buyers >= cfg.rewardMinRecentBuyers) {
            if (submitBuy(mint, 'reward', cfg.rewardStakeLamports, cfg.rewardSlipBps)) {
              st.attemptedAlpha = true;
              continue;
            }
          }
        }
      }

      // 6. Sleeve 4: Adaptive Guardrail Pacer (ensures >= 20 qualifying coins per 6-hour window).
      const due = requiredPaceCoins();
      const currentQualifying = qualifiedCompletedMints.size + activeQualifyingCount(ctx);
      const elapsedSecs =
        firstBlockTime !== null && latestBlockTime !== null ? Math.max(0, latestBlockTime - firstBlockTime) : 0;
      const urgent = elapsedSecs >= 14_400 && currentQualifying < 22;
      const reserveSlots = urgent ? 1 : 2;
      const pacerMinRq = urgent ? 4 : cfg.guardrailMinRqSol;
      const pacerMinAge = urgent ? 40 : cfg.guardrailMinAgeSlots;

      if (currentQualifying < due && openSlots >= reserveSlots) {
        for (const mint of tradedThisSlot) {
          if (orders.length >= orderCap || openSlots < reserveSlots) break;
          if (qualifiedCompletedMints.has(mint)) continue;
          if (ctx.holdings.has(mint) || ctx.hasPendingOrder(mint)) continue;
          const curve = ctx.curves.get(mint);
          if (curve === undefined || curve.completed) continue;
          const st = mints.get(mint);
          if (st === undefined || st.createdSlot === null || st.attemptedPacer || st.attemptedAlpha) continue;

          const age = now - st.createdSlot;
          const rqSol = Number(curve.realQuote) / Number(LAMPORTS_PER_SOL);
          if (rqSol < pacerMinRq || rqSol > cfg.guardrailMaxRqSol || age < pacerMinAge) continue;

          const lastTick = st.recent.length > 0 ? st.recent[st.recent.length - 1]! : null;
          if (lastTick === null || !lastTick.isBuy) continue;

          if (!urgent) {
            const calm = analyzeFlow(st.recent, now, 12);
            if (calm.priceSwing > 0.04) continue;
          }

          if (submitBuy(mint, 'pacer', cfg.guardrailBuyLamports, cfg.guardrailSlipBps)) {
            st.attemptedPacer = true;
            break;
          }
        }
      }

      return orders;
    },
  };
}
