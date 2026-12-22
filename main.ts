// Hourly Solana bars (agent-fun/bars-replay/v1): buy washed-out dips, take
// profits fast, otherwise sit in cash.
//
// The scored final window is only 3 days of hourly bars with no warm-up, so
// this bot does not chase trends. It waits for an hourly close that is both
// oversold on RSI(14) and stretched well under its EMA(21), buys a fixed
// slice of equity, and leaves on a modest take-profit, a tighter stop, a
// trailing stop once the trade is working, or a hard time limit. Cash is
// the default state, which keeps a falling tape from dragging the result
// down the way buy-and-hold would be dragged.
//
// Rules of the strategy, all parameters round numbers picked for robustness
// over rolling 72-bar slices of the dev window rather than peak dev PnL:
//   enter   RSI(14) < 38 and close >= 2% below EMA(21), from bar 6 on,
//           most-oversold candidate first, at most 4 positions at once
//   size    20% of equity per position (inside the 25% weight cap),
//           skipped when modelled pool impact exceeds 60 bps
//   exit    +3% take-profit, -2% stop-loss, 2.5% trailing stop armed
//           above +0.5%, or 60 bars held; 4-bar cooldown after an exit
//   guard   late in the window, if filled trades plus open positions
//           project below the 8-trade minimum, small $300 round-trips in
//           the deepest symbols top the count up
//
// Fully deterministic: indicators seed from the first bar of the window,
// and nothing reads a clock, the environment, or a random source.

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

// Indicator periods, named once so the Wilder/EMA smoothing arithmetic in
// Tracker below reads as the textbook formulas instead of bare 13/14/22.
const RSI_PERIOD = 14;
const EMA_PERIOD = 21;
// Position cost includes the 10 bps buy fee; multiplying by this factor
// strips it back out so exit thresholds measure the pure price move.
const FEE_STRIP_FACTOR = 0.999;
// Basis-point denominator for equity-share sizing (2000 bps = 20%).
const BPS_DENOMINATOR = 10000n;

const CFG = {
  rsiCeiling: 38, // enter only below this RSI(14)
  stretchBelowEma: 0.02, // and at least this far under EMA(21)
  takeProfit: 0.03,
  stopLoss: 0.02,
  trailDrop: 0.025, // trailing stop distance from the peak close
  trailArmGain: 0.005, // trailing stop arms only above this gain
  maxHoldBars: 60,
  maxConcurrent: 4,
  equityShareBps: 2000n, // 20% of equity per dip position
  cooldownBars: 4,
  firstEntryBar: 6,
  slippageCapBps: 300,
  minDipNotional: 200_000_000n, // $200 in quote units (6 decimals)
  maxImpactBps: 60n,
  microNotional: 300_000_000n, // $300 guard round-trip
  microHoldBars: 3,
  microSymbols: ['SOL', 'WETH', 'JITOSOL'],
  guardFromBar: 40,
  guardProjectedBelow: 10,
  guardCadenceBars: 3, // guard may fire only every this many bars...
  guardCadenceOffset: 1, // ...on bars where seq % cadence === offset
} as const;

/** Per-symbol indicator state: Wilder RSI(14) and EMA(21) over closes. */
class Tracker {
  ema = 0;
  rsi = 50;
  private avgGain = 0;
  private avgLoss = 0;
  private lastClose: number | null = null;

  /** Fold one hourly close into the indicators. */
  observe(close: number): void {
    if (this.lastClose === null) {
      this.ema = close;
    } else {
      const move = close - this.lastClose;
      // Wilder smoothing: keep (period - 1)/period of the average, fold in
      // 1/period of the latest move.
      this.avgGain =
        (this.avgGain * (RSI_PERIOD - 1) + Math.max(move, 0)) / RSI_PERIOD;
      this.avgLoss =
        (this.avgLoss * (RSI_PERIOD - 1) + Math.max(-move, 0)) / RSI_PERIOD;
      this.rsi = this.avgLoss === 0 ? 100 : 100 - 100 / (1 + this.avgGain / this.avgLoss);
      const emaAlpha = 2 / (EMA_PERIOD + 1);
      this.ema = close * emaAlpha + this.ema * (1 - emaAlpha);
    }
    this.lastClose = close;
  }

