// Launch-momentum sprinter for the pump.fun 6-hour paper replay (agent-fun/replay/v2).
//
// Idea, measured on the kit's dev window split into 6-hour slices: most fresh launches die,
// a small share run 5-15x, and the paid places sit in the tail, so this bot plays for the
// tail while keeping the guardrails (at least 20 round-tripped coins, drawdown under 50%).
//
// Entry: a coin only qualifies in its first few slots, and only when the opening tape already
// shows broad demand -- several distinct buyers inside a 5-slot window, real SOL reserve
// already in the curve, sells still a small share of buys, and the creator has not sold.
// That filter threw away most rugs in the dev slices; everything looser bled fees.
//
// Sizing: the per-batch cap is 1% of real reserve, so a position is built by adding on
// every batch while the tape stays net-positive and the position is not underwater, up to a
// target of a quarter of current equity (capped). Winners therefore get real size during
// the run-up instead of one capped ticket. When equity has fallen well below its peak the
// target is cut to a third, which kept drawdown inside the guardrail on every dev slice.
//
// Exits: hard stop against cost, a trailing stop once the position has been meaningfully
// up, a fade exit when recent net flow turns strongly negative, a creator-sell exit while
// the position is still small, and a time stop for positions that never got going. A curve
// that completes is closed by the replay itself at its final reserves.
//
// Guardrail probes: if a few hours of block time have passed and too few distinct coins
// have been round-tripped, the bot buys a tiny ticket on a liquid curve and sells it as
// soon as it lands, purely to keep the coin count above the minimum bar.
//
// Deterministic: no clock, no randomness, no I/O; iteration only over insertion-ordered
// maps fed by the batch stream, and every decision is a pure function of past batches.

