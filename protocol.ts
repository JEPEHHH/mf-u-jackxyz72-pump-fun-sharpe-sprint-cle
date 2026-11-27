// Minimal, deterministic wire runtime for agent-fun/replay/v2 on Node 22.
// Zero external dependencies; erasable TypeScript only.

export const REPLAY_PROTOCOL = 'agent-fun/replay/v2';
export const LAMPORTS_PER_SOL = 1_000_000_000n;
export const BPS_DENOM = 10_000n;
export const MAX_INCOMING_LINE_BYTES = 1_048_576;
export const MAX_OUTGOING_LINE_BYTES = 65_536;
export const U64_LIMIT = 18_446_744_073_709_551_615n;

export type Uint64Text = string;
export type Int64Text = string;
export type Address = string;
export type OrderSide = 'buy' | 'sell';

export interface ReplayCaps {
  max_open_positions: number;
  max_order_bps_of_real_reserve: number;
  max_orders_per_batch: number;
  shorts: false;
  leverage: false;
}

export interface ReplayFees {
  protocol_bps_fallback: number;
  creator_bps_fallback: number;
  base_fee_lamports: Uint64Text;
  priority_fee_lamports: Uint64Text;
  failed_tx_bps: number;
}

export interface HelloMessage {
  type: 'hello';
  protocol: typeof REPLAY_PROTOCOL;
  seed: Uint64Text;
  capital: { lamports: Uint64Text };
  caps: ReplayCaps;
  latency_slots: number;
  fees: ReplayFees;
}

export interface CreateEvent {
  event: 'CreateEvent';
  slot: number;
  block_time: number | null;
  mint: Address;
  creator: Address;
  user: Address;
  virtual_token_reserves: Uint64Text;
  virtual_quote_reserves: Uint64Text;
  real_token_reserves: Uint64Text;
  is_holder_reward?: boolean;
}

export interface TradeEvent {
  event: 'TradeEvent';
  slot: number;
  block_time: number | null;
  mint: Address;
  sol_amount: Uint64Text;
  token_amount: Uint64Text;
  is_buy: boolean;
  user: Address;
  creator: Address;
  virtual_token_reserves: Uint64Text;
  virtual_quote_reserves: Uint64Text;
  real_token_reserves: Uint64Text;
  real_quote_reserves: Uint64Text;
  fee_basis_points: Uint64Text;
  creator_fee_basis_points: Uint64Text;
}

export interface CompleteEvent {
  event: 'CompleteEvent';
  slot: number;
  block_time: number | null;
  mint: Address;
  user: Address;
}

export type ReplayEvent = CreateEvent | TradeEvent | CompleteEvent;

export interface CurveMark {
  mint: Address;
  slot: number;
  virtual_token_reserves: Uint64Text;
  virtual_quote_reserves: Uint64Text;
  real_token_reserves: Uint64Text;
  real_quote_reserves: Uint64Text;
}

export interface AccountPosition {
  mint: Address;
  token_amount: Uint64Text;
  cost_lamports: Uint64Text;
}

export interface AccountSnapshot {
  cash_lamports: Uint64Text;
  positions: AccountPosition[];
}

export interface FillNotice {
  client_id: string;
  mint: Address;
  side: OrderSide;
  status: 'filled' | 'rejected' | 'failed';
  reason: string | null;
  decided_slot: number;
  slot: number;
  quote_lamports: Uint64Text;
  token_amount: Uint64Text;
  fee_lamports: Uint64Text;
  tx_fee_lamports: Uint64Text;
  fee_fallback: boolean;
}

export interface BatchMessage {
  type: 'batch';
  seq: number;
  slot: number;
  events: ReplayEvent[];
  marks: CurveMark[];
  fills: FillNotice[];
  account: AccountSnapshot;
}

export interface DoneMessage {
  type: 'done';
  seq: number;
  reason: 'end_of_data' | 'aborted';
  account: AccountSnapshot;
}

export interface WireBuyOrder {
  side: 'buy';
  client_id: string;
  mint: Address;
  quote_lamports: Uint64Text;
  max_slippage_bps: number;
}

export interface WireSellOrder {
  side: 'sell';
  client_id: string;
  mint: Address;
  token_amount: Uint64Text;
  max_slippage_bps: number;
}

export type WireOrder = WireBuyOrder | WireSellOrder;

export interface BuyIntent {
  side: 'buy';
  mint: Address;
  quote_lamports: bigint;
  max_slippage_bps: number;
  client_id?: string;
}

export interface SellIntent {
  side: 'sell';
  mint: Address;
  token_amount: bigint;
  max_slippage_bps: number;
  client_id?: string;
}

export type OrderIntent = BuyIntent | SellIntent;

export interface CurveSnapshot {
  mint: Address;
  createdSlot: number | null;
  virtualTokens: bigint;
  virtualQuote: bigint;
  realTokens: bigint;
  realQuote: bigint;
  reservesSlot: number;
  complete: boolean;
}

export interface OpenHolding {
  tokenAmount: bigint;
  costLamports: bigint;
}