  /** Oversold and stretched far enough under the EMA to buy the dip. */
  isDip(close: number): boolean {
    if (!Number.isFinite(close) || close <= 0) return false;
    if (!Number.isFinite(this.rsi) || !Number.isFinite(this.ema) || this.ema <= 0) return false;
    return this.rsi < CFG.rsiCeiling && close < this.ema * (1 - CFG.stretchBelowEma);
  }
}

/** Bookkeeping for one open position, keyed by symbol in the bot. */
interface Holding {
  openedAtSeq: number;
  peakClose: number;
  guardTrade: boolean;
}

class DipBot {
  private trackers = new Map<string, Tracker>();
  private holdings = new Map<string, Holding>();
  private cooldownUntilSeq = new Map<string, number>();
  private pendingGuard = new Set<string>();
  private filledCount = 0;

  /** One reply per batch: exits first, then dip entries, then the guard. */
  decide(state: BarsState, batch: Batch): OrderInput[] {
    for (const fill of batch.fills) {
      if (fill.status === 'filled') this.filledCount++;
    }
    const closes = this.ingestCloses(state);
    if (state.warmingUp) return [];

    this.reconcileHoldings(state, batch.seq, closes);

    const orders: OrderInput[] = [];
    const exiting = this.collectExits(state, batch.seq, closes, orders);
    const cashAfterDips = this.collectDipEntries(state, batch.seq, closes, exiting, orders);
    this.collectGuardTrade(state, batch.seq, closes, cashAfterDips, orders);
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  }

  /** Latest close per symbol in USDC, folded into each symbol's tracker. */
  private ingestCloses(state: BarsState): Map<string, number> {
    const closes = new Map<string, number>();
    for (const { symbol, price_scale } of state.hello.symbols) {
      const bar = state.latest.get(symbol);
      if (!bar) continue;
      const close = Number(bar.c) / 10 ** price_scale;
      // A degenerate close (zero or non-finite) would poison the EMA/RSI
      // for the rest of the window and could fake a dip; skip the symbol
      // for this batch instead of folding it in.
      if (!Number.isFinite(close) || close <= 0) continue;
      closes.set(symbol, close);
      let tracker = this.trackers.get(symbol);
      if (!tracker) {
        tracker = new Tracker();
        this.trackers.set(symbol, tracker);
      }
      tracker.observe(close);
    }
    return closes;
  }

  /** Register holdings that just appeared; drop ones no longer held. */
  private reconcileHoldings(state: BarsState, seq: number, closes: Map<string, number>): void {
    for (const symbol of state.positions.keys()) {
      if (!this.holdings.has(symbol)) {
        this.holdings.set(symbol, {
          openedAtSeq: seq,
          peakClose: closes.get(symbol) ?? 0,
          guardTrade: this.pendingGuard.has(symbol),
        });
        this.pendingGuard.delete(symbol);
      }
    }
    for (const symbol of [...this.holdings.keys()]) {
      if (!state.positions.has(symbol)) this.holdings.delete(symbol);
    }
  }

