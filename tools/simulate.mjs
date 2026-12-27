#!/usr/bin/env node
// Local bars-replay/v1 simulator: spawns ../main.ts, feeds hourly bars,
// fills orders at next bar open with fee 10bps + slippage 5bps + pool impact.
// Usage: node tools/simulate.mjs --synthetic <seed> <driftPerHour>
//        node tools/simulate.mjs --bars <file.json> [start] [length]
// Prints JSON: net PnL (USDC), trades, max drawdown, action-log hash.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SYMS = ['FARTCOIN', 'JITOSOL', 'POPCAT', 'RAY', 'SOL', 'WETH', 'WIF'];
const SCALES = { FARTCOIN: [10, 6], JITOSOL: [7, 9], POPCAT: [11, 9], RAY: [9, 6], SOL: [7, 9], WETH: [6, 8], WIF: [10, 6] };
const DEPTH = { FARTCOIN: [3.5e6, 9.5e6], JITOSOL: [2e6, 9.5e6], POPCAT: [1.7e6, 9.5e6], RAY: [3.2e6], SOL: [9.5e6], WETH: [2.9e6, 9.5e6], WIF: [2.7e6, 9.5e6] };
const BETA = { FARTCOIN: 1.45, JITOSOL: 1, POPCAT: 1.35, RAY: 1.3, SOL: 1, WETH: 0.8, WIF: 1.3 };

