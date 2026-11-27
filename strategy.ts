// Multi-tier Sharpe-focused paper trading strategy for pump.fun bonding curves.
// Pure deterministic function of harness batches (no clock, no env, no Math.random).

import {
  LAMPORTS_PER_SOL,
  type BatchMsg,
  type DraftOrder,
  type ReplayContext,
  type ReplayHandlers,
} from './protocol.ts';

export type PositionTier = 'magnet' | 'pullback' | 'pacer';

export interface StrategyConfig {
  // Tier 1: Near-graduation bonding-curve magnet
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

  // Tier 2: Mature liquid pullback capture
  enablePullback: boolean;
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

  // Tier 3: Adaptive guardrail pacer (>= 20 distinct mints with >= 0.01 SOL round trips per 6h)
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

  // Global risk controls
  qualifyingBuyFloorLamports: bigint;
  minCapSafetyPct: bigint;
  maxPortfolioExposureLamports: bigint;
}

export const DEFAULT_CONFIG: StrategyConfig = {
  magnetMinRqSol: 52,
  magnetMaxRqSol: 64,
  magnetMinAgeSlots: 90,
  magnetFlowWindowSlots: 30,
  magnetMinRecentBuyers: 2,
  magnetStakeLamports: 350_000_000n,
  magnetSlipBps: 300,
  magnetTpBps: 3000,
  magnetSlBps: 1000,
  magnetMaxHoldSlots: 200,

  enablePullback: true,
  pullbackMinRqSol: 24,
  pullbackMaxRqSol: 51.9,
  pullbackMinAgeSlots: 120,
  pullbackMinDd: 0.03,
  pullbackMaxDd: 0.15,
  pullbackFlowWindowSlots: 25,
  pullbackMinNetSol: 0.2,
  pullbackMinRecentBuyers: 2,
  pullbackStakeLamports: 80_000_000n,
  pullbackSlipBps: 200,
  pullbackTpBps: 2500,
  pullbackSlBps: 1100,
  pullbackMaxHoldSlots: 350,

  guardrailTargetCoins: 24,
  guardrailWindowSecs: 21_600,
  guardrailWarmupSecs: 900,
  guardrailBuyLamports: 10_800_000n,
  guardrailMinRqSol: 8,
  guardrailMaxRqSol: 50,
  guardrailMinAgeSlots: 80,
  guardrailSlipBps: 150,
  guardrailMaxHoldSlots: 14,
  guardrailTpBps: 800,
  guardrailSlBps: 600,

  qualifyingBuyFloorLamports: 10_000_000n,
  minCapSafetyPct: 96n,
  maxPortfolioExposureLamports: 2_000_000_000n,
};

interface TapeTick {
  slot: number;
  isBuy: boolean;
  sol: number;
  user: string;
}