export interface InFlightOrder {
  order: WireOrder;
  seq: number;
  decidedSlot: number;
}

export interface ReplayStrategy {
  onHello?(state: ReplayState): void;
  onBatch(state: ReplayState, batch: BatchMessage): OrderIntent[];
  onDone?(state: ReplayState, done: DoneMessage): void;
}

export class ReplayState {
  readonly hello: HelloMessage;
  seq = -1;
  slot = -1;
  cashLamports: bigint;
  readonly holdings = new Map<Address, OpenHolding>();
  readonly curves = new Map<Address, CurveSnapshot>();
  readonly inFlight = new Map<string, InFlightOrder>();
  private nextClientSeq = 1;

  constructor(hello: HelloMessage) {
    this.hello = hello;
    this.cashLamports = BigInt(hello.capital.lamports);
  }

  txFeeLamports(): bigint {
    return BigInt(this.hello.fees.base_fee_lamports) + BigInt(this.hello.fees.priority_fee_lamports);
  }

  maxBuyLamports(mint: Address): bigint {
    const c = this.curves.get(mint);
    if (c === undefined || c.complete || c.realQuote <= 0n) return 0n;
    return (c.realQuote * BigInt(this.hello.caps.max_order_bps_of_real_reserve)) / BPS_DENOM;
  }

  committedPositions(): number {
    const active = new Set<Address>(this.holdings.keys());
    for (const item of this.inFlight.values()) {
      if (item.order.side === 'buy') active.add(item.order.mint);
    }
    return active.size;
  }

  freeCashLamports(): bigint {
    const txFee = this.txFeeLamports();
    let free = this.cashLamports;
    for (const item of this.inFlight.values()) {
      free -= txFee;
      if (item.order.side === 'buy') {
        free -= BigInt(item.order.quote_lamports);
      }
    }
    return free;
  }

  hasPendingOrder(mint: Address, side?: OrderSide): boolean {
    for (const item of this.inFlight.values()) {
      if (item.order.mint === mint && (side === undefined || item.order.side === side)) {
        return true;
      }
    }
    return false;
  }

  applyBatch(batch: BatchMessage): void {
    this.seq = batch.seq;
    this.slot = batch.slot;
    for (const fill of batch.fills) {
      this.inFlight.delete(fill.client_id);
    }
    this.syncAccount(batch.account);
    for (const mark of batch.marks) {
      const existing = this.curves.get(mark.mint);
      if (existing !== undefined && mark.slot < existing.reservesSlot) continue;
      const curve = existing ?? this.createCurve(mark.mint, null, mark.slot);
      curve.virtualTokens = BigInt(mark.virtual_token_reserves);
      curve.virtualQuote = BigInt(mark.virtual_quote_reserves);
      curve.realTokens = BigInt(mark.real_token_reserves);
      curve.realQuote = BigInt(mark.real_quote_reserves);
      curve.reservesSlot = mark.slot;
    }
    for (const ev of batch.events) {
      if (ev.event === 'CreateEvent') {
        const curve = this.createCurve(ev.mint, ev.slot, ev.slot);
        curve.virtualTokens = BigInt(ev.virtual_token_reserves);
        curve.virtualQuote = BigInt(ev.virtual_quote_reserves);
        curve.realTokens = BigInt(ev.real_token_reserves);
        curve.realQuote = 0n;
      } else if (ev.event === 'TradeEvent') {
        const curve = this.curves.get(ev.mint) ?? this.createCurve(ev.mint, null, ev.slot);
        curve.virtualTokens = BigInt(ev.virtual_token_reserves);
        curve.virtualQuote = BigInt(ev.virtual_quote_reserves);
        curve.realTokens = BigInt(ev.real_token_reserves);
        curve.realQuote = BigInt(ev.real_quote_reserves);
        curve.reservesSlot = ev.slot;
      } else if (ev.event === 'CompleteEvent') {
        const curve = this.curves.get(ev.mint) ?? this.createCurve(ev.mint, null, ev.slot);
        curve.complete = true;
      }
    }
  }

  applyDone(done: DoneMessage): void {
    this.seq = done.seq;
    this.syncAccount(done.account);
  }

  encodeOrders(intents: readonly OrderIntent[]): WireOrder[] {
    const cap = this.hello.caps.max_orders_per_batch;
    const bounded = intents.length > cap ? intents.slice(0, cap) : intents;
    const wire: WireOrder[] = [];
    for (const intent of bounded) {
      const slip = Math.max(0, Math.min(10_000, Math.trunc(intent.max_slippage_bps)));
      const clientId = intent.client_id ?? `ord${this.nextClientSeq++}`;
      if (intent.side === 'buy') {
        if (intent.quote_lamports <= 0n || intent.quote_lamports > U64_LIMIT) continue;
        wire.push({
          side: 'buy',
          client_id: clientId,
          mint: intent.mint,
          quote_lamports: intent.quote_lamports.toString(),
          max_slippage_bps: slip,
        });
      } else {
        if (intent.token_amount <= 0n || intent.token_amount > U64_LIMIT) continue;
        wire.push({
          side: 'sell',
          client_id: clientId,
          mint: intent.mint,
          token_amount: intent.token_amount.toString(),
          max_slippage_bps: slip,
        });
      }
    }
    return wire;
  }

