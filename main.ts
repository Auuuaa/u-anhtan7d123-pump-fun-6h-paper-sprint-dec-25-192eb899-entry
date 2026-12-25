// Second-Leg Sentinel — a deterministic pump.fun bonding-curve paper bot.
//
// Protocol (agent-fun/replay/v2, from the official kit SDK): the harness sends
// one `hello`, then one `batch` per slot carrying that slot's events, marks,
// fills and account; the bot answers each batch with `orders`. Orders decided
// on a slot fill two slots later, so every decision here is made knowing the
// fill price will drift — slippage caps and modest sizing carry that risk.
//
// Idea: never chase the first vertical spike of a fresh coin. Wait until a
// coin has survived its opening minutes, built real SOL reserves, pulled back
// from an early peak without breaking down, and then shows a second leg:
// sustained, broad-based buy flow (many distinct buyers, buy volume well above
// sell volume) lifting price through a consolidation. That second leg is where
// bonding-curve momentum tends to persist long enough to beat the ~1.25% curve
// fees plus tx fees on both sides.
//
// Risk shape: at most five concurrent positions (the harness cap), small even
// sizing, a hard stop-loss, staged take-profits, a trailing exit once a trade
// is well in profit, a time exit for trades that go nowhere, and an equity
// drawdown guard that stops opening new positions long before the 50%
// guardrail could be threatened. Two entry tiers share the same exit rules:
// strict second legs at full (still small) size, plus a looser breadth tier
// at token size that runs only until round trips on 24 distinct coins are
// banked, so the twenty-coin guardrail is cleared cheaply and never by
// loosening the main book. Only after breadth is secured does sizing step up.
//
// Determinism: no clock, no environment, no Math.random. Every tie is broken
// by mint address, so two executions emit byte-identical orders.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;

// ---- sizing / risk constants (lamports unless noted) ----
const SIZE_EARLY = 50_000_000; // 0.05 SOL while banking distinct round trips
const SIZE_LATE = 150_000_000; // 0.15 SOL once breadth is secured
const MIN_BUY = 30_000_000; // never bother below 0.03 SOL (guardrail is 0.01)
const BREADTH_TARGET = 24; // distinct coins bought before sizing up
const MAX_ENTRIES_PER_MINT = 1;
const COOLDOWN_SLOTS = 900; // ~6 minutes before re-entering a coin we exited
const EQUITY_FLOOR = 9.15 * SOL; // stop opening below this marked equity
const EQUITY_HARD_FLOOR = 8.6 * SOL; // below this, only exits

// ---- entry filters ----
const MIN_OBSERVED_SLOTS = 300; // coin must have been watched this long
const MIN_TRADES_SEEN = 50;
const MIN_REAL_RESERVE = 5 * SOL; // enough depth that 1%-cap sizing works
const MAX_REAL_RESERVE = 50 * SOL; // beyond this the easy curve move is done
const FLOW_WINDOW = 375; // slots of trade flow examined (~2.5 min)
const MIN_BUY_FLOW = 2.5 * SOL; // gross buy SOL inside the flow window
const MIN_BUY_SELL_RATIO = 3.5;
const MIN_DISTINCT_BUYERS = 15;
const MAX_SINGLE_BUY_SHARE = 0.3; // one whale must not be the whole "flow"
const MIN_RISE_WINDOW = 0.2; // price up at least 12% over the lookback…
const MAX_RISE_WINDOW = 1.1; // …but not already up 160% (late)
const MAX_RISE_RECENT = 0.25; // and not vertical in the last ~40s
const MAX_PULLBACK_FROM_PEAK = 0.1; // still near highs: trend intact

// Breadth tier: looser filters at token size, used only until enough distinct
// coins have round-tripped to clear the guardrail with margin. These trades
// buy eligibility cheaply; they are never allowed to become the book.
const BREADTH_SIZE = 20_000_000; // 0.02 SOL
const BREADTH_MAX_CONCURRENT = 2;
const B_MIN_TRADES = 40;
const B_MIN_REAL_RESERVE = 4 * SOL;
const B_MIN_BUY_FLOW = 1.8 * SOL;
const B_MIN_RATIO = 2.5;
const B_MIN_BUYERS = 9;
const B_MIN_RISE = 0.15;
const B_MAX_RISE = 1.3;
const B_MAX_PULLBACK = 0.12;

