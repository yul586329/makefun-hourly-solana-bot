#!/usr/bin/env node
// Determinism and guardrail checks over synthetic regimes.
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
const here = dirname(fileURLToPath(import.meta.url));
const run = (seed, drift) => JSON.parse(execFileSync('node',
  [join(here, 'simulate.mjs'), '--synthetic', String(seed), String(drift)], { encoding: 'utf8' }));
let failed = 0;
for (const drift of [-0.002, -0.001, 0, 0.001, 0.002]) {
  for (const seed of [1, 7, 42, 99]) {
    const a = run(seed, drift);
    if (a.trades < 8) { console.error(`FAIL trades ${a.trades} seed=${seed} drift=${drift}`); failed++; }
    if (a.max_drawdown > 0.25) { console.error(`FAIL drawdown ${a.max_drawdown} seed=${seed} drift=${drift}`); failed++; }
  }
}
const x = run(99, 0.001); const y = run(99, 0.001);
if (x.log_sha256 !== y.log_sha256) { console.error('FAIL determinism'); failed++; }
console.log(failed === 0 ? 'all checks passed (20 synthetic regimes + determinism)' : `${failed} failures`);
process.exit(failed === 0 ? 0 : 1);
