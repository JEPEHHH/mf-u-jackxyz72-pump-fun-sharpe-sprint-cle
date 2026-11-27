// Self-contained agent-fun/replay/v2 wire handler, state book, and BigInt bonding-curve math.
// Erasable TypeScript only, zero external dependencies, deterministic by construction.

export const REPLAY_PROTOCOL = 'agent-fun/replay/v2';
export const LAMPORTS_PER_SOL = 1_000_000_000n;
export const BPS_SCALE = 10_000n;
export const MAX_INPUT_LINE_BYTES = 1_048_576;
export const MAX_REPLY_LINE_BYTES = 65_536;

export interface UniverseConfig {
  program: string;
  quote: 'SOL';
  mayhem: 'excluded';
  exclude_cashback: true;
  sample: { hash: 'sha256'; modulus: number; residue: number };
}

export interface CapsConfig {
  max_open_positions: number;
  max_order_bps_of_real_reserve: number;
  max_orders_per_batch: number;
  shorts: false;
  leverage: false;
}

export interface FeesConfig {
  protocol_bps_fallback: number;
  creator_bps_fallback: number;
  base_fee_lamports: string;
  priority_fee_lamports: string;
  failed_tx_bps: number;
}

export interface HelloMsg {
  type: 'hello';
  protocol: string;
  seed: string;
  universe: UniverseConfig;
  capital: { lamports: string };
  caps: CapsConfig;
  latency_slots: number;
  fees: FeesConfig;
}

export interface TradeEventMsg {
  event: 'TradeEvent';
  slot: number;
  signature: string;
  block_time: number | null;
  chain_seq: number;
  mint: string;
  sol_amount: string;
  token_amount: string;
  is_buy: boolean;
  user: string;
  timestamp: string;
  virtual_sol_reserves: string;
  virtual_token_reserves: string;
  real_sol_reserves: string;
  real_token_reserves: string;
  fee_basis_points: string;
  creator: string;
  creator_fee_basis_points: string;
  ix_name: string;
  virtual_quote_reserves: string;
  real_quote_reserves: string;
}

export interface CreateEventMsg {
  event: 'CreateEvent';
  slot: number;
  signature: string;
  block_time: number | null;
  chain_seq: number;
  mint: string;
  creator: string;
  virtual_token_reserves: string;
  virtual_quote_reserves: string;
  real_token_reserves: string;
  creator_fee_bps: string;
  is_holder_reward: boolean;
}

export interface CompleteEventMsg {
  event: 'CompleteEvent';
  slot: number;
  signature: string;
  block_time: number | null;
  chain_seq: number;
  mint: string;
}

export type ChainEventMsg = TradeEventMsg | CreateEventMsg | CompleteEventMsg;

export interface MarkRecord {
  mint: string;
  slot: number;
  virtual_token_reserves: string;
  virtual_quote_reserves: string;
  real_token_reserves: string;
  real_quote_reserves: string;
}

export interface AccountPosition {
  mint: string;
  token_amount: string;
  cost_lamports: string;
}

export interface AccountSnapshot {
  cash_lamports: string;
  positions: AccountPosition[];
}

export interface FillRecord {
  client_id: string;
  mint: string;
  side: 'buy' | 'sell';
  status: 'filled' | 'rejected' | 'failed';
  reason: string | null;
  decided_slot: number;
  slot: number;
  quote_lamports: string;
  token_amount: string;
  fee_lamports: string;
  tx_fee_lamports: string;
  fee_fallback: boolean;
}

export interface BatchMsg {
  type: 'batch';
  seq: number;
  slot: number;
  events: ChainEventMsg[];
  marks: MarkRecord[];
  fills: FillRecord[];
  account: AccountSnapshot;
}

export interface DoneMsg {
  type: 'done';
  seq: number;
  reason: 'end_of_data' | 'aborted';
  account: AccountSnapshot;
}

export interface BuyDraft {
  side: 'buy';
  mint: string;
  quote_lamports: bigint;
  max_slippage_bps: number;
  client_id?: string;
}

export interface SellDraft {
  side: 'sell';
  mint: string;
  token_amount: bigint;
  max_slippage_bps: number;
  client_id?: string;
}

export type DraftOrder = BuyDraft | SellDraft;

