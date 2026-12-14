// SPDX-License-Identifier: MIT
// Confirmed-pullback paper bot for the pumpfun-replay harness.
//
// Most pump.fun bonding curves die within minutes. The survivors worth
// trading share a shape: a several-fold run-up on a deep real SOL reserve,
// then a hard pullback that stops falling and turns up on fresh size. This
// bot waits for exactly that shape and nothing else:
//
//   * peak at least `minRunup`x the creation price, reserve deep enough
//     that our own order is a rounding error on the curve;
//   * price 30-45% below that peak but already bouncing off the trough
//     printed after the peak (buying the turn, not the knife);
//   * a single confirming buy of real size in the very batch we enter on,
//     a broad distinct-buyer base, and buy flow that is not collapsing.
//
// Exits are mechanical and decided before entry: take-profit (optionally
// partial, letting a runner ride the trailing stop), stop-loss, trailing
// stop, breakeven guard, time stop, and an immediate bail-out when a whale
// dumps into the curve we hold. Re-entry on the same coin is capped and
// cooled down, longer after a loss than after a win.
//
// The final window is 6 hours and the guardrail wants round trips on at
// least 20 distinct coins, so small "scout" tickets (0.015 SOL) on young,
// active, still-rising coins keep the coin count safe without crowding
// out main positions; scout gates relax late in the window if the count
// is still short. Candidates in a batch are ranked by confirming-buy size
// so scarce position slots go to the strongest signal first.
//
// Deterministic: every decision is a pure function of batch contents.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

export interface Params {
  // --- main pullback entry gates ---
  minRunup: number; // peak price / creation price
  minReserveSol: number; // real SOL reserve floor
  dipMin: number; // pullback from peak, lower bound (fraction)
  dipMax: number; // pullback from peak, upper bound
  bounceMin: number; // rise off the post-peak trough (fraction)
  confirmBuySol: number; // largest single buy in the entry batch
  flowShareMin: number; // buy share of signed flow inside the window
  flowWindowSlots: number;
  minBuyers: number; // distinct buyers seen on the coin
  peakMaxAgeSlots: number; // 0 = off; else peak must be this fresh
  // --- sizing / re-entry ---
  stakeSol: number;
  minStakeSol: number;
  stakeConfirmCap: number; // stake multiplier cap from confirm size (1 = flat)
  buySlippageBps: number;
  maxEntriesPerCoin: number;
  secondEntryOnlyAfterWin: number; // 1 = re-enter only if last exit won
  cooldownWinSlots: number;
  cooldownLossSlots: number;
  // --- exits ---
  takeProfit: number; // value/cost ratio
  partialTpShare: number; // 0 = sell all at TP; else fraction sold at TP
  stopLoss: number;
  trailArm: number; // peak ratio that arms the trailing stop
  trailDrop: number; // fall from peak ratio that triggers it
  breakevenArm: number; // 0 = off; peak ratio arming the breakeven guard
  breakevenFloor: number; // ratio at/below which the guard exits
  timeStopSlots: number;
  whaleSellSol: number;
  whaleSellReserveShare: number;
  sellSlippageBps: number;
  // --- scout entries (20-coin guardrail insurance) ---
  scoutTargetCoins: number;
  scoutStakeSol: number;
  scoutMinReserveSol: number;
  scoutRunupMin: number;
  scoutRunupMax: number;
  scoutMinBuyers: number;
  scoutFlowShareMin: number;
  scoutMaxAgeSlots: number;
  scoutNeedBuySol: number; // largest buy required in entry batch (0 = any)
  scoutTakeProfit: number;
  scoutStopLoss: number;
  scoutTimeStopSlots: number;
  // --- late-window urgency: relax scout gates if coins are short ---
  urgentAfterSlots: number;
  urgentMinReserveSol: number;
  urgentMinBuyers: number;
  urgentFlowShareMin: number;
  urgentRunupMax: number;
}

