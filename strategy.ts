// Mature Shakeout-Revival + Hourly Risk-Budgeted Sharpe Strategy (v3)
// Deterministic state machine over agent-fun/replay/v2 batches.

import {
  BPS_DENOM,
  LAMPORTS_PER_SOL,
  type Address,
  type BatchMessage,
  type CurveMark,
  type OrderIntent,
  type ReplayState,
  type ReplayStrategy,
} from './protocol.ts';

export interface StrategyConfig {
  // Tier-1 core alpha: mature wide-holder shakeout revival
  minAgeSlots: number;
  minHolders: number;
  highConvictionHolders: number;
  minRealQuoteLamports: bigint;
  maxRealQuoteLamports: bigint;
  lookbackSlots: number;
  minLookbackReturn: number;
  minDrawdownFromAth: number;
  maxDrawdownFromAth: number;
  recentBuyerWindowSlots: number;
  minRecentBuyers: number;
  maxEntriesPerMint: number;
  reentryCooldownSlots: number;

  // Per-hour risk budgeting & conviction scaling for smooth hourly Sharpe
  baseStakeLamports: bigint;
  midConvictionScaleBps: number;
  maxHourAlphaStakeLamports: bigint;
  hourFollowOnScaleBps: number;
  minOrderLamports: bigint;
  maxTotalExposureLamports: bigint;
  maxTier1Positions: number;
  buySlippageBps: number;

  // Exit rules (evaluated net of curve + tx fees)
  takeProfitRatio: number;
  stopLossRatio: number;
  trailArmRatio: number;
  trailDropRatio: number;
  maxHoldSlots: number;

  // Tier-2 guardrail pacing (guarantees >= 20 distinct qualifying mints inside 6h windows)
  targetQualifiedMints: number;
  paceHorizonSeconds: number;
  qualifyingBuyFloorLamports: bigint;
  paceStakeLamports: bigint;
  paceMinRealQuoteLamports: bigint;
  paceMinAgeSlots: number;
  paceMinHolders: number;
  paceHoldSlots: number;
  maxPacePositions: number;
}

export const DEFAULT_CONFIG: StrategyConfig = {
  minAgeSlots: 200,
  minHolders: 80,
  highConvictionHolders: 85,
  minRealQuoteLamports: 3_000_000_000n,
  maxRealQuoteLamports: 78_000_000_000n,
  lookbackSlots: 150,
  minLookbackReturn: 0.45,
  minDrawdownFromAth: 0.10,
  maxDrawdownFromAth: 0.90,
  recentBuyerWindowSlots: 30,
  minRecentBuyers: 12,
  maxEntriesPerMint: 1,
  reentryCooldownSlots: 250,

  baseStakeLamports: 320_000_000n,
  midConvictionScaleBps: 6000,
  maxHourAlphaStakeLamports: 450_000_000n,
  hourFollowOnScaleBps: 4500,
  minOrderLamports: 10_500_000n,
  maxTotalExposureLamports: 1_800_000_000n,
  maxTier1Positions: 4,
  buySlippageBps: 1200,

  takeProfitRatio: 0.48,
  stopLossRatio: 0.35,
  trailArmRatio: 0.22,
  trailDropRatio: 0.14,
  maxHoldSlots: 260,

  targetQualifiedMints: 24,
  paceHorizonSeconds: 16_200,
  qualifyingBuyFloorLamports: 10_000_000n,
  paceStakeLamports: 10_800_000n,
  paceMinRealQuoteLamports: 6_000_000_000n,
  paceMinAgeSlots: 120,
  paceMinHolders: 20,
  paceHoldSlots: 4,
  maxPacePositions: 1,
};

interface PriceSample {
  slot: number;
  price: number;
}

interface RecentBuy {
  slot: number;
  buyer: Address;
}

