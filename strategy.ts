// Hourly-Sharpe pump.fun bonding-curve strategy:
// 1. Primary Alpha (Graduation Magnet): targets mature curves crossing into the 52-64 SOL
//    real-reserve completion zone with healthy multi-buyer net inflow and anti-spike filtering,
//    using tight entry slippage limits, asymmetric TP/SL, and a profit-lock floor.
// 2. Adaptive Guardrail Pacer: ensures >= 20 distinct qualifying (>= 0.01 SOL) round-trip mints
//    within any 6-hour window using minimal-size, high-liquidity calm probes with tiny variance.
//
// Strictly deterministic: pure function of harness batches, no clock, no randomness, no env.

import {
  LAMPORTS_PER_SOL,
  type BatchMsg,
  type DraftOrder,
  type ReplayContext,
  type ReplayHandlers,
} from './protocol.ts';

export type PositionTier = 'magnet' | 'pacer';

export interface StrategyConfig {
  // Primary alpha: Near-graduation bonding-curve magnet
  magnetMinRqSol: number;
  magnetMaxRqSol: number;
  magnetMinAgeSlots: number;
  magnetFlowWindowSlots: number;
  magnetMinRecentBuyers: number;
  magnetMaxSingleBuyerShare: number;
  magnetMaxWindowNetSol: number;
  magnetStakeLamports: bigint;
  magnetSlipBps: number;
  magnetTpBps: number;
  magnetSlBps: number;
  magnetProfitLockArmBps: number;
  magnetProfitLockFloorBps: number;
  magnetMaxHoldSlots: number;

  // Adaptive guardrail pacer (>= 20 distinct qualifying mints per 6h)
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

  // Risk & drawdown throttling
  qualifyingBuyFloorLamports: bigint;
  capSafetyPct: bigint;
  maxExposureLamports: bigint;
  drawdownThrottleBps: number;
}

export const DEFAULT_CONFIG: StrategyConfig = {
  magnetMinRqSol: 52,
  magnetMaxRqSol: 64,
  magnetMinAgeSlots: 90,
  magnetFlowWindowSlots: 30,
  magnetMinRecentBuyers: 2,
  magnetMaxSingleBuyerShare: 0.72,
  magnetMaxWindowNetSol: 28,
  magnetStakeLamports: 400_000_000n,
  magnetSlipBps: 300,
  magnetTpBps: 3000,
  magnetSlBps: 1000,
  magnetProfitLockArmBps: 1600,
  magnetProfitLockFloorBps: 300,
  magnetMaxHoldSlots: 200,

  guardrailTargetCoins: 24,
  guardrailWindowSecs: 21_600,
  guardrailWarmupSecs: 600,
  guardrailBuyLamports: 10_600_000n,
  guardrailMinRqSol: 16,
  guardrailMaxRqSol: 50,
  guardrailMinAgeSlots: 120,
  guardrailSlipBps: 100,
  guardrailMaxHoldSlots: 10,
  guardrailTpBps: 600,
  guardrailSlBps: 500,

  qualifyingBuyFloorLamports: 10_000_000n,
  capSafetyPct: 96n,
  maxExposureLamports: 2_000_000_000n,
  drawdownThrottleBps: 400,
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
  recent: TapeTick[];
  attemptedAlpha: boolean;
  attemptedPacer: boolean;
}

interface ActivePositionMeta {
  tier: PositionTier;
  openedSlot: number;
  tpBps: number;
  slBps: number;
  profitLockArmBps: number;
  profitLockFloorBps: number;
  maxHoldSlots: number;
  peakPnlBps: number;
  exiting: boolean;
  filledBuyLamports: bigint;
}