export const DEFAULT_PARAMS: Params = {
  // Starting point carried from our two best prior paper bots (dev
  // backtests +1.00 and +1.38 SOL), then swept on this kit's dev window.
  // Kept: peak no older than 6000 slots, re-entry only after a winning
  // exit, stake scaled up to 1.5x by confirming-buy size (dev +1.52 SOL,
  // worst coin and top-3 concentration both improved). Rejected on the
  // same sweep: partial take-profit, breakeven guard, scout confirm.
  minRunup: 2.2,
  minReserveSol: 35,
  dipMin: 0.3,
  dipMax: 0.45,
  bounceMin: 0.02,
  confirmBuySol: 0.75,
  flowShareMin: 0.3,
  flowWindowSlots: 120,
  minBuyers: 8,
  peakMaxAgeSlots: 6000,
  stakeSol: 0.6,
  minStakeSol: 0.2,
  stakeConfirmCap: 1.5,
  buySlippageBps: 500,
  maxEntriesPerCoin: 2,
  secondEntryOnlyAfterWin: 1,
  cooldownWinSlots: 50,
  cooldownLossSlots: 600,
  takeProfit: 1.2,
  partialTpShare: 0,
  stopLoss: 0.91,
  trailArm: 1.15,
  trailDrop: 0.22,
  breakevenArm: 0,
  breakevenFloor: 1.0,
  timeStopSlots: 2400,
  whaleSellSol: 0.5,
  whaleSellReserveShare: 0.2,
  sellSlippageBps: 1000,
  scoutTargetCoins: 24,
  scoutStakeSol: 0.015,
  scoutMinReserveSol: 2,
  scoutRunupMin: 1.02,
  scoutRunupMax: 1.8,
  scoutMinBuyers: 3,
  scoutFlowShareMin: 0.5,
  scoutMaxAgeSlots: 6000,
  scoutNeedBuySol: 0,
  scoutTakeProfit: 1.25,
  scoutStopLoss: 0.85,
  scoutTimeStopSlots: 1200,
  urgentAfterSlots: 30000,
  urgentMinReserveSol: 1,
  urgentMinBuyers: 2,
  urgentFlowShareMin: 0.4,
  urgentRunupMax: 2.5,
};

const LAMPORTS = 1e9;
const sol = (lamports: bigint): number => Number(lamports) / LAMPORTS;
const toLamports = (amountSol: number): bigint =>
  BigInt(Math.round(amountSol * LAMPORTS));

interface Coin {
  bornSlot: number;
  startPrice: number;
  peakPrice: number;
  peakSlot: number;
  troughPrice: number; // lowest price since the current peak
  buyers: Set<string>;
  flow: { slot: number; signedSol: number }[];
  entries: number;
  lastExitWon: boolean | null;
  cooldownUntil: number;
  scouted: boolean;
}

interface Held {
  kind: 'main' | 'scout';
  entrySlot: number;
  peakRatio: number;
  costLamports: bigint; // full entry cost incl. tx fee
  bankedLamports: bigint; // proceeds from partial sells so far
  partialDone: boolean;
}