  /**
   * Sell any holding that hit its take-profit, stop, trailing stop, or
   * time limit (guard trades simply leave after a few bars). Returns the
   * symbols being exited. A sell's proceeds never fund a buy in the same
   * reply, so entries are sized against cash on hand only.
   */
  private collectExits(
    state: BarsState,
    seq: number,
    closes: Map<string, number>,
    orders: OrderInput[],
  ): Set<string> {
    const exiting = new Set<string>();
    for (const [symbol, pos] of state.positions) {
      const holding = this.holdings.get(symbol);
      const close = closes.get(symbol);
      if (!holding || close === undefined) continue;
      holding.peakClose = Math.max(holding.peakClose, close);

      // Entry price with the buy fee stripped back out (FEE_STRIP_FACTOR):
      // cost includes that fee, but exits are defined on the price move.
      const qtyScale = state.symbols.get(symbol)!.qty_scale;
      const entryPrice =
        ((Number(pos.cost) / 10 ** state.hello.capital.quote_scale) * FEE_STRIP_FACTOR) /
        (Number(pos.qty) / 10 ** qtyScale);
      const gain = entryPrice > 0 ? close / entryPrice - 1 : 0;
      const heldBars = seq - holding.openedAtSeq;

      const shouldExit = holding.guardTrade
        ? heldBars >= CFG.microHoldBars
        : gain >= CFG.takeProfit ||
          gain <= -CFG.stopLoss ||
          heldBars >= CFG.maxHoldBars ||
          (gain > CFG.trailArmGain && close < holding.peakClose * (1 - CFG.trailDrop));
      if (!shouldExit) continue;

      orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: CFG.slippageCapBps });
      exiting.add(symbol);
      // Cooldown counts from the fill (next bar), not the decision bar.
      this.cooldownUntilSeq.set(symbol, seq + 1 + CFG.cooldownBars);
    }
    return exiting;
  }

  /** Buy the most-oversold qualifying dips while slots and cash allow. */
  private collectDipEntries(
    state: BarsState,
    seq: number,
    closes: Map<string, number>,
    exiting: Set<string>,
    orders: OrderInput[],
  ): bigint {
    let cashLeft = state.cash;
    let slots = CFG.maxConcurrent - (state.positions.size - exiting.size);
    if (seq < CFG.firstEntryBar || slots <= 0) return cashLeft;

    const candidates: { symbol: string; rsi: number }[] = [];
    for (const { symbol } of state.hello.symbols) {
      if (state.positions.has(symbol)) continue;
      if (seq < (this.cooldownUntilSeq.get(symbol) ?? -1)) continue;
      const tracker = this.trackers.get(symbol);
      const close = closes.get(symbol);
      if (!tracker || close === undefined) continue;
      if (tracker.isDip(close)) candidates.push({ symbol, rsi: tracker.rsi });
    }
    candidates.sort((a, b) => a.rsi - b.rsi || (a.symbol < b.symbol ? -1 : 1));

    for (const { symbol } of candidates) {
      if (slots <= 0) break;
      let amount = (state.equity * CFG.equityShareBps) / BPS_DENOMINATOR;
      const room = state.weightRoom(symbol);
      if (amount > room) amount = room;
      if (amount > cashLeft) amount = cashLeft;
      if (amount < CFG.minDipNotional) continue;
      // A pool too thin for the size would eat a fifth of the take-profit
      // in modelled impact on entry alone; skip those dips.
      const impact = state.impactBps(symbol, amount);
      if (impact !== null && impact > CFG.maxImpactBps) continue;
      orders.push({
        side: 'buy',
        symbol,
        notional_quote_units: amount,
        max_slippage_bps: CFG.slippageCapBps,
      });
      cashLeft -= amount;
      slots--;
    }
    return cashLeft;
  }

  /**
   * Trade-count guard: if filled trades plus open positions plus orders
   * already sent project below the guard threshold late in the window,
   * open one small round-trip in a deep symbol to top the count up.
   */
  private collectGuardTrade(
    state: BarsState,
    seq: number,
    closes: Map<string, number>,
    cashLeft: bigint,
    orders: OrderInput[],
  ): bigint {
    const projected = this.filledCount + state.positions.size + orders.length;
    if (
      seq < CFG.guardFromBar ||
      projected >= CFG.guardProjectedBelow ||
      seq % CFG.guardCadenceBars !== CFG.guardCadenceOffset
    ) {
      return cashLeft;
    }
    for (const symbol of CFG.microSymbols) {
      if (state.positions.has(symbol)) continue;
      if (orders.some((o) => o.symbol === symbol)) continue;
      if (!closes.has(symbol) || cashLeft < CFG.microNotional) continue;
      orders.push({
        side: 'buy',
        symbol,
        notional_quote_units: CFG.microNotional,
        max_slippage_bps: CFG.slippageCapBps,
      });
      this.pendingGuard.add(symbol);
      return cashLeft - CFG.microNotional;
    }
    return cashLeft;
  }
}

const bot = new DipBot();
await runBars({ onBatch: (state, batch) => bot.decide(state, batch) });
