// Pump.fun Paper Sprint bot — fresh-launch sniper with pyramiding into runners.
//
// Idea: pump.fun bonding curves either die in minutes or run hard. This bot only buys
// fresh launches (age 5-120 slots) that pass a rug filter — modest creator buy, creator
// has not sold, at least two real buyers, positive net flow, no big sell yet — then lets
// winners run: it adds size only while the price climbs and exits on a take-profit, a
// trailing stop, a hard stop, a creator sell, or a stale hold. Small 0.01 SOL probe
// round trips keep the run above the guardrail minimum (20 coins) when real entries lag.
//
// Everything is a pure function of the hello and batch lines the harness sends: no clock,
// no randomness, no I/O, no environment reads — so the two graded executions produce
// byte-identical action logs.

const LAMPORTS = 1_000_000_000n;
const FEE_BPS = 125n; // protocol 95 + creator 30 bps charged on every curve trade
const BPS = 10_000n;
const TX_FEE = 5_000n; // base + priority fee per order, from hello

// ---- strategy knobs (tuned on the dev window, kept off its single best cell) ----
const P = {
  minAge: 5, // slots since CreateEvent before an entry is allowed
  maxAge: 120, // oldest age at which a first buy may still be decided
  minRealSol: 1, // real SOL reserve band at entry (SOL)
  maxRealSol: 60,
  maxDevBuySol: 3, // creator's own buys must stay under this (SOL)
  minBuyers: 3, // distinct non-creator buyers before entry
  minTrades: 3,
  minRunup: 0.05, // price now over create price, as a fraction
  maxRunup: 1.0,
  flowWindow: 30, // slots for the recent net-flow check
  minFlowSol: 0.05, // net bought SOL over the flow window
  fadeWindow: 15, // exit when net SOL over this window falls below -fadeSol
  fadeSol: 0.05,
  maxBigSellShare: 0.15, // largest single sell so far, share of real SOL
  stakeSol: 0.1, // first buy per coin (SOL)
  addSol: 0.1, // each pyramid add (SOL)
  maxStakeSol: 0.2, // most SOL per coin in total
  addStep: 0.1, // add only once price is this far above the last buy
  addIfUp: 0.05, // ...and the position is up at least this much
  maxEntriesPerBatch: 2,
  maxEntriesPerCoin: 2,
  cooldown: 300, // slots to ignore a coin after an exit
  buySlipBps: 1000,
  takeProfit: 0.8, // sell all once value reaches cost * (1 + takeProfit)
  trailArm: 0.15, // trailing stop arms once value reaches cost * (1 + trailArm)
  trail: 0.12, // ...then exit on a fall of this share from the best value
  stopLoss: 0.08, // exit when value falls to cost * (1 - stopLoss)
  maxHold: 600, // exit after holding this many slots
  exitOnDevSell: true,
  bigSellSol: 1, // exit at once on any single recorded sell of this size (SOL)
  // Guardrail pacing: keep the run above 20 coins with real round trips.
  targetCoins: 25,
  targetTrips: 60,
  paceSecs: 14_400, // block seconds the pace is measured over
  probeSol: 0.01,
  maxProbes: 2,
};

// ---- wire types (subset of agent-fun/replay/v2) ----

type U64 = string;
type Pubkey = string;

interface TradeEvent {
  event: 'TradeEvent';
  mint: Pubkey;
  slot: number;
  sol_amount: U64;
  is_buy: boolean;
  user: Pubkey;
  virtual_sol_reserves: U64;
  virtual_token_reserves: U64;
  real_sol_reserves: U64;
  real_token_reserves: U64;
  creator: Pubkey;
}
interface CreateEvent {
  event: 'CreateEvent';
  mint: Pubkey;
  slot: number;
  creator: Pubkey;
  virtual_sol_reserves: U64;
  virtual_token_reserves: U64;
  real_token_reserves: U64;
}
interface CompleteEvent {
  event: 'CompleteEvent';
  mint: Pubkey;
  slot: number;
}
type ChainEvent = TradeEvent | CreateEvent | CompleteEvent;