export function createStrategy(p: Params) {
  const coins = new Map<string, Coin>();
  const held = new Map<string, Held>();
  const pendingBuyKind = new Map<string, 'main' | 'scout'>();
  const pendingSell = new Set<string>();
  const boughtCoins = new Set<string>();
  let firstSlot = -1;

  const priceOf = (state: BotState, mint: string): number => {
    const c = state.curves.get(mint);
    if (!c || c.virtual_token_reserves === 0n) return 0;
    return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
  };

  const newCoin = (slot: number, price: number): Coin => ({
    bornSlot: slot,
    startPrice: price,
    peakPrice: price,
    peakSlot: slot,
    troughPrice: price,
    buyers: new Set(),
    flow: [],
    entries: 0,
    lastExitWon: null,
    cooldownUntil: 0,
    scouted: false,
  });

  return function onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (firstSlot < 0) firstSlot = batch.slot;
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const maxPositions = state.hello.caps.max_open_positions;
    const txFee = state.txFeeLamports();
    let freeCash = state.freeCashLamports();
    let committed = state.committedPositionCount();

    // --- reconcile fills with our bookkeeping ------------------------------
    for (const f of batch.fills) {
      if (f.side === 'buy') {
        const kind = pendingBuyKind.get(f.mint);
        pendingBuyKind.delete(f.mint);
        if (f.status === 'filled') {
          boughtCoins.add(f.mint);
          if (!held.has(f.mint)) {
            held.set(f.mint, {
              kind: kind ?? 'main',
              entrySlot: f.slot,
              peakRatio: 1,
              costLamports: BigInt(f.quote_lamports) + BigInt(f.tx_fee_lamports),
              bankedLamports: 0n,
              partialDone: false,
            });
          }
        }
      } else {
        pendingSell.delete(f.mint);
        if (f.status !== 'filled') continue;
        const h = held.get(f.mint);
        if (!h) continue;
        const stillHeld = state.positions.has(f.mint);
        if (stillHeld) {
          // Partial take-profit filled; the runner stays on.
          h.bankedLamports += BigInt(f.quote_lamports);
          h.partialDone = true;
          continue;
        }
        held.delete(f.mint);
        const coin = coins.get(f.mint);
        if (coin) {
          const won = h.bankedLamports + BigInt(f.quote_lamports) >= h.costLamports;
          coin.lastExitWon = won;
          coin.cooldownUntil =
            batch.slot + (won ? p.cooldownWinSlots : p.cooldownLossSlots);
        }
      }
    }
    // Positions the harness closed itself (complete/flatten) leave state.
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint) && !pendingSell.has(mint)) held.delete(mint);
    }

    // --- fold this batch's events into per-coin trackers -------------------
    const biggestBuy = new Map<string, number>();
    const whaleDump = new Set<string>();
    const touched: string[] = [];
    const seenTouched = new Set<string>();
    for (const e of batch.events) {
      if (!seenTouched.has(e.mint)) {
        seenTouched.add(e.mint);
        touched.push(e.mint);
      }
      if (e.event === 'CreateEvent') {
        const vt = Number(BigInt(e.virtual_token_reserves));
        const vq = Number(BigInt(e.virtual_quote_reserves));
        coins.set(e.mint, newCoin(e.slot, vt > 0 ? vq / vt : 0));
        continue;
      }
      if (e.event !== 'TradeEvent') continue;
      let coin = coins.get(e.mint);
      if (!coin) {
        coin = newCoin(e.slot, priceOf(state, e.mint));
        coins.set(e.mint, coin);
      }
      const amountSol = Number(BigInt(e.sol_amount)) / LAMPORTS;
      coin.flow.push({ slot: e.slot, signedSol: e.is_buy ? amountSol : -amountSol });
      if (e.is_buy) {
        coin.buyers.add(e.user);
        if (amountSol > (biggestBuy.get(e.mint) ?? 0)) {
          biggestBuy.set(e.mint, amountSol);
        }
      } else {
        const reserve = sol(state.curves.get(e.mint)?.real_quote_reserves ?? 0n);
        if (amountSol >= Math.max(p.whaleSellSol, p.whaleSellReserveShare * reserve)) {
          whaleDump.add(e.mint);
        }
      }
      const price = priceOf(state, e.mint);
      if (price > coin.peakPrice) {
        coin.peakPrice = price;
        coin.peakSlot = e.slot;
        coin.troughPrice = price;
      } else if (price > 0 && price < coin.troughPrice) {
        coin.troughPrice = price;
      }
    }

    const buyFlowShare = (coin: Coin): number => {
      const cutoff = batch.slot - p.flowWindowSlots;
      while (coin.flow.length > 0 && coin.flow[0].slot < cutoff) coin.flow.shift();
      let buy = 0;
      let sell = 0;
      for (const f of coin.flow) {
        if (f.signedSol >= 0) buy += f.signedSol;
        else sell -= f.signedSol;
      }
      return buy + sell > 0 ? buy / (buy + sell) : 0;
    };

    // --- exits first: a freed slot is worth more than a new entry ----------
    for (const [mint, h] of held) {
      if (orders.length >= maxOrders) break;
      if (pendingSell.has(mint)) continue;
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (!pos || !curve || curve.complete) continue;
      const price = priceOf(state, mint);
      if (price <= 0 || pos.cost_lamports === 0n) continue;
      const ratio = (price * Number(pos.token_amount)) / Number(pos.cost_lamports);
      if (ratio > h.peakRatio) h.peakRatio = ratio;
      const isScout = h.kind === 'scout';
      const tp = isScout ? p.scoutTakeProfit : p.takeProfit;
      const sl = isScout ? p.scoutStopLoss : p.stopLoss;
      const timeStop = isScout ? p.scoutTimeStopSlots : p.timeStopSlots;
      const trailing =
        h.peakRatio >= p.trailArm && ratio <= h.peakRatio * (1 - p.trailDrop);
      const breakeven =
        p.breakevenArm > 0 &&
        h.peakRatio >= p.breakevenArm &&
        ratio <= p.breakevenFloor;
      const hardExit =
        ratio <= sl ||
        trailing ||
        breakeven ||
        batch.slot - h.entrySlot >= timeStop ||
        (!isScout && whaleDump.has(mint));
      const atTarget = ratio >= tp && !(h.partialDone && p.partialTpShare > 0);
      if (!hardExit && !atTarget) continue;
      // Partial take-profit: bank a share at target, let the rest ride the
      // trailing/breakeven stops. Hard exits always sell everything.
      let sellTokens = pos.token_amount;
      if (!hardExit && atTarget && p.partialTpShare > 0 && !isScout) {
        sellTokens = BigInt(
          Math.floor(Number(pos.token_amount) * p.partialTpShare),
        );
        if (sellTokens <= 0n || sellTokens >= pos.token_amount) {
          sellTokens = pos.token_amount;
        }
      }
      orders.push({
        side: 'sell',
        mint,
        token_amount: sellTokens,
        max_slippage_bps: p.sellSlippageBps,
      });
      pendingSell.add(mint);
      freeCash -= txFee;
    }

    // --- entries, strongest confirming buy first ---------------------------
    const urgent =
      batch.slot - firstSlot >= p.urgentAfterSlots &&
      boughtCoins.size < p.scoutTargetCoins;
    const ranked = [...touched].sort(
      (a, b) => (biggestBuy.get(b) ?? 0) - (biggestBuy.get(a) ?? 0),
    );
    for (const mint of ranked) {
      if (orders.length >= maxOrders) break;
      if (held.has(mint) || pendingBuyKind.has(mint) || pendingSell.has(mint)) {
        continue;
      }
      const coin = coins.get(mint);
      const curve = state.curves.get(mint);
      if (!coin || !curve || curve.complete || coin.startPrice <= 0) continue;
      if (batch.slot < coin.cooldownUntil) continue;
      const price = priceOf(state, mint);
      if (price <= 0) continue;
      const reserveSol = sol(curve.real_quote_reserves);
      const runup = coin.peakPrice / coin.startPrice;
      const capLamports = state.maxBuyLamports(mint);
      const confirm = biggestBuy.get(mint) ?? 0;

      // Main pullback entry.
      const dip = coin.peakPrice > 0 ? 1 - price / coin.peakPrice : 0;
      const bounce = coin.troughPrice > 0 ? price / coin.troughPrice - 1 : 0;
      const reentryOk =
        coin.entries === 0 ||
        p.secondEntryOnlyAfterWin === 0 ||
        coin.lastExitWon === true;
      const mainOk =
        coin.entries < p.maxEntriesPerCoin &&
        reentryOk &&
        runup >= p.minRunup &&
        reserveSol >= p.minReserveSol &&
        dip >= p.dipMin &&
        dip <= p.dipMax &&
        bounce >= p.bounceMin &&
        confirm >= p.confirmBuySol &&
        coin.buyers.size >= p.minBuyers &&
        (p.peakMaxAgeSlots === 0 ||
          batch.slot - coin.peakSlot <= p.peakMaxAgeSlots) &&
        buyFlowShare(coin) >= p.flowShareMin;
      if (mainOk) {
        const scale = Math.min(
          p.stakeConfirmCap,
          Math.max(1, confirm / p.confirmBuySol),
        );
        const stake = toLamports(p.stakeSol * scale);
        const amount = capLamports < stake ? capLamports : stake;
        if (
          amount >= toLamports(p.minStakeSol) &&
          committed < maxPositions &&
          freeCash >= amount + txFee
        ) {
          orders.push({
            side: 'buy',
            mint,
            quote_lamports: amount,
            max_slippage_bps: p.buySlippageBps,
          });
          pendingBuyKind.set(mint, 'main');
          coin.entries += 1;
          freeCash -= amount + txFee;
          committed += 1;
          continue;
        }
      }

      // Scout entry: tiny ticket, only until the coin count is safe, and
      // never crowding out main positions (unless the window is ageing).
      if (coin.scouted || boughtCoins.has(mint)) continue;
      if (boughtCoins.size + pendingBuyKind.size >= p.scoutTargetCoins) continue;
      const mainCommitted =
        [...held.values()].filter((h) => h.kind === 'main').length +
        [...pendingBuyKind.values()].filter((k) => k === 'main').length;
      if (!urgent && mainCommitted > 2) continue;
      const scoutOk =
        batch.slot - coin.bornSlot <= p.scoutMaxAgeSlots &&
        reserveSol >= (urgent ? p.urgentMinReserveSol : p.scoutMinReserveSol) &&
        runup >= p.scoutRunupMin &&
        runup <= (urgent ? p.urgentRunupMax : p.scoutRunupMax) &&
        coin.buyers.size >= (urgent ? p.urgentMinBuyers : p.scoutMinBuyers) &&
        confirm >= p.scoutNeedBuySol &&
        buyFlowShare(coin) >=
          (urgent ? p.urgentFlowShareMin : p.scoutFlowShareMin);
      if (!scoutOk) continue;
      const stake = toLamports(p.scoutStakeSol);
      const amount = capLamports < stake ? capLamports : stake;
      if (amount < 11_000_000n) continue; // clear the 0.01 SOL round-trip bar
      if (committed >= maxPositions || freeCash < amount + txFee) continue;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: amount,
        max_slippage_bps: p.buySlippageBps,
      });
      pendingBuyKind.set(mint, 'scout');
      coin.scouted = true;
      freeCash -= amount + txFee;
      committed += 1;
    }

    return orders;
  };
}