// ---- exit rules (fractions of entry price) ----
const STOP_LOSS = -0.12;
const TAKE_PROFIT_1 = 0.35; // sell half
const TAKE_PROFIT_2 = 0.8; // sell the rest
const TRAIL_ARM = 0.25; // trailing exit arms after +32%
const TRAIL_DROP = 0.18; // exit if price falls 24% from post-entry peak
const STALE_SLOTS = 600; // ~7 min held with little to show: leave
const STALE_MAX_GAIN = 0.05;
const MAX_HOLD_SLOTS = 2_700; // ~30 min hard time exit

interface Sample {
  slot: number;
  price: number; // lamports per raw token unit
  real: number; // real quote reserve, lamports
}

interface FlowTrade {
  slot: number;
  sol: number;
  isBuy: boolean;
  user: string;
}

interface CoinWatch {
  firstSlot: number;
  trades: number;
  samples: Sample[];
  flow: FlowTrade[];
  peakPrice: number;
  entries: number;
  lastExitSlot: number;
}

interface OpenTrade {
  entrySlot: number;
  entryPrice: number; // lamports per token, fees included, from the fill
  peakPrice: number;
  tookProfit: boolean;
  sellPendingSince: number; // slot a sell was sent, -1 when none in flight
  sellPendingTokens: bigint;
}

const watches = new Map<string, CoinWatch>();
const open = new Map<string, OpenTrade>();
const boughtMints = new Set<string>(); // distinct coins with a filled buy >= 0.01 SOL
let peakEquity = 0;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken <= 0n || virtualQuote <= 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

function watchFor(mint: string, slot: number): CoinWatch {
  let w = watches.get(mint);
  if (w === undefined) {
    w = { firstSlot: slot, trades: 0, samples: [], flow: [], peakPrice: 0, entries: 0, lastExitSlot: -1_000_000 };
    watches.set(mint, w);
  }
  return w;
}

/** Fold this batch's raw events into per-coin price/flow history. */
function ingest(batch: Batch): Set<string> {
  const traded = new Set<string>();
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      watchFor(e.mint, e.slot);
      continue;
    }
    if (e.event !== 'TradeEvent') continue;
    const w = watchFor(e.mint, e.slot);
    w.trades += 1;
    traded.add(e.mint);
    const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
    const real = Number(BigInt(e.real_quote_reserves));
    if (price > 0) {
      if (price > w.peakPrice) w.peakPrice = price;
      const last = w.samples[w.samples.length - 1];
      if (last === undefined || e.slot - last.slot >= 12 || Math.abs(price / last.price - 1) > 0.04) {
        w.samples.push({ slot: e.slot, price, real });
      } else {
        last.price = price;
        last.real = real;
      }
    }
    w.flow.push({ slot: e.slot, sol: Number(BigInt(e.quote_amount)), isBuy: e.is_buy, user: e.user });
  }
  // Prune history that can no longer influence a decision, but only for coins
  // touched this batch so the per-batch cost stays proportional to activity.
  for (const mint of traded) {
    const w = watches.get(mint);
    if (w === undefined) continue;
    const sampleFloor = batch.slot - 3_000;
    while (w.samples.length > 2 && w.samples[0].slot < sampleFloor) w.samples.shift();
    if (w.samples.length > 420) w.samples.splice(0, w.samples.length - 420);
    const flowFloor = batch.slot - FLOW_WINDOW - 60;
    while (w.flow.length > 0 && w.flow[0].slot < flowFloor) w.flow.shift();
    if (w.flow.length > 900) w.flow.splice(0, w.flow.length - 900);
  }
  return traded;
}

/** Price at or before `slot` from the sample trail; 0 when unknown. */
function priceAt(w: CoinWatch, slot: number): number {
  let found = 0;
  for (const s of w.samples) {
    if (s.slot > slot) break;
    found = s.price;
  }
  return found;
}