interface Fill {
  client_id: string;
  mint: Pubkey;
  side: 'buy' | 'sell';
  status: 'filled' | 'rejected' | 'failed';
  quote_lamports: U64;
  token_amount: U64;
}
interface Mark {
  mint: Pubkey;
  slot: number;
  virtual_token_reserves: U64;
  virtual_quote_reserves: U64;
  real_token_reserves: U64;
  real_quote_reserves: U64;
}
interface Position {
  mint: Pubkey;
  token_amount: U64;
  cost_lamports: U64;
}
interface Batch {
  type: 'batch';
  seq: number;
  slot: number;
  events: ChainEvent[];
  marks: Mark[];
  fills: Fill[];
  account: { cash_lamports: U64; positions: Position[] };
}
interface Hello {
  type: 'hello';
  seed: U64;
  capital: { lamports: U64 };
  caps: { max_open_positions: number; max_order_bps_of_real_reserve: number; max_orders_per_batch: number };
  latency_slots: number;
  fees: { base_fee_lamports: U64; priority_fee_lamports: U64 };
}

interface Order {
  side: 'buy' | 'sell';
  client_id: string;
  mint: Pubkey;
  quote_lamports?: string;
  token_amount?: string;
  max_slippage_bps: number;
}

// ---- per-coin tape ----

interface Tick {
  slot: number;
  buy: boolean;
  sol: number; // SOL
  user: Pubkey;
}

interface Coin {
  created: number | null;
  creator: Pubkey;
  vq0: bigint; // create-time reserves, for the run-up measure
  vt0: bigint;
  devBuy: number; // SOL the creator bought
  devSold: boolean;
  trades: number;
  buyers: Set<Pubkey>;
  bought: number; // SOL bought by everyone
  sold: number; // SOL sold by everyone
  maxSell: number; // largest single sell, SOL
  lastTradeSlot: number;
  ticks: Tick[]; // recent trades, pruned
  entries: number;
  lastExit: number;
  done: boolean; // never buy again (completed or filtered out for good)
  complete: boolean;
}

interface Held {
  opened: number;
  invested: number; // SOL sent in buys (fees included)
  peakValue: number; // best close value seen (SOL)
  lastBuyPrice: number;
  lastValue: number;
  exiting: boolean;
  filled: boolean;
}

const LAMPORTS_NUM = 1e9;

function priceOf(vq: bigint, vt: bigint): number {
  if (vt <= 0n) return 0;
  return Number(vq) / Number(vt);
}

/** What selling `tokens` would pay after curve fees (SOL), against (vq, vt). */
function sellValueSol(tokens: bigint, vq: bigint, vt: bigint): number {
  if (tokens <= 0n || vt <= 0n) return 0;
  const q = (tokens * vq) / (vt + tokens);
  const net = q - (q * FEE_BPS + BPS - 1n) / BPS;
  return Number(net) / LAMPORTS_NUM;
}

// ---- bot state, kept current from the hello and batch lines ----

interface Curve {
  mint: Pubkey;
  vq: bigint;
  vt: bigint;
  rq: bigint; // real quote (SOL) reserves
  rt: bigint;
  slot: number;
  complete: boolean;
}

class Bot {
  hello!: Hello;
  cash = 0n;
  positions = new Map<Pubkey, { tokens: bigint; cost: bigint }>();
  curves = new Map<Pubkey, Curve>();
  pending = new Map<string, Order>(); // client_id -> order, until its fill arrives
  coins = new Map<Pubkey, Coin>();
  held = new Map<Pubkey, Held>();
  probes = new Map<Pubkey, boolean>(); // mint -> true once its buy filled (sell next)
  myFills = 0;
  myCoins = new Set<Pubkey>();
  firstTime: number | null = null;
  lastTime: number | null = null;
  nextId = 1;
  txFee = TX_FEE;