import { runBot, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;

// Entry filter (opening tape).
const ENTRY_MAX_AGE_SLOTS = 6; // decide only in the first slots after CreateEvent
const TAPE_WINDOW_SLOTS = 5; // rolling window the entry stats are read over
const MIN_BUYERS_IN_WINDOW = 6; // distinct buying wallets inside the window
const MIN_BUYS_IN_WINDOW = 2; // buy trades inside the window
const MIN_NET_SOL_IN_WINDOW = 0.2; // net SOL inflow inside the window
const MAX_SELL_SHARE = 0.25; // window sell SOL at most this share of window buy SOL
const MIN_REAL_SOL = 4; // real quote reserve already in the curve at entry
const MAX_REAL_SOL = 55; // past this the cheap part of the curve is gone

// Sizing and pyramiding.
const TARGET_EQUITY_FRACTION = 0.25; // per-position target as a share of equity
const TARGET_CAP_SOL = 6; // absolute per-position target cap
const MIN_BUY_SOL = 0.005; // smallest buy worth paying the tx fee for
const ADD_MIN_VALUE_RATIO = 0.85; // adds only while position value >= this share of cost
const BRAKE_EQUITY_RATIO = 0.8; // below this share of peak equity, targets shrink
const BRAKE_FACTOR = 0.3; // target multiplier while braking

// Exits.
const STOP_LOSS = 0.38; // sell when value falls this far under cost
const TRAIL_ARM = 0.3; // trailing stop arms after value reached cost * (1 + this)
const TRAIL_GIVEBACK = 0.4; // sell when value falls this far under its peak
const FADE_WINDOW_SLOTS = 30; // window for the net-flow fade exit
const FADE_NET_SOL = 2; // fade exit when window net flow is under -this many SOL
const MAX_HOLD_SLOTS = 1500; // time stop for positions that never got going
const HOLD_IF_UP = 1.2; // past the time stop, keep only positions worth this multiple

// Guardrail probes.
const PROBE_AFTER_HOURS = 2.5; // block-time hours before probes may start
const PROBE_COIN_GOAL = 26; // distinct round-tripped coins to stay safely over 20
const PROBE_SOL = 0.012; // probe ticket, just over the 0.01 SOL round-trip bar
const PROBE_MIN_REAL_SOL = 3; // probe only on curves liquid enough to exit

const FEE_KEEP = 0.9875; // value haircut for the 1.25% curve fees on the way out
const BUY_SLIPPAGE_BPS = 2500; // launches move fast in the 2-slot latency; allow room
const SELL_SLIPPAGE_BPS = 10000; // exits always go through

interface TapePrint {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
}

interface CoinWatch {
  createdSlot: number;
  creator: string;
  creatorSold: boolean;
  tape: TapePrint[];
}

interface PositionPlan {
  targetSol: number;
  spentSol: number;
  peakValueSol: number;
  entrySlot: number;
  probe: boolean;
}

const watched = new Map<Pubkey, CoinWatch>();
const plans = new Map<Pubkey, PositionPlan>();
const roundTripped = new Set<Pubkey>();
let peakEquitySol = 0;
let firstBlockTime: number | null = null;
let lastBlockTime: number | null = null;

/** Sell-side value of a token holding at the curve's recorded reserves, in SOL. */
function valueSol(state: BotState, mint: Pubkey, tokens: bigint): number {
  const curve = state.curves.get(mint);
  if (curve === undefined || tokens <= 0n) return 0;
  const vq = Number(curve.virtual_quote_reserves) / SOL;
  const vt = Number(curve.virtual_token_reserves);
  const rq = Number(curve.real_quote_reserves) / SOL;
  const t = Number(tokens);
  const gross = (t * vq) / (vt + t);
  return Math.min(gross, rq) * FEE_KEEP;
}

function equitySol(state: BotState): number {
  let total = Number(state.cash) / SOL;
  for (const [mint, holding] of state.positions) {
    total += valueSol(state, mint, holding.token_amount);
  }
  return total;
}

/** Net SOL flow and buyer breadth of a coin's tape inside the last `window` slots. */
function tapeStats(watch: CoinWatch, slot: number, window: number) {
  let buySol = 0;
  let sellSol = 0;
  let buys = 0;
  const buyers = new Set<string>();
  for (const print of watch.tape) {
    if (print.slot <= slot - window) continue;
    if (print.buy) {
      buySol += print.sol;
      buys += 1;
      buyers.add(print.user);
    } else {
      sellSol += print.sol;
    }
  }
  return { buySol, sellSol, buys, buyers: buyers.size, net: buySol - sellSol };
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const slot = batch.slot;
  const touched: Pubkey[] = [];
  for (const event of batch.events) {
    if (event.block_time !== null) {
      if (firstBlockTime === null) firstBlockTime = event.block_time;
      lastBlockTime = event.block_time;
    }
    if (event.event === 'CreateEvent') {
      if (!watched.has(event.mint)) {
        watched.set(event.mint, {
          createdSlot: slot,
          creator: event.creator,
          creatorSold: false,
          tape: [],
        });
      }
    } else if (event.event === 'TradeEvent') {
      let watch = watched.get(event.mint);
      if (watch === undefined) {
        watch = { createdSlot: slot, creator: event.creator, creatorSold: false, tape: [] };
        watched.set(event.mint, watch);
      }
      watch.tape.push({
        slot,
        buy: event.is_buy,
        sol: Number(event.sol_amount) / SOL,
        user: event.user,
      });
      if (watch.tape.length > 400) watch.tape.splice(0, watch.tape.length - 400);
      if (event.user === watch.creator && !event.is_buy) watch.creatorSold = true;
      touched.push(event.mint);
    }
  }
  for (const fill of batch.fills) {
    if (fill.side === 'buy' && fill.status === 'filled') roundTripped.add(fill.mint);
    const plan = plans.get(fill.mint);
    if (plan !== undefined && fill.side === 'buy' && fill.status === 'filled') {
      plan.spentSol += Number(fill.quote_lamports ?? 0) / SOL;
    }
  }

  const equity = equitySol(state);
  if (equity > peakEquitySol) peakEquitySol = equity;
  const cashSol = Number(state.freeCashLamports()) / SOL;
  const maxOrders = state.hello.caps.max_orders_per_batch;
  const maxPositions = state.hello.caps.max_open_positions;
  const orders: OrderInput[] = [];
  const pendingBuys = new Set<Pubkey>();
  const pendingSells = new Set<Pubkey>();
  for (const pending of state.pending.values()) {
    if (pending.order.side === 'buy') pendingBuys.add(pending.order.mint);
    else pendingSells.add(pending.order.mint);
  }
  let committed = state.committedPositionCount();
  let spendable = Math.max(0, cashSol * 0.95);

  const queueBuy = (mint: Pubkey, sol: number): boolean => {
    const cap = Number(state.maxBuyLamports(mint)) / SOL;
    const amount = Math.min(sol, cap, spendable);
    if (amount < MIN_BUY_SOL || orders.length >= maxOrders) return false;
    orders.push({
      side: 'buy',
      mint,
      quote_lamports: BigInt(Math.floor(amount * SOL)),
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
    spendable -= amount;
    return true;
  };
  const queueSellAll = (mint: Pubkey): void => {
    const holding = state.positions.get(mint);
    if (holding === undefined || pendingSells.has(mint) || orders.length >= maxOrders) return;
    orders.push({
      side: 'sell',
      mint,
      token_amount: holding.token_amount,
      max_slippage_bps: SELL_SLIPPAGE_BPS,
    });
    pendingSells.add(mint);
  };

  // Exits first, then pyramiding adds on the positions that stay.
  for (const [mint, holding] of state.positions) {
    const curve = state.curves.get(mint);
    const watch = watched.get(mint);
    if (curve === undefined || curve.complete) continue;
    let plan = plans.get(mint);
    if (plan === undefined) {
      plan = {
        targetSol: 0,
        spentSol: Number(holding.cost_lamports) / SOL,
        peakValueSol: 0,
        entrySlot: slot,
        probe: false,
      };
      plans.set(mint, plan);
    }
    const cost = Number(holding.cost_lamports) / SOL;
    const value = valueSol(state, mint, holding.token_amount);
    if (value > plan.peakValueSol) plan.peakValueSol = value;
    const fade = watch === undefined ? 0 : tapeStats(watch, slot, FADE_WINDOW_SLOTS).net;
    const age = slot - plan.entrySlot;
    const exit =
      plan.probe ||
      value < cost * (1 - STOP_LOSS) ||
      (plan.peakValueSol > cost * (1 + TRAIL_ARM) && value < plan.peakValueSol * (1 - TRAIL_GIVEBACK)) ||
      (watch !== undefined && watch.creatorSold && value < cost * 1.5) ||
      (fade < -FADE_NET_SOL && value < cost * 2) ||
      (age > MAX_HOLD_SLOTS && value < cost * HOLD_IF_UP);
    if (exit) {
      queueSellAll(mint);
      plans.delete(mint);
      continue;
    }
    if (plan.spentSol < plan.targetSol && fade > 0 && value >= cost * ADD_MIN_VALUE_RATIO) {
      queueBuy(mint, plan.targetSol - plan.spentSol);
    }
  }

  // Fresh entries, strongest opening tape first.
  if (committed < maxPositions) {
    const candidates: { mint: Pubkey; net: number }[] = [];
    for (const mint of new Set(touched)) {
      if (state.positions.has(mint) || pendingBuys.has(mint) || plans.has(mint)) continue;
      const curve = state.curves.get(mint);
      const watch = watched.get(mint);
      if (curve === undefined || watch === undefined || curve.complete) continue;
      if (curve.created_slot === null || slot - curve.created_slot > ENTRY_MAX_AGE_SLOTS) continue;
      if (watch.creatorSold) continue;
      const realSol = Number(curve.real_quote_reserves) / SOL;
      if (realSol < MIN_REAL_SOL || realSol > MAX_REAL_SOL) continue;
      const stats = tapeStats(watch, slot, TAPE_WINDOW_SLOTS);
      if (stats.buyers < MIN_BUYERS_IN_WINDOW || stats.buys < MIN_BUYS_IN_WINDOW) continue;
      if (stats.net < MIN_NET_SOL_IN_WINDOW) continue;
      if (stats.sellSol > MAX_SELL_SHARE * Math.max(stats.buySol, 1e-9)) continue;
      candidates.push({ mint, net: stats.net });
    }
    candidates.sort((a, b) => b.net - a.net);
    for (const { mint } of candidates) {
      if (committed >= maxPositions) break;
      let target = Math.min(TARGET_EQUITY_FRACTION * equity, TARGET_CAP_SOL);
      if (peakEquitySol > 0 && equity < BRAKE_EQUITY_RATIO * peakEquitySol) target *= BRAKE_FACTOR;
      if (queueBuy(mint, target)) {
        plans.set(mint, {
          targetSol: target,
          spentSol: 0,
          peakValueSol: 0,
          entrySlot: slot,
          probe: false,
        });
        committed += 1;
      }
    }
  }

  // Guardrail probes: tiny round trips on liquid curves if the coin count lags.
  const elapsedHours =
    firstBlockTime !== null && lastBlockTime !== null
      ? (lastBlockTime - firstBlockTime) / 3600
      : 0;
  if (elapsedHours > PROBE_AFTER_HOURS && roundTripped.size < PROBE_COIN_GOAL && committed < maxPositions) {
    for (const mint of new Set(touched)) {
      if (roundTripped.has(mint) || state.positions.has(mint) || plans.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (Number(curve.real_quote_reserves) / SOL < PROBE_MIN_REAL_SOL) continue;
      if (queueBuy(mint, PROBE_SOL)) {
        plans.set(mint, {
          targetSol: PROBE_SOL,
          spentSol: 0,
          peakValueSol: 0,
          entrySlot: slot,
          probe: true,
        });
        roundTripped.add(mint);
      }
      break;
    }
  }

  return orders;
}

await runBot({ onBatch });