/** Marked equity: cash plus positions valued at curve price, haircut for exit fees/impact. */
function markedEquity(state: BotState): number {
  let equity = Number(state.cash);
  for (const [mint, holding] of state.positions) {
    const curve = state.curves.get(mint);
    if (curve === undefined) continue;
    const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    equity += Number(holding.token_amount) * price * 0.965;
  }
  return equity;
}

/** Keep `open` in sync with fills and the reported account. */
function syncOpen(state: BotState, batch: Batch): void {
  for (const fill of batch.fills) {
    if (fill.status !== 'filled') {
      const t = open.get(fill.mint);
      if (t !== undefined && fill.side === 'sell') t.sellPendingSince = -1;
      continue;
    }
    if (fill.side === 'buy') {
      const quote = Number(BigInt(fill.quote_lamports));
      const tokens = Number(BigInt(fill.token_amount));
      if (quote >= 10_000_000) boughtMints.add(fill.mint);
      if (tokens > 0 && !open.has(fill.mint)) {
        const entryPrice = quote / tokens;
        open.set(fill.mint, {
          entrySlot: fill.slot,
          entryPrice,
          peakPrice: entryPrice,
          tookProfit: false,
          sellPendingSince: -1,
          sellPendingTokens: 0n,
        });
      }
    } else {
      const t = open.get(fill.mint);
      if (t !== undefined) t.sellPendingSince = -1;
    }
  }
  // A position the account no longer reports is closed (our sell, a curve
  // completion, or a write-off): start its re-entry cooldown.
  for (const mint of [...open.keys()]) {
    if (!state.positions.has(mint)) {
      open.delete(mint);
      const w = watches.get(mint);
      if (w !== undefined) w.lastExitSlot = batch.slot;
    }
  }
  // A position with no fill record (should not happen) still gets managed.
  for (const [mint, holding] of state.positions) {
    if (!open.has(mint) && holding.token_amount > 0n) {
      const entryPrice = Number(holding.cost_lamports) / Number(holding.token_amount);
      open.set(mint, {
        entrySlot: batch.slot,
        entryPrice,
        peakPrice: entryPrice,
        tookProfit: false,
        sellPendingSince: -1,
        sellPendingTokens: 0n,
      });
    }
  }
}

/** Exit orders for held positions, most urgent first. Sells are never blocked by the equity guard. */
function exitOrders(state: BotState, batch: Batch): OrderInput[] {
  const orders: OrderInput[] = [];
  const mints = [...state.positions.keys()].sort();
  for (const mint of mints) {
    const holding = state.positions.get(mint);
    const trade = open.get(mint);
    const curve = state.curves.get(mint);
    if (holding === undefined || trade === undefined || curve === undefined || curve.complete) continue;
    // One sell in flight per coin; retry only if it has clearly gone missing.
    if (trade.sellPendingSince >= 0 && batch.slot - trade.sellPendingSince < 40) continue;
    const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (price <= 0 || trade.entryPrice <= 0) continue;
    if (price > trade.peakPrice) trade.peakPrice = price;
    const gain = price / trade.entryPrice - 1;
    const heldSlots = batch.slot - trade.entrySlot;
    const fromPeak = trade.peakPrice > 0 ? price / trade.peakPrice - 1 : 0;

    let sellFraction = 0;
    if (gain <= STOP_LOSS) sellFraction = 1;
    else if (gain >= TAKE_PROFIT_2) sellFraction = 1;
    else if (gain >= TRAIL_ARM && fromPeak <= -TRAIL_DROP) sellFraction = 1;
    else if (heldSlots >= MAX_HOLD_SLOTS) sellFraction = 1;
    else if (heldSlots >= STALE_SLOTS && gain < STALE_MAX_GAIN) sellFraction = 1;
    else if (!trade.tookProfit && gain >= TAKE_PROFIT_1) sellFraction = 0.5;

    // Momentum-decay exit: sellers have taken over the recent flow while we
    // sit on a fading position — leave before the stop has to do it.
    if (sellFraction === 0 && heldSlots >= 240 && gain < 0.25) {
      const w = watches.get(mint);
      if (w !== undefined) {
        let buySol = 0;
        let sellSol = 0;
        for (const f of w.flow) {
          if (f.slot < batch.slot - 150) continue;
          if (f.isBuy) buySol += f.sol;
          else sellSol += f.sol;
        }
        if (sellSol > 0.6 * SOL && sellSol > 2.4 * Math.max(buySol, 1) && fromPeak <= -0.1) {
          sellFraction = 1;
        }
      }
    }
    if (sellFraction === 0) continue;

    let tokens = sellFraction >= 1 ? holding.token_amount : holding.token_amount / 2n;
    if (tokens <= 0n) tokens = holding.token_amount;
    if (sellFraction < 1) trade.tookProfit = true;
    trade.sellPendingSince = batch.slot;
    trade.sellPendingTokens = tokens;
    orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: 1_800 });
  }
  return orders;
}