function rng(seed) { let a = seed >>> 0; return () => { a |= 0; a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
function gauss(r) { return Math.sqrt(-2 * Math.log(r() + 1e-12)) * Math.cos(2 * Math.PI * r()); }

function synthetic(seed, drift, length = 72) {
  const r = rng(seed); const data = {}; const price = {};
  for (const s of SYMS) { data[s] = []; price[s] = 100; }
  let fPrev = 0; const idio = Object.fromEntries(SYMS.map((s) => [s, 0]));
  for (let i = 0; i < length; i++) {
    const f = drift + 0.18 * (fPrev - drift) + gauss(r) * 0.0062; fPrev = f;
    for (const s of SYMS) {
      idio[s] = 0.18 * idio[s] + gauss(r) * 0.005;
      const o = price[s]; const c = o * Math.exp(BETA[s] * f + idio[s]); price[s] = c;
      data[s].push({ o, h: Math.max(o, c), l: Math.min(o, c), c, o_depth: DEPTH[s], c_depth: DEPTH[s] });
    }
  }
  return data;
}

const args = process.argv.slice(2);
let data, start = 0, length = 72;
if (args[0] === '--synthetic') data = synthetic(Number(args[1]), Number(args[2]), Number(args[3] ?? 72)), length = Number(args[3] ?? 72);
else if (args[0] === '--bars') { data = JSON.parse(readFileSync(args[1], 'utf8')); start = Number(args[2] ?? 0); length = Number(args[3] ?? 72); }
else { console.error('usage: --synthetic seed drift [len] | --bars file [start] [len]'); process.exit(2); }

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const bot = spawn('node', [join(root, 'main.ts')], { stdio: ['pipe', 'pipe', 'inherit'] });
let buffer = ''; const replies = [];
bot.stdout.on('data', (d) => { buffer += d; let i; while ((i = buffer.indexOf('\n')) >= 0) { replies.push(JSON.parse(buffer.slice(0, i))); buffer = buffer.slice(i + 1); } });
const send = (obj) => bot.stdin.write(JSON.stringify(obj) + '\n');
const waitReply = async (n) => { while (replies.length < n) await new Promise((r) => setTimeout(r, 2)); return replies[n - 1]; };

let cash = 10000; const pos = new Map(); let trades = 0; let peak = 10000; let maxdd = 0;
const equityAt = (i, field) => cash + [...pos].reduce((a, [s, q]) => a + q * data[s][start + i][field], 0);
const account = (i) => ({
  cash_quote_units: String(Math.round(cash * 1e6)),
  positions: [...pos].filter(([, q]) => q > 0).map(([s, q]) => ({
    symbol: s, qty: String(Math.floor(q * 10 ** SCALES[s][1])), cost_quote_units: '0',
  })),
  equity_quote_units: String(Math.round(equityAt(i, 'c') * 1e6)),
});
const rawBar = (s, i) => {
  const b = data[s][start + i]; const [ps] = SCALES[s];
  const raw = (x) => String(Math.round(x * 10 ** ps));
  return { symbol: s, t: 1767225600000 + i * 3600000, o: raw(b.o), h: raw(b.h), l: raw(b.l), c: raw(b.c), v: null,
    o_depth: b.o_depth.map((d) => String(Math.round(d * 1e6))), c_depth: b.c_depth.map((d) => String(Math.round(d * 1e6))) };
};
const impact = (amount, depths) => amount * depths.reduce((a, d) => a + 1 / d, 0);

send({ type: 'hello', protocol: 'agent-fun/bars-replay/v1', seed: '42',
  symbols: SYMS.map((s) => ({ symbol: s, mint: 'x', price_scale: SCALES[s][0], qty_scale: SCALES[s][1] })),
  capital: { quote: 'USDC', quote_scale: 6, quote_units: '10000000000' }, bar_interval: '1h',
  first_close_ms: 1767225600000, caps: { max_open_positions: 10, max_orders_per_bar: 16, max_weight_bps: 2500, shorts: false, leverage: false },
  fees: { fee_bps: 10, slippage_bps: 5, min_notional_quote_units: '1000000' }, latency_bars: 1 });

let pending = []; const log = [];
for (let i = 0; i < length; i++) {
  const fills = [];
  for (const o of pending) {
    const b = data[o.symbol][start + i];
    const lastClose = data[o.symbol][start + i - 1].c;
    if (o.side === 'buy') {
      const amount = Number(o.notional_quote_units) / 1e6;
      const px = b.o * (1.0005 + impact(amount, b.o_depth));
      const moveBps = Math.abs(px / lastClose - 1) * 10000;
      if (amount < 1 || amount > cash || moveBps > o.max_slippage_bps) {
        fills.push({ client_id: o.client_id, symbol: o.symbol, side: o.side, status: 'rejected', reason: 'max_slippage', decided_bar: i - 1, fill_bar: i, price: '0', qty: '0', notional_quote_units: '0', fee_quote_units: '0' });
      } else {
        const fee = amount * 0.001; const qty = (amount - fee) / px;
        pos.set(o.symbol, (pos.get(o.symbol) ?? 0) + qty); cash -= amount; trades++;
        fills.push({ client_id: o.client_id, symbol: o.symbol, side: o.side, status: 'filled', reason: null, decided_bar: i - 1, fill_bar: i, price: String(Math.round(px * 10 ** SCALES[o.symbol][0])), qty: String(Math.floor(qty * 10 ** SCALES[o.symbol][1])), notional_quote_units: o.notional_quote_units, fee_quote_units: String(Math.round(fee * 1e6)) });
      }
    } else {
      const qty = Math.min(Number(o.qty) / 10 ** SCALES[o.symbol][1], pos.get(o.symbol) ?? 0);
      const gross = qty * b.o * 0.9995 / (1 + impact(qty * b.o, b.o_depth));
      const fee = gross * 0.001; cash += gross - fee; trades++;
      pos.set(o.symbol, (pos.get(o.symbol) ?? 0) - qty);
      if (pos.get(o.symbol) < 1e-12) pos.delete(o.symbol);
      fills.push({ client_id: o.client_id, symbol: o.symbol, side: o.side, status: 'filled', reason: null, decided_bar: i - 1, fill_bar: i, price: String(Math.round(b.o * 10 ** SCALES[o.symbol][0])), qty: o.qty, notional_quote_units: String(Math.round(gross * 1e6)), fee_quote_units: String(Math.round(fee * 1e6)) });
    }
  }
  pending = [];
  const eq = equityAt(i, 'c'); peak = Math.max(peak, eq); maxdd = Math.max(maxdd, 1 - eq / peak);
  send({ type: 'batch', seq: i, t: 1767225600000 + i * 3600000, bars: SYMS.map((s) => rawBar(s, i)), fills, account: account(i) });
  const reply = await waitReply(i + 1);
  log.push(JSON.stringify(reply));
  if (i < length - 1) pending = reply.orders;
}
// flatten at last close
for (const [s, q] of [...pos]) {
  const b = data[s][start + length - 1];
  const gross = q * b.c / (1 + impact(q * b.c, b.c_depth));
  cash += gross * 0.999; trades++; pos.delete(s);
}
send({ type: 'done', seq: length, reason: 'end_of_data', account: { cash_quote_units: String(Math.round(cash * 1e6)), positions: [], equity_quote_units: String(Math.round(cash * 1e6)) } });
bot.stdin.end();
await new Promise((r) => bot.on('exit', r));
console.log(JSON.stringify({ net_pnl_usdc: Math.round((cash - 10000) * 100) / 100, trades, max_drawdown: Math.round(maxdd * 10000) / 10000,
  log_sha256: createHash('sha256').update(log.join('\n')).digest('hex') }));