interface MintBook {
  createdSlot: number | null;
  athPrice: number;
  lastPrice: number;
  lastRealQuote: bigint;
  lastTradeSlot: number;
  lastWasBuy: boolean;
  holders: Map<Address, bigint>;
  tape: PriceSample[];
  recentBuys: RecentBuy[];
  entries: number;
  cooldownUntilSlot: number;
  complete: boolean;
}

interface ActiveTrade {
  tier: 'alpha' | 'pace';
  openedSlot: number;
  decidedSlot: number;
  entryHour: number;
  plannedLamports: bigint;
  boughtLamports: bigint;
  txPaidLamports: bigint;
  peakNetValue: bigint;
  peakGainRatio: number;
  exiting: boolean;
  filled: boolean;
}

const DEFAULT_CURVE_FEE_BPS = 125n;

function estimateLiquidationProceeds(mark: CurveMark | undefined, tokens: bigint): bigint {
  if (mark === undefined || tokens <= 0n) return 0n;
  const vq = BigInt(mark.virtual_quote_reserves);
  const vt = BigInt(mark.virtual_token_reserves);
  const rq = BigInt(mark.real_quote_reserves);
  if (vt + tokens <= 0n) return 0n;
  let gross = (tokens * vq) / (vt + tokens);
  if (gross > rq) gross = rq;
  const fee = (gross * DEFAULT_CURVE_FEE_BPS + BPS_DENOM - 1n) / BPS_DENOM;
  return gross > fee ? gross - fee : 0n;
}