export interface WireBuyOrder {
  side: 'buy';
  client_id: string;
  mint: string;
  quote_lamports: string;
  max_slippage_bps: number;
}

export interface WireSellOrder {
  side: 'sell';
  client_id: string;
  mint: string;
  token_amount: string;
  max_slippage_bps: number;
}

export type WireOrder = WireBuyOrder | WireSellOrder;

export interface CurveBook {
  mint: string;
  createdSlot: number | null;
  virtualToken: bigint;
  virtualQuote: bigint;
  realToken: bigint;
  realQuote: bigint;
  reservesSlot: number;
  tradeCount: number;
  completed: boolean;
  feeBps: bigint;
}

export interface HoldingBook {
  tokens: bigint;
  costLamports: bigint;
}

export interface PendingEntry {
  order: WireOrder;
  seq: number;
  decidedSlot: number;
}

export class ReplayContext {
  readonly hello: HelloMsg;
  seq = -1;
  slot = -1;
  cashLamports: bigint;
  readonly holdings = new Map<string, HoldingBook>();
  readonly curves = new Map<string, CurveBook>();
  readonly pending = new Map<string, PendingEntry>();
  readonly latestMarks = new Map<string, MarkRecord>();
  #idCounter = 1;
  readonly #defaultFeeBps: bigint;
  readonly #txFee: bigint;

  constructor(hello: HelloMsg) {
    this.hello = hello;
    this.cashLamports = BigInt(hello.capital.lamports);
    this.#defaultFeeBps = BigInt(hello.fees.protocol_bps_fallback + hello.fees.creator_bps_fallback);
    this.#txFee = BigInt(hello.fees.base_fee_lamports) + BigInt(hello.fees.priority_fee_lamports);
  }

  txFeeLamports(): bigint {
    return this.#txFee;
  }

  defaultFeeBps(): bigint {
    return this.#defaultFeeBps;
  }

  maxBuyLamports(mint: string): bigint {
    const curve = this.curves.get(mint);
    if (curve === undefined || curve.completed) return 0n;
    const mark = this.latestMarks.get(mint);
    const rq = mark !== undefined ? BigInt(mark.real_quote_reserves) : curve.realQuote;
    const effectiveRq = rq < curve.realQuote ? rq : curve.realQuote;
    return (effectiveRq * BigInt(this.hello.caps.max_order_bps_of_real_reserve)) / BPS_SCALE;
  }

  committedOpenCount(): number {
    const active = new Set<string>(this.holdings.keys());
    for (const p of this.pending.values()) {
      if (p.order.side === 'buy') active.add(p.order.mint);
    }
    return active.size;
  }

  hasPendingOrder(mint: string): boolean {
    for (const p of this.pending.values()) {
      if (p.order.mint === mint) return true;
    }
    return false;
  }

  freeCashLamports(): bigint {
    let free = this.cashLamports;
    for (const p of this.pending.values()) {
      free -= this.#txFee;
      if (p.order.side === 'buy') free -= BigInt(p.order.quote_lamports);
    }
    return free;
  }

  estimateSellProceeds(mint: string, tokens: bigint): bigint {
    if (tokens <= 0n) return 0n;
    const mark = this.latestMarks.get(mint);
    const curve = this.curves.get(mint);
    let vt: bigint;
    let vq: bigint;
    let rq: bigint;
    let feeBps = this.#defaultFeeBps;
    if (mark !== undefined) {
      vt = BigInt(mark.virtual_token_reserves);
      vq = BigInt(mark.virtual_quote_reserves);
      rq = BigInt(mark.real_quote_reserves);
      if (curve !== undefined) feeBps = curve.feeBps;
    } else if (curve !== undefined) {
      vt = curve.virtualToken;
      vq = curve.virtualQuote;
      rq = curve.realQuote;
      feeBps = curve.feeBps;
    } else {
      return 0n;
    }
    if (vt + tokens <= 0n) return 0n;
    let gross = (tokens * vq) / (vt + tokens);
    if (gross > rq) gross = rq;
    const fee = (gross * feeBps + BPS_SCALE - 1n) / BPS_SCALE;
    return gross > fee ? gross - fee : 0n;
  }

  estimatedEquityLamports(): bigint {
    let eq = this.cashLamports;
    for (const [mint, h] of this.holdings) {
      eq += this.estimateSellProceeds(mint, h.tokens);
    }
    return eq;
  }