interface MintState {
  createdSlot: number | null;
  creator: string | null;
  peakPrice: number;
  recent: TapeTick[];
  attemptedAlpha: boolean;
  attemptedPacer: boolean;
  lastTradeSlot: number;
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

function marginalPrice(vq: bigint, vt: bigint): number {
  if (vt <= 0n) return 0;
  return Number(vq) / Number(vt);
}

function computeFlow(ticks: readonly TapeTick[], nowSlot: number, windowSlots: number): { netSol: number; buyers: number; buys: number; sells: number } {
  let buySol = 0;
  let sellSol = 0;
  let buys = 0;
  let sells = 0;
  const buyerSet = new Set<string>();
  const cutoff = nowSlot - windowSlots;
  for (let i = ticks.length - 1; i >= 0; i--) {
    const t = ticks[i]!;
    if (t.slot < cutoff) break;
    if (t.isBuy) {
      buySol += t.sol;
      buys += 1;
      buyerSet.add(t.user);
    } else {
      sellSol += t.sol;
      sells += 1;
    }
  }
  return { netSol: buySol - sellSol, buyers: buyerSet.size, buys, sells };
}

export function createSharpeStrategy(cfg: StrategyConfig = DEFAULT_CONFIG): ReplayHandlers {
  const mints = new Map<string, MintState>();
  const active = new Map<string, ActivePositionMeta>();
  const pendingTier = new Map<string, PositionTier>();
  const qualifiedCompletedMints = new Set<string>();

  let firstBlockTime: number | null = null;
  let latestBlockTime: number | null = null;

  const ensureMint = (mint: string): MintState => {
    let st = mints.get(mint);
    if (st === undefined) {
      st = {
        createdSlot: null,
        creator: null,
        peakPrice: 0,
        recent: [],
        attemptedAlpha: false,
        attemptedPacer: false,
        lastTradeSlot: -1,
      };
      mints.set(mint, st);
    }
    return st;
  };

  const safeBuyCap = (ctx: ReplayContext, mint: string): bigint => {
    return (ctx.maxBuyLamports(mint) * cfg.minCapSafetyPct) / 100n;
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

  const specForTier = (tier: PositionTier): { tpBps: number; slBps: number; maxHoldSlots: number } => {
    if (tier === 'magnet') {
      return { tpBps: cfg.magnetTpBps, slBps: cfg.magnetSlBps, maxHoldSlots: cfg.magnetMaxHoldSlots };
    }
    if (tier === 'pullback') {
      return { tpBps: cfg.pullbackTpBps, slBps: cfg.pullbackSlBps, maxHoldSlots: cfg.pullbackMaxHoldSlots };
    }
    return { tpBps: cfg.guardrailTpBps, slBps: cfg.guardrailSlBps, maxHoldSlots: cfg.guardrailMaxHoldSlots };
  };

  return {
    onBatch(ctx: ReplayContext, batch: BatchMsg): DraftOrder[] {
      const now = batch.slot;

      // 1. Reconcile fills and update round-trip qualification accounting.
      for (const f of batch.fills) {
        if (f.side === 'buy') {
          const chosenTier = pendingTier.get(f.client_id) ?? 'pullback';
          pendingTier.delete(f.client_id);
          if (f.status === 'filled') {
            const paid = BigInt(f.quote_lamports);
            const existing = active.get(f.mint);
            if (existing !== undefined) {
              existing.filledBuyLamports += paid;
            } else {
              const spec = specForTier(chosenTier);
              active.set(f.mint, {
                tier: chosenTier,
                openedSlot: f.slot,
                tpBps: spec.tpBps,
                slBps: spec.slBps,
                maxHoldSlots: spec.maxHoldSlots,
                exiting: false,
                filledBuyLamports: paid,
              });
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

      // Clean up any position closed externally without an active sell flag.
      for (const mint of [...active.keys()]) {
        if (!ctx.holdings.has(mint)) {
          const meta = active.get(mint)!;
          if (meta.filledBuyLamports >= cfg.qualifyingBuyFloorLamports) {
            qualifiedCompletedMints.add(mint);
          }
          active.delete(mint);
        }
      }

      // 2. Ingest chain events in batch order.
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
          const p0 = marginalPrice(BigInt(ev.virtual_quote_reserves), BigInt(ev.virtual_token_reserves));
          if (p0 > st.peakPrice) st.peakPrice = p0;
        } else if (ev.event === 'TradeEvent') {
          const st = ensureMint(ev.mint);
          const p = marginalPrice(BigInt(ev.virtual_quote_reserves), BigInt(ev.virtual_token_reserves));
          if (p > st.peakPrice) st.peakPrice = p;
          st.lastTradeSlot = ev.slot;
          st.recent.push({
            slot: ev.slot,
            isBuy: ev.is_buy,
            sol: Number(ev.sol_amount) / Number(LAMPORTS_PER_SOL),
            user: ev.user,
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

      // 3. Evaluate exits for open holdings (deterministic lexicographical mint order).
      const heldMints = [...ctx.holdings.keys()].sort();
      for (const mint of heldMints) {
        if (orders.length >= orderCap) break;
        const holding = ctx.holdings.get(mint)!;
        const curve = ctx.curves.get(mint);
        if (curve === undefined || curve.completed) continue;
        if (ctx.hasPendingOrder(mint)) continue;

        let meta = active.get(mint);
        if (meta === undefined) {
          const spec = specForTier('pullback');
          meta = {
            tier: 'pullback',
            openedSlot: now,
            tpBps: spec.tpBps,
            slBps: spec.slBps,
            maxHoldSlots: spec.maxHoldSlots,
            exiting: false,
            filledBuyLamports: holding.costLamports,
          };
          active.set(mint, meta);
        }
        if (meta.exiting) continue;

        const estValue = ctx.estimateSellProceeds(mint, holding.tokens);
        const netValue = estValue > txFee ? estValue - txFee : 0n;
        const cost = holding.costLamports > 0n ? holding.costLamports : 1n;
        const pnlBps = Number(((netValue - cost) * 10_000n) / cost);
        const heldSlots = now - meta.openedSlot;

        const hitTp = pnlBps >= meta.tpBps;
        const hitSl = pnlBps <= -meta.slBps;
        const hitTime = heldSlots >= meta.maxHoldSlots;

        if (hitTp || hitSl || hitTime) {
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

      // 4. Evaluate Tier 1 (Near-Graduation Magnet) and Tier 2 (Mature Liquid Pullback) entries.
      const submitBuy = (mint: string, tier: PositionTier, targetLamports: bigint, slipBps: number): boolean => {
        if (orders.length >= orderCap || openSlots <= 0) return false;
        const cap = safeBuyCap(ctx, mint);
        const amount = targetLamports < cap ? targetLamports : cap;
        if (amount < cfg.qualifyingBuyFloorLamports) return false;
        if (freeCash < amount + txFee) return false;
        if (exposure + amount > cfg.maxPortfolioExposureLamports) return false;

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

        // Tier 1: Graduation Magnet
        if (rqSol >= cfg.magnetMinRqSol && rqSol <= cfg.magnetMaxRqSol && age >= cfg.magnetMinAgeSlots) {
          const flow = computeFlow(st.recent, now, cfg.magnetFlowWindowSlots);
          if (flow.netSol > 0 && flow.buyers >= cfg.magnetMinRecentBuyers) {
            if (submitBuy(mint, 'magnet', cfg.magnetStakeLamports, cfg.magnetSlipBps)) {
              st.attemptedAlpha = true;
              continue;
            }
          }
        }

        // Tier 2: Mature Liquid Pullback
        if (
          cfg.enablePullback &&
          rqSol >= cfg.pullbackMinRqSol &&
          rqSol <= cfg.pullbackMaxRqSol &&
          age >= cfg.pullbackMinAgeSlots &&
          st.peakPrice > 0
        ) {
          const priceNow = marginalPrice(curve.virtualQuote, curve.virtualToken);
          const dd = 1 - priceNow / st.peakPrice;
          if (dd >= cfg.pullbackMinDd && dd <= cfg.pullbackMaxDd) {
            const flow = computeFlow(st.recent, now, cfg.pullbackFlowWindowSlots);
            if (flow.netSol >= cfg.pullbackMinNetSol && flow.buyers >= cfg.pullbackMinRecentBuyers) {
              if (submitBuy(mint, 'pullback', cfg.pullbackStakeLamports, cfg.pullbackSlipBps)) {
                st.attemptedAlpha = true;
                continue;
              }
            }
          }
        }
      }

      // 5. Tier 3: Adaptive Guardrail Pacer (activates only if behind 6-hour 24-coin pace).
      const due = requiredPaceCoins();
      const currentQualifying = qualifiedCompletedMints.size + activeQualifyingCount(ctx);
      if (currentQualifying < due && openSlots >= 2) {
        for (const mint of tradedThisSlot) {
          if (orders.length >= orderCap || openSlots < 2) break;
          if (qualifiedCompletedMints.has(mint)) continue;
          if (ctx.holdings.has(mint) || ctx.hasPendingOrder(mint)) continue;
          const curve = ctx.curves.get(mint);
          if (curve === undefined || curve.completed) continue;
          const st = mints.get(mint);
          if (st === undefined || st.createdSlot === null || st.attemptedPacer || st.attemptedAlpha) continue;

          const age = now - st.createdSlot;
          const rqSol = Number(curve.realQuote) / Number(LAMPORTS_PER_SOL);
          if (rqSol < cfg.guardrailMinRqSol || rqSol > cfg.guardrailMaxRqSol || age < cfg.guardrailMinAgeSlots) continue;
          const lastTick = st.recent.length > 0 ? st.recent[st.recent.length - 1]! : null;
          if (lastTick === null || !lastTick.isBuy) continue;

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