  recordSubmitted(orders: readonly WireOrder[]): void {
    for (const order of orders) {
      this.inFlight.set(order.client_id, {
        order,
        seq: this.seq,
        decidedSlot: this.slot,
      });
    }
  }

  private createCurve(mint: Address, createdSlot: number | null, slot: number): CurveSnapshot {
    const curve: CurveSnapshot = {
      mint,
      createdSlot,
      virtualTokens: 0n,
      virtualQuote: 0n,
      realTokens: 0n,
      realQuote: 0n,
      reservesSlot: slot,
      complete: false,
    };
    this.curves.set(mint, curve);
    return curve;
  }

  private syncAccount(account: AccountSnapshot): void {
    this.cashLamports = BigInt(account.cash_lamports);
    this.holdings.clear();
    for (const pos of account.positions) {
      const amount = BigInt(pos.token_amount);
      if (amount > 0n) {
        this.holdings.set(pos.mint, {
          tokenAmount: amount,
          costLamports: BigInt(pos.cost_lamports),
        });
      }
    }
  }
}

async function* iterateJsonLines(stream: AsyncIterable<Uint8Array | string>): AsyncGenerator<string> {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const encoder = new TextEncoder();
  let chunks: Uint8Array[] = [];
  let pendingBytes = 0;

  const flushLine = (tail: Uint8Array): string => {
    let full = tail;
    if (chunks.length > 0) {
      full = new Uint8Array(pendingBytes);
      let offset = 0;
      for (const part of chunks) {
        full.set(part, offset);
        offset += part.byteLength;
      }
      full.set(tail, offset);
    }
    chunks = [];
    pendingBytes = 0;
    if (full.byteLength > 0 && full[full.byteLength - 1] === 0x0d) {
      full = full.subarray(0, full.byteLength - 1);
    }
    return decoder.decode(full);
  };

  for await (const raw of stream) {
    const buf = typeof raw === 'string' ? encoder.encode(raw) : raw;
    let cursor = 0;
    while (cursor < buf.byteLength) {
      const newlineAt = buf.indexOf(0x0a, cursor);
      if (newlineAt === -1) break;
      const slice = buf.subarray(cursor, newlineAt);
      pendingBytes += slice.byteLength;
      if (pendingBytes > MAX_INCOMING_LINE_BYTES) {
        throw new Error(`Incoming protocol line exceeded ${MAX_INCOMING_LINE_BYTES} bytes`);
      }
      yield flushLine(slice);
      cursor = newlineAt + 1;
    }
    if (cursor < buf.byteLength) {
      const copy = new Uint8Array(buf.subarray(cursor));
      pendingBytes += copy.byteLength;
      if (pendingBytes > MAX_INCOMING_LINE_BYTES) {
        throw new Error(`Incoming protocol line exceeded ${MAX_INCOMING_LINE_BYTES} bytes`);
      }
      chunks.push(copy);
    }
  }
  if (pendingBytes > 0) {
    yield flushLine(new Uint8Array(0));
  }
}

function writeOutLine(text: string): Promise<void> | void {
  const ok = process.stdout.write(text);
  if (!ok) {
    return new Promise<void>((resolve) => {
      process.stdout.once('drain', resolve);
    });
  }
}

export async function runReplayBot(strategy: ReplayStrategy): Promise<void> {
  const encoder = new TextEncoder();
  let state: ReplayState | null = null;

  for await (const line of iterateJsonLines(process.stdin)) {
    if (line.trim().length === 0) continue;
    const msg = JSON.parse(line) as HelloMessage | BatchMessage | DoneMessage;
    if (msg.type === 'hello') {
      if (msg.protocol !== REPLAY_PROTOCOL) {
        throw new Error(`Unsupported protocol: ${String(msg.protocol)}`);
      }
      state = new ReplayState(msg);
      strategy.onHello?.(state);
    } else if (msg.type === 'batch') {
      if (state === null) throw new Error('Received batch before hello');
      state.applyBatch(msg);
      const intents = strategy.onBatch(state, msg);
      const orders = state.encodeOrders(intents);
      const payload = JSON.stringify({ type: 'reply', seq: msg.seq, orders });
      if (encoder.encode(payload).byteLength > MAX_OUTGOING_LINE_BYTES) {
        throw new Error(`Outgoing reply exceeded ${MAX_OUTGOING_LINE_BYTES} bytes`);
      }
      state.recordSubmitted(orders);
      await writeOutLine(`${payload}\n`);
    } else if (msg.type === 'done') {
      if (state === null) throw new Error('Received done before hello');
      state.applyDone(msg);
      strategy.onDone?.(state, msg);
      return;
    } else {
      throw new Error(`Unexpected harness message type`);
    }
  }
}