interface FlowSnapshot {
  buySol: number;
  sellSol: number;
  netSol: number;
  buyers: number;
  maxBuyerShare: number;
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
  const perBuyer = new Map<string, number>();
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
      perBuyer.set(t.user, (perBuyer.get(t.user) ?? 0) + t.sol);
    } else {
      sellSol += t.sol;
    }
  }

  let topBuyer = 0;
  for (const vol of perBuyer.values()) {
    if (vol > topBuyer) topBuyer = vol;
  }

  return {
    buySol,
    sellSol,
    netSol: buySol - sellSol,
    buyers: perBuyer.size,
    maxBuyerShare: buySol > 0 ? topBuyer / buySol : 1,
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

  const ensureMint = (mint: string): MintState => {
    let st = mints.get(mint);
    if (st === undefined) {
      st = {
        createdSlot: null,
        creator: null,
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
        profitLockArmBps: cfg.magnetProfitLockArmBps,
        profitLockFloorBps: cfg.magnetProfitLockFloorBps,
        maxHoldSlots: cfg.magnetMaxHoldSlots,
        peakPnlBps: 0,
        exiting: false,
        filledBuyLamports,
      };
    }
    return {
      tier,
      openedSlot,
      tpBps: cfg.guardrailTpBps,
      slBps: cfg.guardrailSlBps,
      profitLockArmBps: 100_000,
      profitLockFloorBps: 0,
      maxHoldSlots: cfg.guardrailMaxHoldSlots,
      peakPnlBps: 0,
      exiting: false,
      filledBuyLamports,
    };
  };

  return {
    onHello(ctx: ReplayContext): void {
      peakEquityLamports = ctx.cashLamports;
    },

    onBatch(ctx: ReplayContext, batch: BatchMsg): DraftOrder[] {
      const now = batch.slot;

      // 1. Reconcile resolved orders and track qualifying round trips.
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

      // 2. Update mark-to-market equity peak for drawdown throttling.
      const eq = ctx.estimatedEquityLamports();
      if (eq > peakEquityLamports) peakEquityLamports = eq;
      const ddBps =
        peakEquityLamports > 0n ? Number(((peakEquityLamports - eq) * 10_000n) / peakEquityLamports) : 0;

      // 3. Ingest chain events in deterministic batch order.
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
        } else if (ev.event === 'TradeEvent') {
          const st = ensureMint(ev.mint);
          const price = marginalPrice(BigInt(ev.virtual_quote_reserves), BigInt(ev.virtual_token_reserves));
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

      // 4. Evaluate exits for held positions in deterministic sorted mint order.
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
        if (pnlBps > meta.peakPnlBps) meta.peakPnlBps = pnlBps;

        const heldSlots = now - meta.openedSlot;
        const hitTp = pnlBps >= meta.tpBps;
        const hitSl = pnlBps <= -meta.slBps;
        const hitProfitLock =
          meta.peakPnlBps >= meta.profitLockArmBps && pnlBps <= meta.profitLockFloorBps;
        const hitTime = heldSlots >= meta.maxHoldSlots;

        if (hitTp || hitSl || hitProfitLock || hitTime) {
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

      const submitBuy = (mint: string, tier: PositionTier, targetLamports: bigint, slipBps: number): boolean => {
        if (orders.length >= orderCap || openSlots <= 0) return false;
        const cap = safeBuyCap(ctx, mint);
        const amount = targetLamports < cap ? targetLamports : cap;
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

      // 5. Tier 1: Near-Graduation Magnet entries.
      const magnetStake =
        ddBps >= cfg.drawdownThrottleBps ? cfg.magnetStakeLamports / 2n : cfg.magnetStakeLamports;

      for (const mint of tradedThisSlot) {
        if (orders.length >= orderCap || openSlots <= 0) break;
        if (ctx.holdings.has(mint) || ctx.hasPendingOrder(mint)) continue;
        const curve = ctx.curves.get(mint);
        if (curve === undefined || curve.completed) continue;
        const st = mints.get(mint);
        if (st === undefined || st.createdSlot === null || st.attemptedAlpha) continue;

        const age = now - st.createdSlot;
        const rqSol = Number(curve.realQuote) / Number(LAMPORTS_PER_SOL);
        if (rqSol < cfg.magnetMinRqSol || rqSol > cfg.magnetMaxRqSol || age < cfg.magnetMinAgeSlots) continue;

        const lastTick = st.recent.length > 0 ? st.recent[st.recent.length - 1]! : null;
        if (lastTick === null || !lastTick.isBuy) continue;

        const flow = analyzeFlow(st.recent, now, cfg.magnetFlowWindowSlots);
        if (
          flow.netSol > 0 &&
          flow.netSol <= cfg.magnetMaxWindowNetSol &&
          flow.buyers >= cfg.magnetMinRecentBuyers &&
          flow.maxBuyerShare <= cfg.magnetMaxSingleBuyerShare
        ) {
          if (submitBuy(mint, 'magnet', magnetStake, cfg.magnetSlipBps)) {
            st.attemptedAlpha = true;
          }
        }
      }

      // 6. Tier 2: Adaptive Guardrail Pacer (ensures >= 20 qualifying coins per 6-hour window).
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