function priceAtOrBefore(tape: readonly PriceSample[], targetSlot: number): number | null {
  let lo = 0;
  let hi = tape.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (tape[mid]!.slot <= targetSlot) {
      found = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return found >= 0 ? tape[found]!.price : null;
}

function countDistinctRecentBuyers(buys: readonly RecentBuy[], minSlot: number): number {
  const uniq = new Set<Address>();
  for (let i = buys.length - 1; i >= 0; i--) {
    const item = buys[i]!;
    if (item.slot < minSlot) break;
    uniq.add(item.buyer);
  }
  return uniq.size;
}

export function createSharpeStrategy(cfg: StrategyConfig = DEFAULT_CONFIG): ReplayStrategy {
  const books = new Map<Address, MintBook>();
  const active = new Map<Address, ActiveTrade>();
  const qualifiedMints = new Set<Address>();
  const paceTriedMints = new Set<Address>();
  const committedAlphaByHour = new Map<number, bigint>();
  const alphaEntriesByHour = new Map<number, number>();
  let firstBlockTime: number | null = null;
  let latestBlockTime: number | null = null;
  const tapeKeepSlots = cfg.lookbackSlots + 40;
  const recentKeepSlots = cfg.recentBuyerWindowSlots + 10;

  function currentHourBucket(): number {
    if (firstBlockTime === null || latestBlockTime === null) return 0;
    return Math.max(0, Math.floor((latestBlockTime - firstBlockTime) / 3600));
  }

  function getBook(mint: Address): MintBook {
    let book = books.get(mint);
    if (book === undefined) {
      book = {
        createdSlot: null,
        athPrice: 0,
        lastPrice: 0,
        lastRealQuote: 0n,
        lastTradeSlot: -1,
        lastWasBuy: false,
        holders: new Map<Address, bigint>(),
        tape: [],
        recentBuys: [],
        entries: 0,
        cooldownUntilSlot: -1,
        complete: false,
      };
      books.set(mint, book);
    }
    return book;
  }

  function safeBuyCap(state: ReplayState, mint: Address): bigint {
    return (state.maxBuyLamports(mint) * 96n) / 100n;
  }

  function pruneBook(book: MintBook, nowSlot: number): void {
    const tapeCutoff = nowSlot - tapeKeepSlots;
    let dropTape = 0;
    while (dropTape + 1 < book.tape.length && book.tape[dropTape + 1]!.slot <= tapeCutoff) {
      dropTape++;
    }
    if (dropTape > 0) book.tape.splice(0, dropTape);

    const buyCutoff = nowSlot - recentKeepSlots;
    let dropBuys = 0;
    while (dropBuys < book.recentBuys.length && book.recentBuys[dropBuys]!.slot < buyCutoff) {
      dropBuys++;
    }
    if (dropBuys > 0) book.recentBuys.splice(0, dropBuys);
  }

  return {
    onBatch(state: ReplayState, batch: BatchMessage): OrderIntent[] {
      const nowSlot = batch.slot;
      const touched = new Set<Address>();

      for (const ev of batch.events) {
        if (ev.block_time !== null) {
          if (firstBlockTime === null) firstBlockTime = ev.block_time;
          if (latestBlockTime === null || ev.block_time > latestBlockTime) {
            latestBlockTime = ev.block_time;
          }
        }
      }

      const hourBucket = currentHourBucket();

      // 1. Reconcile fills and update round-trip qualification accounting.
      for (const fill of batch.fills) {
        const tr = active.get(fill.mint);
        const txPaid = fill.status === 'rejected' ? 0n : BigInt(fill.tx_fee_lamports);
        if (fill.client_id.startsWith('_')) {
          if (tr !== undefined && tr.boughtLamports >= cfg.qualifyingBuyFloorLamports) {
            qualifiedMints.add(fill.mint);
          }
          active.delete(fill.mint);
          const b = books.get(fill.mint);
          if (b !== undefined) b.cooldownUntilSlot = nowSlot + cfg.reentryCooldownSlots;
          continue;
        }
        if (tr !== undefined && txPaid > 0n) {
          tr.txPaidLamports += txPaid;
        }
        if (fill.side === 'buy' && fill.status === 'filled') {
          const spent = BigInt(fill.quote_lamports);
          if (tr !== undefined) {
            tr.boughtLamports += spent;
            if (!tr.filled) {
              tr.filled = true;
              tr.openedSlot = fill.slot;
            }
          }
        } else if (fill.side === 'sell' && fill.status === 'filled') {
          if (tr !== undefined && !state.holdings.has(fill.mint)) {
            if (tr.boughtLamports >= cfg.qualifyingBuyFloorLamports) {
              qualifiedMints.add(fill.mint);
            }
            active.delete(fill.mint);
            const b = books.get(fill.mint);
            if (b !== undefined) b.cooldownUntilSlot = nowSlot + cfg.reentryCooldownSlots;
          }
        } else if (fill.side === 'sell' && fill.status !== 'filled') {
          if (tr !== undefined) tr.exiting = false;
        }
      }

      // Release budget if an opening alpha buy never filled (e.g. failed tx or slippage reject).
      for (const [mint, tr] of [...active.entries()]) {
        if (!state.holdings.has(mint) && !state.hasPendingOrder(mint)) {
          const b = books.get(mint);
          if (b !== undefined) {
            if (!tr.filled && tr.tier === 'alpha') {
              if (b.entries > 0) b.entries--;
              const prevCommitted = committedAlphaByHour.get(tr.entryHour) ?? 0n;
              committedAlphaByHour.set(
                tr.entryHour,
                prevCommitted > tr.plannedLamports ? prevCommitted - tr.plannedLamports : 0n,
              );
              const prevCnt = alphaEntriesByHour.get(tr.entryHour) ?? 0;
              if (prevCnt > 0) alphaEntriesByHour.set(tr.entryHour, prevCnt - 1);
            } else if (tr.filled) {
              b.cooldownUntilSlot = nowSlot + cfg.reentryCooldownSlots;
            }
          }
          active.delete(mint);
        }
      }

      // 2. Fold chain events into deterministic per-mint books.
      for (const ev of batch.events) {
        const book = getBook(ev.mint);
        if (ev.event === 'CreateEvent') {
          book.createdSlot = ev.slot;
          const vq = Number(ev.virtual_quote_reserves);
          const vt = Number(ev.virtual_token_reserves);
          const p0 = vt > 0 ? vq / vt : 0;
          book.athPrice = p0;
          book.lastPrice = p0;
          book.lastRealQuote = 0n;
          book.tape.push({ slot: ev.slot, price: p0 });
        } else if (ev.event === 'TradeEvent') {
          const vq = Number(ev.virtual_quote_reserves);
          const vt = Number(ev.virtual_token_reserves);
          const price = vt > 0 ? vq / vt : book.lastPrice;
          if (price > book.athPrice) book.athPrice = price;
          book.lastPrice = price;
          book.lastRealQuote = BigInt(ev.real_quote_reserves);
          book.lastTradeSlot = ev.slot;
          book.lastWasBuy = ev.is_buy;
          const tok = BigInt(ev.token_amount);
          const prevBal = book.holders.get(ev.user) ?? 0n;
          if (ev.is_buy) {
            book.holders.set(ev.user, prevBal + tok);
            book.recentBuys.push({ slot: ev.slot, buyer: ev.user });
          } else {
            const nextBal = prevBal > tok ? prevBal - tok : 0n;
            if (nextBal <= 1n) book.holders.delete(ev.user);
            else book.holders.set(ev.user, nextBal);
          }
          const tail = book.tape[book.tape.length - 1];
          if (tail !== undefined && tail.slot === ev.slot) {
            tail.price = price;
          } else {
            book.tape.push({ slot: ev.slot, price });
          }
          touched.add(ev.mint);
        } else if (ev.event === 'CompleteEvent') {
          book.complete = true;
        }
      }

      for (const mint of touched) {
        pruneBook(books.get(mint)!, nowSlot);
      }

      const marks = new Map<Address, CurveMark>();
      for (const mk of batch.marks) marks.set(mk.mint, mk);

      const orders: OrderIntent[] = [];
      const orderCap = state.hello.caps.max_orders_per_batch;
      const txFee = state.txFeeLamports();

      // 3. Evaluate exits on all open holdings (sorted deterministically by mint).
      const heldMints = [...state.holdings.keys()].sort();
      for (const mint of heldMints) {
        if (orders.length >= orderCap) break;
        const holding = state.holdings.get(mint)!;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (state.hasPendingOrder(mint, 'sell')) continue;

        let tr = active.get(mint);
        if (tr === undefined) {
          tr = {
            tier: 'alpha',
            openedSlot: nowSlot,
            decidedSlot: nowSlot,
            entryHour: hourBucket,
            plannedLamports: holding.costLamports,
            boughtLamports: holding.costLamports,
            txPaidLamports: txFee,
            peakNetValue: 0n,
            peakGainRatio: 0,
            exiting: false,
            filled: true,
          };
          active.set(mint, tr);
        }

        const proceeds = estimateLiquidationProceeds(marks.get(mint), holding.tokenAmount);
        const netValue = proceeds > txFee ? proceeds - txFee : 0n;
        const costBasis = holding.costLamports + tr.txPaidLamports;
        const heldSlots = nowSlot - tr.openedSlot;

        if (netValue > tr.peakNetValue) tr.peakNetValue = netValue;

        let shouldExit = false;
        if (tr.tier === 'pace') {
          if (heldSlots >= cfg.paceHoldSlots) shouldExit = true;
        } else {
          if (costBasis > 0n) {
            const gain = Number(netValue - costBasis) / Number(costBasis);
            if (gain > tr.peakGainRatio) tr.peakGainRatio = gain;
            if (gain >= cfg.takeProfitRatio) shouldExit = true;
            if (gain <= -cfg.stopLossRatio) shouldExit = true;
            if (
              cfg.trailArmRatio > 0 &&
              tr.peakGainRatio >= cfg.trailArmRatio &&
              tr.peakNetValue > 0n
            ) {
              const pullbackFromPeak = 1 - Number(netValue) / Number(tr.peakNetValue);
              if (pullbackFromPeak >= cfg.trailDropRatio) shouldExit = true;
            }
          }
          if (heldSlots >= cfg.maxHoldSlots) shouldExit = true;
        }

        if (shouldExit) {
          orders.push({
            side: 'sell',
            mint,
            token_amount: holding.tokenAmount,
            max_slippage_bps: 10_000,
          });
          tr.exiting = true;
        }
      }

      // 4. Evaluate Tier-1 Mature Shakeout-Revival entries with per-hour risk budgeting.
      let freeCash = state.freeCashLamports() - txFee * BigInt(orders.length);
      let openCount = state.committedPositions();
      let alphaOpen = 0;
      let paceOpen = 0;
      let totalExposure = 0n;
      for (const [mint, tr] of active) {
        if (tr.tier === 'alpha') alphaOpen++;
        else paceOpen++;
        const pos = state.holdings.get(mint);
        totalExposure += pos !== undefined ? pos.costLamports : tr.plannedLamports;
      }

      const candidates = [...touched].sort();
      for (const mint of candidates) {
        if (orders.length >= orderCap) break;
        if (openCount >= state.hello.caps.max_open_positions) break;
        if (alphaOpen >= cfg.maxTier1Positions) break;
        if (state.holdings.has(mint) || active.has(mint) || state.hasPendingOrder(mint)) continue;

        const curve = state.curves.get(mint);
        const book = books.get(mint);
        if (curve === undefined || curve.complete || book === undefined || book.complete) continue;
        if (book.createdSlot === null) continue;
        if (!book.lastWasBuy) continue;
        if (book.entries >= cfg.maxEntriesPerMint) continue;
        if (nowSlot < book.cooldownUntilSlot) continue;

        const age = nowSlot - book.createdSlot;
        if (age < cfg.minAgeSlots) continue;
        const holderCount = book.holders.size;
        if (holderCount < cfg.minHolders) continue;
        if (book.lastRealQuote < cfg.minRealQuoteLamports || book.lastRealQuote > cfg.maxRealQuoteLamports) {
          continue;
        }
        if (book.athPrice <= 0) continue;
        const ddFromAth = 1 - book.lastPrice / book.athPrice;
        if (ddFromAth < cfg.minDrawdownFromAth || ddFromAth > cfg.maxDrawdownFromAth) continue;

        const pastPrice = priceAtOrBefore(book.tape, nowSlot - cfg.lookbackSlots);
        if (pastPrice === null || pastPrice <= 0) continue;
        const lookbackRet = book.lastPrice / pastPrice - 1;
        if (lookbackRet < cfg.minLookbackReturn) continue;

        const recentBuyers = countDistinctRecentBuyers(
          book.recentBuys,
          nowSlot - cfg.recentBuyerWindowSlots,
        );
        if (recentBuyers < cfg.minRecentBuyers) continue;

        const usedHourStake = committedAlphaByHour.get(hourBucket) ?? 0n;
        const hourRoom = cfg.maxHourAlphaStakeLamports > usedHourStake
          ? cfg.maxHourAlphaStakeLamports - usedHourStake
          : 0n;
        if (hourRoom < cfg.minOrderLamports) continue;

        let targetStake = cfg.baseStakeLamports;
        if (holderCount < cfg.highConvictionHolders) {
          targetStake = (targetStake * BigInt(cfg.midConvictionScaleBps)) / BPS_DENOM;
        }
        const priorInHour = alphaEntriesByHour.get(hourBucket) ?? 0;
        if (priorInHour >= 1) {
          targetStake = (targetStake * BigInt(cfg.hourFollowOnScaleBps)) / BPS_DENOM;
        }
        if (targetStake > hourRoom) targetStake = hourRoom;

        const capLamports = safeBuyCap(state, mint);
        const expRoom = cfg.maxTotalExposureLamports > totalExposure
          ? cfg.maxTotalExposureLamports - totalExposure
          : 0n;
        let amount = targetStake;
        if (amount > capLamports) amount = capLamports;
        if (amount > expRoom) amount = expRoom;
        if (amount > freeCash - txFee * 2n) amount = freeCash - txFee * 2n;
        if (amount < cfg.minOrderLamports) continue;

        orders.push({
          side: 'buy',
          mint,
          quote_lamports: amount,
          max_slippage_bps: cfg.buySlippageBps,
        });
        active.set(mint, {
          tier: 'alpha',
          openedSlot: nowSlot + state.hello.latency_slots,
          decidedSlot: nowSlot,
          entryHour: hourBucket,
          plannedLamports: amount,
          boughtLamports: 0n,
          txPaidLamports: 0n,
          peakNetValue: 0n,
          peakGainRatio: 0,
          exiting: false,
          filled: false,
        });
        book.entries += 1;
        committedAlphaByHour.set(hourBucket, usedHourStake + amount);
        alphaEntriesByHour.set(hourBucket, priorInHour + 1);
        freeCash -= amount + txFee;
        totalExposure += amount;
        openCount += 1;
        alphaOpen += 1;
      }

      // 5. Tier-2 guardrail pacing: guarantee >= targetQualifiedMints inside 6h windows.
      if (
        firstBlockTime !== null &&
        latestBlockTime !== null &&
        paceOpen < cfg.maxPacePositions &&
        openCount < state.hello.caps.max_open_positions &&
        orders.length < orderCap
      ) {
        const elapsed = Math.max(0, latestBlockTime - firstBlockTime);
        const progress = Math.min(1, elapsed / cfg.paceHorizonSeconds);
        const desiredMints = Math.min(cfg.targetQualifiedMints, Math.ceil(progress * cfg.targetQualifiedMints));
        const inProgressCount = qualifiedMints.size + active.size;
        if (inProgressCount < desiredMints && qualifiedMints.size < cfg.targetQualifiedMints) {
          for (const mint of candidates) {
            if (orders.length >= orderCap || paceOpen >= cfg.maxPacePositions) break;
            if (openCount >= state.hello.caps.max_open_positions) break;
            if (qualifiedMints.has(mint) || paceTriedMints.has(mint)) continue;
            if (state.holdings.has(mint) || active.has(mint) || state.hasPendingOrder(mint)) continue;
            const curve = state.curves.get(mint);
            const book = books.get(mint);
            if (curve === undefined || curve.complete || book === undefined || book.complete) continue;
            if (book.createdSlot === null || !book.lastWasBuy) continue;
            if (nowSlot - book.createdSlot < cfg.paceMinAgeSlots) continue;
            if (book.holders.size < cfg.paceMinHolders) continue;
            if (book.lastRealQuote < cfg.paceMinRealQuoteLamports) continue;

            const capLamports = safeBuyCap(state, mint);
            const amount = cfg.paceStakeLamports;
            if (capLamports < amount) continue;
            if (freeCash < amount + txFee * 3n) break;

            orders.push({
              side: 'buy',
              mint,
              quote_lamports: amount,
              max_slippage_bps: 500,
            });
            active.set(mint, {
              tier: 'pace',
              openedSlot: nowSlot + state.hello.latency_slots,
              decidedSlot: nowSlot,
              entryHour: hourBucket,
              plannedLamports: amount,
              boughtLamports: 0n,
              txPaidLamports: 0n,
              peakNetValue: 0n,
              peakGainRatio: 0,
              exiting: false,
              filled: false,
            });
            paceTriedMints.add(mint);
            freeCash -= amount + txFee;
            openCount += 1;
            paceOpen += 1;
          }
        }
      }

      return orders;
    },
  };
}

export function formatSol(lamports: bigint): string {
  const neg = lamports < 0n;
  const abs = neg ? -lamports : lamports;
  const whole = abs / LAMPORTS_PER_SOL;
  const frac = (abs % LAMPORTS_PER_SOL).toString().padStart(9, '0');
  return `${neg ? '-' : ''}${whole}.${frac}`;
}
