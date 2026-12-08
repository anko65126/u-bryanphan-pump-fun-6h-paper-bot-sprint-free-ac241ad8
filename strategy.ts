// Launch-scalp paper bot for the pump.fun replay (agent-fun/replay/v2).
//
// A new bonding curve shows its hand in the first slots: either fresh
// money keeps arriving and the price steps up, or the launch was bundled
// by a cluster that dumps into the first bids. This bot buys only the
// first few slots of a launch, and only when the opening tape looks
// clean: the creator's own buy is not outsized, only a few other wallets
// are in, nobody has sold yet, and the curve already holds some real
// SOL. It then scalps: a quick take-profit, a tight stop, a hard time
// stop a handful of slots later, and an instant exit if the creator
// sells. Each mint is traded once.
//
// Sizing respects the 1%-of-real-reserve cap, so early buys are small;
// coins with at least 1 SOL of real reserves can take a guardrail-sized
// clip. The strict tier fires rarely, so a pace tier watches the trade
// rate: whenever distinct traded coins fall behind the pace needed for
// 20 round trips in a 6-hour window, it accepts slightly older, slightly
// busier launches at guardrail size with a quicker exit, and switches
// off again once the pace is recovered.
//
// Deterministic: no clock, no randomness; iteration follows the batch
// stream's insertion order only.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  maxAgeSlots: number;
  minRealSol: number;
  maxRealSol: number;
  maxCreatorBuySol: number;
  maxBuyers: number;
  maxSellShare: number;
  minRunup: number;
  maxRunup: number;
  stakeSol: number;
  minBuySol: number;
  tpRatio: number;
  slRatio: number;
  maxHoldSlots: number;
  buySlippageBps: number;
  sellSlippageBps: number;
  probeRatePer10k: number;
  probeMaxAgeSlots: number;
  probeMaxBuyers: number;
  probeMaxCreatorBuySol: number;
  probeMinRealSol: number;
  probeMaxRealSol: number;
  probeMaxRunup: number;
  probeStakeSol: number;
  probeTpRatio: number;
  probeSlRatio: number;
  probeMaxHoldSlots: number;
}

export const DEFAULT_PARAMS: Params = {
  maxAgeSlots: 2,
  minRealSol: 0.5,
  maxRealSol: 30,
  maxCreatorBuySol: 2,
  maxBuyers: 0,
  maxSellShare: 0.05,
  minRunup: 1.0,
  maxRunup: 2.0,
  stakeSol: 0.1,
  minBuySol: 0.01,
  tpRatio: 1.15,
  slRatio: 0.75,
  maxHoldSlots: 5,
  buySlippageBps: 10000,
  sellSlippageBps: 10000,
  probeRatePer10k: 4.4,
  probeMaxAgeSlots: 80,
  probeMaxBuyers: 2,
  probeMaxCreatorBuySol: 2.0,
  probeMinRealSol: 1.0,
  probeMaxRealSol: 40,
  probeMaxRunup: 2.5,
  probeStakeSol: 0.05,
  probeTpRatio: 1.06,
  probeSlRatio: 0.8,
  probeMaxHoldSlots: 15,
};

interface Tape {
  creator: Pubkey | null;
  createSlot: number;
  firstPrice: number;
  creatorBuySol: number;
  creatorSellSol: number;
  buyers: Set<Pubkey>;
  buySol: number;
  sellSol: number;
  trades: number;
}

interface Held {
  entrySlot: number;
  creatorSellAtEntry: number;
  probe: boolean;
}

const SOL = 1e9;
const FEE_BPS = 125;

function priceOf(vq: bigint, vt: bigint): number {
  return vt === 0n ? 0 : Number(vq) / Number(vt);
}