  applyBatch(batch: BatchMsg): void {
    this.seq = batch.seq;
    this.slot = batch.slot;
    for (const f of batch.fills) {
      this.pending.delete(f.client_id);
    }
    this.#syncAccount(batch.account);
    this.latestMarks.clear();
    for (const m of batch.marks) {
      this.latestMarks.set(m.mint, m);
      const existing = this.curves.get(m.mint);
      if (existing !== undefined && m.slot < existing.reservesSlot) continue;
      const curve = existing ?? this.#ensureCurve(m.mint, null, m.slot);
      curve.virtualToken = BigInt(m.virtual_token_reserves);
      curve.virtualQuote = BigInt(m.virtual_quote_reserves);
      curve.realToken = BigInt(m.real_token_reserves);
      curve.realQuote = BigInt(m.real_quote_reserves);
      curve.reservesSlot = m.slot;
    }
    for (const ev of batch.events) {
      if (ev.event === 'CreateEvent') {
        const curve = this.#ensureCurve(ev.mint, ev.slot, ev.slot);
        curve.createdSlot = ev.slot;
        curve.virtualToken = BigInt(ev.virtual_token_reserves);
        curve.virtualQuote = BigInt(ev.virtual_quote_reserves);
        curve.realToken = BigInt(ev.real_token_reserves);
        curve.realQuote = 0n;
        const cFee = BigInt(ev.creator_fee_bps);
        curve.feeBps = BigInt(this.hello.fees.protocol_bps_fallback) + (cFee > 0n ? cFee : BigInt(this.hello.fees.creator_bps_fallback));
      } else if (ev.event === 'TradeEvent') {
        const curve = this.curves.get(ev.mint) ?? this.#ensureCurve(ev.mint, null, ev.slot);
        curve.virtualToken = BigInt(ev.virtual_token_reserves);
        curve.virtualQuote = BigInt(ev.virtual_quote_reserves);
        curve.realToken = BigInt(ev.real_token_reserves);
        curve.realQuote = BigInt(ev.real_quote_reserves);
        curve.reservesSlot = ev.slot;
        curve.tradeCount += 1;
        const pBps = BigInt(ev.fee_basis_points);
        const cBps = BigInt(ev.creator_fee_basis_points);
        if (pBps > 0n) curve.feeBps = pBps + cBps;
      } else {
        const curve = this.curves.get(ev.mint) ?? this.#ensureCurve(ev.mint, null, ev.slot);
        curve.completed = true;
      }
    }
  }

  applyDone(done: DoneMsg): void {
    this.seq = done.seq;
    this.#syncAccount(done.account);
  }

  finalizeOrders(drafts: readonly DraftOrder[]): WireOrder[] {
    const limit = this.hello.caps.max_orders_per_batch;
    const out: WireOrder[] = [];
    for (let i = 0; i < drafts.length && out.length < limit; i++) {
      const d = drafts[i]!;
      const slip = Math.max(0, Math.min(10_000, Math.trunc(d.max_slippage_bps)));
      const cid = d.client_id ?? `ord${this.#idCounter++}`;
      if (d.side === 'buy') {
        if (d.quote_lamports <= 0n) continue;
        out.push({
          side: 'buy',
          client_id: cid,
          mint: d.mint,
          quote_lamports: d.quote_lamports.toString(),
          max_slippage_bps: slip,
        });
      } else {
        if (d.token_amount <= 0n) continue;
        out.push({
          side: 'sell',
          client_id: cid,
          mint: d.mint,
          token_amount: d.token_amount.toString(),
          max_slippage_bps: slip,
        });
      }
    }
    return out;
  }

  recordSubmitted(orders: readonly WireOrder[]): void {
    for (const order of orders) {
      this.pending.set(order.client_id, {
        order,
        seq: this.seq,
        decidedSlot: this.slot,
      });
    }
  }

  #ensureCurve(mint: string, createdSlot: number | null, slot: number): CurveBook {
    const curve: CurveBook = {
      mint,
      createdSlot,
      virtualToken: 0n,
      virtualQuote: 0n,
      realToken: 0n,
      realQuote: 0n,
      reservesSlot: slot,
      tradeCount: 0,
      completed: false,
      feeBps: this.#defaultFeeBps,
    };
    this.curves.set(mint, curve);
    return curve;
  }

  #syncAccount(account: AccountSnapshot): void {
    this.cashLamports = BigInt(account.cash_lamports);
    this.holdings.clear();
    for (const p of account.positions) {
      const tokens = BigInt(p.token_amount);
      if (tokens > 0n) {
        this.holdings.set(p.mint, {
          tokens,
          costLamports: BigInt(p.cost_lamports),
        });
      }
    }
  }
}