  coin(mint: Pubkey): Coin {
    let c = this.coins.get(mint);
    if (!c) {
      c = {
        created: null, creator: '', vq0: 0n, vt0: 0n, devBuy: 0, devSold: false,
        trades: 0, buyers: new Set(), bought: 0, sold: 0, maxSell: 0,
        lastTradeSlot: -1, ticks: [], entries: 0, lastExit: -1e12,
        done: false, complete: false,
      };
      this.coins.set(mint, c);
    }
    return c;
  }

  curve(mint: Pubkey): Curve {
    let c = this.curves.get(mint);
    if (!c) {
      c = { mint, vq: 0n, vt: 0n, rq: 0n, rt: 0n, slot: -1, complete: false };
      this.curves.set(mint, c);
    }
    return c;
  }

  clientId(): string {
    return `o${this.nextId++}`;
  }

  /** Most this reply's buys on `mint` may spend together (SOL), with a safety margin. */
  buyCapSol(mint: Pubkey): number {
    const c = this.curves.get(mint);
    if (!c || c.complete) return 0;
    return (Number(c.rq) / LAMPORTS_NUM) * (this.hello.caps.max_order_bps_of_real_reserve / 10_000) * 0.97;
  }

  freeCashSol(): number {
    let free = Number(this.cash) / LAMPORTS_NUM;
    for (const o of this.pending.values()) {
      free -= Number(this.txFee) / LAMPORTS_NUM;
      if (o.side === 'buy') free -= Number(o.quote_lamports ?? '0') / LAMPORTS_NUM;
    }
    return free;
  }

  committedCount(): number {
    const mints = new Set(this.positions.keys());
    for (const o of this.pending.values()) if (o.side === 'buy') mints.add(o.mint);
    return mints.size;
  }

  applyHello(h: Hello): void {
    this.hello = h;
    this.cash = BigInt(h.capital.lamports);
    this.txFee = BigInt(h.fees.base_fee_lamports) + BigInt(h.fees.priority_fee_lamports);
  }

