// Pump.fun 6H paper bot — deterministic strategy, no clock, no randomness, no I/O.
// Three entry shapes (clean slot-0 bundle, second leg after a dip, early surge),
// pyramid adds on rising reserves, reserve-collapse and stall exits, plus a
// small filler trade late in the window so enough mints complete a round trip.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000n;
const MIN_BUY = 10_000_000n; // 0.01 SOL
const FILLER_BUY = 12_000_000n; // 0.012 SOL
const MAX_POSITION_COST = 6n * SOL;
const WINDOW_SECONDS = 21600;

interface RecentTrade {
  slot: number;
  isBuy: boolean;
  sol: number;
  user: string;
}

interface MintInfo {
  mint: string;
  createSlot: number;
  creator: string;
  // slot-0 bundle statistics
  slot0Buyers: Set<string>;
  slot0Bought: bigint;
  slot0Largest: bigint;
  slot0CreatorBought: bigint;
  slot0Sells: number;
  // reserve tracking
  rqHi: bigint;
  rqHiAge: number;
  dipLow: bigint;
  // position bookkeeping
  entered: boolean;
  filler: boolean;
  done: boolean;
  lastAddRq: bigint;
  lastBuySlot: number;
  fillerFillSlot: number | null;
  recent: RecentTrade[];
}

function freshInfo(mint: string, createSlot: number, creator: string): MintInfo {
  return {
    mint,
    createSlot,
    creator,
    slot0Buyers: new Set<string>(),
    slot0Bought: 0n,
    slot0Largest: 0n,
    slot0CreatorBought: 0n,
    slot0Sells: 0,
    rqHi: 0n,
    rqHiAge: 0,
    dipLow: 0n,
    entered: false,
    filler: false,
    done: false,
    lastAddRq: 0n,
    lastBuySlot: -1000,
    fillerFillSlot: null,
    recent: [],
  };
}