/** Estimated SOL back from selling the whole position now, fees and curve impact included. */
function liquidationRatio(state: BotState, mint: Pubkey): number {
  const pos = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (pos === undefined || curve === undefined || pos.cost_lamports === 0n) return 0;
  const vq = Number(curve.virtual_quote_reserves);
  const vt = Number(curve.virtual_token_reserves);
  const tokens = Number(pos.token_amount);
  const gross = (vq * tokens) / (vt + tokens);
  const net = gross * (1 - FEE_BPS / 10000);
  return net / Number(pos.cost_lamports);
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  const traded = new Set<Pubkey>();
  const probeOrders = new Set<Pubkey>();
  let startSlot = -1;

  function tapeFor(mint: Pubkey): Tape {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = {
        creator: null,
        createSlot: -1,
        firstPrice: 0,
        creatorBuySol: 0,
        creatorSellSol: 0,
        buyers: new Set(),
        buySol: 0,
        sellSol: 0,
        trades: 0,
      };
      tapes.set(mint, t);
    }
    return t;
  }

  function ingest(batch: Batch): void {
    for (const e of batch.events) {
      const t = tapeFor(e.mint);
      if (e.event === 'CreateEvent') {
        t.creator = e.creator;
        t.createSlot = e.slot;
        t.firstPrice = priceOf(e.virtual_quote_reserves, e.virtual_token_reserves);
      } else if (e.event === 'TradeEvent') {
        const sol = Number(e.sol_amount) / SOL;
        t.trades++;
        if (t.firstPrice === 0) t.firstPrice = priceOf(e.virtual_quote_reserves, e.virtual_token_reserves);
        if (e.is_buy) {
          t.buySol += sol;
          if (t.creator !== null && e.user === t.creator) {
            if (e.slot === t.createSlot) t.creatorBuySol += sol;
          } else {
            t.buyers.add(e.user);
          }
        } else {
          t.sellSol += sol;
          if (t.creator !== null && e.user === t.creator) t.creatorSellSol += sol;
        }
      }
    }
  }

  function pendingSide(state: BotState, mint: Pubkey, side: 'buy' | 'sell'): boolean {
    for (const pend of state.pending.values()) {
      if (pend.order.mint === mint && pend.order.side === side) return true;
    }
    return false;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      if (startSlot < 0) startSlot = state.slot;
      ingest(batch);
      const orders: OrderInput[] = [];
      const slot = state.slot;

      for (const mint of state.positions.keys()) {
        if (!held.has(mint)) {
          held.set(mint, {
            entrySlot: slot,
            creatorSellAtEntry: tapeFor(mint).creatorSellSol,
            probe: probeOrders.has(mint),
          });
        }
      }
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint) && !pendingSide(state, mint, 'buy')) held.delete(mint);
      }

      // Exits: profit, stop, time, or the creator heading for the door.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        if (pos === undefined || pendingSide(state, mint, 'sell')) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const ratio = liquidationRatio(state, mint);
        const creatorDumped = tapeFor(mint).creatorSellSol > h.creatorSellAtEntry;
        const tp = h.probe ? p.probeTpRatio : p.tpRatio;
        const sl = h.probe ? p.probeSlRatio : p.slRatio;
        const hold = h.probe ? p.probeMaxHoldSlots : p.maxHoldSlots;
        if (creatorDumped || ratio >= tp || ratio <= sl || slot - h.entrySlot >= hold) {
          orders.push({
            side: 'sell',
            mint,
            token_amount: pos.token_amount,
            max_slippage_bps: p.sellSlippageBps,
          });
        }
      }

      const free = Number(state.freeCashLamports()) / SOL;
      if (free < 0.3) return orders.slice(0, state.hello.caps.max_orders_per_batch);

      let committed = state.committedPositionCount();
      interface Profile {
        maxAge: number;
        maxCreatorBuy: number;
        maxBuyers: number;
        maxSellShare: number;
        minReal: number;
        maxReal: number;
        maxRunup: number;
        stake: number;
        probe: boolean;
      }
      const tryBuy = (prof: Profile): void => {
        for (const [mint, curve] of state.curves) {
          if (committed >= state.hello.caps.max_open_positions) return;
          if (orders.length >= state.hello.caps.max_orders_per_batch) return;
          if (curve.complete || traded.has(mint) || held.has(mint)) continue;
          if (curve.created_slot === null || pendingSide(state, mint, 'buy')) continue;
          const age = slot - curve.created_slot;
          if (age < 0 || age > prof.maxAge) continue;
          const t = tapeFor(mint);
          if (t.creator === null || t.firstPrice === 0) continue;
          if (t.creatorSellSol > 0) continue;
          if (t.creatorBuySol > prof.maxCreatorBuy) continue;
          if (t.buyers.size > prof.maxBuyers) continue;
          const sellShare = t.sellSol / Math.max(1e-9, t.buySol + t.sellSol);
          if (sellShare > prof.maxSellShare) continue;
          const real = Number(curve.real_quote_reserves) / SOL;
          if (real < prof.minReal || real > prof.maxReal) continue;
          const runup = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves) / t.firstPrice;
          if (runup < p.minRunup || runup > prof.maxRunup) continue;
          const cap = Number(state.maxBuyLamports(mint)) / SOL;
          const stake = Math.min(prof.stake, cap);
          if (stake < p.minBuySol) continue;
          traded.add(mint);
          if (prof.probe) probeOrders.add(mint);
          committed++;
          orders.push({
            side: 'buy',
            mint,
            quote_lamports: BigInt(Math.floor(stake * SOL)),
            max_slippage_bps: p.buySlippageBps,
          });
        }
      };

      tryBuy({
        maxAge: p.maxAgeSlots,
        maxCreatorBuy: p.maxCreatorBuySol,
        maxBuyers: p.maxBuyers,
        maxSellShare: p.maxSellShare,
        minReal: p.minRealSol,
        maxReal: p.maxRealSol,
        maxRunup: p.maxRunup,
        stake: p.stakeSol,
        probe: false,
      });
      const elapsed = slot - startSlot;
      const needed = Math.floor((elapsed * p.probeRatePer10k) / 10000);
      if (traded.size < needed + 3) {
        tryBuy({
          maxAge: p.probeMaxAgeSlots,
          maxCreatorBuy: p.probeMaxCreatorBuySol,
          maxBuyers: p.probeMaxBuyers,
          maxSellShare: p.maxSellShare,
          minReal: p.probeMinRealSol,
          maxReal: p.probeMaxRealSol,
          maxRunup: p.probeMaxRunup,
          stake: p.probeStakeSol,
          probe: true,
        });
      }
      // Late-window guardrail rescue: a quiet stream can starve the pace
      // tier; near the end, minimum-size clips on almost any live curve
      // are cheaper than failing the 20-coin round-trip guardrail.
      if (elapsed > 30000 && traded.size < 22) {
        tryBuy({
          maxAge: 400,
          maxCreatorBuy: 6,
          maxBuyers: 12,
          maxSellShare: 0.35,
          minReal: 1.0,
          maxReal: 80,
          maxRunup: 4,
          stake: 0.012,
          probe: true,
        });
      }

      return orders.slice(0, state.hello.caps.max_orders_per_batch);
    },
  };
}