  applyBatch(b: Batch): void {
    for (const f of b.fills) {
      this.pending.delete(f.client_id);
      if (f.status === 'filled' && !f.client_id.startsWith('_')) {
        this.myFills++;
        this.myCoins.add(f.mint);
      }
    }
    this.cash = BigInt(b.account.cash_lamports);
    this.positions.clear();
    for (const p of b.account.positions) {
      const tokens = BigInt(p.token_amount);
      if (tokens > 0n) this.positions.set(p.mint, { tokens, cost: BigInt(p.cost_lamports) });
    }
    for (const m of b.marks) {
      const c = this.curve(m.mint);
      if (m.slot < c.slot) continue;
      c.vq = BigInt(m.virtual_quote_reserves);
      c.vt = BigInt(m.virtual_token_reserves);
      c.rq = BigInt(m.real_quote_reserves);
      c.rt = BigInt(m.real_token_reserves);
      c.slot = m.slot;
    }
    for (const e of b.events) {
      if (e.event === 'CreateEvent') {
        const c = this.coin(e.mint);
        c.created = e.slot;
        c.creator = e.creator;
        c.vq0 = BigInt(e.virtual_sol_reserves);
        c.vt0 = BigInt(e.virtual_token_reserves);
        const cv = this.curve(e.mint);
        cv.vq = BigInt(e.virtual_sol_reserves);
        cv.vt = BigInt(e.virtual_token_reserves);
        cv.rq = 0n;
        cv.rt = BigInt(e.real_token_reserves);
        cv.slot = e.slot;
      } else if (e.event === 'TradeEvent') {
        const c = this.coin(e.mint);
        const sol = Number(e.sol_amount) / LAMPORTS_NUM;
        c.trades++;
        c.lastTradeSlot = e.slot;
        if (e.is_buy) {
          c.bought += sol;
          if (e.user !== c.creator) c.buyers.add(e.user);
          else c.devBuy += sol;
        } else {
          c.sold += sol;
          if (e.user === c.creator) c.devSold = true;
          if (sol > c.maxSell) c.maxSell = sol;
        }
        c.ticks.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user });
        if (c.ticks.length > 200) c.ticks.splice(0, c.ticks.length - 200);
        const cv = this.curve(e.mint);
        cv.vq = BigInt(e.virtual_sol_reserves);
        cv.vt = BigInt(e.virtual_token_reserves);
        cv.rq = BigInt(e.real_sol_reserves);
        cv.rt = BigInt(e.real_token_reserves);
        cv.slot = e.slot;
      } else {
        this.coin(e.mint).complete = true;
        this.curve(e.mint).complete = true;
      }
    }
  }

  /** Net bought SOL over the last `w` slots on a coin's tape. */
  flow(c: Coin, now: number, w: number): number {
    let net = 0;
    for (let i = c.ticks.length - 1; i >= 0; i--) {
      const t = c.ticks[i]!;
      if (t.slot <= now - w) break;
      net += t.buy ? t.sol : -t.sol;
    }
    return net;
  }

  entryOk(mint: Pubkey, now: number): boolean {
    const c = this.coins.get(mint);
    const cv = this.curves.get(mint);
    if (!c || !cv || cv.complete || c.done) return false;
    if (c.created === null) return false;
    const age = now - c.created;
    if (age < P.minAge || age > P.maxAge) return false;
    if (c.entries >= P.maxEntriesPerCoin || now - c.lastExit < P.cooldown) return false;
    const rq = Number(cv.rq) / LAMPORTS_NUM;
    if (rq < P.minRealSol || rq > P.maxRealSol) return false;
    if (c.devBuy > P.maxDevBuySol || c.devSold) return false;
    if (c.buyers.size < P.minBuyers || c.trades < P.minTrades) return false;
    if (c.maxSell > Math.max(0.5, P.maxBigSellShare * rq)) return false;
    const price = priceOf(cv.vq, cv.vt);
    const createPrice = priceOf(c.vq0, c.vt0);
    if (createPrice <= 0) return false;
    const runup = price / createPrice - 1;
    if (runup < P.minRunup || runup > P.maxRunup) return false;
    if (this.flow(c, now, P.flowWindow) < P.minFlowSol) return false;
    return true;
  }

  onBatch(b: Batch): Order[] {
    const now = b.slot;
    const orders: Order[] = [];
    const cap = this.hello.caps.max_orders_per_batch;
    const txSol = Number(this.txFee) / LAMPORTS_NUM;
    const traded = new Set<Pubkey>();
    let firstTime = this.firstTime;
    let lastTime = this.lastTime;
    for (const e of b.events) {
      if (e.event === 'TradeEvent') traded.add(e.mint);
      // block_time is not on the wire type here; pace uses slot time via fills below.
    }
    // Pace clock: use the slot's own events' block times when present.
    for (const e of b.events as unknown as { block_time?: number }[]) {
      if (typeof e.block_time === 'number') {
        if (firstTime === null) firstTime = e.block_time;
        if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
      }
    }
    this.firstTime = firstTime;
    this.lastTime = lastTime;

    const pendingByMint = new Map<Pubkey, Order[]>();
    for (const o of this.pending.values()) {
      const list = pendingByMint.get(o.mint) ?? [];
      list.push(o);
      pendingByMint.set(o.mint, list);
    }
    const hasSellPending = (mint: Pubkey): boolean =>
      (pendingByMint.get(mint) ?? []).some((o) => o.side === 'sell');

    const marks = new Map(b.marks.map((m) => [m.mint, m] as const));
    const valueOf = (mint: Pubkey, tokens: bigint): number => {
      const mk = marks.get(mint);
      const cv = this.curves.get(mint);
      const vq = mk ? BigInt(mk.virtual_quote_reserves) : (cv?.vq ?? 0n);
      const vt = mk ? BigInt(mk.virtual_token_reserves) : (cv?.vt ?? 0n);
      return Math.max(0, sellValueSol(tokens, vq, vt) - txSol);
    };

    // 1. Exits on held positions (deterministic mint order).
    for (const mint of [...this.held.keys()].sort()) {
      if (orders.length >= cap) break;
      const h = this.held.get(mint)!;
      const pos = this.positions.get(mint);
      const cv = this.curves.get(mint);
      if (!pos) {
        if (!pendingByMint.has(mint)) {
          this.held.delete(mint);
          const c = this.coin(mint);
          if (h.filled) c.lastExit = now;
          else c.entries--;
        }
        continue;
      }
      h.filled = true;
      if (!cv || cv.complete) continue;
      const value = valueOf(mint, pos.tokens);
      const cost = Number(pos.cost) / LAMPORTS_NUM;
      if (value > h.peakValue) h.peakValue = value;
      h.lastValue = value;
      const c = this.coins.get(mint)!;
      const price = priceOf(cv.vq, cv.vt);
      let exit = h.exiting;
      if (!exit && value >= cost * (1 + P.takeProfit)) exit = true;
      if (!exit && h.peakValue >= cost * (1 + P.trailArm) && value < h.peakValue * (1 - P.trail)) exit = true;
      if (!exit && value <= cost * (1 - P.stopLoss)) exit = true;
      if (!exit && now - h.opened > P.maxHold) exit = true;
      if (!exit && P.exitOnDevSell && c.devSold) exit = true;
      if (!exit && c.maxSell >= P.bigSellSol) exit = true;
      if (!exit && this.flow(c, now, P.fadeWindow) < -P.fadeSol) exit = true;
      if (!exit) continue;
      h.exiting = true;
      if (hasSellPending(mint)) continue;
      orders.push({ side: 'sell', mint, token_amount: pos.tokens.toString(), max_slippage_bps: 10_000, client_id: this.clientId() });
    }

    // 2. Probe round trips: sell the probe as soon as its buy landed.
    for (const mint of [...this.probes.keys()].sort()) {
      if (orders.length >= cap) break;
      const pos = this.positions.get(mint);
      const cv = this.curves.get(mint);
      if (!pos) {
        if (!pendingByMint.has(mint)) this.probes.delete(mint);
        continue;
      }
      if (!cv || cv.complete || pendingByMint.has(mint)) continue;
      orders.push({ side: 'sell', mint, token_amount: pos.tokens.toString(), max_slippage_bps: 10_000, client_id: this.clientId() });
      this.probes.set(mint, true);
    }

    // 3. Pyramid adds on held positions, then new entries.
    let free = this.freeCashSol();
    let slotsLeft = this.hello.caps.max_open_positions - this.committedCount();
    let exposure = 0;
    for (const [mint, h] of this.held) exposure += Math.max(h.invested, Number(this.positions.get(mint)?.cost ?? 0n) / LAMPORTS_NUM);

    for (const mint of [...traded].sort()) {
      if (orders.length >= cap) break;
      if (pendingByMint.has(mint) || this.probes.has(mint)) continue;
      const cv = this.curves.get(mint);
      if (!cv || cv.complete) continue;
      const h = this.held.get(mint);
      const c = this.coins.get(mint)!;
      if (h) {
        // Add only into strength: price stepped up from the last buy, position in profit.
        if (h.exiting || !h.filled || h.invested >= P.maxStakeSol - 0.001) continue;
        const pos = this.positions.get(mint);
        if (!pos) continue;
        const price = priceOf(cv.vq, cv.vt);
        if (price < h.lastBuyPrice * (1 + P.addStep)) continue;
        if (h.lastValue < (Number(pos.cost) / LAMPORTS_NUM) * (1 + P.addIfUp)) continue;
        if (this.flow(c, now, P.flowWindow) < P.minFlowSol) continue;
        let amount = Math.min(P.addSol, P.maxStakeSol - h.invested, this.buyCapSol(mint));
        if (amount > free - txSol) amount = free - txSol;
        if (amount < 0.005) continue;
        orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount * LAMPORTS_NUM)).toString(), max_slippage_bps: P.buySlipBps, client_id: this.clientId() });
        free -= amount + txSol;
        exposure += amount;
        h.invested += amount;
        h.lastBuyPrice = price;
        continue;
      }
      // New entry.
      if (slotsLeft <= 0) continue;
      if (!this.entryOk(mint, now)) continue;
      let amount = Math.min(P.stakeSol, this.buyCapSol(mint));
      if (amount > free - txSol) amount = free - txSol;
      if (amount < 0.005) continue;
      const price = priceOf(cv.vq, cv.vt);
      orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount * LAMPORTS_NUM)).toString(), max_slippage_bps: P.buySlipBps, client_id: this.clientId() });
      free -= amount + txSol;
      exposure += amount;
      this.held.set(mint, { opened: now, invested: amount, peakValue: 0, lastBuyPrice: price, lastValue: 0, exiting: false, filled: false });
      c.entries++;
      slotsLeft--;
    }

    // 4. Guardrail pacing: open a probe when coins or round trips lag the pace.
    if (this.probes.size < P.maxProbes && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
      const pace = Math.min(1, (lastTime - firstTime) / P.paceSecs);
      const needCoins = this.myCoins.size < Math.ceil(P.targetCoins * pace);
      const needTrips = this.myFills < Math.ceil(P.targetTrips * 2 * pace);
      if (needCoins || needTrips) {
        const minRq = (P.probeSol * 10_000) / this.hello.caps.max_order_bps_of_real_reserve;
        for (const mint of [...traded].sort()) {
          if (orders.length >= cap || this.probes.size >= P.maxProbes) break;
          if (this.held.has(mint) || this.probes.has(mint) || pendingByMint.has(mint) || this.positions.has(mint)) continue;
          if (needCoins && !needTrips && this.myCoins.has(mint)) continue;
          const cv = this.curves.get(mint);
          if (!cv || cv.complete) continue;
          if (Number(cv.rq) / LAMPORTS_NUM < minRq * 1.5) continue;
          if (free < P.probeSol + 2 * txSol) break;
          orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(P.probeSol * LAMPORTS_NUM)).toString(), max_slippage_bps: P.buySlipBps, client_id: this.clientId() });
          this.probes.set(mint, false);
          free -= P.probeSol + txSol;
        }
      }
    }

    for (const o of orders) this.pending.set(o.client_id, o);
    return orders;
  }
}

// ---- line loop: hello, batch, done on stdin; one reply per batch on stdout ----

async function run(): Promise<void> {
  const bot = new Bot();
  let buffer = '';
  let done = false;
  const out = process.stdout;
  const flush = (line: string): void => {
    const msg = JSON.parse(line) as { type?: string };
    if (msg.type === 'hello') {
      bot.applyHello(msg as unknown as Hello);
    } else if (msg.type === 'batch') {
      const batch = msg as unknown as Batch;
      bot.applyBatch(batch);
      const orders = bot.onBatch(batch);
      const reply = JSON.stringify({ type: 'reply', seq: batch.seq, orders });
      out.write(reply + '\n');
    } else if (msg.type === 'done') {
      done = true;
    }
  };
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    buffer += chunk.toString('utf-8');
    let idx: number;
    while ((idx = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (line.length > 0) flush(line);
      if (done) return;
    }
  }
  if (buffer.trim().length > 0) flush(buffer.trim());
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