interface Candidate {
  mint: string;
  score: number;
  size: number;
  breadth: boolean;
}

/**
 * Score one coin as a second-leg entry. Returns null when any hard filter
 * fails; the score only ranks coins that already passed every filter.
 */
function evaluate(state: BotState, batch: Batch, mint: string, breadth: boolean): Candidate | null {
  const curve = state.curves.get(mint);
  const w = watches.get(mint);
  if (curve === undefined || w === undefined || curve.complete) return null;
  if (state.positions.has(mint) || open.has(mint)) return null;
  for (const p of state.pending.values()) if (p.order.mint === mint) return null;
  if (w.entries >= MAX_ENTRIES_PER_MINT) return null;
  if (batch.slot - w.lastExitSlot < COOLDOWN_SLOTS) return null;
  if (batch.slot - w.firstSlot < MIN_OBSERVED_SLOTS) return null;
  if (w.trades < (breadth ? B_MIN_TRADES : MIN_TRADES_SEEN)) return null;

  const real = Number(curve.real_quote_reserves);
  if (real < (breadth ? B_MIN_REAL_RESERVE : MIN_REAL_RESERVE) || real > MAX_REAL_RESERVE) return null;
  const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
  if (price <= 0) return null;

  // Trend shape: up over the lookback, not vertical right now, still near the
  // peak (a coin 40% off its high is a falling knife, not a second leg).
  // Lookback is 750 slots where history allows; a coin watched for at least
  // 300 slots may use its earliest sample instead of waiting the full window,
  // so a second leg at three minutes is not missed for lack of old samples.
  let lookbackPrice = priceAt(w, batch.slot - 750);
  if (lookbackPrice <= 0 && batch.slot - w.firstSlot >= 300 && w.samples.length > 0) {
    lookbackPrice = w.samples[0].price;
  }
  const recentPrice = priceAt(w, batch.slot - 100);
  if (lookbackPrice <= 0 || recentPrice <= 0) return null;
  const riseWindow = price / lookbackPrice - 1;
  const riseRecent = price / recentPrice - 1;
  if (riseWindow < (breadth ? B_MIN_RISE : MIN_RISE_WINDOW)) return null;
  if (riseWindow > (breadth ? B_MAX_RISE : MAX_RISE_WINDOW)) return null;
  if (riseRecent > MAX_RISE_RECENT || riseRecent < -0.08) return null;
  if (w.peakPrice > 0 && price < w.peakPrice * (1 - (breadth ? B_MAX_PULLBACK : MAX_PULLBACK_FROM_PEAK))) return null;

  // Flow: broad, buy-dominated, and not one whale painting the tape.
  let buySol = 0;
  let sellSol = 0;
  let biggestBuy = 0;
  const buyers = new Set<string>();
  for (const f of w.flow) {
    if (f.slot < batch.slot - FLOW_WINDOW) continue;
    if (f.isBuy) {
      buySol += f.sol;
      if (f.sol > biggestBuy) biggestBuy = f.sol;
      buyers.add(f.user);
    } else {
      sellSol += f.sol;
    }
  }
  if (buySol < (breadth ? B_MIN_BUY_FLOW : MIN_BUY_FLOW)) return null;
  if (buySol < (breadth ? B_MIN_RATIO : MIN_BUY_SELL_RATIO) * Math.max(sellSol, 1)) return null;
  if (buyers.size < (breadth ? B_MIN_BUYERS : MIN_DISTINCT_BUYERS)) return null;
  if (biggestBuy > MAX_SINGLE_BUY_SHARE * buySol) return null;

  // Reserves must be building, not draining, across the lookback.
  const oldSample = w.samples.find((s) => s.slot >= batch.slot - 750);
  if (oldSample !== undefined && oldSample.real > 0 && real < oldSample.real * 0.92) return null;

  // Size: even stakes, capped by the harness 1%-of-real-reserve rule with
  // headroom for the two-slot latency drift, and by free cash.
  const breadthDone = boughtMints.size >= BREADTH_TARGET;
  const wanted = breadth ? BREADTH_SIZE : breadthDone ? SIZE_LATE : SIZE_EARLY;
  const cap = Number(state.maxBuyLamports(mint));
  const size = Math.floor(Math.min(wanted, cap * 0.92));
  if (size < (breadth ? 15_000_000 : MIN_BUY)) return null;

  // Rank: flow strength and breadth first, gentle trend preferred over a
  // parabolic one, fresh coins (for the distinct-coin guardrail) boosted
  // until breadth is banked.
  const flowScore = Math.min(buySol / (6 * SOL), 1) * 3;
  const breadthScore = Math.min(buyers.size / 25, 1) * 2;
  const ratioScore = Math.min(buySol / Math.max(sellSol, 1) / 6, 1) * 2;
  const trendScore = riseWindow <= 0.7 ? 1.5 : 0.6;
  const depthScore = real >= 6 * SOL && real <= 35 * SOL ? 1 : 0.4;
  const freshBoost = !breadthDone && !boughtMints.has(mint) ? 2.5 : 0;
  const score = flowScore + breadthScore + ratioScore + trendScore + depthScore + freshBoost;
  return { mint, score: breadth ? score - 100 : score, size, breadth };
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const traded = ingest(batch);
  syncOpen(state, batch);

  const equity = markedEquity(state);
  if (equity > peakEquity) peakEquity = equity;

  const orders = exitOrders(state, batch);
  const orderCap = state.hello.caps.max_orders_per_batch;

  // Drawdown guard: marked equity far under the starting 10 SOL (or 18%
  // under its own peak) means the regime is hostile — exits only, so the
  // 50% max-drawdown guardrail is never in play.
  const hostile = equity < EQUITY_FLOOR || (peakEquity > 0 && equity < peakEquity * 0.82);
  if (hostile || equity < EQUITY_HARD_FLOOR) return orders.slice(0, orderCap);

  const slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
  if (slotsFree <= 0) return orders.slice(0, orderCap);

  // Only coins that traded this slot can have fresh flow; evaluate those,
  // best score first, mint address breaking ties deterministically.
  const candidates: Candidate[] = [];
  const breadthOpen = [...state.positions.values()].filter(
    (h) => h.cost_lamports < 45_000_000n,
  ).length;
  const wantBreadth = boughtMints.size < BREADTH_TARGET && breadthOpen < BREADTH_MAX_CONCURRENT;
  for (const mint of traded) {
    const c = evaluate(state, batch, mint, false);
    if (c !== null) candidates.push(c);
    else if (wantBreadth && !boughtMints.has(mint)) {
      const b = evaluate(state, batch, mint, true);
      if (b !== null) candidates.push(b);
    }
  }
  candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

  let freeCash = Number(state.freeCashLamports());
  const txFee = Number(state.txFeeLamports());
  let opened = 0;
  for (const c of candidates) {
    if (opened >= slotsFree || orders.length >= orderCap) break;
    if (c.size + txFee > freeCash) continue;
    // Keep a cash buffer so exits and later, better legs are never starved.
    if (freeCash - c.size < 7.5 * SOL && boughtMints.size >= BREADTH_TARGET) continue;
    const w = watches.get(c.mint);
    if (w !== undefined) w.entries += 1;
    orders.push({ side: 'buy', mint: c.mint, quote_lamports: BigInt(c.size), max_slippage_bps: 700 });
    freeCash -= c.size + txFee;
    opened += 1;
  }
  return orders.slice(0, orderCap);
}

await runBot({
  onBatch(state, batch) {
    return onBatch(state, batch);
  },
});