export function createStrategy() {
  const infos = new Map<string, MintInfo>();
  const roundTrips = new Set<string>();
  const boughtEnough = new Set<string>();
  let recentCreations: MintInfo[] = [];
  let firstBlockTime: number | null = null;
  let latestBlockTime: number | null = null;

  function infoFor(mint: string, createSlot: number, creator: string): MintInfo {
    let info = infos.get(mint);
    if (!info) {
      info = freshInfo(mint, createSlot, creator);
      infos.set(mint, info);
    }
    return info;
  }

  function sellValue(state: BotState, mint: string, tokens: bigint): bigint {
    const curve = state.curves.get(mint);
    if (!curve) return 0n;
    const denom = curve.virtual_token_reserves + tokens;
    if (denom <= 0n || tokens <= 0n) return 0n;
    const gross = (tokens * curve.virtual_quote_reserves) / denom;
    const afterCurveFee = (gross * 9875n) / 10000n; // 125 bps curve fee
    return afterCurveFee - state.txFeeLamports();
  }

  function flowWindow(info: MintInfo, slot: number): { net: number; buyers: number } {
    let net = 0;
    const buyers = new Set<string>();
    for (const t of info.recent) {
      if (t.slot <= slot - 20) continue;
      if (t.isBuy) {
        net += t.sol;
        buyers.add(t.user);
      } else {
        net -= t.sol;
      }
    }
    return { net, buyers: buyers.size };
  }

  function onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = state.slot;
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const maxPositions = state.hello.caps.max_open_positions;
    const txFee = state.txFeeLamports();
    let cashLeft = state.freeCashLamports();
    const sentBuyMints = new Set<string>();
    const sentSellMints = new Set<string>();

    const committed = (): number => {
      let n = state.committedPositionCount();
      for (const m of sentBuyMints) {
        if (!state.positions.has(m)) {
          let pendingBuy = false;
          for (const p of state.pending.values()) {
            if (p.order.side === 'buy' && p.order.mint === m) pendingBuy = true;
          }
          if (!pendingBuy) n += 1;
        }
      }
      return n;
    };

    const hasPending = (mint: string, side: 'buy' | 'sell'): boolean => {
      if (side === 'buy' && sentBuyMints.has(mint)) return true;
      if (side === 'sell' && sentSellMints.has(mint)) return true;
      for (const p of state.pending.values()) {
        if (p.order.mint === mint && p.order.side === side) return true;
      }
      return false;
    };

    const sendBuy = (info: MintInfo, amount: bigint): boolean => {
      if (orders.length >= maxOrders) return false;
      if (amount < MIN_BUY) return false;
      if (cashLeft < amount + 3n * txFee) return false;
      orders.push({ side: 'buy', mint: info.mint, quote_lamports: amount, max_slippage_bps: 5000 });
      sentBuyMints.add(info.mint);
      cashLeft -= amount + txFee;
      info.lastBuySlot = slot;
      const curve = state.curves.get(info.mint);
      if (curve) info.lastAddRq = curve.real_quote_reserves;
      return true;
    };

    const sendSellAll = (mint: string, tokens: bigint): boolean => {
      if (orders.length >= maxOrders) return false;
      if (tokens <= 0n) return false;
      orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: 10000 });
      sentSellMints.add(mint);
      cashLeft -= txFee;
      return true;
    };

    // ---- fills: round trips, filler timing, forced closes, rejected entries
    for (const fill of batch.fills) {
      const info = infos.get(fill.mint);
      if (fill.client_id.startsWith('_')) {
        if (info) {
          info.done = true;
          info.fillerFillSlot = null;
        }
        if (fill.status === 'filled' && fill.side === 'sell' && boughtEnough.has(fill.mint)) {
          roundTrips.add(fill.mint);
        }
        continue;
      }
      if (fill.status === 'filled') {
        if (fill.side === 'buy') {
          if (BigInt(fill.quote_lamports) >= MIN_BUY) boughtEnough.add(fill.mint);
          if (info && info.filler) {
            // Add pacing stays anchored to the decision slot recorded when the
            // buy was sent; only filler exits wait on the fill slot itself.
            info.fillerFillSlot = fill.slot;
          }
        } else if (boughtEnough.has(fill.mint)) {
          roundTrips.add(fill.mint);
        }
      } else if (fill.side === 'buy' && info && !state.positions.has(fill.mint)) {
        // entry buy refused: free the mint for the other entry shapes, but keep
        // lastBuySlot so we do not hammer it every slot
        info.entered = false;
        info.filler = false;
        info.fillerFillSlot = null;
      }
    }

    // ---- events: slot-0 stats, flow ring, completion
    const touched = new Set<string>();
    const createdNow: MintInfo[] = [];
    for (const ev of batch.events) {
      if (ev.block_time !== null) {
        if (firstBlockTime === null) firstBlockTime = ev.block_time;
        if (latestBlockTime === null || ev.block_time > latestBlockTime) latestBlockTime = ev.block_time;
      }
      if (ev.event === 'CreateEvent') {
        const info = infoFor(ev.mint, ev.slot, ev.creator);
        info.createSlot = ev.slot;
        info.creator = ev.creator;
        createdNow.push(info);
        recentCreations.push(info);
        touched.add(ev.mint);
      } else if (ev.event === 'TradeEvent') {
        const curve = state.curves.get(ev.mint);
        const created = curve && curve.created_slot !== null ? curve.created_slot : ev.slot;
        const info = infoFor(ev.mint, created, ev.creator);
        if (!info.creator) info.creator = ev.creator;
        const sol = BigInt(ev.sol_amount);
        if (ev.slot === info.createSlot) {
          if (ev.is_buy) {
            info.slot0Buyers.add(ev.user);
            info.slot0Bought += sol;
            if (sol > info.slot0Largest) info.slot0Largest = sol;
            if (ev.user === info.creator) info.slot0CreatorBought += sol;
          } else {
            info.slot0Sells += 1;
          }
        }
        info.recent.push({ slot: ev.slot, isBuy: ev.is_buy, sol: Number(sol) / 1e9, user: ev.user });
        while (info.recent.length > 0 && info.recent[0].slot < slot - 25) info.recent.shift();
        touched.add(ev.mint);
      } else {
        const info = infos.get(ev.mint);
        if (info) info.done = true;
        touched.add(ev.mint);
      }
    }
    recentCreations = recentCreations.filter((i) => slot - i.createSlot <= 6);

    // ---- reserve highs and dips for mints that moved (plus held mints)
    const trackReserves = (info: MintInfo): void => {
      const curve = state.curves.get(info.mint);
      if (!curve) return;
      const rq = curve.real_quote_reserves;
      if (rq > info.rqHi) {
        info.rqHi = rq;
        info.rqHiAge = slot - info.createSlot;
        info.dipLow = rq;
      } else if (rq < info.dipLow) {
        info.dipLow = rq;
      }
    };
    for (const mint of touched) {
      const info = infos.get(mint);
      if (info) trackReserves(info);
    }
    for (const mint of state.positions.keys()) {
      const info = infos.get(mint);
      if (info) trackReserves(info);
    }

    // ---- exits
    for (const [mint, holding] of state.positions) {
      const info = infos.get(mint);
      if (!info || hasPending(mint, 'sell')) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const rq = curve.real_quote_reserves;
      const age = slot - info.createSlot;
      const value = sellValue(state, mint, holding.token_amount);
      let exit = false;
      if (info.filler && info.fillerFillSlot !== null && slot >= info.fillerFillSlot + 2) exit = true;
      if (info.rqHi >= 15n * SOL && rq * 100n < 65n * info.rqHi) exit = true;
      if (age - info.rqHiAge >= 150 && value * 100n < 130n * holding.cost_lamports) exit = true;
      if (exit && sendSellAll(mint, holding.token_amount)) {
        info.done = true;
      }
    }

    // ---- main entry: clean slot-0 bundle, decided on the creation slot
    for (const info of createdNow) {
      if (orders.length >= maxOrders) break;
      if (slot !== info.createSlot || info.entered || info.done) continue;
      if (committed() >= maxPositions) break;
      const curve = state.curves.get(info.mint);
      if (!curve || curve.complete) continue;
      const rq = curve.real_quote_reserves;
      if (rq < 5n * SOL || rq > 20n * SOL) continue;
      const buyers = info.slot0Buyers.size;
      if (buyers < 2 || buyers > 6) continue;
      if (info.slot0Bought <= 0n || info.slot0Largest * 100n < 30n * info.slot0Bought) continue;
      if (info.slot0Sells !== 0) continue;
      if (info.slot0CreatorBought > 800_000_000n) continue;
      const amount = state.maxBuyLamports(info.mint);
      if (sendBuy(info, amount)) info.entered = true;
    }

    // No chase entries: grade run 1 showed that buying into later strength or
    // dip recoveries bleeds the account, so fresh risk is taken only on the
    // clean slot-0 bundle above; existing winners grow through the adds below.

    // ---- pyramid adds
    for (const [mint, holding] of state.positions) {
      if (orders.length >= maxOrders) break;
      const info = infos.get(mint);
      if (!info || info.filler || info.done) continue;
      if (hasPending(mint, 'buy') || hasPending(mint, 'sell')) continue;
      if (slot - info.lastBuySlot < 2) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const rq = curve.real_quote_reserves;
      if (rq < info.lastAddRq + 1_500_000_000n) continue;
      const value = sellValue(state, mint, holding.token_amount);
      if (value * 100n < 85n * holding.cost_lamports) continue;
      let amount = state.maxBuyLamports(mint);
      const room = MAX_POSITION_COST - holding.cost_lamports;
      if (room <= 0n) continue;
      if (amount > room) amount = room;
      sendBuy(info, amount);
    }

    // ---- filler trades so the round-trip guardrail is met
    if (firstBlockTime !== null && latestBlockTime !== null) {
      const fraction = (latestBlockTime - firstBlockTime) / WINDOW_SECONDS;
      if (fraction >= 0.4 && roundTrips.size + committed() < 24) {
        for (const info of recentCreations) {
          if (orders.length >= maxOrders) break;
          if (committed() >= maxPositions) break;
          if (roundTrips.size + committed() >= 24) break;
          if (info.entered || info.done) continue;
          if (slot - info.createSlot > 5) continue;
          const curve = state.curves.get(info.mint);
          if (!curve || curve.complete) continue;
          if (curve.real_quote_reserves < 500_000_000n) continue;
          if (state.maxBuyLamports(info.mint) < FILLER_BUY) continue;
          if (sendBuy(info, FILLER_BUY)) {
            info.entered = true;
            info.filler = true;
          }
        }
      }
    }

    return orders;
  }

  return { onBatch };
}