export interface ReplayHandlers {
  onHello?(ctx: ReplayContext): void;
  onBatch(ctx: ReplayContext, batch: BatchMsg): DraftOrder[];
  onDone?(ctx: ReplayContext, done: DoneMsg): void;
}

async function* decodeLines(stream: AsyncIterable<Uint8Array | string>): AsyncGenerator<string> {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let chunks: Uint8Array[] = [];
  let total = 0;

  const flush = (tail: Uint8Array): string => {
    let raw = tail;
    if (chunks.length > 0) {
      raw = new Uint8Array(total);
      let offset = 0;
      for (const c of chunks) {
        raw.set(c, offset);
        offset += c.byteLength;
      }
      raw.set(tail, offset);
    }
    chunks = [];
    total = 0;
    if (raw.byteLength > 0 && raw[raw.byteLength - 1] === 0x0d) {
      raw = raw.subarray(0, raw.byteLength - 1);
    }
    return decoder.decode(raw);
  };

  for await (const piece of stream) {
    const bytes = typeof piece === 'string' ? encoder.encode(piece) : piece;
    let pos = 0;
    while (pos < bytes.byteLength) {
      const nl = bytes.indexOf(0x0a, pos);
      if (nl === -1) break;
      const slice = bytes.subarray(pos, nl);
      if (total + slice.byteLength > MAX_INPUT_LINE_BYTES) {
        throw new Error(`Input line exceeds ${MAX_INPUT_LINE_BYTES} bytes`);
      }
      total += slice.byteLength;
      yield flush(slice);
      pos = nl + 1;
    }
    if (pos < bytes.byteLength) {
      const rem = new Uint8Array(bytes.subarray(pos));
      total += rem.byteLength;
      if (total > MAX_INPUT_LINE_BYTES) {
        throw new Error(`Input line exceeds ${MAX_INPUT_LINE_BYTES} bytes`);
      }
      chunks.push(rem);
    }
  }
  if (total > 0) {
    yield flush(new Uint8Array(0));
  }
}

function writeOut(chunk: string): Promise<void> | void {
  const ok = process.stdout.write(chunk);
  if (!ok) {
    return new Promise<void>((resolve) => {
      process.stdout.once('drain', resolve);
    });
  }
}

export async function runReplay(handlers: ReplayHandlers): Promise<ReplayContext | null> {
  const encoder = new TextEncoder();
  let ctx: ReplayContext | null = null;

  for await (const line of decodeLines(process.stdin)) {
    if (line.trim().length === 0) continue;
    const msg = JSON.parse(line) as { type?: string };
    if (msg.type === 'hello') {
      const hello = msg as HelloMsg;
      if (hello.protocol !== REPLAY_PROTOCOL) {
        throw new Error(`Unsupported protocol: ${hello.protocol}`);
      }
      ctx = new ReplayContext(hello);
      handlers.onHello?.(ctx);
    } else if (msg.type === 'batch') {
      if (ctx === null) throw new Error('Received batch before hello');
      const batch = msg as BatchMsg;
      ctx.applyBatch(batch);
      const drafts = handlers.onBatch(ctx, batch);
      const orders = ctx.finalizeOrders(drafts);
      const payload = JSON.stringify({ type: 'reply', seq: batch.seq, orders });
      if (encoder.encode(payload).byteLength > MAX_REPLY_LINE_BYTES) {
        throw new Error(`Reply at seq ${batch.seq} exceeds ${MAX_REPLY_LINE_BYTES} bytes`);
      }
      ctx.recordSubmitted(orders);
      await writeOut(`${payload}\n`);
    } else if (msg.type === 'done') {
      if (ctx === null) throw new Error('Received done before hello');
      const done = msg as DoneMsg;
      ctx.applyDone(done);
      handlers.onDone?.(ctx, done);
      return ctx;
    } else {
      throw new Error(`Unknown harness message type: ${String(msg.type)}`);
    }
  }
  return ctx;
}
